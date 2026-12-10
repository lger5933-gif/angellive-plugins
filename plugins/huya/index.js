// AngelLive 虎牙直播插件 v1.3.3
// 参考: 订阅源 CatPaw 包（王二小放牛娃，index.js.md5）里的虎牙直播实现
// （逐行核对过源码，见 README 的机制说明），结合 MoYuM/angellive-plugins 的插件结构。
//
// 取流（v1.3.0，订阅验证的办法）：
// 1. 房间信息：GET https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=<房间号>
//    （iPhone UA），返回 data.stream.baseSteamInfoList（三路 CDN：AL/TX/HS，
//    每路 sFlvUrl / sHlsUrl / sFlvAntiCode / sHlsAntiCode / sStreamName / sFlvUrlSuffix）
//    + data.stream.flv.rateArray（清晰度档位：sDisplayName / iBitRate）
//    + data.liveData（realLiveStatus 为 ON/1 才是在播）。
// 2. 匿名登录拿真 UID：POST https://udblgn.huya.com/web/anonymousLogin，
//    JSON {appId:5002, byPass:3, context:"", version:"2.4", data:{}}，回 data.uid。
//    登录失败时用随机数字 uid 兜底——CDN 只校验 wsSecret 与 u/seqid 是否对应，
//    不校验 uid 是否真实（沙盒实测：任意数字 uid + 按 fm 模板重算的 wsSecret 均可通过）。
// 3. 签名（fm/md5）：anticoide 里的 fm 是 base64 模板（每房间会变，以接口下发的为准，
//    如 "DWq8BcJ3h6DJt6TY_$0_$1_$2_$3"），$0=uid，$1=streamName，
//    $2=seqid（Date.now()*10），$3=wsTime；wsSecret = md5(替换后的模板)。
//    最终 URL：{cdnBase}{streamName}.{flv|m3u8}?wsSecret=..&wsTime=..&u=..&seqid=..
//    [&txyp|fs|sphdcdn|sphdDC|sphd|exsphd 原样带上]&ratio=<iBitRate>
//    其中 FLV 的 cdnBase 要做 /huyalive→/src 替换与 AL/TX/HS 域名归一化（见 buildFlvBase）。
// 4. 只返回一条线路（v1.3.2 起）：优先网页端 TX HLS（蓝光 30M 2K / 20M / 8M），
//    网页端不可用时兜底订阅 HLS TX（最高蓝光 8M）。App 里只看到一条线。
//    （旧版曾列 6 组：HLS TX/HS、HLS 网页端、FLV AL/TX/HS，用户嫌线路太杂，已砍掉。）
//
// 实测（2026-12-10 沙盒，房间 10188 DANK1NG / CS2，ffprobe 实测，见 README）：
// - 订阅方式 HLS TX 蓝光 8M：1920x1080，r_frame_rate=avg_frame_rate=60/1，真 60fps；
//   超清：1280x720，30/30。
// - 订阅方式 FLV 三路蓝光 8M：1920x1080，真 60fps；超清 FLV 存在 60/30 声明不一致
//   （r_frame_rate=60/1，avg_frame_rate=30/1），优先用 HLS。
// - 网页端 HLS TX 蓝光 20M：1920x1080，真 60fps；蓝光 30M（源画质 2K）实测可用，
//   但必须整个省略 ratio 参数（带 &ratio=0 会 404），v1.3.1 已把蓝光 30M 加回网页端 HLS 线。
//   （playlist 空/403），故不提供 30M 档。
// - 订阅方式的最高档是蓝光 8M（移动端 profileRoom 只下发 4 档）；蓝光 20M 只在网页端流里有。
//
// 其他接口（v1.2.0 起未变，见 README 验证记录）：
// - 分类: live.cdn.huya.com/liveconfig/game/bussLive?bussType=<1网游/2单机/3手游/8娱乐>
// - 房间列表/推荐: www.huya.com/cache.php?m=LiveList&do=getLiveListByPage
//   （推荐不传 gameId；分类传 gameId=<gid>）
// - 搜索: search.cdn.huya.com/?m=Search&do=getSearchContent&v=4（直播间在 response["3"]）
// - 房间详情/直播状态: m.huya.com/<roomId> 页面，解析 window.HNF_GLOBAL_INIT
//   （tLiveInfo / tProfileInfo / tLiveStreamInfo），eLiveStatus==2 为直播中
// - 弹幕: 虎牙弹幕走 Tars 二进制协议（wss + TUP），沙盒 JS 内无法
//   以合理成本实现，manifest 里 danmaku 标 unavailable，相关函数为占位。

