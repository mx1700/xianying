import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Download, Film, Maximize, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { SiteHeader } from './SiteHeader';
import {
  formatBytes,
  formatMimeLabel,
  stripExtension,
  type EncryptedManifest,
} from '../shared/format';
import { ApiError } from '../lib/api';
import { importFileKey } from '../lib/crypto-core';
import { DecryptionError, decryptWholeMedia } from '../lib/files';
import { isVideoStreamingSupported, ensureControlled } from '../lib/support';

interface Props {
  id: string;
  manifest: EncryptedManifest;
  keyB64: string;
  onExpired: () => void;
}

interface MediaPayload {
  id: string;
  key: string;
  mime: string;
  size: number;
  chunkSize: number;
  chunkCount: number;
}

type SwState = 'preparing' | 'ready' | 'unsupported';

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function fmtTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function registerMediaWith(worker: ServiceWorker, payload: MediaPayload): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => reject(new Error('register_timeout')), 4000);
    channel.port1.onmessage = (event: MessageEvent) => {
      window.clearTimeout(timer);
      const data = event.data as { ok?: boolean; error?: string } | null;
      if (data && data.ok) resolve();
      else reject(new Error(data?.error || 'register_failed'));
    };
    worker.postMessage({ type: 'xy:register-media', media: payload }, [channel.port2]);
  });
}

function keyboardInControls(): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active || !active.closest || !active.closest('.controls')) return false;
  try {
    return active.matches(':focus-visible');
  } catch {
    return false;
  }
}

