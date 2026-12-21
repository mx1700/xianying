import { describe, expect, it } from 'vitest';
import { R2Store } from '../worker/storage';
import type { R2BucketLike, R2ObjectBodyLike } from '../worker/env';
import { StorageError } from '../worker/env';

class FakeR2 implements R2BucketLike {
  readonly objects = new Map<string, { bytes: Uint8Array; metadata: Record<string, string> }>();
  failNextGet = false;

  async put(key: string, value: Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<void> {
    this.objects.set(key, { bytes: new Uint8Array(value), metadata: { ...(options?.customMetadata ?? {}) } });
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    if (this.failNextGet) {
      this.failNextGet = false;
      throw new Error('r2 unavailable');
    }
    const entry = this.objects.get(key);
    if (!entry) return null;
    return {
      body: new Blob([new Uint8Array(entry.bytes)]).stream() as unknown as ReadableStream<Uint8Array>,
      size: entry.bytes.byteLength,
      customMetadata: { ...entry.metadata },
    };
  }
}

describe('R2Store', () => {
  it('按 key 写入与读取，并保留到期时间等自定义元数据', async () => {
    const bucket = new FakeR2();
    const store = new R2Store(bucket);
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    await store.put('shares/abc/chunks/0', bytes, { 'expires-at': '1900000000000' });
    expect(bucket.objects.get('shares/abc/chunks/0')?.metadata['expires-at']).toBe('1900000000000');

    const object = await store.get('shares/abc/chunks/0');
    expect(object).not.toBeNull();
    expect(object!.size).toBe(5);
    expect(object!.expiresAt).toBe(1900000000000);
    const read = new Uint8Array(await new Response(object!.body).arrayBuffer());
    expect(Array.from(read)).toEqual([1, 2, 3, 4, 5]);
  });

  it('不存在的对象返回 null；缺少或非法到期元数据时 expiresAt 为 NaN（调用方失败关闭）', async () => {
    const bucket = new FakeR2();
    const store = new R2Store(bucket);
    expect(await store.get('shares/missing/manifest')).toBeNull();
    await bucket.put('shares/no-expiry/manifest', new Uint8Array(20));
    expect((await store.get('shares/no-expiry/manifest'))!.expiresAt).toBeNaN();
    await bucket.put('shares/bad-expiry/manifest', new Uint8Array(20), { customMetadata: { 'expires-at': 'tomorrow' } });
    expect((await store.get('shares/bad-expiry/manifest'))!.expiresAt).toBeNaN();
  });

  it('R2 读取异常包装成 StorageError（由 Worker 映射为 502）', async () => {
    const bucket = new FakeR2();
    const store = new R2Store(bucket);
    bucket.failNextGet = true;
    await expect(store.get('shares/x/manifest')).rejects.toBeInstanceOf(StorageError);
  });
});
