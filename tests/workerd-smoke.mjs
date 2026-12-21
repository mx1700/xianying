#!/usr/bin/env node
/**
 * 可选烟测：让 Wrangler 的 workerd 运行时真正跑 Worker + Static Assets + 本地模拟的 R2 绑定 + Service Worker。
 * 不是 pnpm test:e2e 的必需部分；需要本机 Chrome 与能启动 wrangler dev（本地模式，不访问线上资源）。
 *
 * 使用仓库根目录 .dev.vars 里的主人密码；调用前设置 XY_WORKERD_PASSWORD 为你的本地主人密码（不要写进仓库）。
 * R2 数据落在临时目录，结束时清理。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PASSWORD = process.env.XY_WORKERD_PASSWORD;
if (!PASSWORD) throw new Error('缺少环境变量 XY_WORKERD_PASSWORD：请设置为你在 pnpm set-password -- --local 时输入的本地主人密码');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

const results = [];
let failed = 0;
const check = (name, cond, detail = '') => { if (!cond) failed += 1; results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); console.log(results[results.length - 1]); };

let wrangler;
let serverLogs = [];
let browser;
let persistDir;
try {
  if (!fs.existsSync(path.join(ROOT, '.dev.vars'))) throw new Error('missing .dev.vars; run pnpm set-password -- --local first');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xianying-workerd-r2-'));

  const wranglerBin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!fs.existsSync(wranglerBin)) throw new Error('wrangler bin not found');
  wrangler = spawn(process.execPath, [
    wranglerBin, 'dev', '--ip', '127.0.0.1', '--port', String(port),
    '--persist-to', persistDir, '--log-level', 'error',
  ], { cwd: ROOT, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  wrangler.stdout.on('data', (c) => serverLogs.push(c.toString()));
  wrangler.stderr.on('data', (c) => serverLogs.push(c.toString()));

  const started = Date.now();
  let ready = false;
  while (Date.now() - started < 45000) {
    try { const r = await fetch(`${base}/api/config`); if (r.ok) { ready = true; break; } } catch { /* not ready */ }
    await sleep(400);
  }
  if (!ready) { console.log(serverLogs.join('').slice(-3000)); throw new Error('wrangler dev did not start'); }
  console.log('workerd ready at', base, 'in', Date.now() - started, 'ms (local R2 persistence:', persistDir, ')');

  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  const issues = [];
  page.on('pageerror', (e) => issues.push('pageerror ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') issues.push('console ' + m.text()); });
  await page.goto(base + '/');
  await page.waitForSelector('#ownerPass', { timeout: 15000 });
  await page.fill('#ownerPass', PASSWORD);
  await page.click('form button[type=submit]');
  await page.waitForSelector('text=选这一帧上墙。', { timeout: 20000 });
  check('workerd: 主人登录成功并进入上传卡', true);

  // 图片上传（真实经过 Worker R2 绑定 MEDIA → 本地模拟 R2）
  const tidePath = path.join(ROOT, 'demo', 'assets', 'tide.jpg');
  const tideSize = fs.statSync(tidePath).size;
  await page.setInputFiles('input[type=file]', tidePath);
  await page.waitForSelector('text=已经挂上墙了。', { timeout: 30000 });
  const imgLink = (await page.locator('.share-link').innerText()).trim();
  const imgId = /\/s\/([A-Za-z0-9_-]{22})#k=/.exec(imgLink)?.[1];
  const chunkRes = await fetch(`${base}/api/shares/${imgId}/chunks/0`);
  const chunkBytes = await chunkRes.arrayBuffer();
  const manifestRes = await fetch(`${base}/api/shares/${imgId}/manifest`);
  const manifestBytes = await manifestRes.arrayBuffer();
  check('workerd + R2 绑定: 图片密文与清单写入 R2，可由 Worker 按块取回', chunkRes.status === 200 && manifestRes.status === 200 && chunkBytes.byteLength === tideSize + 16, `chunk=${chunkBytes.byteLength}B, manifest=${manifestBytes.byteLength}B`);

  // 第二次读取同一分块：验证 Worker 内的 caches.default 边缘缓存生效（首次 MISS → 再次 HIT，内容一致）。
  const chunkHit = await fetch(`${base}/api/shares/${imgId}/chunks/0`);
  const hitBytes = await chunkHit.arrayBuffer();
  check('workerd: 密文分块走 Cloudflare 边缘缓存（MISS → HIT，客户端仍为 no-store）', chunkRes.headers.get('x-xy-cache') === 'MISS' && chunkHit.headers.get('x-xy-cache') === 'HIT' && chunkHit.headers.get('cache-control') === 'no-store' && Buffer.compare(Buffer.from(chunkBytes), Buffer.from(hitBytes)) === 0, `first=${chunkRes.headers.get('x-xy-cache')} second=${chunkHit.headers.get('x-xy-cache')} cf-cache-status=${chunkHit.headers.get('cf-cache-status')}`);

  const vctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const vp = await vctx.newPage();
  vp.on('pageerror', (e) => issues.push('viewer pageerror ' + e.message));
  await vp.goto(imgLink);
  await vp.waitForSelector('.view-photo img.print', { timeout: 20000 });
  check('workerd: 查看者经 Worker 从 R2 取回密文并解密显示图片', await vp.evaluate(() => document.querySelector('.view-photo img.print').naturalWidth === 2200));
  await vctx.close();

  // 短片：刷新回上传，传 13 块 clip.mp4，再走 Service Worker 流式播放
  await page.reload();
  await page.waitForSelector('text=选这一帧上墙。', { timeout: 15000 });
  const clipPath = path.join(ROOT, 'tests', 'fixtures', 'clip.mp4');
  const clipSize = fs.statSync(clipPath).size;
  await page.setInputFiles('input[type=file]', clipPath);
  await page.waitForSelector('text=已经挂上墙了。', { timeout: 120000 });
  const vidLink = (await page.locator('.share-link').innerText()).trim();
  const vidId = /\/s\/([A-Za-z0-9_-]{22})#k=/.exec(vidLink)[1];
  const lastRes = await fetch(`${base}/api/shares/${vidId}/chunks/12`);
  const lastBytes = await lastRes.arrayBuffer();
  const expectedLast = clipSize - 12 * 1048576 + 16;
  check('workerd + R2 绑定: 13 块短片密文全部写入 R2（尾块长度 = 明文 + 16B 标签）', lastRes.status === 200 && lastBytes.byteLength === expectedLast, `last chunk=${lastBytes.byteLength}B, expected=${expectedLast}B`);

  const pctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pp = await pctx.newPage();
  pp.on('pageerror', (e) => issues.push('video pageerror ' + e.message));
  await pp.goto(vidLink);
  await pp.waitForSelector('#player video', { timeout: 20000 });
  await pp.waitForFunction(() => { const v = document.querySelector('#player video'); return !!v && v.readyState >= 1 && v.duration > 59; }, null, { timeout: 30000 });
  const swInfo = await pp.evaluate(() => ({
    controlled: !!navigator.serviceWorker.controller,
    src: document.querySelector('#player video').src,
  }));
  check('workerd: SW 从 Worker（R2 绑定）流式取块，元数据加载完成', swInfo.controlled && swInfo.src === `${base}/media/${vidId}`, JSON.stringify(swInfo));
  await pp.click('.big-play');
  await pp.waitForFunction(() => { const v = document.querySelector('#player video'); return !v.paused && v.currentTime > 0.3; }, null, { timeout: 30000 });
  await pp.evaluate(() => document.querySelector('#player video').pause());
  check('workerd: 短片开始流式播放', true);
  const sb = await pp.locator('#player .seek').boundingBox();
  const sy = sb.y + sb.height / 2;
  await pp.mouse.move(sb.x + sb.width * 0.3, sy);
  await pp.mouse.down();
  await pp.mouse.move(sb.x + sb.width * 0.55, sy, { steps: 8 });
  await pp.mouse.up();
  await pp.waitForFunction(() => { const v = document.querySelector('#player video'); return v.paused && Math.abs(v.currentTime - 0.55 * 60.076) < 1.5 && !document.querySelector('.buffer-indicator'); }, null, { timeout: 30000 });
  check('workerd: 拖动进度条到 55% 后只取目标分块并显示画面', true);
  const [dl] = await Promise.all([pp.waitForEvent('download', { timeout: 60000 }), pp.click('.cinema-caption .text-action')]);
  const dlPath = await dl.path();
  check('workerd: 下载原片经 13 块解密后与源文件 SHA-256 一致', dlPath && sha(dlPath) === sha(clipPath));
  await pctx.close();
  await ctx.close();
  console.log('page issues:', issues.length ? issues.join(' | ') : '(none)');
} finally {
  if (browser) await browser.close().catch(() => {});
  try { wrangler?.kill(); } catch { /* ignore */ }
  if (persistDir) await fsp.rm(persistDir, { recursive: true, force: true }).catch(() => {});
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
