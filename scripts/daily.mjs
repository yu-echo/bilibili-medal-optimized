#!/usr/bin/env node
/**
 * B 站每日任务（GitHub Actions 版）
 *
 * 只做「一次性、几分钟能跑完」的任务：
 *   1. 大会员权益领取（含漫画福利）
 *   2. 大会员每日经验包
 *   3. 大会员积分签到
 *   4. 粉丝牌点亮（点赞，未点亮的牌子）
 *   5. 主站观看 + 分享（分享默认关，见 SHARE 说明）
 *
 * 不做直播挂机 —— 需要连续 30~60 分钟，是 B 站风控最敏感的部分，
 * 数据中心 IP 上风险太高，挂机请留在本地浏览器。
 *
 * 环境变量（必填）：
 *   SESSDATA / BILI_JCT
 * 可选：
 *   MAX_LIGHT   每次最多点亮多少枚牌子，默认 40（× DELAY_MS 2s ≈ 80 秒/账号）
 *   DELAY_MS    请求间隔毫秒，默认 2000
 *   DRY_RUN     =1 时只打印计划，不发请求
 *   SHARE       分享视频开关，默认关。开着才跑 /x/web-interface/share/add。
 *               这个接口对非浏览器调用普遍返回 -403「账号异常，操作失败」，
 *               收益只有日常任务的 5 点经验，还可能给账号累积风险分，
 *               所以默认不发。理由和旁证见 README「分享为什么默认关」。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { digestOf, renderDigest, accountHead } from './lib/pushfmt.mjs';

const CFG = {
  SESSDATA: process.env.SESSDATA || '',
  BILI_JCT: process.env.BILI_JCT || '',
  MAX_LIGHT: Number(process.env.MAX_LIGHT || 40),
  DELAY_MS: Number(process.env.DELAY_MS || 2000),
  DRY: process.env.DRY_RUN === '1',
  // 分享视频开关。默认关：该接口对非浏览器调用普遍 -403，收益仅 5 点经验，
  // 且是唯一会向他人发通知的写动作，不跑更划算。要跑就 SHARE=1。
  SHARE: process.env.SHARE === '1',
  // 大会员权益领取开关（type=1 B币券 等）。默认开，VIP_CLAIM=0 关掉。
  //
  // 2026-12-09 查明：这一块失败会返回 73319，含义是「账号存在风险，可能异地登录」，
  // 不是脚本没写对。云主机 / Actions 每天从海外机房 IP 请求这类敏感领奖接口，
  // 顶号久了账号就进风控，连本人用手机手动领都会失败。
  // 从机房 IP 上暂停领取、改在常用设备手动领，是目前唯一能让风控退下去的办法。
  VIP_CLAIM: process.env.VIP_CLAIM !== '0',
  // 推送
  PUSH_TOKEN: process.env.PUSHPLUS_TOKEN || '',
  // cookie / 状态缓存目录（Actions 里用 actions/cache 持久化）
  CACHE_DIR: process.env.COOKIE_CACHE || '.cookie-cache',
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MIXIN_V = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19,
  29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

// riskBlocked：本轮撞上 73319 风控后置位。一个账号一旦被标记，
// 后面每个领奖接口都是白撞一次、风险分再加一笔，所以整轮就此收手。
const state = { mid: 0, uname: '', buvid3: '', mixin: '', riskBlocked: false };
const stat = { ok: 0, skip: 0, fail: 0, detail: [] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

/* 日志同时收集成「明细」：推送正文要能说清哪一项成功、哪一项失败，
   只报「成功5｜跳过4｜失败9」等于什么都没说（2026-10-26 用户反馈）。
   捕获开关由 runAccount 控制 —— 汇总和推送那几行不该混进明细里。 */
let capturing = false;
const log = (...a) => {
  console.log(...a);
  if (capturing) stat.detail.push(a.join(' '));
};
const warn = (...a) => {
  console.warn(...a);
  if (capturing) stat.detail.push(a.join(' '));
};

function cookieHeader() {
  const p = [`SESSDATA=${CFG.SESSDATA}`, `bili_jct=${CFG.BILI_JCT}`];
  if (state.buvid3) p.push(`buvid3=${state.buvid3}`);
  return p.join('; ');
}

async function http(url, { method = 'GET', headers = {}, body, retry = 2, referer = 'https://live.bilibili.com/' } = {}) {
  let lastErr;
  for (let i = 0; i <= retry; i++) {
    try {
      const res = await fetch(url, {
        method,
        headers: { 'user-agent': UA, referer, cookie: cookieHeader(), ...headers },
        body,
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`非 JSON 响应 (HTTP ${res.status}): ${text.slice(0, 120)}`);
      }
      return json;
    } catch (e) {
      lastErr = e;
      if (i < retry) await sleep(1200 * (i + 1));
    }
  }
  throw lastErr;
}

const form = (obj) => new URLSearchParams(obj).toString();
const FORM_HEADER = { 'content-type': 'application/x-www-form-urlencoded' };
const JSON_HEADER = { 'content-type': 'application/json' };

function wbiQuery(params) {
  const all = { ...params, wts: Math.floor(Date.now() / 1000) };
  const q = Object.keys(all).sort().map((k) => `${k}=${encodeURIComponent(all[k])}`).join('&');
  return `${q}&w_rid=${md5(q + state.mixin)}`;
}

