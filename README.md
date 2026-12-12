# angellive-plugins（自建）

给 AngelLive 插件协议用的自建直播源（Lgerkino 与官方 AngelLive App 都能加载）：哔哩哔哩、虎牙、斗鱼、抖音。

## v2（2026-12-11）：登录解锁高画质 + 稳定性重做

**核心结论：高画质的前提是登录**——B 站匿名最高超清 720P30，斗鱼匿名最高蓝光4M，原画都只给登录账号。
同时旧版「能看高画质但很容易弹出『没有访问资源的许可』」的根因有三个，v2 全部处理：

| 根因 | 现象 | v2 处理 |
|---|---|---|
| 开播前把所有档位逐个签好，地址里的 token 有时效 / 一次性 | 放久了或播放器断线重连 → CDN 返回 403 → 弹「没有访问资源的许可」 | 只签当前要播的一档；所有档位 `selectionBehavior: refreshOnSelect`，切换时现签；App 端遇 403/断流自动重签重连（见下） |
| Lgerkino 宿主只从 `{request:{...}}` 信封里读 `authMode` | 插件写的 `authMode:"platform_cookie"` 从没生效 → 斗鱼 v1.2 的「登录解锁原画」其实一直是匿名 | 宿主修复：平铺请求也认 `authMode`，并按平台域名白名单注入 Cookie |
| 抖音请求总带匿名 ttwid Cookie | 宿主看到已有 Cookie 就不注入登录态 → 搜索登录态无效 | 已登录时不带匿名 Cookie，改由宿主注入；被风控自动退回匿名 |

### 版本

| 插件 | 版本 | 登录后 | 未登录 | sha256 |
|---|---|---|---|---|
| bilibili | 2.0.0 | 原画 / 蓝光 / 4K（随直播间） | 超清 720P | `3d667c61a75337c4908ad8bba7b5492bc2813024238e459ef4f7e9f9c26f2ae6` |
| douyu | 2.0.0 | 原画 1080P60 / 2K | 蓝光4M | `1707e0113abba149b9de99b5f2c757feb9b6f945fa460e19ef792a482c3c9961` |
| douyin | 1.1.0 | 全画质 + 搜索 + 登录态取流 | 全画质（无搜索） | `37aeaf67be3f896f77f1347e40daa605482bad8d8478e9f0d89a0021ff5998e3` |
| huya | 2.3.0 | 同左（虎牙不需要登录） | WUP 实时 Token + 端侧探测，只给能播的 FLV 线路 | `9a291e4df2b5dd6d0c353a0033eda6c0a7a0d0636f22f8897050de89ff84e443` |

### 虎牙 v2.0.0（2026-12-11）

v1.3.3 在 App 里「直播流已失效，正在重新获取」后一直缓冲，原因是插件校验 HLS 播放列表用的是 Chrome UA，
返回给播放器的却是 HYSDK UA，虎牙 CDN 按 UA 拒绝分片。v2 换成 dart_simple_live 当前在用的取流方式：

1. 每路流现取 CDN Token：`POST http://wup.huya.com`（Tars/TUP3，servant `liveui`，func `getCdnTokenInfoEx`，
   `tId.sHuYaUA = pc_exe&7060000&official`），回 `sFlvToken`。插件里手写了最小 Tars 编解码。
2. 重算签名：`seqid = uid + 毫秒`，`secretHash = md5(seqid|ctype|t)`，`u = rotl64(uid)`，
   `wsSecret = md5(fm前缀_u_streamName_secretHash_wsTime)`；URL 加 `&codec=264`，原画不带 `ratio`。
3. 播放只带 `HYSDK(Windows, 30000002)_APP(pc_exe&7060000&official)_SDK(trans&2.32.3.5646)` UA，FFmpeg 播 FLV。
4. 返回前用宿主新增的 `Host.http.probe`（只读前 16 字节就断开）验证 FLV 头，只给真能拉到的 CDN；
   宿主不支持探测（官方 AngelLive）时全部返回并标「未验证」，另附旧版 HLS 线路兜底。

## 线路与清晰度

- **B 站**：每个 CDN 节点一条线路，FLV(H.264) 优先 → HLS-TS → HLS-fMP4 → HLS-fMP4 H.265；mcdn(P2P) 节点不用。
  线路 ID 是 `flv-1 / hls-1 …`，重签后能对回同一条线路。登录态取流失败（Cookie 失效 / -352 风控）自动退回匿名。
