import { describe, expect, it } from 'vitest';
import { createApp, type EdgeCache, type ExecutionContextLike } from '../worker/app';
import type { Env } from '../worker/env';
import { createSessionToken } from '../worker/auth';
import { MemoryStore } from './memory-store';
import { CHUNK_CIPHERTEXT_MAX, SESSION_COOKIE } from '../src/shared/format';

const ORIGIN = 'http://localhost';
const SECRET = 'cache-test-session-secret-0123456789-abcdefghijklmnopqrstuvwxyz';

class MemoryEdgeCache implements EdgeCache {
  readonly entries = new Map<string, { status: number; headers: Headers; body: Uint8Array }>();

  async match(request: Request): Promise<Response | undefined> {
    const entry = this.entries.get(request.url);
    if (!entry) return undefined;
    return new Response(entry.body, { status: entry.status, headers: new Headers(entry.headers) });
  }

  async put(request: Request, response: Response): Promise<void> {
    const body = new Uint8Array(await response.arrayBuffer());
    this.entries.set(request.url, { status: response.status, headers: new Headers(response.headers), body });
  }

  async delete(request: Request): Promise<boolean> {
    return this.entries.delete(request.url);
  }
}

class FakeCtx implements ExecutionContextLike {
  readonly pending: Promise<unknown>[] = [];
  waitUntil(promise: Promise<unknown>): void { this.pending.push(promise); }
  async settle(): Promise<void> { await Promise.all(this.pending.splice(0)); }
}

