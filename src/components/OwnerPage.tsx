import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check, Clock3, Copy, Film, Plus } from 'lucide-react';
import { SiteHeader } from './SiteHeader';
import { useDocumentTitle, useTone } from '../lib/hooks';
import { ApiError, getAuthStatus, getConfig, loginOwner, type KdfInfo } from '../lib/api';
import { deriveOwnerCredential } from '../lib/crypto-core';
import { captureVideoPoster, createImagePreview } from '../lib/preview';
import { uploadEncryptedFile, validateSelectedFile } from '../lib/upload';
import { formatBytes, ttlLabel, type MediaKind } from '../shared/format';

type Phase = 'checking' | 'locked' | 'upload' | 'uploading' | 'sent';

interface SentData {
  link: string;
  title: string;
  name: string;
  sizeText: string;
  kind: MediaKind;
  previewUrl: string | null;
  ttlHours: number;
}

interface UploadingState {
  name: string;
  percent: number;
  stage: string;
}

function CardHead({ status }: { status?: string }) {
  return (
    <div className="card-head">
      <span className="seal seal-sm" aria-hidden="true">显</span>
      <span className="card-title">主人暗房</span>
      {status ? (
        <span className="status-tag">
          {status === '已解锁' ? <span className="live-dot" aria-hidden="true" /> : null}
          {status}
        </span>
      ) : null}
    </div>
  );
}

