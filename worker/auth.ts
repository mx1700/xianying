/** 主人凭据、会话 Cookie、上传授权与登录限流。 */

import {
  MAX_CHUNKS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  SHARE_ID_RE,
} from '../src/shared/format';
import { constantTimeEqual, fromBase64Url, randomBytes, toBase64Url } from '../src/shared/bytes';
import type { Env } from './env';
import { readCookie } from './http';

const encoder = new TextEncoder();

export interface OwnerCredential {
  iterations: number;
  salt: string;
  hash: Uint8Array;
}

export interface KdfInfo {
  algorithm: 'PBKDF2-SHA-256';
  hash: 'SHA-256';
  iterations: number;
  salt: string;
}

/** 解析 OWNER_CREDENTIAL；格式或长度不对返回 null（按未配置处理）。 */
export function readOwnerCredential(env: Env): OwnerCredential | null {
  const raw = env.OWNER_CREDENTIAL;
  if (!raw) return null;
  const match = /^pbkdf2-sha256\$(\d{1,7})\$([A-Za-z0-9_-]{16,128})\$([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!match) return null;
  const iterations = Number(match[1]);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 5_000_000) return null;
  try {
    const saltBytes = fromBase64Url(match[2]!);
    const hash = fromBase64Url(match[3]!);
    if (saltBytes.length < 16 || saltBytes.length > 64 || hash.length !== 32) return null;
    return { iterations, salt: match[2]!, hash };
  } catch {
    return null;
  }
}

export function kdfInfo(credential: OwnerCredential): KdfInfo {
  return { algorithm: 'PBKDF2-SHA-256', hash: 'SHA-256', iterations: credential.iterations, salt: credential.salt };
}

/** 读取会话签名密钥；过短或缺失返回 null（按未配置处理）。 */
export function readSessionSecret(env: Env): string | null {
  const secret = env.SESSION_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) return null;
  return secret;
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(signature);
}

/* ───────────── 主人会话 ───────────── */

export async function createSessionToken(secret: string, now: number): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = now + SESSION_TTL_SECONDS * 1000;
  const nonce = toBase64Url(randomBytes(18));
  const sig = toBase64Url(await hmacSha256(secret, `session:v1:${expiresAt}:${nonce}`));
  return { token: `v1.${expiresAt}.${nonce}.${sig}`, expiresAt };
}

export async function verifySessionToken(secret: string, token: string | null, now: number): Promise<boolean> {
  if (!token || token.length > 256) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const [ , expRaw, nonce, sigRaw ] = parts as [string, string, string, string];
  if (!/^\d{1,16}$/.test(expRaw) || !/^[A-Za-z0-9_-]{16,32}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(sigRaw)) return false;
  const expiresAt = Number(expRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
  const expected = await hmacSha256(secret, `session:v1:${expiresAt}:${nonce}`);
  let actual: Uint8Array;
  try { actual = fromBase64Url(sigRaw); } catch { return false; }
  return constantTimeEqual(expected, actual);
}

export async function isOwnerRequest(request: Request, env: Env, now: number): Promise<boolean> {
  const secret = readSessionSecret(env);
  if (!secret) return false;
  const token = readCookie(request, SESSION_COOKIE);
  return verifySessionToken(secret, token, now);
}

export function sessionCookie(token: string, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** 常量时间比较登录凭据。格式不对直接失败，不泄露期望值。 */
export function verifyCredential(credential: OwnerCredential, provided: unknown): boolean {
  if (typeof provided !== 'string' || provided.length < 40 || provided.length > 64) return false;
  try {
    const providedBytes = fromBase64Url(provided);
    return constantTimeEqual(providedBytes, credential.hash);
  } catch {
    return false;
  }
}

/* ───────────── 上传授权 ───────────── */

export interface UploadGrant {
  expiresAt: number;
  chunkCount: number;
}

export async function createUploadGrant(secret: string, shareId: string, expiresAt: number, chunkCount: number): Promise<string> {
  const sig = toBase64Url(await hmacSha256(secret, `upload-grant:v1:${shareId}:${expiresAt}:${chunkCount}`));
  return `v1.${expiresAt}.${chunkCount}.${sig}`;
}

export async function verifyUploadGrant(secret: string, shareId: string, grant: string | null, now: number): Promise<UploadGrant | null> {
  if (!grant || !SHARE_ID_RE.test(shareId) || grant.length > 200) return null;
  const parts = grant.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const [ , expRaw, countRaw, sigRaw ] = parts as [string, string, string, string];
  if (!/^\d{1,16}$/.test(expRaw) || !/^\d{1,3}$/.test(countRaw) || !/^[A-Za-z0-9_-]{43}$/.test(sigRaw)) return null;
  const expiresAt = Number(expRaw);
  const chunkCount = Number(countRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_CHUNKS) return null;
  const expected = await hmacSha256(secret, `upload-grant:v1:${shareId}:${expiresAt}:${chunkCount}`);
  let actual: Uint8Array;
  try { actual = fromBase64Url(sigRaw); } catch { return null; }
  if (!constantTimeEqual(expected, actual)) return null;
  return { expiresAt, chunkCount };
}

/* ───────────── 登录限流（单 isolate 尽力而为） ───────────── */

interface ThrottleEntry {
  failures: number;
  resetAt: number;
}

/**
 * 无状态 Worker 没有全局计数器，也没有为此引入 KV/DO。
 * 单个 isolate 内按来源 IP 限制失败次数；真正的底线是主人密码与客户端 600k 次 PBKDF2。
 */
export class LoginThrottle {
  private readonly entries = new Map<string, ThrottleEntry>();
  private readonly maxFailures: number;
  private readonly windowMs: number;

  constructor(maxFailures = 10, windowMs = 15 * 60 * 1000) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }

  private entry(key: string, now: number): ThrottleEntry | null {
    const found = this.entries.get(key);
    if (!found) return null;
    if (found.resetAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return found;
  }

  blocked(key: string, now: number): boolean {
    const found = this.entry(key, now);
    return !!found && found.failures >= this.maxFailures;
  }

  retryAfterSeconds(key: string, now: number): number {
    const found = this.entry(key, now);
    if (!found) return 0;
    return Math.max(1, Math.ceil((found.resetAt - now) / 1000));
  }

  recordFailure(key: string, now: number): void {
    if (this.entries.size > 4096) {
      for (const [k, v] of this.entries) if (v.resetAt <= now) this.entries.delete(k);
      if (this.entries.size > 4096) this.entries.clear();
    }
    const found = this.entry(key, now);
    if (found) found.failures += 1;
    else this.entries.set(key, { failures: 1, resetAt: now + this.windowMs });
  }

  reset(key: string): void {
    this.entries.delete(key);
  }
}
