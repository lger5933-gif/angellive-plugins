# angellive-plugins（自建）

给 [AngelLive](https://github.com/pcccccc/AngelLive) 用的自建插件源：**哔哩哔哩直播**与**虎牙直播**。
官方插件源（`pcccccc/LiveParse` / `plugins.carsonn.works`）已失效；
市面上唯一可用的第三方源 MoYuM/angellive-plugins 只有斗鱼和抖音，
这里按同一套插件协议（沙盒 JS 插件，`manifest.json` + entry 脚本）补上 B 站和虎牙。

参考实现：[xiaoyaocz/dart_simple_live](https://github.com/xiaoyaocz/dart_simple_live)
（BilibiliSite / HuyaSite 的接口与签名逻辑），
插件结构与 Host API 用法对齐 [MoYuM/angellive-plugins](https://github.com/MoYuM/angellive-plugins)
的斗鱼插件（`Host.http.request` / `Host.raise` / `globalThis.LiveParsePlugin` /
`preloadScripts` / `dist/<id>-<version>.zip` + `plugins.json` 索引）。

## 目录结构

- `plugins.json` — 插件索引（AngelLive「插件源管理」里添加的就是这个文件的 URL）
- `plugins/bilibili/` — B 站插件源码（`manifest.json` + `index.js` + `md5.js` + `pako_inflate.min.js`）
- `plugins/huya/` — 虎牙插件源码（`manifest.json` + `index.js`；v1.1.0 起不再需要 `md5.js`，已删除）
- `dist/bilibili-1.0.0.zip`、`dist/huya-1.0.0.zip` — 打包产物，索引里的 zipURL 指向这里
- `scripts/verify-plugins.mjs` — 端到端验证脚本（mock Host，跑真实接口）

## 功能对照

| 能力 | 哔哩哔哩 | 虎牙 |
| --- | --- | --- |
| 分类 | ✅ | ✅ |
| 房间列表 / 推荐 | ✅ | ✅ |
| 搜索 | ✅（关键词；纯数字当房间号直查） | ✅（关键词；纯数字当房间号直查） |
| 房间详情 | ✅ | ✅ |
| 直播状态 | ✅ | ✅ |
| 播放 | ✅ FLV（逐档请求，服务端降档时按实际档位认领，不谎报画质） | ✅ FLV，3 路 CDN × 6 档 |
| 分享链接解析 | ✅ `live.bilibili.com/<房间号>` | ✅ `huya.com/<房间号>` |
| 弹幕 | ⚠️ 已实现，需在 App 内实测（见下） | ❌ 暂不支持（Tars 协议，见下） |

两个插件都**无需登录、不含任何 Cookie / token / 账号凭证**，全部走匿名接口。

## 上线步骤（托管后才能用）

`plugins.json` 里的 `zipURLs` 目前还是占位符（没有凭空编一个仓库地址），
sha256 已是真实值。托管只需两步：

### 方案 A：GitHub 仓库（推荐，和 MoYuM 同款套路）

1. 在 GitHub 新建公开仓库，例如 `angellive-plugins`（浏览器里操作：New repository）。
2. 把本目录全部文件原样传上去（`plugins.json`、`plugins/`、`dist/`、`scripts/`、
   `README.md`），放 `main` 分支根目录。
3. 把 `plugins.json` 里两处 `REPLACE-ME-WITH-HOSTED-URL-OF-dist/xxx-1.0.0.zip`
   换成下面两行（把 `<你的 GitHub 用户名>` 换成实际用户名；第一行是国内镜像，
   第二行是直连，和 MoYuM 的 `plugins.json` 写法一致）：
   - B 站：
     - `https://ghfast.top/https://raw.githubusercontent.com/<你的 GitHub 用户名>/angellive-plugins/main/dist/bilibili-1.0.0.zip`
     - `https://raw.githubusercontent.com/<你的 GitHub 用户名>/angellive-plugins/main/dist/bilibili-1.0.0.zip`
   - 虎牙：
     - `https://ghfast.top/https://raw.githubusercontent.com/<你的 GitHub 用户名>/angellive-plugins/main/dist/huya-1.0.0.zip`
     - `https://raw.githubusercontent.com/<你的 GitHub 用户名>/angellive-plugins/main/dist/huya-1.0.0.zip`
4. 在 AngelLive App「插件源管理」里添加索引地址（同样把用户名换掉）：
   - `https://ghfast.top/https://raw.githubusercontent.com/<你的 GitHub 用户名>/angellive-plugins/main/plugins.json`
   - 有稳定代理/VPN 时也可直接用无镜像前缀的原始地址。
5. 改动插件源码后：重新打包 `dist/<id>-<version>.zip`，更新 `plugins.json`
   里的版本号与 sha256（见下），App 内重新拉取即可。

### 方案 B：任意静态托管

Cloudflare Pages / Vercel / 自己的服务器都行：把整个目录丢上去，
保证 `plugins.json` 与 `dist/*.zip` 能通过 HTTPS 访问，
再把 `plugins.json` 里两处 `REPLACE-ME…` 换成实际的 zip URL，
索引地址换成实际的 `plugins.json` URL 即可。sha256 不用改（文件内容没变）。

### 重新打包 / 更新 sha256

```bash
cd plugins/bilibili && zip -q -X ../../dist/bilibili-1.0.0.zip manifest.json index.js md5.js pako_inflate.min.js
cd ../huya && zip -q -X ../../dist/huya-1.0.0.zip manifest.json index.js md5.js
sha256sum dist/*.zip   # 把结果填回 plugins.json 对应插件的 sha256 字段
```

当前已验证的 sha256（2026-12-10 打包）：

| 文件 | sha256 |
| --- | --- |
| `dist/bilibili-1.0.0.zip` | `63cd57ce1c06753e913c5dd1765b1c806ef89fae7fe6c05907b879e9455ed800` |
| `dist/huya-1.0.0.zip` | `b595af0f6045ec444afa7b0e87d45cdee0e9011eb1922dd5e54d000b3971c4e9` |

## 验证方法

```bash
node scripts/verify-plugins.mjs bilibili [房间号]
node scripts/verify-plugins.mjs huya [房间号]
```

不传房间号时自动挑推荐列表第一间。脚本 mock `Host.http.request`（curl 实现，
因沙盒的 node fetch 对 B 站出口不稳定），跑插件真实代码走真实接口，
并校验取到的流前 3 字节是否为 `FLV` 魔数。

## 验证记录（2026-12-10，沙盒实测）

测试房间：B 站 `22174141`（赵俊日，英雄联盟，直播中）、虎牙 `10188`（DANK1NG，CS2，直播中）。

### 哔哩哔哩 — 全部通过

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
  不谎报画质。抽查流 URL 返回 `HTTP 200 video/x-flv`，前 3 字节 `FLV` 魔数正确，
  例如 `https://d1--ov-gotcha07.bilivideo.com/live-bvc/879626/live_13mjbg_SvJWgFo_1f2kb1_2500.flv?…`
  （带签名的 URL 有有效期，上面只是当时的一例）。
- 搜索：`x/web-interface/search/type?search_type=live`，关键词「英雄联盟」40 条。
- 分享解析：`live.bilibili.com/22174141` → 正确详情。
- 弹幕：帧解析已用合成包验证通过（明文包 + zlib 压缩包，认证包 `protover=2`），
  但**沙盒出口禁 wss，未能真实连上 `wss://<host>/sub`**。协议实现与
  dart_simple_live 一致（认证包 op=7、JSON `{uid:0, roomid, protover:2,
  platform:"web", type:2, key:token}`、心跳 op=2 每 30 秒、op=5 解包），
  须在 App 内实测弹幕是否出得来。
- 另：B 站搜索接口对数据中心 IP 偶发 412 风控；沙盒共享出口高频请求会 403，
  插件内对 403/412/429 有一次 2 秒后重试。手机 residential IP 上应极少触发。

### 虎牙 — 全部通过

- 分类：`live.cdn.huya.com/liveconfig/game/bussLive`，网游 98 个子分区。
- 房间列表/推荐：`www.huya.com/cache.php?m=LiveList&do=getLiveListByPage`，
  分类「英雄联盟」第 1 页 120 间。
- 搜索：`search.cdn.huya.com`，关键词「英雄联盟」20 条。
- 房间详情/直播状态：`m.huya.com/10188` 解析 `window.HNF_GLOBAL_INIT`，
  `eLiveStatus=2`（直播中），3 路流（AL/TX/HS）、6 档清晰度（蓝光30M/20M/8M/4M/超清/流畅）。
- 播放（v1.2.0）：HLS 优先。`www.huya.com/<roomId>` 网页端 `hyPlayerConfig` 的
  `gameStreamInfoList` + `vMultiStreamInfo`，anticoide 直接用页面下发的
  `sFlvAntiCode`（`ctype=huya_live`，不重算）。HLS 只取 TX 线（实测 AL 403、
  HS 404），URL 为 `{tx.hls.huya.com}/src/{streamName}.m3u8?{anticoide}[&ratio=N]`，
  ratio 照样选清晰度（分片名带 `_<bitRate>` 后缀）；超清 m3u8 实测 HTTP 200，
  有效播放列表。FLV 三路（AL/TX/HS）保留作备选，超清实测
  `r_frame_rate=avg_frame_rate=30/1`。高档位本身是真 2K 60fps，见已知缺口第 1 条。
- 分享解析：`huya.com/10188` → 正确详情。
- 弹幕：**暂不支持**。虎牙弹幕走 Tars 二进制协议（wss + TUP 编码），
  无法用沙盒 JS 以合理成本实现；`manifest.json` 里 `capabilities.danmaku`
  已标 `unavailable`，`getDanmaku` 会抛 `UNSUPPORTED`。

## 已知缺口（须在真机 / App 内确认）

1. **虎牙播放卡顿 / 无限重复（v1.2.0 改走 HLS）**：2026-12-10 用户实测：虎牙特别卡，还会无限重复（画面/弹幕重影循环），B 站/斗鱼/抖音都不卡；且原装插件也一样卡，说明不是取流问题，是 App 的 FLV 播放器处理虎牙 FLV 有问题。另：高档位（蓝光30M/20M）本身就是真 2K 60fps（2560×1440，60.29fps，约 4.2Mb/s），低档位（超清）才是 720p 30fps；v1.1.0 的网页端流超清实测 30/30 干净，但 FLV 在 App 内仍卡。v1.2.0 改为 HLS 优先：iOS 原生支持 HLS，实测只有 TX 线的 HLS 可用（AL 403、HS 404），用同一套网页端 anticode（huya_live），ratio 参数照样选清晰度；FLV 三路保留作备选。已排除：去 `&codec=264` 无效；HLS 用移动端 anticode 一律 403。
2. **B 站弹幕**：协议已实现但未真实连通过 wss，进 App 后看弹幕是否出现。
   若不出，先看 `getDanmuInfo` 的 token/host 是否拿到（房间详情里已顺手拿过），
   再考虑把认证包 `protover` 由 2 改 1（明文）或 3（brotli，需另行打包解码器）。
3. **虎牙弹幕**：缺失，需 Tars 实现；不在本次范围。
4. **App 内实际播放**：沙盒只能验证 HTTP 层（状态码 + FLV 魔数），
   不能在 AngelLive 里实测。进 App 后先播 B 站 `22174141` / 虎牙 `10188`
   这类大房间验证，再看小房间。
5. **B 站 4K/原画**：匿名请求会被服务端降档到实际在播的最高档；
   登录态的高画质不在本次范围（插件声明 `auth.required: false`）。
6. 接口都可能随平台改版失效：先跑 `node scripts/verify-plugins.mjs <平台>`，
   看哪一步失败再针对性修。
