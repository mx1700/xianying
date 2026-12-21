/**
 * 显影的加密原语。只依赖 WebCrypto / TextEncoder，可同时运行在页面与 Service Worker。
 *
 * 文件分块格式 v1：
 *  - 每个文件一把随机 256-bit 密钥（Base64URL 放在分享链接的 # 片段里）。
 *  - 每个 1 MiB 明文块独立用 AES-256-GCM 加密；12 字节 nonce = 4 字节 0x00 + 8 字节大端块序号。
 *    同一把密钥下块序号不重复，所以 nonce 不复用；AAD 绑定格式版本、分享 ID、块序号，块不能被调换或跨分享拼接。
 *  - 清单（文件名、MIME、类型、原始大小、块参数）也用同一密钥加密，nonce 序号为 0xFFFFFFFFFFFFFFFF。
 *  - 密钥、明文、清单内容都不发送给服务器；服务器只保存密文对象与最少的可推断元数据（大小、块数、时间）。
 */

import {
  CHUNK_SIZE,
  FORMAT_VERSION,
  GCM_TAG_BYTES,
  KEY_RE,
  MANIFEST_CIPHERTEXT_MAX,
  MANIFEST_NONCE_INDEX,
  isAllowedMimeForKind,
  maxBytesForKind,
  byteLengthOfChunk,
  type EncryptedManifest,
} from '../shared/format';
import { fromBase64Url, randomBytes, toBase64Url } from '../shared/bytes';

const encoder = new TextEncoder();
const decoderStrict = new TextDecoder('utf-8', { fatal: true });

export const PBKDF2_ITERATIONS = 600_000;

/** 密码只在浏览器里拉伸成凭据；网络与 Worker 永远看不到原始密码。 */
export async function deriveOwnerCredential(password: string, saltB64: string, iterations: number): Promise<string> {
  const salt = fromBase64Url(saltB64);
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    baseKey,
    256,
  );
  return toBase64Url(new Uint8Array(bits));
}

export function generateFileKeyB64(): string {
  return toBase64Url(randomBytes(32));
}

export async function importFileKey(keyB64: string): Promise<CryptoKey> {
  if (!KEY_RE.test(keyB64)) throw new Error('invalid file key');
  const raw = fromBase64Url(keyB64);
  if (raw.length !== 32) throw new Error('invalid file key length');
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function nonceFor(index: bigint): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(new ArrayBuffer(12));
  new DataView(nonce.buffer).setBigUint64(4, index, false);
  return nonce;
}

function chunkAad(shareId: string, index: number): Uint8Array<ArrayBuffer> {
  return encoder.encode(`xy:v${FORMAT_VERSION}:chunk:${shareId}:${index}`);
}

function manifestAad(shareId: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`xy:v${FORMAT_VERSION}:manifest:${shareId}`);
}

export async function encryptChunk(key: CryptoKey, shareId: string, index: number, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(index) || index < 0) throw new Error('invalid chunk index');
  if (plaintext.byteLength === 0 || plaintext.byteLength > CHUNK_SIZE) throw new Error('invalid chunk length');
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonceFor(BigInt(index)) as BufferSource, additionalData: chunkAad(shareId, index) as BufferSource, tagLength: 128 },
    key,
    plaintext as BufferSource,
  );
  return new Uint8Array(cipher);
}

export async function decryptChunk(key: CryptoKey, shareId: string, index: number, ciphertext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(index) || index < 0) throw new Error('invalid chunk index');
  if (ciphertext.byteLength <= GCM_TAG_BYTES || ciphertext.byteLength > CHUNK_SIZE + GCM_TAG_BYTES) throw new Error('invalid chunk ciphertext length');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonceFor(BigInt(index)) as BufferSource, additionalData: chunkAad(shareId, index) as BufferSource, tagLength: 128 },
    key,
    ciphertext as BufferSource,
  );
  return new Uint8Array(plain);
}

export function validateManifest(value: unknown): EncryptedManifest {
  if (!value || typeof value !== 'object') throw new Error('manifest is not an object');
  const m = value as Record<string, unknown>;
  if (m.v !== FORMAT_VERSION) throw new Error('unsupported format version');
  if (m.kind !== 'image' && m.kind !== 'video') throw new Error('invalid kind');
  const kind = m.kind;
  if (typeof m.name !== 'string' || m.name.length === 0 || m.name.length > 255 || /[\u0000-\u001f\u007f]/.test(m.name)) {
    throw new Error('invalid file name');
  }
  if (typeof m.mime !== 'string' || !isAllowedMimeForKind(m.mime, kind)) throw new Error('invalid mime type');
  if (typeof m.size !== 'number' || !Number.isInteger(m.size) || m.size < 1 || m.size > maxBytesForKind(kind)) {
    throw new Error('invalid plaintext size');
  }
  if (m.chunkSize !== CHUNK_SIZE) throw new Error('invalid chunk size');
  const expectedChunks = Math.ceil(m.size / CHUNK_SIZE);
  if (m.chunkCount !== expectedChunks) throw new Error('invalid chunk count');
  return {
    v: FORMAT_VERSION,
    name: m.name,
    mime: m.mime,
    kind,
    size: m.size,
    chunkSize: CHUNK_SIZE,
    chunkCount: expectedChunks,
  };
}

export async function encryptManifest(key: CryptoKey, shareId: string, manifest: EncryptedManifest): Promise<Uint8Array<ArrayBuffer>> {
  const clean = validateManifest(manifest);
  const plain = encoder.encode(JSON.stringify(clean));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonceFor(MANIFEST_NONCE_INDEX) as BufferSource, additionalData: manifestAad(shareId) as BufferSource, tagLength: 128 },
    key,
    plain as BufferSource,
  );
  const bytes = new Uint8Array(cipher);
  if (bytes.byteLength > MANIFEST_CIPHERTEXT_MAX) throw new Error('manifest ciphertext too large');
  return bytes;
}

export async function decryptManifest(key: CryptoKey, shareId: string, ciphertext: Uint8Array): Promise<EncryptedManifest> {
  if (ciphertext.byteLength <= GCM_TAG_BYTES || ciphertext.byteLength > MANIFEST_CIPHERTEXT_MAX) throw new Error('invalid manifest ciphertext length');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonceFor(MANIFEST_NONCE_INDEX) as BufferSource, additionalData: manifestAad(shareId) as BufferSource, tagLength: 128 },
    key,
    ciphertext as BufferSource,
  );
  const text = decoderStrict.decode(new Uint8Array(plain));
  return validateManifest(JSON.parse(text) as unknown);
}

export function expectedCiphertextLength(manifest: EncryptedManifest, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= manifest.chunkCount) throw new Error('chunk index out of range');
  return byteLengthOfChunk(manifest.size, index, manifest.chunkCount) + GCM_TAG_BYTES;
}
