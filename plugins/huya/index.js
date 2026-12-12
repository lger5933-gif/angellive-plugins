// AngelLive 虎牙直播插件 v2.3.1（v2.2.0 实时弹幕；v2.3.0 网页端全部画质；v2.3.1 弹幕在线心跳）（取流见 getPlayback 上方 v2.0.0 说明；旧方案保留为 getPlaybackLegacy 兜底）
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
// - 弹幕（v2.2.0 起支持）: wss://cdnws.api.huya.com，Tars 二进制 WebSocketCommand。
//   进房发 iCmdType=1（WSUserInfo: yyid/tid/sid）+ iCmdType=16（WSRegisterGroupReq:
//   live:<主播uid> / chat:<主播uid>），心跳 ABQdAAwsNgBM；收到 iCmdType=7（WSPushMessage）
//   或 22（WSPushMessage_V2）里 uri=1400 的 MessageNotice 即为弹幕（参考 dart_simple_live）。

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

  // v2.3.0：网页端 vMultiStreamInfo 的档位每个房间都不一样（如 2K=14000、蓝光10M=0、蓝光4M=4000），
  // 旧版写死只认 0/20000/8000 三档并强行叫「蓝光30M/20M/8M」，导致 2K 等高档被丢掉、名称也不对。
  // 现在按页面真实档位与名称全部列出（跳过 HDR），从高到低排序。
  function webTierRank(name, rate) {
    if (rate > 0) return rate;
    var m = String(name || "").match(/(\d+(?:\.\d+)?)\s*M/i);
    if (m) return Math.round(parseFloat(m[1]) * 1000);
    return 99999; // 原画（不带 ratio）且名称里没有码率：视为最高
  }

  function pickWebHlsStream(streamList) {
    var rank = { TX: 0, HS: 1, AL: 2 };
    var usable = streamList.filter(function (s) { return s && s.sHlsUrl && s.sStreamName && (s.sHlsAntiCode || s.sFlvAntiCode); });
    usable.sort(function (a, b) {
      var ra = rank[a.sCdnType] === undefined ? 9 : rank[a.sCdnType];
      var rb = rank[b.sCdnType] === undefined ? 9 : rank[b.sCdnType];
      return ra - rb;
    });
    return usable[0] || null;
  }

  async function fetchWebTxHls(roomId) {
    // 返回网页端 HLS 线路的全部档位（实测 2026-12-12：ratio=14000 的「2K」为 2560x1440 H.264 High）。
    // 原画档（iBitRate=0）必须整个省略 ratio 参数，带 &ratio=0 会 404。
    // 网页端 anticode（wsTime/wsSecret）只有几分钟有效，不能跨次取流缓存（v2.1.1）。
    var hit = webStreamCache[roomId];
    // 返回副本：verifyWebRoute 会改档位名称，不能改到缓存里的原对象
    if (hit && Date.now() - hit.at < 20000) return hit.result ? JSON.parse(JSON.stringify(hit.result)) : null;
    var html = await httpGet("https://www.huya.com/" + roomId, { "user-agent": UA });
    var streamList = extractJsonArray(html, "gameStreamInfoList") || [];
    var bitRates = extractJsonArray(html, "vMultiStreamInfo") || [];
    var result = null;
    var s = pickWebHlsStream(streamList);
    if (s) {
      var hlsBase = buildHlsBase(s.sHlsUrl);
      var anti = s.sHlsAntiCode || s.sFlvAntiCode;
      var tiers = [];
      var seenRate = {};
      for (var j = 0; j < bitRates.length; j++) {
        var br = bitRates[j] || {};
        var name = String(br.sDisplayName || "");
        var rate = Number(br.iBitRate || 0);
        if (!name || name.indexOf("HDR") >= 0 || Number(br.iCompatibleFlag || 0) !== 0 || seenRate[rate]) continue;
        seenRate[rate] = true;
        tiers.push({ name: name, rate: rate, rank: webTierRank(name, rate) });
      }
      if (!tiers.length) tiers.push({ name: "原画", rate: 0, rank: 99999 });
      tiers.sort(function (a, b) { return b.rank - a.rank; });
      var qualities = tiers.map(function (t) {
        var url = hlsBase + s.sStreamName + ".m3u8?" + anti;
        if (t.rate !== 0) url += "&ratio=" + t.rate;
        var wq = makeQuality(roomId, t.name, t.rate, url, "hls");
        // 网页端流按 Chrome UA 校验，播放也必须用同一个 UA（HYSDK UA 会被网页端 CDN 拒）
        wq.userAgent = UA;
        wq.headers = { "User-Agent": UA, "Referer": "https://www.huya.com/" };
        wq.playbackHints = wq.playbackHints || {};
        wq.playbackHints.selectionBehavior = "refreshOnSelect";
        return wq;
      });
      result = { cdn: "HLS-WEB", displayName: "虎牙·HLS·网页端（" + (s.sCdnType || "CDN") + "）", qualitys: qualities };
    }
    webStreamCache[roomId] = { result: result, at: Date.now() };
    return result ? JSON.parse(JSON.stringify(result)) : null;
  }

  // v2.3.0：逐档校验网页端 HLS，只丢掉真拉不到的档位（旧版只验第一档，第一档失败整条线路都丢）；
  // 验不过的档位放到最后并标「（检测失败）」，仍可手动尝试。
  async function verifyWebRoute(route) {
    if (!route || !route.qualitys || !route.qualitys.length) return null;
    var results = await Promise.all(route.qualitys.map(function (q) { return playlistOk(q.url); }));
    var ok = [], bad = [];
    route.qualitys.forEach(function (q, i) {
      if (results[i]) {
        ok.push(q);
      } else {
        q.title = q.title + "（检测失败）";
        bad.push(q);
      }
    });
    if (!ok.length) return null;
    route.qualitys = ok.concat(bad);
    return route;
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

  async function getPlaybackLegacy(payload) {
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
      var verified = await verifyWebRoute(webGroup);
      if (verified) return [verified];
      // 网页端各档都验不过（间歇 403），继续走订阅兜底。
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

  // ───────────────────────── v2.0.0：WUP CDN Token + 端侧探测 ─────────────────────────
  // 参考 xiaoyaocz/dart_simple_live 当前 master 的 HuyaSite：
  // 1. 每路流现取一次 CDN Token：POST http://wup.huya.com（servant liveui，func getCdnTokenInfoEx，
  //    Tars/TUP3 二进制；tReq = GetCdnTokenExReq{sStreamName, tId.sHuYaUA="pc_exe&7060000&official"}），
  //    回 GetCdnTokenExResp.sFlvToken（形如 wsTime=..&fm=..&ctype=..&t=..&fs=..）。
  // 2. 重算签名：seqid = uid + 毫秒时间；secretHash = md5("seqid|ctype|t")；
  //    u = rotl64(uid)（低 32 位循环左移 8 位）；wsSecret = md5("fm前缀_u_streamName_secretHash_wsTime")。
  // 3. URL = sFlvUrl/streamName.flv?wsSecret..&u=..&codec=264[&ratio=码率]；播放只带 HYSDK UA。
  // 4. 每条线路返回前，先用宿主 Host.http.probe 拉前几个字节验证真的是 FLV（宿主不支持探测时跳过）。
  //    旧版失败的主要原因：校验 HLS 列表用 Chrome UA、播放却用 HYSDK UA，CDN 按 UA 拒绝。

  var WUP_URLS = ["http://wup.huya.com", "https://wup.huya.com"];
  var HUYA_UA_TAG = "pc_exe&7060000&official";

  // ── Tars 编解码（只实现 TUP3 用到的类型） ──
  function utf8Bytes(str) {
    var out = [];
    str = String(str || "");
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var u = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
        out.push(0xf0 | (u >> 18), 0x80 | ((u >> 12) & 0x3f), 0x80 | ((u >> 6) & 0x3f), 0x80 | (u & 0x3f));
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function utf8String(bytes) {
    var out = "", i = 0;
    while (i < bytes.length) {
      var c = bytes[i++];
      if (c < 0x80) out += String.fromCharCode(c);
      else if ((c & 0xe0) === 0xc0) out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i++] & 0x3f));
      else if ((c & 0xf0) === 0xe0) { var b2 = bytes[i++] & 0x3f, b3 = bytes[i++] & 0x3f; out += String.fromCharCode(((c & 0x0f) << 12) | (b2 << 6) | b3); }
      else { var d1 = bytes[i++] & 0x3f, d2 = bytes[i++] & 0x3f, d3 = bytes[i++] & 0x3f; var cp = (((c & 0x07) << 18) | (d1 << 12) | (d2 << 6) | d3) - 0x10000; out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)); }
    }
    return out;
  }

  function TarsWriter() { this.b = []; }
  TarsWriter.prototype.head = function (tag, type) {
    if (tag < 15) this.b.push((tag << 4) | type);
    else this.b.push(0xf0 | type, tag);
  };
  TarsWriter.prototype.int = function (tag, n) {
    n = Number(n) || 0;
    var b = this.b;
    if (n === 0) { this.head(tag, 12); return; }
    if (n >= -128 && n <= 127) { this.head(tag, 0); b.push(n & 0xff); return; }
    if (n >= -32768 && n <= 32767) { this.head(tag, 1); b.push((n >> 8) & 0xff, n & 0xff); return; }
    if (n >= -2147483648 && n <= 2147483647) { this.head(tag, 2); b.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff); return; }
    this.head(tag, 3);
    var big = BigInt.asUintN(64, BigInt(n));
    for (var s = 56; s >= 0; s -= 8) b.push(Number((big >> BigInt(s)) & BigInt(0xff)));
  };
  TarsWriter.prototype.str = function (tag, s) {
    var bytes = utf8Bytes(s);
    if (bytes.length > 255) {
      this.head(tag, 7);
      var n = bytes.length;
      this.b.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    } else {
      this.head(tag, 6);
      this.b.push(bytes.length);
    }
    for (var i = 0; i < bytes.length; i++) this.b.push(bytes[i]);
  };
  TarsWriter.prototype.bytes = function (tag, arr) {
    this.head(tag, 13);
    this.head(0, 0);
    this.int(0, arr.length);
    for (var i = 0; i < arr.length; i++) this.b.push(arr[i] & 0xff);
  };
  TarsWriter.prototype.structBegin = function (tag) { this.head(tag, 10); };
  TarsWriter.prototype.structEnd = function () { this.head(0, 11); };
  TarsWriter.prototype.mapStrBytes = function (tag, obj) {
    var keys = Object.keys(obj);
    this.head(tag, 8);
    this.int(0, keys.length);
    for (var i = 0; i < keys.length; i++) { this.str(0, keys[i]); this.bytes(1, obj[keys[i]]); }
  };
  TarsWriter.prototype.mapStrStr = function (tag, obj) {
    var keys = Object.keys(obj || {});
    this.head(tag, 8);
    this.int(0, keys.length);
    for (var i = 0; i < keys.length; i++) { this.str(0, keys[i]); this.str(1, String(obj[keys[i]])); }
  };

  function TarsReader(bytes, pos) { this.b = bytes; this.p = pos || 0; }
  TarsReader.prototype.head = function () {
    var x = this.b[this.p++];
    var tag = x >> 4, type = x & 0x0f;
    if (tag === 15) tag = this.b[this.p++];
    return { tag: tag, type: type };
  };
  TarsReader.prototype.num = function (len) {
    var v = BigInt(0);
    for (var i = 0; i < len; i++) v = (v << BigInt(8)) | BigInt(this.b[this.p++]);
    var bits = BigInt.asIntN(len * 8, v);
    return Number(bits);
  };
  TarsReader.prototype.value = function (type) {
    var b = this.b;
    switch (type) {
      case 0: return this.num(1);
      case 1: return this.num(2);
      case 2: return this.num(4);
      case 3: return this.num(8);
      case 4: this.p += 4; return 0;
      case 5: this.p += 8; return 0;
      case 6: { var n6 = b[this.p++]; var s6 = utf8String(b.slice(this.p, this.p + n6)); this.p += n6; return s6; }
      case 7: { var n7 = this.num(4); var s7 = utf8String(b.slice(this.p, this.p + n7)); this.p += n7; return s7; }
      case 8: {
        var lh = this.head(); var size = this.value(lh.type); var m = {};
        for (var i = 0; i < size; i++) { var kh = this.head(); var k = this.value(kh.type); var vh = this.head(); m[String(k)] = this.value(vh.type); }
        return m;
      }
      case 9: {
        var lh9 = this.head(); var n9 = this.value(lh9.type); var arr = [];
        for (var j = 0; j < n9; j++) { var eh = this.head(); arr.push(this.value(eh.type)); }
        return arr;
      }
      case 10: return this.fieldsUntilEnd();
      case 11: return null;
      case 12: return 0;
      case 13: { this.head(); var lh13 = this.head(); var n13 = this.value(lh13.type); var out = b.slice(this.p, this.p + n13); this.p += n13; return out; }
      default: throw new Error("tars: bad type " + type);
    }
  };
  TarsReader.prototype.fieldsUntilEnd = function () {
    var obj = {};
    while (this.p < this.b.length) {
      var h = this.head();
      if (h.type === 11) break;
      obj[h.tag] = this.value(h.type);
    }
    return obj;
  };

  // 纯 JS base64（v2.2.0）：JavaScriptCore 沙盒不一定提供 atob/btoa，弹幕帧每秒几十个，不能依赖它们。
  var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64_LOOKUP = (function () {
    var t = {};
    for (var i = 0; i < B64_CHARS.length; i++) t[B64_CHARS.charAt(i)] = i;
    t["-"] = 62; t["_"] = 63;
    return t;
  })();

  function b64ToBytes(b64) {
    var str = String(b64 || "");
    var out = [];
    var buf = 0, bits = 0;
    for (var i = 0; i < str.length; i++) {
      var v = B64_LOOKUP[str.charAt(i)];
      if (v === undefined) continue;
      buf = ((buf << 6) | v) & 0xffffff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 0xff);
      }
    }
    return out;
  }

  function bytesToB64(bytes) {
    var out = "";
    var i = 0;
    for (; i + 2 < bytes.length; i += 3) {
      var n = ((bytes[i] & 0xff) << 16) | ((bytes[i + 1] & 0xff) << 8) | (bytes[i + 2] & 0xff);
      out += B64_CHARS.charAt((n >> 18) & 63) + B64_CHARS.charAt((n >> 12) & 63) +
        B64_CHARS.charAt((n >> 6) & 63) + B64_CHARS.charAt(n & 63);
    }
    var rest = bytes.length - i;
    if (rest === 1) {
      var n1 = (bytes[i] & 0xff) << 16;
      out += B64_CHARS.charAt((n1 >> 18) & 63) + B64_CHARS.charAt((n1 >> 12) & 63) + "==";
    } else if (rest === 2) {
      var n2 = ((bytes[i] & 0xff) << 16) | ((bytes[i + 1] & 0xff) << 8);
      out += B64_CHARS.charAt((n2 >> 18) & 63) + B64_CHARS.charAt((n2 >> 12) & 63) +
        B64_CHARS.charAt((n2 >> 6) & 63) + "=";
    }
    return out;
  }

  function buildCdnTokenRequest(streamName) {
    // GetCdnTokenExReq { sFlvUrl:0, sStreamName:1, iLoopTime:2, tId:3(HuyaUserId), iAppId:4=66 }
    var req = new TarsWriter();
    req.structBegin(0);
    req.str(0, "");
    req.str(1, streamName);
    req.int(2, 0);
    req.structBegin(3);
    req.int(0, 0); req.str(1, ""); req.str(2, ""); req.str(3, HUYA_UA_TAG);
    req.str(4, ""); req.int(5, 0); req.str(6, ""); req.str(7, "");
    req.structEnd();
    req.int(4, 66);
    req.structEnd();

    var data = new TarsWriter();
    data.mapStrBytes(0, { tReq: req.b });

    var pkt = new TarsWriter();
    pkt.int(1, 3);          // iVersion = TUP3
    pkt.int(2, 0);          // cPacketType
    pkt.int(3, 0);          // iMessageType
    pkt.int(4, 0);          // iRequestId
    pkt.str(5, "liveui");
    pkt.str(6, "getCdnTokenInfoEx");
    pkt.bytes(7, data.b);
    pkt.int(8, 0);
    pkt.mapStrStr(9, {});
    pkt.mapStrStr(10, {});
    var total = pkt.b.length + 4;
    return [(total >>> 24) & 0xff, (total >>> 16) & 0xff, (total >>> 8) & 0xff, total & 0xff].concat(pkt.b);
  }

  function parseCdnTokenResponse(bytes) {
    var top = new TarsReader(bytes, 4).fieldsUntilEnd();
    var sBuffer = top[7];
    if (!sBuffer || !sBuffer.length) return "";
    var inner = new TarsReader(sBuffer, 0).fieldsUntilEnd();
    var dataMap = inner[0] || {};
    var code = dataMap[""] ? new TarsReader(dataMap[""], 0).fieldsUntilEnd()[0] : 0;
    if (code) return "";
    var rspBytes = dataMap.tRsp;
    if (!rspBytes) return "";
    var rsp = new TarsReader(rspBytes, 0).fieldsUntilEnd();
    var st = rsp[0] || {};
    return String(st[0] || "");
  }

  var cdnTokenCache = {};

  async function fetchCdnToken(streamName) {
    var hit = cdnTokenCache[streamName];
    if (hit && Date.now() - hit.at < 60000) return hit.token;
    var body = bytesToB64(buildCdnTokenRequest(streamName));
    for (var i = 0; i < WUP_URLS.length; i++) {
      try {
        var resp = await Host.http.request({
          url: WUP_URLS[i],
          method: "POST",
          headers: {
            "content-type": "application/x-wup",
            "user-agent": HYSDK_UA,
            "origin": "https://m.huya.com",
            "referer": "https://m.huya.com/"
          },
          bodyBase64: body,
          timeout: 10
        });
        if (resp.status !== 200 || !resp.bodyBase64) continue;
        var token = parseCdnTokenResponse(b64ToBytes(resp.bodyBase64));
        if (token && token.indexOf("fm=") >= 0) {
          cdnTokenCache[streamName] = { token: token, at: Date.now() };
          return token;
        }
      } catch (e) { /* 换下一个 WUP 入口 */ }
    }
    return "";
  }

  function rotl64(uid) {
    var t = BigInt(uid);
    var mask = BigInt(0xFFFFFFFF);
    var low = t & mask;
    var rotated = ((low << BigInt(8)) | (low >> BigInt(24))) & mask;
    return (t & ~mask) | rotated;
  }

  function buildAntiCodeEx(streamName, uid, antiCode) {
    var anti = parseAntiCode(antiCode);
    if (!anti.fm || !anti.wsTime) return "";
    var ctype = anti.ctype || "huya_pc_exe";
    var platformId = parseInt(anti.t || "0", 10) || 0;
    var isWap = platformId === 103;
    var uidBig = BigInt(uid);
    var seqId = (uidBig + BigInt(Date.now())).toString();
    var secretHash = md5(seqId + "|" + ctype + "|" + platformId);
    var convertUid = rotl64(uidBig).toString();
    var calcUid = isWap ? uidBig.toString() : convertUid;
    var fmDecoded;
    try { fmDecoded = decodeURIComponent(anti.fm); } catch (e) { fmDecoded = anti.fm; }
    var prefix = b64decode(fmDecoded).split("_")[0];
    var wsSecret = md5(prefix + "_" + calcUid + "_" + streamName + "_" + secretHash + "_" + anti.wsTime);
    var parts = [
      "wsSecret=" + wsSecret,
      "wsTime=" + anti.wsTime,
      "seqid=" + seqId,
      "ctype=" + ctype,
      "ver=1",
      "fs=" + (anti.fs || ""),
      "fm=" + encodeURIComponent(anti.fm),
      "t=" + platformId
    ];
    if (isWap) {
      var uuid = String(Math.floor(((Date.now() % 1e10) * 1e3 + Math.random() * 1e3) % 0xffffffff));
      parts.push("uid=" + uidBig.toString(), "uuid=" + uuid);
    } else {
      parts.push("u=" + convertUid);
    }
    return parts.join("&");
  }

  // ── 宿主探测：拉前几个字节，判断是否真的能播 ──
  function canProbe() {
    return typeof Host !== "undefined" && Host.http && typeof Host.http.probe === "function";
  }

  async function probeFlv(url, headers) {
    try {
      var r = await Host.http.probe({ url: url, headers: headers, timeout: 6, maxBytes: 16 });
      if (!r || r.status !== 200) return false;
      var head = b64ToBytes(r.bytesBase64 || "");
      return head.length >= 3 && head[0] === 0x46 && head[1] === 0x4c && head[2] === 0x56; // "FLV"
    } catch (e) {
      return false;
    }
  }

  function playbackRates(data) {
    var stream = data.stream || {};
    var rateArray = (stream.flv && stream.flv.rateArray) || (stream.hls && stream.hls.rateArray) || [];
    var rates = [];
    var seen = {};
    for (var r = 0; r < rateArray.length; r++) {
      var name = String(rateArray[r].sDisplayName || "");
      var br = Number(rateArray[r].iBitRate || 0);
      if (!name || name.indexOf("HDR") >= 0 || seen[br]) continue;
      seen[br] = true;
      rates.push({ name: name, bitRate: br });
    }
    if (!rates.length) rates = [{ name: "原画", bitRate: 0 }];
    // 原画（不带 ratio）放第一，其余按码率从高到低
    rates.sort(function (a, b) {
      if (a.bitRate === 0) return -1;
      if (b.bitRate === 0) return 1;
      return b.bitRate - a.bitRate;
    });
    return rates;
  }

  // v2.1.0：App 端 profileRoom 最高只下发蓝光 8M，网页端 vMultiStreamInfo 才有 2K / 蓝光 20M 等更高档。
  // 这里取出网页端比 profileRoom 多出来的档位（跳过 HDR），后面逐档探测通过才对外暴露。
  async function fetchWebExtraRates(rid, baseRates) {
    var html = await httpGet("https://www.huya.com/" + rid, { "user-agent": UA });
    var arr = extractJsonArray(html, "vMultiStreamInfo") || [];
    var have = {};
    baseRates.forEach(function (r) { have[r.bitRate] = true; });
    var extras = [];
    arr.forEach(function (br) {
      var name = String(br.sDisplayName || "");
      var rate = Number(br.iBitRate || 0);
      if (!name || name.indexOf("HDR") >= 0 || have[rate]) return;
      have[rate] = true;
      // iCodecType=1 的档位（如 2K）是 HEVC：先试 codec=265，再试 264
      extras.push({ name: name, bitRate: rate, codecs: Number(br.iCodecType) === 1 ? [265, 264] : [264] });
    });
    return extras;
  }

  function flvQuality(rid, rate, url) {
    return {
      roomId: rid,
      title: rate.name,
      qn: rate.bitRate,
      url: rate.bitRate > 0 ? url + "&ratio=" + rate.bitRate : url,
      liveCodeType: "flv",
      liveType: "huya",
      userAgent: HYSDK_UA,
      headers: { "User-Agent": HYSDK_UA },
      playbackHints: { streamFormat: "flv", latencyMode: "standard", isLive: true, preferredEngine: "ffmpeg" }
    };
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    // 每次取流都重新拿房间信息（profileCache 只在一次取流内复用），避免沿用过期 anticode
    delete profileCache[roomId];
    var profile = await fetchProfileRoom(roomId);
    var rid = profile.roomId;
    delete profileCache[rid];
    var data = profile.data;
    var baseList = (data.stream && data.stream.baseSteamInfoList) || [];
    var rates = playbackRates(data);

    // v2.1.1：蓝光 30M（2K 源画质）只在网页端 HLS 流里有。每次都现取一次网页端线路，
    // 校验 30M 播放列表能拉到就放在最前面。
    delete webStreamCache[rid];
    var webRoute = null;
    try {
      webRoute = await verifyWebRoute(await fetchWebTxHls(rid));
    } catch (e) { /* 网页端不可用，只出 FLV */ }

    // 1. 组候选：每个 CDN × uid 方案
    var candidates = [];
    for (var b = 0; b < baseList.length; b++) {
      var e = baseList[b];
      var streamName = String(e.sStreamName || "");
      var flvBase = String(e.sFlvUrl || "").replace(/\/+$/, "");
      if (!streamName || !flvBase) continue;
      var uids = [];
      [e.lChannelId, e.lPresenterUid, data.liveData && data.liveData.uid].forEach(function (u) {
        var s = String(u === undefined || u === null ? "" : u);
        if (/^\d+$/.test(s) && s !== "0" && uids.indexOf(s) < 0) uids.push(s);
      });
      if (!uids.length) uids.push(randomUid());
      candidates.push({
        cdnType: String(e.sCdnType || ""),
        streamName: streamName,
        flvBase: flvBase,
        pageAnti: String(e.sFlvAntiCode || ""),
        uids: uids
      });
    }
    if (!candidates.length) {
      return getPlaybackLegacy(payload);
    }

    // 2. 每路取 WUP token（同名流只取一次）
    var tokens = {};
    for (var c = 0; c < candidates.length; c++) {
      var sn = candidates[c].streamName;
      if (tokens[sn] === undefined) tokens[sn] = await fetchCdnToken(sn);
    }

    // 3. 生成 URL：WUP token 优先，页面 anticode 兜底；每个 uid 方案一个 URL
    var variants = [];
    candidates.forEach(function (cand) {
      var antiSources = [];
      if (tokens[cand.streamName]) antiSources.push({ kind: "wup", anti: tokens[cand.streamName] });
      if (cand.pageAnti) antiSources.push({ kind: "page", anti: cand.pageAnti });
      antiSources.forEach(function (src) {
        cand.uids.forEach(function (uid, ui) {
          var q = buildAntiCodeEx(cand.streamName, uid, src.anti);
          if (!q) return;
          variants.push({
            cand: cand,
            kind: src.kind,
            uidRank: ui,
            url: cand.flvBase + "/" + cand.streamName + ".flv?" + q + "&codec=264"
          });
        });
      });
    });

    var headers = { "User-Agent": HYSDK_UA };
    var working = [];
    if (canProbe() && variants.length) {
      var results = await Promise.all(variants.map(function (v) { return probeFlv(v.url, headers); }));
      for (var i = 0; i < variants.length; i++) if (results[i]) working.push(variants[i]);
    } else {
      working = variants.slice();
    }

    // 每个 CDN 只留一条（WUP 优先、uid 方案靠前优先）
    working.sort(function (a, b) {
      if (a.kind !== b.kind) return a.kind === "wup" ? -1 : 1;
      return a.uidRank - b.uidRank;
    });
    var byCdn = {};
    var order = [];
    working.forEach(function (v) {
      var key = v.cand.cdnType || v.cand.flvBase;
      if (byCdn[key]) return;
      byCdn[key] = v;
      order.push(key);
    });
    var cdnRank = { TX: 0, HS: 1, AL: 2 };
    order.sort(function (a, b) { return (cdnRank[a] === undefined ? 9 : cdnRank[a]) - (cdnRank[b] === undefined ? 9 : cdnRank[b]); });

    var routes = order.map(function (key) {
      var v = byCdn[key];
      return {
        cdn: "FLV-" + key,
        displayName: cdnDisplayName(v.cand.cdnType) + " · FLV" + (canProbe() ? "" : "（未验证）"),
        qualitys: rates.map(function (rate) { return flvQuality(rid, rate, v.url); })
      };
    });

    // 3.5 补上网页端才有的更高档（2K / 蓝光 20M 等）：每路逐档探测，真能拉到 FLV 才加；
    //     宿主不支持探测、或网页端取不到时跳过，行为与 2.0.0 一致。
    if (canProbe() && routes.length) {
      var extraRates = [];
      try { extraRates = await fetchWebExtraRates(rid, rates); } catch (e) { extraRates = []; }
      if (extraRates.length) {
        await Promise.all(routes.map(async function (route, ri) {
          var base = byCdn[order[ri]].url;
          var found = await Promise.all(extraRates.map(async function (rate) {
            for (var k = 0; k < rate.codecs.length; k++) {
              var u = base.replace("codec=264", "codec=" + rate.codecs[k]);
              var test = flvQuality(rid, rate, u).url;
              if (await probeFlv(test, headers)) {
                var q = flvQuality(rid, rate, u);
                return q;
              }
            }
            return null;
          }));
          var added = found.filter(function (q) { return q; });
          added.sort(function (a, b) { return b.qn - a.qn; });
          // 更高档放最前面，默认就是最高画质
          route.qualitys = added.concat(route.qualitys);
        }));
      }
    }

    if (webRoute) routes.unshift(webRoute);

    // 4. FLV 全部不通时，退回旧版 HLS 方案（其内部已做列表校验）
    if (!routes.length || (!canProbe() && !webRoute)) {
      try {
        var legacy = await getPlaybackLegacy(payload);
        legacy.forEach(function (g) {
          g.qualitys.forEach(function (q) {
            // 修正旧版 bug：校验用 Chrome UA，播放也必须用同一个 UA
            q.userAgent = UA;
            q.headers = { "User-Agent": UA, "Referer": "https://www.huya.com/" };
          });
          routes.push(g);
        });
      } catch (e) {
        if (!routes.length) throw e;
      }
    }
    if (!routes.length) Host.raise("UPSTREAM", "虎牙所有线路都无法拉流（可能已下播或被风控）");
    return routes;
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

  // ───────────────────────── 弹幕（v2.2.0：Tars over WebSocket） ─────────────────────────
  // 1. getDanmaku：取 yyid（lYyid）/ tid（lChannelId）/ sid（lSubChannelId）/ 主播 uid，
  //    优先 mp.huya.com profileRoom，取不全时回退解析 m.huya.com 房间页。
  // 2. onDanmakuOpen：发进房包（WSUserInfo，iCmdType=1）+ 订阅组包（WSRegisterGroupReq，iCmdType=16），
  //    两种都发：旧通道和新通道总有一个会推弹幕。
  // 3. onDanmakuFrame：解 WebSocketCommand；iCmdType=7 → WSPushMessage{iUri:1,sMsg:2}，
  //    iCmdType=22 → WSPushMessage_V2{vMsgItem:1[{lUri:0,sMsg:1}]}；uri=1400 为 MessageNotice：
  //    tUserInfo(0).sNickName(2)、sContent(3)、tBulletFormat(6).iFontColor(0)（-1 = 默认白色）。

  var DANMAKU_WS_URL = "wss://cdnws.api.huya.com";
  var DANMAKU_HEARTBEAT_B64 = "ABQdAAwsNgBM";
  var danmakuSessions = {};

  function firstNumericId(values) {
    for (var i = 0; i < values.length; i++) {
      var v = values[i];
      var str = String(v === undefined || v === null ? "" : v);
      if (/^\d+$/.test(str) && str !== "0") return str;
    }
    return "0";
  }

  async function fetchDanmakuIds(roomId) {
    var ids = { roomId: roomId, yyid: "0", tid: "0", sid: "0", presenterUid: "0" };
    try {
      var profile = await fetchProfileRoom(roomId);
      ids.roomId = profile.roomId;
      delete profileCache[profile.roomId];
      var d = profile.data || {};
      var list = (d.stream && d.stream.baseSteamInfoList) || [];
      var base = list[0] || {};
      var pi = d.profileInfo || {};
      var ld = d.liveData || {};
      ids.yyid = firstNumericId([pi.yyid, pi.lYyid, ld.yyid, ld.lYyid]);
      ids.tid = firstNumericId([base.lChannelId, ld.lChannelId, ld.channel]);
      ids.sid = firstNumericId([base.lSubChannelId, ld.lSubChannelId, ld.liveChannel]);
      ids.presenterUid = firstNumericId([base.lPresenterUid, pi.uid, ld.uid]);
    } catch (e) {
      // profileRoom 失败时走房间页兜底
    }
    if (ids.yyid === "0" || ids.tid === "0" || ids.sid === "0" || ids.presenterUid === "0") {
      try {
        var rid = /^\d+$/.test(ids.roomId) ? ids.roomId : await resolveNumericRoomId(ids.roomId);
        var html = await httpGet("https://m.huya.com/" + rid, { "user-agent": MOBILE_UA });
        var pick = function (re) { var m = html.match(re); return m ? m[1] : "0"; };
        if (ids.yyid === "0") ids.yyid = pick(/"lYyid"\s*:\s*"?(\d+)/);
        if (ids.tid === "0") ids.tid = pick(/"lChannelId"\s*:\s*"?(\d+)/);
        if (ids.sid === "0") ids.sid = pick(/"lSubChannelId"\s*:\s*"?(\d+)/);
        if (ids.presenterUid === "0") ids.presenterUid = pick(/"lPresenterUid"\s*:\s*"?(\d+)/);
      } catch (e2) {
        // 忽略，下面统一判断
      }
    }
    if (ids.presenterUid === "0") ids.presenterUid = ids.yyid;
    if (ids.yyid === "0") ids.yyid = ids.presenterUid;
    if (ids.yyid === "0") {
      Host.raise("UPSTREAM", "虎牙弹幕参数获取失败（房间可能已下播）: " + roomId);
    }
    return ids;
  }

  function wsCommand(cmdType, payloadBytes) {
    var w = new TarsWriter();
    w.int(0, cmdType);
    w.bytes(1, payloadBytes);
    return w.b;
  }

  // WSUserInfo { lUid:0, bAnonymous:1, sGuid:2, sToken:3, lTid:4, lSid:5, lGroupId:6, lGroupType:7 }
  function buildJoinPacket(session) {
    var u = new TarsWriter();
    u.int(0, Number(session.yyid) || 0);
    u.int(1, 1);
    u.str(2, "");
    u.str(3, "");
    u.int(4, Number(session.tid) || 0);
    u.int(5, Number(session.sid) || 0);
    u.int(6, 0);
    u.int(7, 0);
    return wsCommand(1, u.b);
  }

  // WSRegisterGroupReq { vGroupId:0 vector<string>, sToken:1 }
  function buildRegisterGroupPacket(session) {
    var groups = [];
    [session.presenterUid, session.yyid].forEach(function (uid) {
      if (!uid || uid === "0") return;
      ["live:" + uid, "chat:" + uid].forEach(function (g) {
        if (groups.indexOf(g) < 0) groups.push(g);
      });
    });
    var r = new TarsWriter();
    r.head(0, 9);
    r.int(0, groups.length);
    for (var i = 0; i < groups.length; i++) r.str(0, groups[i]);
    r.str(1, "");
    return wsCommand(16, r.b);
  }

  // v2.3.1：虎牙在线心跳 WupReq（iCmdType=3）→ TUP3 onlineui.OnUserHeartBeat。
  // 只发 iCmdType=20 的空心跳时，服务器会按固定周期把连接踢掉（iOS 报「协议错误」），
  // 必须同时上报房间在线心跳（参考 real-url 虎牙弹幕实现，60 秒一次）。
  // UserHeartBeatReq { tId:0 UserId{lUid:0,sGuid:1,sToken:2,sHuYaUA:3,sCookie:4}, lTid:1, lSid:2,
  //   lShortTid:3, lPid:4, bWatchVideo:5, eLineType:6, iFps:7, iAttendee:8, iBandwidth:9, iLastHeartElapseTime:10 }
  function buildUserHeartBeatPacket(session) {
    var req = new TarsWriter();
    req.structBegin(0);
    req.structBegin(0);
    req.int(0, 0); req.str(1, ""); req.str(2, ""); req.str(3, "adr_wap"); req.str(4, "");
    req.structEnd();
    req.int(1, Number(session.tid) || 0);
    req.int(2, Number(session.sid) || 0);
    req.int(3, 0);
    req.int(4, Number(session.presenterUid) || 0);
    req.int(5, 0);
    req.int(6, 1);
    req.int(7, 0);
    req.int(8, 0);
    req.int(9, 0);
    req.int(10, 0);
    req.structEnd();

    var data = new TarsWriter();
    data.mapStrBytes(0, { tReq: req.b });

    var pkt = new TarsWriter();
    pkt.int(1, 3);
    pkt.int(2, 0);
    pkt.int(3, 0);
    pkt.int(4, 0);
    pkt.str(5, "onlineui");
    pkt.str(6, "OnUserHeartBeat");
    pkt.bytes(7, data.b);
    pkt.int(8, 0);
    pkt.mapStrStr(9, {});
    pkt.mapStrStr(10, {});
    var total = pkt.b.length + 4;
    var tup = [(total >>> 24) & 0xff, (total >>> 16) & 0xff, (total >>> 8) & 0xff, total & 0xff].concat(pkt.b);
    return wsCommand(3, tup);
  }

  function heartbeatWrites(session) {
    var writes = [{ kind: "binary", bytesBase64: DANMAKU_HEARTBEAT_B64 }];
    if (session) writes.push({ kind: "binary", bytesBase64: bytesToB64(buildUserHeartBeatPacket(session)) });
    return writes;
  }

  function parseMessageNotice(msgBytes, out) {
    var notice = new TarsReader(msgBytes, 0).fieldsUntilEnd();
    var content = notice[3];
    if (typeof content !== "string") return;
    content = content.trim();
    if (!content) return;
    var user = notice[0] || {};
    var bullet = notice[6] || {};
    var item = { nickname: String(user[2] || ""), text: content };
    var color = Number(bullet[0]);
    if (color > 0) item.color = color & 0xffffff;
    out.push(item);
  }

  function handlePushItem(uri, msgBytes, out) {
    if (Number(uri) !== 1400 || !msgBytes || !msgBytes.length) return;
    try { parseMessageNotice(msgBytes, out); } catch (e) { /* 单条坏包丢弃 */ }
  }

  function parseHuyaDanmakuFrame(bytes) {
    var out = [];
    var cmd;
    try { cmd = new TarsReader(bytes, 0).fieldsUntilEnd(); } catch (e) { return out; }
    var type = Number(cmd[0]);
    var data = cmd[1];
    if (!data || !data.length) return out;
    try {
      if (type === 7) {
        var push = new TarsReader(data, 0).fieldsUntilEnd();
        handlePushItem(push[1], push[2], out);
      } else if (type === 22) {
        var v2 = new TarsReader(data, 0).fieldsUntilEnd();
        var items = v2[1] || [];
        for (var i = 0; i < items.length; i++) {
          var it = items[i] || {};
          handlePushItem(it[0], it[1], out);
        }
      }
    } catch (e2) { /* 忽略 */ }
    return out;
  }

  async function getDanmaku(payload) {
    var roomId = String(payload.roomId || "");
    var ids = await fetchDanmakuIds(roomId);
    return {
      args: {
        roomId: ids.roomId,
        yyid: ids.yyid,
        tid: ids.tid,
        sid: ids.sid,
        presenterUid: ids.presenterUid
      },
      headers: {
        "user-agent": UA,
        "origin": "https://www.huya.com"
      },
      transport: {
        kind: "websocket",
        url: DANMAKU_WS_URL,
        frameType: "binary"
      },
      runtime: { driver: "plugin_js_v1" }
    };
  }

  function createDanmakuSession(payload) {
    var a = payload.args || {};
    var pickArg = function (k) { return String(a[k] || payload[k] || "0"); };
    danmakuSessions[payload.connectionId] = {
      yyid: pickArg("yyid"),
      tid: pickArg("tid"),
      sid: pickArg("sid"),
      presenterUid: pickArg("presenterUid")
    };
    return { ok: true };
  }

  function onDanmakuOpen(payload) {
    var session = danmakuSessions[payload.connectionId];
    if (!session) return { ok: false };
    return {
      ok: true,
      writes: [
        { kind: "binary", bytesBase64: bytesToB64(buildJoinPacket(session)) },
        { kind: "binary", bytesBase64: bytesToB64(buildRegisterGroupPacket(session)) }
      ].concat(heartbeatWrites(session)),
      timer: { mode: "heartbeat", intervalMs: 25000 }
    };
  }

  function onDanmakuTick(payload) {
    return { writes: heartbeatWrites(danmakuSessions[payload.connectionId]) };
  }

  function onDanmakuFrame(payload) {
    if (payload.frameType !== "binary" || !payload.bytesBase64) return {};
    return { messages: parseHuyaDanmakuFrame(b64ToBytes(payload.bytesBase64)) };
  }

  function destroyDanmakuSession(payload) {
    delete danmakuSessions[payload.connectionId];
  }

  // ───────────────────────── 导出 ─────────────────────────

  if (globalThis.__HUYA_TEST__) globalThis.__huyaInternals = { TarsWriter: TarsWriter, TarsReader: TarsReader, parseHuyaDanmakuFrame: parseHuyaDanmakuFrame, buildJoinPacket: buildJoinPacket, buildRegisterGroupPacket: buildRegisterGroupPacket, buildUserHeartBeatPacket: buildUserHeartBeatPacket, fetchWebTxHls: fetchWebTxHls, verifyWebRoute: verifyWebRoute };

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
