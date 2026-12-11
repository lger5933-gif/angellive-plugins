// AngelLive 斗鱼直播插件 v2.0.0
// 播放取流参考订阅源 CatPaw 包（王二小放牛娃，index.js.md5）里的斗鱼实现（getEncryption +
// md5 链签名 + getH5PlayV1）；分类/列表/搜索/详情/弹幕结构沿用 MoYuM/angellive-plugins。
//
// v2.0.0 重点（画质 + 稳定性，前提是登录）：
// - 登录解锁原画：斗鱼原画（1080P60 / 2K）只对登录账号开放，匿名会被静默降到蓝光4M。
//   取流请求带 authMode:"platform_cookie"，宿主有登录态时注入斗鱼 Cookie；并且登录后用
//   Cookie 里的 dy_did 作为取流 did（与登录设备一致，避免「签名与设备不匹配」被降级）。
//   登录态请求报错时自动退回匿名，保证出流。
// - 稳定：斗鱼流地址里的 token 有时效，旧版开播前把所有档位逐个签好，放久了 / 播放器断线重连
//   就 403（「没有访问资源的许可」）。现在只签当前要播的一档，所有档位与线路都标
//   refreshOnSelect，切换或宿主自动重连时现签现播。
// - 多线路：cdnsWithName 每个 CDN 一条线路（主线路优先，scdn 放最后）。
// - iar=0 / ive=0 / hevc=0：关掉服务端自适应降码率；只要 H.264（斗鱼 H.265 FLV 用非标准
//   codec id，部分播放器解不了，这是另一类「能出画但不稳定」的来源）。
// - 扫码登录：manifest 声明 loginFlow（passport.douyu.com 网页扫码），宿主扫码后保存 Cookie。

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

  // ───────────────────────── 登录态 ─────────────────────────

  function cookieHeader() {
    try { return String(Host.session.getCookieHeader("douyu") || ""); } catch (e) { return ""; }
  }

  function hasLogin() {
    var c = cookieHeader();
    return /(^|;\s*)acf_auth=[^;]+/.test(c) || /(^|;\s*)acf_uid=[^;]+/.test(c);
  }

  function cookieValue(name) {
    var m = new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(cookieHeader());
    return m ? m[1] : "";
  }

  // ───────────────────────── 播放地址（v2.0.0：按需签名） ─────────────────────────
  // 1. 加密挑战：GET /wgapi/livenc/liveweb/websec/getEncryption?did=<did> → {key, rand_str, enc_data, enc_time}
  // 2. md5 链：l = rand_str；重复 enc_time 次 l = md5(l + key)；auth = md5(l + key + roomId + tt)
  // 3. 取流：POST /lapi/live/getH5PlayV1/<roomId>，form: enc_data, tt, did, auth, cdn, rate, hevc, fa, ive, iar
  //    回 data.rtmp_url + data.rtmp_live、data.rtmp_cdn、data.rate、cdnsWithName、multirates

  var ANON_DEVICE_ID = randomHex(32);

  function deviceId(loggedIn) {
    if (loggedIn) {
      var did = cookieValue("dy_did") || cookieValue("acf_did");
      if (/^[0-9a-f]{32}$/i.test(did)) return did;
    }
    return ANON_DEVICE_ID;
  }

  function md5hex(str) {
    return CryptoJS.MD5(str).toString();
  }

  async function fetchEncryption(did) {
    var result = await httpGetJSON(
      "https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=" + did,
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

  async function requestPlayV1Once(roomId, cdn, rate, loggedIn) {
    var did = deviceId(loggedIn);
    var enc = await fetchEncryption(did);
    var auth = buildAuth(roomId, enc);
    var body = "enc_data=" + encodeURIComponent(auth.encData) +
      "&tt=" + encodeURIComponent(auth.tt) +
      "&did=" + encodeURIComponent(did) +
      "&auth=" + encodeURIComponent(auth.auth) +
      "&cdn=" + encodeURIComponent(cdn || "") +
      "&rate=" + encodeURIComponent(String(rate)) +
      "&hevc=0&fa=0&ive=0&iar=0&ver=Douyu_new";
    return httpPostForm(
      "https://www.douyu.com/lapi/live/getH5PlayV1/" + roomId,
      body,
      { referer: "https://www.douyu.com/" + roomId, origin: "https://www.douyu.com" },
      loggedIn ? "platform_cookie" : null
    );
  }

  // 斗鱼 error：0 成功；-5 / 102 / 104 等表示未开播或房间问题；签名类错误换一次挑战重试。
  async function requestPlay(roomId, cdn, rate) {
    var tries = hasLogin() ? [true, false] : [false];
    var last = null;
    for (var t = 0; t < tries.length; t++) {
      for (var attempt = 0; attempt < 2; attempt++) {
        var resp;
        try {
          resp = await requestPlayV1Once(roomId, cdn, rate, tries[t]);
        } catch (e) {
          last = e;
          continue;
        }
        if (resp && resp.error === 0 && resp.data && resp.data.rtmp_url && resp.data.rtmp_live) {
          return { data: resp.data, loggedIn: tries[t] };
        }
        last = resp;
        var err = resp ? Number(resp.error) : NaN;
        if (err === -5 || err === 102 || err === 104 || err === -4) {
          Host.raise("NOT_LIVE", (resp && resp.msg) || "主播未开播");
        }
      }
    }
    if (last && last.message) throw last;
    Host.raise("UPSTREAM", "获取播放地址失败 error=" + (last ? last.error : "?") + " " + ((last && last.msg) || ""));
  }

  function joinStreamURL(data) {
    return String(data.rtmp_url).replace(/\/+$/, "") + "/" + String(data.rtmp_live).replace(/^\/+/, "");
  }

  async function getPlayback(payload) {
    var roomId = String(payload.roomId || "");
    if (!roomId) Host.raise("INVALID_ARGS", "房间号为空");
    var wantCdn = String(payload.cdn || "");
    var wantRate = payload.rate !== undefined && payload.rate !== null && payload.rate !== ""
      ? Number(payload.rate)
      : (payload.qn !== undefined && payload.qn !== null && payload.qn !== "" ? Number(payload.qn) : 0);
    if (!isFinite(wantRate)) wantRate = 0;

    var res = await requestPlay(roomId, wantCdn, wantRate);
    var data = res.data;
    var loggedIn = res.loggedIn;
    var streamUrl = joinStreamURL(data);
    var isHls = /\.m3u8(\?|$)/i.test(streamUrl);
    var actualRate = data.rate !== undefined && data.rate !== null ? Number(data.rate) : wantRate;
    var actualCdn = String(data.rtmp_cdn || wantCdn || "");

    var multirates = (data.multirates || []).slice();
    if (multirates.length === 0) multirates = [{ name: "默认", rate: actualRate }];
    var nameOf = function (rate) {
      for (var k = 0; k < multirates.length; k++) if (Number(multirates[k].rate) === rate) return String(multirates[k].name || "");
      return "清晰度 " + rate;
    };

    // 线路：cdnsWithName；当前真正签到的 CDN 放第一位，scdn 放最后
    var cdns = (data.cdnsWithName || []).map(function (c) {
      return { cdn: String(c.cdn || ""), name: String(c.name || c.cdn || "") };
    }).filter(function (c) { return !!c.cdn; });
    if (cdns.length === 0) cdns = [{ cdn: actualCdn, name: "主线路" }];
    cdns.sort(function (a, b) {
      if (a.cdn === actualCdn && b.cdn !== actualCdn) return -1;
      if (b.cdn === actualCdn && a.cdn !== actualCdn) return 1;
      var aS = a.cdn.indexOf("scdn") === 0, bS = b.cdn.indexOf("scdn") === 0;
      if (aS && !bS) return 1;
      if (!aS && bS) return -1;
      return 0;
    });

    // 档位：当前真正签到的放第一个，其余按 multirates 原顺序（原画在前）
    var rates = [actualRate];
    for (var q = 0; q < multirates.length; q++) {
      var r = Number(multirates[q].rate);
      if (rates.indexOf(r) < 0) rates.push(r);
    }

    var routes = cdns.map(function (c) {
      return {
        cdn: c.cdn,
        displayName: c.name + (loggedIn ? "" : " · 未登录"),
        requestContext: { cdn: c.cdn },
        qualitys: rates.map(function (rate) {
          var title = nameOf(rate);
          // 斗鱼 rate：0=原画最高，其余数字越大越清晰（4 蓝光 > 3 超清 > 2 高清）；
          // 比实际签到的档位更高、却被降级的档位如实标注
          var higher = rate === 0 ? actualRate !== 0 : (actualRate !== 0 && rate > actualRate);
          if (higher && rate === wantRate) title += loggedIn ? "（暂不可用）" : "（需登录）";
          else if (higher && !loggedIn) title += "（需登录）";
          return {
            roomId: roomId,
            title: title,
            qn: rate,
            url: streamUrl,
            liveCodeType: isHls ? "hls" : "flv",
            liveType: "douyu",
            userAgent: UA,
            headers: { referer: "https://www.douyu.com/", origin: "https://www.douyu.com" },
            requestContext: { rate: String(rate), cdn: c.cdn },
            playbackHints: {
              streamFormat: isHls ? "hls" : "flv",
              latencyMode: "standard",
              isLive: true,
              selectionBehavior: "refreshOnSelect"
            }
          };
        })
      };
    });
    return routes;
  }

  // ───────────────────────── 凭证（登录解锁原画） ─────────────────────────

  // Cookie 由宿主保存并在 authMode=platform_cookie 的请求里注入，插件侧不持有。
  function setCredential(payload) {
    var cookie = String((payload && (payload.credential || payload.cookie)) || "").trim();
    return { ok: true, status: { state: cookie || hasLogin() ? "unknown" : "missing" } };
  }

  function clearCredential() {
    return { ok: true };
  }

  // 用一次真实取流探测：取推荐第一个直播间要原画（rate=0），实际 rate 回 0 即原画已解锁。
  async function validateCredential(payload) {
    if (!hasLogin()) {
      var raw = String((payload && (payload.credential || payload.cookie)) || "");
      if (!/(^|;\s*)acf_(uid|auth)=/.test(raw)) {
        return { state: "invalid", message: "Cookie 缺少斗鱼登录字段（acf_uid / acf_auth），请重新扫码" };
      }
    }
    try {
      var rooms = await getRooms({ id: RECOMMEND_ID, page: 1 });
      var live = null;
      for (var i = 0; i < rooms.length; i++) {
        if (rooms[i] && rooms[i].roomId) { live = rooms[i]; break; }
      }
      if (!live) return { state: "unknown", message: "暂无直播间可用于验证登录态" };
      var resp = await requestPlayV1Once(String(live.roomId), "", 0, true);
      if (!resp || resp.error !== 0 || !resp.data) {
        return { state: "unknown", message: "斗鱼返回 error=" + (resp ? resp.error : "?") };
      }
      if (Number(resp.data.rate) === 0) {
        return { state: "valid", message: "登录有效，原画已解锁" };
      }
      return { state: "expired", message: "登录未生效：原画被降级到 rate=" + resp.data.rate + "，请重新扫码登录" };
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