- **斗鱼**：`cdnsWithName` 每个 CDN 一条线路（当前签到的 CDN 第一，scdn 最后）；`iar=0&ive=0` 关掉自适应降码率，
  `hevc=0` 只取 H.264；登录后用 Cookie 里的 `dy_did` 当取流 did。
- 当前真正签到的档位排第一；被服务端降级的更高档位如实标注「（需登录）」，不谎报画质。

### 扫码登录

- manifest 声明了 `loginFlow`（网页扫码）；B 站另声明 `loginChallenge`（原生二维码，官方 AngelLive 宿主可用）。
- Lgerkino：直播 →「Angel Live 插件与凭证」→ 平台登录 Cookie 金库 → 每个平台右侧「扫码」。
  B 站走原生扫码页；斗鱼/抖音打开平台官方登录页（桌面版，默认显示二维码），用手机 App 扫码确认即可，
  单台 iPhone 可「保存二维码」后在 App 扫一扫里选相册。登录成功后自动保存到 Keychain 并调用插件 `validateCredential` 校验。

### 上线

```
# 1. 把本目录覆盖到仓库根目录后
git add -A && git commit -m "v2: login-unlocked quality + on-demand re-signing" && git push
# 2. App 里「全部热更」即可（索引地址不变）
https://ghfast.top/https://raw.githubusercontent.com/lger5933-gif/angellive-plugins/main/plugins.json
```

改源码后重新打包：`cd plugins/<id> && zip -q -X ../../dist/<id>-<version>.zip manifest.json index.js <preloadScripts...>`，
再把 `sha256sum dist/*.zip` 填回 `plugins.json`。

---

## 历史记录（v1，2026-12-10）


