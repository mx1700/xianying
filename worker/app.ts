/**
 * 显影 Worker 的所有 /api 路由。
 * 与入口解耦：createApp 接收 env、store 与时钟，便于在 Node 里做集成测试与本地开发服务器。
 */

import {
  CHUNK_CIPHERTEXT_MAX,
  CHUNK_SIZE,
  GCM_TAG_BYTES,
  MANIFEST_CIPHERTEXT_MAX,
  MAX_CHUNKS,
} from '../src/shared/format';
import { randomBytes, toBase64Url } from '../src/shared/bytes';
import type { Env, ObjectStore } from './env';
import { StorageError } from './env';
import {
  LoginThrottle,
  createSessionToken,
  createUploadGrant,
  isOwnerRequest,
  kdfInfo,
  readOwnerCredential,
  readSessionSecret,
  sessionCookie,
  verifyCredential,
  verifyUploadGrant,
} from './auth';
import {
  API_SECURITY_HEADERS,
  crossSite,
  errorJson,
  json,
  methodNotAllowed,
  parseTtlHours,
  readJsonBody,
} from './http';

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/** Cloudflare 边缘缓存的子集接口（caches.default），测试可注入替身。 */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete(request: Request): Promise<boolean>;
}

function defaultEdgeCache(): EdgeCache | null {
  if (typeof caches === 'undefined') return null;
  const store = (caches as unknown as { default?: EdgeCache }).default;
  return store ?? null;
}

export interface AppOptions {
  env: Env;
  store: ObjectStore | null;
  now?: () => number;
  throttle?: LoginThrottle;
  /** 不传则用运行时 caches.default；传 null 可显式关闭（本地 Node 服务器不传 ctx 时也不会写缓存）。 */
  edgeCache?: EdgeCache | null;
}

/** 内部元数据头：只写进边缘缓存副本，命中后给客户端前会剥掉。 */
const CACHE_EXPIRES_HEADER = 'X-Xy-Expires-At';
const CACHE_STATUS_HEADER = 'X-Xy-Cache';

const ID_PATTERN = '[A-Za-z0-9_-]{16,64}';
const CHUNK_ROUTE = new RegExp(`^/api/uploads/(${ID_PATTERN})/chunks/([0-9]{1,3})$`);
const MANIFEST_UPLOAD_ROUTE = new RegExp(`^/api/uploads/(${ID_PATTERN})/manifest$`);
const MANIFEST_SHARE_ROUTE = new RegExp(`^/api/shares/(${ID_PATTERN})/manifest$`);
const CHUNK_SHARE_ROUTE = new RegExp(`^/api/shares/(${ID_PATTERN})/chunks/([0-9]{1,3})$`);

function clientIp(request: Request): string {
  const cf = request.headers.get('CF-Connecting-IP');
  if (cf) return cf;
  const forwarded = request.headers.get('X-Forwarded-For');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  return 'local';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBodyBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  try {
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > maxBytes) return null;
    return new Uint8Array(buffer);
  } catch {
    return null;
  }
}

