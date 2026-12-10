// AngelLive 哔哩哔哩直播插件
// 参考: dart_simple_live (https://github.com/xiaoyaocz/dart_simple_live) 的 BilibiliSite，
// 结合 MoYuM/angellive-plugins 的斗鱼插件结构移植而成。
//
// 接口策略（2026-12-10 沙盒实测，见仓库 README 的验证记录）：
// - 分类: room/v1/Area/getList，无需签名、无需 Cookie
// - 房间列表: room/v1/area/getRoomList（老接口），无需 WBI 签名、无需 Cookie；
//   新接口 second/getList / getListByArea 即使带正确 WBI 签名也回 -352，
//   故房间列表一律走老接口（推荐 parent_area_id=0&area_id=0）。
// - 搜索: api.bilibili.com/x/web-interface/search/type?search_type=live，无需签名
// - 房间详情/直播状态: getInfoByRoom 需 WBI 签名；Room/get_info 无需签名
// - 注意：不要带 buvid Cookie！实测 spi 下发的 buvid3 再带回请求会立刻触发
//   B站 403 风控（无 Cookie 则 200）。全部接口均不带 Cookie 即可工作。
// - 播放: getRoomPlayInfo，无需 WBI 签名、无需登录；按 accept_qn 逐档请求，
//   取 http_stream/flv（avc），无 flv 时退到 http_hls/ts（m3u8）
// - 弹幕: getDanmuInfo（WBI）拿 token + host，走 wss://<host>/sub，
//   认证包 protover=2，弹幕帧为 zlib 压缩（pako inflate 解压），
//   心跳 op=2（空包）每 30 秒。wss 未能在沙盒内实测（沙盒出口禁 wss），
//   协议实现与 dart_simple_live 一致，须在 App 内实测。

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

  // ───────────────────────── 播放地址 ─────────────────────────

  function pickStreamUrls(playurlInfo) {
    // 返回 { flv: [url], hls: [url] }，mcdn 排后。
    // 注意：不要按 current_qn 过滤——匿名请求高档位时服务端可能静默降档
    // （如请求 qn=10000 原画仍回 current_qn=250 的流），过滤会把可用流也丢掉；
    // 档位认领只看 current_qn（见 getPlayback），同一真实档位只保留一条。
    var out = { flv: [], hls: [] };
    var playurl = playurlInfo && playurlInfo.playurl;
    if (!playurl || !playurl.stream) return out;
    var streams = playurl.stream;
    for (var s = 0; s < streams.length; s++) {
      var formats = streams[s].format || [];
      for (var f = 0; f < formats.length; f++) {
        var fmt = formats[f];
        var codecs = fmt.codec || [];
        for (var c = 0; c < codecs.length; c++) {
          var codec = codecs[c];
          if (codec.codec_name !== "avc") continue; // 只要 AVC，HEVC 很多播放器不支持
          var baseUrl = codec.base_url || "";
          var urlInfos = codec.url_info || [];
          for (var u = 0; u < urlInfos.length; u++) {
            var url = urlInfos[u].host + baseUrl + (urlInfos[u].extra || "");
            if (fmt.format_name === "flv") out.flv.push(url);
            else if (fmt.format_name === "ts" || fmt.format_name === "fmp4") out.hls.push(url);
          }
        }
      }
    }
    var mcdnLast = function (a, b) {
      var aM = a.indexOf("mcdn") >= 0, bM = b.indexOf("mcdn") >= 0;
      if (aM && !bM) return 1;
      if (!aM && bM) return -1;
      return 0;
    };
    out.flv.sort(mcdnLast);
    out.hls.sort(mcdnLast);
    return out;
  }

  async function requestPlayInfo(roomId, qn) {
    var url = "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo" +
      "?room_id=" + roomId + "&protocol=0,1&format=0,2&codec=0&platform=web" +
      (qn !== undefined ? "&qn=" + qn : "");
    var result = await httpGetJSON(url);
    if (result.code !== 0 || !result.data || !result.data.playurl_info) {
      Host.raise("UPSTREAM", "获取播放地址失败 code=" + result.code);
    }
    return result.data.playurl_info;
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    var first = await requestPlayInfo(roomId);
    var qnDesc = {};
    var gQnDesc = (first.playurl && first.playurl.g_qn_desc) || [];
    for (var i = 0; i < gQnDesc.length; i++) {
      qnDesc[gQnDesc[i].qn] = String(gQnDesc[i].desc || "");
    }

    // 首轮响应里 avc/flv 的 accept_qn 就是该房间实际可用的档位
    var acceptQn = [];
    var streams = (first.playurl && first.playurl.stream) || [];
    outer:
    for (var s = 0; s < streams.length; s++) {
      var formats = streams[s].format || [];
      for (var f = 0; f < formats.length; f++) {
        if (formats[f].format_name !== "flv") continue;
        var codecs = formats[f].codec || [];
        for (var c = 0; c < codecs.length; c++) {
          if (codecs[c].codec_name === "avc" && codecs[c].accept_qn) {
            acceptQn = codecs[c].accept_qn;
            break outer;
          }
        }
      }
    }
    if (acceptQn.length === 0) acceptQn = [250];

    var qualities = [];
    var seenQn = {};
    for (var q = 0; q < acceptQn.length; q++) {
      var qn = acceptQn[q];
      var info;
      try {
        info = await requestPlayInfo(roomId, qn);
      } catch (e) {
        continue;
      }
      var urls = pickStreamUrls(info);
      // current_qn 为准认领档位（服务端可能静默降档）
      var actualQn = qn;
      var ss = (info.playurl && info.playurl.stream) || [];
      for (var s2 = 0; s2 < ss.length; s2++) {
        var fs2 = ss[s2].format || [];
        for (var f2 = 0; f2 < fs2.length; f2++) {
          var cs2 = fs2[f2].codec || [];
          for (var c2 = 0; c2 < cs2.length; c2++) {
            if (cs2[c2].codec_name === "avc" && cs2[c2].current_qn !== undefined) {
              actualQn = cs2[c2].current_qn;
            }
          }
        }
      }
      if (seenQn[actualQn]) continue;
      seenQn[actualQn] = true;

      if (urls.flv.length > 0) {
        qualities.push({
          roomId: roomId,
          title: qnDesc[actualQn] || ("清晰度 " + actualQn),
          qn: actualQn,
          url: urls.flv[0],
          liveCodeType: "flv",
          liveType: "bilibili",
          userAgent: UA,
          headers: { referer: REFERER },
          playbackHints: { streamFormat: "flv", latencyMode: "standard", isLive: true }
        });
      } else if (urls.hls.length > 0) {
        qualities.push({
          roomId: roomId,
          title: (qnDesc[actualQn] || ("清晰度 " + actualQn)) + " (HLS)",
          qn: actualQn,
          url: urls.hls[0],
          liveCodeType: "hls",
          liveType: "bilibili",
          userAgent: UA,
          headers: { referer: REFERER },
          playbackHints: { streamFormat: "hls", latencyMode: "standard", isLive: true }
        });
      }
    }
    if (qualities.length === 0) {
      Host.raise("UPSTREAM", "未获取到任何可用播放地址（房间可能已下播）");
    }
    return [{
      cdn: "bilibili",
      displayName: "哔哩哔哩",
      qualitys: qualities
    }];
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
    getDanmaku: getDanmaku,
    createDanmakuSession: createDanmakuSession,
    onDanmakuOpen: onDanmakuOpen,
    onDanmakuTick: onDanmakuTick,
    onDanmakuFrame: onDanmakuFrame,
    destroyDanmakuSession: destroyDanmakuSession
  };
})();
