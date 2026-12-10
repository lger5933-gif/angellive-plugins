// AngelLive 虎牙直播插件
// 参考: dart_simple_live (https://github.com/xiaoyaocz/dart_simple_live) 的 HuyaSite，
// 结合 MoYuM/angellive-plugins 的斗鱼插件结构移植而成。
//
// 接口策略（2026-12-10 沙盒实测，见仓库 README 的验证记录）：
// - 分类: live.cdn.huya.com/liveconfig/game/bussLive?bussType=<1网游/2单机/3手游/8娱乐>
// - 房间列表/推荐: www.huya.com/cache.php?m=LiveList&do=getLiveListByPage
//   （推荐不传 gameId；分类传 gameId=<gid>）
// - 搜索: search.cdn.huya.com/?m=Search&do=getSearchContent&v=4（直播间在 response["3"]）
// - 房间详情/直播状态: m.huya.com/<roomId> 页面，解析 window.HNF_GLOBAL_INIT
//   （tLiveInfo / tProfileInfo / tLiveStreamInfo），eLiveStatus==2 为直播中
// - 播放: 页面里的 sFlvUrl + sStreamName + sFlvAntiCode，
//   anticode 用移动端算法重算（processAnticode，MD5，见下方注释）：
//   uid 用随机数即可（服务端按查询串里的 uid 自洽校验），无需登录、
//   无需调 udblgn.huya.com 匿名登录接口。实测随机 uid 拿到的 FLV
//   返回 HTTP 200 video/x-flv，魔数 FLV 正确。
// - 弹幕: 虎牙弹幕走 Tars 二进制协议（wss + TUP），沙盒 JS 内无法
//   以合理成本实现，manifest 里 danmaku 标 unavailable，相关函数为占位。

