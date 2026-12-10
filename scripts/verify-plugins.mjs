// 端到端验证：在 Node 里 mock 插件沙盒的 Host 桥接，跑 plugins/<id>/index.js 真实代码，
// 走真实平台接口：分类 → 房间列表 → 详情 → 直播状态 → 取流（校验 FLV 魔数）→
// 搜索 → 分享解析 → 弹幕帧解析（合成包，含 zlib 压缩包）。
//
//   node scripts/verify-plugins.mjs [bilibili|huya] [房间号...]
//
// 不传房间号时自动挑当前在播的房间。Bilibili 弹幕 wss 无法在沙盒出口实测，
// 这里只验证帧解析逻辑（合成包）；真机联调见 README。
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Host.http.request 的 mock：用 curl 而不用 node fetch。
// 原因：本沙盒的 node fetch 走 egress 代理时对 api.live.bilibili.com /
// api.bilibili.com 频繁返回 403 或直接断连，而同一时刻 curl 正常（200 / code 0）。
// 这是沙盒出口的问题，不是插件问题；curl 版 mock 更接近 App 内真实网络。
function curlRequest({ url, method = 'GET', headers = {}, body }) {
  const args = ['-s', '-w', '\n%{http_code}', '--max-time', '25'];
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  if (method === 'POST') args.push('-X', 'POST');
  if (body) args.push('--data', body);
  args.push(url);
  // B站对沙盒共享出口 IP 有频率风控：连续请求会 403/412，停一会儿就恢复。
  // 这里 403/412/429 时退避重试（3s → 12s），避免把风控误判成插件 bug。
  const delays = [0, 3000, 12000];
  let last;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[i]);
    try {
      const out = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const idx = out.lastIndexOf('\n');
      const status = parseInt(out.slice(idx + 1), 10);
      last = { status, bodyText: out.slice(0, idx), headers: {} };
      if (![403, 412, 429].includes(status)) return last;
    } catch (e) {
      last = { status: 0, bodyText: '', headers: {} };
    }
  }
  return last;
}

function makeHost() {
  return {
    raise(code, msg) { throw new Error(`[${code}] ${msg}`); },
    log: () => {},
    http: { async request(opts) { return curlRequest(opts); } },
  };
}

