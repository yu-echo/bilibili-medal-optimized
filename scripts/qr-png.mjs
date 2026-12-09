/**
 * 出二维码 PNG → 等扫码 → 打印 cookie
 *
 * 为什么不直接用 scripts/qr-login.mjs：它依赖的 qrcode 模块定位在这台机器上找不到，
 * 只能退化成打印链接。链接得先转成二维码才能用手机扫，所以这里自己生成图片。
 *
 * 用法：node scripts/qr-png.mjs --acct 1
 * 产物：桌面\WorkBuddy\bili-tool\qr-acct1.png（给用户扫）
 *      .qr/acct1.json（扫完自动写 cookie）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PASSPORT = 'https://passport.bilibili.com';
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const require = createRequire(path.join(ROOT, 'noop.js'));
const QRCode = require('qrcode');

const argv = process.argv.slice(2);
const acct = Number((argv[argv.indexOf('--acct') + 1] || '1').trim()) || 1;
const outPng = `C:/Users/Echo/Desktop/WorkBuddy/bili-tool/qr-acct${acct}.png`;

const log = (...a) => console.log(...a);

async function main() {
  const gen = await fetch(`${PASSPORT}/x/passport-login/web/qrcode/generate?source=main-fe-header`, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
  }).then((r) => r.json());
  if (gen.code !== 0 || !gen.data?.qrcode_key) throw new Error(`取二维码失败: ${JSON.stringify(gen).slice(0, 200)}`);

  const { url, qrcode_key: qrKey } = gen.data;
  await QRCode.toFile(outPng, url, { width: 360, margin: 1 });
  log(`QR_READY ${outPng}`);
  log(`QR_URL ${url}`);
  log('等待扫码（240 秒）…');

  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const resp = await fetch(
      `${PASSPORT}/x/passport-login/web/qrcode/poll?qrcode_key=${qrKey}&source=main-fe-header`,
      { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' } }
    );
    const poll = await resp.json();
    const c = poll?.data?.code;
    if (c === 86101) continue; // 未扫码
    if (c === 86090) {
      log('已扫码，等手机上确认…');
      continue;
    }
    if (c === 86038) throw new Error('二维码已过期');
    if (c !== 0) throw new Error(`轮询失败 code=${c} ${poll?.data?.message || ''}`);

    // ── 取 cookie ──
    // B 站 poll 成功时有两种给法，两种都要试：
    //   ① HTTP 响应头 Set-Cookie（Node 20+ 用 getSetCookie() 才拿得到多条）
    //   ② data.url 里的 query（https://passport.biligame.com/crossDomain?SESSDATA=…&bili_jct=…）
    // 第一版只解析了 ②，结果扫码成功却报「没取到 SESSDATA」—— 实际是 ② 有时为空。
    const jar = {};
    const put = (raw) => {
      const m = String(raw).match(/(?:^|[;,\s])\s*(SESSDATA|bili_jct)\s*=\s*([^;,\s]+)/);
      if (m) jar[m[1]] = m[2];
    };
    const setCookies = typeof resp.headers.getSetCookie === 'function'
      ? resp.headers.getSetCookie()
      : [resp.headers.get('set-cookie')].filter(Boolean);
    for (const sc of setCookies) put(sc);

    const u = String(poll?.data?.url || '');
    for (const kv of (u.split('?')[1] || '').split('&')) put(kv);

    const cookie = {
      SESSDATA: jar.SESSDATA ? decodeURIComponent(jar.SESSDATA) : '',
      BILI_JCT: jar.bili_jct ? decodeURIComponent(jar.bili_jct) : '',
    };
    if (!cookie.SESSDATA) {
      log(`DIAG set-cookie 条数=${setCookies.length} data.url=${u ? '有' : '空'}`);
      for (const sc of setCookies) log(`DIAG sc=${String(sc).slice(0, 120)}`);
      throw new Error('扫码成功但没取到 SESSDATA');
    }

    const dir = path.join(ROOT, '.qr');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `acct${acct}.json`), JSON.stringify(cookie, null, 2), 'utf-8');
    log('COOKIE_OK');
    log(`SESSDATA=${cookie.SESSDATA}`);
    log(`BILI_JCT=${cookie.BILI_JCT}`);
    return;
  }
  throw new Error('超时未扫码');
}

main().catch((e) => {
  console.error('FAIL', e.message);
  process.exitCode = 1;
});