// ────────────────────────────── 推送 & 状态缓存 ──────────────────────────────

const sha256short = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
let curIndex = 0; // 当前处理到第几个账号（0 起），用于缓存文件隔离
const statePath = (name) => path.join(CFG.CACHE_DIR, `acct${curIndex + 1}_${name}`);

/** 读取账号列表：账号由 SESSDATA_N（或 .qr/acctN.json 本机扫码产物）决定，N 从 1 递增 */
function loadAccounts() {
  const out = [];
  for (let i = 1; i <= 9; i++) {
    const qr = readJsonFile(path.join(process.cwd(), '.qr', `acct${i}.json`), null) || {};
    const sess = process.env[`SESSDATA_${i}`] || qr.SESSDATA || (i === 1 ? process.env.SESSDATA : '') || '';
    const jct = process.env[`BILI_JCT_${i}`] || qr.BILI_JCT || (i === 1 ? process.env.BILI_JCT : '') || '';
    if (!sess) continue;
    out.push({ no: i, sess, jct });
  }
  return out;
}

function readJsonFile(p, def) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return def;
  }
}
function writeJsonFile(p, obj) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(obj, null, 2));
  } catch (e) {
    warn('  ⚠️  写缓存失败:', e.message);
  }
}

/**
 * 推送尾部（严格按用户长期规范）
 * 22 条短横线 + 来源 + 运行记录 + Token 认证日期 + 有效期
 * SESSDATA 是不透明凭据：解析不出发放/过期时间 → 按规范不伪造，只记首次认证日期
 */
function buildFooter() {
  const st = readJsonFile(statePath('auth.json'), {});
  const fromCI = !!process.env.GITHUB_ACTIONS;
  const lines = ['----------------------'];
  lines.push(`来源：${fromCI ? 'GitHub Actions' : '本地运行'}${process.env.GITHUB_WORKFLOW ? ' · ' + process.env.GITHUB_WORKFLOW : ''}`);
  if (process.env.GITHUB_RUN_ID) {
    lines.push(`运行记录：${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`);
  }
  lines.push(`Token 认证日期：${st.firstAuthDate || '未知'}`);
  lines.push('凭证有效期至 未知（SESSDATA 为不透明凭据，无法解析）');
  return lines.join('\n');
}

async function push(title, bodyLines) {
  const text = `${bodyLines.join('\n')}\n\n${buildFooter()}`;
  log('───── 推送正文 ─────');
  log(text);
  log('────────────────────');
  if (!CFG.PUSH_TOKEN) {
    log('（未配置 PUSHPLUS_TOKEN，跳过推送）');
    return;
  }
  if (CFG.DRY) {
    log('（DRY_RUN，不实际推送）');
    return;
  }
  try {
    const res = await fetch('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: CFG.PUSH_TOKEN, title, content: text, template: 'txt' }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json();
    if (j.code === 200) log('✅ 推送已发送');
    else warn(`  ⚠️  推送失败 code=${j.code} ${j.msg}`);
  } catch (e) {
    warn('  ⚠️  推送异常:', e.message);
  }
}

// ────────────────────── cookie 失效处理 ──────────────────────
// 密码登录已废弃：B 站 passport 对无浏览器设备历史的密码登录一律返回
// status=2「本次登录环境存在风险, 需使用手机号进行验证或绑定」，
// 极验打码通过、带 buvid3/buvid4 指纹均无法绕过（本地与 Actions 实测）。
// 改为：本机扫码一次 → node scripts/qr-login.mjs --acct N --push

/** 扫码地址转成可内联进推送的 PNG data URI；qrcode 装不上时返回 null */
async function makeQrDataUri(text) {
  try {
    const { default: QRCode } = await import('qrcode');
    return await QRCode.toDataURL(text, { width: 420, margin: 2 });
  } catch {
    return null;
  }
}

/**
 * cookie 失效时把登录二维码推到微信。
 * 二维码有效期约 3 分钟，所以同时给出本机命令作为兜底。
 */
async function pushLoginQr(acctNo) {
  if (!CFG.PUSH_TOKEN || CFG.DRY) return;
  try {
    const gen = await (
      await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header', {
        headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(15000),
      })
    ).json();
    if (gen.code !== 0 || !gen.data?.url) {
      warn(`  ⚠️  取登录二维码失败 code=${gen.code}`);
      return;
    }
    const dataUri = await makeQrDataUri(gen.data.url);
    const cmd = `node scripts/qr-login.mjs --acct ${acctNo} --push`;
    const bodyHtml = dataUri
      ? `<div style="font-size:14px;line-height:1.7">
<p><b>账号 ${acctNo} 的 cookie 已失效</b>，今天没能跑任务。</p>
<p>下面是登录二维码，<b>3 分钟内有效</b>，用 B 站手机客户端「扫一扫」：</p>
<p style="text-align:center"><img src="${dataUri}" style="width:230px;height:230px" /></p>
<p style="color:#c00">扫完不会自动写回 GitHub，还需要在电脑上跑一次：</p>
<p style="background:#f5f5f5;padding:8px;border-radius:4px;font-family:monospace;font-size:13px">${cmd}</p>
<p style="color:#888;font-size:12px">二维码过期了也不用重跑这条推送，直接在电脑上执行上面的命令会生成新的。</p>
</div>`
      : `<div>账号 ${acctNo} 的 cookie 已失效。请在电脑上执行：<br><code>${cmd}</code></div>`;

    // 掉线告警是最需要「哪天、哪个跑批发现的」的一条，页脚不能漏
    const foot = buildFooter()
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const html = `${bodyHtml}
<hr style="border:none;border-top:1px solid #ddd;margin:14px 0 8px">
<pre style="font-size:12px;color:#888;white-space:pre-wrap;margin:0;font-family:inherit">${foot}</pre>`;

    const res = await fetch('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: CFG.PUSH_TOKEN,
        title: `B站账号${acctNo}掉线，扫码恢复`,
        content: html,
        template: 'html',
      }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json();
    if (j.code === 200) log('  📨 登录二维码已推送');
    else warn(`  ⚠️  二维码推送失败 code=${j.code} ${j.msg}`);
  } catch (e) {
    warn('  ⚠️  二维码推送异常:', e.message);
  }
}


