import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { createApp } from '../worker/app';
import type { Env, ObjectStore } from '../worker/env';
import { LoginThrottle } from '../worker/auth';
import { MemoryStore } from './memory-store';
import {
  CHUNK_CIPHERTEXT_MAX,
  SESSION_COOKIE,
} from '../src/shared/format';

const ORIGIN = 'http://localhost';
const PASSWORD = 'correct horse battery staple';
const ITERATIONS = 100_000;
const SALT_BYTES = crypto.randomBytes(16);
const SALT = SALT_BYTES.toString('base64url');
const HASH = crypto.pbkdf2Sync(PASSWORD, SALT_BYTES, ITERATIONS, 32, 'sha256').toString('base64url');
const CREDENTIAL = `pbkdf2-sha256$${ITERATIONS}$${SALT}$${HASH}`;
const BROWSER_CREDENTIAL = crypto.pbkdf2Sync(PASSWORD, SALT_BYTES, ITERATIONS, 32, 'sha256').toString('base64url');
const SECRET = 'test-session-secret-0123456789-abcdefghijklmnopqrstuvwxyz';

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    OWNER_CREDENTIAL: CREDENTIAL,
    SESSION_SECRET: SECRET,
    LINK_TTL_HOURS: '168',
    ...overrides,
  };
}

function makeHarness(overrides: Partial<Env> = {}, throttle = new LoginThrottle(10, 15 * 60 * 1000), store: ObjectStore = new MemoryStore()) {
  let now = 1_800_000_000_000;
  const env = baseEnv(overrides);
  const app = createApp({ env, store, now: () => now, throttle });
  return {
    env,
    app,
    store,
    now: () => now,
    advance: (ms: number) => { now += ms; },
  };
}

function postLogin(app: ReturnType<typeof createApp>, credential: string, ip = '203.0.113.7', url = `${ORIGIN}/api/auth/login`) {
  return app(new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(url).origin, 'CF-Connecting-IP': ip },
    body: JSON.stringify({ credential }),
  }));
}

async function loginCookie(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await postLogin(app, BROWSER_CREDENTIAL);
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie');
  expect(cookie).toBeTruthy();
  return cookie!.split(';')[0]!;
}

interface RequestOpts {
  cookie?: string;
  grant?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  ip?: string;
}

function call(app: ReturnType<typeof createApp>, path: string, method: string, opts: RequestOpts = {}) {
  const headers = new Headers(opts.headers);
  headers.set('Origin', ORIGIN);
  if (opts.cookie) headers.set('Cookie', opts.cookie);
  if (opts.grant) headers.set('X-Xy-Grant', opts.grant);
  if (opts.ip) headers.set('CF-Connecting-IP', opts.ip);
  if (opts.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return app(new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : (typeof opts.body === 'string' ? opts.body : opts.body as unknown as BodyInit),
  }));
}

async function initUpload(app: ReturnType<typeof createApp>, cookie: string, chunkCount: number) {
  const res = await call(app, '/api/uploads', 'POST', { cookie, body: JSON.stringify({ chunkCount }) });
  return { res, data: res.ok ? await res.json() as { id: string; grant: string; expiresAt: number; ttlHours: number } : null };
}

async function putChunk(app: ReturnType<typeof createApp>, cookie: string, id: string, grant: string, index: number, body: Uint8Array, extraHeaders: Record<string, string> = {}) {
  return call(app, `/api/uploads/${id}/chunks/${index}`, 'PUT', {
    cookie,
    grant,
    body,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.byteLength), ...extraHeaders },
  });
}

async function putManifest(app: ReturnType<typeof createApp>, cookie: string, id: string, grant: string, body: Uint8Array) {
  return call(app, `/api/uploads/${id}/manifest`, 'PUT', {
    cookie,
    grant,
    body,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.byteLength) },
  });
}

const LAST = 111;
const MANIFEST_CIPHER = new Uint8Array(220).fill(9);
const FULL_CHUNK = new Uint8Array(CHUNK_CIPHERTEXT_MAX).fill(1);

async function uploadThreeChunkShare(h: ReturnType<typeof makeHarness>, cookie: string) {
  const { res: initRes, data } = await initUpload(h.app, cookie, 3);
  expect(initRes.status).toBe(200);
  expect(data).toBeTruthy();
  const { id, grant } = data!;
  expect((await putChunk(h.app, cookie, id, grant, 0, FULL_CHUNK)).status).toBe(204);
  expect((await putChunk(h.app, cookie, id, grant, 1, FULL_CHUNK)).status).toBe(204);
  expect((await putChunk(h.app, cookie, id, grant, 2, new Uint8Array(LAST).fill(2))).status).toBe(204);
  expect((await putManifest(h.app, cookie, id, grant, MANIFEST_CIPHER)).status).toBe(204);
  return { id, grant, expiresAt: data!.expiresAt };
}

