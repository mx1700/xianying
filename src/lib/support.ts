/** 浏览器能力判断：哪些环境可以走 Service Worker 流式解密播放。 */

export function isVideoStreamingSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (!window.isSecureContext) return false;
  if (!('serviceWorker' in navigator)) return false;
  if (typeof ReadableStream === 'undefined' || typeof Response === 'undefined') return false;
  if (!crypto || !crypto.subtle) return false;

  const ua = navigator.userAgent;
  // iOS / iPadOS 的所有浏览器都是 WebKit，媒体分段加载不经过 Service Worker。
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) return false;
  // 桌面 Safari 同样不走 Service Worker 媒体 Range 路线；Chrome / Edge / Opera / Firefox 的 UA 带各自标记。
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS|Android/i.test(ua);
  if (isSafari) return false;
  return true;
}

export function registerServiceWorker(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
}

/** 等 SW 激活并拿到 controller；激活时 SW 会 clients.claim()，但首次加载仍需等 controllerchange。 */
export async function ensureControlled(timeoutMs = 6000): Promise<ServiceWorker> {
  const registration = await registerServiceWorker();
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;

  return new Promise<ServiceWorker>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      navigator.serviceWorker.removeEventListener('controllerchange', onChange);
      if (navigator.serviceWorker.controller) resolve(navigator.serviceWorker.controller);
      else reject(new Error('service_worker_not_controlling'));
    }, timeoutMs);
    function onChange(): void {
      if (!navigator.serviceWorker.controller) return;
      window.clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('controllerchange', onChange);
      resolve(navigator.serviceWorker.controller);
    }
    navigator.serviceWorker.addEventListener('controllerchange', onChange);
    registration.active?.postMessage({ type: 'xy:ping' });
    if (navigator.serviceWorker.controller) onChange();
  });
}
