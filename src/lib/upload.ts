/** 页面侧分块加密上传：每次只处理 1 MiB 明文，不把整个文件读进内存。 */

import {
  CHUNK_SIZE,
  FORMAT_VERSION,
  MAX_CHUNKS,
  maxBytesForKind,
  mediaKindFromName,
  stripExtension,
  type EncryptedManifest,
  type MediaKind,
} from '../shared/format';
import { chunkCountForSize } from '../shared/format';
import { encryptChunk, encryptManifest, generateFileKeyB64, importFileKey } from './crypto-core';
import { ApiError, initUpload, putCiphertextChunk, putEncryptedManifest } from './api';

export interface LocalUploadSelection {
  kind: MediaKind;
  mime: string;
}

/** 选择文件后、开始上传前的本地校验。通过时返回解析出的类型与 MIME。 */
export function validateSelectedFile(file: File): { ok: true; value: LocalUploadSelection } | { ok: false; message: string } {
  const info = mediaKindFromName(file.name);
  if (!info) {
    return { ok: false, message: '只支持 JPG、PNG、WebP、GIF、AVIF 图片，或 MP4、WebM、MOV 短片。' };
  }
  if (file.size <= 0) return { ok: false, message: '这个文件是空的，换一帧试试。' };
  const limit = maxBytesForKind(info.kind);
  if (file.size > limit) {
    return {
      ok: false,
      message: info.kind === 'image' ? '这张图片超过 20MB 上限，请压缩后再试。' : '这段短片超过 100MB 上限，请压缩后再试。',
    };
  }
  if (chunkCountForSize(file.size) > MAX_CHUNKS) {
    return { ok: false, message: '文件太大，超过了分块上限。' };
  }
  return { ok: true, value: { kind: info.kind, mime: info.mime } };
}

export interface UploadProgress {
  percent: number;
  stage: string;
}

export interface UploadResult {
  id: string;
  keyB64: string;
  link: string;
  manifest: EncryptedManifest;
  title: string;
  expiresAt: number;
  ttlHours: number;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(err: unknown): boolean {
  return err instanceof ApiError ? err.status === 0 || err.status >= 500 : err instanceof TypeError;
}

export async function uploadEncryptedFile(
  file: File,
  onProgress: (progress: UploadProgress) => void,
): Promise<UploadResult> {
  const validation = validateSelectedFile(file);
  if (!validation.ok) throw new ApiError(400, 'invalid_file', validation.message);
  const { kind, mime } = validation.value;
  const size = file.size;
  const chunkCount = chunkCountForSize(size);

  onProgress({ percent: 0, stage: '正在准备加密…' });
  const init = await initUpload(chunkCount);
  const keyB64 = generateFileKeyB64();
  const key = await importFileKey(keyB64);

  const manifest: EncryptedManifest = {
    v: FORMAT_VERSION,
    name: file.name,
    mime,
    kind,
    size,
    chunkSize: CHUNK_SIZE,
    chunkCount,
  };
  const encryptedManifest = await encryptManifest(key, init.id, manifest);

  let completedBytes = 0;
  let nextIndex = 0;

  async function uploadChunk(index: number): Promise<void> {
    const start = index * CHUNK_SIZE;
    const end = Math.min(size, start + CHUNK_SIZE);
    const plain = new Uint8Array(await file.slice(start, end).arrayBuffer());
    const cipher = await encryptChunk(key, init.id, index, plain);

    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await putCiphertextChunk(init.id, index, init.grant, cipher);
        completedBytes += plain.byteLength;
        const percent = Math.min(97, Math.round((completedBytes / size) * 96) + 1);
        onProgress({ percent, stage: '正在加密并上传…' });
        return;
      } catch (err) {
        lastError = err;
        if (!isRetryable(err) || attempt === 2) throw err;
        await wait(400 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= chunkCount) return;
      await uploadChunk(index);
    }
  }

  // 两路上传：内存里同时最多只有两块密文 + 两块明文；进度按已完成明文字节计算。
  await Promise.all(Array.from({ length: Math.min(2, chunkCount) }, () => worker()));

  onProgress({ percent: 98, stage: '正在封存链接…' });
  let manifestError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await putEncryptedManifest(init.id, init.grant, encryptedManifest);
      manifestError = null;
      break;
    } catch (err) {
      manifestError = err;
      if (!isRetryable(err) || attempt === 2) throw err;
      await wait(400 * (attempt + 1));
    }
  }
  if (manifestError) throw manifestError;

  onProgress({ percent: 100, stage: '已经挂上墙了。' });
  return {
    id: init.id,
    keyB64,
    link: `${location.origin}/s/${init.id}#k=${keyB64}`,
    manifest,
    title: stripExtension(manifest.name),
    expiresAt: init.expiresAt,
    ttlHours: init.ttlHours,
  };
}
