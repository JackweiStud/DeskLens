// recent-handler.js - Save folder settings, latest 3 thumbnails across all dates, paginated History popover, right-click copy & dblclick open
(function exposeRecentHandler(root) {
  const MAX_STRIP_ITEMS = 3;
  const HISTORY_PAGE_SIZE = 20;

  let items = [];
  let hasMore = false;
  let nextOffset = 0;
  let loadingCaptures = false;
  let settingsState = {
    outputDir: '',
    defaultOutputDir: '',
    source: 'default',
    envOverride: false,
    envVar: null,
    pickerSupported: false,
    warning: '',
  };

  function init() {
    const openArchiveHandler = async () => {
      try {
        const res = await fetch('/api/open-scans', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || UI.t('error.openFolder'));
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
    if (UI.elements.historyLoadMoreBtn) {
      UI.elements.historyLoadMoreBtn.addEventListener('click', () => {
        loadCaptures({ reset: false });
      });
    }

    bindSaveFolderEvents();
    loadSettings();
    loadCaptures({ reset: true });
  }

  function setFolderError(message) {
    const errEl = UI.elements.saveFolderError;
    if (!errEl) return;
    if (message) {
      errEl.textContent = message;
      errEl.hidden = false;
    } else {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  }

  function closeSaveFolderEditor() {
    if (UI.elements.saveFolderEditor) {
      UI.elements.saveFolderEditor.hidden = true;
    }
    setFolderError('');
  }

  function openSaveFolderEditor() {
    if (!UI.elements.saveFolderEditor) return;
    if (settingsState.envOverride) {
      const msg = UI.t('settings.saveFolderEnv', { envVar: settingsState.envVar || 'DESKLENS_OUTPUT_DIR' });
      UI.showToast(msg, 'error');
      return;
    }
    UI.elements.saveFolderEditor.hidden = false;
    setFolderError('');
    if (UI.elements.saveFolderInput) {
      UI.elements.saveFolderInput.value = settingsState.outputDir || '';
      if (typeof UI.elements.saveFolderInput.focus === 'function') {
        UI.elements.saveFolderInput.focus();
      }
    }
  }

  function renderSettingsUi() {
    const displayEl = UI.elements.saveFolderDisplay;
    if (displayEl) {
      displayEl.textContent = settingsState.outputDir || UI.t('settings.saveFolderLoading');
      displayEl.title = settingsState.outputDir || '';
    }

    const noteEl = UI.elements.saveFolderSourceNote;
    if (noteEl) {
      if (settingsState.envOverride) {
        noteEl.textContent = UI.t('settings.saveFolderEnv', {
          envVar: settingsState.envVar || 'DESKLENS_OUTPUT_DIR',
        });
        noteEl.hidden = false;
      } else if (settingsState.warning) {
        noteEl.textContent = settingsState.warning;
        noteEl.hidden = false;
      } else if (settingsState.source === 'config') {
        noteEl.textContent = UI.t('settings.saveFolderCustom');
        noteEl.hidden = false;
      } else {
        noteEl.textContent = UI.t('settings.saveFolderDefault');
        noteEl.hidden = false;
      }
    }

    if (UI.elements.changeSaveFolderButton) {
      UI.elements.changeSaveFolderButton.disabled = Boolean(settingsState.envOverride);
    }
    if (UI.elements.pickSaveFolderButton) {
      UI.elements.pickSaveFolderButton.hidden = !settingsState.pickerSupported || Boolean(settingsState.envOverride);
    }
    if (UI.elements.resetSaveFolderButton) {
      UI.elements.resetSaveFolderButton.hidden = settingsState.source !== 'config' || Boolean(settingsState.envOverride);
    }
  }

  async function loadSettings() {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      settingsState = {
        outputDir: data.outputDir || '',
        defaultOutputDir: data.defaultOutputDir || '',
        source: data.source || 'default',
        envOverride: Boolean(data.envOverride),
        envVar: data.envVar || null,
        pickerSupported: Boolean(data.pickerSupported),
        warning: data.warning || '',
      };
      renderSettingsUi();
      return settingsState;
    } catch (err) {
      UI.log(UI.t('settings.saveFolderUpdateFailed', { message: err.message }), 'warn');
      return null;
    }
  }

  async function applySaveFolder(nextPath, { reset = false } = {}) {
    setFolderError('');
    if (UI.elements.applySaveFolderButton) UI.elements.applySaveFolderButton.disabled = true;
    if (UI.elements.resetSaveFolderButton) UI.elements.resetSaveFolderButton.disabled = true;

    try {
      const payload = reset ? { reset: true } : { outputDir: String(nextPath || '').trim() };
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const message = data.error || `HTTP ${res.status}`;
        setFolderError(message);
        UI.log(UI.t('log.folderChangeFailed', { message }), 'error');
        UI.showToast(UI.t('settings.saveFolderUpdateFailed', { message }), 'error');
        return { ok: false, error: message };
      }

      settingsState = {
        outputDir: data.outputDir || '',
        defaultOutputDir: data.defaultOutputDir || '',
        source: data.source || 'default',
        envOverride: Boolean(data.envOverride),
        envVar: data.envVar || null,
        pickerSupported: Boolean(data.pickerSupported),
        warning: data.warning || '',
      };
      renderSettingsUi();
      closeSaveFolderEditor();

      UI.log(UI.t('log.folderChanged', { path: settingsState.outputDir }));
      UI.showToast(UI.t(reset ? 'toast.saveFolderReset' : 'toast.saveFolderUpdated'), 'success');

      await loadCaptures({ reset: true });
      return { ok: true, settings: settingsState };
    } catch (err) {
      setFolderError(err.message);
      UI.log(UI.t('log.folderChangeFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('settings.saveFolderUpdateFailed', { message: err.message }), 'error');
      return { ok: false, error: err.message };
    } finally {
      if (UI.elements.applySaveFolderButton) UI.elements.applySaveFolderButton.disabled = false;
      if (UI.elements.resetSaveFolderButton) UI.elements.resetSaveFolderButton.disabled = false;
    }
  }

  async function pickFolderNatively() {
    if (!settingsState.pickerSupported) return;
    setFolderError('');
    if (UI.elements.pickSaveFolderButton) UI.elements.pickSaveFolderButton.disabled = true;
    try {
      const res = await fetch('/api/settings/pick-folder', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (!data.cancelled && data.path) {
        if (UI.elements.saveFolderInput) {
          UI.elements.saveFolderInput.value = data.path;
        }
        await applySaveFolder(data.path);
      }
    } catch (err) {
      setFolderError(err.message);
      UI.showToast(UI.t('settings.saveFolderPickerFailed', { message: err.message }), 'error');
    } finally {
      if (UI.elements.pickSaveFolderButton) UI.elements.pickSaveFolderButton.disabled = false;
    }
  }

  function bindSaveFolderEvents() {
    if (UI.elements.changeSaveFolderButton) {
      UI.elements.changeSaveFolderButton.addEventListener('click', () => {
        if (UI.elements.saveFolderEditor && !UI.elements.saveFolderEditor.hidden) {
          closeSaveFolderEditor();
        } else {
          openSaveFolderEditor();
        }
      });
    }
    if (UI.elements.cancelSaveFolderButton) {
      UI.elements.cancelSaveFolderButton.addEventListener('click', closeSaveFolderEditor);
    }
    if (UI.elements.applySaveFolderButton) {
      UI.elements.applySaveFolderButton.addEventListener('click', () => {
        const val = UI.elements.saveFolderInput ? UI.elements.saveFolderInput.value : '';
        applySaveFolder(val);
      });
    }
    if (UI.elements.saveFolderInput) {
      UI.elements.saveFolderInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applySaveFolder(UI.elements.saveFolderInput.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeSaveFolderEditor();
        }
      });
    }
    if (UI.elements.resetSaveFolderButton) {
      UI.elements.resetSaveFolderButton.addEventListener('click', () => {
        applySaveFolder('', { reset: true });
      });
    }
    if (UI.elements.pickSaveFolderButton) {
      UI.elements.pickSaveFolderButton.addEventListener('click', pickFolderNatively);
    }
  }

  function formatCaptureTime(entry) {
    const rawTs = entry.mtime
      || (entry.capturedAt ? Date.parse(entry.capturedAt) : NaN)
      || (entry.meta && entry.meta.captured_at ? Date.parse(entry.meta.captured_at) : NaN);
    const date = new Date(Number.isFinite(rawTs) ? rawTs : Date.now());
    const now = new Date();
    const isToday = date.toDateString() === now.toDateString();
    const timeStr = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (isToday) {
      return `${UI.t('recent.today')} ${timeStr}`;
    }
    const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${dateStr}, ${timeStr}`;
  }

  async function loadCaptures({ reset = true, limit = HISTORY_PAGE_SIZE } = {}) {
    if (loadingCaptures) return;
    loadingCaptures = true;
    const offset = reset ? 0 : nextOffset;

    if (!reset && UI.elements.historyLoadMoreBtn) {
      UI.elements.historyLoadMoreBtn.disabled = true;
      UI.elements.historyLoadMoreBtn.textContent = UI.t('recent.loadingMore');
    }

    try {
      const res = await fetch(`/api/captures?limit=${limit}&offset=${offset}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const loaded = (data.items || []).map((it) => ({
        imagePath: it.relativeImagePath || it.imagePath,
        imageSrc: it.url,
        kind: it.kind,
        dateDir: it.dateDir || String(it.relativeImagePath || it.imagePath || '').split('/')[0],
        capturedAt: it.capturedAt || (it.meta && it.meta.captured_at) || '',
        meta: it.meta || {},
        mtime: it.mtime || Date.now(),
      }));

      if (reset) {
        items = loaded;
      } else {
        const existing = new Set(items.map((it) => it.imagePath));
        for (const entry of loaded) {
          if (!existing.has(entry.imagePath)) {
            items.push(entry);
            existing.add(entry.imagePath);
          }
        }
      }

      hasMore = Boolean(data.hasMore);
      nextOffset = typeof data.nextOffset === 'number' ? data.nextOffset : offset + loaded.length;

      renderAll();
      if (reset && items.length > 0) {
        UI.log(UI.t('log.loadedToday', { count: items.length }));
      }
    } catch (err) {
      UI.log(UI.t('log.loadHistoryFailed', { message: err.message }), 'warn');
    } finally {
      loadingCaptures = false;
      syncLoadMoreButton();
    }
  }

  function syncLoadMoreButton() {
    const btn = UI.elements.historyLoadMoreBtn;
    if (!btn) return;
    btn.hidden = !hasMore;
    btn.disabled = loadingCaptures;
    btn.textContent = loadingCaptures ? UI.t('recent.loadingMore') : UI.t('recent.loadMore');
  }

  async function openFileNatively(filePath) {
    try {
      UI.log(UI.t('log.openingFile', { path: filePath }));
      const response = await fetch('/api/open-file', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || UI.t('error.openFile'));
      UI.log(UI.t('log.openedFile', { path: filePath }));
      return true;
    } catch (err) {
      UI.setStatus(UI.t('status.openFileFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.openFileFailed', { message: err.message }), 'error');
      return false;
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
    const confirmDelete = confirm(UI.t(entry.kind === 'video' ? 'record.delete' : 'recent.confirmDelete', { fileName }));
    if (!confirmDelete) return;

    try {
      UI.log(UI.t('log.deleting', { path: entry.imagePath }));
      const response = await fetch('/api/captures', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: entry.imagePath }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || UI.t('error.delete'));

      items = items.filter((it) => it.imagePath !== entry.imagePath);
      if (nextOffset > 0) nextOffset -= 1;
      renderAll();
      UI.log(UI.t('log.deleted', { fileName }));
      UI.showToast(UI.t('toast.deleted'), 'success');
    } catch (err) {
      UI.setStatus(UI.t('status.deleteFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.deleteFailed', { message: err.message }), 'error');
    }
  }

  function makeThumbnail(entry) {
    const video = entry.kind === 'video';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.alt = video ? '' : UI.t('recent.thumbAlt');
    // Old screenshots have no preview sidecar. Only load visible originals in that case.
    if (entry.meta.thumbnail || !video) img.src = entry.meta.thumbnail || entry.imageSrc;
    if (!video) return img;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'video-thumb';
    const duration = root.DeskLensUiLogic.formatDuration(entry.meta.durationMs);
    button.title = UI.t('record.open') + ' · ' + duration;
    button.setAttribute('aria-label', button.title);
    if (entry.meta.thumbnail) button.appendChild(img);
    const badge = document.createElement('span');
    badge.textContent = '▶ ' + duration;
    button.appendChild(badge);
    button.addEventListener('click', e => {
      e.stopPropagation();
      if (e.detail !== 2) openFileNatively(entry.imagePath);
    });
    button.addEventListener('dblclick', e => e.stopPropagation());
    return button;
  }

  function renderStrip() {
    const strip = UI.elements.recentStrip;
    if (!strip) return;
    strip.innerHTML = '';

    // Latest at most 3 thumbnails across all stored dates, newest on left; show only actual count
    const latestThree = items.slice(0, MAX_STRIP_ITEMS);
    latestThree.forEach((entry, index) => {
      const card = document.createElement('div');
      card.className = `recent-thumb-card${index === 0 ? ' is-latest' : ''}`;
      card.dataset.imagePath = entry.imagePath;
      if (entry.kind === 'video') {
        card.appendChild(makeThumbnail(entry));
        strip.appendChild(card);
        return;
      }
      card.tabIndex = 0;
      card.setAttribute('role', 'group');
      card.setAttribute('aria-label', `${formatCaptureTime(entry)} — ${UI.t('recent.thumbHint')}`);
      card.title = UI.t('recent.thumbHint');
      card.dataset.imageSrc = entry.imageSrc;
      const img = makeThumbnail(entry);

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
      const video = entry.kind === 'video';
      if (!video) li.dataset.imageSrc = entry.imageSrc;
      const thumb = makeThumbnail(entry);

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

      if (!video) {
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
        actions.appendChild(copyBtn);
        li.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          copyCaptureImage(entry.imageSrc, entry.imagePath);
        });
      }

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

      actions.appendChild(delBtn);

      li.addEventListener('dblclick', () => openFileNatively(entry.imagePath));
      li.appendChild(thumb);
      li.appendChild(info);
      li.appendChild(actions);
      listElement.appendChild(li);
    });

    syncLoadMoreButton();
  }

  function renderAll() {
    renderStrip();
    renderHistoryList();
  }

  function addRecentCapture(payload) {
    const imagePath = payload.relativeImagePath || payload.imagePath;
    const existed = items.some((it) => it.imagePath === imagePath);
    const entry = {
      imagePath,
      imageSrc: payload.imageUrl,
      kind: payload.kind,
      dateDir: String(imagePath || '').split('/')[0],
      capturedAt: (payload.meta && payload.meta.captured_at) || new Date().toISOString(),
      meta: payload.meta || {},
      mtime: Date.now(),
    };
    items = [entry, ...items.filter((it) => it.imagePath !== imagePath)];
    if (!existed) {
      nextOffset += 1;
    }
    renderAll();
  }

  function refreshLocalizedUi() {
    renderSettingsUi();
    renderAll();
  }

  root.RecentHandler = {
    init,
    addRecentCapture,
    refreshLocalizedUi,
    loadCaptures,
    loadTodayCaptures: () => loadCaptures({ reset: true }),
    loadSettings,
    applySaveFolder,
    copyCaptureImage,
    openFileNatively,
    getItems: () => items.slice(),
    getPaginationState: () => ({ hasMore, nextOffset, count: items.length }),
    getSettingsState: () => ({ ...settingsState }),
  };
})(window);
