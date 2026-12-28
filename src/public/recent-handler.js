// recent-handler.js - recent capture grid, native open, copy, and delete
(function exposeRecentHandler(root) {
  let captureCount = 0;
  let lastItems = [];

  function init() {
    if (UI.elements.openFolderButton) {
      UI.elements.openFolderButton.addEventListener('click', async () => {
        try {
          const res = await fetch('/api/open-scans', { method: 'POST' });
          if (!res.ok) throw new Error(UI.t('error.openFolder'));
          UI.log(UI.t('log.folderOpened'));
        } catch (err) {
          UI.setStatus(UI.t('status.openFolderFailed', { message: err.message }), 'error');
        }
      });
    }

    loadTodayCaptures();
  }

  async function loadTodayCaptures() {
    try {
      const res = await fetch('/api/captures?limit=10');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const items = data.items || [];
      lastItems = items.slice();
      if (items.length === 0) return;

      const listElement = UI.elements.recentList;
      if (!listElement) return;
      listElement.innerHTML = '';

      items.forEach((it) => {
        renderCaptureItem({
          imagePath: it.relativeImagePath || it.imagePath,
          imageSrc: it.url,
          meta: it.meta || {},
        }, { append: true });
      });

      captureCount = items.length;
      const badge = document.getElementById('captureCountBadge');
      if (badge) {
        badge.textContent = captureCount;
        badge.hidden = false;
      }

      UI.log(UI.t('log.loadedToday', { count: items.length }));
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
        body: JSON.stringify({ filePath })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || UI.t('error.openFile'));
      UI.log(UI.t('log.openedFile', { path: filePath }));
    } catch (err) {
      UI.setStatus(UI.t('status.openFileFailed', { message: err.message }), 'error');
    }
  }

  async function copyCaptureImage(imageSrc) {
    try {
      await window.DeskLensClipboard.copyImageSource(imageSrc);
      UI.showToast(UI.t('toast.copiedImage'), 'success');
    } catch (_) {
      UI.showToast(UI.t('toast.copyImageFallback'), 'error');
    }
  }

  function renderCaptureItem(entry, { append = false } = {}) {
    const listElement = UI.elements.recentList;
    if (!listElement) return;

    const { imagePath, imageSrc, meta } = entry;
    const item = document.createElement('li');
    item.className = 'recent-item';
    item.dataset.imagePath = imagePath;
    item.dataset.imageSrc = imageSrc;

    const fileName = String(imagePath || '').split('/').pop();
    const sizeStr = (meta.width && meta.height) ? `${meta.width} × ${meta.height}` : UI.t('recent.unknownSize');
    const sourceStr = meta.source || '';

    item.innerHTML = `
      <img src="${imageSrc}" alt="" loading="lazy" />
      <div>
        <strong>${fileName}</strong>
        <span class="recent-meta-text">${sizeStr}${sourceStr ? ` (${sourceStr})` : ''}</span>
      </div>
      <div class="recent-actions" style="display: flex; gap: 4px; flex-shrink: 0;">
        <button type="button" class="copy-image-btn"></button>
        <button type="button" class="copy-btn"></button>
        <button type="button" class="delete-btn"></button>
      </div>
    `;
    item.querySelector('img').alt = UI.t('recent.thumbAlt');
    item.querySelector('.copy-image-btn').textContent = UI.t('recent.copyImage');
    item.querySelector('.copy-btn').textContent = UI.t('recent.copy');
    item.querySelector('.delete-btn').textContent = UI.t('recent.delete');

    item.querySelector('.copy-image-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      copyCaptureImage(imageSrc);
    });

    item.querySelector('.copy-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(imagePath).then(() => {
        UI.log(UI.t('log.pathCopied', { path: imagePath }));
        UI.showToast(UI.t('toast.pathCopied'));
      });
    });

    item.querySelector('.delete-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      const confirmDelete = confirm(UI.t('recent.confirmDelete', { fileName }));
      if (!confirmDelete) return;

      try {
        UI.log(UI.t('log.deleting', { path: imagePath }));
        const response = await fetch('/api/captures', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filePath: imagePath })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || UI.t('error.delete'));

        item.remove();
        captureCount--;
        const badge = document.getElementById('captureCountBadge');
        if (badge) {
          badge.textContent = captureCount;
          if (captureCount <= 0) badge.hidden = true;
        }
        UI.log(UI.t('log.deleted', { fileName }));
        UI.showToast(UI.t('toast.deleted'), 'success');
      } catch (err) {
        UI.setStatus(UI.t('status.deleteFailed', { message: err.message }), 'error');
        UI.showToast(UI.t('status.deleteFailed', { message: err.message }), 'error');
      }
    });

    item.addEventListener('dblclick', () => {
      openFileNatively(imagePath);
    });

    if (append) listElement.appendChild(item);
    else listElement.prepend(item);

    while (listElement.children.length > 10) {
      listElement.lastElementChild.remove();
    }
  }

  function addRecentCapture(payload, localImageData) {
    captureCount++;
    const badge = document.getElementById('captureCountBadge');
    if (badge) {
      badge.textContent = captureCount;
      badge.hidden = false;
    }
    const imagePath = payload.relativeImagePath || payload.imagePath;
    renderCaptureItem({
      imagePath,
      imageSrc: localImageData || payload.imageUrl,
      meta: payload.meta || {},
    });
  }

  function refreshLocalizedUi() {
    const listElement = UI.elements.recentList;
    if (!listElement) return;
    const entries = Array.from(listElement.children).map((item) => ({
      imagePath: item.dataset.imagePath,
      imageSrc: item.dataset.imageSrc || (item.querySelector('img') && item.querySelector('img').src),
      meta: {},
    }));
    listElement.innerHTML = '';
    entries.forEach((entry) => renderCaptureItem(entry, { append: true }));
  }

  root.RecentHandler = {
    init,
    addRecentCapture,
    refreshLocalizedUi,
    loadTodayCaptures,
  };
})(window);
