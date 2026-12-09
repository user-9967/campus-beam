'use strict';

(() => {
  let codec = window.CampusBeamCodec || null;
  const WIFI_SLICE_BYTES = 2 * 1024 * 1024; // 2 MB slices for full LAN speed
  const WIFI_CONCURRENCY = 4; // 4 parallel pipelined connections

  function isConstrainedConnection() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!conn) return false;
    return Boolean(conn.saveData) || /^(slow-2g|2g)$/i.test(String(conn.effectiveType || ''));
  }

  function getAdaptiveUploadProfile() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const eff = String(conn?.effectiveType || '').toLowerCase();
    if (conn?.saveData || eff === 'slow-2g' || eff === '2g') {
      return { sliceBytes: 256 * 1024, concurrency: 2, retries: 3 };
    }
    if (eff === '3g') {
      return { sliceBytes: 512 * 1024, concurrency: 3, retries: 2 };
    }
    return { sliceBytes: WIFI_SLICE_BYTES, concurrency: WIFI_CONCURRENCY, retries: 2 };
  }

  const scriptCache = new Map();
  function loadScriptOnce(src) {
    if (scriptCache.has(src)) return scriptCache.get(src);
    const p = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.head.append(script);
    });
    scriptCache.set(src, p);
    return p;
  }

  async function ensureCodecLoaded() {
    if (codec) return codec;
    if (window.CampusBeamCodec) {
      codec = window.CampusBeamCodec;
      return codec;
    }
    await loadScriptOnce('/beam-codec.js?v=30');
    codec = window.CampusBeamCodec;
    return codec;
  }

  async function ensureP2pLoaded() {
    if (window.CampusBeamP2P) return window.CampusBeamP2P;
    await loadScriptOnce('/p2p-beam.js?v=30');
    return window.CampusBeamP2P;
  }

  let qrGenPromise = null;
  function ensureQrGenLoaded() {
    if (typeof window.qrcode === 'function') return Promise.resolve(true);
    if (qrGenPromise) return qrGenPromise;
    qrGenPromise = loadScriptOnce('/vendor/qrcode.js').then((ok) => (ok ? loadScriptOnce('/vendor/qrcode_UTF8.js') : false));
    return qrGenPromise;
  }

  function ensureJsQrLoaded() {
    if (typeof window.jsQR === 'function') return Promise.resolve(true);
    return loadScriptOnce('/vendor/jsQR.js').then(() => typeof window.jsQR === 'function');
  }

  // --- Utilities ---
  const announcer = document.getElementById('sr-announcer');
  function announce(msg) {
    if (!announcer) return;
    announcer.textContent = '';
    requestAnimationFrame(() => {
      announcer.textContent = msg;
    });
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatTime(iso) {
    try {
      return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
    } catch {
      return '';
    }
  }

  // --- Theme Toggle (Dark Matte <-> Minimalist White) ---
  const themeMeta = document.querySelector('meta[name="color-scheme"]');
  const themeToggleBtn = document.getElementById('theme-toggle');
  const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');

  function getSystemScheme() {
    return darkMedia.matches ? 'dark' : 'light';
  }

  function getRenderedScheme() {
    let stored = null;
    try {
      stored = localStorage.getItem('color-scheme');
    } catch {}
    return stored === 'light' || stored === 'dark' ? stored : getSystemScheme();
  }

  function syncThemeMeta() {
    let stored = null;
    try {
      stored = localStorage.getItem('color-scheme');
    } catch {}
    themeMeta.content = stored === 'light' || stored === 'dark' ? stored : 'light dark';
  }

  themeToggleBtn?.addEventListener('click', () => {
    const target = getRenderedScheme() === 'dark' ? 'light' : 'dark';
    const nextMetaContent = target === getSystemScheme() ? 'light dark' : target;
    try {
      if (target === getSystemScheme()) {
        localStorage.removeItem('color-scheme');
      } else {
        localStorage.setItem('color-scheme', target);
      }
    } catch {}
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (document.startViewTransition && !reduceMotion) {
      document.startViewTransition(() => {
        themeMeta.content = nextMetaContent;
      });
    } else {
      themeMeta.content = nextMetaContent;
    }
    announce(`Switched to ${target === 'light' ? 'white' : 'dark'} theme`);
  });

  window.addEventListener('storage', (event) => {
    if (event.key === 'color-scheme') syncThemeMeta();
  });
  darkMedia.addEventListener('change', syncThemeMeta);

  // --- Top-Layer <dialog> Exit Animation Fallback ---
  let supportsDisplayTransition;
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay();
  }

  async function closeTopLayer(element) {
    if (!element?.open) return;
    if (!supportsTopLayerExit()) {
      element.setAttribute('data-closing', '');
      const animations = element.getAnimations({ subtree: true });
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 400)),
        ]);
      }
      if (!element.hasAttribute('data-closing')) return;
      element.removeAttribute('data-closing');
    }
    element.close();
  }

  // --- Copy Button (Invoker Commands + Fallback + VoiceOver Dedupe) ---
  const copyTimers = new WeakMap();
  let lastCopyAnnouncement = '';

  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const field = Object.assign(document.createElement('textarea'), { value: text });
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } finally {
      field.remove();
      previousFocus?.focus({ preventScroll: true });
    }
  }

  function reportCopy(button, ok) {
    const tip = button.nextElementSibling;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    let message = ok ? 'Copied' : 'Copy failed';
    if (message === lastCopyAnnouncement) message += '\u00A0';
    lastCopyAnnouncement = message;

    if (tip) tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    requestAnimationFrame(() => {
      if (tip) tip.textContent = message;
    });
    copyTimers.set(button, setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      if (tip) tip.textContent = '';
    }, 2000));
  }

  async function copyTarget(button, target) {
    if (!target) return;
    const text = target.matches('input, textarea') ? target.value : target.innerText.trim();
    if (!text) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error('Copy failed');
      }
      reportCopy(button, true);
    } catch {
      reportCopy(button, legacyCopy(text));
    }
  }

  document.addEventListener('command', (event) => {
    if (event.command === '--copy') copyTarget(event.source, event.target);
  }, true);

  if (!('CommandEvent' in window)) {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const button = event.target.closest('button[command="--copy"]');
      if (!button) return;
      const target = document.getElementById(button.getAttribute('commandfor'));
      if (target) copyTarget(button, target);
    });
  }

  // --- Accessible Tabs ---
  const tablist = document.querySelector('.tablist');
  const tabs = Array.from(tablist ? tablist.querySelectorAll('[role="tab"]') : []);
  const panels = tabs.map((tab) => document.querySelector(`[role="tabpanel"][aria-labelledby="${tab.id}"]`));

  function clearTransferErrors() {
    if (wifiTxWrap && wifiTxPct?.textContent === '!') {
      wifiTxWrap.hidden = true;
      if (wifiTxLabel) wifiTxLabel.textContent = '';
      if (wifiTxPct) wifiTxPct.textContent = '0%';
    }
    if (codeRecvError) {
      codeRecvError.hidden = true;
      codeRecvError.textContent = '';
    }
    if (recvPinError) {
      recvPinError.hidden = true;
      recvPinError.textContent = '';
    }
    if (cameraContextNote) {
      if (!window.isSecureContext && window.location.hostname !== 'localhost') {
        cameraContextNote.hidden = false;
        cameraContextNote.textContent = 'Live browser camera requires HTTPS or localhost. On plain HTTP links, enter the 6-digit code, choose a QR photo, or use Google Lens.';
      } else {
        cameraContextNote.hidden = true;
        cameraContextNote.textContent = '';
      }
    }
  }

  function selectTab(selectedTab, shouldFocus = false) {
    clearTransferErrors();
    tabs.forEach((tab, idx) => {
      const isSelected = tab === selectedTab;
      tab.ariaSelected = String(isSelected);
      tab.toggleAttribute('focusgroupstart', isSelected);
      if (!('focusGroup' in HTMLElement.prototype)) {
        tab.tabIndex = isSelected ? 0 : -1;
      }
      const panel = panels[idx];
      if (panel) {
        if (isSelected) {
          panel.removeAttribute('hidden');
          panel.tabIndex = 0;
        } else {
          panel.setAttribute('hidden', 'until-found');
          panel.removeAttribute('tabindex');
        }
      }
    });
    if (selectedTab.id === 'tab-decode') {
      ensureCodecLoaded();
      ensureJsQrLoaded();
    }
    if (shouldFocus) selectedTab.focus();
    selectedTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => selectTab(tab));
    panels[idx]?.addEventListener('beforematch', () => selectTab(tab));

    if (!('focusGroup' in HTMLElement.prototype)) {
      tab.tabIndex = tab.ariaSelected === 'true' ? 0 : -1;
      tab.addEventListener('keydown', (event) => {
        let nextIdx = -1;
        if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIdx = 0;
        else if (event.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx !== -1) {
          event.preventDefault();
          selectTab(tabs[nextIdx], true);
        }
      });
    }
  });

  // --- QR Matrix Renderer & Embedded CampusBeam Logo ---
  function fillRoundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, r);
    } else {
      ctx.rect(x, y, w, h);
    }
    ctx.fill();
  }

  function stampBrandLogoOnCanvas(ctx, size) {
    const pad = Math.round(size * 0.24);
    const padX = Math.round((size - pad) / 2);
    const padY = Math.round((size - pad) / 2);
    ctx.fillStyle = '#ffffff';
    fillRoundRect(ctx, padX, padY, pad, pad, pad * 0.28);

    const icon = Math.round(size * 0.19);
    const x = Math.round((size - icon) / 2);
    const y = Math.round((size - icon) / 2);
    const u = icon / 64;

    ctx.fillStyle = '#18181b';
    fillRoundRect(ctx, x, y, icon, icon, 16 * u);

    ctx.fillStyle = '#e5e0d6';
    fillRoundRect(ctx, x + 11 * u, y + 13 * u, 18 * u, 16 * u, 4 * u);
    fillRoundRect(ctx, x + 35 * u, y + 13 * u, 18 * u, 16 * u, 4 * u);
    fillRoundRect(ctx, x + 11 * u, y + 34 * u, 18 * u, 16 * u, 4 * u);

    ctx.fillStyle = '#c85828';
    fillRoundRect(ctx, x + 35 * u, y + 34 * u, 18 * u, 16 * u, 4 * u);

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(1.5, 2.8 * u);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x + 40 * u, y + 42 * u);
    ctx.lineTo(x + 48 * u, y + 42 * u);
    ctx.moveTo(x + 45 * u, y + 39 * u);
    ctx.lineTo(x + 48 * u, y + 42 * u);
    ctx.lineTo(x + 45 * u, y + 45 * u);
    ctx.stroke();
  }

  function drawQrToCanvas(canvas, text, targetSize, withLogo = true) {
    if (!canvas || typeof window.qrcode !== 'function') return null;
    const ctx = canvas.getContext('2d');
    const levels = withLogo ? ['H', 'Q', 'M', 'L'] : ['M', 'L'];
    let qr = null;
    for (const level of levels) {
      try {
        const candidate = window.qrcode(0, level);
        candidate.addData(text);
        candidate.make();
        qr = candidate;
        break;
      } catch {
        // Fallback to lower ECC for dense optical slices
      }
    }
    if (!qr) return null;

    const count = qr.getModuleCount();
    const quiet = 3;
    const totalModules = count + quiet * 2;
    const scale = Math.max(2, Math.floor(targetSize / totalModules));
    const size = totalModules * scale;

    canvas.width = size;
    canvas.height = size;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#111214';

    for (let r = 0; r < count; r += 1) {
      for (let c = 0; c < count; c += 1) {
        if (qr.isDark(r, c)) {
          ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
      }
    }
    if (withLogo) stampBrandLogoOnCanvas(ctx, size);
    qr._hasBrandLogo = withLogo;
    return qr;
  }

  function buildQrSvgMarkup(qr, scale = 8) {
    const count = qr.getModuleCount();
    const quiet = 3;
    const total = (count + quiet * 2) * scale;
    const parts = [`<rect width="${total}" height="${total}" fill="#ffffff"/>`];
    for (let r = 0; r < count; r += 1) {
      for (let c = 0; c < count; c += 1) {
        if (qr.isDark(r, c)) {
          parts.push(`<rect x="${(c + quiet) * scale}" y="${(r + quiet) * scale}" width="${scale}" height="${scale}" fill="#111214"/>`);
        }
      }
    }
    if (qr._hasBrandLogo) {
      const pad = Math.round(total * 0.24);
      const padPos = Math.round((total - pad) / 2);
      const icon = Math.round(total * 0.19);
      const pos = Math.round((total - icon) / 2);
      const u = icon / 64;
      parts.push(
        `<rect x="${padPos}" y="${padPos}" width="${pad}" height="${pad}" rx="${(pad * 0.28).toFixed(1)}" fill="#ffffff"/>`,
        `<g transform="translate(${pos},${pos}) scale(${u.toFixed(4)})">`,
        '<rect width="64" height="64" rx="16" fill="#18181b"/>',
        '<rect x="11" y="13" width="18" height="16" rx="4" fill="#e5e0d6"/>',
        '<rect x="35" y="13" width="18" height="16" rx="4" fill="#e5e0d6"/>',
        '<rect x="11" y="34" width="18" height="16" rx="4" fill="#e5e0d6"/>',
        '<rect x="35" y="34" width="18" height="16" rx="4" fill="#c85828"/>',
        '<path d="M40 42h8m-3-3 3 3-3 3" stroke="#ffffff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
        '</g>',
      );
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}">${parts.join('')}</svg>`;
  }

  // --- Zoom Dialog ---
  const zoomDialog = document.getElementById('qr-zoom-dialog');
  const zoomCanvas = document.getElementById('zoom-qr-canvas');
  const zoomTitle = document.getElementById('qr-zoom-title');
  const zoomCaption = document.getElementById('qr-zoom-caption');
  let activeZoomPayload = null;

  function openZoomDialog(title, payloadText, caption, withLogo = true) {
    if (!zoomDialog) return;
    activeZoomPayload = payloadText;
    zoomTitle.textContent = title;
    zoomCaption.textContent = caption;
    drawQrToCanvas(zoomCanvas, payloadText, 440, withLogo);
    if (!zoomDialog.open) zoomDialog.showModal();
  }

  zoomDialog?.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeTopLayer(zoomDialog);
  });
  zoomDialog?.addEventListener('close', () => {
    activeZoomPayload = null;
  });

  // --- TAB 1: ULTRA-MINIMALIST DROP -> GOOGLE LENS FLOW ---
  const statusBadge = document.getElementById('server-status-badge');
  const wifiOfflineNote = document.getElementById('wifi-offline-note');
  const senderFileBox = document.getElementById('sender-file-box');
  const senderFileInput = document.getElementById('sender-file-input');
  const senderFileTitle = document.getElementById('sender-file-title');
  const senderFileMeta = document.getElementById('sender-file-meta');
  const wifiTxWrap = document.getElementById('wifi-tx-progress-wrap');
  const wifiTxLabel = document.getElementById('wifi-tx-label');
  const wifiTxPct = document.getElementById('wifi-tx-pct');
  const wifiTxProgress = document.getElementById('wifi-tx-progress');

  const lensReadyCard = document.getElementById('lens-ready-card');
  const lensPlaceholder = document.getElementById('lens-placeholder');
  const lensActiveBody = document.getElementById('lens-active-body');
  const lensHeading = document.getElementById('lens-heading');
  const lensFileMeta = document.getElementById('lens-file-meta');
  const lensModePill = document.getElementById('lens-mode-pill');
  const lensQrCanvas = document.getElementById('lens-qr-canvas');
  const lensQrCaption = document.getElementById('lens-qr-caption');
  const lensShareCodeBox = document.getElementById('lens-share-code-box');
  const lensShareCodeEl = document.getElementById('lens-share-code');
  const lensUrlText = document.getElementById('lens-url-text');

  function formatShareCode(rawCode) {
    const clean = String(rawCode || '').trim();
    return /^\d{6}$/.test(clean) ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
  }
  const lensZoomBtn = document.getElementById('lens-zoom-btn');
  const lensSavePngBtn = document.getElementById('lens-save-png-btn');
  const lensSaveSvgBtn = document.getElementById('lens-save-svg-btn');
  const lensAnotherBtn = document.getElementById('lens-another-btn');

  // Air-gapped stream fallback elements (when server.js isn't running)
  const airgapStreamBar = document.getElementById('airgap-stream-bar');
  const airgapFrameLabel = document.getElementById('airgap-frame-label');
  const airgapFrameProgress = document.getElementById('airgap-frame-progress');
  const airgapPrevBtn = document.getElementById('airgap-prev-btn');
  const airgapPlayBtn = document.getElementById('airgap-play-btn');
  const airgapNextBtn = document.getElementById('airgap-next-btn');

  const recentFilesCard = document.getElementById('recent-files-card');
  const inboxList = document.getElementById('inbox-list');

  let serverAvailable = false;
  let p2pAvailable = false;
  let activeP2pSession = null;
  let preferredLanUrl = window.location.origin;
  let activeLensItem = null;
  let lastQrInstance = null;
  let sharedItems = [];
  let uploadBusy = false;
  let hasCompletedTransfer = false;
  let latestPresence = { activeCount: 0, users: [] };
  const localClientId = Math.random().toString(36).slice(2, 10);

  function getDefaultDeviceLabel() {
    const ua = navigator.userAgent || '';
    if (/Android/i.test(ua)) return 'Android Phone';
    if (/iPhone|iPad/i.test(ua)) return 'iPhone / iPad';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Mac/i.test(ua)) return 'Mac';
    if (/Linux/i.test(ua)) return 'Linux PC';
    return 'Student Device';
  }

  function getLocalDeviceLabel() {
    try {
      const saved = localStorage.getItem('cb-peer-name');
      if (saved && saved.trim()) return saved.trim().slice(0, 32);
    } catch {}
    return getDefaultDeviceLabel();
  }

  // Air-gap fallback stream state
  let airgapSource = null;
  let airgapIndex = 0;
  let airgapPlaying = true;
  let airgapTimer = null;

  function stopAirgapLoop() {
    clearInterval(airgapTimer);
    airgapTimer = null;
  }

  async function showDirectLensQr(itemOrBatch) {
    stopAirgapLoop();
    airgapSource = null;
    airgapStreamBar.hidden = true;
    const batchItems = Array.isArray(itemOrBatch?.items) && itemOrBatch.items.length > 0 ? itemOrBatch.items : null;
    const item = batchItems ? batchItems[0] : itemOrBatch;
    activeLensItem = item;
    await ensureQrGenLoaded();

    const baseUrl = (preferredLanUrl || window.location.origin).replace(/\/$/, '');
    const isMulti = Boolean(batchItems && batchItems.length > 1);
    const totalBatchBytes = batchItems ? batchItems.reduce((sum, entry) => sum + Number(entry.size || 0), 0) : item.size;
    const directUrl = isMulti
      ? `${baseUrl}/?batch=${encodeURIComponent(item.code)}`
      : `${baseUrl}${item.directUrl || `/d/${encodeURIComponent(item.id)}`}`;

    lensPlaceholder.hidden = true;
    lensActiveBody.hidden = false;
    lensHeading.textContent = isMulti ? 'Multi-File Share QR' : 'Google Lens QR';
    lensFileMeta.textContent = isMulti
      ? `${batchItems.length} files • ${formatBytes(totalBatchBytes)}`
      : `${item.name} • ${formatBytes(item.size)}`;
    lensModePill.textContent = isMulti ? `${batchItems.length} Files` : (item.encrypted ? 'PIN Protected' : '1-Tap Download');
    lensModePill.classList.add('pill-success');
    lensQrCaption.textContent = isMulti
      ? 'Point Google Lens or enter the 6-digit code to download all files cleanly.'
      : (item.encrypted
        ? 'Point Google Lens here, open the link, and enter your PIN to decrypt & download.'
        : 'Point Google Lens or your phone camera here — downloads immediately in 1 tap.');

    lensUrlText.hidden = false;
    lensUrlText.textContent = directUrl;
    if (lensShareCodeBox && lensShareCodeEl) {
      if (item.code) {
        lensShareCodeEl.textContent = formatShareCode(item.code);
        const hintEl = lensShareCodeBox.querySelector('.muted-text');
        if (hintEl) hintEl.textContent = `Open ${baseUrl} on the other device & enter code`;
        lensShareCodeBox.hidden = false;
      } else {
        lensShareCodeBox.hidden = true;
      }
    }
    lastQrInstance = drawQrToCanvas(lensQrCanvas, directUrl, 240);

    if (zoomDialog?.open && activeZoomPayload !== null) {
      drawQrToCanvas(zoomCanvas, directUrl, 440);
      zoomCaption.textContent = directUrl;
      activeZoomPayload = directUrl;
    }
  }

  async function renderAirgapFrame() {
    if (!airgapSource) return;
    const frameText = await airgapSource.getFrame(airgapIndex);
    lastQrInstance = drawQrToCanvas(lensQrCanvas, frameText, 280, false);
    if (zoomDialog?.open && activeZoomPayload !== null) {
      drawQrToCanvas(zoomCanvas, frameText, 440, false);
      zoomCaption.textContent = `Slice ${airgapIndex + 1} of ${airgapSource.totalChunks}`;
    }
    if (airgapSource.totalChunks > 1) {
      airgapStreamBar.hidden = false;
      airgapFrameLabel.textContent = `Slice ${airgapIndex + 1} of ${airgapSource.totalChunks}`;
      airgapFrameProgress.max = airgapSource.totalChunks;
      airgapFrameProgress.value = airgapIndex + 1;
      airgapPlayBtn.textContent = airgapPlaying ? 'Pause' : 'Play';
    } else {
      airgapStreamBar.hidden = true;
    }
  }

  function startAirgapLoop() {
    stopAirgapLoop();
    if (airgapSource && airgapSource.totalChunks > 1 && airgapPlaying) {
      airgapTimer = setInterval(() => {
        airgapIndex = (airgapIndex + 1) % airgapSource.totalChunks;
        renderAirgapFrame();
      }, 170);
    }
  }

  async function handleDroppedOrPickedFiles(rawFiles) {
    const rawList = Array.from(rawFiles || []).filter(Boolean);
    if (rawList.length === 0 || uploadBusy) return;
    clearTransferErrors();
    await Promise.all([ensureCodecLoaded(), ensureQrGenLoaded()]);

    const files = rawList.filter((f) => f.size > 0);
    if (files.length === 0) {
      senderFileTitle.textContent = 'Selected file is empty';
      senderFileMeta.textContent = 'Drop one or more non-empty files.';
      return;
    }

    const totalBatchBytes = files.reduce((sum, f) => sum + f.size, 0);
    const displayLabel = files.length > 1 ? `${files.length} files` : files[0].name;
    const passcode = '';

    // Offline / Live Edge P2P fallback when local Node storage server isn't active
    if (!serverAvailable) {
      if (p2pAvailable && typeof RTCPeerConnection === 'function') {
        activeP2pSession?.close?.();
        activeLensItem = null;
        stopAirgapLoop();
        airgapSource = null;
        airgapStreamBar.hidden = true;

        try {
          const p2p = await ensureP2pLoaded();
          senderFileTitle.textContent = displayLabel;
          senderFileMeta.textContent = 'Preparing direct P2P room link…';
          activeP2pSession = await p2p.createP2pSenderSession(files, {
            onReady: ({ roomId, shareUrl }) => {
              lensPlaceholder.hidden = true;
              lensActiveBody.hidden = false;
              lensHeading.textContent = 'Share QR';
              lensFileMeta.textContent = `${displayLabel} • ${formatBytes(totalBatchBytes)}`;
              lensModePill.textContent = files.length > 1 ? `${files.length} Files` : 'Ready';
              lensModePill.classList.add('pill-success');
              lensQrCaption.textContent = 'Point Google Lens, or type the 6-digit code in Receiver on a PC without a camera.';
              if (lensShareCodeBox && lensShareCodeEl) {
                lensShareCodeEl.textContent = formatShareCode(roomId);
                const hintEl = lensShareCodeBox.querySelector('.muted-text');
                if (hintEl) hintEl.textContent = 'Type in Receiver on your laptop or phone';
                lensShareCodeBox.hidden = false;
              }
              lensUrlText.hidden = false;
              lensUrlText.textContent = shareUrl;
              lastQrInstance = drawQrToCanvas(lensQrCanvas, shareUrl, 240, true);
              senderFileTitle.textContent = 'Drop single or multiple files.';
              senderFileMeta.textContent = 'No data limit — instant QR & 6-digit code before you even grab your phone.';
              wifiTxWrap.hidden = false;
              wifiTxProgress.max = 100;
              wifiTxProgress.value = 0;
              wifiTxLabel.textContent = 'Waiting for receiver to connect…';
              wifiTxPct.textContent = '0%';
            },
            onState: (msg) => {
              wifiTxLabel.textContent = msg;
            },
            onProgress: ({ pct, mbps, via, fileIndex, fileCount, fileName }) => {
              wifiTxProgress.value = pct;
              wifiTxPct.textContent = `${pct}%`;
              const fileStep = fileCount > 1 ? ` [${fileIndex + 1}/${fileCount}: ${fileName}]` : '';
              wifiTxLabel.textContent = via === 'relay'
                ? `Sending via Edge Relay${fileStep} (${mbps} MB/s)`
                : `Sending P2P${fileStep} (${mbps} MB/s)`;
            },
            onDone: (info) => {
              wifiTxWrap.hidden = false;
              wifiTxProgress.value = 100;
              wifiTxPct.textContent = '100%';
              wifiTxLabel.textContent = info?.via === 'relay'
                ? `Sent ${displayLabel} via Edge Relay!`
                : `Sent ${displayLabel} directly P2P!`;
              lensModePill.textContent = 'Delivered';
              senderFileTitle.textContent = 'Drop single or multiple files.';
              senderFileMeta.textContent = `${displayLabel} shared cleanly — nothing kept on server.`;
              hasCompletedTransfer = true;
              refreshActiveUsersSection();
              announce(`${displayLabel} delivered`);
            },
            onError: (err) => {
              wifiTxWrap.hidden = false;
              wifiTxPct.textContent = '!';
              wifiTxLabel.textContent = err.message || 'Transfer failed.';
            },
          });
          return;
        } catch (err) {
          if (totalBatchBytes > 16 * 1024 || files.length > 1) {
            wifiTxWrap.hidden = false;
            wifiTxProgress.value = 0;
            wifiTxPct.textContent = '!';
            wifiTxLabel.textContent = err?.message || 'Could not start transfer.';
            senderFileTitle.textContent = 'Drop single or multiple files.';
            senderFileMeta.textContent = 'Network unreachable — retry or drop files again.';
            return;
          }
          // Fall through seamlessly to air-gapped QR stream for tiny single payloads or offline mode
        }
      }

      const file = files[0];
      activeLensItem = null;
      airgapSource = new codec.ChunkedBeamSource({
        kind: 'file',
        file,
        chunkSize: 400,
        passcode,
      });
      await airgapSource.tryCompress();
      airgapIndex = 0;
      airgapPlaying = true;

      lensPlaceholder.hidden = true;
      lensActiveBody.hidden = false;
      lensHeading.textContent = 'Air-Gapped QR Beam';
      lensFileMeta.textContent = `${file.name} • ${formatBytes(file.size)} (${airgapSource.totalChunks} slices)`;
      lensModePill.textContent = passcode ? 'Encrypted QR' : 'Zero Wi-Fi';
      lensModePill.classList.add('pill-success');
      if (lensShareCodeBox) lensShareCodeBox.hidden = true;
      lensQrCaption.textContent = 'Open CampusBeam Receiver on your phone to capture all slices.';
      lensUrlText.textContent = `${airgapSource.totalChunks} optical slices (local server offline)`;
      await renderAirgapFrame();
      startAirgapLoop();
      hasCompletedTransfer = true;
      refreshActiveUsersSection();
      announce(`Streaming ${file.name} via air-gapped QR`);
      return;
    }

    // Standard Wi-Fi / Hotspot / Low-Network Adaptive Sliced Transfer (supports multiple files & any size)
    uploadBusy = true;
    const txProfile = getAdaptiveUploadProfile();
    const totalChunksAll = files.reduce((sum, f) => sum + Math.ceil(f.size / txProfile.sliceBytes), 0);
    let globalCompletedChunks = 0;
    let globalBytesSent = 0;
    const startedAtAll = performance.now();
    const uploadedItems = [];
    let sharedBatchCode = '';

    wifiTxWrap.hidden = false;
    wifiTxProgress.max = totalChunksAll;
    wifiTxProgress.value = 0;
    wifiTxPct.textContent = '0%';

    try {
      for (let fi = 0; fi < files.length; fi += 1) {
        const file = files[fi];
        const totalChunks = Math.ceil(file.size / txProfile.sliceBytes);
        const txSessionId = Math.random().toString(36).slice(2, 10);
        const cipher = await codec.createSliceCipher(passcode, txSessionId);

        senderFileTitle.textContent = files.length > 1 ? `File ${fi + 1}/${files.length}: ${file.name}` : file.name;
        senderFileMeta.textContent = `Slicing ${formatBytes(file.size)} into ${totalChunks} verified parts…`;
        wifiTxLabel.textContent = files.length > 1
          ? `Preparing ${file.name} (${fi + 1}/${files.length})…`
          : `Preparing ${totalChunks} slices…`;

        const initRes = await fetch('/api/transfers/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: file.name,
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
            totalChunks,
            chunkSize: txProfile.sliceBytes,
            encrypted: Boolean(passcode),
            encMode: cipher.mode,
            encSalt: txSessionId,
            sender: getLocalDeviceLabel(),
            senderCid: localClientId,
            batchCode: sharedBatchCode,
          }),
        });
        if (!initRes.ok) {
          const err = await initRes.json().catch(() => ({}));
          throw new Error(err.error || 'Could not start transfer.');
        }
        const { transferId } = await initRes.json();

        let nextIdx = 0;
        const workers = Math.min(txProfile.concurrency, totalChunks);

        async function runUploadWorker() {
          while (nextIdx < totalChunks) {
            const i = nextIdx;
            nextIdx += 1;
            const start = i * txProfile.sliceBytes;
            const end = Math.min(start + txProfile.sliceBytes, file.size);
            const plainBuf = await file.slice(start, end).arrayBuffer();
            const wireBytes = await cipher.protect(new Uint8Array(plainBuf), i);
            const crc = codec.crc32(wireBytes);

            let sent = false;
            for (let attempt = 0; attempt < txProfile.retries && !sent; attempt += 1) {
              const partRes = await fetch(`/api/transfers/${encodeURIComponent(transferId)}/chunk/${i}`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'X-Chunk-Crc32': crc,
                },
                body: wireBytes,
              });
              if (partRes.ok) sent = true;
            }
            if (!sent) throw new Error(`Slice ${i + 1} failed CRC check.`);

            globalCompletedChunks += 1;
            globalBytesSent += end - start;
            const elapsedSec = Math.max(0.05, (performance.now() - startedAtAll) / 1000);
            const mbps = (globalBytesSent / (1024 * 1024) / elapsedSec).toFixed(1);
            const pct = Math.round((globalCompletedChunks / totalChunksAll) * 100);
            wifiTxProgress.value = globalCompletedChunks;
            wifiTxPct.textContent = `${pct}%`;
            wifiTxLabel.textContent = files.length > 1
              ? `File ${fi + 1}/${files.length}: ${globalCompletedChunks} / ${totalChunksAll} slices (${mbps} MB/s)`
              : `Sending ${globalCompletedChunks} / ${totalChunksAll} slices (${mbps} MB/s)`;
          }
        }

        await Promise.all(Array.from({ length: workers }, runUploadWorker));

        const doneRes = await fetch(`/api/transfers/${encodeURIComponent(transferId)}/complete`, {
          method: 'POST',
        });
        if (!doneRes.ok) throw new Error(`Failed to finalize ${file.name}.`);
        const { item } = await doneRes.json();
        uploadedItems.push(item);
        if (!sharedBatchCode && item?.code) sharedBatchCode = item.code;
      }

      wifiTxWrap.hidden = true;
      senderFileTitle.textContent = 'Drop single or multiple files.';
      senderFileMeta.textContent = 'No data limit — instant QR & 6-digit code before you even grab your phone.';
      await showDirectLensQr(uploadedItems.length > 1 ? { items: uploadedItems } : uploadedItems[0]);
      hasCompletedTransfer = true;
      refreshActiveUsersSection();
      announce(`${displayLabel} ready to share`);
      await fetchInbox();
    } catch (err) {
      wifiTxPct.textContent = '!';
      wifiTxLabel.textContent = err.message;
      senderFileTitle.textContent = 'Drop single or multiple files.';
      senderFileMeta.textContent = 'No data limit — drop again to retry cleanly.';
      announce(err.message);
    } finally {
      uploadBusy = false;
      if (senderFileInput) senderFileInput.value = '';
    }
  }

  senderFileInput?.addEventListener('change', () => {
    if (senderFileInput.files?.length) handleDroppedOrPickedFiles(senderFileInput.files);
  });

  senderFileBox?.addEventListener('dragover', (event) => {
    event.preventDefault();
    senderFileBox.classList.add('is-dragover');
  });
  senderFileBox?.addEventListener('dragleave', () => senderFileBox.classList.remove('is-dragover'));
  senderFileBox?.addEventListener('drop', (event) => {
    event.preventDefault();
    senderFileBox.classList.remove('is-dragover');
    if (event.dataTransfer?.files?.length) handleDroppedOrPickedFiles(event.dataTransfer.files);
  });

  lensZoomBtn?.addEventListener('click', async () => {
    if (activeLensItem) {
      openZoomDialog('Scan with Google Lens', lensUrlText.textContent, `${activeLensItem.name} • ${lensUrlText.textContent}`, true);
    } else if (airgapSource) {
      const text = await airgapSource.getFrame(airgapIndex);
      openZoomDialog('Air-Gapped QR Beam', text, `Slice ${airgapIndex + 1} of ${airgapSource.totalChunks}`, false);
    }
  });

  lensSavePngBtn?.addEventListener('click', () => {
    if (!lastQrInstance) return;
    const link = document.createElement('a');
    link.href = lensQrCanvas.toDataURL('image/png');
    link.download = `${(activeLensItem?.name || 'campusbeam').replace(/[^\w.-]+/g, '_')}-qr.png`;
    link.click();
  });

  lensSaveSvgBtn?.addEventListener('click', () => {
    if (!lastQrInstance) return;
    const svgText = buildQrSvgMarkup(lastQrInstance);
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(activeLensItem?.name || 'campusbeam').replace(/[^\w.-]+/g, '_')}-qr.svg`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });

  lensAnotherBtn?.addEventListener('click', () => {
    senderFileInput?.click();
  });

  airgapPlayBtn?.addEventListener('click', () => {
    airgapPlaying = !airgapPlaying;
    renderAirgapFrame();
    startAirgapLoop();
  });
  airgapPrevBtn?.addEventListener('click', () => {
    if (!airgapSource) return;
    airgapPlaying = false;
    airgapIndex = (airgapIndex - 1 + airgapSource.totalChunks) % airgapSource.totalChunks;
    renderAirgapFrame();
    startAirgapLoop();
  });
  airgapNextBtn?.addEventListener('click', () => {
    if (!airgapSource) return;
    airgapPlaying = false;
    airgapIndex = (airgapIndex + 1) % airgapSource.totalChunks;
    renderAirgapFrame();
    startAirgapLoop();
  });

  // --- SwipeableList for Shared Files ---
  const swipeStatusEl = document.querySelector('.SwipeableList-status');
  const needsScrollWorkaround = !CSS.supports('scroll-initial-target', 'nearest');
  const swipeObservers = new WeakMap();

  const trackResizeObserver = needsScrollWorkaround
    ? new ResizeObserver((entries) => {
        for (const entry of entries) {
          entry.target.scrollLeft = entry.target.clientWidth;
        }
      })
    : null;

  const viewportObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const item = entry.target;
      if (entry.isIntersecting) {
        const handle = swipeObservers.get(item) ?? setupSwipeItem(item);
        handle.observer.observe(handle.content);
      } else {
        const handle = swipeObservers.get(item);
        if (handle) handle.observer.unobserve(handle.content);
      }
    }
  });

  function setupSwipeItem(item) {
    const track = item.querySelector('.SwipeableList-track');
    const content = track.querySelector('.SwipeableList-content');
    item.classList.add('is-initialized');

    if (needsScrollWorkaround) {
      track.scrollLeft = track.clientWidth;
      trackResizeObserver.observe(track);
    }

    const activateThreshold = 0.8;
    const commitThreshold = 0.2;

    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      const ratio = entry.intersectionRatio;
      const direction = (entry.boundingClientRect.x - entry.rootBounds.x) > 0 ? 'left' : 'right';

      if (ratio < commitThreshold) {
        commit(direction, entry);
        return;
      }
      item.classList.toggle('is-activating', ratio < activateThreshold);
      if (entry.boundingClientRect.x !== entry.rootBounds.x) {
        item.dataset.swipeDirection = direction;
      }
    }, {
      root: track,
      threshold: [commitThreshold, activateThreshold],
    });

    function commit(direction, entry) {
      if (item.classList.contains('is-removing')) return;
      removeSwipeItem(item, content, direction, entry);
      viewportObserver.unobserve(item);
      if (needsScrollWorkaround) trackResizeObserver.unobserve(track);
      observer.disconnect();
    }

    const handle = { observer, content, track, commit };
    swipeObservers.set(item, handle);
    return handle;
  }

  async function removeSwipeItem(item, content, direction, entry) {
    const itemId = item.dataset.itemId;
    const list = item.parentElement;
    if (item.contains(document.activeElement)) {
      const rows = [...list.children].filter((row) => row === item || !row.classList.contains('is-removing'));
      const index = rows.indexOf(item);
      const next = rows[index + 1] ?? rows[index - 1];
      const listHeading = document.getElementById(list.getAttribute('aria-labelledby'));
      const firstButton = next?.querySelector('button');
      (firstButton ?? listHeading)?.focus();
    }

    const label = item.querySelector('.SwipeableList-label')?.textContent || 'File';
    if (swipeStatusEl) swipeStatusEl.textContent = `${label} removed`;

    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const opts = { duration: reduce ? 140 : 260, easing: 'ease', fill: 'forwards' };
    const rect = entry.boundingClientRect;
    const x = rect.x - entry.rootBounds.x;
    const translate = direction === 'left' ? rect.width - x : -(x + rect.width);

    item.classList.add('is-removing');
    item.animate([{ height: `${rect.height}px` }, { height: '0px' }], opts);
    if (!reduce) content.animate([{ translate: `${translate}px` }], opts);

    fetch(`/api/items/${encodeURIComponent(itemId)}`, { method: 'DELETE' }).catch(() => {});
    sharedItems = sharedItems.filter((entryItem) => entryItem.id !== itemId);
    if (activeLensItem?.id === itemId) {
      activeLensItem = sharedItems[0] || null;
      if (activeLensItem) {
        showDirectLensQr(activeLensItem);
      } else {
        lensPlaceholder.hidden = false;
        lensActiveBody.hidden = true;
        lensFileMeta.textContent = 'Waiting for file drop';
        lensModePill.textContent = 'Ready';
        lensModePill.classList.remove('pill-success');
      }
    }

    await Promise.allSettled(item.getAnimations({ subtree: true }).map((a) => a.finished));

    const finishRemoval = () => {
      item.remove();
      if (sharedItems.length === 0) recentFilesCard.hidden = true;
    };

    if (globalThis.GestureEvent) {
      item.inert = true;
      setTimeout(finishRemoval, 5000);
    } else {
      finishRemoval();
    }
  }

  if (inboxList) {
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE && node.matches('.SwipeableList-item')) {
            viewportObserver.observe(node);
          }
        }
      }
    }).observe(inboxList, { childList: true });

    inboxList.addEventListener('click', (event) => {
      const button = event.target.closest('.SwipeableList-action');
      const item = button?.closest('.SwipeableList-item');
      if (!item) return;
      const handle = swipeObservers.get(item) ?? setupSwipeItem(item);
      handle.commit(button.dataset.direction || 'right', {
        boundingClientRect: handle.content.getBoundingClientRect(),
        rootBounds: handle.track.getBoundingClientRect(),
      });
    });
  }

  function renderInbox() {
    const fileItems = sharedItems.filter((item) => item.kind === 'file');
    if (fileItems.length === 0) {
      recentFilesCard.hidden = true;
      inboxList.replaceChildren();
      return;
    }

    recentFilesCard.hidden = false;
    const nodes = fileItems.map((item) => {
      const li = document.createElement('li');
      li.className = 'SwipeableList-item';
      li.dataset.itemId = item.id;

      const track = document.createElement('div');
      track.className = 'SwipeableList-track';

      const content = document.createElement('div');
      content.className = 'SwipeableList-content';

      const main = document.createElement('div');
      main.className = 'inbox-item-main';

      const label = document.createElement('span');
      label.className = 'SwipeableList-label';
      label.textContent = item.name;

      const meta = document.createElement('div');
      meta.className = 'inbox-item-meta';
      const timeLabel = formatTime(item.createdAt);
      const codeText = item.code ? ` • Code ${formatShareCode(item.code)}` : '';
      const encText = item.encrypted ? ' • PIN Locked' : '';
      const sliceText = item.totalChunks > 1 ? ` • ${item.totalChunks} slices` : '';
      const dlText = item.downloadCount > 0 ? ` • ${item.downloadCount} Lens download${item.downloadCount === 1 ? '' : 's'}` : '';
      meta.textContent = `${formatBytes(item.size)}${codeText}${sliceText}${encText}${dlText}${timeLabel ? ` • ${timeLabel}` : ''}`;

      main.append(label, meta);

      const actions = document.createElement('div');
      actions.className = 'inbox-item-actions';

      const qrBtn = document.createElement('button');
      qrBtn.type = 'button';
      qrBtn.className = 'key-btn key-btn-secondary btn-sm';
      qrBtn.textContent = 'Show QR';
      qrBtn.addEventListener('click', () => showDirectLensQr(item));
      actions.append(qrBtn);

      if (item.encrypted) {
        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'key-btn key-btn-primary btn-sm';
        unlockBtn.textContent = 'Unlock';
        unlockBtn.addEventListener('click', () => openWifiUnlockDialog(item));
        actions.append(unlockBtn);
      } else {
        const dl = document.createElement('a');
        dl.className = 'key-btn key-btn-ghost btn-sm';
        dl.href = item.directUrl || item.downloadUrl;
        dl.download = item.name;
        dl.textContent = 'Download';
        actions.append(dl);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'key-btn key-btn-ghost btn-sm SwipeableList-action';
      removeBtn.dataset.direction = 'right';
      const removeText = document.createTextNode('Remove');
      const srSpan = document.createElement('span');
      srSpan.className = 'visually-hidden';
      srSpan.textContent = ` ${item.name}`;
      removeBtn.append(removeText, srSpan);
      actions.append(removeBtn);

      content.append(main, actions);
      track.append(content);
      li.append(track);
      return li;
    });

    inboxList.replaceChildren(...nodes);
  }

  // --- Encrypted File Unlock Dialog (Also triggered via /?unlock=<id> from Google Lens) ---
  const wifiPinDialog = document.getElementById('wifi-pin-dialog');
  const wifiPinForm = document.getElementById('wifi-pin-form');
  const wifiPinCancel = document.getElementById('wifi-pin-cancel');
  const wifiPinDesc = document.getElementById('wifi-pin-desc');
  const wifiPinInput = document.getElementById('wifi-pin-input');
  const wifiDlProgressWrap = document.getElementById('wifi-dl-progress-wrap');
  const wifiDlLabel = document.getElementById('wifi-dl-label');
  const wifiDlPct = document.getElementById('wifi-dl-pct');
  const wifiDlProgress = document.getElementById('wifi-dl-progress');
  const wifiPinError = document.getElementById('wifi-pin-error');
  let pendingUnlockItem = null;

  function openWifiUnlockDialog(item) {
    pendingUnlockItem = item;
    wifiPinError.hidden = true;
    wifiDlProgressWrap.hidden = true;
    wifiPinInput.value = '';
    wifiPinDesc.textContent = `Decrypt ${item.name} (${formatBytes(item.size)}, ${item.totalChunks} slices)`;
    wifiPinDialog.showModal();
    wifiPinInput.focus();
  }

  wifiPinCancel?.addEventListener('click', () => closeTopLayer(wifiPinDialog));
  wifiPinDialog?.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeTopLayer(wifiPinDialog);
  });

  wifiPinForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!pendingUnlockItem) return;
    const passcode = wifiPinInput.value;
    wifiPinError.hidden = true;

    try {
      const item = pendingUnlockItem;
      await ensureCodecLoaded();
      const cipher = await codec.createSliceCipher(passcode, item.encSalt, { mode: item.encMode });
      wifiDlProgressWrap.hidden = false;
      wifiDlProgress.max = item.totalChunks;
      wifiDlProgress.value = 0;

      const plainChunks = new Array(item.totalChunks);
      let nextDlIdx = 0;
      let dlDone = 0;
      const dlWorkers = Math.min(WIFI_CONCURRENCY, item.totalChunks);

      async function runDownloadWorker() {
        while (nextDlIdx < item.totalChunks) {
          const i = nextDlIdx;
          nextDlIdx += 1;
          const res = await fetch(`/api/files/${encodeURIComponent(item.id)}/chunk/${i}`);
          if (!res.ok) throw new Error(`Failed to fetch slice ${i + 1}`);
          const wireBytes = new Uint8Array(await res.arrayBuffer());
          plainChunks[i] = await cipher.unprotect(wireBytes, i);
          dlDone += 1;
          wifiDlProgress.value = dlDone;
          wifiDlPct.textContent = `${Math.round((dlDone / item.totalChunks) * 100)}%`;
          wifiDlLabel.textContent = `Decrypted ${dlDone} / ${item.totalChunks} slices`;
        }
      }

      await Promise.all(Array.from({ length: dlWorkers }, runDownloadWorker));
      const blob = new Blob(plainChunks, { type: item.mimeType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = item.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      await closeTopLayer(wifiPinDialog);
    } catch (err) {
      wifiPinError.hidden = false;
      wifiPinError.textContent = err.message;
    }
  });

  async function checkUnlockQueryParam() {
    const unlockId = new URLSearchParams(window.location.search).get('unlock');
    if (!unlockId || !serverAvailable) return;
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(unlockId)}/manifest`);
      if (!res.ok) return;
      const item = await res.json();
      if (item && item.encrypted) openWifiUnlockDialog(item);
    } catch {}
  }

  // --- TAB 2: QR CODE DECODER (Camera + Paste Ctrl+V + Drop + Smart Parser) ---
  const scannerEnginePill = document.getElementById('scanner-engine-pill');
  const cameraContextNote = document.getElementById('camera-context-note');
  const startScanBtn = document.getElementById('start-scan-btn');
  const stopScanBtn = document.getElementById('stop-scan-btn');
  const pasteQrBtn = document.getElementById('paste-qr-btn');
  const cameraSelectWrap = document.getElementById('camera-select-wrap');
  const cameraSelect = document.getElementById('camera-select');
  const qrDropzone = document.getElementById('qr-dropzone');
  const scanPhotoInput = document.getElementById('scan-photo-input');
  const scannerStage = document.getElementById('scanner-stage');
  const scannerVideo = document.getElementById('scanner-video');
  const scannerCanvas = document.getElementById('scanner-canvas');
  const recvProgressWrap = document.getElementById('recv-progress-wrap');
  const recvProgressLabel = document.getElementById('recv-progress-label');
  const recvProgress = document.getElementById('recv-progress');
  const recvChunkGrid = document.getElementById('recv-chunk-grid');
  const recvResetBtn = document.getElementById('recv-reset-btn');
  const recvPinForm = document.getElementById('recv-pin-form');
  const recvPinMeta = document.getElementById('recv-pin-meta');
  const recvPinInput = document.getElementById('recv-pin-input');
  const recvPinError = document.getElementById('recv-pin-error');
  const recvResultBox = document.getElementById('recv-result-box');
  const recvResultTitle = document.getElementById('recv-result-title');
  const recvResultBadge = document.getElementById('recv-result-badge');
  const recvStructuredBox = document.getElementById('recv-structured-box');
  const recvStructuredFields = document.getElementById('recv-structured-fields');
  const recvTextOutputWrap = document.getElementById('recv-text-output-wrap');
  const recvTextOutput = document.getElementById('recv-text-output');
  const recvCopyWrap = document.getElementById('recv-copy-wrap');
  const recvSmartAction = document.getElementById('recv-smart-action');
  const recvDownloadLink = document.getElementById('recv-download-link');
  const scanHistoryWrap = document.getElementById('scan-history-wrap');
  const scanHistoryList = document.getElementById('scan-history-list');
  const clearHistoryBtn = document.getElementById('clear-history-btn');

  let assembler = null;
  function getAssembler() {
    if (!assembler && codec) assembler = new codec.BeamAssembler();
    return assembler;
  }
  const hasBarcodeDetector = 'BarcodeDetector' in window;
  let barcodeDetector = null;
  let cameraStream = null;
  let scanLoopHandle = null;
  let activeDownloadUrl = null;
  let activeSmartActionUrl = null;
  const scanHistory = [];

  if (hasBarcodeDetector) {
    try {
      barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
      if (scannerEnginePill) scannerEnginePill.textContent = 'BarcodeDetector + jsQR';
    } catch {
      barcodeDetector = null;
    }
  }

  if (!window.isSecureContext && window.location.hostname !== 'localhost') {
    cameraContextNote.hidden = false;
    cameraContextNote.textContent = 'Live browser camera requires HTTPS or localhost. On plain HTTP links, drop a QR screenshot, paste (Ctrl+V), or use Google Lens directly on the computer screen.';
  }

  function renderChunkGrid(total, receivedIndices) {
    if (total > 120) {
      recvChunkGrid.replaceChildren();
      return;
    }
    const gotSet = new Set(receivedIndices || []);
    const cells = [];
    for (let i = 0; i < total; i += 1) {
      const cell = document.createElement('span');
      cell.className = 'chunk-cell';
      cell.dataset.got = String(gotSet.has(i));
      cell.textContent = String(i + 1);
      cells.push(cell);
    }
    recvChunkGrid.replaceChildren(...cells);
  }

  function addScanHistory(label, textPreview, rawOutcome) {
    scanHistory.unshift({ label, textPreview, rawOutcome });
    if (scanHistory.length > 6) scanHistory.length = 6;
    scanHistoryWrap.hidden = scanHistory.length === 0;
    const nodes = scanHistory.map((entry) => {
      const li = document.createElement('li');
      li.className = 'history-item';
      const span = document.createElement('span');
      span.className = 'history-item-preview';
      span.textContent = `${entry.label}: ${entry.textPreview}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'key-btn key-btn-ghost btn-sm';
      btn.textContent = 'View';
      btn.addEventListener('click', () => presentCompletedOutcome(entry.rawOutcome, false));
      li.append(span, btn);
      return li;
    });
    scanHistoryList.replaceChildren(...nodes);
  }

  clearHistoryBtn?.addEventListener('click', () => {
    scanHistory.length = 0;
    scanHistoryList.replaceChildren();
    scanHistoryWrap.hidden = true;
  });

  function renderStructuredDetails(rawText) {
    if (activeSmartActionUrl) {
      URL.revokeObjectURL(activeSmartActionUrl);
      activeSmartActionUrl = null;
    }
    recvSmartAction.hidden = true;
    recvSmartAction.removeAttribute('download');
    recvSmartAction.removeAttribute('target');
    recvSmartAction.removeAttribute('rel');

    const parsed = codec.parseStructuredQrPayload(rawText);
    if (parsed.type === 'text') {
      recvStructuredBox.hidden = true;
      recvStructuredFields.replaceChildren();
      return 'Decoded Text';
    }

    const pairs = [];
    if (parsed.type === 'url') {
      pairs.push(['Type', 'Website URL'], ['Link', parsed.url]);
      recvSmartAction.hidden = false;
      recvSmartAction.href = parsed.url;
      recvSmartAction.target = '_blank';
      recvSmartAction.rel = 'noopener noreferrer';
      recvSmartAction.textContent = 'Open Link';
    } else if (parsed.type === 'wifi') {
      pairs.push(
        ['Network (SSID)', parsed.ssid || '(Hidden)'],
        ['Security', parsed.auth],
        ['Password', parsed.password || '(None)'],
      );
    } else if (parsed.type === 'vcard') {
      if (parsed.name) pairs.push(['Contact', parsed.name]);
      if (parsed.phone) pairs.push(['Phone', parsed.phone]);
      if (parsed.email) pairs.push(['Email', parsed.email]);
      if (parsed.org) pairs.push(['Org', parsed.org]);
      const vcfBlob = new Blob([parsed.raw], { type: 'text/vcard;charset=utf-8' });
      activeSmartActionUrl = URL.createObjectURL(vcfBlob);
      recvSmartAction.hidden = false;
      recvSmartAction.href = activeSmartActionUrl;
      recvSmartAction.download = `${(parsed.name || 'contact').replace(/[^\w.-]+/g, '_')}.vcf`;
      recvSmartAction.textContent = 'Save Contact (.vcf)';
    } else if (parsed.type === 'email') {
      pairs.push(['Email', parsed.email]);
      recvSmartAction.hidden = false;
      recvSmartAction.href = parsed.uri;
      recvSmartAction.textContent = 'Compose Email';
    } else if (parsed.type === 'phone') {
      pairs.push(['Phone', parsed.phone]);
      recvSmartAction.hidden = false;
      recvSmartAction.href = parsed.uri;
      recvSmartAction.textContent = 'Call Number';
    } else if (parsed.type === 'sms') {
      pairs.push(['SMS To', parsed.phone], ['Message', parsed.message]);
    }

    const nodes = [];
    for (const [label, val] of pairs) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = val;
      nodes.push(dt, dd);
    }
    recvStructuredFields.replaceChildren(...nodes);
    recvStructuredBox.hidden = nodes.length === 0;
    return `${parsed.type.toUpperCase()} QR Decoded`;
  }

  async function presentCompletedOutcome(rawOutcome, recordHistory = true) {
    const outcome = await codec.finalizeOutcome(rawOutcome);
    if (recordHistory) {
      hasCompletedTransfer = true;
      refreshActiveUsersSection();
    }
    recvPinForm.hidden = true;
    recvResultBox.hidden = false;
    recvResultBadge.textContent = outcome.encrypted ? 'PIN Decrypted • Verified' : (outcome.verified ? 'Verified' : 'Checksum Warning');

    if (activeDownloadUrl) {
      URL.revokeObjectURL(activeDownloadUrl);
      activeDownloadUrl = null;
    }

    if (outcome.kind === 'text') {
      recvResultTitle.textContent = renderStructuredDetails(outcome.text);
      recvTextOutputWrap.hidden = false;
      recvCopyWrap.hidden = false;
      recvTextOutput.textContent = outcome.text;
      recvDownloadLink.hidden = true;
      if (recordHistory) addScanHistory(recvResultTitle.textContent, outcome.text.slice(0, 60), outcome);
      announce('QR payload decoded');
    } else {
      recvStructuredBox.hidden = true;
      recvSmartAction.hidden = true;
      recvResultTitle.textContent = `Received File: ${outcome.name}`;
      recvTextOutputWrap.hidden = true;
      recvCopyWrap.hidden = true;
      const blob = new Blob(outcome.chunks, { type: outcome.mimeType || 'application/octet-stream' });
      activeDownloadUrl = URL.createObjectURL(blob);
      recvDownloadLink.href = activeDownloadUrl;
      recvDownloadLink.download = outcome.name;
      recvDownloadLink.textContent = `Download ${outcome.name} (${formatBytes(outcome.totalBytes)})`;
      recvDownloadLink.hidden = false;
      if (recordHistory) addScanHistory('File', `${outcome.name} (${formatBytes(outcome.totalBytes)})`, outcome);
      announce(`File ${outcome.name} ready to download`);
    }
  }

  async function handleDecodedQrString(rawText) {
    await ensureCodecLoaded();
    const outcome = getAssembler().ingest(rawText);
    if (outcome.status === 'ignored') return;

    if (outcome.status === 'progress') {
      recvProgressWrap.hidden = false;
      recvProgress.max = outcome.total;
      recvProgress.value = outcome.receivedCount;
      recvProgressLabel.textContent = outcome.hasMeta
        ? `Captured ${outcome.receivedCount} of ${outcome.total} slices…`
        : `Captured ${outcome.receivedCount} of ${outcome.total} slices (waiting for Slice 1)…`;
      renderChunkGrid(outcome.total, outcome.receivedIndices);
      return;
    }

    if (outcome.status === 'needs-pin') {
      recvProgressWrap.hidden = false;
      recvProgress.max = outcome.total;
      recvProgress.value = outcome.total;
      recvProgressLabel.textContent = `All ${outcome.total} encrypted slices captured!`;
      renderChunkGrid(outcome.total, outcome.receivedIndices);
      recvPinForm.hidden = false;
      recvPinError.hidden = true;
      recvPinMeta.textContent = outcome.kind === 'file'
        ? `${outcome.name} (${formatBytes(outcome.declaredSize)})`
        : 'Encrypted text payload';
      stopCameraScanner();
      recvPinInput.focus();
      announce('Encrypted slices captured. Enter PIN.');
      return;
    }

    if (outcome.status === 'complete') {
      if (outcome.total > 1) {
        recvProgressWrap.hidden = false;
        recvProgress.max = outcome.total;
        recvProgress.value = outcome.total;
        recvProgressLabel.textContent = `All ${outcome.total} slices captured!`;
      }
      presentCompletedOutcome(outcome);
      stopCameraScanner();
    }
  }

  recvPinForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    recvPinError.hidden = true;
    try {
      await ensureCodecLoaded();
      const result = await getAssembler().decryptAndFinalize(recvPinInput.value);
      recvPinInput.value = '';
      await presentCompletedOutcome(result);
    } catch (err) {
      recvPinError.hidden = false;
      recvPinError.textContent = err.message;
    }
  });

  async function scanVideoFrame() {
    if (!cameraStream) return;
    if (scannerVideo.readyState >= 2 && scannerVideo.videoWidth > 0) {
      const ctx = scannerCanvas.getContext('2d', { willReadFrequently: true });
      scannerCanvas.width = scannerVideo.videoWidth;
      scannerCanvas.height = scannerVideo.videoHeight;
      ctx.drawImage(scannerVideo, 0, 0, scannerCanvas.width, scannerCanvas.height);

      let decodedText = null;
      if (barcodeDetector) {
        try {
          const hits = await barcodeDetector.detect(scannerCanvas);
          if (hits.length > 0 && hits[0].rawValue) decodedText = hits[0].rawValue;
        } catch {}
      }
      if (!decodedText && typeof window.jsQR === 'function') {
        const imgData = ctx.getImageData(0, 0, scannerCanvas.width, scannerCanvas.height);
        const code = window.jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'dontInvert' });
        if (code?.data) decodedText = code.data;
      }
      if (decodedText) handleDecodedQrString(decodedText);
    }
    if (cameraStream) scanLoopHandle = requestAnimationFrame(scanVideoFrame);
  }

  async function populateCameraChoices(activeDeviceId = '') {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter((d) => d.kind === 'videoinput');
      if (videoDevices.length <= 1) {
        cameraSelectWrap.hidden = true;
        return;
      }
      const opts = videoDevices.map((dev, idx) => {
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label || `Camera ${idx + 1}`;
        if (dev.deviceId === activeDeviceId) opt.selected = true;
        return opt;
      });
      cameraSelect.replaceChildren(...opts);
      cameraSelectWrap.hidden = false;
    } catch {}
  }

  async function startCameraScanner(preferredDeviceId = '') {
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraContextNote.hidden = false;
      cameraContextNote.textContent = 'Live camera requires HTTPS (e.g. campus-beam.pages.dev). Enter the 6-Digit Receive Code above or tap "Choose QR Photo / Camera".';
      return;
    }
    try {
      stopCameraScanner();
      if (!barcodeDetector) await ensureJsQrLoaded();
      const videoConstraint = preferredDeviceId
        ? { deviceId: { exact: preferredDeviceId } }
        : { facingMode: { ideal: 'environment' } };
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
      scannerVideo.srcObject = cameraStream;
      await scannerVideo.play();
      scannerStage.hidden = false;
      startScanBtn.hidden = true;
      stopScanBtn.hidden = false;
      const trackSettings = cameraStream.getVideoTracks()[0]?.getSettings?.();
      await populateCameraChoices(trackSettings?.deviceId || preferredDeviceId);
      scanLoopHandle = requestAnimationFrame(scanVideoFrame);
      announce('Camera started');
    } catch (err) {
      cameraContextNote.hidden = false;
      cameraContextNote.textContent = `Could not start camera: ${err.message}`;
    }
  }

  cameraSelect?.addEventListener('change', () => {
    if (cameraStream) startCameraScanner(cameraSelect.value);
  });

  function stopCameraScanner() {
    if (scanLoopHandle) {
      cancelAnimationFrame(scanLoopHandle);
      scanLoopHandle = null;
    }
    if (cameraStream) {
      for (const track of cameraStream.getTracks()) track.stop();
      cameraStream = null;
    }
    scannerVideo.srcObject = null;
    scannerStage.hidden = true;
    startScanBtn.hidden = false;
    stopScanBtn.hidden = true;
  }

  startScanBtn?.addEventListener('click', () => startCameraScanner(cameraSelect?.value || ''));
  stopScanBtn?.addEventListener('click', stopCameraScanner);

  async function loadImageSource(blob) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(blob);
        return { source: bmp, width: bmp.width, height: bmp.height, release: () => bmp.close?.() };
      } catch {}
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('Image decode failed'));
      });
      return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        release: () => URL.revokeObjectURL(url),
      };
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
  }

  async function tryDetectQrOnCanvas(canvas, ctx) {
    if (barcodeDetector) {
      try {
        const hits = await barcodeDetector.detect(canvas);
        if (hits.length > 0 && hits[0].rawValue) return hits[0].rawValue;
      } catch {}
    }
    await ensureJsQrLoaded();
    if (typeof window.jsQR === 'function') {
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = window.jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
      if (code?.data) return code.data;
    }
    return null;
  }

  async function decodeQrFromImageBlob(blob) {
    if (!blob) return;
    cameraContextNote.hidden = false;
    cameraContextNote.textContent = 'Scanning QR image…';

    let loaded = null;
    try {
      loaded = await loadImageSource(blob);
      const { source, width, height } = loaded;
      const ctx = scannerCanvas.getContext('2d', { willReadFrequently: true });

      // Pass 1: scaled full frame (prevents 12MP–50MP mobile camera photos from exhausting RAM/CPU)
      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(width, height));
      scannerCanvas.width = Math.max(1, Math.round(width * scale));
      scannerCanvas.height = Math.max(1, Math.round(height * scale));
      ctx.drawImage(source, 0, 0, scannerCanvas.width, scannerCanvas.height);
      let decodedText = await tryDetectQrOnCanvas(scannerCanvas, ctx);

      // Pass 2: center 65% crop for distant camera photos where the QR code is small in the middle
      if (!decodedText && Math.min(width, height) > 480) {
        const cropW = Math.round(width * 0.65);
        const cropH = Math.round(height * 0.65);
        const cropX = Math.round((width - cropW) / 2);
        const cropY = Math.round((height - cropH) / 2);
        const cScale = Math.min(1, maxDim / Math.max(cropW, cropH));
        scannerCanvas.width = Math.max(1, Math.round(cropW * cScale));
        scannerCanvas.height = Math.max(1, Math.round(cropH * cScale));
        ctx.drawImage(source, cropX, cropY, cropW, cropH, 0, 0, scannerCanvas.width, scannerCanvas.height);
        decodedText = await tryDetectQrOnCanvas(scannerCanvas, ctx);
      }

      if (decodedText) {
        cameraContextNote.hidden = true;
        const beamParsed = parseReceiveCodeInput(decodedText);
        if (/^[a-zA-Z0-9_-]{4,24}$/.test(beamParsed.code) && /[?&]beam=/.test(decodedText) && codeRecvInput) {
          codeRecvInput.value = formatShareCode(beamParsed.code);
          codeRecvForm?.requestSubmit?.();
          return;
        }
        await handleDecodedQrString(decodedText);
      } else {
        cameraContextNote.hidden = false;
        cameraContextNote.textContent = 'No QR code found in that image. Crop closer to the QR square or enter the 6-digit Receive Code above.';
        announce('No QR code detected');
      }
    } catch {
      cameraContextNote.hidden = false;
      cameraContextNote.textContent = 'Could not read that image format. Try a screenshot (PNG/JPG) or enter the 6-digit Receive Code above.';
      announce('Could not read selected image');
    } finally {
      loaded?.release?.();
    }
  }

  scanPhotoInput?.addEventListener('change', async () => {
    const file = scanPhotoInput.files?.[0];
    if (file) await decodeQrFromImageBlob(file);
    scanPhotoInput.value = '';
  });

  qrDropzone?.addEventListener('dragover', (event) => {
    event.preventDefault();
    qrDropzone.classList.add('is-dragover');
  });
  qrDropzone?.addEventListener('dragleave', () => qrDropzone.classList.remove('is-dragover'));
  qrDropzone?.addEventListener('drop', async (event) => {
    event.preventDefault();
    qrDropzone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) await decodeQrFromImageBlob(file);
  });

  document.addEventListener('paste', async (event) => {
    const itemsList = event.clipboardData?.items;
    if (!itemsList) return;
    for (const entry of itemsList) {
      if (entry.type.startsWith('image/')) {
        event.preventDefault();
        const tabDecode = document.getElementById('tab-decode');
        if (tabDecode) selectTab(tabDecode);
        await decodeQrFromImageBlob(entry.getAsFile());
        return;
      }
    }
  });

  pasteQrBtn?.addEventListener('click', async () => {
    if (!navigator.clipboard?.read) {
      cameraContextNote.hidden = false;
      cameraContextNote.textContent = 'Press Ctrl+V (or Cmd+V) to paste a QR screenshot directly.';
      return;
    }
    try {
      const clipItems = await navigator.clipboard.read();
      for (const clipItem of clipItems) {
        const imgType = clipItem.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          await decodeQrFromImageBlob(await clipItem.getType(imgType));
          return;
        }
      }
      cameraContextNote.hidden = false;
      cameraContextNote.textContent = 'No image on clipboard. Copy a QR screenshot first, then click Paste Image.';
    } catch {
      cameraContextNote.hidden = false;
      cameraContextNote.textContent = 'Press Ctrl+V (or Cmd+V) to paste your QR image directly.';
    }
  });

  recvResetBtn?.addEventListener('click', () => {
    getAssembler()?.reset();
    recvProgressWrap.hidden = true;
    recvPinForm.hidden = true;
    recvResultBox.hidden = true;
    recvChunkGrid.replaceChildren();
    announce('Scanner reset');
  });

  // --- Conditional Multi-User Workspace (Post-Transfer + Fast Internet Only) ---
  const activeUsersSection = document.getElementById('active-users-section');
  const activeUsersList = document.getElementById('active-users-list');
  const activeUsersCount = document.getElementById('active-users-count');
  const activeUsersSpeedPill = document.getElementById('active-users-speed-pill');
  const roomInviteUrlEl = document.getElementById('room-invite-url');
  const statPeersCount = document.getElementById('stat-peers-count');
  const statBeamsCount = document.getElementById('stat-beams-count');
  const statBytesMoved = document.getElementById('stat-bytes-moved');
  const peerIdentityForm = document.getElementById('peer-identity-form');
  const peerNameInput = document.getElementById('peer-name-input');

  if (peerNameInput) peerNameInput.value = getLocalDeviceLabel();

  peerIdentityForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const nextName = (peerNameInput?.value || '').trim().slice(0, 32) || getDefaultDeviceLabel();
    if (peerNameInput) peerNameInput.value = nextName;
    try {
      localStorage.setItem('cb-peer-name', nextName);
    } catch {}
    if (serverAvailable) {
      try {
        const res = await fetch('/api/presence/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cid: localClientId, device: nextName }),
        });
        if (res.ok) {
          latestPresence = await res.json();
          if (!activeUsersSection.hidden) renderActiveUsers(latestPresence);
        }
      } catch {}
    } else if (!activeUsersSection.hidden) {
      renderActiveUsers(latestPresence);
    }
    announce(`Display name updated to ${nextName}`);
  });

  function peerInitials(name) {
    const words = String(name || 'Peer').trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    return words[0].slice(0, 2).toUpperCase();
  }

  async function evaluateFastInternet() {
    if (!navigator.onLine) return { fast: false, label: 'Offline' };
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn) {
      if (conn.saveData) return { fast: false, label: 'Data Saver' };
      const type = String(conn.effectiveType || '').toLowerCase();
      const dl = Number(conn.downlink || 0);
      if (type === 'slow-2g' || type === '2g' || (type === '3g' && dl > 0 && dl < 2)) {
        return { fast: false, label: `Slow (${type.toUpperCase()})` };
      }
      if (type === '4g' || dl >= 2) {
        const mbpsText = dl > 0 ? `${dl} Mbps` : '4G Fast';
        return { fast: true, label: mbpsText };
      }
    }
    if (serverAvailable) {
      try {
        const t0 = performance.now();
        const r = await fetch('/api/ping', { signal: AbortSignal.timeout(1500), cache: 'no-store' });
        if (!r.ok) return { fast: false, label: 'Unreachable' };
        const rtt = Math.round(performance.now() - t0);
        return rtt <= 250
          ? { fast: true, label: `Fast (${rtt}ms)` }
          : { fast: false, label: `Slow (${rtt}ms)` };
      } catch {
        return { fast: false, label: 'Offline' };
      }
    }
    return { fast: true, label: 'Fast Online' };
  }

  function renderActiveUsers(presence) {
    if (!activeUsersList || !activeUsersCount) return;
    const users = Array.isArray(presence?.users) && presence.users.length > 0
      ? presence.users
      : [{
          id: localClientId,
          device: getLocalDeviceLabel(),
          role: 'Host',
          mode: 'Fast Link',
          transfersCount: sharedItems.length,
        }];

    if (roomInviteUrlEl) roomInviteUrlEl.textContent = preferredLanUrl || window.location.origin;
    activeUsersCount.textContent = `${users.length} peer${users.length === 1 ? '' : 's'}`;
    if (statPeersCount) statPeersCount.textContent = String(users.length);
    if (statBeamsCount) statBeamsCount.textContent = String(presence?.totalBeams ?? sharedItems.length);
    if (statBytesMoved) statBytesMoved.textContent = formatBytes(presence?.totalBytesBeamed ?? 0);

    const nodes = users.map((u) => {
      const li = document.createElement('li');
      li.className = 'peer-card';

      const avatar = document.createElement('span');
      avatar.className = 'peer-avatar';
      avatar.textContent = peerInitials(u.device);
      if (u.role === 'Google Lens') avatar.dataset.lens = 'true';
      avatar.setAttribute('aria-hidden', 'true');

      const main = document.createElement('div');
      main.className = 'peer-main';

      const titleRow = document.createElement('div');
      titleRow.className = 'peer-title-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'peer-name';
      nameEl.textContent = u.device;
      titleRow.append(nameEl);

      if (u.id === localClientId) {
        const youChip = document.createElement('span');
        youChip.className = 'peer-you-chip';
        youChip.textContent = 'You';
        titleRow.append(youChip);
      }

      const meta = document.createElement('span');
      meta.className = 'peer-meta-row';
      const roleText = u.role || 'Peer';
      const modeText = u.mode || 'Connected';
      const activityBits = [roleText, modeText];
      if (u.lastFile) {
        activityBits.push(u.lastFile);
      } else if (u.transfersCount > 0) {
        activityBits.push(`${u.transfersCount} beam${u.transfersCount === 1 ? '' : 's'}`);
      }
      meta.textContent = activityBits.join(' • ');

      main.append(titleRow, meta);
      li.append(avatar, main);
      return li;
    });
    activeUsersList.replaceChildren(...nodes);
  }

  async function refreshActiveUsersSection() {
    if (!activeUsersSection) return;
    if (!hasCompletedTransfer) {
      activeUsersSection.hidden = true;
      return;
    }
    const net = await evaluateFastInternet();
    if (!net.fast) {
      activeUsersSection.hidden = true;
      return;
    }
    if (serverAvailable && latestPresence.activeCount === 0) {
      try {
        const res = await fetch('/api/presence', { signal: AbortSignal.timeout(2000) });
        if (res.ok) latestPresence = await res.json();
      } catch {}
    }
    activeUsersSpeedPill.textContent = net.label;
    renderActiveUsers(latestPresence);
    activeUsersSection.hidden = false;
  }

  window.addEventListener('online', refreshActiveUsersSection);
  window.addEventListener('offline', refreshActiveUsersSection);
  (navigator.connection || navigator.mozConnection || navigator.webkitConnection)?.addEventListener?.('change', refreshActiveUsersSection);

  // --- Server Initialization & Live Sync ---
  async function fetchInbox() {
    if (!serverAvailable) return;
    try {
      const res = await fetch('/api/items', { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return;
      const data = await res.json();
      sharedItems = Array.isArray(data.items) ? data.items : [];
      renderInbox();
    } catch {}
  }

  async function initLocalWifiServer() {
    if (window.location.protocol === 'file:') {
      markServerOffline();
      return;
    }
    try {
      const res = await fetch('/api/info', { signal: AbortSignal.timeout(3000) });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.includes('application/json')) throw new Error('Offline');
      const info = await res.json();
      if (info.mode === 'edge-p2p') {
        activateEdgeP2pMode();
      } else {
        serverAvailable = true;
        if (statusBadge) {
          statusBadge.dataset.state = 'online';
          statusBadge.textContent = 'Local Wi-Fi';
          statusBadge.title = `Wi-Fi Ready on port :${info.port} (0 MB internet needed)`;
        }
        wifiOfflineNote.hidden = true;
        preferredLanUrl = info.urls?.[0]?.url || window.location.origin;

        if (Array.isArray(info.items)) {
          sharedItems = info.items;
          renderInbox();
        } else {
          await fetchInbox();
        }
        await checkUnlockQueryParam();

        const params = new URLSearchParams({
          device: getLocalDeviceLabel(),
          cid: localClientId,
          mode: navigator.onLine ? 'Fast Link' : 'Local Wi-Fi',
        });
        const events = new EventSource(`/api/events?${params.toString()}`);
        events.addEventListener('sync', (ev) => {
          const data = JSON.parse(ev.data);
          sharedItems = data.items || [];
          renderInbox();
        });
        events.addEventListener('presence', (ev) => {
          latestPresence = JSON.parse(ev.data);
          if (!activeUsersSection.hidden) renderActiveUsers(latestPresence);
        });
        events.addEventListener('item-added', (ev) => {
          const item = JSON.parse(ev.data);
          if (!sharedItems.some((existing) => existing.id === item.id)) {
            sharedItems.unshift(item);
            renderInbox();
          }
        });
        events.addEventListener('item-updated', (ev) => {
          const updated = JSON.parse(ev.data);
          const idx = sharedItems.findIndex((existing) => existing.id === updated.id);
          if (idx !== -1) {
            sharedItems[idx] = updated;
            renderInbox();
          }
        });
        events.addEventListener('item-removed', (ev) => {
          const { id } = JSON.parse(ev.data);
          sharedItems = sharedItems.filter((existing) => existing.id !== id);
          renderInbox();
        });
        events.addEventListener('error', () => {
          if (!navigator.onLine) {
            latestPresence = { activeCount: 0, users: [] };
          }
        });

        const notifyLeave = () => {
          try {
            navigator.sendBeacon(`/api/presence/leave?cid=${encodeURIComponent(localClientId)}`);
          } catch {}
        };
        window.addEventListener('pagehide', notifyLeave);
        window.addEventListener('beforeunload', notifyLeave);

        const refreshHostInfo = async () => {
          try {
            const r = await fetch('/api/info', { signal: AbortSignal.timeout(2500), cache: 'no-store' });
            if (r.ok) {
              const latest = await r.json();
              if (latest.urls?.[0]?.url) preferredLanUrl = latest.urls[0].url;
              clearTransferErrors();
            }
          } catch {}
        };
        window.addEventListener('online', refreshHostInfo);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') refreshHostInfo();
        });
      }
    } catch {
      latestPresence = { activeCount: 0, users: [] };
      await probeEdgeP2pFallback();
    }
    await checkIncomingBeamRoom();
  }

  function activateEdgeP2pMode() {
    p2pAvailable = true;
    serverAvailable = false;
    if (statusBadge) {
      statusBadge.dataset.state = 'online';
      statusBadge.textContent = 'Online';
      statusBadge.title = 'Edge WebRTC P2P mode active';
    }
    wifiOfflineNote.hidden = true;
  }

  async function probeEdgeP2pFallback() {
    if (window.location.protocol !== 'file:') {
      try {
        const sigRes = await fetch('/api/signal?ping=1', { signal: AbortSignal.timeout(2500), cache: 'no-store' });
        if (sigRes.ok) {
          activateEdgeP2pMode();
          return;
        }
      } catch {}
    }
    markServerOffline();
  }

  function parseReceiveCodeInput(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { code: '' };
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed);
        const beamParam = u.searchParams.get('beam');
        if (beamParam) return { code: beamParam.replace(/[^a-zA-Z0-9_-]/g, '') };
        if (u.pathname.startsWith('/d/')) return { directUrl: trimmed };
      } catch {}
    }
    return { code: trimmed.replace(/[\s-]+/g, '') };
  }

  function resetReceiveUi(ui) {
    ui.card.hidden = false;
    ui.saveEl.hidden = true;
    ui.saveEl.removeAttribute('href');
    if (ui.saveAllBtn) ui.saveAllBtn.hidden = true;
    if (ui.filesList) {
      ui.filesList.hidden = true;
      ui.filesList.replaceChildren();
    }
    if (ui.errorEl) ui.errorEl.hidden = true;
    ui.progEl.value = 0;
    ui.pctEl.textContent = '0%';
  }

  function presentReceivedBatchInUi(ui, receivedFiles, subtitleText) {
    ui.progEl.value = 100;
    ui.pctEl.textContent = '100%';
    if (ui.pillEl) ui.pillEl.textContent = 'Ready';
    const files = Array.isArray(receivedFiles) ? receivedFiles : [receivedFiles];
    const totalBytes = files.reduce((sum, f) => sum + Number(f.size || 0), 0);

    if (files.length === 1) {
      const f = files[0];
      ui.metaEl.textContent = `${f.name} • ${formatBytes(f.size)}`;
      ui.labelEl.textContent = subtitleText || `Received ${f.name}`;
      if (ui.filesList) ui.filesList.hidden = true;
      if (ui.saveAllBtn) ui.saveAllBtn.hidden = true;
      ui.saveEl.href = f.url || f.directUrl || f.downloadUrl;
      ui.saveEl.download = f.name;
      ui.saveEl.textContent = `Save ${f.name}`;
      ui.saveEl.hidden = false;
      try {
        ui.saveEl.click();
      } catch {}
      return;
    }

    ui.metaEl.textContent = `${files.length} files • ${formatBytes(totalBytes)}`;
    ui.labelEl.textContent = subtitleText || `Received all ${files.length} files`;
    ui.saveEl.hidden = true;
    if (ui.filesList) {
      const rows = files.map((f) => {
        const li = document.createElement('li');
        li.className = 'batch-file-row';
        const meta = document.createElement('span');
        meta.className = 'batch-file-meta';
        meta.textContent = `${f.name} (${formatBytes(f.size)})`;
        const link = document.createElement('a');
        link.className = 'key-btn key-btn-ghost btn-sm';
        link.href = f.url || f.directUrl || f.downloadUrl;
        link.download = f.name;
        link.textContent = 'Save';
        li.append(meta, link);
        return li;
      });
      ui.filesList.replaceChildren(...rows);
      ui.filesList.hidden = false;
    }
    if (ui.saveAllBtn) {
      ui.saveAllBtn.textContent = `Download All (${files.length})`;
      ui.saveAllBtn.hidden = false;
      ui.saveAllBtn.onclick = () => {
        files.forEach((f, idx) => {
          setTimeout(() => {
            const a = document.createElement('a');
            a.href = f.url || f.directUrl || f.downloadUrl;
            a.download = f.name;
            a.click();
          }, idx * 250);
        });
      };
    }
  }

  async function startP2pReceiveIntoUi(roomCode, ui) {
    resetReceiveUi(ui);
    ui.metaEl.textContent = `Connecting to beam ${formatShareCode(roomCode)}…`;
    ui.labelEl.textContent = 'Waiting for sender…';
    if (ui.pillEl) ui.pillEl.textContent = 'Transfer';

    const p2p = await ensureP2pLoaded();
    return p2p.joinP2pReceiverSession(roomCode, {
      onBatch: ({ count, totalSize }) => {
        if (count > 1) {
          ui.metaEl.textContent = `${count} files • ${formatBytes(totalSize)}`;
        }
      },
      onMeta: (m) => {
        ui.metaEl.textContent = m.count > 1
          ? `File ${m.index + 1}/${m.count}: ${m.name} (${formatBytes(m.size)})`
          : `${m.name} • ${formatBytes(m.size)}`;
        ui.labelEl.textContent = 'Receiving directly…';
      },
      onState: (msg) => {
        ui.labelEl.textContent = msg;
      },
      onProgress: ({ pct, mbps, fileIndex, fileCount, name }) => {
        ui.progEl.value = pct;
        ui.pctEl.textContent = `${pct}%`;
        ui.labelEl.textContent = fileCount > 1
          ? `Receiving ${fileIndex + 1}/${fileCount}: ${name} (${mbps} MB/s)`
          : `Receiving (${mbps} MB/s)`;
      },
      onComplete: (result) => {
        const list = Array.isArray(result?.files) && result.files.length > 0 ? result.files : [result];
        presentReceivedBatchInUi(ui, list);
        hasCompletedTransfer = true;
        refreshActiveUsersSection();
        announce(list.length > 1 ? `All ${list.length} files received cleanly` : `${list[0].name} received cleanly`);
      },
      onError: (err) => {
        ui.metaEl.textContent = err?.message || 'P2P connection interrupted.';
        ui.labelEl.textContent = 'Transfer failed';
        if (ui.pillEl) ui.pillEl.textContent = 'Error';
      },
    });
  }

  async function checkIncomingBeamRoom() {
    const params = new URLSearchParams(window.location.search);
    const beamRoom = params.get('beam');
    const batchCode = params.get('batch');
    if (!beamRoom && !batchCode) return;
    const ui = {
      card: document.getElementById('p2p-recv-card'),
      metaEl: document.getElementById('p2p-recv-meta'),
      labelEl: document.getElementById('p2p-recv-label'),
      pctEl: document.getElementById('p2p-recv-pct'),
      progEl: document.getElementById('p2p-recv-progress'),
      saveEl: document.getElementById('p2p-recv-save'),
      saveAllBtn: document.getElementById('p2p-recv-save-all'),
      filesList: document.getElementById('p2p-recv-files'),
      pillEl: document.getElementById('p2p-recv-pill'),
    };
    const dismissEl = document.getElementById('p2p-recv-dismiss');
    if (!ui.card) return;

    let activeRecv = null;
    dismissEl?.addEventListener('click', () => {
      activeRecv?.close?.();
      ui.card.hidden = true;
    }, { once: true });

    if (batchCode) {
      resetReceiveUi(ui);
      try {
        const res = await fetch(`/api/code/${encodeURIComponent(batchCode)}`, { cache: 'no-store' });
        if (!res.ok) throw new Error('Shared files expired or removed.');
        const data = await res.json();
        const batchList = Array.isArray(data.items) && data.items.length > 0 ? data.items : [data.item];
        presentReceivedBatchInUi(ui, batchList, `Ready from Code ${formatShareCode(batchCode)}`);
      } catch (err) {
        ui.metaEl.textContent = err.message || 'Shared files expired.';
        ui.labelEl.textContent = 'Unavailable';
      }
      return;
    }

    try {
      activeRecv = await startP2pReceiveIntoUi(beamRoom, ui);
    } catch (err) {
      ui.metaEl.textContent = err.message || 'Could not join P2P beam.';
      ui.labelEl.textContent = 'Connection unavailable';
    }
  }

  // --- Camera-less Receiver: 6-Digit Share Code Lookup ---
  const codeRecvForm = document.getElementById('code-recv-form');
  const codeRecvInput = document.getElementById('code-recv-input');
  const codeOtpCells = Array.from(document.querySelectorAll('#code-otp-wrap .code-otp-cell'));
  const codeRecvError = document.getElementById('code-recv-error');

  function syncOtpSlots() {
    if (!codeRecvInput) return;
    const raw = codeRecvInput.value;
    if (/^https?:\/\//i.test(raw) || /[?&]beam=/.test(raw)) {
      const parsed = parseReceiveCodeInput(raw);
      if (parsed.code) codeRecvInput.value = parsed.code;
    } else {
      const clean = raw.replace(/\D/g, '').slice(0, 6);
      if (clean !== raw) codeRecvInput.value = clean;
    }
    const digits = codeRecvInput.value.replace(/\D/g, '').slice(0, 6);
    const activeIdx = Math.min(digits.length, 5);
    codeOtpCells.forEach((cell, idx) => {
      const ch = digits[idx] || '';
      cell.textContent = ch;
      cell.classList.toggle('is-filled', Boolean(ch));
      cell.classList.toggle('is-active', idx === activeIdx);
    });
  }

  codeRecvInput?.addEventListener('input', () => {
    if (codeRecvError) codeRecvError.hidden = true;
    syncOtpSlots();
  });
  codeRecvInput?.addEventListener('focus', syncOtpSlots);
  codeRecvInput?.addEventListener('blur', syncOtpSlots);
  syncOtpSlots();
  const codeRecvUi = {
    card: document.getElementById('code-recv-card'),
    metaEl: document.getElementById('code-recv-meta'),
    labelEl: document.getElementById('code-recv-label'),
    pctEl: document.getElementById('code-recv-pct'),
    progEl: document.getElementById('code-recv-progress'),
    saveEl: document.getElementById('code-recv-save'),
    saveAllBtn: document.getElementById('code-recv-save-all'),
    filesList: document.getElementById('code-recv-files'),
    pillEl: document.getElementById('code-recv-pill'),
    errorEl: codeRecvError,
  };
  const codeRecvDismiss = document.getElementById('code-recv-dismiss');
  let activeCodeRecv = null;

  codeRecvDismiss?.addEventListener('click', () => {
    activeCodeRecv?.close?.();
    activeCodeRecv = null;
    if (codeRecvUi.card) codeRecvUi.card.hidden = true;
  });

  codeRecvForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!codeRecvInput || !codeRecvUi.card) return;
    syncOtpSlots();
    codeRecvError.hidden = true;
    activeCodeRecv?.close?.();
    activeCodeRecv = null;

    const parsed = parseReceiveCodeInput(codeRecvInput.value);
    if (parsed.directUrl) {
      window.location.href = parsed.directUrl;
      return;
    }

    const code = parsed.code;
    if (!/^[a-zA-Z0-9_-]{4,24}$/.test(code)) {
      codeRecvError.textContent = 'Enter a valid 6-digit share code shown on the sending device.';
      codeRecvError.hidden = false;
      codeRecvInput.focus();
      return;
    }

    try {
      if (serverAvailable && /^\d{6}$/.test(code)) {
        const res = await fetch(`/api/code/${encodeURIComponent(code)}`, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          const list = Array.isArray(data.items) && data.items.length > 0 ? data.items : [data.item];
          if (list.length === 1 && list[0].encrypted) {
            openWifiUnlockDialog(list[0]);
            return;
          }
          resetReceiveUi(codeRecvUi);
          codeRecvUi.pillEl.textContent = 'Local Wi-Fi';
          presentReceivedBatchInUi(codeRecvUi, list, `Ready from Code ${formatShareCode(code)}`);
          announce(list.length > 1 ? `${list.length} files ready from code ${code}` : `${list[0].name} ready from code ${code}`);
          return;
        }
      }

      if (p2pAvailable || (serverAvailable && typeof RTCPeerConnection === 'function')) {
        activeCodeRecv = await startP2pReceiveIntoUi(code, codeRecvUi);
        return;
      }

      throw new Error(`No active file found for code ${formatShareCode(code)}.`);
    } catch (err) {
      codeRecvUi.card.hidden = true;
      codeRecvError.textContent = err?.message || `No active transfer found for code ${formatShareCode(code)}.`;
      codeRecvError.hidden = false;
    }
  });

  function markServerOffline() {
    serverAvailable = false;
    if (statusBadge) {
      statusBadge.dataset.state = 'offline';
      statusBadge.textContent = 'Offline QR';
      statusBadge.title = 'Air-gapped optical QR mode active';
    }
    wifiOfflineNote.hidden = false;
  }

  if ('serviceWorker' in navigator && (window.isSecureContext || window.location.hostname === 'localhost')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  initLocalWifiServer();
  if (!isConstrainedConnection()) {
    const scheduleIdle = window.requestIdleCallback || ((fn) => setTimeout(fn, 250));
    scheduleIdle(() => {
      ensureCodecLoaded();
      ensureQrGenLoaded();
    });
  }
})();
