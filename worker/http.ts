/** 小型 HTTP 工具。 */

export const API_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...API_SECURITY_HEADERS,
      ...extra,
    },
  });
}

export function errorJson(code: string, message: string, status: number, extra: Record<string, string> = {}): Response {
  return json({ error: code, message }, status, extra);
}

export function methodNotAllowed(allow: string): Response {
  return errorJson('method_not_allowed', '不支持的请求方法。', 405, { Allow: allow });
}

/** 状态变更请求拒绝跨站来源。浏览器同源 fetch 会带 Origin；缺失时交给 SameSite Cookie 与自定义头兜底。 */
export function crossSite(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return true;
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') return true;
  return false;
}

export function parseTtlHours(raw: string | undefined): number {
  // 默认 168；非整数或越界时回落到默认值，避免配置笔误把链接变成永久或负有效期。
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 168;
  const value = Math.trunc(parsed);
  if (value < 1) return 1;
  if (value > 24 * 365) return 24 * 365;
  return value;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export async function readJsonBody(request: Request, maxBytes = 4096): Promise<unknown> {
  const length = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(length) && length > maxBytes) throw new Error('body_too_large');
  const text = await request.text();
  if (text.length > maxBytes) throw new Error('body_too_large');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('invalid_json');
  }
}
