// AngelLive 虎牙直播插件 v1.2.0
// 参考: dart_simple_live 的 HuyaSite 思路，结合 MoYuM/angellive-plugins 的斗鱼插件结构。
//
// 接口策略（2026-12-10 沙盒实测，见仓库 README 的验证记录）：
// - 分类: live.cdn.huya.com/liveconfig/game/bussLive?bussType=<1网游/2单机/3手游/8娱乐>
// - 房间列表/推荐: www.huya.com/cache.php?m=LiveList&do=getLiveListByPage
//   （推荐不传 gameId；分类传 gameId=<gid>）
// - 搜索: search.cdn.huya.com/?m=Search&do=getSearchContent&v=4（直播间在 response["3"]）
// - 房间详情/直播状态: m.huya.com/<roomId> 页面，解析 window.HNF_GLOBAL_INIT
//   （tLiveInfo / tProfileInfo / tLiveStreamInfo），eLiveStatus==2 为直播中
// - 播放（v1.2.0 改）：HLS 优先。iOS 原生支持 HLS，FLV 在 App 内会卡顿/
//   无限重复（原装插件也一样，是 App 的 FLV 播放器问题，与取流方式无关）。
//   实测只有 TX 线的 HLS 可用（AL 403、HS 404），用同一套网页端 anticode
//   （huya_live），ratio 参数照样选清晰度。FLV 三路保留作备选。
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

  // ───────────────────────── 播放地址（网页端，v1.1.0） ─────────────────────────
  // 改用 www.huya.com/<roomId> 网页端 hyPlayerConfig 里的 gameStreamInfoList
  // + vMultiStreamInfo。anticoide 直接用页面下发的 sFlvAntiCode
  // （ctype=huya_live），不重算——页面每次现取，签名是新鲜的，直接可用。
  // 实测：网页端流 r_frame_rate=avg_frame_rate=30/1，干净顺播；
  // 移动端（tars_mobile）流是 60/30 不一致，会撕裂卡顿。见 README。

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

  function parseWebStreamPage(html, roomId) {
    var streamList = extractJsonArray(html, "gameStreamInfoList");
    if (!streamList || streamList.length === 0) {
      Host.raise("UPSTREAM", "虎牙网页端未找到 gameStreamInfoList（页面结构可能已变）");
    }
    var lines = [];
    for (var i = 0; i < streamList.length; i++) {
      var s = streamList[i];
      if (!s.sFlvUrl || !s.sStreamName || !s.sFlvAntiCode) continue;
      lines.push({
        line: String(s.sFlvUrl),
        hlsLine: String(s.sHlsUrl || ""),
        cdnType: String(s.sCdnType || ""),
        flvAntiCode: String(s.sFlvAntiCode),
        streamName: String(s.sStreamName)
      });
    }
    if (lines.length === 0) {
      Host.raise("UPSTREAM", "虎牙网页端无可用直播流（可能已下播）");
    }
    // 清晰度：vMultiStreamInfo 里的 sDisplayName / iBitRate。
    var bitRates = [];
    var vm = extractJsonArray(html, "vMultiStreamInfo");
    if (vm) {
      for (var j = 0; j < vm.length; j++) {
        var b = vm[j];
        var name = String(b.sDisplayName || "");
        if (!name || name.indexOf("HDR") >= 0) continue;
        bitRates.push({ name: name, bitRate: b.iBitRate || 0 });
      }
    }
    if (bitRates.length === 0) {
      bitRates = [{ name: "原画", bitRate: 0 }, { name: "超清", bitRate: 2000 }, { name: "流畅", bitRate: 500 }];
    }
    return { roomId: String(roomId), lines: lines, bitRates: bitRates };
  }

  var webStreamCache = {};

  async function fetchWebStreamInfo(roomId) {
    if (webStreamCache[roomId]) return webStreamCache[roomId];
    var html = await httpGet("https://www.huya.com/" + roomId, { "user-agent": UA });
    var info = parseWebStreamPage(html, roomId);
    webStreamCache[roomId] = info;
    return info;
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    var info = await fetchWebStreamInfo(roomId);
    var cdns = [];
    // HLS 优先（v1.2.0）：iOS 原生支持 HLS，FLV 在 App 内会卡顿/无限重复
    // （原装插件也一样，是 App 的 FLV 播放器问题）。实测只有 TX 线的 HLS
    // 可用（AL 403、HS 404），用同一套网页端 anticode（huya_live），
    // ratio 参数照样选清晰度（分片名带 _<bitRate> 后缀）。
    var hlsLine = null;
    for (var h = 0; h < info.lines.length; h++) {
      if (info.lines[h].cdnType === "TX" && info.lines[h].hlsLine) {
        hlsLine = info.lines[h];
        break;
      }
    }
    if (hlsLine) {
      var hlsBase = hlsLine.hlsLine + "/" + hlsLine.streamName + ".m3u8?" + hlsLine.flvAntiCode;
      var hlsQualities = [];
      for (var hq = 0; hq < info.bitRates.length; hq++) {
        var hbr = info.bitRates[hq];
        var hurl = hlsBase;
        if (hbr.bitRate > 0) hurl += "&ratio=" + hbr.bitRate;
        hlsQualities.push({
          roomId: roomId,
          title: hbr.name,
          qn: hbr.bitRate,
          url: hurl,
          liveCodeType: "hls",
          liveType: "huya",
          userAgent: HYSDK_UA,
          headers: { referer: "https://www.huya.com/" + roomId },
          playbackHints: { streamFormat: "hls", latencyMode: "standard", isLive: true }
        });
      }
      cdns.push({
        cdn: "HLS",
        displayName: "虎牙·HLS",
        qualitys: hlsQualities
      });
    }
    for (var l = 0; l < info.lines.length; l++) {
      var line = info.lines[l];
      // anticode 直接用页面下发的（ctype=huya_live），不再重算。
      var base = line.line + "/" + line.streamName + ".flv?" + line.flvAntiCode + "&codec=264";
      var qualities = [];
      for (var q = 0; q < info.bitRates.length; q++) {
        var br = info.bitRates[q];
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
