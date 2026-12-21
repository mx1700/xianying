/** 页面侧的完整解密：图片查看（≤20MB）与「下载原片」。播放/拖动不会调用这里。 */

import {
  CIPHER_CACHE_NAME,
  MAX_CHUNKS,
  chunkApiPath,
  type EncryptedManifest,
} from '../shared/format';
import { decryptChunk, decryptManifest, expectedCiphertextLength, importFileKey } from './crypto-core';
import { fetchShareChunkCipher, fetchShareManifestCipher } from './api';

export class DecryptionError extends Error {
  constructor(message = '解密失败') {
    super(message);
    this.name = 'DecryptionError';
  }
}

export interface LoadedMedia {
  manifest: EncryptedManifest;
  key: CryptoKey;
}

/** 读取密文清单并用链接里的密钥解开、校验结构。 */
export async function loadManifest(id: string, keyB64: string, signal?: AbortSignal): Promise<LoadedMedia> {
  const key = await importFileKey(keyB64);
  const cipher = await fetchShareManifestCipher(id, signal);
  try {
    const manifest = await decryptManifest(key, id, cipher);
    return { manifest, key };
  } catch {
    throw new DecryptionError('清单无法解密或格式不正确');
  }
}

export interface WholeFileOptions {
  signal?: AbortSignal;
  /** done / total 为已处理分块数；reused 为其中直接复用播放时密文缓存、未重新请求网络的块数。 */
  onProgress?: (doneChunks: number, totalChunks: number, reusedChunks: number) => void;
  concurrency?: number;
  /**
   * 为 true 时先查浏览器 Cache Storage 里的播放密文缓存（与 Service Worker 共用，只含密文）。
   * 命中且长度正确就跳过网络；没有命中或长度不符则回退到 /api 取块。
   */
  reusePlaybackCipherCache?: boolean;
}

/**
 * 逐块取回、校验长度、解密并按序拼成 Blob。
 * 仅用于图片显示与用户明确点击的「下载原片」；视频播放走 Service Worker 的 Range 流式解密。
 */
export async function decryptWholeMedia(
  id: string,
  key: CryptoKey,
  manifest: EncryptedManifest,
  options: WholeFileOptions = {},
): Promise<Blob> {
  const { signal, onProgress } = options;
  const total = manifest.chunkCount;
  if (total < 1 || total > MAX_CHUNKS) throw new DecryptionError('分块数量不合法');
  const parts = new Array<Uint8Array<ArrayBuffer>>(total);
  let next = 0;
  let completed = 0;
  let reused = 0;

  let cipherCache: Cache | null = null;
  if (options.reusePlaybackCipherCache && typeof caches !== 'undefined') {
    try {
      cipherCache = await caches.open(CIPHER_CACHE_NAME);
    } catch {
      cipherCache = null;
    }
  }
  const origin = typeof location !== 'undefined' ? location.origin : '';

  /** 播放时 Service Worker 已取回并认证过的密文分块；命中就不必再走网络。 */
  async function getCiphertext(index: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; fromPlaybackCache: boolean }> {
    const expected = expectedCiphertextLength(manifest, index);
    if (cipherCache) {
      try {
        const cacheUrl = new URL(chunkApiPath(id, index), origin).href;
        const hit = await cipherCache.match(cacheUrl);
        if (hit) {
          const cached = new Uint8Array(await hit.arrayBuffer());
          if (cached.byteLength === expected) return { bytes: cached, fromPlaybackCache: true };
          // 长度不符（缓存损坏/旧格式）就丢掉，重新取。
          await cipherCache.delete(cacheUrl).catch(() => {});
        }
      } catch {
        // Cache Storage 不可读则按未命中处理，不影响下载。
      }
    }
    const fresh = await fetchShareChunkCipher(id, index, signal);
    return { bytes: fresh, fromPlaybackCache: false };
  }

  async function worker(): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const index = next;
      next += 1;
      if (index >= total) return;

      const { bytes: cipher, fromPlaybackCache } = await getCiphertext(index);
      if (cipher.byteLength !== expectedCiphertextLength(manifest, index)) {
        throw new DecryptionError('分块长度与清单不符');
      }
      let plain: Uint8Array<ArrayBuffer>;
      try {
        plain = await decryptChunk(key, id, index, cipher);
      } catch {
        throw new DecryptionError('分块无法通过认证解密');
      }
      if (fromPlaybackCache) reused += 1;
      parts[index] = plain;
      completed += 1;
      onProgress?.(completed, total, reused);
    }
  }

  const workerCount = Math.max(1, Math.min(options.concurrency ?? 2, total));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  // 按序拼接为 Blob（Blob 接受 Uint8Array 列表；类型与原始 MIME 一致）。
  return new Blob(parts as unknown as BlobPart[], { type: manifest.mime });
}