(function () {
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  var MOBILE_UA = "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36";
  var IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.3 Mobile/15E148 Safari/604.1";
  var HYSDK_UA = "HYSDK(Windows, 30000002)_APP(pc_exe&7060000&official)_SDK(trans&2.32.3.5646)";
  var RECOMMEND_ID = "0";

  // ───────────────────────── HTTP 封装 ─────────────────────────

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function httpGet(url, extraHeaders) {
    var headers = Object.assign({ "user-agent": UA }, extraHeaders || {});
    var resp = await Host.http.request({ url: url, method: "GET", headers: headers, timeout: 15 });
    if (resp.status === 403 || resp.status === 412 || resp.status === 429) {
      // 虎牙偶发 403/412 风控，等 2 秒重试一次。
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

  async function httpPostJSON(url, bodyObj, extraHeaders) {
    var headers = Object.assign({
      "user-agent": UA,
      "content-type": "application/json"
    }, extraHeaders || {});
    var resp = await Host.http.request({
      url: url, method: "POST", headers: headers,
      body: JSON.stringify(bodyObj), timeout: 15
    });
    if (resp.status < 200 || resp.status >= 300) {
      Host.raise("NETWORK", "HTTP " + resp.status + ": " + url);
    }
    try {
      return JSON.parse(resp.bodyText);
    } catch (e) {
      Host.raise("PARSE", "响应不是合法 JSON: " + url);
    }
  }

  // ───────────────────────── 分类 ─────────────────────────

  var PARENT_CATEGORIES = [
    { id: "1", name: "网游" },
    { id: "2", name: "单机" },
    { id: "8", name: "娱乐" },
    { id: "3", name: "手游" }
  ];

  async function getSubCategories(parentId) {
    var result = await httpGetJSON(
      "https://live.cdn.huya.com/liveconfig/game/bussLive?bussType=" + parentId);
    var subs = [];
    var data = result.data || [];
    for (var i = 0; i < data.length; i++) {
      var item = data[i];
      var gid = "";
      if (item.gid !== undefined && item.gid !== null) {
        if (typeof item.gid === "object" && item.gid.value !== undefined) {
          gid = String(item.gid.value).split(",")[0];
        } else if (typeof item.gid === "number") {
          gid = String(Math.floor(item.gid));
        } else {
          gid = String(item.gid);
        }
      }
      if (!gid) continue;
      subs.push({
        id: gid,
        parentId: parentId,
        title: String(item.gameFullName || ""),
        icon: "https://huyaimg.msstatic.com/cdnimage/game/" + gid + "-MS.jpg"
      });
    }
    return subs;
  }

  async function getCategories() {
    var categories = [{
      id: RECOMMEND_ID,
      title: "推荐",
      icon: "",
      // 二级分类 UI 需要至少一个子项才会触发房间列表请求（斗鱼插件同款坑）。
      subList: [{ id: RECOMMEND_ID, parentId: RECOMMEND_ID, title: "推荐", icon: "" }]
    }];
    for (var i = 0; i < PARENT_CATEGORIES.length; i++) {
      var parent = PARENT_CATEGORIES[i];
      var subList = [];
      try {
        subList = await getSubCategories(parent.id);
      } catch (e) {
        subList = [];
      }
      categories.push({
        id: parent.id,
        title: parent.name,
        icon: "",
        subList: subList
      });
    }
    return categories;
  }

  // ───────────────────────── 房间列表 / 推荐 ─────────────────────────

  function mapRoomItem(item) {
    var cover = String(item.screenshot || "");
    if (cover && cover.indexOf("?") < 0) cover += "?x-oss-process=style/w338_h190&";
    var title = String(item.introduction || "");
    if (!title) title = String(item.roomName || "");
    return {
      userName: String(item.nick || ""),
      roomTitle: title,
      roomCover: cover,
      userHeadImg: String(item.avatar180 || ""),
      liveState: "live",
      userId: "",
      roomId: String(item.profileRoom || ""),
      liveWatchedCount: item.totalCount !== undefined ? String(item.totalCount) : undefined
    };
  }

  async function getRooms(payload) {
    var id = String(payload.id || "");
    var page = payload.page || 1;
    var url = "https://www.huya.com/cache.php?m=LiveList&do=getLiveListByPage&tagAll=0&page=" + page;
    if (id !== RECOMMEND_ID && id !== "") {
      url += "&gameId=" + encodeURIComponent(id);
    }
    var result = await httpGetJSON(url);
    if (result.status !== 200) {
      Host.raise("UPSTREAM", "获取房间列表失败 status=" + result.status);
    }
    var rooms = [];
    var datas = (result.data && result.data.datas) || [];
    for (var i = 0; i < datas.length; i++) rooms.push(mapRoomItem(datas[i]));
    return rooms;
  }

  // ───────────────────────── 搜索 ─────────────────────────

  async function search(payload) {
    var keyword = String(payload.keyword || "");
    var page = payload.page || 1;
    // 纯数字直接当房间号查详情。
    if (/^\d+$/.test(keyword.trim())) {
      try {
        return [await getRoomDetail({ roomId: keyword.trim() })];
      } catch (e) {
        return [];
      }
    }
    var url = "https://search.cdn.huya.com/?m=Search&do=getSearchContent" +
      "&q=" + encodeURIComponent(keyword) + "&uid=0&v=4&typ=-5&livestate=0" +
      "&rows=20&start=" + ((page - 1) * 20);
    var result = await httpGetJSON(url);
    var rooms = [];
    var docs = (result.response && result.response["3"] && result.response["3"].docs) || [];
    for (var i = 0; i < docs.length; i++) {
      var item = docs[i];
      var cover = String(item.game_screenshot || "");
      if (cover && cover.indexOf("?") < 0) cover += "?x-oss-process=style/w338_h190&";
      var title = String(item.game_introduction || "");
      if (!title) title = String(item.game_roomName || "");
      rooms.push({
        userName: String(item.game_nick || ""),
        roomTitle: title,
        roomCover: cover,
        userHeadImg: "",
        liveState: "live",
        userId: "",
        roomId: String(item.room_id || "")
      });
    }
    return rooms;
  }

  // ───────────────────────── 房间页解析（移动端，用于详情/直播状态） ─────────────────────────

  // getRoomDetail / getLiveState 共用同一份页面解析结果（内存缓存）
  var roomInfoCache = {};

  function parseRoomPage(html, roomId) {
    var m = html.match(/window\.HNF_GLOBAL_INIT\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
    if (!m) {
      Host.raise("UPSTREAM", "虎牙房间页未找到 HNF_GLOBAL_INIT（页面结构可能已变）");
    }
    var jsonText = m[1].replace(/function\s*\(.*?\)\s*\{[\s\S]*?\}/g, '""');
    var jsonObj;
    try {
      jsonObj = JSON.parse(jsonText);
    } catch (e) {
      Host.raise("PARSE", "虎牙房间页 JSON 解析失败");
    }

    var roomInfo = jsonObj.roomInfo || {};
    var tLiveInfo = roomInfo.tLiveInfo || {};
    var tProfileInfo = roomInfo.tProfileInfo || {};

    var title = String(tLiveInfo.sIntroduction || "");
    if (!title) title = String(tLiveInfo.sRoomName || "");
    return {
      roomId: String((tLiveInfo.lProfileRoom !== undefined ? tLiveInfo.lProfileRoom : roomId)),
      title: title,
      cover: String(tLiveInfo.sScreenshot || ""),
      userName: String(tProfileInfo.sNick || ""),
      userAvatar: String(tProfileInfo.sAvatar180 || ""),
      online: tLiveInfo.lTotalCount,
      live: roomInfo.eLiveStatus === 2
    };
  }

  async function fetchRoomInfo(roomId) {
    if (roomInfoCache[roomId]) return roomInfoCache[roomId];
    var lastErr = null;
    // m.huya.com 偶发返回不带 HNF_GLOBAL_INIT 的风控页（200 状态），失败时等 2 秒重取一次。
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        var html = await httpGet("https://m.huya.com/" + roomId, { "user-agent": MOBILE_UA });
        var info = parseRoomPage(html, roomId);
        roomInfoCache[roomId] = info;
        return info;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await sleep(2000);
      }
    }
    throw lastErr;
  }

  async function getRoomDetail(payload) {
    var roomId = String(payload.roomId || "");
    var info = await fetchRoomInfo(roomId);
    return {
      userName: info.userName,
      roomTitle: info.title,
      roomCover: info.cover,
      userHeadImg: info.userAvatar,
      liveState: info.live ? "live" : "close",
      userId: "",
      roomId: info.roomId,
      liveWatchedCount: info.online !== undefined ? String(info.online) : undefined
    };
  }

  async function getLiveState(payload) {
    var info = await fetchRoomInfo(String(payload.roomId || ""));
    return { liveState: info.live ? "live" : "close" };
  }

  // ───────────────────────── 播放地址（v1.3.0：订阅 CatPaw 方式） ─────────────────────────

  var profileCache = {};
  var anonymousUidCache = null;

  // base64 解码（fm 模板用；不依赖宿主是否提供 atob）。
  var B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function b64decode(str) {
    var clean = String(str || "").replace(/[^A-Za-z0-9+/=]/g, "");
    var out = "";
    var buf = 0, bits = 0;
    for (var i = 0; i < clean.length; i++) {
      var c = clean.charAt(i);
      if (c === "=") break;
      var v = B64_ALPHABET.indexOf(c);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((buf >> bits) & 0xff);
      }
    }
    return out;
  }

  function parseAntiCode(antiCode) {
    var params = {};
    var parts = String(antiCode || "").split("&");
    for (var i = 0; i < parts.length; i++) {
      var kv = parts[i].split("=");
      if (kv[0]) {
        try { params[kv[0]] = decodeURIComponent(kv[1] || ""); }
        catch (e) { params[kv[0]] = kv[1] || ""; }
      }
    }
    return params;
  }

  // 非数字房间号（如主播名）时按订阅做法走 canonical 链接解析出数字房间号。
  async function resolveNumericRoomId(roomId) {
    if (/^\d+$/.test(roomId)) return roomId;
    var html = await httpGet("https://www.huya.com/" + roomId, { "user-agent": UA });
    var m = html.match(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) ||
      html.match(/<link[^>]*href=["']([^"']+)["'][^>]*rel=["']canonical["']/i);
    if (m) {
      var segs = m[1].split("/").filter(function (s) { return s; });
      var last = segs[segs.length - 1] || "";
      if (/^\d+$/.test(last)) return last;
    }
    Host.raise("UPSTREAM", "无法解析房间号: " + roomId);
    return roomId;
  }

  async function fetchProfileRoom(roomId) {
    var rid = await resolveNumericRoomId(roomId);
    if (profileCache[rid]) return profileCache[rid];
    var result = await httpGetJSON(
      "https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=" + encodeURIComponent(rid),
      { "user-agent": IPHONE_UA });
    var data = result && result.data;
    if (Number(result && result.status) !== 200 || !data || !data.stream || !data.liveData) {
      Host.raise("UPSTREAM", "虎牙房间已下播或不存在: " + rid);
    }
    if (["ON", "1"].indexOf(String(data.realLiveStatus)) < 0) {
      Host.raise("UPSTREAM", "虎牙房间已下播: " + rid);
    }
    var profile = { roomId: rid, data: data };
    profileCache[rid] = profile;
    return profile;
  }

  // 匿名登录拿真 UID；失败则返回 null（调用方用随机 uid 兜底）。
  async function fetchAnonymousUid() {
    if (anonymousUidCache) return anonymousUidCache;
    try {
      var result = await httpPostJSON(
        "https://udblgn.huya.com/web/anonymousLogin",
        { appId: 5002, byPass: 3, context: "", version: "2.4", data: {} },
        { referer: "https://www.huya.com/" });
      var uid = String((result && result.data && result.data.uid) || "");
      if (/^\d+$/.test(uid)) {
        anonymousUidCache = uid;
        return uid;
      }
    } catch (e) {
      // 登录失败不阻塞播放，改用随机 uid 兜底（见文件头说明）。
    }
    return null;
  }

  function randomUid() {
    // 10 位随机数字 uid（首位不为 0）。
    return String(1 + Math.floor(Math.random() * 9)) +
      String(Math.floor(Math.random() * 1000000000)).padStart(9, "0");
  }

  // FLV 的 cdnBase 归一化（订阅 o0r 的做法）。
  function buildFlvBase(cdnType, flvUrl) {
    var base = String(flvUrl || "").replace("/huyalive", "/src");
    if (cdnType === "AL") base = base.replace(/\/\/al[^.]*\.flv\.huya\.com\//, "//al.flv.huya.com/");
    if (cdnType === "TX") base = base.replace(/\/\/tx[^.]*\.flv\.huya\.com\//, "//tx.flv.huya.com/");
    if (cdnType === "HS") base = base.replace(/\/\/hs[^.]*\.flv\.huya\.com\//, "//hs.flv.huya.com/");
    base = base.replace(/^http:\/\//, "https://").replace(/\/*$/, "/");
    return base;
  }

  function buildHlsBase(hlsUrl) {
    return String(hlsUrl || "").replace(/^http:\/\//, "https://").replace(/\/*$/, "/");
  }

  // 按 fm 模板重算 wsSecret，拼出最终播放 URL（订阅 o0r 的做法）。
  function buildSignedUrl(cdnBase, suffix, streamName, antiCode, uid, rate) {
    var anti = parseAntiCode(antiCode);
    var wsTime = anti.wsTime || "";
    var fm = anti.fm || "";
    if (!wsTime || !fm) {
      Host.raise("UPSTREAM", "虎牙播放签名参数缺失（wsTime/fm）");
    }
    var template = b64decode(fm);
    var seqid = String(Date.now() * 10);
    var filled = template.split("$0").join(uid)
      .split("$1").join(streamName)
      .split("$2").join(seqid)
      .split("$3").join(wsTime);
    var wsSecret = md5(filled);
    var query = "wsSecret=" + wsSecret + "&wsTime=" + encodeURIComponent(wsTime) +
      "&u=" + encodeURIComponent(uid) + "&seqid=" + encodeURIComponent(seqid);
    var passthrough = ["txyp", "fs", "sphdcdn", "sphdDC", "sphd", "exsphd"];
    for (var i = 0; i < passthrough.length; i++) {
      var k = passthrough[i];
      if (anti[k] !== undefined && anti[k] !== "") {
        query += "&" + k + "=" + encodeURIComponent(anti[k]);
      }
    }
    query += "&ratio=" + encodeURIComponent(String(rate === undefined || rate === null ? "0" : rate));
    return cdnBase + streamName + "." + suffix + "?" + query;
  }

  function cdnDisplayName(cdnType) {
    var names = { AL: "阿里", TX: "腾讯", HS: "火山", QN: "七牛云", HY: "华为云" };
    return names[cdnType] || cdnType;
  }

  function makeQuality(roomId, title, bitRate, url, codeType) {
    return {
      roomId: roomId,
      title: title,
      qn: bitRate,
      url: url,
      liveCodeType: codeType,
      liveType: "huya",
      userAgent: HYSDK_UA,
      headers: { referer: "https://www.huya.com/" + roomId },
      playbackHints: { streamFormat: codeType === "hls" ? "hls" : "flv", latencyMode: "standard", isLive: true }
    };
  }

  // ── 网页端 TX HLS（v1.2.0 方式，保留作蓝光 20M 线路） ──
  // 从 HTML 里按 key 提取一个 JSON 数组（括号匹配，容忍字符串内的括号）。
  function extractJsonArray(html, key) {
    var ki = html.indexOf('"' + key + '":');
    if (ki < 0) return null;
    var start = html.indexOf("[", ki);
    if (start < 0) return null;
    var depth = 0, inStr = false, esc = false;
    for (var p = start; p < html.length; p++) {
      var c = html[p];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
      } else {
        if (c === '"') inStr = true;
        else if (c === "[") depth++;
        else if (c === "]") {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(html.slice(start, p + 1));
            } catch (e) {
              return null;
            }
          }
        }
      }
    }
    return null;
  }

  var webStreamCache = {};

  async function fetchWebTxHls(roomId) {
    // 返回网页端 TX 线的 HLS 档位（实测为真 60fps 的蓝光 30M / 20M / 8M）。
    // 注意：蓝光 30M（ratio=0，源画质 2K）必须整个省略 ratio 参数，带 &ratio=0 会 404；
    // 其余档位照常带 &ratio=<iBitRate>。2026-12-10 晚实测：不带 ratio 的蓝光 30M
    // HLS 分片为 2560x1440、60/60 真 60fps；带 &ratio=0 则播放列表 404。
    if (webStreamCache[roomId]) return webStreamCache[roomId];
    var html = await httpGet("https://www.huya.com/" + roomId, { "user-agent": UA });
    var streamList = extractJsonArray(html, "gameStreamInfoList");
    var bitRates = extractJsonArray(html, "vMultiStreamInfo") || [];
    var result = null;
    if (streamList) {
      for (var i = 0; i < streamList.length; i++) {
        var s = streamList[i];
        if (s.sCdnType !== "TX" || !s.sHlsUrl || !s.sStreamName || !s.sFlvAntiCode) continue;
        var hlsBase = buildHlsBase(s.sHlsUrl);
        var qualities = [];
        var wanted = { 0: "蓝光30M", 20000: "蓝光20M", 8000: "蓝光8M" };
        for (var j = 0; j < bitRates.length; j++) {
          var br = bitRates[j];
          var rate = br.iBitRate || 0;
          if (!wanted[rate]) continue;
          var url = hlsBase + s.sStreamName + ".m3u8?" + s.sFlvAntiCode;
          if (rate !== 0) url += "&ratio=" + rate;
          qualities.push(makeQuality(roomId, wanted[rate], rate, url, "hls"));
        }
        if (qualities.length) {
          result = { cdn: "HLS-WEB", displayName: "虎牙·HLS·网页端", qualitys: qualities };
        }
        break;
      }
    }
    webStreamCache[roomId] = result;
    return result;
  }

  // 校验一条 HLS 播放列表是否真的能拉到（HTTP 200 且是 m3u8）。
  // 虎牙 CDN 会间歇性对播放列表返回 403（App 里表现为“没有权限观看”），
  // 所以返回线路前先验一次；验不过就换另一条线。同一 URL 最多验两次。
  async function playlistOk(url) {
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        var resp = await Host.http.request({
          url: url, method: "GET",
          headers: { "user-agent": UA, "referer": "https://www.huya.com/" },
          timeout: 10
        });
        if (resp.status === 200 && String(resp.bodyText || "").indexOf("#EXTM3U") === 0) return true;
      } catch (e) { /* 重试一次 */ }
      if (attempt === 0) await new Promise(function (r) { setTimeout(r, 800); });
    }
    return false;
  }

  async function getPlayback(payload) {
    // 只返回一条线路：画质最好的那条。优先网页端 TX HLS（含蓝光 30M 2K 源画质）；
    // 网页端不可用时兜底订阅方式 HLS TX（最高蓝光 8M 1080p）。永远只返回一组，
    // 用户在 App 里只看到一条线、直接选清晰度，不用再挑线路。
    var roomId = String(payload.roomId || "");
    var profile = await fetchProfileRoom(roomId);
    var rid = profile.roomId;
    var data = profile.data;
    var stream = data.stream || {};
    var baseList = stream.baseSteamInfoList || [];
    var rateArray = (stream.flv && stream.flv.rateArray) ||
      (stream.hls && stream.hls.rateArray) || [];
    if (!baseList.length || !rateArray.length) {
      Host.raise("UPSTREAM", "虎牙直播线路为空");
    }

    // 首选：网页端 TX HLS（蓝光 30M 2K / 20M / 8M）。先验播放列表能拉到再返回，
    // 否则 App 点开会弹“没有权限观看”。
    var webGroup = null;
    try {
      webGroup = await fetchWebTxHls(rid);
    } catch (e) { /* 网页端不可用，走订阅兜底 */ }
    if (webGroup && webGroup.qualitys && webGroup.qualitys.length) {
      if (await playlistOk(webGroup.qualitys[0].url)) {
        return [webGroup];
      }
      // 网页端验不过（间歇 403），继续走订阅兜底。
    }

    // 兜底：订阅方式 HLS TX（最高蓝光 8M）。
    var uid = await fetchAnonymousUid();
    if (!uid) uid = randomUid();
    var rates = [];
    for (var r = 0; r < rateArray.length; r++) {
      var name = String(rateArray[r].sDisplayName || "");
      if (!name || name.indexOf("HDR") >= 0) continue;
      rates.push({ name: name, bitRate: rateArray[r].iBitRate || 0 });
    }
    if (!rates.length) {
      rates = [{ name: "原画", bitRate: 0 }, { name: "超清", bitRate: 2000 }, { name: "流畅", bitRate: 500 }];
    }
    for (var b = 0; b < baseList.length; b++) {
      var entry = baseList[b];
      if (entry.sCdnType !== "TX" || !entry.sHlsUrl || !entry.sStreamName || !entry.sHlsAntiCode) continue;
      var hlsBase = buildHlsBase(entry.sHlsUrl);
      var hlsQualities = [];
      for (var q = 0; q < rates.length; q++) {
        hlsQualities.push(makeQuality(
          rid, rates[q].name, rates[q].bitRate,
          buildSignedUrl(hlsBase, "m3u8", String(entry.sStreamName), String(entry.sHlsAntiCode), uid, rates[q].bitRate),
          "hls"));
      }
      var subGroup = {
        cdn: "HLS-TX",
        displayName: "虎牙·HLS",
        qualitys: hlsQualities
      };
      if (await playlistOk(subGroup.qualitys[0].url)) {
        return [subGroup];
      }
      // 订阅线也验不过：两条线都间歇 403，仍把画质最好的网页端线返回，
      // 让 App 自己重试，比直接报错多一次机会。
      if (webGroup) return [webGroup];
      return [subGroup];
    }
    if (webGroup) return [webGroup];
    Host.raise("UPSTREAM", "虎牙直播线路为空");
  }

  // ───────────────────────── 分享码解析 ─────────────────────────

  async function resolveShare(payload) {
    var code = String(payload.shareCode || "");
    var match = code.match(/huya\.com\/(\d+)/) || code.match(/(\d{4,})/);
    if (!match) {
      Host.raise("INVALID_ARGS", "无法从分享内容中识别房间号");
    }
    return getRoomDetail({ roomId: match[1] });
  }

  // ───────────────────────── 弹幕（暂不支持） ─────────────────────────
  // 虎牙弹幕是 Tars 二进制协议（wss + TUP 编码），无法用沙盒 JS 以合理成本实现。
  // manifest capabilities.danmaku 已标 unavailable；以下函数仅作占位，宿主不应调用。

  function getDanmaku(payload) {
    Host.raise("UNSUPPORTED", "虎牙弹幕需 Tars 协议，插件暂不支持");
  }

  function createDanmakuSession(payload) { return { ok: false }; }
  function onDanmakuOpen(payload) { return { ok: false }; }
  function onDanmakuTick(payload) { return {}; }
  function onDanmakuFrame(payload) { return {}; }
  function destroyDanmakuSession(payload) { /* no-op */ }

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
    getDanmaku: getDanmaku,
    createDanmakuSession: createDanmakuSession,
    onDanmakuOpen: onDanmakuOpen,
    onDanmakuTick: onDanmakuTick,
    onDanmakuFrame: onDanmakuFrame,
    destroyDanmakuSession: destroyDanmakuSession
  };
})();
