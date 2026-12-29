// recent-handler.js - Latest 3 bottom thumbnails (right-click copy / double-click open / clickable fallback) & History popover
(function exposeRecentHandler(root) {
  const MAX_STRIP_ITEMS = 3;
  const MAX_HISTORY_ITEMS = 20;
  let items = [];

  function init() {
    const openArchiveHandler = async () => {
      try {
        const res = await fetch('/api/open-scans', { method: 'POST' });
        if (!res.ok) throw new Error(UI.t('error.openFolder'));
        UI.log(UI.t('log.folderOpened'));
      } catch (err) {
        UI.setStatus(UI.t('status.openFolderFailed', { message: err.message }), 'error');
        UI.showToast(UI.t('status.openFolderFailed', { message: err.message }), 'error');
      }
    };

    if (UI.elements.openFolderButton) {
      UI.elements.openFolderButton.addEventListener('click', openArchiveHandler);
    }
    if (UI.elements.settingsOpenFolderButton) {
      UI.elements.settingsOpenFolderButton.addEventListener('click', openArchiveHandler);
    }

    loadTodayCaptures();
  }

  function formatCaptureTime(entry) {
    const ts = entry.mtime || (entry.meta && entry.meta.capturedAt ? Date.parse(entry.meta.capturedAt) : Date.now());
    const date = new Date(Number.isFinite(ts) ? ts : Date.now());
    const now = new Date();
    const isToday = date.toDateString() === now.toDateString();
    const timeStr = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (isToday) {
      return `${UI.t('recent.today')} ${timeStr}`;
    }
    const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${dateStr}, ${timeStr}`;
  }

  async function loadTodayCaptures() {
    try {
      const res = await fetch(`/api/captures?limit=${MAX_HISTORY_ITEMS}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const loaded = data.items || [];
      items = loaded.map((it) => ({
        imagePath: it.relativeImagePath || it.imagePath,
        imageSrc: it.url,
        meta: it.meta || {},
        mtime: it.mtime || Date.now(),
      }));
      renderAll();
      if (items.length > 0) {
        UI.log(UI.t('log.loadedToday', { count: items.length }));
      }
    } catch (err) {
      UI.log(UI.t('log.loadHistoryFailed', { message: err.message }), 'warn');
    }
  }

  async function openFileNatively(filePath) {
    try {
      UI.log(UI.t('log.openingFile', { path: filePath }));
      const response = await fetch('/api/open-file', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || UI.t('error.openFile'));
      UI.log(UI.t('log.openedFile', { path: filePath }));
    } catch (err) {
      UI.setStatus(UI.t('status.openFileFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.openFileFailed', { message: err.message }), 'error');
    }
  }

  async function copyCaptureImage(imageSrc, imagePath) {
    try {
      await root.DeskLensClipboard.copyImageSource(imageSrc);
      UI.showToast(UI.t('toast.copiedImage'), 'success');
      return true;
    } catch (_) {
      UI.showToast(UI.t('toast.copyImageFallback'), 'error', {
        actionLabel: UI.t('toast.retryCopy'),
        onAction: () => {
          root.DeskLensClipboard.copyImageSource(imageSrc)
            .then(() => UI.showToast(UI.t('toast.copiedImage'), 'success'))
            .catch(() => {
              if (imagePath) openFileNatively(imagePath);
            });
        },
      });
      return false;
    }
  }

  async function deleteCapture(entry) {
    const fileName = String(entry.imagePath || '').split('/').pop();
    const confirmDelete = confirm(UI.t('recent.confirmDelete', { fileName }));
    if (!confirmDelete) return;

    try {
      UI.log(UI.t('log.deleting', { path: entry.imagePath }));
      const response = await fetch('/api/captures', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: entry.imagePath }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || UI.t('error.delete'));

      items = items.filter((it) => it.imagePath !== entry.imagePath);
      renderAll();
      UI.log(UI.t('log.deleted', { fileName }));
      UI.showToast(UI.t('toast.deleted'), 'success');
    } catch (err) {
      UI.setStatus(UI.t('status.deleteFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.deleteFailed', { message: err.message }), 'error');
    }
  }

  function renderStrip() {
    const strip = UI.elements.recentStrip;
    if (!strip) return;
    strip.innerHTML = '';

    // Latest at most 3 thumbnails, newest on left; show only actual count
    const latestThree = items.slice(0, MAX_STRIP_ITEMS);
    latestThree.forEach((entry, index) => {
      const card = document.createElement('div');
      card.className = `recent-thumb-card${index === 0 ? ' is-latest' : ''}`;
      card.tabIndex = 0;
      card.setAttribute('role', 'group');
      card.setAttribute('aria-label', `${formatCaptureTime(entry)} — ${UI.t('recent.thumbHint')}`);
      card.title = UI.t('recent.thumbHint');
      card.dataset.imagePath = entry.imagePath;
      card.dataset.imageSrc = entry.imageSrc;

      const img = document.createElement('img');
      img.src = entry.imageSrc;
      img.alt = UI.t('recent.thumbAlt');
      img.loading = 'lazy';
      img.draggable = false;

      // Accessible clickable copy fallback button (visible on hover/focus)
      const copyFallbackBtn = document.createElement('button');
      copyFallbackBtn.type = 'button';
      copyFallbackBtn.className = 'thumb-copy-fallback copy-image-btn';
      copyFallbackBtn.title = UI.t('recent.copyImage');
      copyFallbackBtn.setAttribute('aria-label', UI.t('recent.copyImage'));
      copyFallbackBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5" stroke="currentColor" stroke-width="1.6"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" stroke="currentColor" stroke-width="1.6"/></svg>';

      copyFallbackBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyCaptureImage(entry.imageSrc, entry.imagePath);
      });

      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        copyCaptureImage(entry.imageSrc, entry.imagePath);
      });

      card.addEventListener('dblclick', () => {
        openFileNatively(entry.imagePath);
      });

      // Keyboard fallback: Enter opens file, C copies image
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          openFileNatively(entry.imagePath);
        } else if (e.key === 'c' || e.key === 'C') {
          e.preventDefault();
          copyCaptureImage(entry.imageSrc, entry.imagePath);
        }
      });

      card.appendChild(img);
      card.appendChild(copyFallbackBtn);
      strip.appendChild(card);
    });
  }

  function renderHistoryList() {
    const listElement = UI.elements.recentList;
    if (!listElement) return;
    listElement.innerHTML = '';

    if (UI.elements.recentEmptyHint) {
      UI.elements.recentEmptyHint.hidden = items.length > 0;
    }

    items.forEach((entry) => {
      const li = document.createElement('li');
      li.className = 'history-item';
      li.dataset.imagePath = entry.imagePath;
      li.dataset.imageSrc = entry.imageSrc;

      const thumb = document.createElement('img');
      thumb.src = entry.imageSrc;
      thumb.alt = UI.t('recent.thumbAlt');
      thumb.loading = 'lazy';

      const info = document.createElement('div');
      info.className = 'history-item-info';
      const timeEl = document.createElement('span');
      timeEl.className = 'history-item-time';
      timeEl.textContent = formatCaptureTime(entry);
      info.appendChild(timeEl);

      if (entry.meta && entry.meta.width && entry.meta.height) {
        const subEl = document.createElement('span');
        subEl.className = 'history-item-meta';
        subEl.textContent = `${entry.meta.width} × ${entry.meta.height}`;
        info.appendChild(subEl);
      }

      const actions = document.createElement('div');
      actions.className = 'history-item-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'icon-action-btn copy-image-btn';
      copyBtn.title = UI.t('recent.copyImage');
      copyBtn.setAttribute('aria-label', UI.t('recent.copyImage'));
      copyBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true"><rect x="6" y="6" width="9.5" height="9.5" rx="1.6" stroke="currentColor" stroke-width="1.6"/><path d="M12 6V4A1.5 1.5 0 0 0 10.5 2.5h-6A1.5 1.5 0 0 0 3 4v6A1.5 1.5 0 0 0 4.5 11.5H6" stroke="currentColor" stroke-width="1.6"/></svg>';
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyCaptureImage(entry.imageSrc, entry.imagePath);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'icon-action-btn delete-btn';
      delBtn.title = UI.t('recent.delete');
      delBtn.setAttribute('aria-label', UI.t('recent.delete'));
      delBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M3.5 5h11M7 5V3.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V5M5 5l.7 9.2a1.5 1.5 0 0 0 1.5 1.3h3.6a1.5 1.5 0 0 0 1.5-1.3L13 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteCapture(entry);
      });

      actions.appendChild(copyBtn);
      actions.appendChild(delBtn);

      li.addEventListener('dblclick', () => openFileNatively(entry.imagePath));
      li.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        copyCaptureImage(entry.imageSrc, entry.imagePath);
      });

      li.appendChild(thumb);
      li.appendChild(info);
      li.appendChild(actions);
      listElement.appendChild(li);
    });
  }

  function renderAll() {
    renderStrip();
    renderHistoryList();
  }

  function addRecentCapture(payload, localImageData) {
    const imagePath = payload.relativeImagePath || payload.imagePath;
    const entry = {
      imagePath,
      imageSrc: localImageData || payload.imageUrl,
      meta: payload.meta || {},
      mtime: Date.now(),
    };
    items = [entry, ...items.filter((it) => it.imagePath !== imagePath)].slice(0, MAX_HISTORY_ITEMS);
    renderAll();
  }

  function refreshLocalizedUi() {
    renderAll();
  }

  root.RecentHandler = {
    init,
    addRecentCapture,
    refreshLocalizedUi,
    loadTodayCaptures,
    copyCaptureImage,
    openFileNatively,
    getItems: () => items.slice(),
  };
})(window);
