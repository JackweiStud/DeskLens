// ui.js - DOM references, actionable toasts, status, and runtime diagnostics log
(function exposeUI(root) {
  if (root.I18n) root.I18n.init();

  const elements = {
    // Device & camera controls
    deviceSelect: document.getElementById('deviceSelect'),
    deviceSelectorBtn: document.getElementById('deviceSelectorBtn'),
    deviceTriggerLabel: document.getElementById('deviceTriggerLabel'),
    deviceStatusPill: document.getElementById('deviceStatusPill'),
    devicePopover: document.getElementById('devicePopover'),
    devicePopoverList: document.getElementById('devicePopoverList'),
    iphoneNotDetectedHint: document.getElementById('iphoneNotDetectedHint'),
    startCameraButton: document.getElementById('startCameraButton'),
    stopCameraButton: document.getElementById('stopCameraButton'),
    refreshDevicesButton: document.getElementById('refreshDevicesButton'),
    resolutionMode: document.getElementById('resolutionMode'),
    actualResolution: document.getElementById('actualResolution'),
    qualityHint: document.getElementById('qualityHint'),

    // Top bar actions
    captureButton: document.getElementById('captureButton'),
    selectCopyButton: document.getElementById('selectCopyButton'),
    recordControls: document.getElementById('recordControls'),
    recordButton: document.getElementById('recordButton'),
    recordLabel: document.getElementById('recordLabel'),
    recordOptions: document.getElementById('recordOptions'),
    recordTime: document.getElementById('recordTime'),
    recordMic: document.getElementById('recordMic'),
    recordPopover: document.getElementById('recordPopover'),
    micToggle: document.getElementById('micToggle'),
    micStatus: document.getElementById('micStatus'),
    cleanModeButton: document.getElementById('cleanModeButton'),
    settingsButton: document.getElementById('settingsButton'),

    // Stage & media
    previewWrap: document.getElementById('previewWrap'),
    stageViewport: document.getElementById('stageViewport') || document.getElementById('previewWrap'),
    preview: document.getElementById('preview'),
    nativePreview: document.getElementById('nativePreview'),
    annotationCanvas: document.getElementById('annotationCanvas'),
    scratchCanvas: document.getElementById('scratchCanvas'),
    shutterFlash: document.getElementById('shutterFlash'),
    standbyOverlay: document.getElementById('standbyOverlay'),

    // Left reusable annotation toolbar
    leftToolbar: document.getElementById('leftToolbar'),
    leftToolbarDragHandle: document.getElementById('leftToolbarDragHandle'),
    toolbarToggleBtn: document.getElementById('toolbarToggleBtn'),
    annotationToolbar: document.getElementById('annotationToolbar'),
    undoButton: document.getElementById('undoButton'),
    clearAnnotationsButton: document.getElementById('clearAnnotationsButton'),
    colorPicker: document.getElementById('colorPicker'),
    customColorButton: document.getElementById('customColorButton'),
    colorPickerPopover: document.getElementById('colorPickerPopover'),
    penWidthButton: document.getElementById('penWidthButton'),
    penWidthPopover: document.getElementById('penWidthPopover'),

    // Crop & text overlays
    cropActionToolbar: document.getElementById('cropActionToolbar'),
    cropConfirmButton: document.getElementById('cropConfirmButton'),
    cropCancelButton: document.getElementById('cropCancelButton'),

    // Bottom bar (normal mode)
    historyButton: document.getElementById('historyButton'),
    historyPopover: document.getElementById('historyPopover'),
    historySearchInput: document.getElementById('historySearchInput'),
    historyKindFilter: document.getElementById('historyKindFilter'),
    historyStatusFilter: document.getElementById('historyStatusFilter'),
    historyBatchBar: document.getElementById('historyBatchBar'),
    historyBatchCount: document.getElementById('historyBatchCount'),
    historyBatchQueueBtn: document.getElementById('historyBatchQueueBtn'),
    historyBatchUndoBtn: document.getElementById('historyBatchUndoBtn'),
    historyBatchCancelBtn: document.getElementById('historyBatchCancelBtn'),
    recentStrip: document.getElementById('recentStrip'),
    recentList: document.getElementById('recentList'),
    recentEmptyHint: document.getElementById('recentEmptyHint'),
    historyLoadMoreBtn: document.getElementById('historyLoadMoreBtn'),
    openFolderButton: document.getElementById('openFolderButton'),
    settingsOpenFolderButton: document.getElementById('settingsOpenFolderButton'),
    qualityButton: document.getElementById('qualityButton'),
    panToolButton: document.getElementById('panToolButton'),
    zoomOutButton: document.getElementById('zoomOutButton'),
    zoomInButton: document.getElementById('zoomInButton'),
    rotate90Button: document.getElementById('rotate90Button'),
    resetViewButton: document.getElementById('resetViewButton'),
    fullscreenToggleBtn: document.getElementById('fullscreenToggleBtn'),

    // Fullscreen floating bottom toolbar
    fullscreenToolbar: document.getElementById('fullscreenToolbar'),
    fullscreenToolbarDragHandle: document.getElementById('fullscreenToolbarDragHandle'),
    fsCaptureButton: document.getElementById('fsCaptureButton'),
    fsSelectCopyButton: document.getElementById('fsSelectCopyButton'),
    fsQualityButton: document.getElementById('fsQualityButton'),
    fsPanToolButton: document.getElementById('fsPanToolButton'),
    fsZoomOutButton: document.getElementById('fsZoomOutButton'),
    fsZoomInButton: document.getElementById('fsZoomInButton'),
    fsRotate90Button: document.getElementById('fsRotate90Button'),
    fsResetViewButton: document.getElementById('fsResetViewButton'),
    fsExitFullscreenButton: document.getElementById('fsExitFullscreenButton'),

    // Presentation / clean transient bottom bar
    cleanModeBar: document.getElementById('cleanModeBar'),
    cleanAnnotateButton: document.getElementById('cleanAnnotateButton'),
    cleanCropButton: document.getElementById('cleanCropButton'),
    cleanExitButton: document.getElementById('cleanExitButton'),

    // Quality popover
    qualityPopover: document.getElementById('qualityPopover'),
    cameraControls: document.getElementById('cameraControls'),
    cameraControlsPanel: document.getElementById('cameraControls'),
    hardwareControlsWrapper: document.getElementById('hardwareControlsWrapper'),
    softwareControlsWrapper: document.getElementById('softwareControlsWrapper'),
    controlsList: document.getElementById('controlsList'),
    softwareControlsList: document.getElementById('softwareControlsList'),
    unsupportedControlsHint: document.getElementById('unsupportedControlsHint'),
    qualityResetButton: document.getElementById('qualityResetButton'),

    // Settings popover
    settingsPopover: document.getElementById('settingsPopover'),
    langToggle: document.getElementById('langToggle'),
    langEnBtn: document.getElementById('langEnBtn'),
    langZhBtn: document.getElementById('langZhBtn'),
    saveFolderDisplay: document.getElementById('saveFolderDisplay'),
    saveFolderSourceNote: document.getElementById('saveFolderSourceNote'),
    changeSaveFolderButton: document.getElementById('changeSaveFolderButton'),
    saveFolderEditor: document.getElementById('saveFolderEditor'),
    saveFolderInput: document.getElementById('saveFolderInput'),
    pickSaveFolderButton: document.getElementById('pickSaveFolderButton'),
    resetSaveFolderButton: document.getElementById('resetSaveFolderButton'),
    cancelSaveFolderButton: document.getElementById('cancelSaveFolderButton'),
    applySaveFolderButton: document.getElementById('applySaveFolderButton'),
    saveFolderError: document.getElementById('saveFolderError'),
    diagnosticsRefreshBtn: document.getElementById('diagnosticsRefreshBtn'),
    browserDevicesList: document.getElementById('browserDevicesList'),
    systemDevicesList: document.getElementById('systemDevicesList'),
    logsConsole: document.getElementById('logsConsole'),

    // Toasts
    toastContainer: document.getElementById('toastContainer'),
  };

  function t(key, vars) {
    return root.I18n ? root.I18n.t(key, vars) : key;
  }

  function log(message, type = 'info') {
    const time = new Date().toLocaleTimeString();
    const line = `[${time}] [${type.toUpperCase()}] ${message}\n`;
    if (elements.logsConsole) {
      elements.logsConsole.textContent += line;
      elements.logsConsole.scrollTop = elements.logsConsole.scrollHeight;
    }
  }

  function setStatus(message, tone = 'normal') {
    if (elements.qualityHint) {
      elements.qualityHint.textContent = message;
      elements.qualityHint.dataset.tone = tone;
    }
    log(message, tone === 'error' ? 'error' : tone === 'warn' ? 'warn' : 'info');
  }

  function showToast(message, type = 'success', { actionLabel, onAction, duration } = {}) {
    if (!elements.toastContainer) return;
    const toast = document.createElement('div');
    toast.className = `toast-item toast-${type}`;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const iconSvg = type === 'success'
      ? '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M4.5 7L6.2 8.7L9.5 5.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M4.8 4.8L9.2 9.2M9.2 4.8L4.8 9.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'toast-icon';
    iconWrap.innerHTML = iconSvg;

    const textSpan = document.createElement('span');
    textSpan.className = 'toast-text';
    textSpan.textContent = message;

    toast.appendChild(iconWrap);
    toast.appendChild(textSpan);

    if (actionLabel && typeof onAction === 'function') {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'toast-action-btn';
      actionBtn.textContent = actionLabel;
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction();
        toast.remove();
      });
      toast.appendChild(actionBtn);
    }

    elements.toastContainer.appendChild(toast);

    const ttl = duration || (actionLabel ? 6000 : 3200);
    setTimeout(() => {
      toast.classList.add('toast-leaving');
      setTimeout(() => toast.remove(), 220);
    }, ttl);
  }

  root.UI = {
    elements,
    log,
    setStatus,
    showToast,
    t,
  };
})(window);
