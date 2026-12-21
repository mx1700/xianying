/** 本地预览：图片用 object URL；短片截一帧作上传完成卡片的小缩略图。全部只在浏览器内存里。 */

export function createImagePreview(file: File): string {
  return URL.createObjectURL(file);
}

export function captureVideoPoster(file: File, timeoutMs = 3500): Promise<string | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let settled = false;
    let timer = 0;

    const cleanup = () => {
      window.clearTimeout(timer);
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      video.removeAttribute('src');
      try { video.load(); } catch { /* ignore */ }
      URL.revokeObjectURL(url);
    };
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const draw = () => {
      try {
        if (!video.videoWidth || !video.videoHeight) return finish(null);
        const width = 320;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * width));
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL('image/jpeg', 0.76));
      } catch {
        finish(null);
      }
    };

    timer = window.setTimeout(() => finish(null), timeoutMs);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.onerror = () => finish(null);
    video.onloadeddata = () => {
      try {
        const duration = Number.isFinite(video.duration) ? video.duration : 0;
        const target = Math.min(0.5, Math.max(0.05, duration * 0.1));
        if (Math.abs(video.currentTime - target) < 0.02 || video.readyState < 2) {
          draw();
          return;
        }
        video.onseeked = draw;
        video.currentTime = target;
      } catch {
        finish(null);
      }
    };
    video.src = url;
    try { video.load(); } catch { finish(null); }
  });
}
