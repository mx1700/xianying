/**
 * 显影加密格式 v1 —— 页面、Service Worker、Worker 与测试共用。
 * 这里只放常量与纯函数，不能依赖 DOM 或 Node。
 */

export const FORMAT_VERSION = 1;

/** 每块明文固定 1 MiB；最后一块可以更短。 */
export const CHUNK_SIZE = 1024 * 1024;
export const GCM_TAG_BYTES = 16;
export const CHUNK_CIPHERTEXT_MAX = CHUNK_SIZE + GCM_TAG_BYTES;

/** 密文清单（文件名、MIME、原始大小…）很小，上限 8 KiB。 */
export const MANIFEST_CIPHERTEXT_MAX = 8 * 1024;

/** 100 MiB / 1 MiB = 100 块，正好也是视频上限。 */
export const MAX_CHUNKS = 100;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/** 清单用 0xFFFFFFFFFFFFFFFF 作为 nonce 序号，数据块只用 0..chunkCount-1。 */
export const MANIFEST_NONCE_INDEX = 0xffffffffffffffffn;

/**
 * 浏览器 Cache Storage 里保存「播放时已取回的密文分块」，供同一页面随后下载原片复用网络结果。
 * 只存密文（AES-GCM 认证数据），不存明文或密钥；离开短片页时 Service Worker 会清掉该分享的条目。
 */
export const CIPHER_CACHE_NAME = 'xy-cipher-v1';

/** 密文分块的同源 API 路径；Worker 接口、Service Worker 取块与本地密文缓存共用同一 URL。 */
export function chunkApiPath(shareId: string, index: number): string {
  return `/api/shares/${encodeURIComponent(shareId)}/chunks/${index}`;
}

export const SESSION_COOKIE = 'xy_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export const DEFAULT_TTL_HOURS = 168;
export const MIN_TTL_HOURS = 1;
export const MAX_TTL_HOURS = 24 * 365;

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** 32 字节、无填充的 base64url。 */
export const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'] as const;
export const VIDEO_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'] as const;

export type MediaKind = 'image' | 'video';

export interface EncryptedManifest {
  v: typeof FORMAT_VERSION;
  name: string;
  mime: string;
  kind: MediaKind;
  /** 原始明文字节数 */
  size: number;
  chunkSize: number;
  chunkCount: number;
}

const EXT_MIME: Record<string, { mime: string; kind: MediaKind }> = {
  jpg: { mime: 'image/jpeg', kind: 'image' },
  jpeg: { mime: 'image/jpeg', kind: 'image' },
  png: { mime: 'image/png', kind: 'image' },
  webp: { mime: 'image/webp', kind: 'image' },
  gif: { mime: 'image/gif', kind: 'image' },
  avif: { mime: 'image/avif', kind: 'image' },
  mp4: { mime: 'video/mp4', kind: 'video' },
  webm: { mime: 'video/webm', kind: 'video' },
  mov: { mime: 'video/quicktime', kind: 'video' },
};

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** 按扩展名判定可接受的文件类型；未知类型返回 null。 */
export function mediaKindFromName(name: string): { mime: string; kind: MediaKind } | null {
  return EXT_MIME[fileExtension(name)] ?? null;
}

export function isAllowedMimeForKind(mime: string, kind: MediaKind): boolean {
  return kind === 'image'
    ? (IMAGE_MIMES as readonly string[]).includes(mime)
    : (VIDEO_MIMES as readonly string[]).includes(mime);
}

export function maxBytesForKind(kind: MediaKind): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
}

export function chunkCountForSize(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_SIZE));
}

export function byteLengthOfChunk(size: number, index: number, chunkCount: number): number {
  if (index >= chunkCount) return 0;
  if (index === chunkCount - 1) return size - (chunkCount - 1) * CHUNK_SIZE;
  return CHUNK_SIZE;
}

export function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return name;
  return name.slice(0, dot);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 把小时数写成中文期限：168 → 七天；36 → 36 小时；24 → 一天。 */
export function ttlLabel(hours: number): string {
  if (Number.isInteger(hours) && hours >= 24 && hours % 24 === 0) {
    const days = hours / 24;
    const cn = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    return `${days >= 0 && days <= 10 ? cn[days] : days}天`;
  }
  return `${hours}小时`;
}

export function formatMimeLabel(mime: string): string {
  switch (mime) {
    case 'image/jpeg': return 'JPEG';
    case 'image/png': return 'PNG';
    case 'image/webp': return 'WebP';
    case 'image/gif': return 'GIF';
    case 'image/avif': return 'AVIF';
    case 'video/mp4': return 'MP4';
    case 'video/webm': return 'WebM';
    case 'video/quicktime': return 'MOV';
    default: return mime;
  }
}