// ────────────────────────────── 登录 & 准备 ──────────────────────────────

async function checkLogin() {
  let nav;
  try {
    // retry: 2 —— 一次超时或 5xx 不该被判成「cookie 失效」。
    // 以前 retry: 0 且把异常和 code!=0 一起归为 null，结果是网络抖一下
    // 就推一条「账号掉线，扫码恢复」的假警报，这个号当天任务也全不跑。
    nav = await http('https://api.bilibili.com/x/web-interface/nav', {
      referer: 'https://www.bilibili.com/',
      retry: 2,
    });
  } catch (e) {
    // 连不上 != 凭据失效：抛出去，bootstrap 就不会走「推二维码」那条路
    throw new Error(`登录校验请求失败（网络问题，不是 cookie 失效）：${e.message}`);
  }
  if (nav.code === 0 && nav.data && nav.data.isLogin) return nav;
  // 只有明确的「未登录」才算掉线
  if (nav.code === -101 || (nav.data && nav.data.isLogin === false)) return null;
  throw new Error(`登录校验返回异常 code=${nav.code} ${nav.message || nav.msg || ''}`.trim());
}

async function bootstrap() {
  log('[1/6] 登录检查 …');

  // cookie 来源优先级：Actions 缓存 → 本机扫码产物(.qr/) → 环境变量 Secrets
  const qrFile = path.join(process.cwd(), '.qr', `acct${curIndex + 1}.json`);
  const cached = readJsonFile(statePath('cookie.json'), null) || readJsonFile(qrFile, null);
  if (cached && cached.SESSDATA) {
    CFG.SESSDATA = cached.SESSDATA;
    if (cached.BILI_JCT) CFG.BILI_JCT = cached.BILI_JCT;
    log('  使用缓存中的 cookie');
  }
  if (!CFG.SESSDATA) {
    throw new Error(
      `缺少账号 ${curIndex + 1} 的 cookie：请在本机运行  node scripts/qr-login.mjs --acct ${curIndex + 1} --push`
    );
  }

  const nav = await checkLogin();
  if (!nav) {
    // 掉线了：先把二维码推到微信，再中止这个账号
    await pushLoginQr(curIndex + 1);
    throw new Error(
      `账号 ${curIndex + 1} 的 cookie 已失效：请在本机运行  node scripts/qr-login.mjs --acct ${curIndex + 1} --push  重新扫码`
    );
  }

  // \u8bb0\u5f55\u9996\u6b21\u8ba4\u8bc1\u65e5\u671f\uff08SESSDATA \u6362\u4e86\u5c31\u91cd\u7f6e\uff09
  const fp = sha256short(CFG.SESSDATA);
  const authState = readJsonFile(statePath('auth.json'), {});
  if (authState.fingerprint !== fp) {
    authState.fingerprint = fp;
    // 北京时间：cron 在 UTC 16:05（北京 00:05）跑，用 UTC 日期会比实际早一天，
    // 而且这个值只在 fingerprint 变化时重写，一旦写错就一直错着。
    authState.firstAuthDate = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    writeJsonFile(statePath('auth.json'), authState);
    // 📝 用 \u{1F4DD}，不要用 \U0001f4dd —— JS 只认小写 \u，大写的 \U 不是转义，
    // 会原样打印成 "U0001f4dd"，日志里就是一行乱码。
    log(`  \u{1F4DD} 新凭据，认证日期记为 ${authState.firstAuthDate}`);
  }

  state.mid = nav.data.mid;
  state.uname = nav.data.uname;
  const imgKey = nav.data.wbi_img.img_url.split('/').pop().split('.')[0];
  const subKey = nav.data.wbi_img.sub_url.split('/').pop().split('.')[0];
  const raw = imgKey + subKey;
  state.mixin = MIXIN_V.map((i) => raw.charAt(i)).filter(Boolean).join('').slice(0, 32);

  // \u65e0\u5934\u73af\u5883\u6ca1\u6709 LIVE_BUVID\uff0c\u7528 SPI \u63a5\u53e3\u73b0\u53d6\u4e00\u4e2a
  try {
    const spi = await http('https://api.bilibili.com/x/frontend/finger/spi', { referer: 'https://www.bilibili.com/' });
    if (spi.code === 0 && spi.data && spi.data.b_3) state.buvid3 = spi.data.b_3;
  } catch (e) {
    warn('  \u26a0\ufe0f  \u53d6 buvid3 \u5931\u8d25\uff0c\u7ee7\u7eed\uff08\u90e8\u5206\u63a5\u53e3\u53ef\u80fd\u53d7\u9650\uff09:', e.message);
  }

  const vip = nav.data.vipStatus === 1;
  log(`  \u2705 ${state.uname} (mid=${state.mid})\uff5c${vip ? nav.data.vip_label.text : '\u975e\u5927\u4f1a\u5458'}\uff5cbuvid3 ${state.buvid3 ? '\u5df2\u83b7\u53d6' : '\u7f3a\u5931'}`);
  log(`  \u2705 wbi mixin key ${state.mixin.length === 32 ? '\u5df2\u751f\u6210' : '\u5f02\u5e38'}`);
  return { vip };
}

