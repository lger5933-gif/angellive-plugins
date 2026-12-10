// AngelLive 斗鱼直播插件 v1.2.0
// 播放取流参考订阅源 CatPaw 包（王二小放牛娃，index.js.md5）里的斗鱼实现
// （逐行核对过源码，见 README 的机制说明）；分类/列表/搜索/详情/弹幕结构
// 沿用 MoYuM/angellive-plugins 的斗鱼插件（Host.http.request / Host.raise /
// globalThis.LiveParsePlugin / preloadScripts / dist/<id>-<version>.zip + plugins.json 索引）。
//
// 登录（v1.2.0）：斗鱼原画（1080P60 / 原画2K90）只对登录账号开放，匿名请求会被
// 服务器静默降级到蓝光4M（2026-12-10 实测：三个直播间要原画都只给 4000kbps）。
// 本插件用 AngelLive 的凭证机制解锁原画：
// - 宿主（App）在设置里提供斗鱼登录入口（按插件 ID 打开斗鱼登录页），登录后
//   Cookie 存在宿主钥匙串 vault 里，插件侧永远看不到 Cookie 明文。
// - 取流请求（getH5PlayV1）带 authMode:"platform_cookie"，宿主在有登录态时把
//   Cookie 注入请求头；未登录时不注入，走匿名（最高蓝光4M），不报错。
// - setCredential / clearCredential / validateCredential 由宿主调用，照抖音
//   插件（MoYuM 1.0.0）的同名接口实现。validateCredential 用一次真实取流探测：
//   取推荐列表第一个直播间要原画，实际 rate 回 0 即登录有效，回 4 即未生效。

