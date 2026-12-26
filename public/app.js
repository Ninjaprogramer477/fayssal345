(() => {
  'use strict';

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  let items = [];
  let filter = 'all';
  let ws = null;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let clearAllTimer = null;
  let clearingConfirmed = false;
  let serverInfo = { urls: [], maxFileSizeBytes: 0, maxTextBytes: 10 * 1024 * 1024 };
  let activeUploads = new Map();
  let uploadSeq = 0;
  let dragCounter = 0;

  const deviceLabel = detectDeviceLabel();

  // -------------------------------------------------------------------------
  // Elements
  // -------------------------------------------------------------------------
  const el = {
    statusPill: document.getElementById('statusPill'),
    statusText: document.getElementById('statusText'),
    connectBtn: document.getElementById('connectBtn'),
    pasteBtn: document.getElementById('pasteBtn'),
    textInput: document.getElementById('textInput'),
    clearInputBtn: document.getElementById('clearInputBtn'),
    sendTextBtn: document.getElementById('sendTextBtn'),
    limitLabel: document.getElementById('limitLabel'),
    fileInput: document.getElementById('fileInput'),
    dropzone: document.getElementById('dropzone'),
    uploadQueue: document.getElementById('uploadQueue'),
    historyList: document.getElementById('historyList'),
    emptyState: document.getElementById('emptyState'),
    emptyTitle: document.getElementById('emptyTitle'),
    emptySub: document.getElementById('emptySub'),
    countAll: document.getElementById('countAll'),
    countText: document.getElementById('countText'),
    countFile: document.getElementById('countFile'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    clearAllLabel: document.getElementById('clearAllLabel'),
    dragOverlay: document.getElementById('dragOverlay'),
    connectModal: document.getElementById('connectModal'),
    closeConnectModal: document.getElementById('closeConnectModal'),
    urlList: document.getElementById('urlList'),
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightboxImg'),
    lightboxName: document.getElementById('lightboxName'),
    lightboxDownload: document.getElementById('lightboxDownload'),
    closeLightbox: document.getElementById('closeLightbox'),
    toastContainer: document.getElementById('toastContainer'),
  };

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------
  function detectDeviceLabel() {
    const ua = navigator.userAgent || '';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android' : 'Tablet';
    if (/Windows/i.test(ua)) return 'Windows';
    if (/Mac/i.test(ua)) return 'Mac';
    if (/Linux/i.test(ua)) return 'Linux';
    return '';
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = bytes / Math.pow(1024, idx);
    return `${idx === 0 ? Math.round(val) : val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`;
  }

  function formatExactTime(ts) {
    const d = new Date(ts);
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function formatTimestamp(ts) {
    const d = new Date(ts);
    const now = new Date();
    const diffSec = Math.max(0, Math.floor((now.getTime() - ts) / 1000));
    const clock = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

    if (diffSec < 45) return `Just now · ${clock}`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago · ${clock}`;

    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayDiff = Math.round((startOfToday - startOfDay) / 86400000);

    if (dayDiff === 0) return `Today · ${clock}`;
    if (dayDiff === 1) return `Yesterday · ${clock}`;

    const dateLabel = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return `${dateLabel} · ${clock}`;
  }

  function getSingleUrl(text) {
    const trimmed = text.trim();
    if (!trimmed || /\s/.test(trimmed)) return null;
    if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch (_) {}
    return null;
  }

  function isLikelyCode(text) {
    if (!text.includes('\n')) return false;
    const patterns = [
      /[{}\[\];()=>]/,
      /^\s*(const|let|var|function|def|class|import|export|SELECT|FROM|curl|git|npm|node|docker)\b/m,
      /^\s{2,}\S/m,
      /<\/?[a-z][\s\S]*>/i,
    ];
    let score = 0;
    for (const re of patterns) {
      if (re.test(text)) score++;
    }
    return score >= 2;
  }

  function getFileBadge(name, mime) {
    const dot = name.lastIndexOf('.');
    const ext = dot !== -1 ? name.slice(dot + 1).toLowerCase() : '';
    const shortExt = (ext || 'file').slice(0, 4).toUpperCase();

    if (ext === 'apk') return { label: 'APK', cls: 'apk' };
    if (ext === 'pdf') return { label: 'PDF', cls: 'pdf' };
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return { label: shortExt, cls: 'archive' };
    if (['mp4', 'mov', 'mkv', 'webm', 'avi', 'mp3', 'wav', 'm4a', 'ogg', 'flac'].includes(ext) || /^(video|audio)\//.test(mime || '')) {
      return { label: shortExt, cls: 'media' };
    }
    if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'json'].includes(ext)) {
      return { label: shortExt, cls: 'doc' };
    }
    return { label: shortExt, cls: '' };
  }

  function showToast(message, type = 'info') {
    const node = document.createElement('div');
    node.className = `toast ${type}`;
    node.textContent = message;
    el.toastContainer.appendChild(node);
    setTimeout(() => {
      node.style.opacity = '0';
      node.style.transition = 'opacity 0.2s ease';
      setTimeout(() => node.remove(), 220);
    }, 2400);
  }

  // Works on both HTTPS/localhost (Clipboard API) and plain HTTP LAN (execCommand fallback)
  async function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);

    let ok = false;
    try {
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    } finally {
      ta.remove();
    }
    return ok;
  }

  function flashCopied(button, defaultText) {
    const label = button.querySelector('.btn-label');
    const icon = button.querySelector('svg');
    const origSvg = icon ? icon.innerHTML : '';

    button.classList.add('btn-success');
    if (label) label.textContent = 'Copied';
    if (icon) icon.innerHTML = '<polyline points="20 6 9 17 4 12" />';

    clearTimeout(button._copyTimer);
    button._copyTimer = setTimeout(() => {
      button.classList.remove('btn-success');
      if (label) label.textContent = defaultText;
      if (icon) icon.innerHTML = origSvg;
    }, 1500);
  }

  function svgEl(paths, extraAttrs = {}) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', extraAttrs.strokeWidth || '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = paths;
    return svg;
  }

  const ICONS = {
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    open: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
  };

  function appendLinkifiedText(container, text) {
    const urlRegex = /(https?:\/\/[^\s<>'"]+)/gi;
    let lastIndex = 0;
    let match;

    while ((match = urlRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      let urlStr = match[0];
      let trailing = '';
      while (/[.,;:!?)\]]$/.test(urlStr)) {
        trailing = urlStr.slice(-1) + trailing;
        urlStr = urlStr.slice(0, -1);
      }
      try {
        const parsed = new URL(urlStr);
        const link = document.createElement('a');
        link.href = parsed.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = urlStr;
        container.appendChild(link);
      } catch (_) {
        container.appendChild(document.createTextNode(urlStr));
      }
      if (trailing) {
        container.appendChild(document.createTextNode(trailing));
      }
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      container.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  function updateStatus(state, clientCount) {
    el.statusPill.classList.remove('online', 'offline');
    if (state === 'online') {
      el.statusPill.classList.add('online');
      const count = Number(clientCount) || 1;
      el.statusText.textContent = count > 1 ? `Live · ${count}` : 'Live';
      el.statusPill.title = count === 1 ? '1 device connected' : `${count} devices connected`;
    } else if (state === 'offline') {
      el.statusPill.classList.add('offline');
      el.statusText.textContent = 'Reconnecting…';
      el.statusPill.title = 'Connection lost — retrying automatically';
    } else {
      el.statusText.textContent = 'Connecting…';
      el.statusPill.title = 'Connecting to live sync';
    }
  }

  function updateServerInfo(info) {
    if (!info) return;
    serverInfo = info;
    if (info.maxFileSizeBytes > 0) {
      el.limitLabel.textContent = `Up to ${formatBytes(info.maxFileSizeBytes)}`;
    } else {
      el.limitLabel.textContent = 'No size limit';
    }
    renderConnectUrls();
  }

  function renderConnectUrls() {
    el.urlList.innerHTML = '';
    const urls = Array.isArray(serverInfo.urls) ? serverInfo.urls : [];

    if (urls.length === 0) {
      const row = document.createElement('div');
      row.className = 'url-row';
      const info = document.createElement('div');
      info.className = 'url-info';
      const val = document.createElement('div');
      val.className = 'url-value';
      val.textContent = window.location.origin;
      info.appendChild(val);
      row.appendChild(info);
      row.appendChild(makeUrlCopyBtn(window.location.origin));
      el.urlList.appendChild(row);
      return;
    }

    for (const entry of urls) {
      const row = document.createElement('div');
      row.className = 'url-row';

      const info = document.createElement('div');
      info.className = 'url-info';
      const val = document.createElement('div');
      val.className = 'url-value';
      val.textContent = entry.url;
      const name = document.createElement('div');
      name.className = 'url-name';
      name.textContent = entry.name;
      info.appendChild(val);
      info.appendChild(name);

      row.appendChild(info);
      row.appendChild(makeUrlCopyBtn(entry.url));
      el.urlList.appendChild(row);
    }
  }

  function makeUrlCopyBtn(url) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm';
    const label = document.createElement('span');
    label.className = 'btn-label';
    label.textContent = 'Copy';
    btn.appendChild(label);
    btn.addEventListener('click', async () => {
      const ok = await copyToClipboard(url);
      if (ok) flashCopied(btn, 'Copy');
      else showToast('Could not copy URL.', 'error');
    });
    return btn;
  }

  function updateCounts() {
    const textCount = items.filter((item) => item.type === 'text').length;
    const fileCount = items.filter((item) => item.type === 'file').length;
    el.countAll.textContent = String(items.length);
    el.countText.textContent = String(textCount);
    el.countFile.textContent = String(fileCount);
    el.clearAllBtn.disabled = items.length === 0;
    if (items.length === 0) resetClearAllConfirm();
  }

  function createItemCard(item, animate = false) {
    const card = document.createElement('article');
    card.className = animate ? 'item-card item-new' : 'item-card';
    card.dataset.id = item.id;

    // Meta row
    const meta = document.createElement('div');
    meta.className = 'item-meta';

    const metaLeft = document.createElement('div');
    metaLeft.className = 'item-meta-left';

    const badge = document.createElement('span');
    let singleUrl = null;
    let codeMode = false;

    if (item.type === 'file') {
      badge.className = 'kind-badge file';
      badge.textContent = 'File';
    } else {
      singleUrl = getSingleUrl(item.content);
      codeMode = !singleUrl && isLikelyCode(item.content);
      badge.className = singleUrl ? 'kind-badge link' : codeMode ? 'kind-badge code' : 'kind-badge';
      badge.textContent = singleUrl ? 'Link' : codeMode ? 'Code' : 'Text';
    }
    metaLeft.appendChild(badge);

    if (item.source) {
      const src = document.createElement('span');
      src.className = 'source-tag';
      src.textContent = item.source;
      metaLeft.appendChild(src);
    }

    const time = document.createElement('time');
    time.className = 'timestamp';
    time.dateTime = new Date(item.createdAt).toISOString();
    time.dataset.ts = String(item.createdAt);
    time.title = formatExactTime(item.createdAt);
    time.textContent = formatTimestamp(item.createdAt);

    meta.appendChild(metaLeft);
    meta.appendChild(time);
    card.appendChild(meta);

    // Body + actions
    const actions = document.createElement('div');
    actions.className = 'item-actions';

    const actionsLeft = document.createElement('div');
    actionsLeft.className = 'item-actions-left';

    if (item.type === 'file') {
      const row = document.createElement('div');
      row.className = 'file-row';

      const downloadUrl = `/api/files/${encodeURIComponent(item.id)}/download`;
      const rawUrl = `/api/files/${encodeURIComponent(item.id)}/raw`;

      if (item.previewable) {
        const img = document.createElement('img');
        img.className = 'file-thumb';
        img.src = rawUrl;
        img.alt = item.name;
        img.loading = 'lazy';
        img.addEventListener('click', () => openLightbox(rawUrl, downloadUrl, item.name));
        row.appendChild(img);
      } else {
        const infoBadge = getFileBadge(item.name, item.mime);
        const tile = document.createElement('div');
        tile.className = `file-tile ${infoBadge.cls}`;
        tile.textContent = infoBadge.label;
        row.appendChild(tile);
      }

      const info = document.createElement('div');
      info.className = 'file-info';

      const nameEl = document.createElement('p');
      nameEl.className = 'file-name';
      nameEl.textContent = item.name;

      const metaLine = document.createElement('div');
      metaLine.className = 'file-meta';
      metaLine.textContent = formatBytes(item.size);

      info.appendChild(nameEl);
      info.appendChild(metaLine);
      row.appendChild(info);
      card.appendChild(row);

      const dlBtn = document.createElement('a');
      dlBtn.className = 'btn btn-primary btn-sm';
      dlBtn.href = downloadUrl;
      dlBtn.setAttribute('download', item.name);
      dlBtn.appendChild(svgEl(ICONS.download));
      const dlText = document.createElement('span');
      dlText.textContent = 'Download';
      dlBtn.appendChild(dlText);
      actionsLeft.appendChild(dlBtn);
    } else {
      const text = item.content || '';
      const isLong = text.length > 600 || text.split('\n').length > 10;

      if (singleUrl) {
        const linkBox = document.createElement('div');
        linkBox.className = 'link-box';
        const a = document.createElement('a');
        a.href = singleUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = text.trim();
        linkBox.appendChild(a);
        card.appendChild(linkBox);
      } else if (codeMode) {
        const pre = document.createElement('pre');
        pre.className = isLong ? 'text-body code-body collapsed' : 'text-body code-body';
        const code = document.createElement('code');
        code.textContent = text;
        pre.appendChild(code);
        card.appendChild(pre);
        if (isLong) card.appendChild(makeExpandBtn(pre));
      } else {
        const p = document.createElement('div');
        p.className = isLong ? 'text-body collapsed' : 'text-body';
        appendLinkifiedText(p, text);
        card.appendChild(p);
        if (isLong) card.appendChild(makeExpandBtn(p));
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-secondary btn-sm';
      copyBtn.appendChild(svgEl(ICONS.copy));
      const copyText = document.createElement('span');
      copyText.className = 'btn-label';
      copyText.textContent = 'Copy';
      copyBtn.appendChild(copyText);
      copyBtn.addEventListener('click', async () => {
        const ok = await copyToClipboard(text);
        if (ok) {
          flashCopied(copyBtn, 'Copy');
        } else {
          showToast('Copy blocked by browser — select text manually.', 'error');
        }
      });
      actionsLeft.appendChild(copyBtn);

      if (singleUrl) {
        const openBtn = document.createElement('a');
        openBtn.className = 'btn btn-ghost btn-sm';
        openBtn.href = singleUrl;
        openBtn.target = '_blank';
        openBtn.rel = 'noopener noreferrer';
        openBtn.appendChild(svgEl(ICONS.open));
        const openText = document.createElement('span');
        openText.textContent = 'Open';
        openBtn.appendChild(openText);
        actionsLeft.appendChild(openBtn);
      }
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn danger';
    delBtn.title = 'Delete';
    delBtn.setAttribute('aria-label', 'Delete item');
    delBtn.appendChild(svgEl(ICONS.trash));
    delBtn.addEventListener('click', () => deleteItem(item.id, delBtn));

    actions.appendChild(actionsLeft);
    actions.appendChild(delBtn);
    card.appendChild(actions);

    return card;
  }

  function makeExpandBtn(targetEl) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'expand-btn';
    btn.textContent = 'Show more';
    btn.addEventListener('click', () => {
      const collapsed = targetEl.classList.toggle('collapsed');
      btn.textContent = collapsed ? 'Show more' : 'Show less';
    });
    return btn;
  }

  function matchesFilter(item) {
    return filter === 'all' || item.type === filter;
  }

  function renderHistory() {
    updateCounts();
    const visible = items.filter(matchesFilter);
    el.historyList.innerHTML = '';

    if (visible.length === 0) {
      el.emptyState.classList.remove('hidden');
      if (items.length === 0) {
        el.emptyTitle.textContent = 'Nothing shared yet';
        el.emptySub.textContent = 'Send a note or drop a file to see it appear instantly on all your devices.';
      } else {
        el.emptyTitle.textContent = filter === 'file' ? 'No files yet' : 'No text notes yet';
        el.emptySub.textContent = 'Switch back to All to view your other shared items.';
      }
      return;
    }

    el.emptyState.classList.add('hidden');
    const frag = document.createDocumentFragment();
    for (const item of visible) {
      frag.appendChild(createItemCard(item, false));
    }
    el.historyList.appendChild(frag);
  }

  function upsertItemTop(item) {
    const existsIdx = items.findIndex((i) => i.id === item.id);
    if (existsIdx !== -1) return;
    items.unshift(item);
    updateCounts();

    if (matchesFilter(item)) {
      el.emptyState.classList.add('hidden');
      el.historyList.prepend(createItemCard(item, true));
    }
  }

  function removeItemFromUI(id) {
    const idx = items.findIndex((i) => i.id === id);
    if (idx !== -1) items.splice(idx, 1);
    updateCounts();

    const node = el.historyList.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (node) node.remove();

    if (items.filter(matchesFilter).length === 0) {
      renderHistory();
    }
  }

  // Refresh relative timestamps once every 30s
  setInterval(() => {
    const nodes = el.historyList.querySelectorAll('time[data-ts]');
    for (const node of nodes) {
      const ts = Number(node.dataset.ts);
      if (ts) node.textContent = formatTimestamp(ts);
    }
  }, 30000);

  // -------------------------------------------------------------------------
  // Actions (HTTP + WS)
  // -------------------------------------------------------------------------
  async function sendText() {
    const content = el.textInput.value;
    if (!content.trim()) {
      el.textInput.focus();
      return;
    }

    el.sendTextBtn.disabled = true;
    const clearComposer = () => {
      el.textInput.value = '';
      autoResizeTextarea();
      updateComposerButtons();
      el.textInput.focus();
    };

    try {
      // Send over REST so confirmation is deterministic and works even mid-reconnect
      const res = await fetch('/api/text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, source: deviceLabel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to send text.');
      }
      if (data.item) upsertItemTop(data.item);
      clearComposer();
    } catch (err) {
      showToast(err.message || 'Could not send text.', 'error');
    } finally {
      el.sendTextBtn.disabled = false;
    }
  }

  async function deleteItem(id, btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await fetch(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Delete failed.');
      }
      removeItemFromUI(id);
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err.message || 'Could not delete item.', 'error');
    }
  }

  function resetClearAllConfirm() {
    clearTimeout(clearAllTimer);
    clearingConfirmed = false;
    el.clearAllBtn.classList.remove('confirming');
    el.clearAllLabel.textContent = 'Clear All';
  }

  async function handleClearAllClick() {
    if (items.length === 0) return;
    if (!clearingConfirmed) {
      clearingConfirmed = true;
      el.clearAllBtn.classList.add('confirming');
      el.clearAllLabel.textContent = 'Confirm Clear?';
      clearAllTimer = setTimeout(resetClearAllConfirm, 3500);
      return;
    }

    resetClearAllConfirm();
    el.clearAllBtn.disabled = true;
    try {
      const res = await fetch('/api/items', { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to clear history.');
      items = [];
      renderHistory();
      showToast('History cleared.', 'success');
    } catch (err) {
      updateCounts();
      showToast(err.message || 'Could not clear history.', 'error');
    }
  }

  // -------------------------------------------------------------------------
  // File Upload (Streaming XHR with live progress bar)
  // -------------------------------------------------------------------------
  function enqueueFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (files.length === 0) return;
    for (const file of files) {
      uploadFile(file);
    }
  }

  function uploadFile(file) {
    if (file.size === 0) {
      showToast(`"${file.name}" is empty.`, 'error');
      return;
    }
    if (serverInfo.maxFileSizeBytes > 0 && file.size > serverInfo.maxFileSizeBytes) {
      showToast(`"${file.name}" exceeds ${formatBytes(serverInfo.maxFileSizeBytes)} limit.`, 'error');
      return;
    }

    const uploadId = ++uploadSeq;
    const row = document.createElement('div');
    row.className = 'upload-item';

    const top = document.createElement('div');
    top.className = 'upload-top';
    const nameEl = document.createElement('span');
    nameEl.className = 'upload-name';
    nameEl.textContent = file.name || 'file';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'upload-cancel';
    cancelBtn.title = 'Cancel upload';
    cancelBtn.setAttribute('aria-label', 'Cancel upload');
    cancelBtn.appendChild(svgEl(ICONS.close, { strokeWidth: '2.2' }));
    top.appendChild(nameEl);
    top.appendChild(cancelBtn);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    track.appendChild(fill);

    const meta = document.createElement('div');
    meta.className = 'upload-meta';
    const metaLeft = document.createElement('span');
    metaLeft.textContent = `0% · 0 B / ${formatBytes(file.size)}`;
    const metaRight = document.createElement('span');
    metaRight.textContent = 'Starting…';
    meta.appendChild(metaLeft);
    meta.appendChild(metaRight);

    row.appendChild(top);
    row.appendChild(track);
    row.appendChild(meta);
    el.uploadQueue.prepend(row);

    const xhr = new XMLHttpRequest();
    activeUploads.set(uploadId, xhr);

    const startTime = Date.now();
    let lastSampleTime = startTime;
    let lastSampleLoaded = 0;
    let speedText = '';

    xhr.open('POST', '/api/upload', true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name || 'file'));
    if (file.type) xhr.setRequestHeader('X-Mime-Type', encodeURIComponent(file.type));
    if (deviceLabel) xhr.setRequestHeader('X-Source', encodeURIComponent(deviceLabel));

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
      fill.style.width = `${pct}%`;

      const now = Date.now();
      const dt = (now - lastSampleTime) / 1000;
      if (dt >= 0.35) {
        const bps = (ev.loaded - lastSampleLoaded) / dt;
        if (bps > 0) speedText = `${formatBytes(bps)}/s`;
        lastSampleTime = now;
        lastSampleLoaded = ev.loaded;
      }

      metaLeft.textContent = `${pct}% · ${formatBytes(ev.loaded)} / ${formatBytes(ev.total)}`;
      metaRight.textContent = pct === 100 ? 'Saving…' : speedText || 'Uploading…';
    };

    const finishError = (message) => {
      activeUploads.delete(uploadId);
      row.classList.add('error');
      fill.style.width = '100%';
      metaLeft.textContent = message;
      metaRight.textContent = '';
      cancelBtn.onclick = () => row.remove();
    };

    xhr.onload = () => {
      activeUploads.delete(uploadId);
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch (_) {}

      if (xhr.status >= 200 && xhr.status < 300 && data.item) {
        fill.style.width = '100%';
        metaLeft.textContent = `100% · ${formatBytes(file.size)}`;
        metaRight.textContent = 'Sent';
        upsertItemTop(data.item);
        setTimeout(() => row.remove(), 450);
      } else {
        finishError(data.error || `Upload failed (${xhr.status})`);
      }
    };

    xhr.onerror = () => finishError('Network error during upload.');
    xhr.onabort = () => {
      activeUploads.delete(uploadId);
      row.remove();
    };

    cancelBtn.onclick = () => {
      if (activeUploads.has(uploadId)) {
        xhr.abort();
      } else {
        row.remove();
      }
    };

    xhr.send(file);
  }

  // -------------------------------------------------------------------------
  // WebSocket Real-Time Sync
  // -------------------------------------------------------------------------
  function connectWebSocket() {
    clearTimeout(reconnectTimer);
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    try {
      ws = new WebSocket(wsUrl);
    } catch (_) {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      reconnectAttempts = 0;
      updateStatus('online', 1);
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'init':
          if (Array.isArray(msg.items)) {
            items = msg.items;
            renderHistory();
          }
          if (msg.server) {
            updateServerInfo(msg.server);
            updateStatus('online', msg.server.clients);
          }
          break;
        case 'presence':
          updateStatus('online', msg.clients);
          break;
        case 'item:added':
          if (msg.item) upsertItemTop(msg.item);
          break;
        case 'item:deleted':
          if (msg.id) removeItemFromUI(msg.id);
          break;
        case 'history:cleared':
          items = [];
          renderHistory();
          break;
        case 'error':
          if (msg.message) showToast(msg.message, 'error');
          break;
      }
    };

    ws.onclose = () => {
      ws = null;
      updateStatus('offline');
      scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        if (ws) ws.close();
      } catch (_) {}
    };
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = Math.min(500 * Math.pow(2, reconnectAttempts), 5000);
    reconnectAttempts++;
    reconnectTimer = setTimeout(connectWebSocket, delay);
  }

  // Fallback initial fetch so UI renders instantly even if WS handshake lags
  async function fetchInitial() {
    try {
      const res = await fetch('/api/items', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.items) && items.length === 0) {
        items = data.items;
        renderHistory();
      }
      if (data.server) updateServerInfo(data.server);
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // UI Controls & Events
  // -------------------------------------------------------------------------
  function autoResizeTextarea() {
    el.textInput.style.height = 'auto';
    const next = Math.min(Math.max(el.textInput.scrollHeight, 120), 340);
    el.textInput.style.height = `${next}px`;
  }

  function updateComposerButtons() {
    const hasText = el.textInput.value.length > 0;
    el.clearInputBtn.classList.toggle('hidden', !hasText);
  }

  el.textInput.addEventListener('input', () => {
    autoResizeTextarea();
    updateComposerButtons();
  });

  el.textInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendText();
    }
  });

  // Allow pasting images/files directly into the textarea (e.g., Ctrl+V screenshot)
  el.textInput.addEventListener('paste', (e) => {
    const clip = e.clipboardData;
    if (!clip || !clip.items) return;
    const files = [];
    for (const item of clip.items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) {
          if (!f.name || f.name === 'image.png') {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const ext = (f.type && f.type.split('/')[1]) || 'png';
            files.push(new File([f], `paste-${stamp}.${ext === 'jpeg' ? 'jpg' : ext}`, { type: f.type }));
          } else {
            files.push(f);
          }
        }
      }
    }
    if (files.length > 0 && !clip.getData('text/plain')) {
      e.preventDefault();
      enqueueFiles(files);
      showToast(`Uploading ${files.length} pasted ${files.length === 1 ? 'file' : 'files'}…`);
    }
  });

  el.sendTextBtn.addEventListener('click', sendText);

  el.clearInputBtn.addEventListener('click', () => {
    el.textInput.value = '';
    autoResizeTextarea();
    updateComposerButtons();
    el.textInput.focus();
  });

  el.pasteBtn.addEventListener('click', async () => {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      el.textInput.focus();
      showToast('Press Ctrl+V or long-press the box to paste.');
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        showToast('Clipboard is empty.');
        return;
      }
      el.textInput.value = el.textInput.value ? `${el.textInput.value}\n${text}` : text;
      autoResizeTextarea();
      updateComposerButtons();
      el.textInput.focus();
    } catch (_) {
      el.textInput.focus();
      showToast('Paste blocked — long-press or press Ctrl+V.');
    }
  });

  // Hide Paste button when unsupported (e.g. insecure LAN HTTP)
  if (!navigator.clipboard || !navigator.clipboard.readText || !window.isSecureContext) {
    el.pasteBtn.classList.add('hidden');
  }

  // File picker & dropzone
  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.fileInput.addEventListener('change', () => {
    if (el.fileInput.files && el.fileInput.files.length > 0) {
      enqueueFiles(el.fileInput.files);
      el.fileInput.value = '';
    }
  });

  // Drag-and-drop across entire window
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragCounter++;
    el.dragOverlay.classList.remove('hidden');
    el.dropzone.classList.add('dragover');
  });

  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) {
      el.dragOverlay.classList.add('hidden');
      el.dropzone.classList.remove('dragover');
    }
  });

  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragCounter = 0;
    el.dragOverlay.classList.add('hidden');
    el.dropzone.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      enqueueFiles(e.dataTransfer.files);
    }
  });

  window.addEventListener('blur', () => {
    dragCounter = 0;
    el.dragOverlay.classList.add('hidden');
    el.dropzone.classList.remove('dragover');
  });

  // Filter tabs
  document.querySelectorAll('.tab[data-filter]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const next = tab.dataset.filter;
      if (next === filter) return;
      filter = next;
      document.querySelectorAll('.tab[data-filter]').forEach((t) => {
        const active = t.dataset.filter === filter;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
      renderHistory();
    });
  });

  // Clear all
  el.clearAllBtn.addEventListener('click', handleClearAllClick);

  // Connect modal
  function openConnectModal() {
    renderConnectUrls();
    el.connectModal.classList.remove('hidden');
  }

  function closeConnectModal() {
    el.connectModal.classList.add('hidden');
  }

  el.connectBtn.addEventListener('click', openConnectModal);
  el.closeConnectModal.addEventListener('click', closeConnectModal);
  el.connectModal.addEventListener('click', (e) => {
    if (e.target === el.connectModal) closeConnectModal();
  });

  // Lightbox
  function openLightbox(rawUrl, downloadUrl, name) {
    el.lightboxImg.src = rawUrl;
    el.lightboxImg.alt = name;
    el.lightboxName.textContent = name;
    el.lightboxDownload.href = downloadUrl;
    el.lightboxDownload.setAttribute('download', name);
    el.lightbox.classList.remove('hidden');
  }

  function closeLightbox() {
    el.lightbox.classList.add('hidden');
    el.lightboxImg.src = '';
  }

  el.closeLightbox.addEventListener('click', closeLightbox);
  el.lightbox.addEventListener('click', (e) => {
    if (e.target === el.lightbox) closeLightbox();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeConnectModal();
      closeLightbox();
    }
  });

  // Reconnect immediately when waking phone screen or regaining network
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (!ws || ws.readyState !== WebSocket.OPEN)) {
      reconnectAttempts = 0;
      connectWebSocket();
    }
  });

  window.addEventListener('online', () => {
    reconnectAttempts = 0;
    connectWebSocket();
  });

  // Boot
  fetchInitial();
  connectWebSocket();
  updateComposerButtons();
})();