// ────────────────────────────── 1. 大会员权益 ──────────────────────────────

/**
 * 权益领取接口的「确定性失败」错误码。
 *
 * 这些码指的是权益本身的前置条件，账号不改变状态就永远是同一个结果 ——
 * 属于「领不到」而不是「脚本出问题」，不该计入失败。
 * 成熟项目（BiliBiliToolPro / BiliExper）同样领不到，它们只是不做逐项上报。
 *
 * 73319 等裸码（message 就是个数字）含义未确认，**故意不放进这里**：
 * 宁可在推送里多看几行待查的，也不能把真问题当成永久跳过盖掉。
 */
const PERMANENT_BLOCK = new Set([
  69825, // 淘宝账号查询异常 —— 要先绑淘宝
  6034021, // 超大会员身份状态异常 —— 需要更高档会员
  6034019, // 饿了么领取活动已经过期 —— 活动下线
  -400, // 请求错误 —— 漫展票务券，网页端不支持领取
]);
const PERMANENT_BLOCK_HINT = {
  69825: '需先绑定淘宝',
  6034021: '需超大会员',
  6034019: '活动已下线',
  '-400': '仅 App 端可领',
};

/**
 * 73319 —— 账号风险（异地登录）。**绝不能进 PERMANENT_BLOCK。**
 *
 * 来源：BiliBiliToolPro 作者 KudouRan 在 issue 里查明并确认过，
 * 「73319 表示账号存在风险，可能原因是异地登录」。
 *
 * 性质与上面那几个码完全不同：上面是「这项权益你永远领不到」，
 * 这个码是「你现在整个账号都被限制了」。所以：
 *   ✗ 不能缓存跳过 —— 风控解除后还得能领
 *   ✗ 不能算「已领过」—— 券根本没到手
 *   ✓ 一旦出现，本轮立刻停止所有领取，别继续往风控上加码
 *   ✓ 推送里要说人话：去哪、怎么领
 */
const RISK_CODE = 73319;


