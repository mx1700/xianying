import { useEffect, useState } from 'react';
import { SiteHeader } from './SiteHeader';
import { ImageViewer } from './ImageViewer';
import { VideoViewer } from './VideoViewer';
import { MessageExhibit, MESSAGES, type MessageContent } from './MessageExhibit';
import { useDocumentTitle, useTone } from '../lib/hooks';
import { ApiError } from '../lib/api';
import { DecryptionError, decryptWholeMedia, loadManifest } from '../lib/files';
import { stripExtension, type EncryptedManifest } from '../shared/format';

type ViewerState =
  | { kind: 'loading' }
  | { kind: 'image'; manifest: EncryptedManifest; blobUrl: string; width: number; height: number }
  | { kind: 'video'; manifest: EncryptedManifest; keyB64: string }
  | { kind: 'message'; message: MessageContent };

function readKeyFromHash(hash: string): string | null {
  const match = /^#k=([A-Za-z0-9_-]{43})$/.exec(hash);
  return match ? match[1]! : null;
}

function errorMessage(text: string): MessageContent {
  return {
    note: '暂时无法访问',
    heading: '暂时没能打开这一帧。',
    lines: [text],
    hint: '请稍后重试，或检查网络连接。',
    docTitle: '暂时无法访问 · 显影',
  };
}

function mapLoadError(err: unknown): MessageContent {
  if (err instanceof ApiError) {
    if (err.status === 410) return MESSAGES.expired;
    if (err.status === 404) return MESSAGES.notfound;
    return errorMessage(err.message || '服务器暂时没有回应，请稍后再试。');
  }
  if (err instanceof DecryptionError) return MESSAGES.badkey;
  return errorMessage('打开这一帧时出了点问题，请稍后再试。');
}

function loadImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error('image_decode'));
    image.src = url;
  });
}

export function ViewerPage({ id }: { id: string }) {
  const [hash, setHash] = useState(() => location.hash);
  const [state, setState] = useState<ViewerState>({ kind: 'loading' });
  const [imageProgress, setImageProgress] = useState<{ done: number; total: number } | null>(null);

  useEffect(() => {
    const onHashChange = () => setHash(location.hash);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let objectUrl: string | null = null;

    setState({ kind: 'loading' });
    setImageProgress(null);

    const run = async () => {
      const keyB64 = readKeyFromHash(hash);
      if (!keyB64) {
        setState({ kind: 'message', message: MESSAGES.badkey });
        return;
      }

      let loaded: { manifest: EncryptedManifest; key: CryptoKey };
      try {
        loaded = await loadManifest(id, keyB64, controller.signal);
      } catch (err) {
        if (cancelled) return;
        setState({ kind: 'message', message: mapLoadError(err) });
        return;
      }
      if (cancelled) return;
      const { manifest, key } = loaded;

      if (manifest.kind === 'video') {
        // 短片不在这里解密整段：把清单与密钥交给 VideoViewer / Service Worker，按需流式解密。
        setState({ kind: 'video', manifest, keyB64 });
        return;
      }

      try {
        const blob = await decryptWholeMedia(id, key, manifest, {
          signal: controller.signal,
          concurrency: 2,
          onProgress: (done, total) => { if (!cancelled) setImageProgress({ done, total }); },
        });
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        const dims = await loadImageDimensions(objectUrl);
        if (cancelled) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
          return;
        }
        setState({ kind: 'image', manifest, blobUrl: objectUrl, width: dims.width, height: dims.height });
      } catch (err) {
        if (cancelled) return;
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
        if (err instanceof Error && err.message === 'image_decode') {
          setState({ kind: 'message', message: errorMessage('这个浏览器无法显示这张图片。换用新版 Chrome / Edge / Firefox 再试。') });
        } else {
          setState({ kind: 'message', message: mapLoadError(err) });
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, hash]);

  const title = state.kind === 'image' || state.kind === 'video'
    ? `${stripExtension(state.manifest.name)} · 显影`
    : state.kind === 'message'
      ? state.message.docTitle
      : '显影';
  useDocumentTitle(title);
  // 短片是暗室放映，始终暗色；加载、图片与提示页跟随系统明暗。
  useTone(state.kind === 'video' ? 'dark' : 'auto');

  if (state.kind === 'loading') {
    const label = imageProgress && imageProgress.total > 1
      ? `正在显影 ${imageProgress.done}/${imageProgress.total}…`
      : '正在解密…';
    return (
      <>
        <a className="skip-link" href="#main">跳到主要内容</a>
        <SiteHeader note="端到端加密" />
        <main id="main" className="viewer-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p>{label}</p>
        </main>
      </>
    );
  }

  if (state.kind === 'message') return <MessageExhibit message={state.message} />;

  if (state.kind === 'image') {
    return (
      <ImageViewer
        manifest={state.manifest}
        blobUrl={state.blobUrl}
        width={state.width}
        height={state.height}
      />
    );
  }

  return (
    <VideoViewer
      id={id}
      manifest={state.manifest}
      keyB64={state.keyB64}
      onExpired={() => setState({ kind: 'message', message: MESSAGES.expired })}
    />
  );
}
