// camera-handler.js - Unified WebRTC & native (ffmpeg/AVFoundation) camera controller with DeskLensGeometry
(function exposeCameraHandler(root) {
  const DEFAULT_SOURCE_WIDTH = 1600;
  const DEFAULT_SOURCE_HEIGHT = 1200;
  const ZOOM_STEP = 0.25;

  const state = {
    stream: null,
    activeTrack: null,
    currentDeviceType: null,      // 'webrtc' | 'native' | 'synthetic' | null
    currentDeviceId: '',
    currentDeviceLabel: '',
    connectionStatus: 'idle',     // 'idle' | 'connecting' | 'live' | 'disconnected' | 'error'
    firstFrameReady: false,

    nativeSessionId: '',
    nativeGeneration: 0,
    nativeFrameLoading: false,
    nativeRefreshTimer: null,
    nativeObjectUrl: '',

    syntheticSource: null,        // Optional synthetic canvas/img for automated fixture tests

    // Source pixel dimensions
    sourceWidth: 0,
    sourceHeight: 0,

    // Unified view transform state (independent from quality settings)
    fitMode: 'contain',           // 'contain' (normal) | 'cover' (fullscreen & clean/presentation)
    rotationDeg: 0,               // 0 | 90 | 180 | 270
    zoom: 1,                      // 1..4
    panX: 0,                      // viewport CSS px
    panY: 0,                      // viewport CSS px

    // Quality capability split
    activeHardwareNumericKeys: [],
    activeHardwareEnumKeys: [],
    activeSoftwareQualityKeys: ['brightness', 'contrast', 'saturation'],
    hardwareInitialValues: {},

    // Cached device scan summary
    lastScan: {
      browserDevices: [],
      systemDevices: [],
      hasIphone: false,
    },

    // Latest exposure metrics
    lastQuality: { exposure: 'unknown', brightness: 0 },
  };

  let softwareAdjustments = CaptureEffects.normalizeSoftwareAdjustments();

  const numericControls = [
    { key: 'zoom', labelKey: 'hw.zoom' },
    { key: 'brightness', labelKey: 'hw.brightness' },
    { key: 'contrast', labelKey: 'hw.contrast' },
    { key: 'saturation', labelKey: 'hw.saturation' },
    { key: 'sharpness', labelKey: 'hw.sharpness' },
    { key: 'exposureCompensation', labelKey: 'hw.exposureCompensation' },
    { key: 'focusDistance', labelKey: 'hw.focusDistance' },
    { key: 'colorTemperature', labelKey: 'hw.colorTemperature' },
  ];

  const enumControls = [
    { key: 'focusMode', labelKey: 'hw.focusMode' },
    { key: 'exposureMode', labelKey: 'hw.exposureMode' },
    { key: 'whiteBalanceMode', labelKey: 'hw.whiteBalanceMode' },
  ];

  function notifyStateChange() {
    if (typeof root.dispatchEvent === 'function') {
      root.dispatchEvent(new CustomEvent('desklens:camera-state', { detail: { state } }));
    }
    syncCameraUiChrome();
  }

  function setConnectionStatus(status, { firstFrameReady } = {}) {
    state.connectionStatus = status;
    if (typeof firstFrameReady === 'boolean') {
      state.firstFrameReady = firstFrameReady;
    } else if (status !== 'live') {
      state.firstFrameReady = false;
    }
    notifyStateChange();
  }

  function syncCameraUiChrome() {
    const isActive = state.connectionStatus === 'connecting' || state.connectionStatus === 'live';
    const isLive = state.connectionStatus === 'live' && state.firstFrameReady;

    if (UI.elements.startCameraButton) {
      UI.elements.startCameraButton.disabled = isActive;
      UI.elements.startCameraButton.hidden = isActive;
    }
    if (UI.elements.stopCameraButton) {
      UI.elements.stopCameraButton.disabled = !isActive;
      UI.elements.stopCameraButton.hidden = !isActive;
    }

    // Capture buttons (normal + fullscreen)
    const canCapture = isLive;
    if (UI.elements.captureButton) UI.elements.captureButton.disabled = !canCapture;
    if (UI.elements.fsCaptureButton) UI.elements.fsCaptureButton.disabled = !canCapture;

    // Device trigger label & status pill
    if (UI.elements.deviceTriggerLabel) {
      const selectedOpt = UI.elements.deviceSelect && UI.elements.deviceSelect.selectedOptions[0];
      const label = state.currentDeviceLabel
        || (selectedOpt && (selectedOpt.dataset.label || selectedOpt.textContent))
        || UI.t('device.none');
      UI.elements.deviceTriggerLabel.textContent = label;
    }

    if (UI.elements.deviceStatusPill) {
      const pill = UI.elements.deviceStatusPill;
      pill.dataset.status = isLive ? 'live' : state.connectionStatus;
      const textEl = pill.querySelector('.status-pill-text');
      if (textEl) {
        if (isLive) textEl.textContent = UI.t('device.status.live');
        else if (state.connectionStatus === 'connecting') textEl.textContent = UI.t('device.status.connecting');
        else if (state.connectionStatus === 'disconnected') textEl.textContent = UI.t('device.status.disconnected');
        else if (state.connectionStatus === 'error') textEl.textContent = UI.t('device.status.error');
        else textEl.textContent = UI.t('device.status.idle');
      }
    }

    if (UI.elements.previewWrap) {
      UI.elements.previewWrap.classList.toggle('camera-live', isLive);
    }
    if (UI.elements.standbyOverlay) {
      UI.elements.standbyOverlay.hidden = isLive || state.connectionStatus === 'connecting';
    }

    syncDevicePopoverList();
  }

  function syncDevicePopoverList() {
    const list = UI.elements.devicePopoverList;
    const select = UI.elements.deviceSelect;
    if (!list || !select) return;

    list.innerHTML = '';
    const options = Array.from(select.options);
    if (options.length === 0 || (options.length === 1 && !options[0].value)) {
      const empty = document.createElement('div');
      empty.className = 'popover-empty';
      empty.textContent = UI.t('device.none');
      list.appendChild(empty);
      return;
    }

    options.forEach((opt) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'device-option-item';
      const isSelected = opt.value === select.value;
      btn.classList.toggle('selected', isSelected);
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.value = opt.value;

      const typeBadge = opt.dataset.type === 'native'
        ? UI.t('device.type.native')
        : UI.t('device.type.webrtc');

      const nameSpan = document.createElement('span');
      nameSpan.className = 'device-option-name';
      nameSpan.textContent = opt.dataset.label || opt.textContent;

      const metaSpan = document.createElement('span');
      metaSpan.className = 'device-option-badge';
      metaSpan.textContent = typeBadge;

      btn.appendChild(nameSpan);
      btn.appendChild(metaSpan);

      btn.addEventListener('click', () => {
        if (select.value !== opt.value) {
          select.value = opt.value;
          select.dispatchEvent(new Event('change'));
        } else {
          syncCameraUiChrome();
        }
        if (typeof root.DeskLensApp?.closePopovers === 'function') {
          root.DeskLensApp.closePopovers();
        }
      });

      list.appendChild(btn);
    });
  }

  function getViewportSize() {
    const stage = UI.elements.stageViewport || UI.elements.previewWrap;
    if (!stage) return { width: 1, height: 1 };
    return {
      width: Math.max(1, stage.clientWidth || stage.offsetWidth || 1),
      height: Math.max(1, stage.clientHeight || stage.offsetHeight || 1),
    };
  }

  function getActiveSourceInfo() {
    if (state.currentDeviceType === 'synthetic' && state.syntheticSource) {
      const el = state.syntheticSource;
      const w = el.naturalWidth || el.videoWidth || el.width || state.sourceWidth || 0;
      const h = el.naturalHeight || el.videoHeight || el.height || state.sourceHeight || 0;
      return { element: el, width: w, height: h };
    }
    if (state.currentDeviceType === 'webrtc' && UI.elements.preview) {
      const el = UI.elements.preview;
      const w = el.videoWidth || state.sourceWidth || 0;
      const h = el.videoHeight || state.sourceHeight || 0;
      return { element: el, width: w, height: h };
    }
    if (state.currentDeviceType === 'native' && UI.elements.nativePreview) {
      const el = UI.elements.nativePreview;
      const w = el.naturalWidth || state.sourceWidth || 0;
      const h = el.naturalHeight || state.sourceHeight || 0;
      return { element: el, width: w, height: h };
    }
    return { element: null, width: state.sourceWidth || 0, height: state.sourceHeight || 0 };
  }

  function getViewTransform() {
    const vp = getViewportSize();
    const src = getActiveSourceInfo();
    const sw = src.width > 0 ? src.width : DEFAULT_SOURCE_WIDTH;
    const sh = src.height > 0 ? src.height : DEFAULT_SOURCE_HEIGHT;

    const transform = root.DeskLensGeometry.computeTransform({
      sourceWidth: sw,
      sourceHeight: sh,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      fitMode: state.fitMode,
      rotationDeg: state.rotationDeg,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
    });

    state.panX = transform.panX;
    state.panY = transform.panY;
    return transform;
  }

  function getEffectiveSoftwareFilterString() {
    const effective = {
      brightness: state.activeSoftwareQualityKeys.includes('brightness') ? softwareAdjustments.brightness : 100,
      contrast: state.activeSoftwareQualityKeys.includes('contrast') ? softwareAdjustments.contrast : 100,
      saturation: state.activeSoftwareQualityKeys.includes('saturation') ? softwareAdjustments.saturation : 100,
    };
    return CaptureEffects.cssFilterForAdjustments(effective);
  }

  function applyViewTransform() {
    const transform = getViewTransform();
    const css = root.DeskLensGeometry.computeMediaCss(transform);
    const filterStr = getEffectiveSoftwareFilterString();

    const targets = [UI.elements.preview, UI.elements.nativePreview];
    if (state.syntheticSource && state.syntheticSource.style) {
      targets.push(state.syntheticSource);
    }

    for (const el of targets) {
      if (!el || !el.style) continue;
      el.style.width = css.width;
      el.style.height = css.height;
      el.style.left = css.left;
      el.style.top = css.top;
      el.style.transformOrigin = css.transformOrigin;
      el.style.transform = css.transform;
      el.style.filter = filterStr;
    }

    // Annotation canvas stays untransformed over the entire viewport and renders using DeskLensGeometry
    if (UI.elements.annotationCanvas) {
      UI.elements.annotationCanvas.style.transform = '';
    }

    if (root.AnnotationHandler) {
      root.AnnotationHandler.render();
      if (root.AnnotationHandler.state.cropBox && UI.elements.cropActionToolbar && !UI.elements.cropActionToolbar.hidden) {
        root.AnnotationHandler.showCropToolbar();
      }
    }

    return transform;
  }

  function setFitMode(mode) {
    state.fitMode = mode === 'cover' ? 'cover' : 'contain';
    applyViewTransform();
  }

  function setZoom(nextZoom) {
    state.zoom = root.DeskLensGeometry.normalizeZoom(nextZoom);
    applyViewTransform();
    UI.log(UI.t('log.zoomChanged', { zoom: state.zoom.toFixed(2) }));
  }

  function zoomIn() {
    setZoom(state.zoom + ZOOM_STEP);
  }

  function zoomOut() {
    setZoom(state.zoom - ZOOM_STEP);
  }

  function panBy(dx, dy) {
    state.panX += dx;
    state.panY += dy;
    applyViewTransform();
  }

  function rotate90() {
    state.rotationDeg = root.DeskLensGeometry.normalizeRotation(state.rotationDeg + 90);
    applyViewTransform();
    UI.log(UI.t('log.rotated', { deg: state.rotationDeg }));
  }

  // Resets ONLY view transform (zoom, pan, rotation); preserves annotations and quality adjustments
  function resetView() {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    state.rotationDeg = 0;
    applyViewTransform();
    UI.log(UI.t('log.viewReset'));
  }

  function resetRotation() {
    resetView();
  }

  // Resets ONLY the quality adjustment layer; preserves view transform and annotations
  async function resetQuality() {
    softwareAdjustments = CaptureEffects.normalizeSoftwareAdjustments();

    if (state.currentDeviceType === 'webrtc' && state.activeTrack) {
      const entries = Object.entries(state.hardwareInitialValues);
      for (const [key, val] of entries) {
        await applyHardwareAdjustment(key, val);
      }
      renderAdjustmentPanels(state.activeTrack, { preserveInitials: true });
    } else if (state.currentDeviceType) {
      renderAdjustmentPanels(null, { preserveInitials: true });
    } else {
      applyViewTransform();
    }

    UI.log(UI.t('log.qualityReset'));
    UI.showToast(UI.t('toast.qualityReset'), 'success');
  }

  // Device discovery (WebRTC + macOS AVFoundation ffmpeg)
  async function detectDevices({ silent = false } = {}) {
    if (!silent) UI.log(UI.t('log.detecting'));
    try {
      let systemDevices = [];
      try {
        const response = await fetch('/api/system-cameras');
        if (response.ok) {
          const sysPayload = await response.json();
          systemDevices = sysPayload.devices || [];

          if (UI.elements.systemDevicesList) {
            UI.elements.systemDevicesList.innerHTML = '';
            if (systemDevices.length === 0) {
              UI.elements.systemDevicesList.innerHTML = `<li>${UI.t('log.noSystemCameras')}</li>`;
            } else {
              systemDevices.forEach((d) => {
                const li = document.createElement('li');
                li.textContent = UI.t('device.systemIndex', { index: d.index, label: d.label });
                UI.elements.systemDevicesList.appendChild(li);
              });
            }
          }
        }
      } catch (err) {
        UI.log(UI.t('log.systemFetchFailed', { message: err.message }), 'warn');
      }

      let browserDevices = [];
      if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
        const all = await navigator.mediaDevices.enumerateDevices();
        browserDevices = all.filter((d) => d.kind === 'videoinput');

        if (UI.elements.browserDevicesList) {
          UI.elements.browserDevicesList.innerHTML = '';
          if (browserDevices.length === 0) {
            UI.elements.browserDevicesList.innerHTML = `<li>${UI.t('log.noBrowserCameras')}</li>`;
          } else {
            browserDevices.forEach((d, idx) => {
              const li = document.createElement('li');
              li.textContent = d.label || UI.t('log.browserCamera', { index: idx + 1 });
              UI.elements.browserDevicesList.appendChild(li);
            });
          }
        }
      }

      const previousValue = UI.elements.deviceSelect ? UI.elements.deviceSelect.value || '' : '';
      if (UI.elements.deviceSelect) {
        UI.elements.deviceSelect.innerHTML = '';

        browserDevices.forEach((d, idx) => {
          const opt = document.createElement('option');
          opt.value = `webrtc:${d.deviceId}`;
          opt.textContent = d.label || UI.t('device.needAuth', { index: idx + 1 });
          opt.dataset.type = 'webrtc';
          opt.dataset.label = d.label || UI.t('device.fallback', { index: idx + 1 });
          UI.elements.deviceSelect.appendChild(opt);
        });

        systemDevices.forEach((sys) => {
          const sysLower = sys.label.toLowerCase();
          const existsInBrowser = browserDevices.some((b) => {
            if (!b.label) return false;
            const bLower = b.label.toLowerCase();
            return bLower.includes(sysLower) || sysLower.includes(bLower);
          });

          if (!existsInBrowser) {
            const opt = document.createElement('option');
            opt.value = `native:${sys.index}`;
            opt.textContent = UI.t('device.nativePrefix', { label: sys.label });
            opt.dataset.type = 'native';
            opt.dataset.index = sys.index;
            opt.dataset.label = sys.label;
            UI.elements.deviceSelect.appendChild(opt);
          }
        });

        if (UI.elements.deviceSelect.options.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = UI.t('device.none');
          UI.elements.deviceSelect.appendChild(opt);

          UI.setStatus(UI.t('status.noDevices'), 'warn');
          UI.log(UI.t('device.iphoneHelp'), 'warn');
        } else {
          let bestIndex = -1;
          if (previousValue) {
            for (let i = 0; i < UI.elements.deviceSelect.options.length; i++) {
              if (UI.elements.deviceSelect.options[i].value === previousValue) {
                bestIndex = i;
                break;
              }
            }
          }
          if (bestIndex === -1) {
            bestIndex = pickPreferredCameraIndex(UI.elements.deviceSelect.options);
          }
          UI.elements.deviceSelect.selectedIndex = bestIndex;

          const hasUnauthorised = browserDevices.some((d) => !d.label);
          if (hasUnauthorised && !silent) {
            UI.setStatus(UI.t('status.unauthorized'), 'normal');
          }
        }
      }

      if (!silent && UI.elements.deviceSelect) {
        UI.log(UI.t('log.merged', { count: UI.elements.deviceSelect.options.length }));
      }

      updateResolutionSelectState();

      const hasIphoneInBrowser = browserDevices.some((d) => /iphone/i.test(d.label || ''));
      const hasIphoneInSystem = systemDevices.some((d) => /iphone/i.test(d.label || ''));
      const hasIphone = hasIphoneInBrowser || hasIphoneInSystem;

      state.lastScan = { browserDevices, systemDevices, hasIphone };

      if (UI.elements.iphoneNotDetectedHint) {
        UI.elements.iphoneNotDetectedHint.hidden = hasIphone;
      }

      syncCameraUiChrome();

      return {
        deviceValues: UI.elements.deviceSelect
          ? Array.from(UI.elements.deviceSelect.options).map((o) => o.value)
          : [],
        deviceLabels: UI.elements.deviceSelect
          ? Array.from(UI.elements.deviceSelect.options).map((o) => o.textContent)
          : [],
        hasIphone,
        hasIphoneInSystem,
        hasIphoneInBrowser,
      };
    } catch (err) {
      UI.setStatus(UI.t('status.detectError', { message: err.message }), 'error');
      return { deviceValues: [], deviceLabels: [], hasIphone: false };
    }
  }

  function updateResolutionSelectState() {
    if (!UI.elements.deviceSelect || !UI.elements.resolutionMode) return;
    const selectedOption = UI.elements.deviceSelect.selectedOptions[0];
    if (!selectedOption || !selectedOption.value) {
      UI.elements.resolutionMode.disabled = false;
      UI.elements.resolutionMode.title = '';
      return;
    }
    const isNative = selectedOption.value.startsWith('native:');
    UI.elements.resolutionMode.disabled = isNative;
    UI.elements.resolutionMode.title = isNative
      ? UI.t('settings.resolutionNativeLocked')
      : '';
  }

  function pickPreferredCameraIndex(options) {
    let bestIndex = 0;
    let bestScore = Infinity;
    for (let i = 0; i < options.length; i++) {
      const text = options[i].textContent || '';
      let score = 99;
      if (/openaicam/i.test(text)) score = 0;
      else if (/iphone/i.test(text)) score = 1;
      else if (/usb\s*camera/i.test(text)) score = 2;
      if (score < bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    return bestIndex;
  }

  function getResolutionConstraints() {
    const val = UI.elements.resolutionMode ? UI.elements.resolutionMode.value : 'max';
    const frameRate = { ideal: 30 };
    if (val === '720p') return { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate };
    if (val === '1080p') return { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate };
    return { width: { ideal: 3840 }, height: { ideal: 3032 }, frameRate };
  }

  async function applyPreferredHardwareDefaults(track) {
    if (!track || typeof track.getCapabilities !== 'function') return;

    const caps = track.getCapabilities();
    const settings = track.getSettings ? track.getSettings() : {};

    if (UI.elements.resolutionMode && UI.elements.resolutionMode.value === 'max' && caps.width && caps.height) {
      const maxW = caps.width.max;
      const maxH = caps.height.max;
      const curW = settings.width || 0;
      const curH = settings.height || 0;
      if (typeof maxW === 'number' && typeof maxH === 'number' && (maxW > curW || maxH > curH)) {
        try {
          await track.applyConstraints({
            width: { ideal: maxW },
            height: { ideal: maxH },
            frameRate: { ideal: 30 },
          });
          UI.log(UI.t('log.maxRes', { width: maxW, height: maxH }));
        } catch (err) {
          UI.log(UI.t('log.maxResFailed', { message: err.message }), 'warn');
        }
      }
    }

    const focusModes = caps.focusMode;
    const continuousMode = Array.isArray(focusModes)
      ? focusModes.find((mode) => /continuous/i.test(String(mode)))
      : '';
    if (continuousMode) {
      try {
        await track.applyConstraints({
          advanced: [{ focusMode: continuousMode }],
        });
        UI.log(UI.t('log.continuousFocus'));
      } catch (err) {
        UI.log(UI.t('log.continuousFocusFailed', { message: err.message }), 'warn');
      }
    }
  }

  async function start() {
    await stop({ silent: true });

    const selectedOption = UI.elements.deviceSelect && UI.elements.deviceSelect.selectedOptions[0];
    if (!selectedOption || !selectedOption.value) {
      UI.setStatus(UI.t('status.pickCamera'), 'warn');
      UI.showToast(UI.t('status.pickCamera'), 'error');
      return;
    }

    const value = selectedOption.value;
    state.currentDeviceLabel = selectedOption.dataset.label || selectedOption.textContent || 'Unknown Camera';

    if (value.startsWith('webrtc:')) {
      state.currentDeviceType = 'webrtc';
      state.currentDeviceId = value.replace('webrtc:', '');
      await startWebRTC(state.currentDeviceId);
    } else if (value.startsWith('native:')) {
      state.currentDeviceType = 'native';
      state.currentDeviceId = value.replace('native:', '');
      await startNativePreview(Number(state.currentDeviceId));
    }
  }

  async function startWebRTC(deviceId) {
    setConnectionStatus('connecting', { firstFrameReady: false });
    UI.setStatus(UI.t('status.webrtcConnecting', { label: state.currentDeviceLabel }));
    try {
      const constraints = {
        video: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          ...getResolutionConstraints(),
        },
        audio: false,
      };

      state.stream = await navigator.mediaDevices.getUserMedia(constraints);
      const [track] = state.stream.getVideoTracks();
      state.activeTrack = track;

      // Refresh device labels if previously unauthorized, without stopping the live stream
      if (track && track.label) {
        state.currentDeviceLabel = track.label;
      }
      detectDevices({ silent: true }).catch(() => {});

      // Explicit disconnect handling (never silently switch cameras)
      if (track) {
        track.addEventListener('ended', () => {
          if (state.activeTrack !== track) return;
          handleUnexpectedDisconnect(UI.t('status.disconnected', { label: state.currentDeviceLabel }));
        });
      }

      UI.elements.preview.srcObject = state.stream;
      UI.elements.preview.hidden = false;
      UI.elements.nativePreview.hidden = true;
      if (UI.elements.resolutionMode) UI.elements.resolutionMode.disabled = false;

      const onFirstFrame = async () => {
        if (state.activeTrack !== track) return;
        const w = UI.elements.preview.videoWidth || 0;
        const h = UI.elements.preview.videoHeight || 0;
        if (w <= 0 || h <= 0) return;

        state.sourceWidth = w;
        state.sourceHeight = h;
        await applyPreferredHardwareDefaults(track);
        updateActualResolution();
        renderAdjustmentPanels(track);
        setConnectionStatus('live', { firstFrameReady: true });
        applyViewTransform();
        UI.setStatus(UI.t('status.webrtcStarted', { label: state.currentDeviceLabel }), 'ok');
      };

      UI.elements.preview.onloadeddata = onFirstFrame;
      UI.elements.preview.onresize = () => {
        if (state.activeTrack !== track) return;
        updateActualResolution();
        applyViewTransform();
      };
      if (UI.elements.preview.readyState >= 2 && UI.elements.preview.videoWidth > 0) {
        await onFirstFrame();
      }
    } catch (err) {
      setConnectionStatus('error', { firstFrameReady: false });
      UI.setStatus(UI.t('status.webrtcFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.webrtcFailed', { message: err.message }), 'error');
      await stop({ silent: true, preserveStatus: true });
    }
  }

  async function startNativePreview(deviceIndex) {
    const gen = ++state.nativeGeneration;
    setConnectionStatus('connecting', { firstFrameReady: false });
    UI.setStatus(UI.t('status.nativeConnecting', { label: state.currentDeviceLabel }));
    try {
      if (UI.elements.resolutionMode) UI.elements.resolutionMode.disabled = true;

      const response = await fetch('/api/native-preview/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceIndex,
          deviceLabel: state.currentDeviceLabel,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || UI.t('error.nativeSession'));
      if (gen !== state.nativeGeneration) return;

      state.nativeSessionId = data.sessionId;
      UI.elements.preview.hidden = true;
      UI.elements.nativePreview.hidden = false;

      // Render software quality panel (native ffmpeg does not expose WebRTC hardware capabilities)
      renderAdjustmentPanels(null);

      UI.elements.nativePreview.onload = () => {
        if (gen !== state.nativeGeneration || state.currentDeviceType !== 'native') return;
        const w = UI.elements.nativePreview.naturalWidth || 0;
        const h = UI.elements.nativePreview.naturalHeight || 0;
        if (w <= 0 || h <= 0) return;

        const sizeChanged = state.sourceWidth !== w || state.sourceHeight !== h;
        state.sourceWidth = w;
        state.sourceHeight = h;

        if (!state.firstFrameReady) {
          setConnectionStatus('live', { firstFrameReady: true });
          UI.setStatus(UI.t('status.nativeStarted', { label: state.currentDeviceLabel }), 'ok');
        }
        if (sizeChanged || !state.firstFrameReady) {
          updateActualResolution();
          applyViewTransform();
        }
      };

      // Phase B will replace 200ms frame polling with lower-overhead streaming & lifecycle hardening
      state.nativeRefreshTimer = setInterval(() => refreshNativeFrame(gen), 200);
      refreshNativeFrame(gen);
    } catch (err) {
      setConnectionStatus('error', { firstFrameReady: false });
      UI.setStatus(UI.t('status.nativeFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.nativeFailed', { message: err.message }), 'error');
      await stop({ silent: true, preserveStatus: true });
    }
  }

  function handleUnexpectedDisconnect(message) {
    UI.setStatus(message, 'error');
    UI.showToast(message, 'error');
    stop({ silent: true, preserveStatus: true, nextStatus: 'disconnected' });
  }

  async function stop({ silent = false, preserveStatus = false, nextStatus = 'idle' } = {}) {
    if (!silent) UI.log(UI.t('log.stopping'));

    state.nativeGeneration++;

    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
    }
    state.stream = null;
    state.activeTrack = null;
    if (UI.elements.preview) {
      UI.elements.preview.onloadeddata = null;
      UI.elements.preview.onresize = null;
      UI.elements.preview.srcObject = null;
      UI.elements.preview.hidden = true;
    }

    if (state.nativeRefreshTimer) {
      clearInterval(state.nativeRefreshTimer);
      state.nativeRefreshTimer = null;
    }
    state.nativeFrameLoading = false;
    if (state.nativeObjectUrl) {
      URL.revokeObjectURL(state.nativeObjectUrl);
      state.nativeObjectUrl = '';
    }
    if (UI.elements.nativePreview) {
      UI.elements.nativePreview.onload = null;
      UI.elements.nativePreview.removeAttribute('src');
      UI.elements.nativePreview.hidden = true;
    }

    if (state.nativeSessionId) {
      const sessId = state.nativeSessionId;
      state.nativeSessionId = '';
      fetch('/api/native-preview/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sessId }),
      }).catch(() => {});
    }

    if (state.syntheticSource && state.syntheticSource.parentNode) {
      state.syntheticSource.remove();
    }
    state.syntheticSource = null;

    state.currentDeviceType = null;
    state.currentDeviceId = '';
    state.sourceWidth = 0;
    state.sourceHeight = 0;
    state.lastQuality = { exposure: 'unknown', brightness: 0 };

    if (UI.elements.actualResolution) {
      UI.elements.actualResolution.textContent = UI.t('res.actual');
    }

    disableAdjustmentPanels();

    if (!preserveStatus) {
      setConnectionStatus('idle', { firstFrameReady: false });
      if (!silent) UI.setStatus(UI.t('status.cameraClosed'), 'normal');
    } else {
      setConnectionStatus(nextStatus, { firstFrameReady: false });
    }
  }

  async function refreshNativeFrame(gen) {
    if (
      gen !== state.nativeGeneration
      || state.currentDeviceType !== 'native'
      || !state.nativeSessionId
      || state.nativeFrameLoading
    ) {
      return;
    }
    state.nativeFrameLoading = true;
    try {
      const res = await fetch(
        `/api/native-preview/frame?sessionId=${encodeURIComponent(state.nativeSessionId)}&t=${Date.now()}`,
        { cache: 'no-store' }
      );
      if (gen !== state.nativeGeneration) return;
      if (res.status === 404) {
        handleUnexpectedDisconnect(UI.t('status.disconnected', { label: state.currentDeviceLabel }));
        return;
      }
      if (!res.ok) return;
      const blob = await res.blob();
      if (gen !== state.nativeGeneration) return;
      if (state.nativeObjectUrl) {
        URL.revokeObjectURL(state.nativeObjectUrl);
      }
      state.nativeObjectUrl = URL.createObjectURL(blob);
      UI.elements.nativePreview.src = state.nativeObjectUrl;
    } catch (_) {
      // Tolerate transient poll errors; Phase B handles native stream reliability
    } finally {
      state.nativeFrameLoading = false;
    }
  }

  // Test/verification helper: attach a synthetic image/canvas fixture without touching any physical camera
  function mountSyntheticSource(sourceEl, { width, height, label = 'Synthetic Grid Fixture' } = {}) {
    state.currentDeviceType = 'synthetic';
    state.currentDeviceLabel = label;
    state.syntheticSource = sourceEl;
    state.sourceWidth = width || sourceEl.naturalWidth || sourceEl.width || DEFAULT_SOURCE_WIDTH;
    state.sourceHeight = height || sourceEl.naturalHeight || sourceEl.height || DEFAULT_SOURCE_HEIGHT;

    if (UI.elements.preview) UI.elements.preview.hidden = true;
    if (UI.elements.nativePreview) UI.elements.nativePreview.hidden = true;

    sourceEl.classList.add('stage-media', 'synthetic-preview');
    const stage = UI.elements.stageViewport || UI.elements.previewWrap;
    if (stage && sourceEl.parentNode !== stage) {
      stage.insertBefore(sourceEl, UI.elements.annotationCanvas || null);
    }

    renderAdjustmentPanels(null);
    setConnectionStatus('live', { firstFrameReady: true });
    updateActualResolution();
    applyViewTransform();
  }

  function updateActualResolution() {
    let w = 0;
    let h = 0;
    if (state.currentDeviceType === 'webrtc' && state.activeTrack) {
      const s = state.activeTrack.getSettings ? state.activeTrack.getSettings() : {};
      w = UI.elements.preview.videoWidth || s.width || 0;
      h = UI.elements.preview.videoHeight || s.height || 0;
      if (w > 0 && h > 0) {
        state.sourceWidth = w;
        state.sourceHeight = h;
      }
      if (UI.elements.actualResolution) {
        UI.elements.actualResolution.textContent = w && h
          ? UI.t('res.actualValue', { width: w, height: h })
          : UI.t('res.reading');
      }
    } else if (state.currentDeviceType === 'native') {
      w = UI.elements.nativePreview.naturalWidth || 0;
      h = UI.elements.nativePreview.naturalHeight || 0;
      if (w > 0 && h > 0) {
        state.sourceWidth = w;
        state.sourceHeight = h;
      }
      if (UI.elements.actualResolution) {
        UI.elements.actualResolution.textContent = w && h
          ? UI.t('res.nativeValue', { width: w, height: h })
          : UI.t('res.nativeReading');
      }
    } else if (state.currentDeviceType === 'synthetic') {
      w = state.sourceWidth;
      h = state.sourceHeight;
      if (UI.elements.actualResolution) {
        UI.elements.actualResolution.textContent = UI.t('res.actualValue', { width: w, height: h });
      }
    } else if (UI.elements.actualResolution) {
      UI.elements.actualResolution.textContent = UI.t('res.actual');
    }
  }

  function measureBrightness() {
    const canvas = UI.elements.scratchCanvas;
    if (!canvas) return { exposure: 'unknown', brightness: 0 };
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const src = getActiveSourceInfo();
    if (!src.element || src.width <= 0 || src.height <= 0) {
      return { exposure: 'unknown', brightness: 0 };
    }

    const evalSize = 120;
    canvas.width = evalSize;
    canvas.height = Math.max(1, Math.round(evalSize * (src.height / src.width)));
    ctx.drawImage(src.element, 0, 0, canvas.width, canvas.height);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);

    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    const brightness = Math.round(sum / (data.length / 4));
    let exposure = 'ok';
    if (brightness >= 225) exposure = 'overexposed';
    else if (brightness <= 48) exposure = 'underexposed';

    return { exposure, brightness };
  }

  function checkQualityLoop() {
    if (!state.currentDeviceType || !state.firstFrameReady) return;
    const quality = measureBrightness();
    state.lastQuality = quality;
    if (quality.exposure === 'overexposed') {
      UI.setStatus(UI.t('status.overexposed', { value: quality.brightness }), 'warn');
    } else if (quality.exposure === 'underexposed') {
      UI.setStatus(UI.t('status.underexposed', { value: quality.brightness }), 'warn');
    }
  }

  function disableAdjustmentPanels() {
    if (UI.elements.cameraControlsPanel) UI.elements.cameraControlsPanel.classList.add('disabled');
    if (UI.elements.hardwareControlsWrapper) UI.elements.hardwareControlsWrapper.hidden = true;
    if (UI.elements.softwareControlsWrapper) UI.elements.softwareControlsWrapper.hidden = true;
    if (UI.elements.unsupportedControlsHint) UI.elements.unsupportedControlsHint.hidden = false;
    if (UI.elements.qualityResetButton) UI.elements.qualityResetButton.disabled = true;
  }

  function getHardwareVal(settings, capability, key) {
    if (typeof settings[key] === 'number') return settings[key];
    if (capability && typeof capability.min === 'number' && typeof capability.max === 'number') {
      return (capability.min + capability.max) / 2;
    }
    return 0;
  }

  async function applyHardwareAdjustment(key, value) {
    if (state.currentDeviceType !== 'webrtc' || !state.activeTrack) return;
    try {
      await state.activeTrack.applyConstraints({
        advanced: [{ [key]: value }],
      });
      UI.log(UI.t('log.hwApplied', { key, value }));
    } catch (err) {
      UI.log(UI.t('log.hwFailed', { key, message: err.message }), 'warn');
    }
  }

  // Capability-based hardware/software split without duplicating overlapping controls.
  // View zoom is independent and never mixed into the quality panel.
  function renderAdjustmentPanels(track, { preserveInitials = false } = {}) {
    if (UI.elements.cameraControlsPanel) UI.elements.cameraControlsPanel.classList.remove('disabled');
    if (UI.elements.qualityResetButton) UI.elements.qualityResetButton.disabled = false;

    const caps = (track && typeof track.getCapabilities === 'function') ? track.getCapabilities() : null;
    const settings = (track && typeof track.getSettings === 'function') ? track.getSettings() : {};
    const split = root.DeskLensUiLogic.computeQualityControlSplit(caps);

    state.activeHardwareNumericKeys = split.hardwareNumericKeys;
    state.activeHardwareEnumKeys = split.hardwareEnumKeys;
    state.activeSoftwareQualityKeys = split.softwareQualityKeys;

    if (!preserveInitials) {
      state.hardwareInitialValues = {};
    }

    const hwCount = split.hardwareNumericKeys.length + split.hardwareEnumKeys.length;
    if (UI.elements.controlsList) {
      UI.elements.controlsList.innerHTML = '';

      if (caps && hwCount > 0) {
        numericControls
          .filter((ctrl) => split.hardwareNumericKeys.includes(ctrl.key))
          .forEach((ctrl) => {
            const cap = caps[ctrl.key];
            const val = getHardwareVal(settings, cap, ctrl.key);
            if (!preserveInitials && state.hardwareInitialValues[ctrl.key] === undefined) {
              state.hardwareInitialValues[ctrl.key] = val;
            }
            const step = cap.step || 1;
            const row = document.createElement('label');
            row.className = 'control-row';
            row.innerHTML = `
              <div class="control-row-head">
                <span>${UI.t(ctrl.labelKey)}</span>
                <output>${val}</output>
              </div>
              <input type="range" min="${cap.min}" max="${cap.max}" step="${step}" value="${val}" />
            `;
            const input = row.querySelector('input');
            const output = row.querySelector('output');
            input.addEventListener('input', () => {
              output.textContent = input.value;
            });
            input.addEventListener('change', () => {
              applyHardwareAdjustment(ctrl.key, Number(input.value));
            });
            UI.elements.controlsList.appendChild(row);
          });

        enumControls
          .filter((ctrl) => split.hardwareEnumKeys.includes(ctrl.key))
          .forEach((ctrl) => {
            const opts = caps[ctrl.key];
            const curVal = settings[ctrl.key] || opts[0];
            if (!preserveInitials && state.hardwareInitialValues[ctrl.key] === undefined) {
              state.hardwareInitialValues[ctrl.key] = curVal;
            }
            const row = document.createElement('label');
            row.className = 'control-row';
            row.innerHTML = `
              <div class="control-row-head">
                <span>${UI.t(ctrl.labelKey)}</span>
              </div>
              <select class="styled-select"></select>
            `;
            const select = row.querySelector('select');
            opts.forEach((o) => {
              const opt = document.createElement('option');
              opt.value = o;
              opt.textContent = o;
              opt.selected = o === curVal;
              select.appendChild(opt);
            });
            select.addEventListener('change', () => {
              applyHardwareAdjustment(ctrl.key, select.value);
            });
            UI.elements.controlsList.appendChild(row);
          });
      }
    }

    if (UI.elements.hardwareControlsWrapper) {
      UI.elements.hardwareControlsWrapper.hidden = hwCount === 0;
    }

    // Render non-overlapping software quality controls (brightness / contrast / saturation)
    renderSoftwareControlsList(split.softwareQualityKeys);

    if (UI.elements.softwareControlsWrapper) {
      UI.elements.softwareControlsWrapper.hidden = split.softwareQualityKeys.length === 0;
    }
    if (UI.elements.unsupportedControlsHint) {
      UI.elements.unsupportedControlsHint.hidden = hwCount > 0 || split.softwareQualityKeys.length > 0;
    }

    if (hwCount > 0) {
      UI.log(UI.t('log.hwDetected', { count: hwCount }));
    } else {
      UI.log(UI.t('log.softwareFallback'));
    }
  }

  function renderSoftwareControlsList(keys = state.activeSoftwareQualityKeys) {
    if (!UI.elements.softwareControlsList) return;
    UI.elements.softwareControlsList.innerHTML = '';

    const defs = CaptureEffects.SOFTWARE_CONTROL_DEFS.filter((def) => keys.includes(def.key));
    defs.forEach((def) => {
      const val = softwareAdjustments[def.key];
      const row = document.createElement('label');
      row.className = 'control-row';
      row.innerHTML = `
        <div class="control-row-head">
          <span>${UI.t(def.labelKey || def.label)}</span>
          <output>${val}${def.unit}</output>
        </div>
        <input type="range" min="${def.min}" max="${def.max}" step="${def.step}" value="${val}" />
      `;
      const input = row.querySelector('input');
      const output = row.querySelector('output');
      input.addEventListener('input', () => {
        softwareAdjustments[def.key] = Number(input.value);
        softwareAdjustments = CaptureEffects.normalizeSoftwareAdjustments(softwareAdjustments);
        output.textContent = `${softwareAdjustments[def.key]}${def.unit}`;
        applyViewTransform();
      });
      UI.elements.softwareControlsList.appendChild(row);
    });

    applyViewTransform();
  }

  // Generate WYSIWYG capture image using the exact same DeskLensGeometry transform (never includes UI)
  function generateCaptureFrame() {
    const src = getActiveSourceInfo();
    if (!src.element || src.width <= 0 || src.height <= 0) {
      throw new Error(UI.t('error.cameraNotReady'));
    }

    const transform = getViewTransform();
    const cropBox = root.AnnotationHandler ? root.AnnotationHandler.state.cropBox : null;
    const plan = root.DeskLensGeometry.computeExportPlan(transform, { cropBox });
    const { sx, sy, sWidth, sHeight } = plan.sourceRect;

    const canvas = UI.elements.scratchCanvas;
    canvas.width = sWidth;
    canvas.height = sHeight;
    const ctx = canvas.getContext('2d');

    ctx.filter = getEffectiveSoftwareFilterString();
    ctx.drawImage(src.element, sx, sy, sWidth, sHeight, 0, 0, sWidth, sHeight);
    ctx.filter = 'none';

    if (root.AnnotationHandler) {
      root.AnnotationHandler.drawOnCapture(ctx, {
        sourceWidth: src.width,
        sourceHeight: src.height,
        sourceRect: plan.sourceRect,
      });
    }

    let finalCanvas = canvas;
    if (plan.rotationDeg !== 0) {
      const rad = (plan.rotationDeg * Math.PI) / 180;
      const rotCanvas = document.createElement('canvas');
      rotCanvas.width = plan.outputWidth;
      rotCanvas.height = plan.outputHeight;
      const rotCtx = rotCanvas.getContext('2d');
      rotCtx.translate(rotCanvas.width / 2, rotCanvas.height / 2);
      rotCtx.rotate(rad);
      rotCtx.drawImage(canvas, -sWidth / 2, -sHeight / 2, sWidth, sHeight);
      finalCanvas = rotCanvas;
    }

    const adj = CaptureEffects.normalizeSoftwareAdjustments({
      zoom: state.zoom,
      brightness: softwareAdjustments.brightness,
      contrast: softwareAdjustments.contrast,
      saturation: softwareAdjustments.saturation,
    });

    return {
      imageData: finalCanvas.toDataURL('image/jpeg', 0.92),
      width: finalCanvas.width,
      height: finalCanvas.height,
      softwareAdjustments: adj,
      annotationCount: root.AnnotationHandler ? root.AnnotationHandler.state.shapes.length : 0,
      isCropped: plan.isCropped,
      exportPlan: plan,
    };
  }

  async function capture() {
    if (UI.elements.captureButton) UI.elements.captureButton.disabled = true;
    if (UI.elements.fsCaptureButton) UI.elements.fsCaptureButton.disabled = true;
    UI.setStatus(UI.t('status.saving'), 'normal');

    try {
      const frame = generateCaptureFrame();

      if (UI.elements.shutterFlash) {
        UI.elements.shutterFlash.hidden = false;
        UI.elements.shutterFlash.classList.add('flash-active');
        const onFlashEnd = () => {
          UI.elements.shutterFlash.hidden = true;
          UI.elements.shutterFlash.classList.remove('flash-active');
          UI.elements.shutterFlash.removeEventListener('animationend', onFlashEnd);
        };
        UI.elements.shutterFlash.addEventListener('animationend', onFlashEnd);
      }

      const subject = UI.elements.presetSubject ? UI.elements.presetSubject.value : 'none';
      const difficulty = UI.elements.presetDifficulty ? UI.elements.presetDifficulty.value : 'none';
      const notes = UI.elements.presetNotes ? UI.elements.presetNotes.value : '';

      const response = await fetch('/api/captures', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          imageData: frame.imageData,
          width: frame.width,
          height: frame.height,
          deviceLabel: state.currentDeviceLabel,
          subject,
          difficulty,
          notes,
          quality: {
            exposure: state.lastQuality.exposure,
            brightness: state.lastQuality.brightness,
            capture_mode: state.currentDeviceType === 'webrtc'
              ? 'webrtc-stream'
              : state.currentDeviceType === 'native'
                ? 'native-ffmpeg-preview'
                : 'synthetic',
            is_cropped: frame.isCropped,
            annotation_count: frame.annotationCount,
            software_adjustments: frame.softwareAdjustments,
            capture_geometry: frame.exportPlan,
          },
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || UI.t('error.save'));

      if (root.RecentHandler) {
        root.RecentHandler.addRecentCapture(data, frame.imageData);
      }

      if (root.AnnotationHandler) {
        root.AnnotationHandler.clearCropSelection();
      }

      UI.setStatus(UI.t('status.saved', { path: data.imagePath }), 'ok');

      if (frame.isCropped) {
        try {
          await root.DeskLensClipboard.copyImageSource(frame.imageData);
          UI.showToast(UI.t('toast.copiedSaved'), 'success');
        } catch (_) {
          UI.showToast(UI.t('toast.copiedSavedFallback'), 'error', {
            actionLabel: UI.t('toast.retryCopy'),
            onAction: async () => {
              try {
                await root.DeskLensClipboard.copyImageSource(frame.imageData);
                UI.showToast(UI.t('toast.copiedImage'), 'success');
              } catch (__) {
                UI.showToast(UI.t('toast.copyImageFallback'), 'error');
              }
            },
          });
        }
      } else {
        UI.showToast(UI.t('toast.captureSaved'), 'success');
      }
    } catch (err) {
      UI.setStatus(UI.t('status.captureFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.captureFailed', { message: err.message }), 'error');
    } finally {
      syncCameraUiChrome();
    }
  }

  function refreshLocalizedUi() {
    updateActualResolution();
    updateResolutionSelectState();
    syncCameraUiChrome();
    if (state.currentDeviceType) {
      renderAdjustmentPanels(state.currentDeviceType === 'webrtc' ? state.activeTrack : null, {
        preserveInitials: true,
      });
    }
  }

  root.CameraHandler = {
    state,
    detectDevices,
    start,
    stop,
    capture,
    generateCaptureFrame,
    checkQualityLoop,
    updateResolutionSelectState,
    getViewTransform,
    applyViewTransform,
    setFitMode,
    setZoom,
    zoomIn,
    zoomOut,
    panBy,
    rotate90,
    resetView,
    resetRotation,
    resetQuality,
    refreshLocalizedUi,
    syncCameraUiChrome,
    mountSyntheticSource,
  };
})(window);