async function taskVipPrivilege(isVip) {
  log('[2/6] 大会员权益 …');
  if (!isVip) {
    stat.skip++;
    log('  ⏭️  非大会员，跳过');
    return;
  }
  if (!CFG.VIP_CLAIM) {
    stat.skip++;
    log('  ⏭️  已关闭（VIP_CLAIM=0）：这类领奖接口对机房 IP 敏感，改在常用设备手动领');
    return;
  }

  // 漫画福利（独立接口）
  if (CFG.DRY) {
    log('  [dry] 漫画 GetVipReward');
  } else {
    try {
      const r = await http('https://manga.bilibili.com/twirp/user.v1.User/GetVipReward', {
        method: 'POST',
        headers: JSON_HEADER,
        body: JSON.stringify({ reason_id: 1 }),
        referer: 'https://manga.bilibili.com/',
      });
      if (r.code === 0) {
        stat.ok++;
        log(`  ✅ 漫画漫读券 +${r.data?.amount ?? '?'}`);
      } else if (r.code === 1) {
        stat.skip++;
        log('  ⏭️  漫画福利已领或未达条件');
      } else if (Number(r.code) === RISK_CODE) {
        // 漫画站和主站共用同一套账号风控，命中就别再往下试了
        stat.fail++;
        state.riskBlocked = true;
        warn('  ⚠️  账号被风控（73319 异地登录风险），漫画福利同样领不了');
      } else {
        stat.fail++;
        warn(`  ⚠️  漫画福利 code=${r.code} ${r.msg || r.message}`);
      }
    } catch (e) {
      stat.fail++;
      warn('  ⚠️  漫画福利异常:', e.message);
    }
    await sleep(CFG.DELAY_MS);
  }

  // 权益列表：只看 recive_state（1=未领，2=已领）。state 字段不能当判据。
  // 但风控状态下，所有 recive_state 都不可信（B 站会把能领的也标成不可领），
  // 所以上面一旦命中 73319 就直接收手，别再拿这份列表做判断。
  if (state.riskBlocked) {
    log('  已在风控状态，跳过权益列表拉取');
    return;
  }
  let list = [];
  try {
    const my = await http('https://api.bilibili.com/x/vip/privilege/my', { referer: 'https://www.bilibili.com/' });
    if (my.code === 0 && my.data && Array.isArray(my.data.list)) {
      list = my.data.list;
    } else {
      // 查询失败不等于「没有可领权益」。以前静默置空，汇总里失败数还是 0，
      // 推送写「当前无可领权益」，实际是接口挂了。
      stat.fail++;
      warn(`  ⚠️  取权益列表失败 code=${my.code} ${my.msg || my.message || ''}`);
    }
  } catch (e) {
    stat.fail++;
    warn('  ⚠️  取权益列表异常:', e.message);
    return;
  }

  // B币券过期提醒
  const coupon = list.find((x) => Number(x.type) === 1);
  if (coupon && coupon.expire_time) {
    const days = Math.ceil((coupon.expire_time * 1000 - Date.now()) / 86400000);
    if (days >= 0 && days <= 3) {
      const d = new Date(coupon.expire_time * 1000);
      warn(`  🔔 B币券还有 ${days} 天过期（${d.getMonth() + 1}月${d.getDate()}日），记得去充电用掉`);
    }
  }

  // 权益列表里 recive_state=1 只说明「没领」，不代表「能领」。实测 10 项待领只有 2 项真能领，
  // 其余 8 项的失败原因是权益自身的前置条件（要绑淘宝 / 要超大会员 / 活动已下线 / 仅 App 端），
  // 跟脚本跑没跑通无关，重试一万次也不会变。
  // 所以：① 永久性错误码写进缓存，7 天内不再发请求；② 首次遇到时计 skip 而非 fail，
  // 只在日志里留痕 —— 否则推送天天挂「✗ 大会员权益：6 项失败」，看着就像脚本挂了。
  const SKIP_TTL = 7 * 86400_000;
  const skipPath = statePath('vipskip.json');
  const skipMap = readJsonFile(skipPath, {}); // { "<type>": 到期时间戳 }
  const now = Date.now();
  let dirty = false;

  const pending = list.filter((x) => Number(x.recive_state) === 1);
  if (!pending.length) {
    log('  ⏭️  当前无可领权益');
    return;
  }

  let cachedOut = 0;
  let riskHit = false;
  for (const item of pending) {
    const t = item.type;
    const until = Number(skipMap[String(t)] || 0);
    if (until > now) {
      stat.skip++;
      cachedOut++;
      continue; // 已知领不了，不发请求
    }
    if (skipMap[String(t)]) {
      delete skipMap[String(t)]; // 到期的清掉，这次重试
      dirty = true;
    }
    if (CFG.DRY) {
      log(`  [dry] 领取 type=${t}`);
      continue;
    }
    try {
      const r = await http(`https://api.bilibili.com/x/vip/privilege/receive?${form({ type: t, platform: 'web', csrf: CFG.BILI_JCT })}`, {
        method: 'POST',
        headers: FORM_HEADER,
        referer: 'https://www.bilibili.com/',
      });
      if (r.code === 0) {
        stat.ok++;
        log(`  ✅ type=${t} 领取成功`);
      } else if (r.code === 69801 || r.code === 69818) {
        stat.skip++;
        log(`  ⏭️  type=${t} 已领过`);
      } else if (Number(r.code) === RISK_CODE) {
        // 风控命中：整个账号被限制，不是这一项的问题。
        // 继续往下逐项试只会加深风险标记，本轮到此为止。
        // 注意这里**不写 skipMap** —— 那是「永久领不到」的意思，
        // 而风控是「暂时不给领」，解除了还得能领。
        stat.fail++;
        riskHit = true;
        state.riskBlocked = true;
        warn('  ⚠️  账号被风控（73319 异地登录风险），B币券等权益暂时领不了 —— 不是脚本的问题');
        warn('  ⚠️  改在常用手机 / 家用 WiFi 下：我的 → 我的资产 → 站内福利，手动点领取');
        break;
      } else if (PERMANENT_BLOCK.has(Number(r.code))) {
        // 前置条件不满足，不是故障：记 skip + 缓存 7 天，别天天重打
        stat.skip++;
        skipMap[String(t)] = now + SKIP_TTL;
        dirty = true;
        log(`  ⏭️  type=${t} ${r.message}（${PERMANENT_BLOCK_HINT[Number(r.code)] || '前置条件不满足'}）`);
      } else {
        stat.fail++;
        warn(`  ⚠️  type=${t} code=${r.code} ${r.message}`);
      }
    } catch (e) {
      stat.fail++;
      warn(`  ⚠️  type=${t} 异常: ${e.message}`);
    }
    await sleep(CFG.DELAY_MS);
  }
  // 这行故意不带 emoji 前缀：pushfmt 只收 ✅/⏭️/⚠️ 开头的行为条目，
  // 带前缀会被当成一条「跳过」塞进推送，和上面几项重复。
  if (cachedOut) log(`  另有 ${cachedOut} 项在跳过缓存里，本轮未发请求`);
  if (dirty) writeJsonFile(skipPath, skipMap);
}

// ────────────────────────────── 2. 大会员经验 + 积分 ──────────────────────────────

