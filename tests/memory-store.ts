import type { ObjectStore, StoredObject } from '../worker/env';

interface Entry {
  bytes: Uint8Array;
  metadata: Record<string, string>;
}

/** 测试用内存对象存储。 */
export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Entry>();

  async put(key: string, body: Uint8Array, metadata: Record<string, string>): Promise<void> {
    this.objects.set(key, { bytes: new Uint8Array(body), metadata: { ...metadata } });
  }

  async get(key: string): Promise<StoredObject | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const expiresAt = Number(entry.metadata['expires-at']);
    const stream = new Blob([new Uint8Array(entry.bytes)]).stream() as ReadableStream<Uint8Array>;
    return { body: stream, size: entry.bytes.byteLength, expiresAt };
  }
}
