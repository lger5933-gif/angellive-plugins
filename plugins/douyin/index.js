// AngelLive 抖音直播插件 v1.1.0
// v1.1.0：登录后浏览 / 取流 / 搜索都带登录态（宿主注入 Cookie），被风控时自动退回匿名 ttwid；
// 修复旧版搜索请求总是带匿名 Cookie、导致宿主不注入登录态的问题；清晰度标题带分辨率 / H.265 标注；
// 支持在 App 内扫码登录（manifest loginFlow，网页二维码）。
// 接口方案参考 dart_simple_live (https://github.com/xiaoyaocz/dart_simple_live)，
// a_bogus / webmssdk 两份签名脚本与其同源；弹幕 protobuf 编解码见 proto.js。
//
// 房间号约定：对外（列表 / 收藏 / 分享）一律用 web_rid（固定的短号，11~12 位），
// 仅弹幕 WebSocket 与 reflow 接口使用 room_id（每次开播都会变的 19 位长号）。

(function () {
  var PLATFORM_ID = "douyin";
  var UA = "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.5845.97 Safari/537.36 Core/1.116.567.400 QQBrowser/19.7.6764.400";
  var LIVE_ORIGIN = "https://live.douyin.com";
  // 匿名访问只需要一个 ttwid 就能拿到全部画质（含蓝光/原画）。这枚固定值自 2023 年起一直可用，
  // 失效时会自动从首页 Set-Cookie 换新，见 refreshAnonymousCookie。
  var DEFAULT_TTWID = "ttwid=1%7CB1qls3GdnZhUov9o2NxOMxxYS2ff6OSvEWbv0ytbES4%7C1680522049%7C280d802d6d478e3e78d0c807f7c487e7ffec0ae4e5fdd6a0fe74c3c6af149511";
  var RECOMMEND_ID = "720,1";
  var PAGE_SIZE = 15;
  var WEB_RID_MAX_LENGTH = 16;

  var anonymousCookie = DEFAULT_TTWID;

  // ───────────────────────── 工具 ─────────────────────────

  function randomString(length, alphabet) {
    var out = "";
    for (var i = 0; i < length; i++) {
      out += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
    }
    return out;
  }

  function randomDigits(length) {
    return String(1 + Math.floor(Math.random() * 9)) + randomString(length - 1, "0123456789");
  }

  function buildQuery(params) {
    var parts = [];
    Object.keys(params).forEach(function (key) {
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(params[key])));
    });
    return parts.join("&");
  }

  function firstURL(list) {
    return list && list.length ? String(list[0] || "") : "";
  }

  // 人气值缺失时返回 undefined 而不是空串，宿主据此决定是否渲染人气角标。
  function watchedCount(value) {
    var text = value === null || value === undefined ? "" : String(value);
    return text ? text : undefined;
  }

  function pick(obj, path, fallback) {
    var cur = obj;
    for (var i = 0; i < path.length; i++) {
      if (cur === null || cur === undefined) return fallback;
      cur = cur[path[i]];
    }
    return cur === null || cur === undefined ? fallback : cur;
  }

  // a_bogus 是抖音 Web 端对请求 query 的签名，列表类接口缺了它会返回空 body。
  function signURL(url) {
    var msToken = randomString(107, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789");
    var withToken = url + (url.indexOf("?") >= 0 ? "&" : "?") + "msToken=" + msToken;
    var query = withToken.split("?")[1];
    /* global getABogus */
    var aBogus = getABogus(query, UA);
    return withToken + "&a_bogus=" + encodeURIComponent(aBogus);
  }

  // ───────────────────────── HTTP ─────────────────────────

  // v1.1.0：已登录时浏览/取流/搜索都带登录态（authMode=platform_cookie，由宿主注入 Cookie），
  // 未登录或登录态请求被风控（空 body）时退回匿名 ttwid。显式传 Cookie 的请求（含空串）不注入登录态。
  async function request(options) {
    var given = options.headers || {};
    var explicitCookie = Object.prototype.hasOwnProperty.call(given, "Cookie") ||
      Object.prototype.hasOwnProperty.call(given, "cookie");
    var useLogin = !explicitCookie && options.anonymous !== true &&
      (options.authMode === "platform_cookie" || hasLoginSession());
    var headers = Object.assign({
      "User-Agent": UA,
      "Referer": LIVE_ORIGIN + "/"
    }, useLogin ? {} : { "Cookie": anonymousCookie }, given);
    if (headers.Cookie === "") delete headers.Cookie;
    var req = {
      url: options.url,
      method: options.method || "GET",
      headers: headers,
      timeout: options.timeout || 15
    };
    if (useLogin) req.authMode = "platform_cookie";
    var resp = await Host.http.request(req);
    if (resp.status < 200 || resp.status >= 300) {
      Host.raise("NETWORK", "HTTP " + resp.status + ": " + options.url);
    }
    return resp;
  }

  function parseJSON(resp, url) {
    var text = resp.bodyText || "";
    if (!text) {
      Host.raise("UPSTREAM", "抖音接口返回空响应（通常是签名或 Cookie 失效）: " + url);
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      Host.raise("PARSE", "响应不是合法 JSON: " + url);
    }
  }

  // 首页 Set-Cookie 会下发新的 ttwid；固定值失效时换新，并顺手给分类解析复用首页 HTML。
  async function refreshAnonymousCookie() {
    var resp = await request({ url: LIVE_ORIGIN + "/", headers: { Cookie: "" } });
    var setCookie = resp.headers ? (resp.headers["Set-Cookie"] || resp.headers["set-cookie"] || "") : "";
    var match = /ttwid=([^;,\s]+)/.exec(setCookie);
    if (match) {
      anonymousCookie = "ttwid=" + match[1];
    }
    return resp;
  }

  // 带一次 ttwid 换新重试的 JSON GET：空 body 是签名/Cookie 失效的典型表现。
  async function getSignedJSON(url, extraHeaders, options) {
    var anonymous = !!(options && options.anonymous);
    var resp = await request({ url: signURL(url), headers: extraHeaders, anonymous: anonymous });
    if (!resp.bodyText) {
      await refreshAnonymousCookie();
      resp = await request({ url: signURL(url), headers: extraHeaders, anonymous: true });
    }
    return parseJSON(resp, url);
  }

  // ───────────────────────── 分类 ─────────────────────────

  // 首页 HTML 里内嵌了 RSC 序列化的分类树（JSON 字符串被二次转义），用括号配平截取对象。
  function extractBalancedObject(text, start) {
    var depth = 0;
    var inString = false;
    for (var i = start; i < text.length; i++) {
      var ch = text.charAt(i);
      if (inString) {
        if (ch === "\\") { i++; continue; }
        if (ch === "\"") inString = false;
        continue;
      }
      if (ch === "\"") { inString = true; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  function parseCategoryTree(html) {
    var marker = "\\\"categoryData\\\":";
    var idx = html.indexOf(marker);
    if (idx < 0) {
      Host.raise("PARSE", "首页未找到分类数据（页面结构可能已变更）");
    }
    var objectStart = html.lastIndexOf("{", idx);
    var segment = html.slice(objectStart, idx + 300000)
      .replace(/\\"/g, "\"")
      .replace(/\\\\/g, "\\");
    var objectText = extractBalancedObject(segment, 0);
    if (!objectText) {
      Host.raise("PARSE", "分类数据截取失败");
    }
    var data = JSON.parse(objectText).categoryData || [];
    if (!data.length) {
      Host.raise("UPSTREAM", "分类数据为空");
    }
    return data;
  }

  function partitionId(node) {
    return String(pick(node, ["partition", "id_str"], "")) + "," + String(pick(node, ["partition", "type"], "1"));
  }

  function partitionTitle(node) {
    return String(pick(node, ["partition", "title"], ""));
  }

  function makeSub(id, parentId, title) {
    return { id: id, parentId: parentId, title: title, icon: "" };
  }

  // 抖音分类是三层（大类 > 游戏品类 > 具体游戏），宿主 UI 只有两层：
  // 带子级的大类（目前只有"游戏"）被拍平——大类本身列出品类，每个品类再作为顶层分类列出具体游戏。
  function buildCategories(tree) {
    var categories = [{
      id: RECOMMEND_ID,
      title: "推荐",
      icon: "",
      subList: [makeSub(RECOMMEND_ID, RECOMMEND_ID, "推荐")]
    }];

    tree.forEach(function (top) {
      var topId = partitionId(top);
      var topTitle = partitionTitle(top);
      var genres = top.sub_partition || [];
      var subList = [makeSub(topId, topId, topTitle)];
      genres.forEach(function (genre) {
        subList.push(makeSub(partitionId(genre), topId, partitionTitle(genre)));
      });
      categories.push({ id: topId, title: topTitle, icon: "", subList: subList });

      genres.forEach(function (genre) {
        var genreId = partitionId(genre);
        var genreTitle = partitionTitle(genre);
        var games = [makeSub(genreId, genreId, genreTitle)];
        (genre.sub_partition || []).forEach(function (game) {
          games.push(makeSub(partitionId(game), genreId, partitionTitle(game)));
        });
        categories.push({ id: genreId, title: genreTitle, icon: "", subList: games });
      });
    });
    return categories;
  }

  async function getCategories() {
    var resp = await refreshAnonymousCookie();
    return buildCategories(parseCategoryTree(resp.bodyText || ""));
  }

  // ───────────────────────── 房间列表 ─────────────────────────

  function mapListRoom(item) {
    var room = item.room || {};
    var owner = room.owner || {};
    return {
      userName: String(owner.nickname || ""),
      roomTitle: String(room.title || ""),
      roomCover: firstURL(pick(room, ["cover", "url_list"], [])),
      userHeadImg: firstURL(pick(owner, ["avatar_thumb", "url_list"], [])),
      liveState: "live",
      userId: String(owner.id_str || room.owner_user_id || ""),
      roomId: String(item.web_rid || owner.web_rid || ""),
      liveWatchedCount: watchedCount(pick(room, ["room_view_stats", "display_value"], room.user_count_str))
    };
  }

  async function getRooms(payload) {
    var id = String(payload.id || RECOMMEND_ID);
    var page = Number(payload.page) || 1;
    var parts = id.split(",");
    var url = LIVE_ORIGIN + "/webcast/web/partition/detail/room/v2/?" + buildQuery({
      aid: "6383",
      app_name: "douyin_web",
      live_id: "1",
      device_platform: "web",
      language: "zh-CN",
      enter_from: "link_share",
      cookie_enabled: "true",
      screen_width: "1980",
      screen_height: "1080",
      browser_language: "zh-CN",
      browser_platform: "Win32",
      browser_name: "Edge",
      browser_version: "125.0.0.0",
      browser_online: "true",
      count: String(PAGE_SIZE),
      offset: String((page - 1) * PAGE_SIZE),
      partition: parts[0],
      partition_type: parts[1] || "1",
      req_from: "2"
    });
    var result = await getSignedJSON(url);
    var list = pick(result, ["data", "data"], []);
    var rooms = [];
    for (var i = 0; i < list.length; i++) {
      var room = mapListRoom(list[i]);
      if (room.roomId) rooms.push(room);
    }
    return rooms;
  }

  // ───────────────────────── 房间详情 ─────────────────────────

  // enter 接口：按 web_rid 拿房间全量信息（含 stream_url 与 room_id）。
  async function fetchEnterRoom(webRid) {
    var url = LIVE_ORIGIN + "/webcast/room/web/enter/?" + buildQuery({
      aid: "6383",
      app_name: "douyin_web",
      live_id: "1",
      device_platform: "web",
      language: "zh-CN",
      browser_language: "zh-CN",
      browser_platform: "Win32",
      browser_name: "Chrome",
      browser_version: "125.0.0.0",
      web_rid: webRid
    });
    var result = await getSignedJSON(url, { Referer: LIVE_ORIGIN + "/" + webRid });
    if ((!result.data || !result.data.data || !result.data.data.length) && hasLoginSession()) {
      // 登录态被风控 / 过期时退回匿名再试一次
      result = await getSignedJSON(url, { Referer: LIVE_ORIGIN + "/" + webRid }, { anonymous: true });
    }
    var data = result.data;
    if (!data || !data.data || !data.data.length) {
      var message = result.status_code === 0 || result.status_code === undefined
        ? "直播间不存在或暂不可访问"
        : "抖音返回错误(" + result.status_code + "): " + (result.status_msg || "");
      Host.raise("NOT_FOUND", message + " web_rid=" + webRid);
    }
    return { room: data.data[0], user: data.user || {} };
  }

  // reflow 接口：用一次性 room_id 反查主播 web_rid（分享链接里常见）。
  async function resolveWebRidByRoomId(roomId) {
    var url = "https://webcast.amemv.com/webcast/room/reflow/info/?" + buildQuery({
      type_id: "0",
      live_id: "1",
      room_id: roomId,
      sec_user_id: "",
      version_code: "99.99.99",
      app_id: "6383"
    });
    var result = parseJSON(await request({ url: url }), url);
    var webRid = String(pick(result, ["data", "room", "owner", "web_rid"], ""));
    if (!webRid) {
      Host.raise("NOT_FOUND", "未能通过 room_id 找到直播间: " + roomId);
    }
    return webRid;
  }

  async function normalizeWebRid(roomId) {
    var id = String(roomId || "").trim();
    if (!id) Host.raise("INVALID_ARGS", "房间号为空");
    return id.length > WEB_RID_MAX_LENGTH ? resolveWebRidByRoomId(id) : id;
  }

  function liveStateOf(room) {
    return Number(room.status) === 2 ? "live" : "close";
  }

  function mapEnterRoom(webRid, entry) {
    var room = entry.room;
    var owner = room.owner || entry.user || {};
    var fallbackUser = entry.user || {};
    return {
      userName: String(owner.nickname || fallbackUser.nickname || ""),
      roomTitle: String(room.title || ""),
      roomCover: firstURL(pick(room, ["cover", "url_list"], [])),
      userHeadImg: firstURL(pick(owner, ["avatar_thumb", "url_list"], pick(fallbackUser, ["avatar_thumb", "url_list"], []))),
      liveState: liveStateOf(room),
      userId: String(owner.id_str || fallbackUser.id_str || room.owner_user_id || ""),
      roomId: webRid,
      liveWatchedCount: watchedCount(pick(room, ["room_view_stats", "display_value"], room.user_count_str))
    };
  }

  async function getRoomDetail(payload) {
    var webRid = await normalizeWebRid(payload.roomId);
    return mapEnterRoom(webRid, await fetchEnterRoom(webRid));
  }

  async function getLiveState(payload) {
    var webRid = await normalizeWebRid(payload.roomId);
    var entry = await fetchEnterRoom(webRid);
    return { liveState: liveStateOf(entry.room) };
  }

  // ───────────────────────── 播放地址 ─────────────────────────

  function makeQuality(webRid, name, level, url, codeType, extra) {
    var title = name;
    if (extra && extra.resolution) title += " " + extra.resolution;
    if (extra && extra.codec === "h265") title += " H.265";
    return {
      roomId: webRid,
      title: title,
      qn: level,
      url: url,
      liveCodeType: codeType,
      liveType: PLATFORM_ID,
      userAgent: UA,
      headers: { Referer: LIVE_ORIGIN + "/" },
      requestContext: { level: String(level) },
      playbackHints: {
        streamFormat: codeType === "flv" ? "flv" : "hlsLive",
        latencyMode: "standard",
        isLive: true
      }
    };
  }

  function sdkInfo(main) {
    var raw = main && main.sdk_params;
    if (!raw) return {};
    try {
      var p = typeof raw === "string" ? JSON.parse(raw) : raw;
      var res = String(p.resolution || "");
      var m = /^(\d+)x(\d+)$/.exec(res);
      var label = m ? (Math.min(Number(m[1]), Number(m[2])) + "P") : "";
      return { resolution: label, codec: String(p.VCodec || p.vcodec || "").toLowerCase() };
    } catch (e) {
      return {};
    }
  }

  // stream_url.live_core_sdk_data.pull_data 里 options.qualities 列出档位，
  // stream_data 是一段 JSON 字符串，按 sdk_key 给出每档的 flv / hls 地址。
  // 老房间可能没有 stream_data，则退回 flv_pull_url / hls_pull_url_map（按清晰度从低到高排列）。
  function extractStreams(streamURL) {
    var pullData = pick(streamURL, ["live_core_sdk_data", "pull_data"], null);
    var qualities = pick(pullData, ["options", "qualities"], []);
    var streamData = pullData && pullData.stream_data ? String(pullData.stream_data) : "";
    var flv = [];
    var hls = [];

    if (streamData.charAt(0) === "{") {
      var byKey = pick(JSON.parse(streamData), ["data"], {});
      qualities.forEach(function (quality) {
        var main = pick(byKey, [quality.sdk_key, "main"], {});
        var info = sdkInfo(main);
        if (main.flv) flv.push({ name: quality.name, level: quality.level, url: String(main.flv), info: info });
        if (main.hls) hls.push({ name: quality.name, level: quality.level, url: String(main.hls), info: info });
      });
    } else {
      var flvList = Object.keys(streamURL.flv_pull_url || {}).map(function (k) { return streamURL.flv_pull_url[k]; });
      var hlsList = Object.keys(streamURL.hls_pull_url_map || {}).map(function (k) { return streamURL.hls_pull_url_map[k]; });
      qualities.forEach(function (quality) {
        var flvIndex = flvList.length - quality.level;
        var hlsIndex = hlsList.length - quality.level;
        if (flvIndex >= 0 && flvIndex < flvList.length) flv.push({ name: quality.name, level: quality.level, url: String(flvList[flvIndex]) });
        if (hlsIndex >= 0 && hlsIndex < hlsList.length) hls.push({ name: quality.name, level: quality.level, url: String(hlsList[hlsIndex]) });
      });
    }

    var byLevelDesc = function (a, b) { return b.level - a.level; };
    flv.sort(byLevelDesc);
    hls.sort(byLevelDesc);
    return { flv: flv, hls: hls };
  }

  async function getPlayback(payload) {
    var webRid = await normalizeWebRid(payload.roomId);
    var entry = await fetchEnterRoom(webRid);
    if (liveStateOf(entry.room) !== "live") {
      Host.raise("NOT_LIVE", "主播未开播");
    }
    var streams = extractStreams(entry.room.stream_url || {});
    if (!streams.flv.length && !streams.hls.length) {
      Host.raise("UPSTREAM", "未解析到任何播放地址");
    }

    var lines = [];
    if (streams.flv.length) {
      lines.push({
        cdn: "flv",
        displayName: "FLV 线路",
        qualitys: streams.flv.map(function (s) { return makeQuality(webRid, s.name, s.level, s.url, "flv", s.info); })
      });
    }
    if (streams.hls.length) {
      lines.push({
        cdn: "hls",
        displayName: "HLS 线路",
        qualitys: streams.hls.map(function (s) { return makeQuality(webRid, s.name, s.level, s.url, "m3u8", s.info); })
      });
    }
    return lines;
  }

  // ───────────────────────── 分享链接解析 ─────────────────────────

  function extractRoomIdentifier(text) {
    var patterns = [
      /live\.douyin\.com\/(\d+)/,
      /room_id=(\d+)/,
      /\/reflow\/(\d+)/,
      /\/live\/(\d+)/,
      /\b(\d{8,})\b/
    ];
    for (var i = 0; i < patterns.length; i++) {
      var match = patterns[i].exec(text);
      if (match) return match[1];
    }
    return "";
  }

  async function resolveShare(payload) {
    var code = String(payload.shareCode || "").trim();
    var text = code;
    // 短链需要跟随跳转后才能从最终 URL 里拿到房间号；宿主的 HTTP 桥会自动跟随并回传最终 url。
    var shortLink = /https?:\/\/v\.douyin\.com\/[\w-]+\/?/.exec(code);
    if (shortLink) {
      var resp = await request({ url: shortLink[0], headers: { Cookie: "" } });
      text = String(resp.url || "") + "\n" + (resp.bodyText || "").slice(0, 20000) + "\n" + code;
    }
    var identifier = extractRoomIdentifier(text);
    if (!identifier) {
      Host.raise("INVALID_ARGS", "无法从分享内容中识别抖音直播间");
    }
    return getRoomDetail({ roomId: identifier });
  }

  // ───────────────────────── 搜索 ─────────────────────────

  function hasLoginSession() {
    var cookie = "";
    try { cookie = Host.session.getCookieHeader(PLATFORM_ID) || ""; } catch (e) { cookie = ""; }
    return /(^|;\s*)sessionid(_ss)?=/.test(cookie);
  }

  function mapSearchRoom(item) {
    var raw = pick(item, ["lives", "rawdata"], "");
    var data = typeof raw === "string" ? JSON.parse(raw) : (raw || {});
    var owner = data.owner || {};
    return {
      userName: String(owner.nickname || ""),
      roomTitle: String(data.title || ""),
      roomCover: firstURL(pick(data, ["cover", "url_list"], [])),
      userHeadImg: firstURL(pick(owner, ["avatar_thumb", "url_list"], [])),
      liveState: Number(data.status) === 2 || data.status === undefined ? "live" : "close",
      userId: String(owner.id_str || ""),
      roomId: String(owner.web_rid || ""),
      liveWatchedCount: watchedCount(pick(data, ["stats", "total_user"], pick(data, ["room_view_stats", "display_value"], undefined)))
    };
  }

  function searchURL(keyword, page, count) {
    return "https://www.douyin.com/aweme/v1/web/live/search/?" + buildQuery({
      device_platform: "webapp",
      aid: "6383",
      channel: "channel_pc_web",
      search_channel: "aweme_live",
      keyword: keyword,
      search_source: "switch_tab",
      query_correct_type: "1",
      is_filter_search: "0",
      from_group_id: "",
      offset: String((page - 1) * count),
      count: String(count),
      pc_client_type: "1",
      version_code: "170400",
      version_name: "17.4.0",
      cookie_enabled: "true",
      screen_width: "1980",
      screen_height: "1080",
      browser_language: "zh-CN",
      browser_platform: "Win32",
      browser_name: "Edge",
      browser_version: "125.0.0.0",
      browser_online: "true",
      engine_name: "Blink",
      engine_version: "125.0.0.0",
      os_name: "Windows",
      os_version: "10",
      cpu_core_num: "12",
      device_memory: "8",
      platform: "PC",
      downlink: "10",
      effective_type: "4g",
      round_trip_time: "100",
      webid: randomDigits(19)
    });
  }

  // 用宿主保存的登录 Cookie 调搜索接口（authMode=platform_cookie 时宿主负责注入 Cookie）。
  async function requestSearch(keyword, page, count) {
    var url = searchURL(keyword, page, count);
    var resp = await request({
      url: signURL(url),
      authMode: "platform_cookie",
      platformId: PLATFORM_ID,
      headers: {
        Accept: "application/json, text/plain, */*",
        Referer: "https://www.douyin.com/search/" + encodeURIComponent(keyword) + "?type=live"
      }
    });
    return parseJSON(resp, url);
  }

  // 关键词搜索接口自 2025 年起要求登录态；房间号 / 直播间链接不受影响，直接走详情解析。
  async function search(payload) {
    var keyword = String(payload.keyword || "").trim();
    var page = Number(payload.page) || 1;
    if (!keyword) return [];

    if (/^\d{6,}$/.test(keyword) || /douyin\.com|amemv\.com/.test(keyword)) {
      if (page > 1) return [];
      try {
        return [await resolveShare({ shareCode: keyword })];
      } catch (e) {
        return [];
      }
    }

    if (!hasLoginSession()) {
      Host.raise("AUTH_REQUIRED", "抖音关键词搜索需要登录账号。请在「平台账号」里登录抖音，或直接输入房间号 / 粘贴直播间链接");
    }

    var result = await requestSearch(keyword, page, 10);
    if (result.status_code === 2483) {
      Host.raise("AUTH_REQUIRED", "抖音登录态已失效，请重新登录后再搜索");
    }
    if (result.status_code && result.status_code !== 0) {
      Host.raise("UPSTREAM", "抖音搜索失败(" + result.status_code + "): " + (result.status_msg || ""));
    }
    var rooms = [];
    (result.data || []).forEach(function (item) {
      try {
        var room = mapSearchRoom(item);
        if (room.roomId) rooms.push(room);
      } catch (e) { /* 非直播间卡片，跳过 */ }
    });
    return rooms;
  }

  // ───────────────────────── 凭证（仅搜索用到） ─────────────────────────

  // Cookie 本身由宿主保存并在 authMode=platform_cookie 的请求里注入，插件侧无需持有。
  function setCredential(payload) {
    var cookie = String(pick(payload, ["credential", "cookie"], "")).trim();
    return { ok: true, status: { state: cookie ? "unknown" : "missing" } };
  }

  function clearCredential() {
    return { ok: true };
  }

  // 用一次最小搜索探测登录态：2483 即未登录/已失效。
  async function validateCredential(payload) {
    var cookie = String(pick(payload, ["credential", "cookie"], "")).trim();
    if (!hasLoginSession() && !/(^|;\s*)sessionid(_ss)?=/.test(cookie)) {
      return { state: "invalid", message: "Cookie 缺少 sessionid 字段，请重新扫码登录" };
    }
    try {
      var result = await requestSearch("直播", 1, 1);
      if (result.status_code === 2483) {
        return { state: "expired", message: "抖音登录态已失效" };
      }
      if (result.status_code && result.status_code !== 0) {
        return { state: "unknown", message: "抖音返回 " + result.status_code + "：" + (result.status_msg || "") };
      }
      return { state: "valid", message: "登录有效（搜索 + 登录态取流已启用）" };
    } catch (e) {
      return { state: "unknown", message: String(e && e.message ? e.message : e) };
    }
  }

  // ───────────────────────── 弹幕 ─────────────────────────

  // 弹幕 WebSocket 的 signature 由 webmssdk 对 X-MS-STUB（参数串的 md5）计算得出，
  // 参数顺序与首页 RSC 数据里的 websocketKey 一致。含 '-' / '=' 的结果服务端不认，重算即可。
  function danmakuSignature(roomId, userUniqueId) {
    var params = {
      live_id: "1",
      aid: "6383",
      version_code: 180800,
      webcast_sdk_version: "1.3.0",
      room_id: roomId,
      sub_room_id: "",
      sub_channel_id: "",
      did_rule: "3",
      user_unique_id: userUniqueId,
      device_platform: "web",
      device_type: "",
      ac: "",
      identity: "audience"
    };
    var stub = Host.crypto.md5(Object.keys(params).map(function (k) { return k + "=" + params[k]; }).join(","));
    /* global getMSSDKSignature */
    var signature = "";
    for (var attempt = 0; attempt < 20; attempt++) {
      signature = String(getMSSDKSignature(stub, UA) || "");
      if (signature && signature.indexOf("-") < 0 && signature.indexOf("=") < 0) break;
    }
    return signature;
  }

  function danmakuURL(roomId, userUniqueId) {
    return "wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?" + buildQuery({
      app_name: "douyin_web",
      version_code: "180800",
      webcast_sdk_version: "1.3.0",
      update_version_code: "1.3.0",
      compress: "gzip",
      cursor: "h-1_t-" + Date.now() + "_r-1_d-1_u-1",
      host: LIVE_ORIGIN,
      aid: "6383",
      live_id: "1",
      did_rule: "3",
      debug: "false",
      maxCacheMessageNumber: "20",
      endpoint: "live_pc",
      support_wrds: "1",
      im_path: "/webcast/im/fetch/",
      user_unique_id: userUniqueId,
      device_platform: "web",
      cookie_enabled: "true",
      screen_width: "1920",
      screen_height: "1080",
      browser_language: "zh-CN",
      browser_platform: "Win32",
      browser_name: "Mozilla",
      browser_version: UA.replace("Mozilla/", ""),
      browser_online: "true",
      tz_name: "Asia/Shanghai",
      identity: "audience",
      room_id: roomId,
      heartbeatDuration: "0",
      signature: danmakuSignature(roomId, userUniqueId)
    });
  }

  async function getDanmaku(payload) {
    var webRid = await normalizeWebRid(payload.roomId);
    var entry = await fetchEnterRoom(webRid);
    var roomId = String(entry.room.id_str || "");
    if (!roomId) {
      Host.raise("UPSTREAM", "未获取到直播间 room_id，无法连接弹幕");
    }
    var userUniqueId = randomDigits(12);
    return {
      args: { roomId: roomId, webRid: webRid },
      headers: {
        "User-Agent": UA,
        "Cookie": anonymousCookie,
        "Origin": LIVE_ORIGIN
      },
      transport: {
        kind: "websocket",
        url: danmakuURL(roomId, userUniqueId),
        frameType: "binary"
      },
      runtime: { driver: "plugin_js_v1" }
    };
  }

  function bytesToBase64(bytes) {
    var binary = "";
    var chunkSize = 0x2000;
    for (var i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.slice(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    var binary = atob(b64);
    var bytes = [];
    for (var i = 0; i < binary.length; i++) bytes.push(binary.charCodeAt(i) & 0xff);
    return bytes;
  }

  /* global DouyinDanmuCodec */
  function heartbeatWrite() {
    return { kind: "binary", bytesBase64: bytesToBase64(DouyinDanmuCodec.heartbeatPacket()) };
  }

  var danmakuSessions = {};

  function createDanmakuSession(payload) {
    danmakuSessions[payload.connectionId] = { roomId: String(payload.roomId || "") };
    return { ok: true };
  }

  function onDanmakuOpen(payload) {
    if (!danmakuSessions[payload.connectionId]) return { ok: false };
    return {
      ok: true,
      writes: [heartbeatWrite()],
      timer: { mode: "heartbeat", intervalMs: 10000 }
    };
  }

  function onDanmakuTick() {
    return { writes: [heartbeatWrite()] };
  }

  function onDanmakuFrame(payload) {
    if (payload.frameType !== "binary" || !payload.bytesBase64) {
      return {};
    }
    var result = DouyinDanmuCodec.parseFrame(base64ToBytes(payload.bytesBase64));
    var out = { messages: result.messages || [] };
    if (result.ackPacket && result.ackPacket.length) {
      out.writes = [{ kind: "binary", bytesBase64: bytesToBase64(result.ackPacket) }];
    }
    return out;
  }

  function destroyDanmakuSession(payload) {
    delete danmakuSessions[payload.connectionId];
  }

  // ───────────────────────── 导出 ─────────────────────────

  globalThis.LiveParsePlugin = {
    apiVersion: 1,
    getCategories: getCategories,
    getRooms: getRooms,
    search: search,
    getRoomDetail: getRoomDetail,
    getLiveState: getLiveState,
    getPlayback: getPlayback,
    resolveShare: resolveShare,
    setCredential: setCredential,
    clearCredential: clearCredential,
    validateCredential: validateCredential,
    getDanmaku: getDanmaku,
    createDanmakuSession: createDanmakuSession,
    onDanmakuOpen: onDanmakuOpen,
    onDanmakuTick: onDanmakuTick,
    onDanmakuFrame: onDanmakuFrame,
    destroyDanmakuSession: destroyDanmakuSession
  };
})();
