/**
 * 显影 Service Worker：按 Range 流式解密短片。
 *
 * 它只做一件事：拦截同源 /media/<分享ID> 的媒体请求，把需要的明文字节区间映射到密文分块，
 * 只向 Worker 取这些分块（Worker 再从 R2 流式读密文），逐块 AES-GCM 解密并校验后，
 * 以 206 Partial Content 流式交给 <video>。内存只保留少量块，不会整段下载或解密整段视频。
 */

/// <reference lib="webworker" />

import {
  CHUNK_SIZE,
  CIPHER_CACHE_NAME,
  GCM_TAG_BYTES,
  KEY_RE,
  MANIFEST_CIPHERTEXT_MAX,
  MAX_CHUNKS,
  SHARE_ID_RE,
  byteLengthOfChunk,
  chunkApiPath,
  isAllowedMimeForKind,
} from './shared/format';
import { decryptChunk, importFileKey } from './lib/crypto-core';

declare const self: ServiceWorkerGlobalScope;

interface MediaRecord {
  id: string;
  keyB64: string;
  key: CryptoKey;
  mime: string;
  size: number;
  chunkSize: number;
  chunkCount: number;
}

interface MediaPayload {
  id: string;
  key: string;
  mime: string;
  size: number;
  chunkSize: number;
  chunkCount: number;
}

class ChunkError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'ChunkError';
    this.status = status;
    this.code = code;
  }
}

/** 开放区间（bytes=start-）每次最多返回 4 MiB，由浏览器继续要下一段。 */
const STREAM_WINDOW_BYTES = 4 * CHUNK_SIZE;
/** 解密后的块只留在内存里做很小的 LRU，避免来回拖动时重复取同一块。 */
const CACHE_LIMIT = 8;

const media = new Map<string, MediaRecord>();
const chunkCache = new Map<string, Uint8Array>();
const waiters = new Map<string, Array<(record: MediaRecord | null) => void>>();

function cacheKey(id: string, index: number): string {
  return `${id}:${index}`;
}

function cacheGet(id: string, index: number): Uint8Array | null {
  const key = cacheKey(id, index);
  const hit = chunkCache.get(key);
  if (!hit) return null;
  chunkCache.delete(key);
  chunkCache.set(key, hit);
  return hit;
}

function cachePut(id: string, index: number, plain: Uint8Array): void {
  const key = cacheKey(id, index);
  chunkCache.set(key, plain);
  while (chunkCache.size > CACHE_LIMIT) {
    const oldest = chunkCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    chunkCache.delete(oldest);
  }
}

function cacheForget(id: string): void {
  const prefix = `${id}:`;
  for (const key of Array.from(chunkCache.keys())) {
    if (key.startsWith(prefix)) chunkCache.delete(key);
  }
}

function resolveWaiters(id: string, record: MediaRecord | null): void {
  const list = waiters.get(id);
  if (!list) return;
  waiters.delete(id);
  for (const resolve of list) resolve(record);
}

/* ── 浏览器本地密文缓存（Cache Storage）：供同一页面下载原片复用播放时已取回的密文分块 ── */

function chunkCacheUrl(id: string, index: number): string {
  return new URL(chunkApiPath(id, index), self.location.origin).href;
}

async function openCipherCache(): Promise<Cache | null> {
  try {
    return await caches.open(CIPHER_CACHE_NAME);
  } catch {
    return null;
  }
}

/** 只在 GCM 认证解密成功后调用；这里存的是密文与长度，不存明文/密钥。失败不影响播放。 */
async function storeCipherChunk(id: string, index: number, cipher: Uint8Array): Promise<void> {
  const cache = await openCipherCache();
  if (!cache) return;
  try {
    await cache.put(
      new Request(chunkCacheUrl(id, index), { method: 'GET' }),
      new Response(new Uint8Array(cipher), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(cipher.byteLength),
        },
      }),
    );
  } catch {
    // 配额不足、隐私模式等导致写缓存失败时忽略，之后下载会回退到网络。
  }
}

/** 离开短片页或换密钥时清掉这个分享在浏览器里的密文分块缓存。 */
async function clearCipherChunks(id: string): Promise<void> {
  const cache = await openCipherCache();
  if (!cache) return;
  try {
    const prefix = `/api/shares/${encodeURIComponent(id)}/chunks/`;
    const keys = await cache.keys();
    await Promise.all(keys.filter((request) => new URL(request.url).pathname.startsWith(prefix)).map((request) => cache.delete(request)));
  } catch {
    // 清理失败不影响功能，浏览器会按存储配额自行回收。
  }
}