(function () {
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  var RECOMMEND_ID = "0";

  // ───────────────────────── HTTP 封装（Host.http.request 返回 Promise） ─────────────────────────

  async function httpGetJSON(url, extraHeaders) {
    var headers = Object.assign({ "user-agent": UA }, extraHeaders || {});
    var resp = await Host.http.request({ url: url, method: "GET", headers: headers, timeout: 15 });
    if (resp.status < 200 || resp.status >= 300) {
      Host.raise("NETWORK", "HTTP " + resp.status + ": " + url);
    }
    try {
      return JSON.parse(resp.bodyText);
    } catch (e) {
      Host.raise("PARSE", "响应不是合法 JSON: " + url);
    }
  }

  // authMode 由调用方传入（如 "platform_cookie"）：宿主在有登录态时把对应
  // 平台的 Cookie 注入请求头；未登录时不注入，请求照常走匿名。插件侧不持有 Cookie。
  async function httpPostForm(url, formBody, extraHeaders, authMode) {
    var headers = Object.assign({
      "user-agent": UA,
      "content-type": "application/x-www-form-urlencoded"
    }, extraHeaders || {});
    var req = { url: url, method: "POST", headers: headers, body: formBody, timeout: 15 };
    if (authMode) req.authMode = authMode;
    var resp = await Host.http.request(req);
    if (resp.status < 200 || resp.status >= 300) {
      Host.raise("NETWORK", "HTTP " + resp.status + ": " + url);
    }
    try {
      return JSON.parse(resp.bodyText);
    } catch (e) {
      Host.raise("PARSE", "响应不是合法 JSON: " + url);
    }
  }

  // ───────────────────────── 房间数据映射 ─────────────────────────

  function resolveAvatarUrl(av) {
    if (!av) return "";
    // 不同接口下 av 字段格式不一致：分类房间列表(mixList)给的是路径片段，
    // 需要自己拼前后缀；推荐位(allpage)给的已经是完整 URL，直接用即可。
    if (av.indexOf("http") === 0) return av;
    return "https://apic.douyucdn.cn/upload/" + av + "_middle.jpg";
  }

  function mapRoomItem(item) {
    return {
      userName: String(item.nn || ""),
      roomTitle: String(item.rn || ""),
      roomCover: String(item.rs16 || item.rs16_avif || ""),
      userHeadImg: resolveAvatarUrl(item.av),
      liveState: "live",
      userId: String(item.uid || ""),
      roomId: String(item.rid || ""),
      liveWatchedCount: item.ol !== undefined ? String(item.ol) : undefined
    };
  }

  async function fetchRoomList(url) {
    var result = await httpGetJSON(url);
    var rl = (result.data && result.data.rl) || [];
    var rooms = [];
    for (var i = 0; i < rl.length; i++) {
      if (rl[i].type !== 1) continue; // type!=1 是广告位/推荐位，不是真实房间
      rooms.push(mapRoomItem(rl[i]));
    }
    return rooms;
  }

  // ───────────────────────── 分类 ─────────────────────────

  async function getCategories() {
    var result = await httpGetJSON("https://m.douyu.com/api/cate/list");
    var cate1List = (result.data && result.data.cate1Info) || [];
    var cate2List = (result.data && result.data.cate2Info) || [];

    var categories = [{
      id: RECOMMEND_ID,
      title: "推荐",
      icon: "",
      // 二级分类 UI 需要至少一个子项才会触发房间列表请求，空 subList 会导致
      // "推荐" 分类下的房间区域永远请求不到数据（真机 UI 测试实测出的问题）。
      subList: [{
        id: RECOMMEND_ID,
        parentId: RECOMMEND_ID,
        title: "推荐",
        icon: ""
      }]
    }];

    for (var i = 0; i < cate1List.length; i++) {
      var c1 = cate1List[i];
      var subList = [];
      for (var j = 0; j < cate2List.length; j++) {
        var c2 = cate2List[j];
        if (c2.cate1Id === c1.cate1Id) {
          subList.push({
            id: String(c2.cate2Id),
            parentId: String(c1.cate1Id),
            title: String(c2.cate2Name || ""),
            icon: String(c2.icon || "")
          });
        }
      }
      categories.push({
        id: String(c1.cate1Id),
        title: String(c1.cate1Name || ""),
        icon: "",
        subList: subList
      });
    }
    return categories;
  }

  // ───────────────────────── 房间列表 / 推荐 ─────────────────────────

  async function getRooms(payload) {
    var id = String(payload.id || "");
    var page = payload.page || 1;
    if (id === RECOMMEND_ID || id === "") {
      return fetchRoomList("https://www.douyu.com/japi/weblist/apinc/allpage/6/" + page);
    }
    return fetchRoomList("https://www.douyu.com/gapi/rkc/directory/mixList/2_" + id + "/" + page);
  }

  // ───────────────────────── 搜索 ─────────────────────────

  function randomHex(length) {
    var chars = "0123456789abcdef";
    var out = "";
    for (var i = 0; i < length; i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
  }

  async function search(payload) {
    var keyword = encodeURIComponent(String(payload.keyword || ""));
    var page = payload.page || 1;
    var did = randomHex(32);
    var url = "https://www.douyu.com/japi/search/api/searchShow?kw=" + keyword +
      "&page=" + page + "&pageSize=20";
    var result = await httpGetJSON(url, {
      referer: "https://www.douyu.com/search/",
      Cookie: "dy_did=" + did + ";acf_did=" + did
    });
    if (result.error !== 0) {
      Host.raise("UPSTREAM", result.msg || "搜索失败");
    }
    var list = (result.data && result.data.relateShow) || [];
    var rooms = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      rooms.push({
        userName: String(item.nickName || ""),
        roomTitle: String(item.roomName || ""),
        roomCover: String(item.roomSrc || ""),
        userHeadImg: "",
        liveState: item.roomType === 0 ? "live" : "unknow",
        userId: "",
        roomId: String(item.rid || "")
      });
    }
    return rooms;
  }

  // ───────────────────────── 直播状态 ─────────────────────────

  async function fetchRoomInfo(roomId) {
    var url = "https://www.douyu.com/betard/" + roomId;
    var result = await httpGetJSON(url, { referer: "https://www.douyu.com/" + roomId });
    return result.room || {};
  }

  function normalizeLiveState(room) {
    if (room.show_status === 1 && room.videoLoop !== 1) return "live";
    if (room.videoLoop === 1) return "video";
    return "close";
  }

  async function getLiveState(payload) {
    var room = await fetchRoomInfo(payload.roomId);
    return { liveState: normalizeLiveState(room) };
  }

  // ───────────────────────── 房间详情 ─────────────────────────

  async function getRoomDetail(payload) {
    var roomId = String(payload.roomId || "");
    var room = await fetchRoomInfo(roomId);
    return {
      userName: String(room.owner_name || ""),
      roomTitle: String(room.room_name || ""),
      roomCover: String(room.room_pic || ""),
      userHeadImg: String(room.owner_avatar || ""),
      liveState: normalizeLiveState(room),
      userId: String(room.owner_uid || ""),
      roomId: String(room.room_id || roomId),
      liveWatchedCount: room.room_biz_all && room.room_biz_all.hot !== undefined
        ? String(room.room_biz_all.hot)
        : undefined
    };
  }

  // ───────────────────────── 播放地址（签名核心，v1.1.0：订阅 CatPaw 方式） ─────────────────────────
  // 订阅包里的斗鱼取流办法（逐行核对过源码，见 README 的机制说明）：
  // 1. 加密挑战：GET https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=<随机 32 位 hex>
  //    回 {key, rand_str, enc_data, enc_time}。
  // 2. md5 链签名：l = rand_str；重复 enc_time 次 l = md5(l + key)；
  //    tt = 当前 unix 秒；auth = md5(l + key + roomId + tt)。
  // 3. 取流：POST https://www.douyu.com/lapi/live/getH5PlayV1/<roomId>，
  //    form: enc_data, tt, did, auth, hevc=1, fa=0, ive=0, rate, cdn。
  //    回 data.rtmp_url + data.rtmp_live（拼成最终 URL）、cdnsWithName、multirates。
  // 注意：订阅包在 CatPaw 里对 .flv 走它自己的服务端代理（/spider/douyu/3/proxy/flv），
  // 插件里没有这个代理，直接返回直连 URL；斗鱼 FLV 在 App 内实测不卡。
  // v1.0.2 的做法（homeH5Enc 下发 JS 再 eval 算签 + getH5Play）已废弃：
  // eval 远端脚本风险高，且 getH5PlayV1 是订阅正在用的办法。

  // CatPaw 的 did：启动时生成一个随机 UUID（去横线），全程共用。
  var DEVICE_ID = randomHex(32);

  function md5hex(str) {
    return CryptoJS.MD5(str).toString();
  }

  async function fetchEncryption() {
    var result = await httpGetJSON(
      "https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=" + DEVICE_ID,
      { referer: "https://www.douyu.com/" }
    );
    var data = result && result.data;
    if (!data || !data.key || !data.rand_str || !data.enc_data) {
      Host.raise("UPSTREAM", "斗鱼加密挑战为空");
    }
    var encTime = Number(data.enc_time);
    if (!Number.isInteger(encTime) || encTime < 0 || encTime > 100000) {
      Host.raise("UPSTREAM", "斗鱼加密轮数无效: " + data.enc_time);
    }
    return data;
  }

  function buildAuth(roomId, enc) {
    var l = String(enc.rand_str);
    for (var i = 0; i < Number(enc.enc_time); i++) l = md5hex(l + enc.key);
    var tt = String(Math.floor(Date.now() / 1000));
    var auth = md5hex(l + enc.key + roomId + tt);
    return { encData: String(enc.enc_data), tt: tt, auth: auth };
  }

  async function requestPlayV1(roomId, auth, cdn, rate) {
    var body = "enc_data=" + encodeURIComponent(auth.encData) +
      "&tt=" + encodeURIComponent(auth.tt) +
      "&did=" + encodeURIComponent(DEVICE_ID) +
      "&auth=" + encodeURIComponent(auth.auth) +
      "&hevc=1&fa=0&ive=0" +
      "&rate=" + encodeURIComponent(String(rate === undefined ? -1 : rate)) +
      "&cdn=" + encodeURIComponent(cdn || "");
    return httpPostForm(
      "https://www.douyu.com/lapi/live/getH5PlayV1/" + roomId,
      body,
      { referer: "https://www.douyu.com/" + roomId },
      "platform_cookie"
    );
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    var enc = await fetchEncryption();
    var auth = buildAuth(roomId, enc);
    var first = await requestPlayV1(roomId, auth, "", -1);
    if (first.error !== 0 || !first.data) {
      Host.raise("UPSTREAM", "获取播放地址失败 error=" + first.error + " " + (first.msg || ""));
    }

    var cdns = [];
    var cdnsWithName = first.data.cdnsWithName || [];
    for (var i = 0; i < cdnsWithName.length; i++) {
      cdns.push(String(cdnsWithName[i].cdn));
    }
    // scdn 开头的线路优先级放最后（历史经验：这类线路稳定性较差）
    cdns.sort(function (a, b) {
      var aScdn = a.indexOf("scdn") === 0;
      var bScdn = b.indexOf("scdn") === 0;
      if (aScdn && !bScdn) return 1;
      if (!aScdn && bScdn) return -1;
      return 0;
    });
    if (cdns.length === 0) cdns.push("");

    var multirates = first.data.multirates || [];
    var qualities = [];
    var claimedRates = {};
    for (var q = 0; q < multirates.length; q++) {
      var rate = multirates[q].rate;
      var resp;
      try {
        resp = await requestPlayV1(roomId, auth, cdns[0], rate);
      } catch (e) {
        continue;
      }
      if (resp.error !== 0 || !resp.data || !resp.data.rtmp_url || !resp.data.rtmp_live) continue;

      // 以服务端实际下发的 rate 为准认领档位：斗鱼在限流/降级时会静默改档，
      // 照请求值贴标签会让用户选了原画却在看高清。同一真实档位只保留一条。
      var actualRate = resp.data.rate;
      if (actualRate === undefined || actualRate === null) actualRate = rate;
      if (claimedRates[actualRate]) continue;
      claimedRates[actualRate] = true;

      var actualName = String(multirates[q].name || "");
      for (var k = 0; k < multirates.length; k++) {
        if (multirates[k].rate === actualRate) {
          actualName = String(multirates[k].name || actualName);
          break;
        }
      }

      var url = String(resp.data.rtmp_url).replace(/\/+$/, "") + "/" +
        String(resp.data.rtmp_live).replace(/^\/+/, "");
      var isHls = /\.m3u8(\?|$)/i.test(url);
      qualities.push({
        roomId: roomId,
        title: actualName,
        qn: actualRate,
        url: url,
        liveCodeType: isHls ? "hls" : "flv",
        liveType: "douyu",
        userAgent: UA,
        headers: { referer: "https://www.douyu.com/" + roomId },
        playbackHints: {
          streamFormat: isHls ? "hls" : "flv",
          latencyMode: "standard",
          isLive: true
        }
      });
    }
    if (qualities.length === 0) {
      Host.raise("UPSTREAM", "未获取到任何可用播放地址（房间可能已下播）");
    }

    return [{
      cdn: cdns[0],
      displayName: "斗鱼",
      qualitys: qualities
    }];
  }

  // ───────────────────────── 凭证（登录解锁原画） ─────────────────────────

  // Cookie 本身由宿主保存并在 authMode=platform_cookie 的请求里注入，插件侧无需持有。
  // 宿主在用户登录/登出时调用这两个接口；插件只返回状态，不读写 Cookie。
  function setCredential(payload) {
    var cookie = String((payload && (payload.credential || payload.cookie)) || "").trim();
    return { ok: true, status: { state: cookie ? "unknown" : "missing" } };
  }

  function clearCredential() {
    return { ok: true };
  }

  // 用一次真实取流探测登录态：取推荐列表第一个直播间，要原画（rate=0），
  // 实际 rate 回 0 即登录有效、原画已解锁；回 4（蓝光4M）即登录未生效或已失效。
  async function validateCredential(payload) {
    var cookie = String((payload && (payload.credential || payload.cookie)) || "").trim();
    if (!/(^|;\s*)acf_uid=/.test(cookie) && !/(^|;\s*)acf_auth=/.test(cookie)) {
      return { state: "invalid", message: "Cookie 缺少斗鱼登录字段（acf_uid / acf_auth）" };
    }
    try {
      var rooms = await getRooms({ categoryId: RECOMMEND_ID, page: 1 });
      var live = null;
      for (var i = 0; i < rooms.length; i++) {
        if (rooms[i] && rooms[i].roomId) { live = rooms[i]; break; }
      }
      if (!live) {
        return { state: "unknown", message: "暂无直播间可用于验证登录态" };
      }
      var enc = await fetchEncryption();
      var auth = buildAuth(String(live.roomId), enc);
      var resp = await requestPlayV1(String(live.roomId), auth, "", 0);
      if (resp.error !== 0 || !resp.data) {
        return { state: "unknown", message: "斗鱼返回 error=" + resp.error };
      }
      if (resp.data.rate === 0) {
        return { state: "valid", message: "原画已解锁" };
      }
      return { state: "expired", message: "登录未生效：原画被降级到 rate=" + resp.data.rate + "，请重新登录" };
    } catch (e) {
      return { state: "unknown", message: String(e && e.message ? e.message : e) };
    }
  }

  // ───────────────────────── 分享码解析 ─────────────────────────

  async function resolveShare(payload) {
    var code = String(payload.shareCode || "");
    var match = code.match(/douyu\.com\/(\d+)/) || code.match(/(\d{4,})/);
    if (!match) {
      Host.raise("INVALID_ARGS", "无法从分享内容中识别房间号");
    }
    return getRoomDetail({ roomId: match[1] });
  }

  // ───────────────────────── 弹幕 ─────────────────────────

  function u8(v) { return v & 0xff; }

  function utf8Encode(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6));
        out.push(0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff) {
        i += 1;
        if (i >= str.length) break;
        var c2 = str.charCodeAt(i);
        var u = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
        out.push(0xf0 | (u >> 18));
        out.push(0x80 | ((u >> 12) & 0x3f));
        out.push(0x80 | ((u >> 6) & 0x3f));
        out.push(0x80 | (u & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12));
        out.push(0x80 | ((c >> 6) & 0x3f));
        out.push(0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function utf8Decode(bytes) {
    var out = "";
    var i = 0;
    while (i < bytes.length) {
      var c = bytes[i++] & 0xff;
      if ((c & 0x80) === 0) {
        out += String.fromCharCode(c);
      } else if ((c & 0xe0) === 0xc0) {
        if (i >= bytes.length) break;
        var c2 = bytes[i++] & 0x3f;
        out += String.fromCharCode(((c & 0x1f) << 6) | c2);
      } else if ((c & 0xf0) === 0xe0) {
        if (i + 1 >= bytes.length) break;
        var c21 = bytes[i++] & 0x3f;
        var c22 = bytes[i++] & 0x3f;
        out += String.fromCharCode(((c & 0x0f) << 12) | (c21 << 6) | c22);
      } else {
        if (i + 2 >= bytes.length) break;
        var c31 = bytes[i++] & 0x3f;
        var c32 = bytes[i++] & 0x3f;
        var c33 = bytes[i++] & 0x3f;
        var uu = ((c & 0x07) << 18) | (c31 << 12) | (c32 << 6) | c33;
        uu -= 0x10000;
        out += String.fromCharCode(0xd800 + ((uu >> 10) & 0x3ff));
        out += String.fromCharCode(0xdc00 + (uu & 0x3ff));
      }
    }
    return out;
  }

  function encodeDanmuPacket(msg) {
    var msgBytes = utf8Encode(String(msg || ""));
    var dataLen = msgBytes.length + 9;
    var out = [];
    out.push(u8(dataLen), u8(dataLen >> 8), u8(dataLen >> 16), u8(dataLen >> 24));
    out.push(u8(dataLen), u8(dataLen >> 8), u8(dataLen >> 16), u8(dataLen >> 24));
    out.push(0xb1, 0x02, 0x00, 0x00);
    for (var i = 0; i < msgBytes.length; i++) out.push(msgBytes[i]);
    out.push(0x00);
    return out;
  }

  function readInt32LE(bytes, idx) {
    return (bytes[idx] & 0xff)
      | ((bytes[idx + 1] & 0xff) << 8)
      | ((bytes[idx + 2] & 0xff) << 16)
      | ((bytes[idx + 3] & 0xff) << 24);
  }

  function pickField(msg, key) {
    var re = new RegExp(key + "@=(.*?)/");
    var m = re.exec(msg);
    return m && m[1] ? m[1] : "";
  }

  function mapDanmuColor(col) {
    switch (col) {
      case 1: return 0xFF0000;
      case 2: return 0x1E7DF0;
      case 3: return 0x7AC84B;
      case 4: return 0xFF7F00;
      case 5: return 0x9B39F4;
      case 6: return 0xFF69B4;
      default: return 0xFFFFFF;
    }
  }

  function parseDanmuMessages(bytes) {
    var messages = [];
    var offset = 0;
    while (offset + 12 <= bytes.length) {
      var bodyLen = readInt32LE(bytes, offset) - 12;
      if (bodyLen <= 0 || offset + 12 + bodyLen > bytes.length) break;
      var body = bytes.slice(offset + 12, offset + 12 + bodyLen);
      var text = utf8Decode(body);
      if (text.indexOf("chatmsg") >= 0) {
        var dms = parseInt(pickField(text, "dms"), 10);
        if (!isNaN(dms) && dms > -1) {
          var nickname = pickField(text, "nn");
          var content = pickField(text, "txt");
          var col = parseInt(pickField(text, "col"), 10);
          if (isNaN(col)) col = 0;
          messages.push({ nickname: nickname || "", text: content || "", color: mapDanmuColor(col) });
        }
      }
      offset += 12 + bodyLen;
    }
    return messages;
  }

  function bytesToBase64(bytes) {
    var binary = "";
    var chunkSize = 0x2000;
    for (var i = 0; i < bytes.length; i += chunkSize) {
      var chunk = bytes.slice(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    var binary = atob(b64);
    var bytes = [];
    for (var i = 0; i < binary.length; i++) bytes.push(binary.charCodeAt(i) & 0xff);
    return bytes;
  }

  function getDanmaku(payload) {
    return {
      args: { roomId: payload.roomId },
      transport: {
        kind: "websocket",
        url: "wss://danmuproxy.douyu.com:8506/",
        frameType: "binary"
      },
      runtime: { driver: "plugin_js_v1" }
    };
  }

  var danmakuSessions = {};

  function createDanmakuSession(payload) {
    danmakuSessions[payload.connectionId] = { roomId: String(payload.roomId || "") };
    return { ok: true };
  }

  function onDanmakuOpen(payload) {
    var session = danmakuSessions[payload.connectionId];
    if (!session) return { ok: false };
    var roomId = session.roomId;
    var loginPacket = encodeDanmuPacket("type@=loginreq/roomid@=" + roomId + "/");
    var joinPacket = encodeDanmuPacket("type@=joingroup/rid@=" + roomId + "/gid@=-9999/");
    return {
      ok: true,
      writes: [
        { kind: "binary", bytesBase64: bytesToBase64(loginPacket) },
        { kind: "binary", bytesBase64: bytesToBase64(joinPacket) }
      ],
      timer: { mode: "heartbeat", intervalMs: 45000 }
    };
  }

  function onDanmakuTick(payload) {
    var heartbeat = encodeDanmuPacket("type@=mrkl/");
    return { writes: [{ kind: "binary", bytesBase64: bytesToBase64(heartbeat) }] };
  }

  function onDanmakuFrame(payload) {
    if (payload.frameType !== "binary" || !payload.bytesBase64) {
      return {};
    }
    var bytes = base64ToBytes(payload.bytesBase64);
    var messages = parseDanmuMessages(bytes);
    return { messages: messages };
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
