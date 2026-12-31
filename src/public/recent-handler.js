// recent-handler.js - Save folder settings, independent latest-3 strip, filtered paginated History popover,
// multi-select status handoff, on-demand MP4 export, verified video path copy, right-click image copy & dblclick open
(function exposeRecentHandler(root) {
  const MAX_STRIP_ITEMS = 3;
  const HISTORY_PAGE_SIZE = 20;
  const SEARCH_DEBOUNCE_MS = 200;

  let stripItems = [];
  let items = [];
  let hasMore = false;
  let nextOffset = 0;
  let nextCursor = '';
  let loadingCaptures = false;
  let historyRequestSeq = 0;
  let stripRequestSeq = 0;
  let historyEpoch = 0;
  let stripEpoch = 0;
  let searchDebounceTimer = null;

  let filters = {
    kind: 'all',
    status: 'all',
    q: '',
  };

  const selectedPaths = new Set();
  const exportingPaths = new Set();
  let openCopyPathMenuFor = '';

  let settingsState = {
    outputDir: '',
    defaultOutputDir: '',
    source: 'default',
    envOverride: false,
    envVar: null,
    pickerSupported: false,
    warning: '',
  };

  function isDefaultFilter() {
    return filters.kind === 'all' && filters.status === 'all' && !filters.q;
  }

  function normalizeItem(it) {
    const imagePath = it.relativeImagePath || it.imagePath;
    const meta = it.meta || {};
    const status = typeof it.status === 'string' && it.status
      ? it.status
      : (typeof meta.status === 'string' && meta.status ? meta.status : 'unprocessed');
    return {
      imagePath,
      imageSrc: it.url || it.imageUrl || `/captures/${imagePath}`,
      kind: it.kind || (String(imagePath).toLowerCase().endsWith('.webm') ? 'video' : 'image'),
      status,
      metaError: it.metaError || null,
      claimantDead: Boolean(it.claimantDead),
      hasMp4: Boolean(it.hasMp4),
      mp4Path: it.mp4Path || null,
      dateDir: it.dateDir || String(imagePath || '').split('/')[0],
      capturedAt: it.capturedAt || meta.captured_at || '',
      meta,
      mtime: it.mtime || Date.now(),
    };
  }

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

    bindHistoryFilterEvents();
    bindBatchEvents();
    bindSaveFolderEvents();
    loadSettings();
    loadStrip();
    loadCaptures({ reset: true });
  }

  function bindHistoryFilterEvents() {
    if (UI.elements.historySearchInput) {
      UI.elements.historySearchInput.addEventListener('input', () => {
        const nextQ = String(UI.elements.historySearchInput.value || '').trim().slice(0, 100);
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
          setFilters({ q: nextQ });
        }, SEARCH_DEBOUNCE_MS);
      });
      UI.elements.historySearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          if (UI.elements.historySearchInput.value) {
            e.preventDefault();
            e.stopPropagation();
            UI.elements.historySearchInput.value = '';
            clearTimeout(searchDebounceTimer);
            setFilters({ q: '' });
          }
        }
      });
    }

    if (UI.elements.historyKindFilter) {
      UI.elements.historyKindFilter.addEventListener('change', () => {
        setFilters({ kind: UI.elements.historyKindFilter.value || 'all' });
      });
    }

    if (UI.elements.historyStatusFilter) {
      UI.elements.historyStatusFilter.addEventListener('change', () => {
        setFilters({ status: UI.elements.historyStatusFilter.value || 'all' });
      });
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', (e) => {
        if (!openCopyPathMenuFor) return;
        const target = e.target;
        if (target && typeof target.closest === 'function' && target.closest('.copy-path-wrap')) return;
        closeCopyPathMenu();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && openCopyPathMenuFor) {
          closeCopyPathMenu();
        }
      });
    }
  }

  function bindBatchEvents() {
    if (UI.elements.historyBatchQueueBtn) {
      UI.elements.historyBatchQueueBtn.addEventListener('click', () => {
        updateSelectedStatus('queued');
      });
    }
    if (UI.elements.historyBatchUndoBtn) {
      UI.elements.historyBatchUndoBtn.addEventListener('click', () => {
        updateSelectedStatus('unprocessed');
      });
    }
    if (UI.elements.historyBatchCancelBtn) {
      UI.elements.historyBatchCancelBtn.addEventListener('click', () => {
        clearSelection();
      });
    }
  }

  function clearSelection() {
    if (selectedPaths.size === 0) return;
    selectedPaths.clear();
    renderHistoryList();
  }

  function closeCopyPathMenu() {
    if (!openCopyPathMenuFor) return;
    openCopyPathMenuFor = '';
    renderHistoryList();
  }

  function setFilters(patch = {}) {
    const nextKind = patch.kind !== undefined ? (patch.kind === 'image' || patch.kind === 'video' ? patch.kind : 'all') : filters.kind;
    const allowedStatuses = new Set(['all', 'unprocessed', 'queued', 'processing', 'archived', 'failed']);
    const nextStatus = patch.status !== undefined
      ? (allowedStatuses.has(patch.status) ? patch.status : 'all')
      : filters.status;
    const nextQ = patch.q !== undefined ? String(patch.q || '').trim().slice(0, 100) : filters.q;

    const changed = nextKind !== filters.kind || nextStatus !== filters.status || nextQ !== filters.q;
    filters = { kind: nextKind, status: nextStatus, q: nextQ };

    if (UI.elements.historyKindFilter && UI.elements.historyKindFilter.value !== filters.kind) {
      UI.elements.historyKindFilter.value = filters.kind;
    }
    if (UI.elements.historyStatusFilter && UI.elements.historyStatusFilter.value !== filters.status) {
      UI.elements.historyStatusFilter.value = filters.status;
    }
    if (UI.elements.historySearchInput && UI.elements.historySearchInput.value !== filters.q) {
      UI.elements.historySearchInput.value = filters.q;
    }

    if (changed) {
      selectedPaths.clear();
      openCopyPathMenuFor = '';
      return loadCaptures({ reset: true });
    }
    return Promise.resolve();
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

      selectedPaths.clear();
      openCopyPathMenuFor = '';
      stripEpoch += 1;
      historyEpoch += 1;

      UI.log(UI.t('log.folderChanged', { path: settingsState.outputDir }));
      UI.showToast(UI.t(reset ? 'toast.saveFolderReset' : 'toast.saveFolderUpdated'), 'success');

      await Promise.all([
        loadStrip(),
        loadCaptures({ reset: true }),
      ]);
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

  async function loadStrip() {
    const reqSeq = ++stripRequestSeq;
    const startEpoch = stripEpoch;
    try {
      const res = await fetch(`/api/captures?limit=${MAX_STRIP_ITEMS}&offset=0`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqSeq !== stripRequestSeq || startEpoch !== stripEpoch) return;
      stripItems = (data.items || []).slice(0, MAX_STRIP_ITEMS).map(normalizeItem);
      renderStrip();
    } catch (err) {
      UI.log(UI.t('log.loadHistoryFailed', { message: err.message }), 'warn');
    }
  }

  function buildCapturesQuery({ limit, reset }) {
    const params = [`limit=${encodeURIComponent(limit)}`];
    if (!reset && nextCursor) {
      params.push(`cursor=${encodeURIComponent(nextCursor)}`);
    } else {
      const offset = reset ? 0 : nextOffset;
      params.push(`offset=${encodeURIComponent(offset)}`);
    }
    if (filters.kind && filters.kind !== 'all') {
      params.push(`kind=${encodeURIComponent(filters.kind)}`);
    }
    if (filters.status && filters.status !== 'all') {
      params.push(`status=${encodeURIComponent(filters.status)}`);
    }
    if (filters.q) {
      params.push(`q=${encodeURIComponent(filters.q)}`);
    }
    return `/api/captures?${params.join('&')}`;
  }

  async function loadCaptures({ reset = true, limit = HISTORY_PAGE_SIZE, silent = false } = {}) {
    if (!reset && loadingCaptures) return;
    loadingCaptures = true;
    const reqSeq = ++historyRequestSeq;
    const startEpoch = historyEpoch;
    const offset = reset ? 0 : nextOffset;

    if (!reset && UI.elements.historyLoadMoreBtn) {
      UI.elements.historyLoadMoreBtn.disabled = true;
      UI.elements.historyLoadMoreBtn.textContent = UI.t('recent.loadingMore');
    }

    try {
      const url = buildCapturesQuery({ limit, reset });
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      // Discard stale out-of-order responses or responses started before a local capture save/delete/folder switch
      if (reqSeq !== historyRequestSeq || startEpoch !== historyEpoch) return;

      const loaded = (data.items || []).map(normalizeItem);

      if (reset) {
        items = loaded;
        // Drop any selected paths that are no longer actionable or present
        const visibleSelectable = new Set(
          items.filter((it) => isSelectableStatus(it.status)).map((it) => it.imagePath)
        );
        for (const p of Array.from(selectedPaths)) {
          if (!visibleSelectable.has(p)) selectedPaths.delete(p);
        }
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
      nextCursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';

      // recentStrip is strictly independent of History refreshes and filters — never write stripItems here!
      renderHistoryList();
      if (reset && !silent && items.length > 0) {
        UI.log(UI.t('log.loadedToday', { count: items.length }));
      }
    } catch (err) {
      if (reqSeq === historyRequestSeq) {
        UI.log(UI.t('log.loadHistoryFailed', { message: err.message }), 'warn');
      }
    } finally {
      if (reqSeq === historyRequestSeq) {
        loadingCaptures = false;
        syncLoadMoreButton();
      }
    }
  }

  async function onHistoryOpen() {
    closeCopyPathMenu();
    await loadCaptures({ reset: true, silent: true });
    const deadPaths = items.filter((it) => it.claimantDead).map((it) => it.imagePath);
    if (deadPaths.length > 0) {
      try {
        const res = await fetch('/api/captures/recover', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filePaths: deadPaths }),
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (Array.isArray(data.recovered) && data.recovered.length > 0) {
            await loadCaptures({ reset: true, silent: true });
          }
        }
      } catch (_) {}
    }
  }

  function syncLoadMoreButton() {
    const btn = UI.elements.historyLoadMoreBtn;
    if (!btn) return;
    btn.hidden = !hasMore;
    btn.disabled = loadingCaptures;
    btn.textContent = loadingCaptures ? UI.t('recent.loadingMore') : UI.t('recent.loadMore');
  }

  async function openFileNatively(filePath, { variant } = {}) {
    try {
      UI.log(UI.t('log.openingFile', { path: filePath }));
      const payload = variant ? { filePath, variant } : { filePath };
      const response = await fetch('/api/open-file', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || UI.t('error.openFile'));
      UI.log(UI.t('log.openedFile', { path: data.relativeImagePath || filePath }));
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

  async function copyVideoPath(filePath, variant = 'webm') {
    openCopyPathMenuFor = '';
    renderHistoryList();
    try {
      const response = await fetch('/api/captures/path', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath, variant }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.path) {
        throw new Error(data.error || `HTTP ${response.status}`);
      }
      await root.DeskLensClipboard.copyText(data.path);
      UI.log(UI.t('log.pathCopied', { path: data.path }));
      UI.showToast(
        UI.t(variant === 'mp4' ? 'history.copyPath.copiedMp4' : 'history.copyPath.copiedWebm'),
        'success'
      );
      return { ok: true, path: data.path, variant: data.variant || variant };
    } catch (err) {
      UI.showToast(UI.t('history.copyPath.failed', { message: err.message }), 'error');
      return { ok: false, error: err.message };
    }
  }

  async function exportVideoMp4(entry) {
    if (!entry || entry.kind !== 'video') return { ok: false };
    if (entry.hasMp4) {
      await openFileNatively(entry.imagePath, { variant: 'mp4' });
      return { ok: true, opened: true };
    }
    if (exportingPaths.size > 0) {
      UI.showToast(UI.t('history.mp4.busyExport'), 'error');
      return { ok: false, code: 'export_busy' };
    }

    exportingPaths.add(entry.imagePath);
    renderHistoryList();

    try {
      const response = await fetch('/api/captures/export-mp4', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: entry.imagePath }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        let message;
        if (data.code === 'capture_active') message = UI.t('history.mp4.busyActive');
        else if (data.code === 'export_busy') message = UI.t('history.mp4.busyExport');
        else if (data.code === 'export_cancelled') message = UI.t('history.mp4.cancelled');
        else if (data.code === 'ffmpeg_missing') message = UI.t('history.mp4.missingFfmpeg');
        else message = UI.t('history.mp4.failed', { message: data.error || `HTTP ${response.status}` });
        UI.showToast(message, 'error');
        return { ok: false, code: data.code, error: message };
      }

      const target = items.find((it) => it.imagePath === entry.imagePath);
      if (target) {
        target.hasMp4 = true;
        target.mp4Path = data.mp4Path || null;
      }
      UI.showToast(UI.t('history.mp4.toastExported'), 'success', {
        actionLabel: UI.t('history.mp4.toastOpen'),
        onAction: () => openFileNatively(entry.imagePath, { variant: 'mp4' }),
      });
      return { ok: true, data };
    } catch (err) {
      UI.showToast(UI.t('history.mp4.failed', { message: err.message }), 'error');
      return { ok: false, error: err.message };
    } finally {
      exportingPaths.delete(entry.imagePath);
      renderHistoryList();
    }
  }

  async function updateSelectedStatus(nextStatus) {
    const selectedEntries = items.filter((it) => selectedPaths.has(it.imagePath));
    const eligible = selectedEntries
      .filter((it) => (nextStatus === 'queued'
        ? (it.status === 'unprocessed' || it.status === 'failed')
        : it.status === 'queued'))
      .map((it) => it.imagePath);

    if (eligible.length === 0) {
      UI.showToast(UI.t('history.status.noChanges'), 'error');
      return { ok: false, updated: [] };
    }

    if (UI.elements.historyBatchQueueBtn) UI.elements.historyBatchQueueBtn.disabled = true;
    if (UI.elements.historyBatchUndoBtn) UI.elements.historyBatchUndoBtn.disabled = true;

    try {
      const response = await fetch('/api/captures/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: eligible, status: nextStatus }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `HTTP ${response.status}`);
      }

      const updatedCount = Array.isArray(data.updated) ? data.updated.length : 0;
      selectedPaths.clear();
      await loadCaptures({ reset: true, silent: true });

      if (updatedCount > 0) {
        UI.showToast(
          UI.t(
            nextStatus === 'queued' ? 'history.status.updatedQueued' : 'history.status.updatedUnprocessed',
            { count: updatedCount }
          ),
          'success'
        );
      } else {
        UI.showToast(UI.t('history.status.noChanges'), 'error');
      }
      return { ok: true, ...data };
    } catch (err) {
      UI.showToast(UI.t('history.status.updateFailed', { message: err.message }), 'error');
      return { ok: false, error: err.message };
    } finally {
      syncBatchBar();
    }
  }

  async function deleteCapture(entry) {
    if (entry.status === 'processing' || entry.status === 'unknown' || entry.metaError) {
      UI.showToast(UI.t('history.deleteBlockedProcessing'), 'error');
      return;
    }
    if (exportingPaths.has(entry.imagePath)) {
      UI.showToast(UI.t('history.deleteBlockedExporting'), 'error');
      return;
    }

    const fileName = String(entry.imagePath || '').split('/').pop();
    const confirmKey = entry.status === 'archived'
      ? 'history.confirmDeleteArchived'
      : entry.kind === 'video'
        ? (entry.hasMp4 ? 'record.deleteWithMp4' : 'record.delete')
        : 'recent.confirmDelete';
    const confirmDelete = confirm(UI.t(confirmKey, { fileName }));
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
      stripItems = stripItems.filter((it) => it.imagePath !== entry.imagePath);
      stripEpoch += 1;
      historyEpoch += 1;
      selectedPaths.delete(entry.imagePath);
      if (openCopyPathMenuFor === entry.imagePath) openCopyPathMenuFor = '';
      if (nextOffset > 0) nextOffset -= 1;
      renderAll();
      void loadStrip();
      UI.log(UI.t('log.deleted', { fileName }));
      UI.showToast(UI.t('toast.deleted'), 'success');
    } catch (err) {
      UI.setStatus(UI.t('status.deleteFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.deleteFailed', { message: err.message }), 'error');
    }
  }

  function isSelectableStatus(status) {
    return status === 'unprocessed' || status === 'queued' || status === 'failed';
  }

  function buildItemSummary(entry) {
    const meta = entry.meta || {};
    if (entry.status === 'failed' && typeof meta.failed_reason === 'string' && meta.failed_reason.trim()) {
      return meta.failed_reason.trim();
    }
    const parts = [];
    if (typeof meta.subject === 'string') {
      const subj = meta.subject.trim();
      if (subj && subj.toLowerCase() !== 'none') parts.push(subj);
    }
    if (typeof meta.notes === 'string' && meta.notes.trim()) {
      parts.push(meta.notes.trim());
    }
    return parts.join(' · ');
  }

  function syncBatchBar() {
    const bar = UI.elements.historyBatchBar;
    if (!bar) return;

    const selectedEntries = items.filter((it) => selectedPaths.has(it.imagePath));
    if (selectedEntries.length === 0) {
      bar.hidden = true;
      return;
    }

    bar.hidden = false;
    if (UI.elements.historyBatchCount) {
      UI.elements.historyBatchCount.textContent = UI.t('history.batch.selected', { count: selectedEntries.length });
    }

    const canQueue = selectedEntries.some((it) => it.status === 'unprocessed' || it.status === 'failed');
    const canUndo = selectedEntries.some((it) => it.status === 'queued');

    if (UI.elements.historyBatchQueueBtn) {
      UI.elements.historyBatchQueueBtn.disabled = !canQueue;
    }
    if (UI.elements.historyBatchUndoBtn) {
      UI.elements.historyBatchUndoBtn.hidden = !canUndo;
      UI.elements.historyBatchUndoBtn.disabled = !canUndo;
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
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.detail !== 2) openFileNatively(entry.imagePath);
    });
    button.addEventListener('dblclick', (e) => e.stopPropagation());
    return button;
  }

  function renderStrip() {
    const strip = UI.elements.recentStrip;
    if (!strip) return;
    strip.innerHTML = '';

    // Latest at most 3 unfiltered thumbnails across all stored dates, newest on left
    const latestThree = stripItems.slice(0, MAX_STRIP_ITEMS);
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
      UI.elements.recentEmptyHint.textContent = UI.t(
        isDefaultFilter() ? 'recent.empty' : 'history.emptyFiltered'
      );
    }

    items.forEach((entry) => {
      const li = document.createElement('li');
      const isSelected = selectedPaths.has(entry.imagePath);
      li.className = `history-item${isSelected ? ' selected' : ''}`;
      li.dataset.imagePath = entry.imagePath;
      li.dataset.status = entry.status;
      const video = entry.kind === 'video';
      if (!video) li.dataset.imageSrc = entry.imageSrc;

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'history-check';
      checkbox.checked = isSelected;
      checkbox.disabled = !isSelectableStatus(entry.status);
      checkbox.setAttribute('aria-label', UI.t('history.selectItem'));
      checkbox.addEventListener('click', (e) => e.stopPropagation());
      checkbox.addEventListener('dblclick', (e) => e.stopPropagation());
      checkbox.addEventListener('change', (e) => {
        e.stopPropagation();
        if (checkbox.checked) selectedPaths.add(entry.imagePath);
        else selectedPaths.delete(entry.imagePath);
        li.classList.toggle('selected', checkbox.checked);
        syncBatchBar();
      });

      const thumb = makeThumbnail(entry);

      const info = document.createElement('div');
      info.className = 'history-item-info';

      const statusLine = document.createElement('div');
      statusLine.className = 'history-status-line';

      const timeEl = document.createElement('span');
      timeEl.className = 'history-item-time';
      timeEl.textContent = formatCaptureTime(entry);
      statusLine.appendChild(timeEl);

      if (entry.status && entry.status !== 'unprocessed' && entry.status !== 'unknown') {
        const badge = document.createElement('span');
        badge.className = `history-badge ${entry.status}`;
        badge.textContent = UI.t(`history.status.${entry.status}`);
        statusLine.appendChild(badge);
      }

      info.appendChild(statusLine);

      if (entry.meta && entry.meta.width && entry.meta.height) {
        const subEl = document.createElement('span');
        subEl.className = 'history-item-meta';
        subEl.textContent = `${entry.meta.width} × ${entry.meta.height}`;
        info.appendChild(subEl);
      }

      const summary = buildItemSummary(entry);
      if (summary) {
        const summaryEl = document.createElement('span');
        summaryEl.className = 'history-summary';
        summaryEl.textContent = summary;
        summaryEl.title = summary;
        info.appendChild(summaryEl);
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
      } else {
        const isExporting = exportingPaths.has(entry.imagePath);
        const mp4Btn = document.createElement('button');
        mp4Btn.type = 'button';
        mp4Btn.className = `mp4-btn${entry.hasMp4 ? ' exported' : ''}`;
        mp4Btn.disabled = isExporting;
        mp4Btn.textContent = isExporting
          ? UI.t('history.mp4.exporting')
          : entry.hasMp4
            ? UI.t('history.mp4.exported')
            : UI.t('history.mp4.export');
        mp4Btn.title = entry.hasMp4 ? UI.t('history.mp4.openTitle') : UI.t('history.mp4.exportTitle');
        mp4Btn.setAttribute('aria-label', mp4Btn.title);
        mp4Btn.addEventListener('click', (e) => {
          e.stopPropagation();
          exportVideoMp4(entry);
        });
        mp4Btn.addEventListener('dblclick', (e) => e.stopPropagation());
        actions.appendChild(mp4Btn);

        const copyPathWrap = document.createElement('div');
        copyPathWrap.className = 'copy-path-wrap';

        const copyPathBtn = document.createElement('button');
        copyPathBtn.type = 'button';
        copyPathBtn.className = 'icon-action-btn copy-path-btn';
        copyPathBtn.title = entry.hasMp4 ? UI.t('history.copyPath.title') : UI.t('history.copyPath.webm');
        copyPathBtn.setAttribute('aria-label', copyPathBtn.title);
        if (entry.hasMp4) {
          copyPathBtn.setAttribute('aria-haspopup', 'menu');
          copyPathBtn.setAttribute('aria-expanded', String(openCopyPathMenuFor === entry.imagePath));
        }
        copyPathBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M7.5 10.5L10.5 7.5M6.2 12.6L4.9 13.9a2.5 2.5 0 0 1-3.5-3.5l1.3-1.3m8.8-2.2 1.3-1.3a2.5 2.5 0 0 1 3.5 3.5l-1.3 1.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M5.4 6.5l1.1-1.1a2.5 2.5 0 0 1 3.5 0m2.6 6.1-1.1 1.1a2.5 2.5 0 0 1-3.5 0" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
        copyPathBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!entry.hasMp4) {
            copyVideoPath(entry.imagePath, 'webm');
            return;
          }
          openCopyPathMenuFor = openCopyPathMenuFor === entry.imagePath ? '' : entry.imagePath;
          renderHistoryList();
        });
        copyPathBtn.addEventListener('dblclick', (e) => e.stopPropagation());
        copyPathWrap.appendChild(copyPathBtn);

        if (entry.hasMp4 && openCopyPathMenuFor === entry.imagePath) {
          const menu = document.createElement('div');
          menu.className = 'copy-path-menu';
          menu.setAttribute('role', 'menu');

          const webmOpt = document.createElement('button');
          webmOpt.type = 'button';
          webmOpt.className = 'copy-path-option';
          webmOpt.dataset.variant = 'webm';
          webmOpt.setAttribute('role', 'menuitem');
          webmOpt.textContent = UI.t('history.copyPath.webm');
          webmOpt.addEventListener('click', (e) => {
            e.stopPropagation();
            copyVideoPath(entry.imagePath, 'webm');
          });

          const mp4Opt = document.createElement('button');
          mp4Opt.type = 'button';
          mp4Opt.className = 'copy-path-option';
          mp4Opt.dataset.variant = 'mp4';
          mp4Opt.setAttribute('role', 'menuitem');
          mp4Opt.textContent = UI.t('history.copyPath.mp4');
          mp4Opt.addEventListener('click', (e) => {
            e.stopPropagation();
            copyVideoPath(entry.imagePath, 'mp4');
          });

          menu.appendChild(webmOpt);
          menu.appendChild(mp4Opt);
          copyPathWrap.appendChild(menu);
        }

        actions.appendChild(copyPathWrap);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'icon-action-btn delete-btn';
      const deleteDisabled = entry.status === 'processing'
        || entry.status === 'unknown'
        || Boolean(entry.metaError)
        || exportingPaths.has(entry.imagePath);
      delBtn.disabled = deleteDisabled;
      delBtn.title = entry.status === 'processing'
        ? UI.t('history.deleteBlockedProcessing')
        : exportingPaths.has(entry.imagePath)
          ? UI.t('history.deleteBlockedExporting')
          : UI.t('recent.delete');
      delBtn.setAttribute('aria-label', delBtn.title);
      delBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M3.5 5h11M7 5V3.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V5M5 5l.7 9.2a1.5 1.5 0 0 0 1.5 1.3h3.6a1.5 1.5 0 0 0 1.5-1.3L13 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteCapture(entry);
      });
      delBtn.addEventListener('dblclick', (e) => e.stopPropagation());

      actions.appendChild(delBtn);

      li.addEventListener('dblclick', () => openFileNatively(entry.imagePath));
      li.appendChild(checkbox);
      li.appendChild(thumb);
      li.appendChild(info);
      li.appendChild(actions);
      listElement.appendChild(li);
    });

    syncBatchBar();
    syncLoadMoreButton();
  }

  function renderAll() {
    renderStrip();
    renderHistoryList();
  }

  function matchesCurrentFilters(entry) {
    if (filters.kind !== 'all' && entry.kind !== filters.kind) return false;
    if (filters.status !== 'all' && entry.status !== filters.status) return false;
    if (filters.q) {
      const needle = filters.q.toLowerCase();
      const meta = entry.meta || {};
      const fields = [entry.dateDir, entry.imagePath, meta.subject, meta.notes, meta.device_label, meta.failed_reason, meta.archive_ref];
      if (!fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(needle))) {
        return false;
      }
    }
    return true;
  }

  function addRecentCapture(payload) {
    const entry = normalizeItem(payload);
    // Advance independent epochs so any in-flight delayed history/strip response cannot overwrite this newly saved item.
    stripEpoch += 1;
    historyEpoch += 1;
    // Always prepend to independent latest-3 strip
    stripItems = [entry, ...stripItems.filter((it) => it.imagePath !== entry.imagePath)].slice(0, MAX_STRIP_ITEMS);

    if (matchesCurrentFilters(entry)) {
      const existed = items.some((it) => it.imagePath === entry.imagePath);
      items = [entry, ...items.filter((it) => it.imagePath !== entry.imagePath)];
      if (!existed) {
        nextOffset += 1;
      }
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
    loadStrip,
    onHistoryOpen,
    closeCopyPathMenu,
    loadTodayCaptures: () => loadCaptures({ reset: true }),
    loadSettings,
    applySaveFolder,
    copyCaptureImage,
    copyVideoPath,
    exportVideoMp4,
    updateSelectedStatus,
    openFileNatively,
    setFilters,
    clearSelection,
    getFilters: () => ({ ...filters }),
    getItems: () => items.slice(),
    getStripItems: () => stripItems.slice(),
    getSelectedPaths: () => Array.from(selectedPaths),
    getPaginationState: () => ({ hasMore, nextOffset, nextCursor, count: items.length }),
    getSettingsState: () => ({ ...settingsState }),
  };
})(window);