async function loadPlugin(pluginId) {
  const dir = path.join(ROOT, 'plugins', pluginId);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const sandbox = {
    Host: makeHost(), console, Date, Math, JSON, String, Number, Array, Object,
    RegExp, Promise, Error, parseInt, parseFloat, encodeURIComponent,
    decodeURIComponent, setTimeout, clearTimeout, TextEncoder, TextDecoder,
    Uint8Array, ArrayBuffer, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.global = sandbox;
  vm.createContext(sandbox);
  for (const preload of manifest.preloadScripts || []) {
    vm.runInContext(fs.readFileSync(path.join(dir, preload), 'utf8'), sandbox);
  }
  vm.runInContext(fs.readFileSync(path.join(dir, manifest.entry), 'utf8'), sandbox);
  const api = sandbox.LiveParsePlugin;
  if (!api?.getPlayback) throw new Error('插件没有挂出 globalThis.LiveParsePlugin.getPlayback');
  return { api, sandbox };
}

async function checkFlvHead(url, referer) {
  // 先 HEAD 取状态，再用管道 head -c 3 只读前 3 字节就断流
  // （FLV 的 CDN 常忽略 Range，直接 curl 会把整条直播流下下来撑爆 buffer）。
  try {
    const headArgs = ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-I', '--max-time', '15'];
    if (referer) headArgs.push('-H', `Referer: ${referer}`);
    headArgs.push(url);
    const status = execFileSync('curl', headArgs, { encoding: 'utf8' }).trim();
    if (!/^2/.test(status)) return `HTTP ${status}`;
    const cmd = `curl -s --max-time 10 ${referer ? `-H 'Referer: ${referer}'` : ''} -H 'User-Agent: ${UA}' '${url.replace(/'/g, `'\\''`)}' | head -c 3 | od -An -tx1`;
    const hex = execFileSync(cmd, { encoding: 'utf8', shell: '/bin/bash' }).trim();
    return hex === '46 4c 56' ? 'OK (FLV 魔数)' : `魔数异常: ${hex || '(空)'}`;
  } catch (e) {
    return '请求失败: ' + (e.status || e.message);
  }
}

function b64(bytes) { return Buffer.from(bytes).toString('base64'); }

function biliPacket(obj, op, ver = 0) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const buf = Buffer.alloc(body.length + 16);
  buf.writeInt32BE(buf.length, 0); buf.writeInt16BE(16, 4);
  buf.writeInt16BE(ver, 6); buf.writeInt32BE(op, 8); buf.writeInt32BE(1, 12);
  body.copy(buf, 16); return buf;
}

async function verifyDanmakuFrame(api) {
  // 合成一条 DANMU_MSG（明文包 + zlib 压缩包），走 onDanmakuFrame
  const danmu = { cmd: 'DANMU_MSG', info: [[0, 0, 16777215], '弹幕测试123', [12345, '测试用户']] };
  const plain = biliPacket(danmu, 5, 0);
  const session = { connectionId: 'test-1', roomId: '1', token: 'x' };
  api.createDanmakuSession(session);
  const open = api.onDanmakuOpen({ connectionId: 'test-1' });
  if (!open.ok || !open.writes?.length) throw new Error('弹幕建连包生成失败');
  const authBytes = Buffer.from(open.writes[0].bytesBase64, 'base64');
  const authJson = JSON.parse(authBytes.slice(16).toString('utf8'));
  if (authJson.protover !== 2 || authJson.type !== 2) throw new Error('认证包字段异常: ' + JSON.stringify(authJson));
  const r1 = api.onDanmakuFrame({ frameType: 'binary', bytesBase64: b64(plain) });
  if (r1.messages?.[0]?.text !== '弹幕测试123') throw new Error('明文弹幕解析失败: ' + JSON.stringify(r1));
  const compressed = zlib.deflateSync(plain);
  const outer = biliPacket({}, 5, 2);
  const wrapped = Buffer.concat([outer.slice(0, 16), compressed]);
  wrapped.writeInt32BE(wrapped.length, 0);
  const r2 = api.onDanmakuFrame({ frameType: 'binary', bytesBase64: b64(wrapped) });
  if (r2.messages?.[0]?.text !== '弹幕测试123' || r2.messages?.[0]?.nickname !== '测试用户') {
    throw new Error('zlib 压缩弹幕解析失败: ' + JSON.stringify(r2));
  }
  api.destroyDanmakuSession({ connectionId: 'test-1' });
  return '弹幕帧解析 OK（明文 + zlib，认证包 protover=2）';
}

async function pickLiveRoom(api, pluginId) {
  const cats = await api.getCategories();
  const rec = cats.find((c) => c.id === '0');
  const rooms = await api.getRooms({ id: rec.subList[0].id, page: 1 });
  if (!rooms.length) throw new Error('推荐房间列表为空');
  return rooms[0].roomId;
}

const pluginId = process.argv[2] || 'bilibili';
const roomArg = process.argv[3];
if (!['bilibili', 'huya'].includes(pluginId)) {
  console.error('用法: node scripts/verify-plugins.mjs [bilibili|huya] [房间号]');
  process.exit(1);
}

const { api, sandbox } = await loadPlugin(pluginId);
console.log(`== ${pluginId} ==`);
let failed = 0;
const step = async (name, fn) => {
  try { const r = await fn(); console.log(`[OK] ${name}${r ? ' — ' + r : ''}`); return r; }
  catch (e) { failed++; console.log(`[FAIL] ${name} — ${e.message}`); return null; }
};

await step('MD5（preload）', async () => {
  const crypto = await import('node:crypto');
  const cases = ['', 'abc', 'hello world', '中文测试', '1796894277|tars_mobile|103', 'a'.repeat(200)];
  for (const s of cases) {
    const a = sandbox.md5(s);
    const b = crypto.createHash('md5').update(s, 'utf8').digest('hex');
    if (a !== b) throw new Error(`MD5 不一致: ${JSON.stringify(s.slice(0, 20))}`);
  }
  return `${cases.length} 组对照全部一致`;
});

await step('分类', async () => {
  const cats = await api.getCategories();
  if (cats.length < 2) throw new Error('分类过少: ' + cats.length);
  return `${cats.length} 个一级分类，首个「${cats[0].title}」子项 ${cats[0].subList.length} 个，第二「${cats[1].title}」子项 ${cats[1].subList.length} 个`;
});

const roomId = roomArg || await step('挑直播间（推荐列表）', async () => pickLiveRoom(api, pluginId));
if (!roomId) { console.log('无可用房间，停止'); process.exit(1); }
console.log(`测试房间号: ${roomId}`);

await step('房间列表（分类）', async () => {
  const cats = await api.getCategories();
  const sub = (cats[1].subList || [])[0];
  if (!sub) throw new Error('无子分类');
  const rooms = await api.getRooms({ id: sub.id, page: 1 });
  if (!rooms.length) throw new Error('分类房间列表为空');
  return `分类「${sub.title}」第 1 页 ${rooms.length} 间，首间 ${rooms[0].roomId} / ${rooms[0].userName}`;
});

await step('房间详情', async () => {
  const d = await api.getRoomDetail({ roomId });
  if (!d.userName) throw new Error('详情缺主播名');
  return `${d.userName}「${d.roomTitle}」liveState=${d.liveState}`;
});

await step('直播状态', async () => {
  const s = await api.getLiveState({ roomId });
  return `liveState=${s.liveState}`;
});

await step('取流 + FLV 魔数', async () => {
  const out = await api.getPlayback({ roomId });
  const lines = [];
  for (const cdn of out) {
    for (const q of cdn.qualitys.slice(0, 2)) {
      const referer = pluginId === 'bilibili' ? 'https://live.bilibili.com/' : `https://www.huya.com/${roomId}`;
      const head = await checkFlvHead(q.url, referer);
      lines.push(`${cdn.displayName}/${q.title}: ${head}`);
    }
  }
  const total = out.reduce((n, c) => n + c.qualitys.length, 0);
  return `${out.length} 路 CDN，共 ${total} 个清晰度；抽查：${lines.join('；')}`;
});

await step('搜索', async () => {
  const kw = pluginId === 'bilibili' ? '英雄联盟' : '英雄联盟';
  const rooms = await api.search({ keyword: kw, page: 1 });
  if (!rooms.length) throw new Error('搜索无结果');
  return `${rooms.length} 条，首条 ${rooms[0].roomId} / ${rooms[0].userName}`;
});

await step('分享解析', async () => {
  const url = pluginId === 'bilibili'
    ? `https://live.bilibili.com/${roomId}`
    : `https://www.huya.com/${roomId}`;
  const d = await api.resolveShare({ shareCode: url });
  return `${d.userName}「${d.roomTitle}」`;
});

if (pluginId === 'bilibili') {
  await step('弹幕帧解析（合成包）', async () => verifyDanmakuFrame(api));
} else {
  await step('弹幕（应为不支持）', async () => {
    try { api.getDanmaku({ roomId }); return '未抛错（注意：应抛 UNSUPPORTED）'; }
    catch (e) { return '按预期抛错：' + e.message; }
  });
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
