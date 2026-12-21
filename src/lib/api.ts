/** 页面到 Worker API 的薄封装。所有错误统一成 ApiError。 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface ErrorPayload {
  error?: string;
  message?: string;
}

async function errorFrom(response: Response): Promise<ApiError> {
  let code = 'request_failed';
  let message = '请求没有成功，请稍后再试。';
  try {
    const data = (await response.json()) as ErrorPayload;
    if (typeof data.error === 'string') code = data.error;
    if (typeof data.message === 'string' && data.message) message = data.message;
  } catch {
    // 非 JSON 错误响应（例如网关错误页）沿用通用文案
  }
  return new ApiError(response.status, code, message);
}

async function requestJson<T>(input: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(input, { cache: 'no-store', ...init });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', '网络连接失败，请检查网络后再试。');
  }
  if (!response.ok) throw await errorFrom(response);
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(response.status, 'bad_response', '服务器返回了无法识别的内容。');
  }
}

export interface KdfInfo {
  algorithm: string;
  hash: string;
  iterations: number;
  salt: string;
}

export interface ConfigResponse {
  ttlHours: number;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  kdf: KdfInfo;
}

export interface UploadInitResponse {
  id: string;
  expiresAt: number;
  ttlHours: number;
  grant: string;
  chunkSize: number;
  maxChunkCipherBytes: number;
}

export function getConfig(): Promise<ConfigResponse> {
  return requestJson<ConfigResponse>('/api/config');
}

export function getAuthStatus(): Promise<AuthStatusResponse> {
  return requestJson<AuthStatusResponse>('/api/auth/status', { credentials: 'same-origin' });
}

export function loginOwner(credential: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  });
}

export function initUpload(chunkCount: number): Promise<UploadInitResponse> {
  return requestJson<UploadInitResponse>('/api/uploads', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chunkCount }),
  });
}

async function uploadPut(input: string, grant: string, body: Uint8Array, contentType: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(input, {
      method: 'PUT',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'Content-Type': contentType,
        'X-Xy-Grant': grant,
      },
      body: body as BodyInit,
    });
  } catch {
    throw new ApiError(0, 'network_error', '网络连接中断，上传没有完成。');
  }
  if (!response.ok) throw await errorFrom(response);
}

export function putCiphertextChunk(id: string, index: number, grant: string, body: Uint8Array): Promise<void> {
  return uploadPut(`/api/uploads/${encodeURIComponent(id)}/chunks/${index}`, grant, body, 'application/octet-stream');
}

export function putEncryptedManifest(id: string, grant: string, body: Uint8Array): Promise<void> {
  return uploadPut(`/api/uploads/${encodeURIComponent(id)}/manifest`, grant, body, 'application/octet-stream');
}

async function getBytes(input: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  let response: Response;
  try {
    response = await fetch(input, { cache: 'no-store', credentials: 'same-origin', signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', '网络连接失败，请检查网络后再试。');
  }
  if (!response.ok) throw await errorFrom(response);
  try {
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer);
  } catch {
    throw new ApiError(0, 'network_error', '读取响应时网络中断。');
  }
}

export function fetchShareManifestCipher(id: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  return getBytes(`/api/shares/${encodeURIComponent(id)}/manifest`, signal);
}

export function fetchShareChunkCipher(id: string, index: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  return getBytes(`/api/shares/${encodeURIComponent(id)}/chunks/${index}`, signal);
}
