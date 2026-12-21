/** Cloudflare Worker 环境与对象存储接口（存储绑定为 R2）。 */

/** 只声明我们用到的 R2 能力，避免为 Worker 引入整套 DOM/Workers 类型冲突。 */
export interface R2ObjectBodyLike {
  body: ReadableStream<Uint8Array>;
  size: number;
  customMetadata?: Record<string, string>;
}

export interface R2BucketLike {
  put(key: string, value: Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
}

export interface Env {
  /** `pbkdf2-sha256$<iterations>$<saltB64url>$<hashB64url>`，由 set-owner-password 脚本生成。 */
  OWNER_CREDENTIAL?: string;
  /** 至少 32 字符的随机串，用于签名会话 Cookie 与上传授权。 */
  SESSION_SECRET?: string;

  /** wrangler.jsonc 里的 R2 绑定（binding = MEDIA → 桶 xianying-media）。 */
  MEDIA?: R2BucketLike;

  /** 分享链接有效期（小时），默认 168（七天）。 */
  LINK_TTL_HOURS?: string;

  /** Workers Static Assets 绑定；只有非 /api、/media 的请求可能落到它。 */
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

export interface StoredObject {
  body: ReadableStream<Uint8Array> | null;
  size: number;
  /** Unix 毫秒。上传时写进对象自定义元数据的固化到期时刻。 */
  expiresAt: number;
}

export interface ObjectStore {
  put(key: string, body: Uint8Array, metadata: Record<string, string>): Promise<void>;
  /** 对象不存在返回 null；读取或鉴权失败抛出 StorageError。 */
  get(key: string): Promise<StoredObject | null>;
}

export class StorageError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = 'StorageError';
    this.status = status;
  }
}