async function registerMedia(payload: MediaPayload): Promise<void> {
  if (!payload || typeof payload !== 'object') throw new Error('bad_payload');
  const { id, key, mime, size, chunkSize, chunkCount } = payload;
  if (typeof id !== 'string' || !SHARE_ID_RE.test(id)) throw new Error('bad_id');
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error('bad_key');
  if (typeof mime !== 'string' || !isAllowedMimeForKind(mime, 'video')) throw new Error('bad_mime');
  if (!Number.isInteger(size) || size < 1) throw new Error('bad_size');
  if (chunkSize !== CHUNK_SIZE) throw new Error('bad_chunk_size');
  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_CHUNKS) throw new Error('bad_chunk_count');
  if (chunkCount !== Math.ceil(size / CHUNK_SIZE)) throw new Error('chunk_count_mismatch');

  const existing = media.get(id);
  if (existing && existing.keyB64 === key) {
    // 同一个密钥重复登记（例如 SW 被唤醒后页面重发）：保留缓存与记录。
    resolveWaiters(id, existing);
    return;
  }
  const keyObject = await importFileKey(key);
  const record: MediaRecord = { id, keyB64: key, key: keyObject, mime, size, chunkSize, chunkCount };
  cacheForget(id);
  void clearCipherChunks(id);
  media.set(id, record);
  resolveWaiters(id, record);
}

function forgetMedia(id: string): void {
  media.delete(id);
  cacheForget(id);
  void clearCipherChunks(id);
  resolveWaiters(id, null);
}

async function requestMediaFromClients(id: string): Promise<MediaRecord | null> {
  const existing = media.get(id);
  if (existing) return existing;

  const waitPromise = new Promise<MediaRecord | null>((resolve) => {
    const list = waiters.get(id) ?? [];
    const done = (record: MediaRecord | null) => {
      const current = waiters.get(id);
      if (current) {
        const next = current.filter((item) => item !== done);
        if (next.length) waiters.set(id, next);
        else waiters.delete(id);
      }
      resolve(record);
    };
    list.push(done);
    waiters.set(id, list);
    setTimeout(() => done(media.get(id) ?? null), 1800);
  });

  // SW 可能被浏览器回收后重启，内存里的密钥表丢失。向受控页面要一次登记。
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) client.postMessage({ type: 'xy:need-media', id });
  return waitPromise;
}

async function getPlainChunk(record: MediaRecord, index: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (!Number.isInteger(index) || index < 0 || index >= record.chunkCount) throw new ChunkError(404, 'chunk_out_of_range');
  const cached = cacheGet(record.id, index);
  if (cached) return cached;

  const expectedPlain = byteLengthOfChunk(record.size, index, record.chunkCount);
  const expectedCipher = expectedPlain + GCM_TAG_BYTES;

  let response: Response;
  try {
    response = await fetch(chunkApiPath(record.id, index), {
      method: 'GET',
      headers: { Accept: 'application/octet-stream' },
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ChunkError(502, 'chunk_network_error');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ChunkError(response.status, response.status === 410 ? 'expired' : response.status === 404 ? 'not_found' : 'chunk_http_error');
  }
  let cipher: Uint8Array;
  try {
    cipher = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new ChunkError(502, 'chunk_read_error');
  }
  if (cipher.byteLength !== expectedCipher) throw new ChunkError(502, 'chunk_size_mismatch');
  let plain: Uint8Array;
  try {
    plain = await decryptChunk(record.key, record.id, index, cipher);
  } catch {
    throw new ChunkError(502, 'chunk_decrypt_failed');
  }
  if (plain.byteLength !== expectedPlain) throw new ChunkError(502, 'chunk_plain_size_mismatch');
  cachePut(record.id, index, plain);
  // 认证通过才缓存密文；同一页面点「下载原片」时可直接复用这些已取回的网络结果。
  await storeCipherChunk(record.id, index, cipher);
  return plain;
}

interface ByteRange {
  start: number;
  end: number;
  partial: boolean;
}

function parseRange(header: string | null, size: number): ByteRange | 'invalid' | 'ignore' {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const unitMatch = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!unitMatch) return 'ignore';
  const spec = unitMatch[1]!.trim();
  // 多区间请求不常见于媒体元素；不尝试 multipart/byteranges，按整段惰性流返回。
  if (spec.includes(',')) return 'ignore';

  const dash = spec.indexOf('-');
  if (dash < 0) return 'invalid';
  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();

  if (left === '') {
    // 后缀区间：bytes=-N
    if (!/^\d+$/.test(right)) return 'invalid';
    const suffix = Number(right);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1, partial: true };
  }

  if (!/^\d+$/.test(left)) return 'invalid';
  const start = Number(left);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
  if (right === '') {
    // 开放区间 bytes=start-：只给一个有界的窗口，浏览器读完会继续请求下一段。
    const end = Math.min(size - 1, start + STREAM_WINDOW_BYTES - 1);
    return { start, end, partial: true };
  }
  if (!/^\d+$/.test(right)) return 'invalid';
  const requestedEnd = Number(right);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return 'invalid';
  const end = Math.min(requestedEnd, size - 1);
  return { start, end, partial: true };
}