function legacyCopy(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.left = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

export function OwnerPage() {
  useTone('light');
  useDocumentTitle('显影 · 主人暗房');

  const [phase, setPhase] = useState<Phase>('checking');
  const [ttlHours, setTtlHours] = useState(168);
  const [kdf, setKdf] = useState<KdfInfo | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);

  const [password, setPassword] = useState('');
  const [lockError, setLockError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [dragOver, setDragOver] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [uploading, setUploading] = useState<UploadingState | null>(null);
  const [sent, setSent] = useState<SentData | null>(null);

  const [copied, setCopied] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');

  const passRef = useRef<HTMLInputElement>(null);
  const chooseRef = useRef<HTMLButtonElement>(null);
  const sentRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const focusAfter = useRef<'choose' | 'sent' | 'pass' | null>(null);
  const copyTimerRef = useRef(0);
  const sentPreviewRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const ttl = ttlLabel(ttlHours);

  /* 初始：取公开 TTL 与主人会话状态（HttpOnly Cookie 是否仍有效） */
  useEffect(() => {
    let alive = true;
    getConfig()
      .then((cfg) => { if (alive) setTtlHours(cfg.ttlHours); })
      .catch(() => { /* TTL 取默认值；不阻塞解锁 */ });
    getAuthStatus()
      .then((status) => {
        if (!alive) return;
        setKdf(status.kdf);
        setSetupError(null);
        setPhase(status.authenticated ? 'upload' : 'locked');
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setSetupError(err instanceof ApiError ? err.message : '暂时无法连接服务器，请检查网络后再试。');
        setPhase('locked');
      });
    return () => { alive = false; };
  }, []);

  /* 页面卸载时清理本地预览 URL */
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(copyTimerRef.current);
      if (sentPreviewRef.current) URL.revokeObjectURL(sentPreviewRef.current);
    };
  }, []);

  /* 状态切换后的焦点：解锁后落在「选择文件」，上传完成落在结果卡片，会话过期回到密码框 */
  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    if (target === 'choose' && phase === 'upload') {
      focusAfter.current = null;
      chooseRef.current?.focus({ preventScroll: true });
    } else if (target === 'sent' && phase === 'sent') {
      focusAfter.current = null;
      sentRef.current?.focus({ preventScroll: true });
    } else if (target === 'pass' && phase === 'locked') {
      focusAfter.current = null;
      passRef.current?.focus({ preventScroll: true });
    }
  }, [phase]);

  /* 上传中离开页面前提醒一次 */
  useEffect(() => {
    if (phase !== 'uploading') return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [phase]);

  /* 拖到上传卡以外时不要让浏览器直接打开文件 */
  useEffect(() => {
    if (phase !== 'upload') return;
    const prevent = (event: globalThis.DragEvent) => event.preventDefault();
    document.addEventListener('dragover', prevent);
    document.addEventListener('drop', prevent);
    return () => {
      document.removeEventListener('dragover', prevent);
      document.removeEventListener('drop', prevent);
    };
  }, [phase]);

  const adoptSentPreview = useCallback((url: string | null) => {
    if (sentPreviewRef.current && sentPreviewRef.current !== url) URL.revokeObjectURL(sentPreviewRef.current);
    sentPreviewRef.current = url && url.startsWith('blob:') ? url : null;
  }, []);

  const handleUnlock = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || !kdf) return;
    if (!password.trim()) {
      setLockError('请先输入密码。');
      passRef.current?.focus();
      return;
    }
    setLockError(null);
    setSubmitting(true);
    try {
      // PBKDF2 只在浏览器里运行；发出的是拉伸后的凭据，不是密码本身。
      const credential = await deriveOwnerCredential(password, kdf.salt, kdf.iterations);
      await loginOwner(credential);
      if (!mountedRef.current) return;
      setPassword('');
      focusAfter.current = 'choose';
      setPhase('upload');
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError) {
        if (err.status === 401) setLockError('密码不对，再试一次。');
        else setLockError(err.message || '解锁失败，请稍后再试。');
      } else {
        setLockError('解锁失败，请稍后再试。');
      }
      passRef.current?.focus();
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleFile = async (file: File | null | undefined) => {
    if (!file || phase !== 'upload') return;
    const check = validateSelectedFile(file);
    if (!check.ok) {
      setSelectionError(check.message);
      return;
    }
    setSelectionError(null);
    setCopyStatus('');
    setCopied(false);

    const previewUrl = check.value.kind === 'image' ? createImagePreview(file) : null;
    setUploading({ name: file.name, percent: 0, stage: '正在准备加密…' });
    setPhase('uploading');

    try {
      const result = await uploadEncryptedFile(file, (progress) => {
        if (mountedRef.current) setUploading({ name: file.name, percent: progress.percent, stage: progress.stage });
      });
      if (!mountedRef.current) {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        return;
      }
      adoptSentPreview(previewUrl);
      setSent({
        link: result.link,
        title: result.title,
        name: result.manifest.name,
        sizeText: formatBytes(result.manifest.size),
        kind: result.manifest.kind,
        previewUrl,
        ttlHours: result.ttlHours,
      });
      setUploading(null);
      focusAfter.current = 'sent';
      setPhase('sent');

      if (result.manifest.kind === 'video') {
        // 只在本机截一帧做结果卡片的小预览，不参与上传，也不影响链接与解密。
        void captureVideoPoster(file).then((poster) => {
          if (!poster || !mountedRef.current) return;
          setSent((prev) => (prev && prev.link === result.link ? { ...prev, previewUrl: poster } : prev));
        });
      }
    } catch (err) {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      if (!mountedRef.current) return;
      setUploading(null);
      if (err instanceof ApiError && err.status === 401) {
        setLockError('解锁状态已过期，请重新输入密码。');
        focusAfter.current = 'pass';
        setPhase('locked');
        return;
      }
      setSelectionError(err instanceof Error && err.message ? err.message : '上传没有完成，请重新选择文件再试。');
      setPhase('upload');
    }
  };

  const onPickClick = () => {
    if (phase !== 'upload') return;
    fileInputRef.current?.click();
  };

  const onDropzoneKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onPickClick();
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void handleFile(file);
  };

  const sendAgain = () => {
    adoptSentPreview(null);
    setSent(null);
    setSelectionError(null);
    setCopyStatus('');
    setCopied(false);
    focusAfter.current = 'choose';
    setPhase('upload');
  };

  const copyLink = async () => {
    if (!sent) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(sent.link);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) ok = legacyCopy(sent.link);
    window.clearTimeout(copyTimerRef.current);
    if (ok) {
      setCopied(true);
      setCopyStatus('链接已复制到剪贴板。');
      copyTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        setCopied(false);
        setCopyStatus('');
      }, 2400);
    } else {
      setCopied(false);
      setCopyStatus('复制失败，请长按或手动选择链接复制。');
    }
  };

  return (
    <>
      <a className="skip-link" href="#main">跳到主要内容</a>
      <SiteHeader note="仅主人可上传" />
      <main id="main" className="view-owner">
        <div className="owner-poster">
          <h1 className="display">
            一帧，<br />展{ttl}。
          </h1>
          <p className="owner-lead">
            <span>一张照片，或一段短片。在浏览器里完成加密，</span>
            <span>生成一个只属于它的链接；{ttl}后，自动收起。</span>
          </p>
        </div>

        <div className="owner-panel">
          {phase === 'checking' ? (
            <div className="card checking-card" role="status" aria-live="polite">
              <CardHead />
              <div className="checking-inline"><span className="spinner spinner-sm" aria-hidden="true" />正在确认暗房…</div>
            </div>
          ) : null}

          {phase === 'locked' ? (
            <div className="card">
              <CardHead />
              <h2 className="card-h">输入密码，开始显影。</h2>
              <p className="card-p">只有你知道的密码，才能打开上传。</p>
              {setupError ? (
                <div className="setup-error" role="alert">
                  <p>{setupError}</p>
                  <button className="btn btn-ink btn-block" type="button" onClick={() => location.reload()}>重新连接</button>
                </div>
              ) : kdf ? (
                <form onSubmit={handleUnlock} noValidate>
                  <label className="field-label" htmlFor="ownerPass">主人密码</label>
                  <input
                    ref={passRef}
                    className="line-input"
                    id="ownerPass"
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    placeholder="输入密码"
                    value={password}
                    onChange={(event) => {
                      setPassword(event.target.value);
                      if (lockError) setLockError(null);
                    }}
                    aria-invalid={lockError ? 'true' : undefined}
                    aria-describedby={lockError ? 'lockError' : undefined}
                    disabled={submitting}
                    required
                  />
                  {lockError ? <p className="field-error" id="lockError" role="alert">{lockError}</p> : null}
                  <button className="btn btn-ink btn-block" type="submit" disabled={submitting}>
                    {submitting ? (<><span className="btn-spinner" aria-hidden="true" />正在校验…</>) : '解锁'}
                  </button>
                </form>
              ) : (
                <div className="checking-inline"><span className="spinner spinner-sm" aria-hidden="true" />正在确认站点配置…</div>
              )}
              <p className="card-foot">端到端加密 · 密钥不会离开你的设备</p>
            </div>
          ) : null}

          {phase === 'upload' ? (
            <div className="card">
              <CardHead status="已解锁" />
              <h2 className="card-h">选这一帧上墙。</h2>
              <div
                className={`drop${dragOver ? ' is-over' : ''}`}
                role="button"
                tabIndex={0}
                aria-label="选择或拖入要上传的图片或短片"
                onClick={onPickClick}
                onKeyDown={onDropzoneKey}
                onDragEnter={(event) => { event.preventDefault(); setDragOver(true); }}
                onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragOver(true); }}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false); }}
                onDrop={onDrop}
              >
                <span className="drop-icon" aria-hidden="true"><Plus size={18} strokeWidth={1.6} /></span>
                <p className="drop-title">把图片或短片拖到这里</p>
                <p className="drop-sub">图片不超过 20MB · 短片不超过 100MB</p>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                hidden
                accept="image/jpeg,image/png,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime,.jpg,.jpeg,.png,.webp,.gif,.avif,.mp4,.webm,.mov"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void handleFile(file);
                }}
              />
              {selectionError ? <p className="field-error upload-error" role="alert">{selectionError}</p> : null}
              <button ref={chooseRef} className="btn btn-ink btn-block" type="button" onClick={onPickClick}>选择文件</button>
              <p className="formats">JPEG · PNG · WebP · GIF · AVIF ／ MP4 · WebM · MOV</p>
              <p className="card-foot">端到端加密 · 上传后只显示一次链接</p>
            </div>
          ) : null}

          {phase === 'uploading' && uploading ? (
            <div className="card">
              <CardHead status="已解锁" />
              <h2 className="card-h">正在挂上墙…</h2>
              <div className="uploading" role="group" aria-label="上传进度">
                <span className="spinner" aria-hidden="true" />
                <p className="uploading-title">{uploading.stage}</p>
                <p className="uploading-name" title={uploading.name}>{uploading.name}</p>
                <div
                  className="progress"
                  role="progressbar"
                  aria-label="加密并上传进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={uploading.percent}
                >
                  <span className="progress-fill" style={{ width: `${uploading.percent}%` }} />
                </div>
                <p className="uploading-pct" aria-hidden="true">{uploading.percent}%</p>
              </div>
              <p className="card-foot">逐块加密并写入存储 · 不会把整个文件留在内存里</p>
            </div>
          ) : null}

          {phase === 'sent' && sent ? (
            <div className="card" ref={sentRef} tabIndex={-1} aria-labelledby="sentHeading">
              <CardHead status="已上墙" />
              <h2 className="card-h" id="sentHeading">已经挂上墙了。</h2>
              <p className="card-p">把链接交给想给的人。它只显示这一次。</p>

              <div className="sent-media">
                {sent.previewUrl ? (
                  <img className="sent-thumb" src={sent.previewUrl} alt="" />
                ) : (
                  <span className="sent-thumb sent-thumb--placeholder" aria-hidden="true"><Film size={22} strokeWidth={1.6} /></span>
                )}
                <div className="sent-info">
                  <p className="sent-title">{sent.title}</p>
                  <p className="sent-meta">{sent.name} · {sent.sizeText}</p>
                </div>
              </div>

              <p className="field-label">分享链接 · 仅显示一次</p>
              <div className="link-box">
                <code className="share-link" tabIndex={0}>{sent.link}</code>
                <button
                  className={`icon-btn${copied ? ' is-copied' : ''}`}
                  type="button"
                  aria-label={copied ? '已复制分享链接' : '复制分享链接'}
                  onClick={() => { void copyLink(); }}
                >
                  {copied ? <Check size={17} strokeWidth={1.8} aria-hidden="true" /> : <Copy size={17} strokeWidth={1.8} aria-hidden="true" />}
                </button>
              </div>
              <p className="warn"><span className="warn-dot" aria-hidden="true" /><span>关闭页面后将无法再次查看这条链接，请先保存到安全的地方。</span></p>
              <div className="sent-actions">
                <button className="btn btn-ink" type="button" onClick={sendAgain}>再传一帧</button>
                <span className="expiry-note"><Clock3 size={14} strokeWidth={1.7} aria-hidden="true" />{ttlLabel(sent.ttlHours)}后自动失效</span>
              </div>
              <p className="sr-only" role="status" aria-live="polite">{copyStatus}</p>
              <p className="card-foot">端到端加密 · 链接里的密钥不会发送给服务器</p>
            </div>
          ) : null}
        </div>
      </main>
    </>
  );
}