describe('公开配置与认证状态', () => {
  it('默认与可配置的有效期', async () => {
    const h = makeHarness();
    const res = await call(h.app, '/api/config', 'GET', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ttlHours: 168 });

    const custom = makeHarness({ LINK_TTL_HOURS: '36' });
    expect(await (await call(custom.app, '/api/config', 'GET', {})).json()).toEqual({ ttlHours: 36 });
    const invalid = makeHarness({ LINK_TTL_HOURS: '0' });
    expect(await (await call(invalid.app, '/api/config', 'GET', {})).json()).toEqual({ ttlHours: 1 });
    const broken = makeHarness({ LINK_TTL_HOURS: 'abc' });
    expect(await (await call(broken.app, '/api/config', 'GET', {})).json()).toEqual({ ttlHours: 168 });
  });

  it('未登录时返回 KDF 参数，不泄露密码凭据', async () => {
    const h = makeHarness();
    const res = await call(h.app, '/api/auth/status', 'GET', {});
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = await res.json() as { authenticated: boolean; kdf: { iterations: number; salt: string; hash: string } };
    expect(data.authenticated).toBe(false);
    expect(data.kdf).toMatchObject({ algorithm: 'PBKDF2-SHA-256', hash: 'SHA-256', iterations: ITERATIONS, salt: SALT });
    expect(JSON.stringify(data)).not.toContain(HASH);
  });

  it('未配置主人凭据或会话密钥时明确返回 503', async () => {
    const noOwner = makeHarness({ OWNER_CREDENTIAL: undefined });
    expect((await call(noOwner.app, '/api/auth/status', 'GET', {})).status).toBe(503);
    expect((await postLogin(noOwner.app, BROWSER_CREDENTIAL)).status).toBe(503);

    const badSecret = makeHarness({ SESSION_SECRET: 'short' });
    expect((await call(badSecret.app, '/api/auth/status', 'GET', {})).status).toBe(503);
    expect((await postLogin(badSecret.app, BROWSER_CREDENTIAL)).status).toBe(503);
  });
});

