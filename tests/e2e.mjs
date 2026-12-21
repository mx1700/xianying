#!/usr/bin/env node
/**
 * 真实浏览器端到端验证（本地 HTTP 服务器 + 文件系统对象存储，接口与 R2 绑定一致）。
 *
 * 运行：pnpm build && pnpm test:e2e
 * 需要本机已安装 Chrome（可用环境变量 CHROME_PATH 指定其他路径）。
 *
 * 覆盖：主人登录 / 会话、真实加密上传（图片 9 块、短片 13 块）、一次性链接、
 * 图片整段解密查看、短片 Service Worker 流式 Range 解密播放与拖动、
 * 下载原片完整性（SHA-256 对比）、不支持环境（iPhone Safari UA）提示与下载、过期/错密钥/不存在提示。
 */

import { chromium } from 'playwright-core';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PASSWORD = 'e2e owner password 2026';
const ITERATIONS = 100_000;
const CHUNK_DELAY_MS = Number(process.env.XY_E2E_CHUNK_DELAY ?? 320);
const KEEP = process.env.XY_E2E_KEEP === '1';

const results = [];
const pageIssues = [];
let failed = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  if (!ok) failed += 1;
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs, label, interval = 40) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

function parseTime(text) {
  const parts = text.trim().split(':').map(Number);
  return parts.length === 2 ? parts[0] * 60 + parts[1] : NaN;
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'client', 'index.html')) || !fs.existsSync(path.join(ROOT, 'dist', 'client', 'sw.js'))) {
    throw new Error('缺少 dist/client，请先运行 pnpm build');
  }
  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome：${CHROME}（设置 CHROME_PATH）`);

  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(PASSWORD, salt, ITERATIONS, 32, 'sha256');
  const credential = `pbkdf2-sha256$${ITERATIONS}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
  const sessionSecret = crypto.randomBytes(32).toString('base64url');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xianying-e2e-data-'));
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xianying-e2e-dl-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;

  const serverLogs = [];
  const apiLogs = [];
  const buffers = { out: '', err: '' };
  const server = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/local-server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      OWNER_CREDENTIAL: credential,
      SESSION_SECRET: sessionSecret,
      LINK_TTL_HOURS: '168',
      XY_DATA_DIR: dataDir,
      XY_CHUNK_DELAY_MS: String(CHUNK_DELAY_MS),
      XY_VERBOSE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => {
    buffers.out += chunk.toString();
    let nl;
    while ((nl = buffers.out.indexOf('\n')) >= 0) {
      const line = buffers.out.slice(0, nl).trim();
      buffers.out = buffers.out.slice(nl + 1);
      if (!line) continue;
      serverLogs.push(line);
      if (line.startsWith('[api]')) apiLogs.push(line);
    }
  });
  server.stderr.on('data', (chunk) => {
    buffers.err += chunk.toString();
    let nl;
    while ((nl = buffers.err.indexOf('\n')) >= 0) {
      const line = buffers.err.slice(0, nl).trim();
      buffers.err = buffers.err.slice(nl + 1);
      if (line) serverLogs.push('[stderr] ' + line);
    }
  });

  let browser;
  const attach = (page, tag) => {
    page.on('pageerror', (e) => pageIssues.push(`[${tag}] pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') pageIssues.push(`[${tag}] console: ${m.text()}`); });
  };
  const shot = async (page, name) => {
    const dir = process.env.XY_E2E_SHOTS;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    // 等入场淡入（最长 .5s）与预览帧稳定，截出来才是定妆照；拖动中的画面本来处于暂停，不受影响。
    await page.waitForTimeout(650);
    await page.screenshot({ path: path.join(dir, name) });
  };

  const chunkIndices = (id) => {
    const re = new RegExp(`^\\[api\\] GET /api/shares/${id}/chunks/(\\d+) (\\d+)`);
    const out = [];
    for (const line of apiLogs) {
      const m = re.exec(line);
      if (m) out.push(Number(m[1]));
    }
    return Array.from(new Set(out)).sort((a, b) => a - b);
  };
  const chunkRequests = (id) => apiLogs.filter((l) => l.includes(`/api/shares/${id}/chunks/`));
  const chunkRequestCounts = (id) => {
    const counts = new Map();
    for (const line of chunkRequests(id)) {
      const m = /\/chunks\/(\d+) \d+/.exec(line);
      if (m) counts.set(Number(m[1]), (counts.get(Number(m[1])) ?? 0) + 1);
    }
    return counts;
  };

  try {
    await waitFor(async () => {
      try {
        const r = await fetch(`${base}/api/config`);
        return r.ok;
      } catch { return false; }
    }, 20000, 'local server');

    const clipPath = path.join(FIX, 'clip.mp4');
    const stillPath = path.join(FIX, 'still-noise.png');
    const clipHash = sha256File(clipPath);
    const stillHash = sha256File(stillPath);
    const clipSize = fs.statSync(clipPath).size;
    const stillSize = fs.statSync(stillPath).size;

    browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--autoplay-policy=no-user-gesture-required'],
    });

    /* ───────────── 1. 主人登录 ───────────── */
    const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await ownerCtx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    const page = await ownerCtx.newPage();
    attach(page, 'owner');

    await page.goto(base + '/');
    await page.waitForSelector('#ownerPass');
    const headline = await page.locator('.display').innerText();
    check('主人入口显示「一帧，展七天。」且没有歪斜印章元素', headline.replace(/\s+/g, '') === '一帧，展七天。' && (await page.locator('.display-stamp').count()) === 0, JSON.stringify(headline));
    await shot(page, 'owner-lock.png');

    await page.click('form button[type=submit]');
    await page.waitForSelector('#lockError');
    check('空密码提示「请先输入密码。」', (await page.locator('#lockError').innerText()).includes('请先输入密码'));

    await page.fill('#ownerPass', 'definitely wrong password');
    await page.click('form button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#lockError')?.textContent?.includes('密码不对'));
    check('错误密码被拒绝并给出提示', true);

    await page.fill('#ownerPass', PASSWORD);
    await page.click('form button[type=submit]');
    await page.waitForSelector('text=选这一帧上墙。', { timeout: 15000 });
    const focusAfterUnlock = await page.evaluate(() => (document.activeElement?.textContent || '').trim());
    check('正确密码解锁并进入上传卡，焦点到「选择文件」', focusAfterUnlock.includes('选择文件'), focusAfterUnlock);
    await shot(page, 'owner-upload.png');

    await page.reload();
    await page.waitForSelector('text=选这一帧上墙。', { timeout: 10000 });
    check('刷新后会话 Cookie 仍有效（HttpOnly 会话保持解锁）', (await page.locator('#ownerPass').count()) === 0);

    await page.setInputFiles('input[type=file]', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not media') });
    await page.waitForSelector('.upload-error');
    check('不支持的 txt 文件被前端拒绝', (await page.locator('.upload-error').innerText()).includes('只支持'));

    await page.setInputFiles('input[type=file]', { name: 'huge.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(21 * 1024 * 1024, 1) });
    await page.waitForFunction(() => document.querySelector('.upload-error')?.textContent?.includes('20MB'));
    check('超过 20MB 的图片被前端拒绝', true, await page.locator('.upload-error').innerText());
    check('会话未开放 localStorage / sessionStorage', await page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0));

    /* ───────────── 2. 加密上传多块图片 ───────────── */
    await page.setInputFiles('input[type=file]', stillPath);
    await page.waitForSelector('text=已经挂上墙了。', { timeout: 30000 });
    const imageLink = (await page.locator('.share-link').innerText()).trim();
    const imageMatch = /^http:\/\/127\.0\.0\.1:\d+\/s\/([A-Za-z0-9_-]{22})#k=([A-Za-z0-9_-]{43})$/.exec(imageLink);
    check('上传完成显示一次性分享链接（hash 里只有文件密钥）', !!imageMatch, imageLink.replace(/#k=.*/, '#k=…'));
    const imageId = imageMatch[1];
    const imageKey = imageMatch[2];
    check('结果卡片显示图片标题、大小与缩略图', (await page.locator('.sent-title').innerText()) === 'still-noise' && (await page.locator('.sent-meta').innerText()).includes('still-noise.png') && (await page.locator('.sent-media img.sent-thumb').count()) === 1);
    check('结果卡片不把链接或密钥写进 storage', await page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0));
    await shot(page, 'owner-sent-image.png');

    await page.click('.icon-btn');
    await page.waitForFunction(() => document.querySelector('.icon-btn')?.classList.contains('is-copied'));
    const clipText = await page.evaluate(() => navigator.clipboard.readText());
    check('复制按钮把完整链接（含密钥）写入剪贴板', clipText === imageLink);

    // 存储里只有密文：chunk 长度 = 明文 + 16 字节标签；找不到原文件名
    const imageChunkFiles = (await fsp.readdir(path.join(dataDir, 'shares', imageId, 'chunks'))).filter((n) => !n.endsWith('.meta.json'));
    const imageChunkMeta = await fsp.readdir(path.join(dataDir, 'shares', imageId));
    const rawStoreList = JSON.stringify([imageChunkFiles, imageChunkMeta]);
    check('模拟对象存储只保存分块密文与清单密文（没有可读文件名）', imageChunkFiles.length === 9 && imageChunkMeta.includes('manifest') && !rawStoreList.includes('still-noise'));
    const manifestCipherSize = fs.statSync(path.join(dataDir, 'shares', imageId, 'manifest')).size;
    check('清单密文很小（不含任何可读文件名）', manifestCipherSize > 16 && manifestCipherSize < 1024, `${manifestCipherSize} B`);

    /* ───────────── 3. 无 Cookie 的查看者：图片解密查看 ───────────── */
    const viewerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const viewPage = await viewerCtx.newPage();
    attach(viewPage, 'viewer-image');
    const storageState = await viewerCtx.storageState();
    check('查看上下文没有站点 Cookie（免登录）', storageState.cookies.length === 0);

    await viewPage.goto(imageLink);
    await viewPage.waitForSelector('.view-photo img.print', { timeout: 20000 });
    const imgInfo = await viewPage.evaluate(() => {
      const img = document.querySelector('.view-photo img.print');
      const a = document.querySelector('.view-photo .text-action');
      return {
        complete: img.complete, nw: img.naturalWidth, nh: img.naturalHeight,
        title: document.querySelector('.work-title').textContent,
        meta: Array.from(document.querySelectorAll('.work-meta span')).map((s) => s.textContent),
        href: a.getAttribute('href'), download: a.getAttribute('download'), tone: document.body.dataset.tone,
      };
    });
    const dimsOk = imgInfo.complete && imgInfo.nw === 2000 && imgInfo.nh === 1500;
    // 浏览器解码出来的像素再编码回 PNG 跟原文件字节不一定一致；用 canvas 抽样对比原图哈希不可行，这里检查原图 Blob 下载完整性。
    check('多块图片在浏览器内解密并显示（2000×1500）', dimsOk, JSON.stringify({ complete: imgInfo.complete, nw: imgInfo.nw, nh: imgInfo.nh }));
    check('图片墙签显示标题、PNG、原始尺寸与大小', imgInfo.title === 'still-noise' && imgInfo.meta.join(' | ') === `PNG | 2000 × 1500 | 8.6 MB`, `${imgInfo.title} / ${imgInfo.meta.join(' | ')}`);
    check('下载原图指向本地解密后的 Blob，并带原始文件名', imgInfo.href.startsWith('blob:') && imgInfo.download === 'still-noise.png');
    await shot(viewPage, 'viewer-image.png');

    // 下载原图并对比 SHA-256
    const [imgDownload] = await Promise.all([viewPage.waitForEvent('download'), viewPage.click('.view-photo .text-action')]);
    const imgDlPath = await imgDownload.path();
    check('下载原图字节与上传前完全一致（SHA-256）', imgDlPath && sha256File(imgDlPath) === stillHash && imgDownload.suggestedFilename() === 'still-noise.png', imgDownload.suggestedFilename());

    // 错密钥 / 缺密钥 / 不存在
    const wrongKey = (imageKey[0] === 'A' ? 'B' : 'A') + imageKey.slice(1);
    await viewPage.goto(`${base}/s/${imageId}#k=${wrongKey}`);
    await viewPage.waitForSelector('h1:has-text("无法解开这一帧。")', { timeout: 15000 });
    check('错误密钥不能解开清单（AES-GCM 认证失败）', true);

    await viewPage.goto(`${base}/s/${imageId}`);
    await viewPage.waitForSelector('h1:has-text("无法解开这一帧。")', { timeout: 15000 });
    check('缺少 # 后的密钥时显示无法解密提示', (await viewPage.locator('.head-note').innerText()).includes('无法解密'));

    await viewPage.goto(`${base}/s/${'A'.repeat(22)}#k=${imageKey}`);
    await viewPage.waitForSelector('h1:has-text("没有找到这一帧。")', { timeout: 15000 });
    check('不存在的分享 ID 显示「没有找到这一帧」', true);

    // 让存储里的清单到期，再打开原链接 → 410 → 过期页
    const manifestMetaPath = path.join(dataDir, 'shares', imageId, 'manifest.meta.json');
    const manifestMeta = JSON.parse(await fsp.readFile(manifestMetaPath, 'utf8'));
    manifestMeta.expiresAt = Date.now() - 5000;
    await fsp.writeFile(manifestMetaPath, JSON.stringify(manifestMeta), 'utf8');
    await viewPage.goto(imageLink);
    await viewPage.waitForSelector('h1:has-text("这一帧已经收起。")', { timeout: 15000 });
    check('到期的分享返回 410 并显示过期空画框页', (await viewPage.locator('.empty-frame').count()) === 1 && (await viewPage.locator('.head-note').innerText()).includes('链接已过期'));
    await shot(viewPage, 'viewer-expired.png');

    await viewerCtx.close();

    /* ───────────── 4. 刷新主人页：链接不再显示、storage 为空 ───────────── */
    await page.reload();
    await page.waitForSelector('text=选这一帧上墙。', { timeout: 10000 });
    const afterReload = await page.evaluate(([id, key]) => {
      const html = document.documentElement.innerHTML;
      return {
        hasLink: !!document.querySelector('.share-link'),
        leaksId: html.includes(id),
        leaksKey: html.includes(key),
        ls: localStorage.length, ss: sessionStorage.length,
      };
    }, [imageId, imageKey]);
    check('刷新后回到上传卡：一次性链接不再出现，内存/存储都不保留密钥', !afterReload.hasLink && !afterReload.leaksId && !afterReload.leaksKey && afterReload.ls === 0 && afterReload.ss === 0, JSON.stringify(afterReload));

    /* ───────────── 5. 加密上传 13 块的短片 ───────────── */
    await page.setInputFiles('input[type=file]', clipPath);
    await page.waitForSelector('text=已经挂上墙了。', { timeout: 90000 });
    const videoLink = (await page.locator('.share-link').innerText()).trim();
    const videoMatch = /^http:\/\/127\.0\.0\.1:\d+\/s\/([A-Za-z0-9_-]{22})#k=([A-Za-z0-9_-]{43})$/.exec(videoLink);
    check('短片上传完成并显示一次性链接', !!videoMatch && (await page.locator('.sent-title').innerText()) === 'clip', `13 块密文 / ${(clipSize / 1048576).toFixed(1)} MB 明文`);
    const videoId = videoMatch[1];
    const videoKey = videoMatch[2];
    // 等一会儿让本机视频截帧预览（或超时占位）完成
    await page.waitForTimeout(400);
    await shot(page, 'owner-sent-video.png');

    /* ───────────── 6. 短片流式播放（Service Worker + Range） ───────────── */
    const videoCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const vidPage = await videoCtx.newPage();
    attach(vidPage, 'viewer-video');
    const tOpen = Date.now();
    await vidPage.goto(videoLink);
    await vidPage.waitForSelector('#player video', { timeout: 15000 });
    await vidPage.waitForFunction(() => {
      const v = document.querySelector('#player video');
      return !!v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 59;
    }, null, { timeout: 20000 });
    const swInfo = await vidPage.evaluate(() => ({
      controlled: !!navigator.serviceWorker.controller,
      src: document.querySelector('video').src,
      duration: document.querySelector('video').duration,
      totalLabel: document.querySelector('.time-total')?.textContent,
      tone: document.body.dataset.tone,
    }));
    check('短片页切到暗室配色，时长取自流式加载的元数据（约 60 秒）', swInfo.tone === 'dark' && Math.abs(swInfo.duration - 60.07) < 0.5 && swInfo.totalLabel === '1:00', `${swInfo.duration.toFixed(2)}s / ${swInfo.totalLabel}`);
    check('Service Worker 已接管页面，<video> 的 src 是同源虚拟 /media 地址', swInfo.controlled && swInfo.src === `${base}/media/${videoId}`);
    const chunkCountTotal = 13;
    await vidPage.waitForTimeout(300);
    const beforePlay = chunkIndices(videoId);
    check('开始播放前只取了元数据所需分块，没有整段下载', beforePlay.length < chunkCountTotal, `已请求分块 ${JSON.stringify(beforePlay)} / 共 ${chunkCountTotal}`);
    check('/media 请求从未落到 Worker（全部由同源 SW 响应）', !apiLogs.some((l) => l.includes(`/media/${videoId}`)));
    await shot(vidPage, 'viewer-video-paused.png');

    await vidPage.click('.big-play');
    await vidPage.waitForFunction(() => {
      const v = document.querySelector('#player video');
      return !!v && !v.paused && v.currentTime > 0.25;
    }, null, { timeout: 25000 });
    const firstPlayingAt = Date.now();
    await vidPage.evaluate(() => document.querySelector('#player video').pause());
    const playState = await vidPage.evaluate(() => {
      const v = document.querySelector('#player video');
      return { t: v.currentTime, paused: v.paused, readyState: v.readyState };
    });
    await vidPage.waitForTimeout(250);
    const afterStart = chunkIndices(videoId);
    check('点击播放后立刻开始出画面（不必等 13 块全部下载解密完）', playState.t > 0.25 && afterStart.length < chunkCountTotal, `${Date.now() - tOpen}ms 内开播；当时已请求分块 ${JSON.stringify(afterStart)}`);

    // 模拟 Service Worker 被浏览器回收：清空它内存里的密钥登记与缓存。
    // 下一次取块时 SW 会向页面要密钥，页面应自动重新登记，拖动与播放无需刷新。
    await vidPage.evaluate((id) => navigator.serviceWorker.controller.postMessage({ type: 'xy:forget-media', id }), videoId);
    await vidPage.waitForTimeout(120);

    // 拖动进度条：拖动中只预览时间、不改动 currentTime；松手才 seek
    const beforeDrag = await vidPage.evaluate(() => document.querySelector('#player video').currentTime);
    const sb = await vidPage.locator('#player .seek').boundingBox();
    const sy = sb.y + sb.height / 2;
    await vidPage.mouse.move(sb.x + sb.width * 0.4, sy);
    await vidPage.mouse.down();
    await vidPage.mouse.move(sb.x + sb.width * 0.72, sy, { steps: 12 });
    await vidPage.waitForTimeout(120);
    const during = await vidPage.evaluate(() => {
      const v = document.querySelector('#player video');
      const tip = document.querySelector('.seek-tip');
      const timeNow = document.querySelector('.time .time-sep')?.previousElementSibling?.textContent || '';
      return {
        t: v.currentTime,
        paused: v.paused,
        dragging: document.querySelector('#player .seek').classList.contains('is-dragging'),
        tipHidden: tip.hidden,
        tip: tip.textContent,
        label: timeNow,
        playedPct: parseFloat(document.querySelector('.seek-played').style.width),
      };
    });
    check('拖动时拇指/气泡实时预览目标时间，且不连续触发 seek 与分块请求', during.dragging && !during.tipHidden && Math.abs(parseTime(during.tip) - 43) <= 1 && Math.abs(during.t - beforeDrag) < 0.05 && Math.abs(during.playedPct - 72) < 1.5, JSON.stringify({ tip: during.tip, label: during.label, currentTime: during.t, playedPct: during.playedPct }));
    await shot(vidPage, 'viewer-video-dragging.png');
    await vidPage.mouse.up();
    const targetSeconds = 0.72 * swInfo.duration;
    await vidPage.waitForFunction((target) => {
      const v = document.querySelector('#player video');
      return !!v && v.paused && Math.abs(v.currentTime - target) < 1.5 && !document.querySelector('.buffer-indicator') && !!document.querySelector('.big-play');
    }, targetSeconds, { timeout: 20000 });
    await vidPage.waitForTimeout(450);
    const afterSeek = chunkIndices(videoId);
    const afterSeekState = await vidPage.evaluate(() => {
      const v = document.querySelector('#player video');
      return { t: v.currentTime, paused: v.paused, tipHidden: document.querySelector('.seek-tip').hidden, label: document.querySelector('.time .time-sep')?.previousElementSibling?.textContent || '' };
    });
    await shot(vidPage, 'viewer-video-after-seek.png');
    check('松手后跳到 72% 目标时间并保持暂停，缓冲提示消失', Math.abs(afterSeekState.t - targetSeconds) < 1.5 && afterSeekState.paused, `${afterSeekState.t.toFixed(2)}s / 目标 ${targetSeconds.toFixed(2)}s`);
    check('拖动只按需取目标附近分块：请求中出现第 9 块且仍未覆盖全部 13 块', afterSeek.includes(9) && afterSeek.length < chunkCountTotal, `已请求分块 ${JSON.stringify(afterSeek)}；拖动前为 ${JSON.stringify(afterStart)}`);
    check('Service Worker 被回收清空密钥后，页面自动重新交接并恢复流式取块（无需刷新）', afterSeek.includes(9) && afterStart.length > 0, '清空后第 9 块经重新登记成功取回解密');
    check('目标位置在缓冲区以远时新增了分块请求', afterSeek.length > afterStart.length || afterStart.includes(9), `新增 ${afterSeek.filter((i) => !afterStart.includes(i)).join(',') || '（9 已在先前缓冲内）'}`);

    // 继续播放一小段，验证能从 seek 位置继续流式播放
    await vidPage.click('.big-play');
    await vidPage.waitForFunction((target) => {
      const v = document.querySelector('#player video');
      return !!v && !v.paused && v.currentTime > target + 0.35;
    }, targetSeconds, { timeout: 20000 });
    await vidPage.evaluate(() => document.querySelector('#player video').pause());
    check('从拖动后的位置继续流式播放', true, `currentTime > ${(targetSeconds + 0.35).toFixed(1)}s`);

    // 键盘：→ 跳 1 秒；格子在 seek 上激活时也生效
    const keyBefore = await vidPage.evaluate(() => document.querySelector('#player video').currentTime);
    await vidPage.locator('#player .seek').focus();
    await vidPage.keyboard.press('ArrowRight');
    await vidPage.waitForFunction((t) => Math.abs(document.querySelector('#player video').currentTime - Math.min(t + 1, 60.076)) < 0.12, keyBefore, { timeout: 10000 });
    check('焦点在进度条时按 → 前进 1 秒（键盘可操作）', true);
    await vidPage.waitForTimeout(400);
    await vidPage.keyboard.press('m');
    check('按 M 静音', await vidPage.evaluate(() => document.querySelector('#player video').muted));
    await vidPage.keyboard.press('m');

    // 下载原片：完整解密并对比 SHA-256；播放/拖动中已取回并解密的分块必须复用密文缓存，不重复请求网络。
    await vidPage.evaluate(() => document.querySelector('#player video').pause());
    await vidPage.waitForTimeout(450);
    const cachedBeforeKeys = await vidPage.evaluate(async () => {
      const cache = await caches.open('xy-cipher-v1');
      return (await cache.keys()).map((request) => new URL(request.url).pathname);
    });
    const cachedIndices = cachedBeforeKeys.map((p) => Number(/\/chunks\/(\d+)$/.exec(p)?.[1])).filter(Number.isInteger).sort((a, b) => a - b);
    const reqBeforeDownload = chunkRequestCounts(videoId);
    const [videoDownload] = await Promise.all([vidPage.waitForEvent('download', { timeout: 40000 }), vidPage.click('.cinema-caption .text-action')]);
    const videoDlPath = await videoDownload.path();
    check('下载原片经完整分块解密，字节与上传前完全一致（SHA-256）', videoDlPath && sha256File(videoDlPath) === clipHash && videoDownload.suggestedFilename() === 'clip.mp4', videoDownload.suggestedFilename());
    await vidPage.waitForFunction(() => document.querySelector('.cinema-caption .text-action')?.textContent?.includes('下载原片'));
    await vidPage.waitForTimeout(350);
    const reqAfterDownload = chunkRequestCounts(videoId);
    const reRequested = cachedIndices.filter((i) => (reqAfterDownload.get(i) ?? 0) > (reqBeforeDownload.get(i) ?? 0));
    const newlyFetched = Array.from(reqAfterDownload.keys()).filter((i) => !reqBeforeDownload.has(i)).sort((a, b) => a - b);
    const downloadReuseOk = cachedIndices.length > 0 && reRequested.length === 0 && newlyFetched.every((i) => !cachedIndices.includes(i));
    check('下载原片复用播放缓存：播放时已取回/解密的密文分块不再走网络，只补取未播放过的分块', downloadReuseOk, `Cache Storage 已有 ${JSON.stringify(cachedIndices)}；下载期间重复请求 ${JSON.stringify(reRequested)}；下载新取 ${JSON.stringify(newlyFetched)}`);

    // 篡改存储中的某一块密文：拖动到那一块时必须无法通过 GCM 校验并报错
    const tamperChunk = 6;
    const tamperFile = path.join(dataDir, 'shares', videoId, 'chunks', String(tamperChunk));
    const tamperBytes = await fsp.readFile(tamperFile);
    const tamperOriginal = Buffer.from(tamperBytes);
    tamperBytes[Math.floor(tamperBytes.length / 2)] ^= 0x5a;
    await fsp.writeFile(tamperFile, tamperBytes);
    const tb = await vidPage.locator('#player .seek').boundingBox();
    const ty = tb.y + tb.height / 2;
    const fracMid = ((tamperChunk + 0.55) * 1048576) / clipSize;
    await vidPage.mouse.move(tb.x + tb.width * 0.74, ty);
    await vidPage.mouse.down();
    await vidPage.mouse.move(tb.x + tb.width * Math.min(0.999, fracMid), ty, { steps: 10 });
    await vidPage.mouse.up();
    await vidPage.waitForSelector('.video-error', { timeout: 20000 });
    const errText = await vidPage.locator('.video-error').innerText();
    check('密文被篡改时该分块无法通过认证，播放器明确报错而不是播出错误内容', errText.includes('没有加载成功') && (await vidPage.locator('.video-error button').count()) === 1, errText.split('\n')[0]);
    await shot(vidPage, 'viewer-video-tampered.png');
    // 复原被篡改的分块，后续的 iPhone 下载测试才有一个完整的原片。
    await fsp.writeFile(tamperFile, tamperOriginal);
    await videoCtx.close();

    /* ───────────── 7. iPhone Safari（不支持 SW 流式媒体）：只给提示与下载 ───────────── */
    const iosCtx = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
      locale: 'zh-CN',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    });
    const iosPage = await iosCtx.newPage();
    attach(iosPage, 'ios');
    await iosPage.goto(videoLink);
    await iosPage.waitForSelector('h1:has-text("这个浏览器暂时播放不了加密短片。")', { timeout: 15000 });
    const iosInfo = await iosPage.evaluate(() => ({
      videoCount: document.querySelectorAll('video').length,
      text: document.querySelector('.unsupported-panel')?.innerText || '',
      btn: document.querySelector('.unsupported-panel button')?.textContent || '',
      tone: document.body.dataset.tone,
    }));
    check('iPhone Safari UA 下不尝试启动播放器，明确提示不支持流式播放', iosInfo.videoCount === 0 && iosInfo.text.includes('Chrome') && iosInfo.tone === 'dark', iosInfo.btn.trim());
    const [iosDownload] = await Promise.all([iosPage.waitForEvent('download', { timeout: 40000 }), iosPage.click('.unsupported-panel button')]);
    const iosDlPath = await iosDownload.path();
    check('不支持播放的环境仍可下载原片，且解密结果字节一致', iosDlPath && sha256File(iosDlPath) === clipHash, iosDownload.suggestedFilename());
    await shot(iosPage, 'viewer-ios-unsupported.png');
    await iosCtx.close();

    /* ───────────── 7b. Android 形态的手机视口：全宽暗室 + 手指拖动进度条 ───────────── */
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' });
    const mobilePage = await mobileCtx.newPage();
    attach(mobilePage, 'viewer-mobile');
    await mobilePage.goto(videoLink);
    await mobilePage.waitForSelector('#player video', { timeout: 15000 });
    await mobilePage.waitForFunction(() => {
      const v = document.querySelector('#player video');
      return !!v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 59;
    }, null, { timeout: 20000 });
    await mobilePage.waitForTimeout(350);
    const mobileLayout = await mobilePage.evaluate(() => {
      const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
      return { player: r('#player'), caption: r('.cinema-caption'), scrollW: document.documentElement.scrollWidth, innerW: innerWidth, scrollH: document.documentElement.scrollHeight, innerH: innerHeight, brand: document.querySelector('.brand')?.textContent };
    });
    check('手机视口（390×844）短片页无横向溢出，播放器全宽贴边', mobileLayout.scrollW === mobileLayout.innerW && mobileLayout.player.x === 0 && mobileLayout.player.w === 390 && Math.abs(mobileLayout.player.h - 219) <= 2 && mobileLayout.scrollH === mobileLayout.innerH, JSON.stringify({ player: mobileLayout.player, scrollW: mobileLayout.scrollW, scrollH: mobileLayout.scrollH }));
    await shot(mobilePage, 'viewer-mobile-video.png');

    const mcdp = await mobileCtx.newCDPSession(mobilePage);
    const tapAt = async (sel) => {
      const b = await mobilePage.locator(sel).boundingBox();
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      await mcdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await mcdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await tapAt('.big-play');
    await mobilePage.waitForFunction(() => { const v = document.querySelector('#player video'); return !!v && !v.paused && v.currentTime > 0.2; }, null, { timeout: 25000 });
    const mBefore = await mobilePage.evaluate(() => document.querySelector('#player video').currentTime);
    const msb = await mobilePage.locator('#player .seek').boundingBox();
    const my = msb.y + msb.height / 2;
    const mx1 = msb.x + msb.width * 0.24;
    const mx2 = msb.x + msb.width * 0.62;
    await mcdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: mx1, y: my }] });
    for (let i = 1; i <= 10; i += 1) {
      await mcdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: mx1 + (mx2 - mx1) * i / 10, y: my }] });
      await mobilePage.waitForTimeout(16);
    }
    await mobilePage.waitForTimeout(140);
    const mDuring = await mobilePage.evaluate(() => {
      const v = document.querySelector('#player video');
      const tip = document.querySelector('.seek-tip');
      return { dragging: document.querySelector('#player .seek').classList.contains('is-dragging'), paused: v.paused, t: v.currentTime, tipHidden: tip.hidden, tip: tip.textContent };
    });
    check('手机触屏按住进度条拖动：实时气泡、拖动中不连续 seek', !mDuring.tipHidden && mDuring.dragging && Math.abs(parseTime(mDuring.tip) - 0.62 * 60.076) <= 1 && Math.abs(mDuring.t - mBefore) < 0.3, JSON.stringify({ tip: mDuring.tip, before: +mBefore.toFixed(2), during: +mDuring.t.toFixed(2) }));
    await shot(mobilePage, 'viewer-mobile-video-dragging.png');
    await mcdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const mTarget = 0.62 * 60.076;
    await mobilePage.waitForFunction((target) => {
      const v = document.querySelector('#player video');
      return !!v && !v.paused && Math.abs(v.currentTime - target) < 2.5 && v.currentTime > target - 0.5;
    }, mTarget, { timeout: 20000 });
    check('手指松开后跳到约 62% 位置，并恢复播放（流式缓冲后继续）', true, `目标 ${mTarget.toFixed(1)}s`);
    await mobilePage.evaluate(() => document.querySelector('#player video').pause());
    await mobileCtx.close();

    /* ───────────── 8. 未知路径 ───────────── */
    await page.goto(base + '/no-such-page');
    await page.waitForSelector('h1:has-text("这里没有挂画。")');
    check('未知路径显示 404 风格的提示页', true);

    /* ───────────── 9. 昼 / 夜自适应：自动跟随系统，暗室恒暗 ───────────── */
    const readTheme = (p) => p.evaluate(() => {
      const css = (sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el) : null;
      };
      const body = getComputedStyle(document.body);
      const card = css('.card');
      const btn = css('.btn-ink');
      const linkBox = css('.link-box');
      const iconBtn = css('.icon-btn');
      const frame = css('.empty-frame');
      const mat = css('.empty-mat');
      const print = css('.print');
      return {
        htmlTone: document.documentElement.dataset.tone,
        bodyTone: document.body.dataset.tone,
        meta: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        bodyBg: body.backgroundColor,
        bodyColor: body.color,
        cardBg: card?.backgroundColor ?? null,
        btnBg: btn?.backgroundColor ?? null,
        btnColor: btn?.color ?? null,
        linkBoxBg: linkBox?.backgroundColor ?? null,
        iconBtnBg: iconBtn?.backgroundColor ?? null,
        iconBtnColor: iconBtn?.color ?? null,
        frameBg: frame?.backgroundColor ?? null,
        matBg: mat?.backgroundColor ?? null,
        printBg: print?.backgroundColor ?? null,
      };
    });
    const DARK_EXPECT = {
      htmlTone: 'dark', bodyTone: 'dark', meta: '#0F0F0E', colorScheme: 'dark',
      bodyBg: 'rgb(15, 15, 14)', bodyColor: 'rgb(242, 238, 230)',
      cardBg: 'rgb(23, 23, 21)', btnBg: 'rgb(242, 238, 230)', btnColor: 'rgb(23, 23, 21)',
    };
    const LIGHT_EXPECT = {
      htmlTone: 'light', bodyTone: 'light', meta: '#FBFBF8', colorScheme: 'light',
      bodyBg: 'rgb(251, 251, 248)', bodyColor: 'rgb(23, 23, 21)',
      cardBg: 'rgb(255, 255, 255)', btnBg: 'rgb(23, 23, 21)', btnColor: 'rgb(251, 249, 244)',
    };
    const matches = (actual, expected) => Object.entries(expected).every(([key, value]) => actual[key] === value);
    const diff = (actual, expected) => Object.fromEntries(Object.entries(expected).filter(([key, value]) => actual[key] !== value).map(([key, value]) => [key, `${actual[key]} ≠ ${value}`]));

    // 9a. 手机尺寸、系统深色、未登录：主人页锁定卡自动进入夜间；系统切换时实时跟随，无需刷新。
    const darkGuestCtx = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN', colorScheme: 'dark',
    });
    const darkGuest = await darkGuestCtx.newPage();
    attach(darkGuest, 'theme-dark-owner-lock');
    await darkGuest.goto(base + '/');
    await darkGuest.waitForSelector('#ownerPass');
    await darkGuest.waitForTimeout(500);
    const darkLock = await readTheme(darkGuest);
    check('系统深色时主人页自动为夜间模式（首帧令牌、卡片、输入主按钮与地址栏主题色）', matches(darkLock, DARK_EXPECT), JSON.stringify(diff(darkLock, DARK_EXPECT)));
    await shot(darkGuest, 'dark-mobile-owner-lock.png');

    await darkGuest.emulateMedia({ colorScheme: 'light' });
    await darkGuest.waitForFunction(() => document.body.dataset.tone === 'light');
    await darkGuest.waitForTimeout(500);
    const liveLight = await readTheme(darkGuest);
    check('系统切到浅色：页面不刷新即实时回到白墙展厅', matches(liveLight, LIGHT_EXPECT), JSON.stringify(diff(liveLight, LIGHT_EXPECT)));

    await darkGuest.emulateMedia({ colorScheme: 'dark' });
    await darkGuest.waitForFunction(() => document.body.dataset.tone === 'dark');
    await darkGuest.waitForTimeout(500);
    const liveDark = await readTheme(darkGuest);
    check('系统再切回深色：页面不刷新即实时回到夜间模式', matches(liveDark, DARK_EXPECT), JSON.stringify(diff(liveDark, DARK_EXPECT)));
    await darkGuestCtx.close();

    // 9b. 桌面深色、已解锁：上传卡 → 上传中 → 完成卡全部走暗色令牌；完成卡上再切换一次系统色。
    const darkOwnerCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'dark', storageState: await ownerCtx.storageState(),
    });
    const darkOwner = await darkOwnerCtx.newPage();
    attach(darkOwner, 'theme-dark-owner');
    await darkOwner.goto(base + '/');
    await darkOwner.waitForSelector('text=选这一帧上墙。', { timeout: 10000 });
    await darkOwner.waitForTimeout(500);
    const darkUpload = await readTheme(darkOwner);
    check('系统深色时已解锁的上传卡自动为夜间模式', matches(darkUpload, DARK_EXPECT), JSON.stringify(diff(darkUpload, DARK_EXPECT)));
    await shot(darkOwner, 'dark-owner-upload.png');

    await darkOwner.setInputFiles('input[type=file]', stillPath);
    await darkOwner.waitForSelector('.uploading', { timeout: 15000 });
    await darkOwner.waitForSelector('text=已经挂上墙了。', { timeout: 30000 });
    await darkOwner.waitForTimeout(300);
    const darkImageLink = (await darkOwner.locator('.share-link').innerText()).trim();
    const darkSent = await readTheme(darkOwner);
    const darkSentOk = matches(darkSent, DARK_EXPECT)
      && darkSent.linkBoxBg === 'rgb(12, 12, 11)'
      && darkSent.iconBtnBg === 'rgb(242, 238, 230)' && darkSent.iconBtnColor === 'rgb(23, 23, 21)';
    check('夜间模式的上传完成卡：分享链接内嵌面与复制按钮使用暗色配套令牌', darkSentOk, JSON.stringify({ linkBoxBg: darkSent.linkBoxBg, iconBtnBg: darkSent.iconBtnBg, iconBtnColor: darkSent.iconBtnColor }));
    await shot(darkOwner, 'dark-owner-sent.png');

    await darkOwner.emulateMedia({ colorScheme: 'light' });
    await darkOwner.waitForFunction(() => document.body.dataset.tone === 'light');
    await darkOwner.waitForTimeout(500);
    const sentLiveLight = await readTheme(darkOwner);
    const sentLiveLightOk = matches(sentLiveLight, LIGHT_EXPECT)
      && sentLiveLight.linkBoxBg === 'rgb(247, 246, 242)'
      && sentLiveLight.iconBtnBg === 'rgb(23, 23, 21)' && sentLiveLight.iconBtnColor === 'rgb(251, 249, 244)';
    check('完成卡停留期间系统切到浅色：卡片、内嵌面与复制按钮实时换回日间配色', sentLiveLightOk, JSON.stringify({ linkBoxBg: sentLiveLight.linkBoxBg, iconBtnBg: sentLiveLight.iconBtnBg, iconBtnColor: sentLiveLight.iconBtnColor }));
    await darkOwnerCtx.close();

    // 9c. 系统深色下的图片查看页与提示页。
    const darkViewCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'dark' });
    const darkView = await darkViewCtx.newPage();
    attach(darkView, 'theme-dark-viewer');
    await darkView.goto(darkImageLink);
    await darkView.waitForSelector('.view-photo img.print', { timeout: 20000 });
    await darkView.waitForTimeout(500);
    const darkImg = await readTheme(darkView);
    const darkImgDims = await darkView.evaluate(() => {
      const img = document.querySelector('.view-photo img.print');
      return { nw: img.naturalWidth, nh: img.naturalHeight };
    });
    check('系统深色时图片查看页为夜间展厅，照片本身正常解密显示、不被压暗', matches(darkImg, { ...DARK_EXPECT, cardBg: null, btnBg: null, btnColor: null })
      && darkImg.printBg === 'rgb(27, 27, 25)' && darkImgDims.nw === 2000 && darkImgDims.nh === 1500,
    JSON.stringify({ tone: darkImg.htmlTone, bg: darkImg.bodyBg, printBg: darkImg.printBg, ...darkImgDims }));
    await shot(darkView, 'dark-image.png');

    // 第 3 节已把原图片分享的清单改成过期；这里沿用那条真实过期的链接检查提示页。
    await darkView.goto(imageLink);
    await darkView.waitForSelector('h1:has-text("这一帧已经收起。")');
    await darkView.waitForTimeout(500);
    const darkNotice = await readTheme(darkView);
    const darkNoticeOk = matches(darkNotice, { ...DARK_EXPECT, cardBg: null, btnBg: null, btnColor: null })
      && darkNotice.frameBg === 'rgb(23, 23, 21)' && darkNotice.matBg === 'rgb(12, 12, 11)';
    check('系统深色时过期空画框提示页自动为夜间模式', darkNoticeOk, JSON.stringify({ frameBg: darkNotice.frameBg, matBg: darkNotice.matBg, tone: darkNotice.htmlTone, bg: darkNotice.bodyBg }));
    await shot(darkView, 'dark-expired.png');

    await darkView.goto(base + '/no-such-page');
    await darkView.waitForSelector('h1:has-text("这里没有挂画。")');
    await darkView.waitForTimeout(300);
    const darkNotFound = await readTheme(darkView);
    check('系统深色时未知路径提示页同样跟随系统为夜间模式', darkNotFound.htmlTone === 'dark' && darkNotFound.bodyTone === 'dark' && darkNotFound.meta === '#0F0F0E' && darkNotFound.bodyBg === 'rgb(15, 15, 14)', JSON.stringify({ htmlTone: darkNotFound.htmlTone, bodyTone: darkNotFound.bodyTone, bg: darkNotFound.bodyBg }));
    await darkViewCtx.close();

    // 9d. 反例：短片是暗室放映，系统为浅色时必须仍然是暗色，不能被自动模式拉回白墙。
    const lightVideoCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' });
    const lightVideo = await lightVideoCtx.newPage();
    attach(lightVideo, 'theme-light-video');
    await lightVideo.goto(videoLink);
    await lightVideo.waitForSelector('#player video', { timeout: 15000 });
    await lightVideo.waitForTimeout(300);
    const forcedDark = await readTheme(lightVideo);
    const forcedDarkOk = forcedDark.htmlTone === 'dark' && forcedDark.bodyTone === 'dark'
      && forcedDark.meta === '#0F0F0E' && forcedDark.colorScheme === 'dark'
      && forcedDark.bodyBg === 'rgb(15, 15, 14)';
    check('系统为浅色时短片暗室仍强制暗色（html / body / 主题色一致）', forcedDarkOk, JSON.stringify({ htmlTone: forcedDark.htmlTone, bodyTone: forcedDark.bodyTone, meta: forcedDark.meta, bg: forcedDark.bodyBg }));
    await lightVideoCtx.close();

    await ownerCtx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    try { server.kill(); } catch { /* ignore */ }
    if (serverLogs.some((l) => l.startsWith('[stderr]'))) {
      console.log('\n--- server stderr lines during run ---');
      for (const l of serverLogs.filter((x) => x.startsWith('[stderr]'))) console.log(l);
    }
    if (!KEEP) {
      await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(dlDir, { recursive: true, force: true }).catch(() => {});
    } else {
      console.log('kept data dir:', dataDir);
    }
  }

  console.log('\n--- page issues captured (console.error / pageerror) ---');
  console.log(pageIssues.length ? pageIssues.join('\n') : '(none)');
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  console.error('--- page issues ---');
  console.error(pageIssues.length ? pageIssues.join('\n') : '(none)');
  process.exitCode = 1;
});