async function setup(ttlHours = '1') {
  const store = new MemoryStore();
  const edgeCache = new MemoryEdgeCache();
  const ctx = new FakeCtx();
  let now = 1_800_000_000_000;
  const env: Env = { SESSION_SECRET: SECRET, LINK_TTL_HOURS: ttlHours };
  const app = createApp({ env, store, now: () => now, edgeCache });
  const { token } = await createSessionToken(SECRET, now);
  const cookie = `${SESSION_COOKIE}=${token}`;

  const init = await app(new Request(`${ORIGIN}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ chunkCount: 2 }),
  }), ctx);
  const data = await init.json() as { id: string; grant: string; expiresAt: number };
  const chunk0 = new Uint8Array(CHUNK_CIPHERTEXT_MAX).fill(3);
  const chunk1 = new Uint8Array(40).fill(4);
  const manifest = new Uint8Array(120).fill(9);
  for (const [i, body] of [[0, chunk0], [1, chunk1]] as const) {
    const res = await app(new Request(`${ORIGIN}/api/uploads/${data.id}/chunks/${i}`, {
      method: 'PUT',
      headers: { Cookie: cookie, Origin: ORIGIN, 'X-Xy-Grant': data.grant, 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.byteLength) },
      body,
    }), ctx);
    expect(res.status).toBe(204);
  }
  const mres = await app(new Request(`${ORIGIN}/api/uploads/${data.id}/manifest`, {
    method: 'PUT',
    headers: { Cookie: cookie, Origin: ORIGIN, 'X-Xy-Grant': data.grant, 'Content-Type': 'application/octet-stream', 'Content-Length': String(manifest.byteLength) },
    body: manifest,
  }), ctx);
  expect(mres.status).toBe(204);
  await ctx.settle();
  return { app, ctx, edgeCache, store, data, chunk0, manifest, getNow: () => now, advance: (ms: number) => { now += ms; } };
}

async function get(app: ReturnType<typeof createApp>, path: string, ctx: FakeCtx) {
  return app(new Request(`${ORIGIN}${path}`, { headers: { Origin: ORIGIN } }), ctx);
}

describe('密文清单/分块的边缘缓存', () => {
  it('上传与认证接口不写缓存；首次读密文为 MISS 并写入边缘缓存', async () => {
    const h = await setup();
    expect(h.edgeCache.entries.size).toBe(0);

    const first = await get(h.app, `/api/shares/${h.data.id}/manifest`, h.ctx);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-xy-cache')).toBe('MISS');
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(await first.arrayBuffer()).toEqual(h.manifest.buffer);
    await h.ctx.settle();

    const url = `${ORIGIN}/api/shares/${h.data.id}/manifest`;
    const stored = h.edgeCache.entries.get(url);
    expect(stored).toBeTruthy();
    expect(stored!.headers.get('cache-control')).toBe('public, max-age=3600, immutable');
    expect(stored!.headers.get('x-xy-expires-at')).toBe(String(h.data.expiresAt));
    expect(stored!.headers.get('x-xy-cache')).toBeNull();
  });

  it('重复读取命中缓存：不访问对象存储也能返回同一密文，并对浏览器保持 no-store', async () => {
    const h = await setup();
    const path = `/api/shares/${h.data.id}/chunks/0`;
    const miss = await get(h.app, path, h.ctx);
    expect(miss.headers.get('x-xy-cache')).toBe('MISS');
    expect((await miss.arrayBuffer()).byteLength).toBe(CHUNK_CIPHERTEXT_MAX);
    await h.ctx.settle();

    const storeGet = h.store.get.bind(h.store);
    let storeReads = 0;
    h.store.get = async (key) => { storeReads += 1; return storeGet(key); };

    const hit = await get(h.app, path, h.ctx);
    expect(hit.status).toBe(200);
    expect(hit.headers.get('x-xy-cache')).toBe('HIT');
    expect(hit.headers.get('cache-control')).toBe('no-store');
    expect(hit.headers.get('x-xy-expires-at')).toBeNull();
    expect(hit.headers.get('content-length')).toBe(String(CHUNK_CIPHERTEXT_MAX));
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(h.chunk0);
    expect(storeReads).toBe(0);

    // 查询串不参与缓存键：同一个密文分块不会因 ?v=… 被重复回源。
    const hitWithQuery = await get(h.app, `${path}?v=whatever`, h.ctx);
    expect(hitWithQuery.headers.get('x-xy-cache')).toBe('HIT');
    expect(storeReads).toBe(0);
  });

  it('缓存条目跨过链接到期时刻后不得再命中：删除缓存并回落存储得到 410', async () => {
    const h = await setup();
    const path = `/api/shares/${h.data.id}/chunks/1`;
    expect((await get(h.app, path, h.ctx)).status).toBe(200);
    await h.ctx.settle();
    expect(h.edgeCache.entries.has(`${ORIGIN}${path}`)).toBe(true);

    const storeGet = h.store.get.bind(h.store);
    let storeReads = 0;
    h.store.get = async (key) => { storeReads += 1; return storeGet(key); };

    // 到期前 1 毫秒仍命中
    h.advance(3600 * 1000 - 1);
    expect((await get(h.app, path, h.ctx)).headers.get('x-xy-cache')).toBe('HIT');
    expect(storeReads).toBe(0);

    // 到点：缓存条目即使仍存在也不能返回，回源后由元数据拒绝
    h.advance(1);
    const expired = await get(h.app, path, h.ctx);
    expect(expired.status).toBe(410);
    expect(expired.headers.get('x-xy-cache')).toBeNull();
    expect(storeReads).toBe(1);
    expect(h.edgeCache.entries.has(`${ORIGIN}${path}`)).toBe(false);

    const manifestExpired = await get(h.app, `/api/shares/${h.data.id}/manifest`, h.ctx);
    expect(manifestExpired.status).toBe(410);
  });

  it('剩余有效期不足 1 整秒时不写缓存；没有 ctx 时也不写', async () => {
    const h = await setup();
    h.advance(3600 * 1000 - 500);
    const almost = await get(h.app, `/api/shares/${h.data.id}/manifest`, h.ctx);
    expect(almost.status).toBe(200);
    await h.ctx.settle();
    expect(h.edgeCache.entries.size).toBe(0);

    const h2 = await setup();
    const first = await h2.app(new Request(`${ORIGIN}/api/shares/${h2.data.id}/manifest`), undefined);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-xy-cache')).toBe('MISS');
    await h2.ctx.settle();
    expect(h2.edgeCache.entries.size).toBe(0);
  });
});