给 [AngelLive](https://github.com/pcccccc/AngelLive) 用的自建插件源：**哔哩哔哩、虎牙、斗鱼、抖音**四家直播。
官方插件源（`pcccccc/LiveParse` / `plugins.carsonn.works`）已失效；
市面上唯一可用的第三方源 MoYuM/angellive-plugins 只有斗鱼和抖音，
这里按同一套插件协议（沙盒 JS 插件，`manifest.json` + entry 脚本）补上 B 站和虎牙，
并把斗鱼按订阅源验证的办法重写了一遍（v1.1.0），v1.2.0 又加了登录解锁原画。

参考实现：[xiaoyaocz/dart_simple_live](https://github.com/xiaoyaocz/dart_simple_live)
（BilibiliSite / HuyaSite 的接口与签名逻辑），
插件结构与 Host API 用法对齐 [MoYuM/angellive-plugins](https://github.com/MoYuM/angellive-plugins)
的斗鱼插件（`Host.http.request` / `Host.raise` / `globalThis.LiveParsePlugin` /
`preloadScripts` / `dist/<id>-<version>.zip` + `plugins.json` 索引）。
虎牙 v1.3.3 与斗鱼 v1.2.0 的取流办法另参考订阅源 CatPaw 包
（王二小放牛娃，`index.js.md5`，约 6.6MB 编译 JS）里的虎牙/斗鱼直播实现，
机制已逐行核对，见下「订阅取流机制（CatPaw 包实测）」。

## 目录结构

- `plugins.json` — 插件索引（AngelLive「插件源管理」里添加的就是这个文件的 URL）
- `plugins/bilibili/` — B 站插件源码（`manifest.json` + `index.js` + `md5.js` + `pako_inflate.min.js`）
- `plugins/huya/` — 虎牙插件源码（`manifest.json` + `index.js` + `md5.js`；v1.3.0 起恢复 md5 preload，用于 fm 签名）
- `plugins/douyu/` — 斗鱼插件源码（`manifest.json` + `index.js` + `cryptojs.js`；v1.1.0 起按订阅办法重写播放；v1.2.0 加登录解锁原画）
- `dist/bilibili-1.0.0.zip`、`dist/huya-2.1.0.zip`、`dist/douyu-1.2.0.zip`、`dist/douyin-1.0.0.zip` — 打包产物，索引里的 zipURL 指向这里
- `scripts/verify-plugins.mjs` — 端到端验证脚本（mock Host，跑真实接口）

## 功能对照

| 能力 | 哔哩哔哩 | 虎牙 | 斗鱼 | 抖音 |
| --- | --- | --- | --- | --- |
| 分类 | ✅ | ✅ | ✅ | ✅ |
| 房间列表 / 推荐 | ✅ | ✅ | ✅ | ✅ |
| 搜索 | ✅（关键词；纯数字当房间号直查） | ✅（关键词；纯数字当房间号直查） | ✅（关键词） | ⚠️ 关键词搜索需登录；未登录时可直接输入房间号或粘贴直播间链接 |
| 房间详情 | ✅ | ✅ | ✅ | ✅ |
| 直播状态 | ✅ | ✅ | ✅ | ✅ |
| 播放 | ✅ FLV（逐档请求，服务端降档时按实际档位认领，不谎报画质） | ✅ HLS 优先（TX/HS + 网页端 TX），FLV 三路备选；最高档蓝光 8M 实测 1080p 真 60fps，网页端另有蓝光 20M（真 60fps） | ✅ 直连 FLV/HLS（按服务端实际下发的 rate 认领档位）；取流办法见下 | ✅ FLV + HLS（匿名 ttwid 可拿全部画质，含蓝光/原画） |
| 分享链接解析 | ✅ `live.bilibili.com/<房间号>` | ✅ `huya.com/<房间号>` | ✅ `douyu.com/<房间号>` | ✅ `live.douyin.com/<房间号>` |
| 弹幕 | ⚠️ 已实现，需在 App 内实测（见下） | ⚠️ v2.2.0 起已实现（Tars 帧编解码已用合成包验证，wss 需在 App 内实测） | ✅ 已实现（建连包已验证，wss 需在 App 内实测） | ✅ 已实现（需在 App 内实测） |

四个插件都**无需登录、不含任何 Cookie / token / 账号凭证**，全部走匿名接口。

## 上线步骤

仓库已建好（`lger5933-gif/angellive-plugins`，`main` 分支），`plugins.json` 里的
zipURL 已是真实地址（ghfast 镜像 + raw 直连各一条）。在 AngelLive App「插件源管理」里
添加索引地址即可：

- `https://ghfast.top/https://raw.githubusercontent.com/lger5933-gif/angellive-plugins/main/plugins.json`
- 有稳定代理/VPN 时也可直接用无镜像前缀的原始地址。

改动插件源码后：重新打包 `dist/<id>-<version>.zip`，更新 `plugins.json`
里的版本号与 sha256（见下），把新文件推到仓库 `main` 分支，App 内重新拉取即可。

### 重新打包 / 更新 sha256

```bash
cd plugins/bilibili && zip -q -X ../../dist/bilibili-1.0.0.zip manifest.json index.js md5.js pako_inflate.min.js
cd ../huya && zip -q -X ../../dist/huya-2.1.0.zip manifest.json index.js md5.js
cd ../douyu && zip -q -X ../../dist/douyu-1.1.0.zip manifest.json index.js cryptojs.js
cd ../.. && sha256sum dist/*.zip   # 把结果填回 plugins.json 对应插件的 sha256 字段
```

当前已验证的 sha256（2026-12-10 打包）：

| 文件 | sha256 |
| --- | --- |
| `dist/bilibili-1.0.0.zip` | `63cd57ce1c06753e913c5dd1765b1c806ef89fae7fe6c05907b879e9455ed800` |
| `dist/huya-2.1.0.zip` | `d36218ba4d3b9f2878b95f842d1fa7a9ca5fe92454e5372a3735a5de315460c6` |
| `dist/douyu-1.1.0.zip` | `17e05a0d8c0dc0993b1ccdd1699919560966405cf7397cc86bf91882d15f479b` |
| `dist/douyin-1.0.0.zip` | `4a02208a37e4958404827c418d690ff64e5e71acf3e7d989435bc89917977c21` |

旧包 `dist/huya-1.2.0.zip`、`dist/douyu-1.0.2.zip` 已被新版取代，`plugins.json` 不再引用，
可从仓库删除（本地留作回滚备份亦可）。

## 验证方法

```bash
node scripts/verify-plugins.mjs bilibili [房间号]
node scripts/verify-plugins.mjs huya [房间号]
node scripts/verify-plugins.mjs douyu [房间号]
```

不传房间号时自动挑推荐列表第一间。脚本 mock `Host.http.request`（curl 实现，
因沙盒的 node fetch 对 B 站出口不稳定），跑插件真实代码走真实接口：
HLS 查 m3u8 播放列表是否有效（含 .ts 分片），FLV 查前 3 字节是否为 `FLV` 魔数。

## 订阅取流机制（CatPaw 包实测，2026-12-10）

订阅源：`https://9280.kstore.vip/cat/index.js.md5`（王二小放牛娃 CatPaw 包，
本次下载 6,840,684 字节，md5 与同目录 `.md5` 校验文件一致）。
以下机制是逐行读源码核对过的，不是口头转述。

### 虎牙（订阅包内 `key:"huya"`）

- 房间信息：`GET https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=<房间号>`
  （iPhone UA），`data.stream.baseSteamInfoList`（AL/TX/HS 三路，每路
  `sFlvUrl` / `sHlsUrl` / `sFlvAntiCode` / `sHlsAntiCode` / `sStreamName` /
  `sFlvUrlSuffix`）+ `data.stream.flv.rateArray`（档位 `sDisplayName` / `iBitRate`）
  + `data.liveData`（`realLiveStatus` 为 `ON`/`1` 才是在播）。
  非数字房间号时先取 `www.huya.com/<id>` 页面的 canonical 链接解析出数字号。
- 匿名登录拿真 UID：`POST https://udblgn.huya.com/web/anonymousLogin`，
  JSON `{appId:5002, byPass:3, context:"", version:"2.4", data:{}}`，回 `data.uid`。
- 签名：anticoide 里的 `fm` 是 base64 模板（每房间会变，本次实测为
  `DWq8BcJ3h6DJt6TY_$0_$1_$2_$3`），`$0`=uid，`$1`=streamName，
  `$2`=seqid（`Date.now()*10`），`$3`=wsTime；`wsSecret = md5(替换后的模板)`。
  最终 URL：`{cdnBase}{streamName}.{flv|m3u8}?wsSecret=..&wsTime=..&u=..&seqid=..`
  + anticode 里的 `txyp`/`fs`/`sphdcdn`/`sphdDC`/`sphd`/`exsphd`（有则原样带上）
  + `&ratio=<iBitRate>`。FLV 的 cdnBase 另做 `/huyalive`→`/src` 替换与
  AL/TX/HS 域名归一化。
- 订阅包只出 FLV（`format:"video/x-flv"`）；HLS 是本插件在同一套签名上延伸的：
  用 `sHlsUrl` + `sHlsAntiCode` 拼 `.m3u8` 地址，签名算法完全相同。
- 关键验证：CDN 只校验 `wsSecret` 与 `u`/`seqid` 是否对应，不校验 uid 是否真实——
  沙盒里用任意数字 uid（如 `123456789`）按模板重算的签名，TX/HS 的 HLS 与三路 FLV
  均返回 200。因此插件在匿名登录失败时用随机数字 uid 兜底，照样能出流。
  但匿名登录 POST 本身在沙盒里被出口策略挡住，未能在沙盒内实测通过，
  App 内（手机网络）需再验证；登录失败时兜底路径已在沙盒验证可用。

### 斗鱼（订阅包内 `key:"douyu"`）

- 加密挑战：`GET https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=<随机 32 位 hex>`
  （`did` 为启动时生成的随机 UUID 去横线），回 `{key, rand_str, enc_data, enc_time}`。
  `enc_data` 本身是 base64 后的 JSON，内含同一份 `key`/`rand_str`/`enc_time`。
- md5 链签名：`l = rand_str`；重复 `enc_time` 次 `l = md5(l + key)`；
  `tt` = 当前 unix 秒；`auth = md5(l + key + roomId + tt)`。
- 取流：`POST https://www.douyu.com/lapi/live/getH5PlayV1/<roomId>`，
  form：`enc_data, tt, did, auth, hevc=1, fa=0, ive=0, rate, cdn`。
  回 `data.rtmp_url + data.rtmp_live`（拼成最终 URL）、`cdnsWithName`、`multirates`。
- 订阅包在 CatPaw 里对 `.flv` 走它自己的服务端代理（`/spider/douyu/3/proxy/flv`），
  插件里没有这个代理，直接返回直连 URL。
- v1.0.2 的老办法（`homeH5Enc` 下发 JS 再 `eval` 算签 + `getH5Play`）已废弃。

## 验证记录

### 虎牙 v1.3.3 — 沙盒实测通过（2026-12-10）

测试房间：`10188`（DANK1NG，CS2，直播中）。`node scripts/verify-plugins.mjs huya 10188` 全部通过。
帧率均为 ffprobe 实测（HLS：curl 下 .ts 分片后本地 ffprobe；FLV：curl 截前 ~3MB 后 ffprobe）：

| 来源 | 格式 | 档位 | 分辨率 | 声明帧率 r_frame_rate | 实际帧率 avg_frame_rate | 播放列表/HTTP |
| --- | --- | --- | --- | --- | --- | --- |
| 订阅方式 | HLS TX | 蓝光 8M | 1920x1080 | 60/1 | 60/1 | 200，有效 m3u8 |
| 订阅方式 | HLS TX | 超清 | 1280x720 | 30/1 | 30/1 | 200，有效 m3u8 |
| 订阅方式 | HLS HS | 蓝光 8M / 超清 | — | — | — | 播放列表 200，但分片下载 404（沙盒出口问题，App 内待验） |
| 订阅方式 | HLS AL | 蓝光 8M / 超清 | — | — | — | 403（预签名与重算签名皆然，不列入插件） |
| 订阅方式 | FLV TX/HS/AL | 蓝光 8M | 1920x1080 | 60/1 | 60/1 | 200，FLV 魔数正确 |
| 订阅方式 | FLV TX | 超清 | 1280x720 | 60/1 | 30/1 | 200（声明与实际不一致，见已知缺口） |
| 订阅方式 | HLS TX | ratio=20000 | 1920x1080 | 60/1 | 60/1 | 200（内容与 8M 档相同，移动端流不提供高于 8M 的码率） |
| 网页端 | HLS TX | 蓝光 20M | 1920x1080 | 60/1 | 60/1 | 200，有效 m3u8，约 20Mbps |
| 网页端 | HLS TX | 蓝光 8M | 1920x1080 | 60/1 | 60/1 | 200，有效 m3u8 |
| 网页端 | HLS TX | 超清 | 1280x720 | 60/1 | 30/1 | 200（声明与实际不一致） |
| 网页端 | FLV TX | 蓝光 20M | 1920x1080 | 60/1 | 60/1 | 200，约 20Mbps |
| 网页端 | HLS TX | 蓝光 30M | 2560x1440 | 60/1 | 60/1 | 200，有效 m3u8，源画质 2K；必须整个省略 ratio 参数，带 &ratio=0 会 404 |

结论：订阅方式的最高档是**蓝光 8M（1080p 真 60fps）**——移动端 profileRoom 只下发
4 档（8M/4M/超清/流畅）；蓝光 20M 只在网页端（huya_live）流里有，插件另保留了一组
网页端 TX HLS 线路（含蓝光 20M，实测 1080p 真 60fps）；v1.3.1 起网页端 HLS 线加回
**蓝光 30M（源画质 2K，2560x1440 真 60fps）**，实测不带 ratio 参数可出流，带 &ratio=0
会 404，故插件对该档整个省略 ratio 参数。
v1.3.2 起只返回一条线路（优先网页端 TX HLS，含蓝光 30M 2K；网页端不可用时兜底订阅 HLS TX），App 里只看到一条线。v1.3.3 又加了播放列表预校验：虎牙 CDN 间歇 403 会导致 App 弹“没有权限观看”，返回前先验最高档播放列表能拉到，验不过就换订阅线。旧版出流：6 组共 22 个清晰度（HLS-TX、HLS-HS、HLS-网页端、FLV AL/TX/HS），
其中插件自身 `getPlayback` 输出的 HLS-TX 蓝光 8M 已用随机 uid 兜底路径实测为 1080p 60/60。
分类（网游 98 个子分区）、房间列表（英雄联盟第 1 页 120 间）、详情/直播状态、搜索、
分享解析均通过。另：`m.huya.com` 房间页偶发返回不带 `HNF_GLOBAL_INIT` 的风控页，
插件已加一次 2 秒后重试；`live.cdn.huya.com` 的分类接口偶发回 gzip，
验证脚本已加 `--compressed` 自动解压（App 内 NSURLSession 本来就会解压）。

### 斗鱼 v1.1.0 — 除取流 POST 外通过（2026-12-10）

测试房间：`252140`（金咕咕金咕咕doinb，直播中）。
分类（11 个一级分类，网游竞技 124 个子分区）、房间列表（英雄联盟第 1 页 120 间）、
房间详情、直播状态、分享解析、弹幕建连包（登录/入组/心跳包生成）均通过。
取流部分在沙盒内**未能验证**：`POST /lapi/live/getH5PlayV1` 被沙盒出口策略挡住
（`policy_denied`），连带 `GET /japi/search/api/searchShow` 搜索接口也被同策略
间歇性拦截（重试后 200，属沙盒策略问题，不是插件问题）。
已验证的部分：`GET getEncryption` 正常（`enc_time=1`，`key`/`rand_str`/`enc_data` 齐全）；
插件构造的 POST 请求已拦截实测——URL、请求头、`enc_data` 与服务端下发的挑战一致，
`auth` 用 Node crypto 按 md5 链独立重算，结果与插件算出的一致；`tt` 为当前时间。
**最高档实际帧率未知**（拿不到流就测不了），须在 App 内实测：
进 App 播 `252140`，看最高档是否为 60fps；若取流失败，先看是不是 `getH5PlayV1` 报错，
再考虑退回 v1.0.2 的 `getH5Play` 老办法。

### 哔哩哔哩 — 全部通过（2026-12-10，v1.0.0 未改）

测试房间：`22174141`（赵俊日，英雄联盟，直播中）。

- 分类：`room/v1/Area/getList`，13 个一级分类（网游 118 个子分区），无需签名。
- 房间列表：`room/v1/area/getRoomList`（老接口），推荐与分类各 30 间/页，无需签名。
  注意：新接口 `second/getList` / `getListByArea` 即使带正确 WBI 签名也回 `-352`，
  所以房间列表一律走老接口；另外**不要带 buvid Cookie**——实测 spi 下发的
  `buvid3` 再带回请求会立刻触发 403（不带则 200），原因应是该 buvid 与请求出口
  IP 指纹不一致。插件全程不带 Cookie。
- 房间详情：`getInfoByRoom`（WBI 签名，MD5 自研实现，已对 Node crypto 校验 7 组），
  返回真实房间号、标题、主播、在线人数，`live_status=1`。
- 直播状态：`Room/get_info`，无需签名，`live_status=1`。
- 播放：`getRoomPlayInfo`（无需签名、无需登录），`accept_qn=[10000,400,250]`。
  逐档请求后发现匿名请求高档位会被服务端静默降档（请求 qn=10000 仍回
  `current_qn=250` 的流），插件按 `current_qn` 认领、去重，只出 1 档「超清」，
  不谎报画质。抽查流 URL 返回 `HTTP 200 video/x-flv`，前 3 字节 `FLV` 魔数正确。
- 搜索：`x/web-interface/search/type?search_type=live`，关键词「英雄联盟」40 条。
- 分享解析：`live.bilibili.com/22174141` → 正确详情。
- 弹幕：帧解析已用合成包验证通过（明文包 + zlib 压缩包，认证包 `protover=2`），
  但**沙盒出口禁 wss，未能真实连上 `wss://<host>/sub`**。协议实现与
  dart_simple_live 一致（认证包 op=7、JSON `{uid:0, roomid, protover:2,
  platform:"web", type:2, key:token}`、心跳 op=2 每 30 秒、op=5 解包），
  须在 App 内实测弹幕是否出得来。
- 另：B 站搜索接口对数据中心 IP 偶发 412 风控；沙盒共享出口高频请求会 403，
  插件内对 403/412/429 有一次 2 秒后重试。手机 residential IP 上应极少触发。

### B 站 60fps 结论（2026-12-10，只测不改）

房间 `22174141` 匿名只能拿到 1 档：**超清 qn=250，1280x720，ffprobe 实测 30/30**。
`getRoomPlayInfo` 声明的 `accept_qn=[10000,400,250]`（原画/蓝光/超清），
但匿名请求 qn=10000 仍被服务端静默降档到 `current_qn=250`。
**60fps 匿名拿不到**，卡在服务端的匿名降档上；要拿到需要登录态
（B 站账号登录，插件需接 `auth` + Cookie/SESSDATA，且房间本身需开原画/蓝光档），
原画是否为 60fps 需登录后才能实测。本次未改 B 站插件。

### 抖音 60fps 结论（2026-12-10，只测不改）

**沙盒内测不到**。抖音房间列表接口
（`live.douyin.com/webcast/web/partition/detail/room/v2/`）与带签名的
房间详情接口（`/webcast/room/web/enter/`）均被沙盒出口策略挡住
（`policy_denied`，与插件无关），拿不到在播房间也就拿不到流地址。
按插件代码与注释：匿名 ttwid 可拿全部画质（含蓝光/原画），最高档是否为 60fps
取决于主播推流（游戏主播常推 60fps，娱乐主播多为 30fps），需在 App 内实测：
进 App 打开一个在播的抖音游戏直播间，选最高档（原画），看是否顺滑/是否 60fps。
本次未改抖音插件。

## 已知缺口（须在真机 / App 内确认）

1. **虎牙 App 内实际播放**：沙盒只能验证 HTTP 层（状态码 + m3u8 播放列表 + FLV 魔数 +
   ffprobe 帧率），不能在 AngelLive 里实测。v1.3.0 改为 HLS 优先（iOS 原生支持），
   最高档蓝光 8M 与网页端蓝光 20M 在沙盒均为真 60fps；但 App 内是否还卡、是否无限重复，
   须用户实测后才知道。进 App 后先播 `10188`（DANK1NG）验证 HLS-TX 蓝光 8M，
   再试网页端蓝光 20M；若 HLS 仍卡，依次试 HLS-HS 与 FLV 三路。
   另：用户已确认**原装插件看虎牙一点不卡**，此前 README 里“原装插件也一样卡，
   是 App 的 FLV 播放器问题”的说法是错的，已删掉；不要再拿它解释卡顿。
2. **虎牙超清及以下档位 FLV 的 60/30 声明不一致**：订阅方式 FLV 超清与网页端 HLS 超清
   均为 `r_frame_rate=60/1`、`avg_frame_rate=30/1`（声明 60，实际 30），
   v1.1.0 时移动端流因此撕裂卡顿过；HLS 的蓝光 8M/20M 是干净的 60/60，优先用 HLS。
   订阅方式 HLS 的超清是干净的 30/30，低档位建议走订阅 HLS 而非网页端 HLS。
3. **虎牙 HS 的 HLS 分片在沙盒 404**：播放列表 200，但 .ts 分片下载 404，
   可能是沙盒出口被火山 CDN 挡，也可能是分片过期太快；App 内需验证 HLS-HS 是否可用，
   不可用时只用 HLS-TX 与网页端即可。
4. **虎牙匿名登录 POST 未在沙盒验证**：`POST udblgn.huya.com/web/anonymousLogin`
   被沙盒出口策略挡住；插件在登录失败时用随机 uid 兜底（沙盒已验证兜底签名有效），
   但 App 内最好确认匿名登录本身是否成功（成功时用的是真 UID，更贴近订阅做法）。
5. **斗鱼取流 POST 与最高档帧率未在沙盒验证**：见上「斗鱼 v1.1.0」一节，
   须在 App 内实测 `252140` 的取流与最高档帧率。
6. **B 站弹幕**：协议已实现但未真实连通过 wss，进 App 后看弹幕是否出现。
   若不出，先看 `getDanmuInfo` 的 token/host 是否拿到（房间详情里已顺手拿过），
   再考虑把认证包 `protover` 由 2 改 1（明文）或 3（brotli，需另行打包解码器）。
7. **虎牙弹幕**：缺失，需 Tars 实现；不在本次范围。
8. **抖音 60fps 未测到**：见上「抖音 60fps 结论」一节，需在 App 内实测。
9. **B 站 4K/原画**：匿名请求会被服务端降档到实际在播的最高档；
   登录态的高画质不在本次范围（插件声明 `auth.required: false`）。
10. 接口都可能随平台改版失效：先跑 `node scripts/verify-plugins.mjs <平台>`，
    看哪一步失败再针对性修。