export function createApp(options: AppOptions): (request: Request, ctx?: ExecutionContextLike | null) => Promise<Response> {
  const { env, store } = options;
  const now = options.now ?? (() => Date.now());
  const throttle = options.throttle ?? new LoginThrottle();
  const ttlHours = parseTtlHours(env.LINK_TTL_HOURS);
  const edgeCache = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;

  /**
   * 公开的密文清单/分块读取：只有这里进边缘缓存，上传/认证接口绝不缓存。
   * 缓存键去掉查询串；命中还要求 now < 内部到期时间，过期即删除缓存回落 R2（会得到 410）。
   * 存进边缘的副本带公有 max-age（取剩余有效期的整秒）；返回给浏览器的响应始终 no-store。
   */
  async function serveShareObject(key: string, request: Request, ctx: ExecutionContextLike | null | undefined): Promise<Response> {
    if (!store) return errorJson('not_configured', '存储尚未配置，暂时无法读取。', 503);
    const requestUrl = new URL(request.url);
    let cacheKey: Request | null = null;
    let cache: EdgeCache | null = null;
    if (edgeCache && request.method === 'GET') {
      cache = edgeCache;
      cacheKey = new Request(`${requestUrl.origin}${requestUrl.pathname}`, { method: 'GET' });
      try {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const cachedExpires = Number(hit.headers.get(CACHE_EXPIRES_HEADER) ?? '');
          if (Number.isFinite(cachedExpires) && now() < cachedExpires) {
            const headers = new Headers(hit.headers);
            headers.set('Cache-Control', 'no-store');
            headers.delete(CACHE_EXPIRES_HEADER);
            headers.set(CACHE_STATUS_HEADER, 'HIT');
            return new Response(hit.body, { status: 200, headers });
          }
          // 缓存条目已到/过了该分享的到期时间：立刻删掉并回落存储侧，由存储元数据给出权威判断（通常 410）。
          await cache.delete(cacheKey).catch(() => {});
        }
      } catch {
        // 边缘缓存不可用（例如某些本地运行环境）不影响直读 R2；按未命中处理。
      }
    }

    let object;
    try {
      object = await store.get(key);
    } catch (err) {
      if (err instanceof StorageError) return errorJson('storage_unavailable', '存储暂时不可用，请稍后再试。', 502);
      throw err;
    }
    if (!object) return errorJson('not_found', '这一帧不存在。', 404);
    if (!Number.isFinite(object.expiresAt) || now() >= object.expiresAt) {
      await object.body?.cancel().catch(() => {});
      return errorJson('expired', '分享已过期。', 410);
    }
    if (!object.body) return errorJson('storage_unavailable', '存储暂时不可用，请稍后再试。', 502);

    const response = new Response(object.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(object.size),
        ...API_SECURITY_HEADERS,
        ...(cache ? { [CACHE_STATUS_HEADER]: 'MISS' } : {}),
      },
    });

    // 只有剩下的有效期至少 1 整秒才缓存；缓存副本的 max-age 向下取整到剩余秒数，绝不比链接活得更久。
    const remainingSeconds = Math.floor((object.expiresAt - now()) / 1000);
    if (cache && cacheKey && ctx && remainingSeconds >= 1) {
      try {
        const cacheCopy = response.clone();
        cacheCopy.headers.set('Cache-Control', `public, max-age=${remainingSeconds}, immutable`);
        cacheCopy.headers.set(CACHE_EXPIRES_HEADER, String(object.expiresAt));
        cacheCopy.headers.delete(CACHE_STATUS_HEADER);
        ctx.waitUntil(cache.put(cacheKey, cacheCopy).catch(() => {}));
      } catch {
        // 缓存写入失败不影响本次响应。
      }
    }
    return response;
  }

  return async function handle(request: Request, ctx?: ExecutionContextLike | null): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    try {
      if (!path.startsWith('/api/') && !path.startsWith('/media/')) {
        if (env.ASSETS) return env.ASSETS.fetch(request);
        return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }

      if (method === 'OPTIONS' && path.startsWith('/api/')) {
        return new Response(null, { status: 204, headers: { ...API_SECURITY_HEADERS, Allow: 'GET, POST, PUT, OPTIONS' } });
      }

      if (path.startsWith('/api/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && crossSite(request, url)) {
        return errorJson('forbidden', '跨站请求被拒绝。', 403);
      }

      /* ───────────── 公开配置 ───────────── */

      if (path === '/api/config') {
        if (method !== 'GET') return methodNotAllowed('GET');
        return json({ ttlHours });
      }

      /* ───────────── 主人认证 ───────────── */

      if (path === '/api/auth/status') {
        if (method !== 'GET') return methodNotAllowed('GET');
        const owner = readOwnerCredential(env);
        const secret = readSessionSecret(env);
        if (!owner || !secret) return errorJson('not_configured', '站点还没有完成主人密码配置。', 503);
        const authenticated = await isOwnerRequest(request, env, now());
        return json({ authenticated, kdf: kdfInfo(owner) });
      }

      if (path === '/api/auth/login') {
        if (method !== 'POST') return methodNotAllowed('POST');
        const owner = readOwnerCredential(env);
        const secret = readSessionSecret(env);
        if (!owner || !secret) return errorJson('not_configured', '站点还没有完成主人密码配置。', 503);

        const t = now();
        const ip = clientIp(request);
        if (throttle.blocked(ip, t)) {
          const retry = throttle.retryAfterSeconds(ip, t);
          return errorJson('too_many_attempts', `尝试次数过多，请 ${retry} 秒后再试。`, 429, { 'Retry-After': String(retry) });
        }

        let body: unknown;
        try {
          body = await readJsonBody(request, 512);
        } catch {
          return errorJson('bad_request', '请求格式不对。', 400);
        }
        const credential = body && typeof body === 'object' ? (body as Record<string, unknown>).credential : undefined;
        if (!verifyCredential(owner, credential)) {
          throttle.recordFailure(ip, t);
          // 固定延迟抬高在线猜测成本；真正底线是强密码与 600k 次 PBKDF2。
          await delay(300);
          return errorJson('invalid_credentials', '密码不对，再试一次。', 401);
        }
        throttle.reset(ip);
        const { token } = await createSessionToken(secret, t);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token, url.protocol === 'https:') });
      }

      /* ───────────── 上传（主人会话 + 签名授权） ───────────── */

      if (path === '/api/uploads') {
        if (method !== 'POST') return methodNotAllowed('POST');
        const secret = readSessionSecret(env);
        if (!secret) return errorJson('not_configured', '站点还没有完成服务端配置。', 503);
        if (!(await isOwnerRequest(request, env, now()))) return errorJson('unauthorized', '请先输入主人密码解锁。', 401);
        if (!store) return errorJson('not_configured', '存储尚未配置，暂时无法上传。', 503);

        let body: unknown;
        try {
          body = await readJsonBody(request, 512);
        } catch {
          return errorJson('bad_request', '请求格式不对。', 400);
        }
        const chunkCount = body && typeof body === 'object' ? (body as Record<string, unknown>).chunkCount : undefined;
        if (typeof chunkCount !== 'number' || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_CHUNKS) {
          return errorJson('invalid_chunk_count', '文件分块数量无效。', 400);
        }

        const t = now();
        const id = toBase64Url(randomBytes(16));
        const expiresAt = t + ttlHours * 60 * 60 * 1000;
        const grant = await createUploadGrant(secret, id, expiresAt, chunkCount);
        return json({
          id,
          expiresAt,
          ttlHours,
          grant,
          chunkSize: CHUNK_SIZE,
          maxChunkCipherBytes: CHUNK_CIPHERTEXT_MAX,
        });
      }

      const chunkUpload = CHUNK_ROUTE.exec(path);
      if (chunkUpload) {
        if (method !== 'PUT') return methodNotAllowed('PUT');
        const secret = readSessionSecret(env);
        if (!secret) return errorJson('not_configured', '站点还没有完成服务端配置。', 503);
        const t = now();
        if (!(await isOwnerRequest(request, env, t))) return errorJson('unauthorized', '请先输入主人密码解锁。', 401);
        if (!store) return errorJson('not_configured', '存储尚未配置，暂时无法上传。', 503);

        const id = chunkUpload[1]!;
        const index = Number(chunkUpload[2]);
        const grant = await verifyUploadGrant(secret, id, request.headers.get('X-Xy-Grant'), t);
        if (!grant) return errorJson('invalid_grant', '上传授权无效或已过期，请重新选择文件。', 403);
        if (!Number.isInteger(index) || index < 0 || index >= grant.chunkCount) {
          return errorJson('invalid_chunk_index', '分块序号超出范围。', 400);
        }

        const lengthRaw = request.headers.get('Content-Length');
        if (lengthRaw === null || !/^\d+$/.test(lengthRaw)) return errorJson('length_required', '缺少 Content-Length。', 411);
        const length = Number(lengthRaw);
        const isLast = index === grant.chunkCount - 1;
        const sizeOk = isLast
          ? length > GCM_TAG_BYTES && length <= CHUNK_CIPHERTEXT_MAX
          : length === CHUNK_CIPHERTEXT_MAX;
        if (!sizeOk) return errorJson('invalid_chunk_size', '分块大小不符合格式要求。', 400);

        const bytes = await readBodyBytes(request, CHUNK_CIPHERTEXT_MAX);
        if (!bytes || bytes.byteLength !== length) return errorJson('bad_request', '上传内容不完整。', 400);

        await store.put(`shares/${id}/chunks/${index}`, bytes, { 'expires-at': String(grant.expiresAt) });
        return new Response(null, { status: 204, headers: API_SECURITY_HEADERS });
      }

      const manifestUpload = MANIFEST_UPLOAD_ROUTE.exec(path);
      if (manifestUpload) {
        if (method !== 'PUT') return methodNotAllowed('PUT');
        const secret = readSessionSecret(env);
        if (!secret) return errorJson('not_configured', '站点还没有完成服务端配置。', 503);
        const t = now();
        if (!(await isOwnerRequest(request, env, t))) return errorJson('unauthorized', '请先输入主人密码解锁。', 401);
        if (!store) return errorJson('not_configured', '存储尚未配置，暂时无法上传。', 503);

        const id = manifestUpload[1]!;
        const grant = await verifyUploadGrant(secret, id, request.headers.get('X-Xy-Grant'), t);
        if (!grant) return errorJson('invalid_grant', '上传授权无效或已过期，请重新选择文件。', 403);

        const lengthRaw = request.headers.get('Content-Length');
        if (lengthRaw === null || !/^\d+$/.test(lengthRaw)) return errorJson('length_required', '缺少 Content-Length。', 411);
        const length = Number(lengthRaw);
        if (length <= GCM_TAG_BYTES || length > MANIFEST_CIPHERTEXT_MAX) {
          return errorJson('invalid_manifest_size', '加密清单大小不符合格式要求。', 400);
        }

        const bytes = await readBodyBytes(request, MANIFEST_CIPHERTEXT_MAX);
        if (!bytes || bytes.byteLength !== length) return errorJson('bad_request', '上传内容不完整。', 400);

        await store.put(`shares/${id}/manifest`, bytes, { 'expires-at': String(grant.expiresAt) });
        return new Response(null, { status: 204, headers: API_SECURITY_HEADERS });
      }

      /* ───────────── 查看（公开，靠链接里的密钥解密） ───────────── */

      const shareManifest = MANIFEST_SHARE_ROUTE.exec(path);
      if (shareManifest) {
        if (method !== 'GET') return methodNotAllowed('GET');
        return await serveShareObject(`shares/${shareManifest[1]!}/manifest`, request, ctx);
      }

      const shareChunk = CHUNK_SHARE_ROUTE.exec(path);
      if (shareChunk) {
        if (method !== 'GET') return methodNotAllowed('GET');
        const index = Number(shareChunk[2]);
        if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNKS) {
          return errorJson('not_found', '这一帧不存在。', 404);
        }
        return await serveShareObject(`shares/${shareChunk[1]!}/chunks/${index}`, request, ctx);
      }

      if (path.startsWith('/api/')) return errorJson('not_found', '接口不存在。', 404);
      // /media/:id 只有被同源 Service Worker 接管时才会由它响应；走到这里说明没有注册成功。
      return errorJson('not_found', '短片的流式播放需要页面内的 Service Worker 接管。', 404);
    } catch (err) {
      if (err instanceof StorageError) return errorJson('storage_unavailable', '存储暂时不可用，请稍后再试。', 502);
      console.error('xy worker error', err);
      return errorJson('internal_error', '服务器内部错误。', 500);
    }
  };
}