function bytesFromRange(record: MediaRecord, range: ByteRange, firstPlain: Uint8Array): ReadableStream<Uint8Array> {
  const firstChunk = Math.floor(range.start / record.chunkSize);
  let chunkIndex = firstChunk;
  let current: Uint8Array | null = firstPlain;
  let currentOffset = range.start - firstChunk * record.chunkSize;
  let remaining = range.end - range.start + 1;
  let cancelled = false;
  let inflight: AbortController | null = null;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (cancelled) return;
        if (remaining <= 0) {
          controller.close();
          return;
        }
        if (!current) {
          const nextIndex = chunkIndex;
          if (nextIndex >= record.chunkCount) {
            controller.error(new Error('range beyond media'));
            return;
          }
          inflight = new AbortController();
          const plain = await getPlainChunk(record, nextIndex, inflight.signal);
          inflight = null;
          if (cancelled) return;
          current = plain;
          currentOffset = 0;
        }
        const available = current.byteLength - currentOffset;
        const take = Math.min(available, remaining);
        controller.enqueue(current.subarray(currentOffset, currentOffset + take));
        remaining -= take;
        currentOffset += take;
        if (currentOffset >= current.byteLength) {
          current = null;
          chunkIndex += 1;
        }
        if (remaining <= 0) controller.close();
      } catch (err) {
        try { controller.error(err); } catch { /* stream 已关闭或被取消 */ }
      }
    },
    cancel() {
      cancelled = true;
      inflight?.abort();
    },
  }, { highWaterMark: 0 });
}

async function handleMedia(request: Request, id: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
  }
  if (!SHARE_ID_RE.test(id)) return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

  const record = media.get(id) ?? await requestMediaFromClients(id);
  if (!record) return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

  const commonHeaders: Record<string, string> = {
    'Content-Type': record.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...commonHeaders, 'Content-Length': String(record.size) } });
  }

  const parsed = parseRange(request.headers.get('Range'), record.size);
  if (parsed === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: { ...commonHeaders, 'Content-Range': `bytes */${record.size}` },
    });
  }
  const range: ByteRange = parsed === 'ignore' ? { start: 0, end: record.size - 1, partial: false } : parsed;

  const firstChunk = Math.floor(range.start / record.chunkSize);
  let firstPlain: Uint8Array;
  try {
    firstPlain = await getPlainChunk(record, firstChunk);
  } catch (err) {
    const status = err instanceof ChunkError ? (err.status === 410 ? 410 : err.status === 404 ? 404 : 502) : 502;
    return new Response(null, { status, headers: { ...commonHeaders, 'Content-Length': '0' } });
  }

  const headers: Record<string, string> = {
    ...commonHeaders,
    'Content-Length': String(range.end - range.start + 1),
  };
  if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${record.size}`;

  return new Response(bytesFromRange(record, range, firstPlain), {
    status: range.partial ? 206 : 200,
    headers,
  });
}

/* ───────────── 安装与消息 ───────────── */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const message = event as ExtendableMessageEvent;
  const data = message.data as { type?: unknown; id?: unknown; media?: MediaPayload } | null;
  if (!data || typeof data !== 'object') return;
  const port = message.ports[0];

  if (data.type === 'xy:register-media') {
    message.waitUntil(
      registerMedia(data.media as MediaPayload)
        .then(() => { port?.postMessage({ ok: true }); })
        .catch((err: unknown) => { port?.postMessage({ ok: false, error: err instanceof Error ? err.message : 'register_failed' }); }),
    );
  } else if (data.type === 'xy:forget-media') {
    if (typeof data.id === 'string') forgetMedia(data.id);
  }
});

/* ───────────── 媒体请求拦截 ───────────── */

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const match = /^\/media\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
  if (!match) return;
  const id = match[1]!;
  event.respondWith(handleMedia(event.request, id));
});
