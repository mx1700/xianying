import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import {
  CHUNK_SIZE,
  FORMAT_VERSION,
  GCM_TAG_BYTES,
  MAX_IMAGE_BYTES,
  chunkCountForSize,
  mediaKindFromName,
  ttlLabel,
  type EncryptedManifest,
} from '../src/shared/format';
import { fromBase64Url, toBase64Url } from '../src/shared/bytes';
import {
  decryptChunk,
  decryptManifest,
  deriveOwnerCredential,
  encryptChunk,
  encryptManifest,
  expectedCiphertextLength,
  generateFileKeyB64,
  importFileKey,
  validateManifest,
} from '../src/lib/crypto-core';

const enc = new TextEncoder();
const SHARE = 'AbCdEfGhIjKlMnOpQrStUv';

function manifest(overrides: Partial<EncryptedManifest> = {}): EncryptedManifest {
  return {
    v: FORMAT_VERSION,
    name: '潮汐之间.jpg',
    mime: 'image/jpeg',
    kind: 'image',
    size: 1234,
    chunkSize: CHUNK_SIZE,
    chunkCount: 1,
    ...overrides,
  };
}

describe('base64url 与凭据派生', () => {
  it('base64url 往返并拒绝非法字符', () => {
    for (const length of [0, 1, 2, 3, 31, 32, 33, 100]) {
      const bytes = crypto.randomBytes(length);
      expect(Array.from(fromBase64Url(toBase64Url(bytes)))).toEqual(Array.from(bytes));
    }
    expect(() => fromBase64Url('abc$')).toThrow();
    expect(() => fromBase64Url('a')).toThrow();
  });

  it('浏览器 PBKDF2 与 Node PBKDF2 结果一致', async () => {
    const salt = crypto.randomBytes(16);
    const iterations = 5000;
    const expected = crypto.pbkdf2Sync('correct horse battery staple', salt, iterations, 32, 'sha256').toString('base64url');
    const actual = await deriveOwnerCredential('correct horse battery staple', toBase64Url(salt), iterations);
    expect(actual).toBe(expected);
  });
});

describe('清单加解密', () => {
  it('同一分享与密钥可解密回原始清单', async () => {
    const keyB64 = generateFileKeyB64();
    const key = await importFileKey(keyB64);
    const original = manifest({ size: CHUNK_SIZE + 10, chunkCount: 2 });
    const cipher = await encryptManifest(key, SHARE, original);
    expect(cipher.byteLength).toBeGreaterThan(GCM_TAG_BYTES);
    const opened = await decryptManifest(key, SHARE, cipher);
    expect(opened).toEqual(original);
  });

  it('错误密钥、不同分享 ID 或篡改密文都会失败', async () => {
    const key = await importFileKey(generateFileKeyB64());
    const otherKey = await importFileKey(generateFileKeyB64());
    const cipher = await encryptManifest(key, SHARE, manifest());
    await expect(decryptManifest(otherKey, SHARE, cipher)).rejects.toThrow();
    await expect(decryptManifest(key, 'OtherShareId0123456789', cipher)).rejects.toThrow();
    const tampered = cipher.slice();
    tampered[0] = tampered[0]! ^ 0x01;
    await expect(decryptManifest(key, SHARE, tampered)).rejects.toThrow();
  });

  it('清单校验拒绝非法字段与不一致的块数', () => {
    expect(() => validateManifest({ ...manifest(), chunkCount: 2 })).toThrow();
    expect(() => validateManifest({ ...manifest(), kind: 'video' })).toThrow();
    expect(() => validateManifest({ ...manifest(), mime: 'image/svg+xml' })).toThrow();
    expect(() => validateManifest({ ...manifest(), size: MAX_IMAGE_BYTES + 1 })).toThrow();
    expect(() => validateManifest({ ...manifest(), size: 0 })).toThrow();
    expect(() => validateManifest({ ...manifest(), name: 'a\u0000.jpg' })).toThrow();
    expect(validateManifest({ ...manifest(), name: 'ok.png', mime: 'image/png' }).name).toBe('ok.png');
  });
});

describe('分块 AES-256-GCM', () => {
  it('每块加密后增加 16 字节标签，可按原序号解密', async () => {
    const key = await importFileKey(generateFileKeyB64());
    const plain = enc.encode('一帧，展七天。');
    const cipher = await encryptChunk(key, SHARE, 0, plain);
    expect(cipher.byteLength).toBe(plain.byteLength + GCM_TAG_BYTES);
    const opened = await decryptChunk(key, SHARE, 0, cipher);
    expect(new TextDecoder().decode(opened)).toBe('一帧，展七天。');
    expect(expectedCiphertextLength(manifest(), 0)).toBe(1234 + GCM_TAG_BYTES);
  });

  it('大小符合 1 MiB 分块与尾块规则', async () => {
    const key = await importFileKey(generateFileKeyB64());
    const full = crypto.randomBytes(CHUNK_SIZE);
    const cipher = await encryptChunk(key, SHARE, 7, full);
    expect(cipher.byteLength).toBe(CHUNK_SIZE + GCM_TAG_BYTES);
    const opened = await decryptChunk(key, SHARE, 7, cipher);
    expect(Buffer.compare(Buffer.from(opened), full)).toBe(0);
    await expect(encryptChunk(key, SHARE, 0, new Uint8Array(0))).rejects.toThrow();
    await expect(encryptChunk(key, SHARE, 0, new Uint8Array(CHUNK_SIZE + 1))).rejects.toThrow();
  });

  it('换块序号、换分享 ID、换密钥或篡改任一字节都不能通过认证', async () => {
    const key = await importFileKey(generateFileKeyB64());
    const otherKey = await importFileKey(generateFileKeyB64());
    const cipher = await encryptChunk(key, SHARE, 3, enc.encode('chunk-three'));
    await expect(decryptChunk(key, SHARE, 4, cipher)).rejects.toThrow();
    await expect(decryptChunk(key, 'OtherShareId0123456789', 3, cipher)).rejects.toThrow();
    await expect(decryptChunk(otherKey, SHARE, 3, cipher)).rejects.toThrow();
    const tampered = cipher.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x80;
    await expect(decryptChunk(key, SHARE, 3, tampered)).rejects.toThrow();
  });
});

describe('格式辅助', () => {
  it('按扩展名判定类型与上限', () => {
    expect(mediaKindFromName('a.jpg')?.kind).toBe('image');
    expect(mediaKindFromName('a.JPEG')?.mime).toBe('image/jpeg');
    expect(mediaKindFromName('a.mov')).toEqual({ mime: 'video/quicktime', kind: 'video' });
    expect(mediaKindFromName('a.exe')).toBeNull();
    expect(mediaKindFromName('noext')).toBeNull();
    expect(chunkCountForSize(1)).toBe(1);
    expect(chunkCountForSize(CHUNK_SIZE)).toBe(1);
    expect(chunkCountForSize(CHUNK_SIZE + 1)).toBe(2);
    expect(chunkCountForSize(100 * CHUNK_SIZE)).toBe(100);
  });

  it('期限文案随配置变化', () => {
    expect(ttlLabel(168)).toBe('七天');
    expect(ttlLabel(24)).toBe('一天');
    expect(ttlLabel(72)).toBe('三天');
    expect(ttlLabel(36)).toBe('36小时');
    expect(ttlLabel(24 * 30)).toBe('30天');
  });
});
