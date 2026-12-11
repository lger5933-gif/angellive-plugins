// AngelLive 哔哩哔哩直播插件 v2.0.0
// 参考: dart_simple_live (https://github.com/xiaoyaocz/dart_simple_live) 的 BilibiliSite，
// 结合 MoYuM/angellive-plugins 的斗鱼插件结构移植而成。
//
// v2.0.0 重点（画质 + 稳定性，前提是登录）：
// - 登录：取流 getRoomPlayInfo 带 authMode:"platform_cookie"，宿主有 B 站登录态（SESSDATA）
//   时注入 Cookie，解锁原画 / 蓝光 / 4K（匿名会被服务端静默降到超清 720P30）。
//   登录态请求失败（Cookie 失效 / 风控）时自动退回匿名请求，保证一定能出流。
// - 稳定：只请求「当前要播的那一档」，不再开播前把所有档位逐个签一遍（旧做法慢、且签好的
//   地址放久了会过期 → 播放器 403「没有访问资源的许可」）。所有档位都带
//   playbackHints.selectionBehavior = "refreshOnSelect"，切换清晰度 / 宿主自动重连时现签现播。
// - 多线路：每个 CDN 节点单独成一条线路（FLV 优先，HLS-TS / HLS-fMP4 备选），mcdn(P2P) 节点不用。
// - 扫码登录：manifest 声明 loginFlow（网页扫码）与 loginChallenge（原生二维码，
//   官方 AngelLive 宿主可用）；Lgerkino 宿主走原生 B 站扫码页，Cookie 自动共享给本插件。
//
// 其余接口策略（2026-12-10 沙盒实测，见仓库 README）：
// - 分类 room/v1/Area/getList、房间列表 room/v1/area/getRoomList（老接口，无需签名）
// - 搜索 x/web-interface/search/type?search_type=live；详情 getInfoByRoom（WBI）
// - 浏览类接口一律不带 Cookie（实测带 spi 下发的 buvid3 会触发 403），只有取流与登录校验带登录态。
// - 弹幕 getDanmuInfo（WBI）+ wss://<host>/sub，protover=2（zlib，pako 解压）

