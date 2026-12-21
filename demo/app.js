/* 显影 · 风格原型交互
   注意：这是纯前端演示，不包含真实加密、上传或网络请求。 */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const body = document.body;
  const themeColor = $('#themeColor');
  const headNoteText = $('#headNoteText');
  const viewEls = Object.fromEntries($$('.view').map((el) => [el.dataset.view, el]));
  const dockButtons = $$('.dock-btn');
  const darkQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const THEME_COLORS = { light: '#FBFBF8', dark: '#0F0F0E' };

  const ownerStates = {
    lock: $('#stateLock'),
    upload: $('#stateUpload'),
    sent: $('#stateSent'),
  };

  let currentView = 'owner';
  let ownerState = 'lock';
  let unlocked = false;
  let sentData = null;

  /* ───────────── 画面路由 ───────────── */

  const CHROME = {
    owner: { note: '仅主人可上传', title: '显影 · 主人暗房' },
    photo: { note: '端到端加密', title: '潮汐之间 · 显影' },
    video: { note: '端到端加密', title: '花开的时候 · 显影' },
    expired: { note: '链接已过期', title: '链接已过期 · 显影' },
  };

  function updateChrome() {
    const meta = CHROME[currentView];
    headNoteText.textContent = meta.note;
    document.title = meta.title;

    let active = currentView;
    if (currentView === 'owner') active = ownerState === 'sent' ? 'sent' : 'owner';
    for (const btn of dockButtons) {
      if (btn.dataset.goto === active) btn.setAttribute('aria-current', 'true');
      else btn.removeAttribute('aria-current');
    }
  }

  /* 日间 / 夜间：展厅跟随系统明暗；短片是暗室，无论系统明暗都保持暗色。 */
  function applyTone() {
    const dark = currentView === 'video' || !!(darkQuery && darkQuery.matches);
    const tone = dark ? 'dark' : 'light';
    document.documentElement.dataset.tone = tone;
    body.dataset.tone = tone;
    themeColor.setAttribute('content', THEME_COLORS[tone]);
  }

  function setView(name) {
    if (name !== 'owner' && uploadActive) cancelUpload();
    if (currentView === 'video' && name !== 'video') leaveVideo();
    currentView = name;
    for (const [key, el] of Object.entries(viewEls)) el.hidden = key !== name;
    body.dataset.view = name;
    applyTone();
    updateChrome();
    window.scrollTo(0, 0);
    if (name === 'video') enterVideo();
  }

  function setOwnerState(state) {
    if (!(state === 'upload' && ownerState === 'upload')) {
      if (uploadActive) cancelUpload();
      else resetUploadUI();
    }
    ownerState = state;
    for (const [key, el] of Object.entries(ownerStates)) el.hidden = key !== state;
    updateChrome();
  }

  function setHash(hash) {
    const target = '#' + hash;
    if (location.hash === target) return;
    try {
      history.replaceState(null, '', target);
    } catch (err) {
      location.hash = hash;
    }
  }

  function go(target) {
    const hash = '#' + target;
    if (location.hash !== hash) {
      try {
        location.hash = target;
        return;
      } catch (err) { /* fall through */ }
    }
    routeFromHash();
  }

  function routeFromHash() {
    const raw = (location.hash || '').replace(/^#\/?/, '');

    if (raw === 'sent') {
      setView('owner');
      applySentData();
      setOwnerState('sent');
      return;
    }
    if (raw === 'upload' && unlocked) {
      setView('owner');
      setOwnerState('upload');
      return;
    }
    if (raw === 'photo' || raw === 'video' || raw === 'expired') {
      setView(raw);
      return;
    }

    setView('owner');
    setOwnerState('lock');
    if (raw !== '' && raw !== 'owner') setHash('owner');
  }

  for (const btn of dockButtons) {
    btn.addEventListener('click', () => go(btn.dataset.goto));
  }
  window.addEventListener('hashchange', routeFromHash);
  if (darkQuery) {
    const onSchemeChange = () => applyTone();
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', onSchemeChange);
    else if (darkQuery.addListener) darkQuery.addListener(onSchemeChange);
  }

  /* ───────────── 主人：解锁 ───────────── */

  const lockForm = $('#lockForm');
  const passInput = $('#ownerPass');
  const lockError = $('#lockError');

  passInput.addEventListener('input', () => {
    if (!lockError.hidden) {
      lockError.hidden = true;
      passInput.removeAttribute('aria-invalid');
    }
  });

  lockForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!passInput.value.trim()) {
      lockError.textContent = '请先输入密码。';
      lockError.hidden = false;
      passInput.setAttribute('aria-invalid', 'true');
      passInput.focus();
      return;
    }
    lockError.hidden = true;
    passInput.removeAttribute('aria-invalid');
    unlocked = true;
    passInput.value = '';
    setOwnerState('upload');
    setHash('upload');
    requestAnimationFrame(() => chooseBtn.focus({ preventScroll: true }));
  });

  /* ───────────── 主人：上传（原型模拟） ───────────── */

  const dropZone = $('#dropZone');
  const fileInput = $('#fileInput');
  const chooseBtn = $('#chooseBtn');
  const formatsEl = $('#formats');
  const uploadError = $('#uploadError');
  const uploadProgress = $('#uploadProgress');
  const uploadStage = $('#uploadStage');
  const uploadName = $('#uploadName');
  const progressTrack = $('#progressTrack');
  const progressFill = $('#progressFill');
  const uploadPct = $('#uploadPct');

  const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'];
  const VIDEO_EXT = ['mp4', 'webm', 'mov'];
  const MB = 1024 * 1024;

  let uploadActive = false;
  let uploadToken = 0;
  let uploadRaf = 0;
  let uploadStarted = 0;
  let pendingFile = null;
  let pendingKind = null;

  function resetUploadUI() {
    uploadActive = false;
    pendingFile = null;
    pendingKind = null;
    if (uploadRaf) cancelAnimationFrame(uploadRaf);
    uploadRaf = 0;
    uploadProgress.hidden = true;
    dropZone.hidden = false;
    chooseBtn.hidden = false;
    formatsEl.hidden = false;
    uploadError.hidden = true;
    progressFill.style.width = '0%';
    uploadPct.textContent = '0%';
    progressTrack.setAttribute('aria-valuenow', '0');
    fileInput.value = '';
  }

  function cancelUpload() {
    uploadToken += 1;
    resetUploadUI();
  }

  function showUploadError(message) {
    uploadError.textContent = message;
    uploadError.hidden = false;
  }

  function kindOf(file) {
    const type = (file.type || '').toLowerCase();
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (type.startsWith('image/') || IMAGE_EXT.includes(ext)) return 'image';
    if (type.startsWith('video/') || VIDEO_EXT.includes(ext)) return 'video';
    return null;
  }

  function handleFile(file) {
    if (!file || uploadActive) return;
    uploadError.hidden = true;
    const kind = kindOf(file);
    if (!kind) {
      showUploadError('只支持 JPG、PNG、WebP、GIF、AVIF 图片，或 MP4、WebM、MOV 短片。');
      return;
    }
    if (kind === 'image' && file.size > 20 * MB) {
      showUploadError('这张图片超过 20MB 上限，请压缩后再试。');
      return;
    }
    if (kind === 'video' && file.size > 100 * MB) {
      showUploadError('这段短片超过 100MB 上限，请压缩后再试。');
      return;
    }
    startFakeUpload(file, kind);
  }

  function startFakeUpload(file, kind) {
    uploadActive = true;
    pendingFile = file;
    pendingKind = kind;
    const token = ++uploadToken;
    uploadStarted = performance.now();

    uploadError.hidden = true;
    dropZone.hidden = true;
    chooseBtn.hidden = true;
    formatsEl.hidden = true;
    uploadProgress.hidden = false;
    uploadName.textContent = file.name;
    uploadName.title = file.name;
    uploadStage.textContent = '正在浏览器里加密…';
    progressFill.style.width = '0%';
    uploadPct.textContent = '0%';
    progressTrack.setAttribute('aria-valuenow', '0');

    const DURATION = 1500;
    const tick = (now) => {
      if (token !== uploadToken) return;
      const t = Math.min(1, (now - uploadStarted) / DURATION);
      const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const pct = Math.round(eased * 100);
      progressFill.style.width = pct + '%';
      uploadPct.textContent = pct + '%';
      progressTrack.setAttribute('aria-valuenow', String(pct));
      uploadStage.textContent = t < 0.62 ? '正在浏览器里加密…' : '正在写入存储…';
      if (t < 1) {
        uploadRaf = requestAnimationFrame(tick);
      } else {
        finishFakeUpload(token);
      }
    };
    uploadRaf = requestAnimationFrame(tick);
  }

  function finishFakeUpload(token) {
    if (token !== uploadToken || !pendingFile) return;
    if (currentView !== 'owner' || ownerState !== 'upload') return;
    const file = pendingFile;
    const kind = pendingKind;

    if (sentData && sentData.previewUrl) URL.revokeObjectURL(sentData.previewUrl);
    sentData = {
      title: file.name.replace(/\.[^.]+$/, '').trim() || file.name,
      file,
      kind,
      previewUrl: kind === 'image' ? URL.createObjectURL(file) : null,
      link: makeFakeLink(),
    };
    resetUploadUI();
    applySentData();
    setOwnerState('sent');
    setHash('sent');
    copyStatus.textContent = '上传完成，分享链接已生成。';
    requestAnimationFrame(() => ownerStates.sent.focus({ preventScroll: true }));
  }

  function pickViaDialog() {
    if (uploadActive) return;
    fileInput.click();
  }

  chooseBtn.addEventListener('click', pickViaDialog);
  dropZone.addEventListener('click', pickViaDialog);
  dropZone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pickViaDialog();
    }
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (file) handleFile(file);
  });

  dropZone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dropZone.classList.add('is-over');
  });
  dropZone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    dropZone.classList.add('is-over');
  });
  dropZone.addEventListener('dragleave', (event) => {
    if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('is-over');
  });
  dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropZone.classList.remove('is-over');
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) handleFile(file);
  });
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('drop', (event) => event.preventDefault());

  /* ───────────── 上传完成卡 ───────────── */

  const sentThumb = $('#sentThumb');
  const sentTitle = $('#sentTitle');
  const sentMeta = $('#sentMeta');
  const shareLink = $('#shareLink');
  const copyBtn = $('#copyBtn');
  const copyStatus = $('#copyStatus');
  const againBtn = $('#againBtn');

  const DEFAULT_SENT = {
    title: sentTitle.textContent,
    meta: sentMeta.textContent,
    thumb: sentThumb.getAttribute('src'),
    alt: sentThumb.getAttribute('alt'),
    link: shareLink.textContent,
  };

  let copyTimer = 0;

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < MB) return Math.round(bytes / 1024) + ' KB';
    return (bytes / MB).toFixed(1) + ' MB';
  }

  function randomString(length, alphabet) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
    return out;
  }

  function makeFakeLink() {
    const id = randomString(10, 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789');
    const key = randomString(24, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_');
    return 'https://xianying.example/s/' + id + '#k=' + key;
  }

  function resetCopyState() {
    clearTimeout(copyTimer);
    copyBtn.classList.remove('is-copied');
    copyBtn.setAttribute('aria-label', '复制分享链接');
    copyStatus.textContent = '';
  }

  function applySentData() {
    if (sentData) {
      sentTitle.textContent = sentData.title;
      sentMeta.textContent = sentData.file.name + ' · ' + formatBytes(sentData.file.size);
      if (sentData.previewUrl) {
        sentThumb.src = sentData.previewUrl;
        sentThumb.alt = '上传图片的预览';
      } else {
        sentThumb.src = './assets/bloom-poster.jpg';
        sentThumb.alt = '短片预览（示意）';
      }
      shareLink.textContent = sentData.link;
      shareLink.title = sentData.link;
      copyBtn.dataset.link = sentData.link;
    } else {
      sentTitle.textContent = DEFAULT_SENT.title;
      sentMeta.textContent = DEFAULT_SENT.meta;
      sentThumb.src = DEFAULT_SENT.thumb;
      sentThumb.alt = DEFAULT_SENT.alt;
      shareLink.textContent = DEFAULT_SENT.link;
      shareLink.title = DEFAULT_SENT.link;
      copyBtn.dataset.link = DEFAULT_SENT.link;
    }
    resetCopyState();
  }

  function legacyCopy(text) {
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
    } catch (err) { ok = false; }
    area.remove();
    return ok;
  }

  async function copyShareLink() {
    const link = copyBtn.dataset.link || shareLink.textContent;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(link);
        ok = true;
      }
    } catch (err) { ok = false; }
    if (!ok) ok = legacyCopy(link);

    clearTimeout(copyTimer);
    if (ok) {
      copyBtn.classList.add('is-copied');
      copyBtn.setAttribute('aria-label', '已复制分享链接');
      copyStatus.textContent = '链接已复制到剪贴板。';
      copyTimer = setTimeout(resetCopyState, 2400);
    } else {
      copyBtn.classList.remove('is-copied');
      copyBtn.setAttribute('aria-label', '复制分享链接');
      copyStatus.textContent = '复制失败，请长按或手动选择链接复制。';
    }
  }

  copyBtn.addEventListener('click', copyShareLink);

  againBtn.addEventListener('click', () => {
    setOwnerState('upload');
    setHash('upload');
    requestAnimationFrame(() => chooseBtn.focus({ preventScroll: true }));
  });

  /* ───────────── 短片播放器 ───────────── */

  const player = $('#player');
  const video = $('#video');
  const bigPlay = $('#bigPlay');
  const playBtn = $('#playBtn');
  const muteBtn = $('#muteBtn');
  const fsBtn = $('#fsBtn');
  const seek = $('#seek');
  const seekTip = $('#seekTip');
  const seekBuffer = $('#seekBuffer');
  const seekPlayed = $('#seekPlayed');
  const seekThumb = $('#seekThumb');
  const timeNow = $('#timeNow');
  const timeTotal = $('#timeTotal');
  const controls = $('#controls');
  const videoError = $('#videoError');

  let isDragging = false;
  let dragFrac = null;
  let hoverFrac = null;
  let activePointerId = null;
  let resumeAfterDrag = false;
  let idleTimer = 0;
  let controlsHover = false;
  let videoFailed = false;
  let duration = 0;

  function fmtTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) seconds = 0;
    const s = Math.floor(seconds);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function isPlaying() {
    return !video.paused && !video.ended;
  }

  function updateDuration() {
    duration = isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    timeTotal.textContent = fmtTime(duration);
    updateSeekUI();
  }

  function updateSeekUI() {
    const playFrac = duration ? Math.min(1, Math.max(0, video.currentTime / duration)) : 0;
    const frac = isDragging && dragFrac !== null ? dragFrac : playFrac;
    const pct = (frac * 100).toFixed(3) + '%';
    seek.style.setProperty('--seek-p', pct);
    seekPlayed.style.width = pct;
    timeNow.textContent = fmtTime(frac * duration);
    seek.setAttribute('aria-valuemax', String(Math.round(duration * 10) / 10));
    seek.setAttribute('aria-valuenow', (frac * duration).toFixed(1));
    seek.setAttribute('aria-valuetext', fmtTime(frac * duration) + ' / ' + fmtTime(duration));

    const tipFrac = isDragging && dragFrac !== null ? dragFrac : hoverFrac;
    if (tipFrac !== null) {
      seekTip.hidden = false;
      seekTip.style.left = (Math.min(1, Math.max(0, tipFrac)) * 100).toFixed(3) + '%';
      seekTip.textContent = fmtTime(tipFrac * duration);
    } else {
      seekTip.hidden = true;
    }
  }

  function updateBuffer() {
    if (!duration || !video.buffered || !video.buffered.length) {
      seekBuffer.style.width = '0%';
      return;
    }
    let end = 0;
    for (let i = 0; i < video.buffered.length; i += 1) {
      if (video.buffered.start(i) <= video.currentTime + 0.25) end = Math.max(end, video.buffered.end(i));
    }
    seekBuffer.style.width = (Math.min(1, end / duration) * 100).toFixed(2) + '%';
  }

  function syncPlayState() {
    const playing = isPlaying();
    player.dataset.state = playing ? 'playing' : 'paused';
    playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
    bigPlay.setAttribute('aria-label', video.ended ? '重新播放' : '播放');
    clearTimeout(idleTimer);
    if (playing) {
      idleTimer = setTimeout(maybeIdle, 2600);
    } else {
      player.classList.remove('is-idle');
    }
  }

  function controlsUnderPointer(event) {
    const target = event.target;
    return !!(target && target.closest && (target.closest('.seek') || target.closest('.ctl')));
  }

  function keyboardInControls() {
    const active = document.activeElement;
    if (!active || !active.closest || !active.closest('.controls')) return false;
    try { return active.matches(':focus-visible'); } catch (err) { return false; }
  }

  function maybeIdle() {
    if (!isPlaying() || isDragging || controlsHover || keyboardInControls()) return;
    player.classList.add('is-idle');
  }

  function scheduleIdle(delay) {
    clearTimeout(idleTimer);
    if (isPlaying()) idleTimer = setTimeout(maybeIdle, delay);
  }

  function showControlsTemporarily() {
    player.classList.remove('is-idle');
    clearTimeout(idleTimer);
    if (isPlaying()) idleTimer = setTimeout(maybeIdle, 2600);
  }

  function syncMute() {
    const muted = video.muted || video.volume === 0;
    player.classList.toggle('is-muted', muted);
    muteBtn.setAttribute('aria-label', muted ? '取消静音' : '静音');
  }

  function togglePlay() {
    if (videoFailed) return;
    if (video.paused || video.ended) {
      if (video.ended) {
        video.currentTime = 0;
        updateSeekUI();
      }
      const attempt = video.play();
      if (attempt && attempt.catch) {
        attempt.catch(() => syncPlayState());
      }
    } else {
      video.pause();
    }
  }

  function toggleMute() {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 1;
    syncMute();
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (player.requestFullscreen) {
      player.requestFullscreen().catch(() => {});
    }
  }

  function pointerFraction(event) {
    const rect = seek.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  }

  function seekToFraction(frac) {
    if (!duration) return;
    const target = Math.min(duration, Math.max(0, frac * duration));
    try { video.currentTime = target; } catch (err) { /* ignore */ }
  }

  function onSeekDown(event) {
    if (duration <= 0) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    isDragging = true;
    activePointerId = event.pointerId;
    dragFrac = pointerFraction(event);
    resumeAfterDrag = isPlaying();
    if (resumeAfterDrag) video.pause();
    seek.classList.add('is-dragging');
    player.classList.add('is-scrubbing');
    player.classList.remove('is-idle');
    clearTimeout(idleTimer);
    try { seek.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
    seek.focus({ preventScroll: true });
    seekToFraction(dragFrac);
    updateSeekUI();
  }

  function onSeekMove(event) {
    if (duration <= 0) return;
    if (isDragging && event.pointerId === activePointerId) {
      dragFrac = pointerFraction(event);
      seekToFraction(dragFrac);
      updateSeekUI();
    } else if (!isDragging) {
      hoverFrac = pointerFraction(event);
      updateSeekUI();
    }
  }

  function onSeekUp(event) {
    if (!isDragging || event.pointerId !== activePointerId) return;
    const finalFrac = pointerFraction(event);
    dragFrac = finalFrac;
    seekToFraction(finalFrac);
    isDragging = false;
    activePointerId = null;
    seek.classList.remove('is-dragging');
    player.classList.remove('is-scrubbing');
    try { seek.releasePointerCapture(event.pointerId); } catch (err) { /* ignore */ }
    hoverFrac = event.pointerType === 'mouse' && event.type === 'pointerup' ? finalFrac : null;
    dragFrac = null;
    const shouldResume = resumeAfterDrag;
    resumeAfterDrag = false;
    if (shouldResume) {
      const attempt = video.play();
      if (attempt && attempt.catch) attempt.catch(() => syncPlayState());
    }
    updateSeekUI();
    if (isPlaying()) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(maybeIdle, 2600);
    }
  }

  function onSeekCancel(event) {
    if (!isDragging || event.pointerId !== activePointerId) return;
    const shouldResume = resumeAfterDrag;
    isDragging = false;
    activePointerId = null;
    resumeAfterDrag = false;
    seek.classList.remove('is-dragging');
    player.classList.remove('is-scrubbing');
    dragFrac = null;
    hoverFrac = null;
    if (shouldResume) {
      const attempt = video.play();
      if (attempt && attempt.catch) attempt.catch(() => syncPlayState());
    }
    updateSeekUI();
    syncPlayState();
  }

  function showVideoError() {
    videoFailed = true;
    player.classList.add('is-error');
    videoError.hidden = false;
    bigPlay.disabled = true;
    clearTimeout(idleTimer);
  }

  function enterVideo() {
    updateDuration();
    updateBuffer();
    syncPlayState();
    syncMute();
  }

  function leaveVideo() {
    if (!video.paused) video.pause();
    isDragging = false;
    activePointerId = null;
    dragFrac = null;
    hoverFrac = null;
    resumeAfterDrag = false;
    seek.classList.remove('is-dragging');
    player.classList.remove('is-scrubbing');
    controlsHover = false;
    clearTimeout(idleTimer);
    player.classList.remove('is-idle');
    seekTip.hidden = true;
    syncPlayState();
  }

  seek.addEventListener('pointerdown', onSeekDown);
  seek.addEventListener('pointermove', onSeekMove);
  seek.addEventListener('pointerup', onSeekUp);
  seek.addEventListener('pointercancel', onSeekCancel);
  seek.addEventListener('pointerleave', () => {
    if (!isDragging) {
      hoverFrac = null;
      updateSeekUI();
    }
  });

  video.addEventListener('click', togglePlay);
  bigPlay.addEventListener('click', togglePlay);
  playBtn.addEventListener('click', togglePlay);
  muteBtn.addEventListener('click', toggleMute);
  fsBtn.addEventListener('click', toggleFullscreen);

  /* 控件区使用 pointer-events: none 的渐变层，所以悬停判断放在 .seek 与 .ctl 这些真正可点的元素上。 */
  player.addEventListener('pointermove', (event) => {
    if (currentView !== 'video') return;
    controlsHover = controlsUnderPointer(event);
    showControlsTemporarily();
  });
  player.addEventListener('pointerdown', (event) => {
    if (currentView !== 'video') return;
    controlsHover = controlsUnderPointer(event);
    showControlsTemporarily();
  });
  player.addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'mouse') controlsHover = false;
    scheduleIdle(2600);
  });
  player.addEventListener('pointercancel', (event) => {
    if (event.pointerType !== 'mouse') controlsHover = false;
    scheduleIdle(2600);
  });
  player.addEventListener('pointerleave', () => {
    controlsHover = false;
    if (isPlaying() && !isDragging) scheduleIdle(700);
  });

  video.addEventListener('loadedmetadata', updateDuration);
  video.addEventListener('durationchange', updateDuration);
  video.addEventListener('timeupdate', () => { if (!isDragging) { updateSeekUI(); updateBuffer(); } });
  video.addEventListener('progress', updateBuffer);
  video.addEventListener('seeked', () => { if (!isDragging) updateSeekUI(); });
  video.addEventListener('play', syncPlayState);
  video.addEventListener('playing', syncPlayState);
  video.addEventListener('pause', syncPlayState);
  video.addEventListener('ended', () => { hoverFrac = null; updateSeekUI(); syncPlayState(); });
  video.addEventListener('volumechange', syncMute);
  video.addEventListener('error', showVideoError);
  const sources = $$('source', video);
  if (sources.length) sources[sources.length - 1].addEventListener('error', showVideoError);

  if (!document.fullscreenEnabled || !player.requestFullscreen) fsBtn.hidden = true;
  document.addEventListener('fullscreenchange', () => {
    const isFull = document.fullscreenElement === player;
    fsBtn.setAttribute('aria-label', isFull ? '退出全屏' : '全屏');
    fsBtn.setAttribute('aria-pressed', isFull ? 'true' : 'false');
  });

  /* 键盘快捷键：仅在短片画面生效。Space / K 播放暂停，← → 跳 1 秒（Shift 为 5 秒），M 静音。 */
  document.addEventListener('keydown', (event) => {
    if (currentView !== 'video') return;
    const target = event.target;
    const tag = target && target.tagName ? target.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const interactive = target && target.closest ? target.closest('button, a') : null;
    if (interactive && (event.key === ' ' || event.key === 'Enter')) return;

    const key = event.key;
    if (key === ' ' || key === 'k' || key === 'K') {
      if (interactive) return;
      event.preventDefault();
      togglePlay();
    } else if (key === 'm' || key === 'M') {
      event.preventDefault();
      toggleMute();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (!duration) return;
      event.preventDefault();
      const step = event.shiftKey ? 5 : 1;
      const next = Math.min(duration, Math.max(0, video.currentTime + (key === 'ArrowRight' ? step : -step)));
      video.currentTime = next;
      hoverFrac = null;
      updateSeekUI();
      showControlsTemporarily();
    } else if (key === 'Home') {
      if (!duration) return;
      event.preventDefault();
      video.currentTime = 0;
      updateSeekUI();
    } else if (key === 'End') {
      if (!duration) return;
      event.preventDefault();
      video.currentTime = Math.max(0, duration - 0.05);
      updateSeekUI();
    }
  });

  /* ───────────── 启动 ───────────── */

  routeFromHash();
})();
