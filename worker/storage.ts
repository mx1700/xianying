/** Cloudflare R2 对象存储实现（通过 Worker 的 R2 绑定，不需要 S3 凭据或浏览器 CORS）。 */

import type { Env, ObjectStore, R2BucketLike, StoredObject } from './env';
import { StorageError } from './env';

export class R2Store implements ObjectStore {
  private readonly bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.bucket = bucket;
  }

  async put(key: string, body: Uint8Array, metadata: Record<string, string>): Promise<void> {
    try {
      await this.bucket.put(key, body, { customMetadata: { ...metadata } });
    } catch (err) {
      throw new StorageError(`R2 PUT failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }

  async get(key: string): Promise<StoredObject | null> {
    let object;
    try {
      object = await this.bucket.get(key);
    } catch (err) {
      throw new StorageError(`R2 GET failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
    if (!object) return null;

    const expiresRaw = object.customMetadata?.['expires-at'] ?? '';
    const expiresAt = /^\d{10,16}$/.test(expiresRaw) ? Number(expiresRaw) : Number.NaN;
    const size = typeof object.size === 'number' && Number.isFinite(object.size) ? object.size : 0;
    return { body: object.body ?? null, size, expiresAt };
  }
}

export function createStore(env: Env): ObjectStore | null {
  return env.MEDIA ? new R2Store(env.MEDIA) : null;
}