async function taskVipMisc(isVip) {
  log('[3/6] 大会员经验 / 积分签到 …');
  if (!isVip) {
    stat.skip++;
    log('  ⏭️  非大会员，跳过');
    return;
  }
  if (state.riskBlocked) {
    // 同一个账号已经撞到 73319，这后面每个接口都是白撞
    stat.skip++;
    log('  ⏭️  上一环节已触发风控，本环节不再请求');
    return;
  }
  for (const [label, url] of [
    ['经验包', 'https://api.bilibili.com/x/vip/experience/add'],
    ['积分签到', 'https://api.bilibili.com/pgc/activity/score/task/sign'],
  ]) {
    if (CFG.DRY) {
      log(`  [dry] ${label}`);
      continue;
    }
    try {
      const r = await http(url, { method: 'POST', headers: FORM_HEADER, body: form({ csrf: CFG.BILI_JCT }), referer: 'https://www.bilibili.com/' });
      if (r.code === 0) {
        stat.ok++;
        log(`  ✅ ${label} 完成`);
      } else if (r.code === 69198) {
        stat.skip++;
        log(`  ⏭️  ${label} 今日已领`);
      } else {
        stat.fail++;
        warn(`  ⚠️  ${label} code=${r.code} ${r.message}`);
      }
    } catch (e) {
      stat.fail++;
      warn(`  ⚠️  ${label} 异常: ${e.message}`);
    }
    await sleep(CFG.DELAY_MS);
  }
}

// ────────────────────────────── 3. 粉丝牌点亮 ──────────────────────────────

async function getMedals() {
  let all = [];
  for (let page = 1; page <= 20; page++) {
    const r = await http(`https://api.live.bilibili.com/xlive/app-ucenter/v1/fansMedal/panel?page=${page}&page_size=50`);
    if (r.code !== 0 || !r.data) {
      // 以前这里直接 break：风控(-352/-412)、-101、接口改版都会被当成
      // 「这个号没有勋章」，推送写「没有勋章」而实际一块都没跑。
      // 翻页中途出错更糟——只点亮了一半却报「已全部处理」。
      throw new Error(`勋章列表第 ${page} 页 code=${r.code} ${r.message || r.msg || ''}`.trim());
    }
    if (Array.isArray(r.data.list)) all = all.concat(r.data.list);
    if (Array.isArray(r.data.special_list)) all = all.concat(r.data.special_list);
    const pi = r.data.page_info || {};
    if (!pi.total_page || pi.current_page >= pi.total_page) break;
    await sleep(600);
  }
  return all;
}

/** 点赞点亮：实测 click_time=30 一次即可让 is_lighted 从 0 变 1 */
async function likeMedal(roomId, ruid, clickTime = 30) {
  const q = wbiQuery({ anchor_id: ruid, click_time: clickTime, csrf: CFG.BILI_JCT, room_id: roomId, uid: state.mid, web_location: 444.8 });
  return http(`https://api.live.bilibili.com/xlive/app-ucenter/v1/like_info_v3/like/likeReportV3?${q}`, {
    method: 'POST',
    referer: `https://live.bilibili.com/${roomId}`,
  });
}

async function taskMedalLight() {
  log('[4/6] 粉丝牌点亮 …');
  let medals = [];
  try {
    medals = await getMedals();
  } catch (e) {
    // 取不到列表要计失败，否则汇总里「失败 0」而实际整块没跑
    stat.fail++;
    warn('  ⚠️  取勋章列表失败:', e.message);
    return;
  }
  if (!medals.length) {
    log('  ⏭️  没有勋章');
    return;
  }

  const unlitAll = medals.filter((m) => Number(m.medal.is_lighted) === 0);
  const lit = medals.length - unlitAll.length;
  // 点赞点亮只在直播间开着时生效，没开播的房间点了也白点（接口仍返回 code=0）
  const unlit = unlitAll.filter((m) => Number(m.room_info?.living_status) === 1);
  const offAir = unlitAll.length - unlit.length;
  log(`  共 ${medals.length} 枚｜已点亮 ${lit}｜未点亮 ${unlitAll.length}`);
  if (offAir) log(`  其中 ${offAir} 枚主播未开播，点亮无效，跳过（等开播后自动补）`);

  if (!unlit.length) {
    stat.skip++;
    log('  ⏭️  没有可点亮的（未点亮的都不在播）');
    return;
  }

  // 等级升序：中途被打断时，先把低等级的补上
  unlit.sort((a, b) => Number(a.medal.level) - Number(b.medal.level));

  const todo = unlit.slice(0, CFG.MAX_LIGHT);
  if (unlit.length > todo.length) {
    log(`  本轮只处理 ${todo.length} 枚（MAX_LIGHT=${CFG.MAX_LIGHT}），其余留到下次`);
  }

  for (const m of todo) {
    const roomId = m.room_info && m.room_info.room_id;
    const lv = m.medal.level;
    const name = m.anchor_info ? m.anchor_info.nick_name : '?';
    if (!roomId) {
      stat.skip++;
      log(`  ⏭️  ${name} 无房间号，跳过`);
      continue;
    }
    if (CFG.DRY) {
      log(`  [dry] 点亮 ${name} (Lv${lv})`);
      continue;
    }
    try {
      const r = await likeMedal(roomId, m.medal.target_id, 30);
      if (r.code === 0) {
        stat.ok++;
        log(`  ✅ 点亮 ${name} (Lv${lv})`);
      } else {
        stat.fail++;
        warn(`  ⚠️  点亮 ${name} code=${r.code} ${r.message}`);
      }
    } catch (e) {
      stat.fail++;
      warn(`  ⚠️  点亮 ${name} 异常: ${e.message}`);
    }
    await sleep(CFG.DELAY_MS);
  }
}