(function () {
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  var MOBILE_UA = "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36";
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

  // ───────────────────────── 房间页解析 ─────────────────────────

  // getRoomDetail / getLiveState / getPlayback 共用同一份页面解析结果（内存缓存）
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
    var topSid = 0, subSid = 0;
    var topM = html.match(/lChannelId":(\d+)/);
    var subM = html.match(/lSubChannelId":(\d+)/);
    if (topM) topSid = parseInt(topM[1], 10) || 0;
    if (subM) subSid = parseInt(subM[1], 10) || 0;

    var roomInfo = jsonObj.roomInfo || {};
    var tLiveInfo = roomInfo.tLiveInfo || {};
    var tProfileInfo = roomInfo.tProfileInfo || {};
    var streamInfo = (tLiveInfo.tLiveStreamInfo && tLiveInfo.tLiveStreamInfo.vStreamInfo &&
      tLiveInfo.tLiveStreamInfo.vStreamInfo.value) || [];
    var bitRateInfo = (tLiveInfo.tLiveStreamInfo && tLiveInfo.tLiveStreamInfo.vBitRateInfo &&
      tLiveInfo.tLiveStreamInfo.vBitRateInfo.value) || [];

    var lines = [];
    for (var i = 0; i < streamInfo.length; i++) {
      var s = streamInfo[i];
      if (!s.sFlvUrl) continue;
      lines.push({
        line: String(s.sFlvUrl),
        cdnType: String(s.sCdnType || ""),
        flvAntiCode: String(s.sFlvAntiCode || ""),
        hlsAntiCode: String(s.sHlsAntiCode || ""),
        streamName: String(s.sStreamName || ""),
        presenterUid: topSid
      });
    }
    var bitRates = [];
    for (var j = 0; j < bitRateInfo.length; j++) {
      var b = bitRateInfo[j];
      var name = String(b.sDisplayName || "");
      if (name.indexOf("HDR") >= 0) continue;
      bitRates.push({ name: name, bitRate: b.iBitRate || 0 });
    }

    var title = String(tLiveInfo.sIntroduction || "");
    if (!title) title = String(tLiveInfo.sRoomName || "");
    return {
      roomId: String((tLiveInfo.lProfileRoom !== undefined ? tLiveInfo.lProfileRoom : roomId)),
      title: title,
      cover: String(tLiveInfo.sScreenshot || ""),
      userName: String(tProfileInfo.sNick || ""),
      userAvatar: String(tProfileInfo.sAvatar180 || ""),
      online: tLiveInfo.lTotalCount,
      live: roomInfo.eLiveStatus === 2,
      lines: lines,
      bitRates: bitRates,
      topSid: topSid,
      subSid: subSid
    };
  }

  async function fetchRoomInfo(roomId) {
    if (roomInfoCache[roomId]) return roomInfoCache[roomId];
    var html = await httpGet("https://m.huya.com/" + roomId, { "user-agent": MOBILE_UA });
    var info = parseRoomPage(html, roomId);
    roomInfoCache[roomId] = info;
    return info;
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

  // ───────────────────────── 播放地址（anticode 重算） ─────────────────────────
  // 移植自 dart_simple_live 的 processAnticode（移动端变体）：
  // 取页面下发的 sFlvAntiCode（内含 fm/fs/wsTime 等），把 t 改为 103、
  // ctype 改为 tars_mobile，用当前时间重算 wsSecret：
  //   wsSecret = md5( fm前缀 _ uid _ streamName _ md5(seqid|ctype|t) _ wsTime )
  // 其中 seqid = 当前毫秒时间戳 + uid。uid 不必是真实登录 uid——
  // 服务端只按查询串里的 uid 自洽校验，随机 uid 实测可播（见 README）。

  function randomUid() {
    return String(100000000 + Math.floor(Math.random() * 900000000));
  }

  function getUuid() {
    var currentTime = Date.now();
    var randomValue = Math.floor(Math.random() * 4294967295);
    return String((currentTime % 10000000000 * 1000 + randomValue) % 4294967295);
  }

  function b64DecodeUtf8(b64) {
    var binary = atob(b64);
    var bytes = [];
    for (var i = 0; i < binary.length; i++) bytes.push(binary.charCodeAt(i) & 0xff);
    var out = "";
    var j = 0;
    while (j < bytes.length) {
      var c = bytes[j++] & 0xff;
      if ((c & 0x80) === 0) out += String.fromCharCode(c);
      else if ((c & 0xe0) === 0xc0) {
        if (j >= bytes.length) break;
        out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[j++] & 0x3f));
      } else if ((c & 0xf0) === 0xe0) {
        if (j + 1 >= bytes.length) break;
        var c2 = bytes[j++] & 0x3f, c3 = bytes[j++] & 0x3f;
        out += String.fromCharCode(((c & 0x0f) << 12) | (c2 << 6) | c3);
      } else {
        if (j + 2 >= bytes.length) break;
        var d1 = bytes[j++] & 0x3f, d2 = bytes[j++] & 0x3f, d3 = bytes[j++] & 0x3f;
        var uu = ((c & 0x07) << 18) | (d1 << 12) | (d2 << 6) | d3;
        uu -= 0x10000;
        out += String.fromCharCode(0xd800 + ((uu >> 10) & 0x3ff));
        out += String.fromCharCode(0xdc00 + (uu & 0x3ff));
      }
    }
    return out;
  }

  function processAnticode(anticode, uid, streamName) {
    var query = {};
    var pairs = String(anticode || "").split("&");
    for (var i = 0; i < pairs.length; i++) {
      var kv = pairs[i].split("=");
      if (kv[0]) query[kv[0]] = decodeURIComponent(kv[1] || "");
    }
    query.t = "103";
    query.ctype = "tars_mobile";
    var wsTime = Math.floor(Date.now() / 1000 + 21600).toString(16);
    var seqId = String(Date.now() + parseInt(uid, 10));
    var fm = b64DecodeUtf8(decodeURIComponent(query.fm || ""));
    var wsSecretPrefix = fm.split("_")[0];
    var wsSecretHash = md5(seqId + "|" + query.ctype + "|" + query.t);
    var wsSecret = md5(wsSecretPrefix + "_" + uid + "_" + streamName + "_" + wsSecretHash + "_" + wsTime);
    var out = {
      wsSecret: wsSecret,
      wsTime: wsTime,
      seqid: seqId,
      ctype: query.ctype,
      ver: "1",
      fs: query.fs || "",
      dMod: "mseh-0",
      sdkPcdn: "1_1",
      uid: uid,
      uuid: getUuid(),
      t: query.t,
      sv: "202411221719",
      sdk_sid: "1732862566708",
      a_block: "0"
    };
    var parts = [];
    var keys = Object.keys(out);
    for (var k = 0; k < keys.length; k++) {
      parts.push(encodeURIComponent(keys[k]) + "=" + encodeURIComponent(out[keys[k]]));
    }
    return parts.join("&");
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    var info = await fetchRoomInfo(roomId);
    if (!info.lines || info.lines.length === 0) {
      Host.raise("UPSTREAM", "该房间无可用直播流（可能已下播，或虎牙页面结构已变）");
    }
    var bitRates = info.bitRates;
    if (!bitRates || bitRates.length === 0) {
      bitRates = [{ name: "原画", bitRate: 0 }, { name: "高清", bitRate: 2000 }];
    }
    var uid = randomUid();
    var cdns = [];
    for (var l = 0; l < info.lines.length; l++) {
      var line = info.lines[l];
      var antiCode = processAnticode(line.flvAntiCode, uid, line.streamName);
      var base = line.line + "/" + line.streamName + ".flv?" + antiCode + "&codec=264";
      var qualities = [];
      for (var q = 0; q < bitRates.length; q++) {
        var br = bitRates[q];
        var url = base;
        if (br.bitRate > 0) url += "&ratio=" + br.bitRate;
        qualities.push({
          roomId: roomId,
          title: br.name,
          qn: br.bitRate,
          url: url,
          liveCodeType: "flv",
          liveType: "huya",
          userAgent: HYSDK_UA,
          headers: { referer: "https://www.huya.com/" + roomId },
          playbackHints: { streamFormat: "flv", latencyMode: "standard", isLive: true }
        });
      }
      cdns.push({
        cdn: line.cdnType || ("line" + l),
        displayName: "虎牙" + (line.cdnType ? "·" + line.cdnType : ""),
        qualitys: qualities
      });
    }
    return cdns;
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