describe('主人登录与会话', () => {
  it('正确凭据设置 HttpOnly / SameSite=Strict 会话 Cookie，随后状态为已登录', async () => {
    const h = makeHarness();
    const res = await postLogin(h.app, BROWSER_CREDENTIAL);
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toContain(`${SESSION_COOKIE}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Max-Age=604800');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toContain('Secure'); // HTTP（仅本地）

    const cookie = setCookie.split(';')[0]!;
    const status = await call(h.app, '/api/auth/status', 'GET', { cookie });
    expect((await status.json() as { authenticated: boolean }).authenticated).toBe(true);
    expect((res.headers.get('set-cookie') ?? '')).not.toContain(BROWSER_CREDENTIAL);
  });

  it('HTTPS 下会话 Cookie 带 Secure；7 天后失效；篡改签名无效', async () => {
    const h = makeHarness();
    const httpsRes = await postLogin(h.app, BROWSER_CREDENTIAL, '203.0.113.8', 'https://localhost/api/auth/login');
    const setCookie = httpsRes.headers.get('set-cookie')!;
    expect(setCookie).toContain('Secure');
    const cookie = setCookie.split(';')[0]!;

    expect((await call(h.app, '/api/auth/status', 'GET', { cookie })).status).toBe(200);
    const tampered = cookie.slice(0, -2) + (cookie.endsWith('AA') ? 'BB' : 'AA');
    const badStatus = await call(h.app, '/api/auth/status', 'GET', { cookie: tampered });
    expect((await badStatus.json() as { authenticated: boolean }).authenticated).toBe(false);

    h.advance(7 * 24 * 60 * 60 * 1000 + 1000);
    expect((await call(h.app, '/api/auth/status', 'GET', { cookie })).status).toBe(200);
    expect(((await (await call(h.app, '/api/auth/status', 'GET', { cookie })).json()) as { authenticated: boolean }).authenticated).toBe(false);
  });

  it('错误密码返回 401；同一 IP 连续失败触发 429；跨站登录被拒绝', async () => {
    const throttle = new LoginThrottle(2, 60_000);
    const h = makeHarness({}, throttle);
    const wrong = crypto.pbkdf2Sync('wrong password', SALT_BYTES, ITERATIONS, 32, 'sha256').toString('base64url');
    expect((await postLogin(h.app, wrong, '198.51.100.1')).status).toBe(401);
    expect((await postLogin(h.app, wrong, '198.51.100.1')).status).toBe(401);
    const blocked = await postLogin(h.app, BROWSER_CREDENTIAL, '198.51.100.1');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    // 另一个来源 IP 不受影响
    expect((await postLogin(h.app, BROWSER_CREDENTIAL, '198.51.100.2')).status).toBe(200);

    const evil = h.app(new Request(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'CF-Connecting-IP': '198.51.100.3' },
      body: JSON.stringify({ credential: BROWSER_CREDENTIAL }),
    }));
    expect((await evil).status).toBe(403);
    expect((await postLogin(h.app, 'not-a-valid-credential', '198.51.100.4')).status).toBe(401);
  });
});

describe('上传、取回与到期', () => {
  it('未登录不能初始化或上传', async () => {
    const h = makeHarness();
    expect((await initUpload(h.app, '', 1)).res.status).toBe(401);
    const fakeCookie = `${SESSION_COOKIE}=v1.9999999999999.aaaaaaaaaaaaaaaaaaaaaaaa.${'A'.repeat(43)}`;
    expect((await initUpload(h.app, fakeCookie, 1)).res.status).toBe(401);
    expect((await putChunk(h.app, '', 'AbCdEfGhIjKlMnOpQrStUv', 'x', 0, FULL_CHUNK)).status).toBe(401);
  });

  it('按块上传后可按块与清单取回；响应头正确', async () => {
    const h = makeHarness({ LINK_TTL_HOURS: '36' });
    const cookie = await loginCookie(h.app);
    const { res, data } = await initUpload(h.app, cookie, 3);
    expect(res.status).toBe(200);
    expect(data!.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(data!.ttlHours).toBe(36);
    expect(data!.expiresAt).toBe(h.now() + 36 * 3600 * 1000);

    expect((await putChunk(h.app, cookie, data!.id, data!.grant, 0, FULL_CHUNK)).status).toBe(204);
    expect((await putManifest(h.app, cookie, data!.id, data!.grant, MANIFEST_CIPHER)).status).toBe(204);

    const manifestRes = await call(h.app, `/api/shares/${data!.id}/manifest`, 'GET', {});
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(manifestRes.headers.get('content-length')).toBe(String(MANIFEST_CIPHER.byteLength));
    expect(manifestRes.headers.get('cache-control')).toBe('no-store');
    expect(manifestRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await manifestRes.arrayBuffer()).byteLength).toBe(MANIFEST_CIPHER.byteLength);

    const chunkRes = await call(h.app, `/api/shares/${data!.id}/chunks/0`, 'GET', {});
    expect(chunkRes.status).toBe(200);
    expect(chunkRes.headers.get('content-length')).toBe(String(FULL_CHUNK.byteLength));
    expect(new Uint8Array(await chunkRes.arrayBuffer()).byteLength).toBe(FULL_CHUNK.byteLength);

    expect((await call(h.app, `/api/shares/${data!.id}/chunks/1`, 'GET', {})).status).toBe(404); // 尚未上传
    expect((await call(h.app, `/api/shares/${data!.id}/chunks/2`, 'GET', {})).status).toBe(404);
    expect((await call(h.app, `/api/shares/${data!.id}/chunks/3`, 'GET', {})).status).toBe(404);
    expect((await call(h.app, `/api/shares/${'A'.repeat(22)}/manifest`, 'GET', {})).status).toBe(404);
    expect((await call(h.app, '/api/shares/not-a-valid-id/manifest', 'GET', {})).status).toBe(404);
  });

  it('到期前可读，到期时刻起返回 410；已存对象元数据缺失时失败关闭', async () => {
    const h = makeHarness({ LINK_TTL_HOURS: '1' });
    const cookie = await loginCookie(h.app);
    const { id } = await uploadThreeChunkShare(h, cookie);

    h.advance(3600 * 1000 - 1);
    expect((await call(h.app, `/api/shares/${id}/manifest`, 'GET', {})).status).toBe(200);
    h.advance(1);
    const expired = await call(h.app, `/api/shares/${id}/manifest`, 'GET', {});
    expect(expired.status).toBe(410);
    const expiredChunk = await call(h.app, `/api/shares/${id}/chunks/0`, 'GET', {});
    expect(expiredChunk.status).toBe(410);

    const h2 = makeHarness();
    const cookie2 = await loginCookie(h2.app);
    const { id: id2 } = await uploadThreeChunkShare(h2, cookie2);
    const mem = h2.store as unknown as { objects: Map<string, { metadata: Record<string, string> }> };
    delete mem.objects.get(`shares/${id2}/manifest`)!.metadata['expires-at'];
    expect((await call(h2.app, `/api/shares/${id2}/manifest`, 'GET', {})).status).toBe(410);
  });

  it('上传授权绑定分享 ID、块数与到期时间，并需要主人会话', async () => {
    const h = makeHarness({ LINK_TTL_HOURS: '1' });
    const cookie = await loginCookie(h.app);
    const { data } = await initUpload(h.app, cookie, 2);
    expect(data).toBeTruthy();
    const { id, grant } = data!;

    expect((await putChunk(h.app, '', id, grant, 0, FULL_CHUNK)).status).toBe(401);
    expect((await putChunk(h.app, cookie, 'OtherShareId0123456789', grant, 0, FULL_CHUNK)).status).toBe(403);
    expect((await putChunk(h.app, cookie, id, grant.slice(0, -1) + (grant.endsWith('A') ? 'B' : 'A'), 0, FULL_CHUNK)).status).toBe(403);
    expect((await putChunk(h.app, cookie, id, '', 0, FULL_CHUNK)).status).toBe(403);

    expect((await putChunk(h.app, cookie, id, grant, 2, FULL_CHUNK)).status).toBe(400);
    expect((await putChunk(h.app, cookie, id, grant, 0, new Uint8Array(FULL_CHUNK.byteLength - 1))).status).toBe(400);
    expect((await putChunk(h.app, cookie, id, grant, 1, new Uint8Array(16))).status).toBe(400); // 最后一块必须 > 16 字节
    expect((await putChunk(h.app, cookie, id, grant, 1, new Uint8Array(FULL_CHUNK.byteLength + 1))).status).toBe(400);

    expect((await putManifest(h.app, cookie, id, grant, new Uint8Array(16))).status).toBe(400);
    expect((await putManifest(h.app, cookie, id, grant, new Uint8Array(9000))).status).toBe(400);
    expect((await putChunk(h.app, cookie, id, grant, 0, FULL_CHUNK)).status).toBe(204);
    expect((await putManifest(h.app, cookie, id, grant, MANIFEST_CIPHER)).status).toBe(204);

    // 分享到期后授权失效（会话仍在 7 天有效期内，所以这里是授权失败而不是未登录）
    h.advance(3600 * 1000 + 1);
    const late = await putChunk(h.app, cookie, id, grant, 1, new Uint8Array(17));
    expect(late.status).toBe(403);
    expect(late.headers.get('cache-control')).toBe('no-store');
  });

  it('初始化拒绝非法块数；跨站状态变更请求被拒绝', async () => {
    const h = makeHarness();
    const cookie = await loginCookie(h.app);
    for (const bad of [0, -1, 101, 1.5, '3', null]) {
      const res = await call(h.app, '/api/uploads', 'POST', { cookie, body: JSON.stringify({ chunkCount: bad }) });
      expect(res.status).toBe(400);
    }
    const crossOrigin = await h.app(new Request(`${ORIGIN}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' },
      body: JSON.stringify({ chunkCount: 1 }),
    }));
    expect(crossOrigin.status).toBe(403);
    const crossSite = await h.app(new Request(`${ORIGIN}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ chunkCount: 1 }),
    }));
    expect(crossSite.status).toBe(403);
  });

  it('未配置存储时上传与读取明确返回 503', async () => {
    // createApp 接受 store: null 表示未配置
    const env = baseEnv();
    const app = createApp({ env, store: null, now: () => 1_800_000_000_000 });
    const res = await app(new Request(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.9' },
      body: JSON.stringify({ credential: BROWSER_CREDENTIAL }),
    }));
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    expect((await app(new Request(`${ORIGIN}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Cookie: cookie },
      body: JSON.stringify({ chunkCount: 1 }),
    }))).status).toBe(503);
    expect((await app(new Request(`${ORIGIN}/api/shares/AbCdEfGhIjKlMnOpQrStUv/manifest`, { headers: { Origin: ORIGIN } }))).status).toBe(503);
  });
});

describe('路由与 HTTP 细节', () => {
  it('错误方法返回 405，未知 API 返回 404，/media 未被 SW 接管时返回 404', async () => {
    const h = makeHarness();
    const cookie = await loginCookie(h.app);
    const { id } = await uploadThreeChunkShare(h, cookie);
    const m = await call(h.app, `/api/shares/${id}/manifest`, 'POST', { cookie });
    expect(m.status).toBe(405);
    expect(m.headers.get('allow')).toBe('GET');
    expect((await call(h.app, '/api/nope', 'GET', {})).status).toBe(404);
    expect((await call(h.app, `/media/${id}`, 'GET', {})).status).toBe(404);
    expect((await call(h.app, '/api/auth/login', 'GET', {})).status).toBe(405);
    const opt = await call(h.app, '/api/uploads', 'OPTIONS', {});
    expect(opt.status).toBe(204);
  });
});