// ────────────────────────────── 4. 银瓜子兑换硬币 ──────────────────────────────

async function taskSilver2Coin() {
  log('[5/6] 银瓜子兑换硬币 …');
  let st;
  try {
    st = await http('https://api.live.bilibili.com/pay/v1/Exchange/getStatus');
  } catch (e) {
    // 查询失败要计失败：以前只 warn 就 return，汇总里失败数还是 0，监控看不出来
    stat.fail++;
    warn('  ⚠️  查兑换状态异常:', e.message);
    return;
  }
  if (st.code !== 0 || !st.data) {
    stat.fail++;
    warn(`  ⚠️  查兑换状态异常 code=${st.code} ${st.message}`);
    return;
  }
  const d = st.data;
  log(`  银瓜子 ${d.silver}｜硬币 ${d.coin}｜今日剩余兑换次数 ${d.silver_2_coin_left}`);

  if (Number(d.silver_2_coin_left) <= 0) {
    stat.skip++;
    log('  ⏭️  今日已兑换过');
    return;
  }
  // 一次兑换固定消耗 700 银瓜子。余额不够时接口必返 403「银瓜子余额不足」——
  // 那是账号侧条件，不是兑换功能坏了，发这个请求纯属白打，之前却天天记一条失败。
  const NEED = 700;
  if (Number(d.silver) < NEED) {
    stat.skip++;
    log(`  ⏭️  银瓜子 ${d.silver}，不足 ${NEED}，今天不兑换`);
    return;
  }
  if (CFG.DRY) {
    log('  [dry] 兑换 700 银瓜子 → 1 硬币');
    return;
  }
  try {
    const r = await http(
      `https://api.live.bilibili.com/pay/v1/Exchange/silver2coin?csrf=${CFG.BILI_JCT}&platform=web`,
      { method: 'POST' }
    );
    if (r.code === 0 && r.data) {
      stat.ok++;
      log(`  ✅ 兑换成功：银瓜子 ${d.silver} → ${r.data.silver}，硬币 ${d.coin} → ${r.data.coin}`);
    } else {
      stat.fail++;
      warn(`  ⚠️  兑换失败 code=${r.code} ${r.message}`);
    }
  } catch (e) {
    stat.fail++;
    warn('  ⚠️  兑换异常:', e.message);
  }
  await sleep(CFG.DELAY_MS);
}

// ────────────────────────────── 5. 主站观看 + 分享 ──────────────────────────────

async function taskWatchShare() {
  log(`[6/6] 主站观看${CFG.SHARE ? ' + 分享' : ''} …`);
  let item;
  try {
    const rcm = await http('https://api.bilibili.com/x/web-interface/index/top/rcmd', { referer: 'https://www.bilibili.com/' });
    if (rcm.code !== 0 || !rcm.data || !Array.isArray(rcm.data.item) || !rcm.data.item.length) {
      stat.fail++;
      warn(`  ⚠️  取推荐视频失败 code=${rcm.code}，这块没跑`);
      return;
    }
    item = rcm.data.item[0];
  } catch (e) {
    stat.fail++;
    warn('  ⚠️  取推荐视频异常:', e.message);
    return;
  }

  if (CFG.DRY) {
    log(`  [dry] 观看+分享 av=${item.id}`);
    return;
  }

  try {
    const w = await http('https://api.bilibili.com/x/report/web/heartbeat', {
      method: 'POST',
      headers: FORM_HEADER,
      body: form({ aid: item.id, cid: item.cid, mid: state.mid, start_ts: Math.floor(Date.now() / 1000), played_time: 0, realtime: 0, type: 3, play_type: 1, dt: 2, csrf: CFG.BILI_JCT }),
      referer: 'https://www.bilibili.com/',
    });
    if (w.code === 0) { stat.ok++; log(`  ✅ 观看上报 av=${item.id}`); }
    else { stat.fail++; warn(`  ⚠️  观看上报 code=${w.code} ${w.message}`); }
  } catch (e) {
    stat.fail++;
    warn('  ⚠️  观看上报异常:', e.message);
  }
  await sleep(CFG.DELAY_MS);

  if (!CFG.SHARE) {
    log(`  ⏭️  分享已关闭（要跑设 SHARE=1） av=${item.id}`);
    return;
  }

  try {
    // retry: 0 —— 这是唯一会向他人发通知的写动作，失败宁可少一次也别重发。
    // BiliBiliToolPro 对 -403 的处理也是「只请求一次、不重试」（见 README 旁证）。
    const s = await http('https://api.bilibili.com/x/web-interface/share/add', {
      method: 'POST',
      headers: FORM_HEADER,
      body: form({ aid: item.id, csrf: CFG.BILI_JCT, jsonp: 'jsonp' }),
      referer: `https://www.bilibili.com/video/av${item.id}`,
      retry: 0,
    });
    if (s.code === 0) {
      stat.ok++;
      log(`  ✅ 分享 av=${item.id}`);
    } else if (s.code === -403) {
      // -403「账号异常，操作失败」是账号级风控标记，不是网络问题：
      // 重试只会加重标记，按跳过处理。
      stat.skip++;
      log(`  ⏭️  分享 av=${item.id} 被风控（-403），跳过当日分享`);
    } else {
      stat.skip++;
      log(`  ⏭️  分享 av=${item.id} code=${s.code} ${s.message}`);
    }
  } catch (e) {
    stat.fail++;
    warn('  ⚠️  分享异常:', e.message);
  }
}