export function VideoViewer({ id, manifest, keyB64, onExpired }: Props) {
  const title = stripExtension(manifest.name);
  const payload = useMemo<MediaPayload>(() => ({
    id,
    key: keyB64,
    mime: manifest.mime,
    size: manifest.size,
    chunkSize: manifest.chunkSize,
    chunkCount: manifest.chunkCount,
  }), [id, keyB64, manifest]);

  /* ───────────── Service Worker 注册与密钥交接 ───────────── */

  const [swState, setSwState] = useState<SwState>('preparing');
  const [unsupportedReason, setUnsupportedReason] = useState<string | null>(null);

  useEffect(() => {
    if (!isVideoStreamingSupported()) {
      setSwState('unsupported');
      return;
    }
    let cancelled = false;
    setSwState('preparing');
    setUnsupportedReason(null);

    (async () => {
      try {
        const worker = await ensureControlled(6000);
        await registerMediaWith(worker, payload);
        if (cancelled) return;
        setSwState('ready');
      } catch {
        if (cancelled) return;
        setUnsupportedReason('流式解密没有启动成功。请换用新版 Chrome / Edge / Firefox 或 Android Chrome 打开；你仍然可以下载原片。');
        setSwState('unsupported');
      }
    })();

    return () => {
      cancelled = true;
      try {
        navigator.serviceWorker?.controller?.postMessage({ type: 'xy:forget-media', id });
      } catch { /* ignore */ }
    };
  }, [id, payload]);

  /* SW 被浏览器回收重启后会向页面要密钥；页面重新登记一次，不需要用户操作。 */
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; id?: string } | null;
      if (!data || data.type !== 'xy:need-media' || data.id !== id) return;
      const worker = navigator.serviceWorker.controller;
      if (worker) worker.postMessage({ type: 'xy:register-media', media: payload });
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [id, payload]);

  /* ───────────── 播放器状态 ───────────── */

  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const seekRef = useRef<HTMLDivElement>(null);
  const idleTimerRef = useRef(0);
  const controlsHoverRef = useRef(false);
  const isDraggingRef = useRef(false);
  const dragFracRef = useRef<number | null>(null);
  const resumeAfterDragRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);

  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(false);
  const [idle, setIdle] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [dragFrac, setDragFrac] = useState<number | null>(null);
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [download, setDownload] = useState<{ active: boolean; done: number; total: number; error: string | null }>({
    active: false,
    done: 0,
    total: manifest.chunkCount,
    error: null,
  });

  const clearIdleTimer = useCallback(() => {
    window.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = 0;
  }, []);

  const scheduleIdle = useCallback((delay: number) => {
    window.clearTimeout(idleTimerRef.current);
    const v = videoRef.current;
    if (!v || v.paused || v.ended) return;
    idleTimerRef.current = window.setTimeout(() => {
      const current = videoRef.current;
      if (!current || current.paused || current.ended) return;
      if (isDraggingRef.current || controlsHoverRef.current || keyboardInControls()) return;
      setIdle(true);
    }, delay);
  }, []);

  const wakeControls = useCallback(() => {
    setIdle(false);
    clearIdleTimer();
    scheduleIdle(2600);
  }, [clearIdleTimer, scheduleIdle]);

  /* 播放源：等 SW 拿到密钥并接管页面后，再把 /media/<id> 交给 <video>。 */
  useEffect(() => {
    const v = videoRef.current;
    if (swState !== 'ready' || !v) return;
    v.src = `/media/${encodeURIComponent(id)}`;
    v.load();
    return () => {
      try { v.pause(); } catch { /* ignore */ }
      v.removeAttribute('src');
      try { v.load(); } catch { /* ignore */ }
    };
  }, [swState, id]);

  /* 卸载时收尾：停掉下载、清掉定时器、释放媒体与密钥。 */
  useEffect(() => {
    return () => {
      clearIdleTimer();
      downloadAbortRef.current?.abort();
      try {
        navigator.serviceWorker?.controller?.postMessage({ type: 'xy:forget-media', id });
      } catch { /* ignore */ }
    };
  }, [clearIdleTimer, id]);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === playerRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const updateBuffered = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const total = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (!total || !v.buffered.length) {
      setBufferedEnd(0);
      return;
    }
    let end = 0;
    for (let i = 0; i < v.buffered.length; i += 1) {
      if (v.buffered.start(i) <= v.currentTime + 0.25) end = Math.max(end, v.buffered.end(i));
    }
    setBufferedEnd(Math.min(end, total));
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || swState !== 'ready' || videoError) return;
    if (v.paused || v.ended) {
      if (v.ended) {
        try { v.currentTime = 0; } catch { /* ignore */ }
      }
      wakeControls();
      const attempt = v.play();
      if (attempt && attempt.catch) {
        attempt.catch(() => { setPlaying(false); setBuffering(false); });
      }
    } else {
      v.pause();
    }
  }, [swState, videoError, wakeControls]);

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) v.volume = 1;
    setMuted(v.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else if (player.requestFullscreen) {
      void player.requestFullscreen().catch(() => {});
    }
  }, []);

  const retryLoad = () => {
    const v = videoRef.current;
    if (!v) return;
    setVideoError(null);
    setBuffering(true);
    setIdle(false);
    try { v.load(); } catch { /* ignore */ }
  };

  /* ───────────── 进度条：Pointer Events（鼠标 + 触屏） ───────────── */

  const fracFromPointer = (event: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = seekRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return clamp01((event.clientX - rect.left) / rect.width);
  };

  const onSeekDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (duration <= 0 || videoError) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    const v = videoRef.current;
    const frac = fracFromPointer(event);
    isDraggingRef.current = true;
    activePointerIdRef.current = event.pointerId;
    dragFracRef.current = frac;
    resumeAfterDragRef.current = !!v && !v.paused && !v.ended;
    if (v && resumeAfterDragRef.current) v.pause();
    setDragFrac(frac);
    setHoverFrac(null);
    setIdle(false);
    clearIdleTimer();
    try { seekRef.current?.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    seekRef.current?.focus({ preventScroll: true });
  };

  const onSeekMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    if (isDraggingRef.current && activePointerIdRef.current === event.pointerId) {
      const frac = fracFromPointer(event);
      dragFracRef.current = frac;
      setDragFrac(frac);
    } else if (!isDraggingRef.current) {
      setHoverFrac(fracFromPointer(event));
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current || event.pointerId !== activePointerIdRef.current) return;
    const v = videoRef.current;
    const frac = fracFromPointer(event);
    dragFracRef.current = frac;
    const wasPlaying = resumeAfterDragRef.current;
    resumeAfterDragRef.current = false;
    isDraggingRef.current = false;
    activePointerIdRef.current = null;
    try { seekRef.current?.releasePointerCapture(event.pointerId); } catch { /* ignore */ }

    if (v && duration > 0) {
      const target = clamp01(frac) * duration;
      try { v.currentTime = Math.min(duration, target); } catch { /* ignore */ }
      setCurrentTime(Math.min(duration, target));
      setBuffering(true);
    }
    setDragFrac(null);
    setHoverFrac(event.pointerType === 'mouse' ? frac : null);
    setIdle(false);
    clearIdleTimer();

    if (wasPlaying && v) {
      const attempt = v.play();
      if (attempt && attempt.catch) {
        attempt.catch(() => { setPlaying(false); setBuffering(false); });
      }
    } else {
      scheduleIdle(2600);
    }
  };

  const cancelDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current || event.pointerId !== activePointerIdRef.current) return;
    const wasPlaying = resumeAfterDragRef.current;
    resumeAfterDragRef.current = false;
    isDraggingRef.current = false;
    activePointerIdRef.current = null;
    dragFracRef.current = null;
    try { seekRef.current?.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    setDragFrac(null);
    setHoverFrac(null);
    const v = videoRef.current;
    if (wasPlaying && v) {
      const attempt = v.play();
      if (attempt && attempt.catch) attempt.catch(() => setPlaying(false));
    }
  };

  /* ───────────── 键盘：空格/K 播放暂停，←/→ 跳 1 秒（Shift 5 秒），M 静音 ───────────── */

  useEffect(() => {
    if (swState !== 'ready') return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const interactive = target && target.closest ? target.closest('button, a') : null;
      if (interactive && (event.key === ' ' || event.key === 'Enter')) return;

      const v = videoRef.current;
      if (!v || videoError) return;
      const key = event.key;

      if (key === ' ' || key === 'k' || key === 'K') {
        if (interactive) return;
        event.preventDefault();
        togglePlay();
      } else if (key === 'm' || key === 'M') {
        event.preventDefault();
        toggleMute();
      } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        if (!(duration > 0)) return;
        event.preventDefault();
        const step = event.shiftKey ? 5 : 1;
        const next = Math.min(duration, Math.max(0, v.currentTime + (key === 'ArrowRight' ? step : -step)));
        setHoverFrac(null);
        try { v.currentTime = next; } catch { /* ignore */ }
        setCurrentTime(next);
        setBuffering(true);
        wakeControls();
      } else if (key === 'Home') {
        if (!(duration > 0)) return;
        event.preventDefault();
        setHoverFrac(null);
        try { v.currentTime = 0; } catch { /* ignore */ }
        setCurrentTime(0);
        setBuffering(true);
        wakeControls();
      } else if (key === 'End') {
        if (!(duration > 0)) return;
        event.preventDefault();
        setHoverFrac(null);
        const targetTime = Math.max(0, duration - 0.05);
        try { v.currentTime = targetTime; } catch { /* ignore */ }
        setCurrentTime(targetTime);
        setBuffering(true);
        wakeControls();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [swState, videoError, duration, togglePlay, toggleMute, wakeControls]);

  /* ───────────── 下载原片：用户明确点击时才完整解密（仅用于保存） ───────────── */

  const downloadOriginal = async () => {
    if (download.active) return;
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownload({ active: true, done: 0, total: manifest.chunkCount, error: null });
    try {
      const key = await importFileKey(keyB64);
      const blob = await decryptWholeMedia(id, key, manifest, {
        signal: controller.signal,
        concurrency: 2,
        // Service Worker 播放时取回并认证过的密文分块存在 Cache Storage；下载先复用它们，缺的块才走网络。
        reusePlaybackCipherCache: true,
        onProgress: (done, total) => setDownload((prev) => ({ ...prev, done, total })),
      });
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = manifest.name;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setDownload({ active: false, done: manifest.chunkCount, total: manifest.chunkCount, error: null });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 410) {
        setDownload({ active: false, done: 0, total: manifest.chunkCount, error: null });
        onExpired();
        return;
      }
      const message = err instanceof DecryptionError
        ? '原片没有通过完整性校验，无法解密。'
        : err instanceof ApiError
          ? (err.status === 404 ? '原片已经不在存储里了。' : err.message)
          : '下载没有完成，请稍后再试。';
      setDownload({ active: false, done: 0, total: manifest.chunkCount, error: message });
    } finally {
      if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
    }
  };

  const downloading = download.active;
  const downloadLabel = downloading ? `正在解密 ${download.done}/${download.total} 块…` : '下载原片';

  /* ───────────── 派生显示值 ───────────── */

  const displayTime = dragFrac !== null ? dragFrac * duration : currentTime;
  const playedFrac = duration > 0 ? clamp01(displayTime / duration) : 0;
  const playedPct = playedFrac * 100;
  const bufferPct = duration > 0 ? clamp01(bufferedEnd / duration) * 100 : 0;
  const tipFrac = dragFrac ?? hoverFrac;
  const tipVisible = tipFrac !== null && duration > 0;
  const seekStyle = { '--seek-p': `${playedPct}%` } as CSSProperties;

  /* ───────────── 不支持流式播放的环境（Safari / iOS / 非安全上下文） ───────────── */

  if (swState === 'unsupported') {
    return (
      <>
        <a className="skip-link" href="#main">跳到主要内容</a>
        <SiteHeader note="端到端加密" />
        <main id="main" className="view-video view-video--unsupported">
          <div className="cinema">
            <div className="unsupported-panel">
              <span className="unsupported-icon" aria-hidden="true"><Film size={26} strokeWidth={1.5} /></span>
              <h1>这个浏览器暂时播放不了加密短片。</h1>
              <p>
                {unsupportedReason ?? '流式解密播放需要 Service Worker 接管媒体的分段加载，目前在桌面 Chrome / Edge / Firefox 与 Android Chrome 上可用。'}
              </p>
              <p className="unsupported-file">{title} · {formatMimeLabel(manifest.mime)} · {formatBytes(manifest.size)}</p>
              <button className="btn btn-paper" type="button" onClick={() => { void downloadOriginal(); }} disabled={downloading}>
                {downloading ? <span className="btn-spinner" aria-hidden="true" /> : <Download size={16} strokeWidth={1.8} aria-hidden="true" />}
                {downloadLabel}
              </button>
              {download.error ? <p className="download-error" role="alert">{download.error}</p> : null}
            </div>
          </div>
        </main>
      </>
    );
  }

  if (swState === 'preparing') {
    return (
      <>
        <a className="skip-link" href="#main">跳到主要内容</a>
        <SiteHeader note="端到端加密" />
        <main id="main" className="view-video">
          <div className="cinema">
            <div className="player player--preparing" role="status" aria-live="polite">
              <span className="buffer-indicator buffer-indicator--static">
                <span className="spinner spinner-dark" aria-hidden="true" />
                <span>正在准备流式解密…</span>
              </span>
            </div>
            <div className="cinema-caption">
              <div className="label-text">
                <h1 className="work-title work-title--dark">{title}</h1>
                <p className="work-meta work-meta--dark">
                  <span>短片</span><span>{formatMimeLabel(manifest.mime)}</span><span>{formatBytes(manifest.size)}</span>
                </p>
              </div>
            </div>
          </div>
        </main>
      </>
    );
  }

  /* ───────────── 正式播放器 ───────────── */

  const showBigPlay = !playing && !videoError && !buffering && dragFrac === null;

  return (
    <>
      <a className="skip-link" href="#main">跳到主要内容</a>
      <SiteHeader note="端到端加密" />
      <main id="main" className="view-video">
        <div className="cinema">
          <div
            ref={playerRef}
            className={`player${playing ? ' is-playing' : ''}${idle ? ' is-idle' : ''}${muted ? ' is-muted' : ''}${videoError ? ' is-error' : ''}`}
            id="player"
            data-state={playing ? 'playing' : 'paused'}
            onPointerMove={(event) => {
              controlsHoverRef.current = !!(event.target as Element).closest?.('.seek, .ctl');
              wakeControls();
            }}
            onPointerDown={(event) => {
              controlsHoverRef.current = !!(event.target as Element).closest?.('.seek, .ctl');
              wakeControls();
            }}
            onPointerUp={(event) => {
              if (event.pointerType !== 'mouse') controlsHoverRef.current = false;
              scheduleIdle(2600);
            }}
            onPointerCancel={(event) => {
              if (event.pointerType !== 'mouse') controlsHoverRef.current = false;
              scheduleIdle(2600);
            }}
            onPointerLeave={() => {
              controlsHoverRef.current = false;
              scheduleIdle(700);
            }}
          >
            <video
              ref={videoRef}
              preload="metadata"
              playsInline
              aria-label={`短片：${title}`}
              onClick={togglePlay}
              onLoadedMetadata={(event) => {
                const d = event.currentTarget.duration;
                setDuration(Number.isFinite(d) && d > 0 ? d : 0);
                setCurrentTime(event.currentTarget.currentTime || 0);
              }}
              onDurationChange={(event) => {
                const d = event.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) setDuration(d);
              }}
              onTimeUpdate={(event) => {
                if (!isDraggingRef.current) setCurrentTime(event.currentTarget.currentTime);
              }}
              onProgress={updateBuffered}
              onPlay={() => {
                setPlaying(true);
                setEnded(false);
                wakeControls();
              }}
              onPlaying={() => {
                setPlaying(true);
                setBuffering(false);
                setIdle(false);
                wakeControls();
              }}
              onPause={() => {
                setPlaying(false);
                setBuffering(false);
                setIdle(false);
                clearIdleTimer();
              }}
              onEnded={() => {
                setPlaying(false);
                setEnded(true);
                setBuffering(false);
                setIdle(false);
                clearIdleTimer();
                setCurrentTime(duration);
              }}
              onWaiting={() => {
                const v = videoRef.current;
                if (v && !v.paused && !v.ended) setBuffering(true);
              }}
              onSeeking={() => setBuffering(true)}
              onSeeked={(event) => {
                updateBuffered();
                // 已拿到目标帧（暂停时也至少要有当前帧）：结束缓冲提示，让画面/播放键立刻回来。
                if (event.currentTarget.readyState >= 2) setBuffering(false);
              }}
              onCanPlay={() => setBuffering(false)}
              onLoadedData={() => {
                setBuffering(false);
                setVideoError(null);
                updateBuffered();
              }}
              onVolumeChange={(event) => setMuted(event.currentTarget.muted || event.currentTarget.volume === 0)}
              onError={(event) => {
                if (!event.currentTarget.error) return;
                setVideoError('这段短片没有加载成功。可能是当前浏览器不支持它的编码，或者链接已过期、内容损坏。可以下载原片后用本地播放器观看。');
                setPlaying(false);
                setBuffering(false);
                setIdle(false);
                clearIdleTimer();
              }}
            />

            {buffering && !videoError ? (
              <div className="buffer-indicator" aria-hidden="true">
                <span className="spinner spinner-dark" />
                <span>正在解密…</span>
              </div>
            ) : null}

            {showBigPlay ? (
              <button className="big-play" type="button" onClick={togglePlay} aria-label={ended ? '重新播放' : '播放'}>
                <Play size={24} strokeWidth={0} fill="currentColor" aria-hidden="true" />
              </button>
            ) : null}

            {videoError ? (
              <div className="video-error" role="alert">
                <p>{videoError}</p>
                <button className="btn btn-outline-dark" type="button" onClick={retryLoad}>重试加载</button>
              </div>
            ) : null}

            <div className="controls" id="controls" aria-hidden={videoError ? true : undefined}>
              <div
                ref={seekRef}
                className={`seek${dragFrac !== null ? ' is-dragging' : ''}`}
                role="slider"
                tabIndex={0}
                aria-label="播放进度"
                aria-valuemin={0}
                aria-valuemax={Math.round(duration * 10) / 10}
                aria-valuenow={Number(Math.min(duration, Math.max(0, displayTime)).toFixed(1))}
                aria-valuetext={`${fmtTime(displayTime)} / ${fmtTime(duration)}`}
                style={seekStyle}
                onPointerDown={onSeekDown}
                onPointerMove={onSeekMove}
                onPointerUp={finishDrag}
                onPointerCancel={cancelDrag}
                onPointerLeave={() => { if (!isDraggingRef.current) setHoverFrac(null); }}
              >
                <span className="seek-tip" hidden={!tipVisible} style={{ left: `${(tipFrac ?? 0) * 100}%` }} aria-hidden="true">
                  {fmtTime((tipFrac ?? 0) * duration)}
                </span>
                <div className="seek-track">
                  <span className="seek-buffer" style={{ width: `${bufferPct}%` }} />
                  <span className="seek-played" style={{ width: `${playedPct}%` }} />
                </div>
                <span className="seek-thumb" />
              </div>

              <div className="controls-row">
                <div className="controls-group">
                  <button className="ctl" type="button" onClick={togglePlay} aria-label={playing ? '暂停' : '播放'}>
                    {playing ? (
                      <Pause size={20} strokeWidth={0} fill="currentColor" aria-hidden="true" />
                    ) : (
                      <Play size={20} strokeWidth={0} fill="currentColor" aria-hidden="true" />
                    )}
                  </button>
                  <span className="time">
                    <span>{fmtTime(displayTime)}</span>
                    <span className="time-sep">/</span>
                    <span className="time-total">{fmtTime(duration)}</span>
                  </span>
                </div>
                <div className="controls-group">
                  <button className="ctl" type="button" onClick={toggleMute} aria-label={muted ? '取消静音' : '静音'}>
                    {muted ? <VolumeX size={19} strokeWidth={1.8} aria-hidden="true" /> : <Volume2 size={19} strokeWidth={1.8} aria-hidden="true" />}
                  </button>
                  <button
                    className="ctl"
                    type="button"
                    onClick={toggleFullscreen}
                    aria-label={fullscreen ? '退出全屏' : '全屏'}
                    aria-pressed={fullscreen}
                  >
                    <Maximize size={18} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="cinema-caption">
            <div className="label-text">
              <h1 className="work-title work-title--dark">{title}</h1>
              <p className="work-meta work-meta--dark">
                <span>短片</span>
                <span>{fmtTime(duration) !== '0:00' ? fmtTime(duration) : '—'}</span>
                <span>{formatMimeLabel(manifest.mime)} · {formatBytes(manifest.size)}</span>
              </p>
            </div>
            <button className="text-action text-action--dark" type="button" onClick={() => { void downloadOriginal(); }} disabled={downloading}>
              {downloading ? (
                <span className="spinner spinner-xs" aria-hidden="true" />
              ) : (
                <Download size={15} strokeWidth={1.8} aria-hidden="true" />
              )}
              {downloadLabel}
            </button>
          </div>
          {download.error ? <p className="download-error" role="alert">{download.error}</p> : null}
        </div>
      </main>
    </>
  );
}
