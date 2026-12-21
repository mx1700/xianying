/** 本地开发/端到端测试用的文件系统对象存储；实现与 R2Store 相同的 ObjectStore 接口。生产不会用到。 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ObjectStore, StoredObject } from '../worker/env';

export class FileStore implements ObjectStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private paths(key: string): { data: string; meta: string } {
    if (!/^[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..')) throw new Error('invalid object key');
    const data = path.resolve(this.root, key);
    if (!data.startsWith(this.root + path.sep)) throw new Error('object key escapes store root');
    return { data, meta: `${data}.meta.json` };
  }

  async put(key: string, body: Uint8Array, metadata: Record<string, string>): Promise<void> {
    const { data, meta } = this.paths(key);
    await fs.mkdir(path.dirname(data), { recursive: true });
    const expiresAt = Number(metadata['expires-at']);
    if (!Number.isFinite(expiresAt)) throw new Error('missing expires-at metadata');
    // 先写临时文件再重命名，避免进程中断留下半截对象。
    const tmp = `${data}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, body);
    await fs.rename(tmp, data);
    await fs.writeFile(meta, JSON.stringify({ expiresAt, size: body.byteLength }), 'utf8');
  }

  async get(key: string): Promise<StoredObject | null> {
    const { data, meta } = this.paths(key);
    try {
      const [bytes, metaText] = await Promise.all([fs.readFile(data), fs.readFile(meta, 'utf8')]);
      const info = JSON.parse(metaText) as { expiresAt?: unknown };
      const expiresAt = typeof info.expiresAt === 'number' ? info.expiresAt : Number.NaN;
      return {
        body: new Blob([new Uint8Array(bytes)]).stream() as ReadableStream<Uint8Array>,
        size: bytes.byteLength,
        expiresAt,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}