// ────────────────────────────── main ──────────────────────────────

async function runAccount(idx, total) {
  log(`
########## 账号 ${idx + 1}/${total} ##########`);
  capturing = true;
  // 风控标记是「单账号单轮」的：账号 1 撞了 73319 不该连累账号 2
  state.riskBlocked = false;
  try {
    const { vip } = await bootstrap();
    await taskVipPrivilege(vip);
    await taskVipMisc(vip);
    await taskMedalLight();
    await taskSilver2Coin();
    await taskWatchShare();
    return { name: state.uname || `账号${idx + 1}`, ok: stat.ok, skip: stat.skip, fail: stat.fail, err: null, detail: stat.detail.slice() };
  } catch (e) {
    warn(`  ❌ 账号 ${idx + 1} 中止: ${e.message}`);
    return { name: state.uname || `账号${idx + 1}`, ok: stat.ok, skip: stat.skip, fail: stat.fail + 1, err: e.message, detail: stat.detail.slice() };
  } finally {
    capturing = false;
  }
}

async function main() {
  log('════════ B 站每日任务 ════════');
  if (CFG.DRY) log('⚠️  DRY_RUN 模式：不会发出任何写请求');

  const accounts = loadAccounts();
  if (!accounts.length) {
    throw new Error('没有可用账号：请先在本机运行 node scripts/qr-login.mjs --acct 1 --push 扫码登录');
  }
  log(`检测到 ${accounts.length} 个账号`);

  const t0 = Date.now();
  const results = [];
  for (let i = 0; i < accounts.length; i++) {
    curIndex = accounts[i].no - 1;
    Object.assign(CFG, {
      SESSDATA: accounts[i].sess,
      BILI_JCT: accounts[i].jct,
    });
    Object.assign(state, { mid: 0, uname: '', buvid3: '', mixin: '' });
    Object.assign(stat, { ok: 0, skip: 0, fail: 0, detail: [] });
    results.push(await runAccount(i, accounts.length));
  }

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const totalOk = results.reduce((a, r) => a + r.ok, 0);
  const totalSkip = results.reduce((a, r) => a + r.skip, 0);
  const totalFail = results.reduce((a, r) => a + r.fail, 0);

  log('');
  log('════════ 汇总 ════════');
  results.forEach((r, i) => log(`账号${i + 1} ${r.name}：成功 ${r.ok}｜跳过 ${r.skip}｜失败 ${r.fail}${r.err ? '｜' + r.err : ''}`));
  log(`合计：成功 ${totalOk}｜跳过 ${totalSkip}｜失败 ${totalFail}｜耗时 ${sec}s`);

  const today = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });

  /* 推送正文：每个账号「一行汇总 + 按环节分组的几行结论」。
     不再回显日志原文 —— 一个账号 25 行、整条近 1200 字，微信里既扫不动也容易看不全。
     分组规则见 scripts/lib/pushfmt.mjs（失败在前，同环节合并，去掉 type= 编号）。 */
  const lines = [];
  results.forEach((r, i) => {
    const d = digestOf(r.detail || []);
    const body = renderDigest(d);
    const errTail = r.err && !body.length ? `（${r.err}）` : '';
    lines.push(accountHead(i, r, d) + errTail);
    if (body.length) lines.push(...body);
    else lines.push('  （没有可展示的明细）');
    lines.push('');
  });
  lines.push(`合计：成功 ${totalOk}｜跳过 ${totalSkip}｜失败 ${totalFail}｜耗时 ${sec}s`);
  await push(`B站每日任务 · ${results.length} 个账号 · ${today}`, lines);

  /* Actions 运行页也留一份完整日志，推送里放不下的细节去这里看 */
  if (process.env.GITHUB_STEP_SUMMARY) {
    // 围栏顺序要对：以前标题被塞进 ``` 里面，运行页渲染成一大坨裸文本
    const md = [
      '## B站每日任务',
      '',
      `> 合计：成功 ${totalOk}｜跳过 ${totalSkip}｜失败 ${totalFail}｜耗时 ${sec}s`,
    ];
    results.forEach((r, i) => {
      md.push('', `### ${i + 1}. ${r.name}`, '', '```');
      md.push(...(r.detail || []).map((x) => String(x)));
      md.push('```');
    });
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join('\n') + '\n');
    } catch {
      /* 写不进去不影响主流程 */
    }
  }

  if (totalFail > 0 && totalOk === 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('❌ 任务终止:', e.message);
  process.exitCode = 1;
});