(function () {
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  var REFERER = "https://live.bilibili.com/";
  var RECOMMEND_ID = "0";

  // ───────────────────────── HTTP 封装 ─────────────────────────

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function httpGet(url, extraHeaders) {
    var headers = Object.assign({ "user-agent": UA, "referer": REFERER }, extraHeaders || {});
    var resp = await Host.http.request({ url: url, method: "GET", headers: headers, timeout: 15 });
    if (resp.status === 403 || resp.status === 412 || resp.status === 429) {
      // B站对同一 IP 高频请求会临时风控（403/412），等 2 秒重试一次；
      // 手机 residential IP 上很少触发，数据中心 IP 上较常见。
      await sleep(2000);
      resp = await Host.http.request({ url: url, method: "GET", headers: headers, timeout: 15 });
    }
    if (resp.status < 200 || resp.status >= 300) {
      Host.raise("NETWORK", "HTTP " + resp.status + ": " + url);
    }
    return resp.bodyText;
  }

  async function httpGetJSON(url, extraHeaders) {
    var text = await httpGet(url, extraHeaders);
    try {
      return JSON.parse(text);
    } catch (e) {
      Host.raise("PARSE", "响应不是合法 JSON: " + url);
    }
  }

  // ───────────────────────── WBI 签名 ─────────────────────────

  var MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
    26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
    20, 34, 44, 52
  ];
  var wbiKeys = null;
  var wbiKeysTried = false;

  function getMixinKey(origin) {
    var out = "";
    for (var i = 0; i < MIXIN_KEY_ENC_TAB.length; i++) out += origin.charAt(MIXIN_KEY_ENC_TAB[i]);
    return out.substring(0, 32);
  }

  async function getWbiKeys() {
    if (wbiKeysTried) return wbiKeys;
    wbiKeysTried = true;
    var resp = await httpGetJSON("https://api.bilibili.com/x/web-interface/nav");
    var imgUrl = resp.data && resp.data.wbi_img && resp.data.wbi_img.img_url;
    var subUrl = resp.data && resp.data.wbi_img && resp.data.wbi_img.sub_url;
    if (!imgUrl || !subUrl) {
      Host.raise("UPSTREAM", "获取 WBI 密钥失败");
    }
    var imgKey = imgUrl.substring(imgUrl.lastIndexOf("/") + 1).split(".")[0];
    var subKey = subUrl.substring(subUrl.lastIndexOf("/") + 1).split(".")[0];
    wbiKeys = getMixinKey(imgKey + subKey);
    return wbiKeys;
  }

  function splitQuery(url) {
    var qIndex = url.indexOf("?");
    var params = {};
    if (qIndex >= 0) {
      var pairs = url.substring(qIndex + 1).split("&");
      for (var i = 0; i < pairs.length; i++) {
        var kv = pairs[i].split("=");
        if (kv[0]) params[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || "");
      }
      url = url.substring(0, qIndex);
    }
    return { base: url, params: params };
  }

  // 给 URL 加上 wts + w_rid（WBI 签名），返回完整 URL
  async function wbiSign(url) {
    var mixinKey = await getWbiKeys();
    var parts = splitQuery(url);
    var params = parts.params;
    params.wts = String(Math.floor(Date.now() / 1000));
    var keys = Object.keys(params).sort();
    var query = [];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      query.push(k + "=" + encodeURIComponent(String(params[k]).replace(/[!'()*]/g, "")));
    }
    params.w_rid = md5(query.join("&") + mixinKey);
    var out = [];
    var allKeys = Object.keys(params);
    for (var j = 0; j < allKeys.length; j++) {
      out.push(encodeURIComponent(allKeys[j]) + "=" + encodeURIComponent(params[allKeys[j]]));
    }
    return parts.base + "?" + out.join("&");
  }

  async function httpGetJSONSigned(url) {
    var signed = await wbiSign(url);
    var result = await httpGetJSON(signed);
    if (result.code !== 0) {
      Host.raise("UPSTREAM", "B站接口返回 code=" + result.code + ": " + url);
    }
    return result;
  }

  // ───────────────────────── 分类 ─────────────────────────

  async function getCategories() {
    var result = await httpGetJSON(
      "https://api.live.bilibili.com/room/v1/Area/getList?need_entrance=1&parent_id=0");
    if (result.code !== 0) {
      Host.raise("UPSTREAM", "获取分类失败 code=" + result.code);
    }
    var categories = [{
      id: RECOMMEND_ID,
      title: "推荐",
      icon: "",
      // 二级分类 UI 需要至少一个子项才会触发房间列表请求（斗鱼插件同款坑）。
      subList: [{ id: RECOMMEND_ID, parentId: RECOMMEND_ID, title: "推荐", icon: "" }]
    }];
    var data = result.data || [];
    for (var i = 0; i < data.length; i++) {
      var c1 = data[i];
      var subList = [];
      var list = c1.list || [];
      for (var j = 0; j < list.length; j++) {
        var c2 = list[j];
        subList.push({
          id: String(c2.id),
          parentId: String(c1.id),
          title: String(c2.name || ""),
          icon: String(c2.pic || "")
        });
      }
      categories.push({
        id: String(c1.id),
        title: String(c1.name || ""),
        icon: "",
        subList: subList
      });
    }
    return categories;
  }

  // ───────────────────────── 房间列表 / 推荐 ─────────────────────────

  function mapRoomItem(item) {
    return {
      userName: String(item.uname || ""),
      roomTitle: String(item.title || ""),
      roomCover: String(item.cover || item.user_cover || ""),
      userHeadImg: String(item.face || ""),
      liveState: "live",
      userId: String(item.uid || ""),
      roomId: String(item.roomid || ""),
      liveWatchedCount: item.online !== undefined ? String(item.online) : undefined
    };
  }

  async function getRooms(payload) {
    var id = String(payload.id || "");
    var page = payload.page || 1;
    var parentAreaId = 0;
    var areaId = 0;
    if (id !== RECOMMEND_ID && id !== "") {
      // 老接口 parent_area_id=0 也能按 area_id 查（实测），所以只用子分区 id 即可。
      areaId = id;
    }
    var url = "https://api.live.bilibili.com/room/v1/area/getRoomList?platform=web" +
      "&parent_area_id=" + parentAreaId + "&cate_id=0&area_id=" + areaId +
      "&sort_type=online&page=" + page + "&page_size=30";
    var result = await httpGetJSON(url);
    if (result.code !== 0) {
      Host.raise("UPSTREAM", "获取房间列表失败 code=" + result.code);
    }
    var rooms = [];
    var list = result.data || [];
    for (var i = 0; i < list.length; i++) rooms.push(mapRoomItem(list[i]));
    return rooms;
  }

  // ───────────────────────── 搜索 ─────────────────────────

  function stripEmTags(s) {
    return String(s || "").replace(/<[^>]*>/g, "");
  }

  async function search(payload) {
    var keyword = String(payload.keyword || "").trim();
    var page = payload.page || 1;
    // 纯数字直接当房间号查详情（短号也能解析出真实房间号）。
    if (/^\d+$/.test(keyword)) {
      try {
        return [await getRoomDetail({ roomId: keyword })];
      } catch (e) {
        return [];
      }
    }
    var url = "https://api.bilibili.com/x/web-interface/search/type?search_type=live" +
      "&keyword=" + encodeURIComponent(keyword) + "&page=" + page;
    var result = await httpGetJSON(url);
    if (result.code !== 0) {
      Host.raise("UPSTREAM", "搜索失败 code=" + result.code + "（B站搜索接口偶发 412 风控，重试或改输房间号）");
    }
    var rooms = [];
    var list = (result.data && result.data.result && result.data.result.live_room) || [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      rooms.push({
        userName: String(item.uname || ""),
        roomTitle: stripEmTags(item.title),
        roomCover: "https:" + String(item.cover || ""),
        userHeadImg: "",
        liveState: item.live_status === 1 ? "live" : "unknow",
        userId: String(item.uid || ""),
        roomId: String(item.roomid || "")
      });
    }
    return rooms;
  }

  // ───────────────────────── 房间详情 / 直播状态 ─────────────────────────

  // 弹幕连接信息缓存：getRoomDetail 时顺手拿到，供 getDanmaku 用
  var danmuInfoCache = {};

  async function fetchRoomInfo(roomId) {
    var result = await httpGetJSONSigned(
      "https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom?room_id=" + roomId);
    return result.data || {};
  }

  async function fetchDanmuInfo(roomId) {
    if (danmuInfoCache[roomId]) return danmuInfoCache[roomId];
    var result = await httpGetJSONSigned(
      "https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?id=" + roomId);
    var info = {
      token: String((result.data && result.data.token) || ""),
      hosts: ((result.data && result.data.host_list) || []).map(function (h) { return String(h.host || ""); })
    };
    danmuInfoCache[roomId] = info;
    return info;
  }

  async function getRoomDetail(payload) {
    var roomId = String(payload.roomId || "");
    var data = await fetchRoomInfo(roomId);
    var roomInfo = data.room_info || {};
    var anchorInfo = (data.anchor_info && data.anchor_info.base_info) || {};
    var realRoomId = String(roomInfo.room_id || roomId);
    // 顺手拿弹幕信息（失败不阻塞详情展示）
    try { await fetchDanmuInfo(realRoomId); } catch (e) { /* 弹幕稍后重试 */ }
    return {
      userName: String(anchorInfo.uname || ""),
      roomTitle: String(roomInfo.title || ""),
      roomCover: String(roomInfo.cover || ""),
      userHeadImg: String(anchorInfo.face || ""),
      liveState: roomInfo.live_status === 1 ? "live" : "close",
      userId: String(anchorInfo.uid || ""),
      roomId: realRoomId,
      liveWatchedCount: roomInfo.online !== undefined ? String(roomInfo.online) : undefined
    };
  }

  async function getLiveState(payload) {
    var roomId = String(payload.roomId || "");
    var result = await httpGetJSON(
      "https://api.live.bilibili.com/room/v1/Room/get_info?room_id=" + roomId,
      {});
    var liveStatus = result.data && result.data.live_status;
    return { liveState: liveStatus === 1 ? "live" : "close" };
  }

  // ───────────────────────── 登录态 ─────────────────────────

  function cookieHeader() {
    try { return String(Host.session.getCookieHeader("bilibili") || ""); } catch (e) { return ""; }
  }

  function hasLogin() {
    return /(^|;\s*)SESSDATA=[^;]+/.test(cookieHeader());
  }

  // ───────────────────────── 播放地址（v2.0.0） ─────────────────────────

  var QN_NAMES = { 30000: "杜比", 20000: "4K", 10000: "原画", 401: "蓝光杜比", 400: "蓝光", 250: "超清", 150: "高清", 80: "流畅" };
  var DEFAULT_QN = 10000;

  async function requestPlayInfo(roomId, qn, useLogin) {
    var url = "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo" +
      "?room_id=" + encodeURIComponent(roomId) +
      "&protocol=0,1&format=0,1,2&codec=0,1&qn=" + qn +
      "&platform=web&ptype=8&dolby=5&panorama=1";
    var req = {
      url: url,
      method: "GET",
      headers: { "user-agent": UA, "referer": REFERER, "origin": "https://live.bilibili.com" },
      timeout: 15
    };
    if (useLogin) req.authMode = "platform_cookie";
    var resp = await Host.http.request(req);
    if (resp.status === 412 || resp.status === 429 || (resp.status === 403 && !useLogin)) {
      await sleep(1500);
      resp = await Host.http.request(req);
    }
    if (resp.status < 200 || resp.status >= 300) {
      Host.raise("NETWORK", "HTTP " + resp.status + ": getRoomPlayInfo");
    }
    var result;
    try { result = JSON.parse(resp.bodyText); } catch (e) { Host.raise("PARSE", "getRoomPlayInfo 响应不是 JSON"); }
    if (result.code !== 0 || !result.data) {
      Host.raise("UPSTREAM", "获取播放地址失败 code=" + result.code + " " + (result.message || ""));
    }
    if (result.data.live_status !== undefined && result.data.live_status !== 1) {
      Host.raise("NOT_LIVE", "主播未开播");
    }
    if (!result.data.playurl_info || !result.data.playurl_info.playurl) {
      Host.raise("NOT_LIVE", "主播未开播或暂无播放地址");
    }
    return result.data.playurl_info;
  }

  // 登录态优先，失败（Cookie 失效、-352 风控等）自动退回匿名，保证出流。
  async function fetchPlayInfo(roomId, qn) {
    if (hasLogin()) {
      try {
        return { info: await requestPlayInfo(roomId, qn, true), loggedIn: true };
      } catch (e) {
        if (e && e.code === "NOT_LIVE") throw e;
      }
    }
    return { info: await requestPlayInfo(roomId, qn, false), loggedIn: false };
  }

  // 把 playurl 拆成「格式 × CDN 节点」的候选：
  // [{ key, format: "flv"|"ts"|"fmp4", codec, host, url, currentQn, acceptQn }]
  function collectCandidates(playurl) {
    var out = [];
    var streams = (playurl && playurl.stream) || [];
    for (var s = 0; s < streams.length; s++) {
      var formats = streams[s].format || [];
      for (var f = 0; f < formats.length; f++) {
        var fmt = formats[f];
        var codecs = fmt.codec || [];
        for (var c = 0; c < codecs.length; c++) {
          var codec = codecs[c];
          var urlInfos = codec.url_info || [];
          for (var u = 0; u < urlInfos.length; u++) {
            var host = String(urlInfos[u].host || "");
            if (!host) continue;
            out.push({
              format: String(fmt.format_name || ""),
              codec: String(codec.codec_name || ""),
              host: host,
              url: host + String(codec.base_url || "") + String(urlInfos[u].extra || ""),
              currentQn: Number(codec.current_qn || 0),
              acceptQn: (codec.accept_qn || []).map(Number)
            });
          }
        }
      }
    }
    return out;
  }

  function isMcdn(host) {
    return /mcdn|szbdyd|:\d{4,5}$/i.test(host);
  }

  function shortHost(host) {
    var m = /^https?:\/\/([^\/:]+)/.exec(host);
    var h = m ? m[1] : host;
    var g = /(cn-[a-z]+-[a-z]+-\d+-\d+|gotcha\d+|[a-z]+\d*)\./i.exec(h);
    return g ? g[1] : h;
  }

  // 线路顺序：FLV(AVC) > HLS-TS(AVC) > HLS-fMP4(AVC) > HLS-fMP4(HEVC)。
  // 线路 cdn 用「格式-序号」这种稳定 ID，宿主重签后能按 cdn 对回同一条线路（节点域名每次会变）。
  var FORMAT_ORDER = [
    { format: "flv", codec: "avc", id: "flv", label: "FLV", codeType: "flv", streamFormat: "flv" },
    { format: "ts", codec: "avc", id: "hls", label: "HLS", codeType: "m3u8", streamFormat: "hls" },
    { format: "fmp4", codec: "avc", id: "fmp4", label: "HLS-fMP4", codeType: "m3u8", streamFormat: "hls" },
    { format: "fmp4", codec: "hevc", id: "fmp4hevc", label: "HLS-fMP4 H.265", codeType: "m3u8", streamFormat: "hls" }
  ];
  var MAX_NODES_PER_FORMAT = 2;

  function buildRoutes(roomId, info, loggedIn, requestedQn) {
    var playurl = info.playurl;
    var qnDesc = {};
    var gq = playurl.g_qn_desc || [];
    for (var i = 0; i < gq.length; i++) qnDesc[Number(gq[i].qn)] = String(gq[i].desc || "");
    var nameOf = function (qn) { return qnDesc[qn] || QN_NAMES[qn] || ("清晰度 " + qn); };

    var all = collectCandidates(playurl);
    var routes = [];
    for (var k = 0; k < FORMAT_ORDER.length; k++) {
      var spec = FORMAT_ORDER[k];
      var cands = all.filter(function (x) { return x.format === spec.format && x.codec === spec.codec; });
      if (cands.length === 0) continue;
      var good = cands.filter(function (x) { return !isMcdn(x.host); });
      if (good.length > 0) cands = good;
      // 同一节点去重
      var seenHost = {};
      cands = cands.filter(function (x) { if (seenHost[x.host]) return false; seenHost[x.host] = true; return true; });

      for (var n = 0; n < cands.length && n < MAX_NODES_PER_FORMAT; n++) {
        var cand = cands[n];
        var actualQn = cand.currentQn || requestedQn;
        var accept = cand.acceptQn.length ? cand.acceptQn.slice() : [actualQn];
        if (accept.indexOf(actualQn) < 0) accept.unshift(actualQn);
        // 当前真正签到的那一档放第一个（宿主默认播第一档），其余按清晰度从高到低
        accept.sort(function (a, b) { return b - a; });
        accept = [actualQn].concat(accept.filter(function (q) { return q !== actualQn; }));

        var qualitys = accept.map(function (qn) {
          var title = nameOf(qn);
          if (qn > actualQn && qn === requestedQn) title += loggedIn ? "（暂不可用）" : "（需登录）";
          else if (qn > actualQn && !loggedIn && qn >= 400) title += "（需登录）";
          return {
            roomId: roomId,
            title: title,
            qn: qn,
            // 非当前档位先放当前地址占位，选择时宿主按 refreshOnSelect 重新签名
            url: cand.url,
            liveCodeType: spec.codeType,
            liveType: "bilibili",
            userAgent: UA,
            headers: { referer: REFERER, origin: "https://live.bilibili.com" },
            requestContext: { qn: String(qn), format: spec.id },
            playbackHints: {
              streamFormat: spec.streamFormat,
              latencyMode: "standard",
              isLive: true,
              selectionBehavior: "refreshOnSelect"
            }
          };
        });

        routes.push({
          cdn: spec.id + "-" + (n + 1),
          displayName: spec.label + " · " + shortHost(cand.host) + (loggedIn ? "" : " · 未登录"),
          requestContext: { cdn: spec.id + "-" + (n + 1) },
          qualitys: qualitys
        });
      }
    }
    return routes;
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    if (!roomId) Host.raise("INVALID_ARGS", "房间号为空");
    var requestedQn = Number(payload.qn || 0) || DEFAULT_QN;
    var res = await fetchPlayInfo(roomId, requestedQn);
    var routes = buildRoutes(roomId, res.info, res.loggedIn, requestedQn);
    if (routes.length === 0) {
      Host.raise("UPSTREAM", "未获取到任何可用播放地址（房间可能已下播）");
    }
    // 宿主重签时传回 cdn：把同一条线路排到第一位
    var wantCdn = String(payload.cdn || "");
    if (wantCdn) {
      for (var i = 0; i < routes.length; i++) {
        if (routes[i].cdn === wantCdn) {
          var hit = routes.splice(i, 1)[0];
          routes.unshift(hit);
          break;
        }
      }
    }
    return routes;
  }

  // ───────────────────────── 凭证 / 扫码登录 ─────────────────────────

  // Cookie 由宿主保存并在 authMode=platform_cookie 的请求里注入，插件侧不持有。
  function setCredential(payload) {
    var cookie = String((payload && (payload.credential || payload.cookie)) || "").trim();
    return { ok: true, status: { state: cookie || hasLogin() ? "unknown" : "missing" } };
  }

  function clearCredential() {
    return { ok: true };
  }

  async function validateCredential(payload) {
    try {
      var resp = await Host.http.request({
        url: "https://api.bilibili.com/x/web-interface/nav",
        method: "GET",
        headers: { "user-agent": UA, "referer": "https://www.bilibili.com/" },
        authMode: "platform_cookie",
        timeout: 12
      });
      var result = JSON.parse(resp.bodyText || "{}");
      if (result.code === 0 && result.data && result.data.isLogin) {
        var vip = result.data.vipStatus === 1 ? " · 大会员" : "";
        return { state: "valid", message: "已登录：" + String(result.data.uname || "") + vip + "（可解锁原画）", uid: String(result.data.mid || "") };
      }
      if (result.code === -101 || (result.data && result.data.isLogin === false)) {
        return { state: "expired", message: "B 站登录态无效或已过期，请重新扫码" };
      }
      return { state: "unknown", message: "B 站返回 code=" + result.code };
    } catch (e) {
      return { state: "unknown", message: String(e && e.message ? e.message : e) };
    }
  }

  // 官方 AngelLive 宿主的二维码登录挑战（loginChallenge 协议 v2，login_transaction 事务 Cookie Jar）。
  // Lgerkino 宿主不走这里（用原生 B 站扫码页），宿主不支持事务时抛 UNSUPPORTED 回退网页登录。
  var loginChallenges = {};

  function requireLoginTransaction() {
    var caps = (typeof Host !== "undefined" && Host.capabilities) || {};
    if (!caps.loginTransaction) Host.raise("UNSUPPORTED", "宿主不支持登录事务，请改用网页扫码登录");
  }

  async function passportGet(url, transactionId) {
    var resp = await Host.http.request({
      url: url,
      method: "GET",
      headers: { "user-agent": UA, "referer": "https://passport.bilibili.com/login" },
      authMode: "login_transaction",
      transactionId: transactionId,
      timeout: 12
    });
    if (resp.status < 200 || resp.status >= 300) Host.raise("NETWORK", "HTTP " + resp.status);
    try { return JSON.parse(resp.bodyText || "{}"); } catch (e) { Host.raise("PARSE", "登录接口返回非 JSON"); }
  }

  async function createLoginChallenge(payload) {
    requireLoginTransaction();
    var tx = String(payload.transactionId || "");
    var result = await passportGet("https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header", tx);
    if (result.code !== 0 || !result.data || !result.data.qrcode_key) {
      Host.raise("UPSTREAM", "生成二维码失败 code=" + result.code);
    }
    var challengeId = "bili-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
    loginChallenges[challengeId] = { key: String(result.data.qrcode_key), tx: tx };
    return {
      kind: "qrcode",
      challengeId: challengeId,
      qrContent: String(result.data.url),
      initialPollDelayMs: 1500,
      pollIntervalMs: 2000,
      expiresAt: Date.now() + 170000,
      hint: "打开哔哩哔哩 App 扫码，并在手机上确认登录"
    };
  }

  async function pollLoginChallenge(payload) {
    var ch = loginChallenges[String(payload.challengeId || "")];
    if (!ch) return { state: "failed", rawStatus: -1, message: "二维码已失效，请刷新" };
    var result = await passportGet(
      "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=" +
      encodeURIComponent(ch.key) + "&source=main-fe-header", ch.tx);
    var code = result.data ? Number(result.data.code) : -1;
    if (code === 0) {
      // 登录成功：poll 响应的 Set-Cookie（SESSDATA / bili_jct / DedeUserID）已被宿主吸收进事务 Jar
      delete loginChallenges[String(payload.challengeId)];
      return { state: "confirmed", rawStatus: 0, message: "登录成功" };
    }
    if (code === 86101) return { state: "waiting", rawStatus: code, message: "" };
    if (code === 86090) return { state: "scanned", rawStatus: code, message: "已扫码，请在手机上确认" };
    if (code === 86038) return { state: "expired", rawStatus: code, message: "二维码已过期" };
    return { state: "failed", rawStatus: code, message: String((result.data && result.data.message) || result.message || "登录失败") };
  }

  function cancelLoginChallenge(payload) {
    delete loginChallenges[String((payload && payload.challengeId) || "")];
    return { ok: true };
  }

  // ───────────────────────── 分享码解析 ─────────────────────────

  async function resolveShare(payload) {
    var code = String(payload.shareCode || "");
    var match = code.match(/live\.bilibili\.com\/(\d+)/) || code.match(/(\d{6,})/);
    if (!match) {
      Host.raise("INVALID_ARGS", "无法从分享内容中识别房间号");
    }
    return getRoomDetail({ roomId: match[1] });
  }

  // ───────────────────────── 弹幕 ─────────────────────────
  // 协议：wss://<host>/sub，16 字节大端包头（长度/头长/版本/操作/序号），
  // 认证包 op=7，JSON {uid, roomid, protover:2, platform:"web", type:2, key:token}；
  // 心跳 op=2 空包；op=5 为消息，ver=2 时 body 经 zlib 压缩（pako 解压），
  // 解压后是多个带包头的内层包，逐个解析 JSON，cmd 为 DANMU_MSG 的即弹幕。

  function writeInt32BE(bytes, value) {
    bytes.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
  }
  function writeInt16BE(bytes, value) {
    bytes.push((value >>> 8) & 0xff, value & 0xff);
  }

  function utf8Encode(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) { out.push(0xc0 | (c >> 6)); out.push(0x80 | (c & 0x3f)); }
      else if (c >= 0xd800 && c <= 0xdbff) {
        i += 1;
        var c2 = str.charCodeAt(i);
        var u = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
        out.push(0xf0 | (u >> 18)); out.push(0x80 | ((u >> 12) & 0x3f));
        out.push(0x80 | ((u >> 6) & 0x3f)); out.push(0x80 | (u & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12)); out.push(0x80 | ((c >> 6) & 0x3f)); out.push(0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function utf8Decode(bytes) {
    var out = "";
    var i = 0;
    while (i < bytes.length) {
      var c = bytes[i++] & 0xff;
      if ((c & 0x80) === 0) out += String.fromCharCode(c);
      else if ((c & 0xe0) === 0xc0) {
        if (i >= bytes.length) break;
        out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i++] & 0x3f));
      } else if ((c & 0xf0) === 0xe0) {
        if (i + 1 >= bytes.length) break;
        var c2 = bytes[i++] & 0x3f, c3 = bytes[i++] & 0x3f;
        out += String.fromCharCode(((c & 0x0f) << 12) | (c2 << 6) | c3);
      } else {
        if (i + 2 >= bytes.length) break;
        var d1 = bytes[i++] & 0x3f, d2 = bytes[i++] & 0x3f, d3 = bytes[i++] & 0x3f;
        var uu = ((c & 0x07) << 18) | (d1 << 12) | (d2 << 6) | d3;
        uu -= 0x10000;
        out += String.fromCharCode(0xd800 + ((uu >> 10) & 0x3ff));
        out += String.fromCharCode(0xdc00 + (uu & 0x3ff));
      }
    }
    return out;
  }

  function encodePacket(msg, op) {
    var body = utf8Encode(String(msg || ""));
    var bytes = [];
    writeInt32BE(bytes, body.length + 16);
    writeInt16BE(bytes, 16);
    writeInt16BE(bytes, 1);
    writeInt32BE(bytes, op);
    writeInt32BE(bytes, 1);
    for (var i = 0; i < body.length; i++) bytes.push(body[i]);
    return bytes;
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

  function readIntBE(bytes, idx, len) {
    var v = 0;
    for (var i = 0; i < len; i++) v = (v << 8) | (bytes[idx + i] & 0xff);
    return v >>> 0;
  }

  function parseDanmuJson(text, messages) {
    var parts = text.split(/[\x00-\x1f]+/);
    for (var i = 0; i < parts.length; i++) {
      var item = parts[i];
      if (item.length < 3 || item.charAt(0) !== "{") continue;
      var obj;
      try { obj = JSON.parse(item); } catch (e) { continue; }
      if (obj.cmd === "DANMU_MSG" && obj.info && obj.info.length >= 3) {
        var color = (obj.info[0] && obj.info[0][3]) || 0xffffff;
        var nickname = (obj.info[2] && obj.info[2][1]) || "";
        var content = obj.info[1] || "";
        messages.push({ nickname: String(nickname), text: String(content), color: color });
      }
    }
  }

  function parseDanmuMessages(bytes) {
    var messages = [];
    var offset = 0;
    while (offset + 16 <= bytes.length) {
      var packetLen = readIntBE(bytes, offset, 4);
      if (packetLen < 16 || offset + packetLen > bytes.length) break;
      var ver = readIntBE(bytes, offset + 6, 2);
      var op = readIntBE(bytes, offset + 8, 4);
      var body = bytes.slice(offset + 16, offset + packetLen);
      if (op === 5) {
        if (ver === 2) {
          // zlib 压缩：pako 解压后是多个内层包
          try {
            var inflated = pako.inflate(new Uint8Array(body));
            var inner = [];
            for (var k = 0; k < inflated.length; k++) inner.push(inflated[k]);
            var sub = parseDanmuMessages(inner);
            for (var m = 0; m < sub.length; m++) messages.push(sub[m]);
          } catch (e) { /* 解压失败则丢弃该包 */ }
        } else {
          parseDanmuJson(utf8Decode(body), messages);
        }
      }
      offset += packetLen;
    }
    return messages;
  }

  var danmakuSessions = {};

  async function getDanmaku(payload) {
    var roomId = String(payload.roomId || "");
    var info = await fetchDanmuInfo(roomId);
    var host = (info.hosts && info.hosts[0]) || "broadcastlv.chat.bilibili.com";
    return {
      args: { roomId: roomId, token: info.token },
      transport: {
        kind: "websocket",
        url: "wss://" + host + "/sub",
        frameType: "binary"
      },
      runtime: { driver: "plugin_js_v1" }
    };
  }

  function createDanmakuSession(payload) {
    danmakuSessions[payload.connectionId] = {
      roomId: String(payload.roomId || ""),
      token: String(payload.token || "")
    };
    return { ok: true };
  }

  function onDanmakuOpen(payload) {
    var session = danmakuSessions[payload.connectionId];
    if (!session) return { ok: false };
    var auth = encodePacket(JSON.stringify({
      uid: 0,
      roomid: parseInt(session.roomId, 10) || 0,
      protover: 2,
      platform: "web",
      type: 2,
      key: session.token
    }), 7);
    return {
      ok: true,
      writes: [{ kind: "binary", bytesBase64: bytesToBase64(auth) }],
      timer: { mode: "heartbeat", intervalMs: 30000 }
    };
  }

  function onDanmakuTick(payload) {
    var heartbeat = encodePacket("", 2);
    return { writes: [{ kind: "binary", bytesBase64: bytesToBase64(heartbeat) }] };
  }

  function onDanmakuFrame(payload) {
    if (payload.frameType !== "binary" || !payload.bytesBase64) return {};
    var bytes = base64ToBytes(payload.bytesBase64);
    return { messages: parseDanmuMessages(bytes) };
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
    createLoginChallenge: createLoginChallenge,
    pollLoginChallenge: pollLoginChallenge,
    cancelLoginChallenge: cancelLoginChallenge,
    getDanmaku: getDanmaku,
    createDanmakuSession: createDanmakuSession,
    onDanmakuOpen: onDanmakuOpen,
    onDanmakuTick: onDanmakuTick,
    onDanmakuFrame: onDanmakuFrame,
    destroyDanmakuSession: destroyDanmakuSession
  };
})();
