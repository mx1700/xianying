/**
 * 本地完整运行：Worker API（注入文件系统版 R2 模拟）+ 构建产物 dist/client。
 * 用法：
 *   pnpm build
 *   pnpm set-password -- --local     # 写入 .dev.vars（已存在则更新主人密码）
 *   pnpm local                       # http://127.0.0.1:8787
 * 端到端测试可用环境变量 OWNER_CREDENTIAL / SESSION_SECRET / XY_DATA_DIR / PORT 直接启动，无需 .dev.vars。
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createApp } from '../worker/app';
import type { Env } from '../worker/env';
import { FileStore } from './file-store';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_DIR = path.join(ROOT, 'dist', 'client');

function parseDotVars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function loadFileEnv(): Record<string, string> {
  try {
    return parseDotVars(fs.readFileSync(path.join(ROOT, '.dev.vars'), 'utf8'));
  } catch {
    return {};
  }
}

const fileEnv = loadFileEnv();
const pick = (key: string): string | undefined => process.env[key] ?? fileEnv[key];

const ownerCredential = pick('OWNER_CREDENTIAL');
const sessionSecret = pick('SESSION_SECRET');
if (!ownerCredential || !sessionSecret) {
  console.error('缺少 OWNER_CREDENTIAL 或 SESSION_SECRET。先运行：pnpm set-password -- --local');
  process.exit(1);
}
if (!fs.existsSync(path.join(CLIENT_DIR, 'index.html')) || !fs.existsSync(path.join(CLIENT_DIR, 'sw.js'))) {
  console.error('缺少构建产物 dist/client。请先运行：pnpm build');
  process.exit(1);
}

const port = Number(pick('PORT') ?? 8787);
const host = pick('HOST') ?? '127.0.0.1';
const dataDir = pick('XY_DATA_DIR') ?? path.join(ROOT, '.local-data', 'store');
// 仅供本地端到端测试：模拟慢网络，验证流式播放/拖动不会先等整段下载；并输出 API 访问日志。
const chunkDelayMs = Math.max(0, Number(pick('XY_CHUNK_DELAY_MS') ?? 0) || 0);
const verboseApi = pick('XY_VERBOSE') === '1';

const env: Env = {
  OWNER_CREDENTIAL: ownerCredential,
  SESSION_SECRET: sessionSecret,
  LINK_TTL_HOURS: pick('LINK_TTL_HOURS') ?? '168',
};
const store = new FileStore(dataDir);
const app = createApp({ env, store });

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const STATIC_SECURITY_HEADERS: Record<string, string> = {
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }

  let rel: string;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  if (decoded === '/sw.js' || decoded === '/seal.svg' || decoded === '/robots.txt') {
    rel = decoded.slice(1);
  } else if (decoded.startsWith('/assets/') || /\.[A-Za-z0-9]+$/.test(decoded)) {
    // 带扩展名的路径按静态文件处理（/index.html、/assets/…、缺失的 favicon 等）。
    rel = decoded.slice(1);
    if (rel === '') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  } else if (decoded === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  } else {
    // 与 Cloudflare Workers Static Assets 的 single-page-application 行为一致：无扩展名路径回退到 index.html。
    rel = 'index.html';
  }

  const filePath = path.resolve(CLIENT_DIR, rel);
  if (!filePath.startsWith(CLIENT_DIR + path.sep)) {
    res.writeHead(400);
    res.end();
    return;
  }

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('not a file');
    const ext = path.extname(filePath).toLowerCase();
    let cacheControl = 'public, max-age=31536000, immutable';
    if (rel === 'index.html') cacheControl = 'no-store';
    else if (rel === 'sw.js' || rel === 'seal.svg' || rel === 'robots.txt') cacheControl = 'no-cache';
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Cache-Control': cacheControl,
      ...STATIC_SECURITY_HEADERS,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

async function toWebRequest(req: http.IncomingMessage, base: string): Promise<Request> {
  const method = (req.method ?? 'GET').toUpperCase();
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, value);
  }
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    init.duplex = 'half';
  }
  return new Request(new URL(req.url ?? '/', base), init);
}

const server = http.createServer(async (req, res) => {
  try {
    const hostHeader = req.headers.host ?? `${host}:${port}`;
    const url = new URL(req.url ?? '/', `http://${hostHeader}`);
    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith('/media/');
    if (!isApi) {
      await serveStatic(req, res, url.pathname);
      return;
    }

    const began = Date.now();
    if (chunkDelayMs > 0 && req.method === 'GET' && /^\/api\/shares\/[A-Za-z0-9_-]+\/chunks\/\d+$/.test(url.pathname)) {
      await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
    }
    const request = await toWebRequest(req, `http://${hostHeader}`);
    const response = await app(request);
    if (verboseApi) console.log(`[api] ${req.method} ${url.pathname} ${response.status} ${Date.now() - began}ms`);
    const outHeaders: Record<string, string | string[]> = {};
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') return;
      outHeaders[key] = value;
    });
    if (setCookies.length) outHeaders['set-cookie'] = setCookies;
    res.writeHead(response.status, outHeaders);
    if (!response.body) {
      res.end();
      return;
    }
    const nodeBody = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    nodeBody.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    nodeBody.pipe(res);
  } catch (err) {
    console.error('local server error', err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
  }
});

server.listen(port, host, () => {
  console.log(`xianying local: http://${host}:${port}`);
  console.log(`data dir: ${dataDir}`);
});
