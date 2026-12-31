// camera-handler.js - Unified WebRTC & native (ffmpeg/AVFoundation) camera controller with DeskLensGeometry
(function exposeCameraHandler(root) {
  const DEFAULT_SOURCE_WIDTH = 1600;
  const DEFAULT_SOURCE_HEIGHT = 1200;
  const ZOOM_STEP = 0.25;
  const NATIVE_POLL_FALLBACK_INTERVAL_MS = 66;
  const MAX_MULTIPART_BUFFER_BYTES = 8 * 1024 * 1024;
  const DISPLAY_OPTION_VALUE = 'display:screen';

  const state = {
    stream: null,
    activeTrack: null,
    currentDeviceType: null,      // 'webrtc' | 'native' | 'display' | 'synthetic' | null
    currentDeviceId: '',
    currentDeviceLabel: '',
    displaySurface: '',           // 'monitor' | 'window' | 'browser' | 'unknown' | ''
    connectionStatus: 'idle',     // 'idle' | 'connecting' | 'live' | 'disconnected' | 'error'
    firstFrameReady: false,

    sessionGeneration: 0,
    nativeSessionId: '',
    nativeGeneration: 0,
    nativeTransportMode: 'idle',  // 'idle' | 'stream' | 'poll-fallback'
    nativeFrameLoading: false,
    nativeRefreshTimer: null,
    nativeObjectUrl: '',
    nativeInFlightUrl: '',
    nativeFrameSeq: 0,
    nativeDroppedFrames: 0,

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
  let transitionChain = Promise.resolve();
  let activeAbortController = null;
  let activeTrackCleanup = null;
  let pendingNativeFrame = null;
  let activeChoice = null;
  let presenting = false;
  let frozenFrame = null;
  let activeDisplayRequest = null;

  const LEASE_HEARTBEAT_MS = 5000;
  const LEASE_PREFIX = 'desklens:lease:v1:';
  // A document owns its identity. sessionStorage can be cloned by window.open.
  const leaseClientId = root.crypto?.randomUUID ? `tab-${root.crypto.randomUUID()}` : null;
  const leaseKey = LEASE_PREFIX + leaseClientId;
  let leaseGeneration = 0;
  let leaseOwner = null;
  let leaseSourceType = 'unknown';
  const ownedTracks = new Set();
  let pendingMedia = 0;

  async function postLifecycleLeasePayload(payload, keepalive = false) {
    try {
      const response = await fetch('/api/lifecycle/lease', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive,
        signal: root.AbortSignal?.timeout?.(30000),
      });
      const data = await response.json();
      if (!response.ok || data?.ok !== true || data.ignored !== false) {
        return { ok: false, error: data?.error || 'Lifecycle lease rejected' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || 'Lifecycle lease request failed' };
    }
  }

  async function sendIdle(key, generation, sourceType = 'unknown') {
    const result = await postLifecycleLeasePayload({
      clientId: key.slice(LEASE_PREFIX.length), generation, state: 'idle', sourceType,
    }, true);
    // A queued beacon is not an ACK. A late ACK cannot clear a newer reservation.
    if (result.ok && localStorage.getItem(key) === String(generation)) {
      localStorage.removeItem(key);
    }
  }

  function recoverAbandonedLeases() {
    if (!navigator.locks?.request) return;
    try {
      const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
      for (const key of keys) {
        if (!key?.startsWith(LEASE_PREFIX) || key === leaseKey) continue;
        if (!/^tab-[0-9a-f-]{36}$/i.test(key.slice(LEASE_PREFIX.length))) continue;
        // No waiting behind live owners, no inference from elapsed time or missing heartbeats.
        navigator.locks.request(key, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
          if (!lock) return;
          const generation = Number(localStorage.getItem(key));
          if (Number.isSafeInteger(generation) && generation > 0) await sendIdle(key, generation);
        }).catch(err => console.warn('Lease recovery unavailable', err));
      }
    } catch (err) {
      console.warn('Lease registry unavailable', err);
    }
  }
  recoverAbandonedLeases();

  function acquireLease() {
    const owner = { timer: null, idleRequested: false, registered: false };
    const held = new Promise(resolve => { owner.unlock = resolve; });
    owner.ready = new Promise((resolve, reject) => {
      navigator.locks.request(leaseKey, { mode: 'exclusive' }, lock => {
        if (!lock) throw new Error('Lifecycle lock unavailable');
        resolve();
        return held;
      }).catch(reject);
    });
    return owner;
  }

  function releaseIfStopped() {
    const owner = leaseOwner;
    if (!owner?.idleRequested || pendingMedia || ownedTracks.size) return;
    leaseOwner = null;
    clearInterval(owner.timer);
    if (owner.registered) {
      void sendIdle(leaseKey, ++leaseGeneration, leaseSourceType)
        .catch(err => console.warn('Lease cleanup unavailable', err));
    }
    leaseSourceType = 'unknown';
    owner.unlock();
  }

  async function reportLifecycleLease(nextState, sourceType) {
    if (nextState === 'idle') {
      if (leaseOwner) leaseOwner.idleRequested = true;
      releaseIfStopped();
      return;
    }
    if (!leaseClientId || !navigator.locks?.request) {
      return { ok: false, error: 'Lifecycle lock unavailable' };
    }
    const owner = leaseOwner ||= acquireLease();
    owner.idleRequested = false;
    try {
      await owner.ready;
      if (owner !== leaseOwner || owner.idleRequested) return { ok: false };
      // Persist the next idle tombstone BEFORE this generation can reach the server.
      localStorage.setItem(leaseKey, String(leaseGeneration + 2));
      owner.registered = true;
      leaseSourceType = sourceType;
      owner.payload = {
        clientId: leaseClientId, generation: ++leaseGeneration, state: nextState, sourceType,
      };
      if (!owner.timer) {
        owner.timer = setInterval(() => {
          if (owner !== leaseOwner) return;
          if (owner.idleRequested) {
            ownedTracks.forEach(stopOwnedTrack);
            releaseIfStopped();
          }
          if (owner === leaseOwner) void postLifecycleLeasePayload(owner.payload);
        }, LEASE_HEARTBEAT_MS);
        owner.timer.unref?.();
      }
      return postLifecycleLeasePayload(owner.payload);
    } catch (err) {
      return { ok: false, error: err.message || 'Lifecycle lease unavailable' };
    }
  }

  function supportsDisplayMedia() {
    return typeof navigator !== 'undefined'
      && Boolean(navigator.mediaDevices)
      && typeof navigator.mediaDevices.getDisplayMedia === 'function';
  }

  function buildDisplayMediaOptions() {
    return {
      video: {
        displaySurface: 'window',
      },
      audio: false,
      selfBrowserSurface: 'exclude',
      preferCurrentTab: false,
      monitorTypeSurfaces: 'include',
    };
  }

  function normalizeDisplaySurface(rawSurface) {
    const value = String(rawSurface || '').toLowerCase();
    if (value === 'monitor') return 'monitor';
    if (value === 'window' || value === 'application') return 'window';
    if (value === 'browser') return 'browser';
    return 'unknown';
  }

  function getDisplaySurfaceLabel(surface) {
    if (surface === 'monitor') return UI.t('device.screenType.monitor');
    if (surface === 'window') return UI.t('device.screenType.window');
    if (surface === 'browser') return UI.t('device.screenType.browser');
    return UI.t('device.screenWindow');
  }

  function getDisplayMetadataLabel(surface) {
    if (surface === 'monitor') return 'Screen';
    if (surface === 'window') return 'Window';
    if (surface === 'browser') return 'Browser Tab';
    return 'Screen / Window';
  }

  function getMetadataDeviceLabel() {
    if (state.currentDeviceType === 'display') {
      return getDisplayMetadataLabel(state.displaySurface);
    }
    return state.currentDeviceLabel;
  }

  function isSourceSwitchLocked() {
    return Boolean(
      root.RecordingHandler
      && typeof root.RecordingHandler.isActive === 'function'
      && root.RecordingHandler.isActive()
    );
  }

  function cancelPendingDisplayRequest() {
    const pending = activeDisplayRequest;
    activeDisplayRequest = null;
    pending?.abort();
  }

  function makeAbortError() {
    const err = new Error('Operation aborted');
    err.name = 'AbortError';
    return err;
  }

  function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 20));
  }

  function createAbortControllerSafe() {
    if (typeof AbortController === 'function') {
      return new AbortController();
    }
    const listeners = [];
    const signal = {
      aborted: false,
      addEventListener(type, fn) {
        if (type === 'abort') listeners.push(fn);
      },
      removeEventListener(type, fn) {
        if (type !== 'abort') return;
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    return {
      signal,
      abort() {
        if (signal.aborted) return;
        signal.aborted = true;
        listeners.splice(0).forEach((fn) => {
          try { fn(); } catch (_) {}
        });
      },
    };
  }

  function bumpGeneration({ keepDisplayRequest = false } = {}) {
    activeScan?.abort();
    if (!keepDisplayRequest) {
      cancelPendingDisplayRequest();
    }
    const prevAbort = activeAbortController;
    activeAbortController = null;
    state.sessionGeneration += 1;
    state.nativeGeneration = state.sessionGeneration;
    if (prevAbort) {
      try { prevAbort.abort(); } catch (_) {}
    }
    return state.sessionGeneration;
  }

  function enqueueTransition(task) {
    const next = transitionChain.then(task, task);
    transitionChain = next.catch(() => {});
    return next;
  }

  function raceWithAbort(promise, signal, onLateResolve) {
    if (signal && signal.aborted) {
      promise.then((value) => {
        if (onLateResolve) onLateResolve(value);
      }).catch(() => {});
      return Promise.reject(makeAbortError());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(makeAbortError());
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      promise.then(
        (value) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) {
            if (onLateResolve) onLateResolve(value);
            return;
          }
          settled = true;
          resolve(value);
        },
        (err) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  }

  function stopOwnedTrack(track) {
    if (!ownedTracks.has(track)) return;
    try { track.stop(); } catch (err) { console.warn('Media track stop failed', err); }
    if (track.readyState === 'ended') ownedTracks.delete(track);
  }

  function stopMediaStreamTracks(stream) {
    stream.getTracks().forEach(stopOwnedTrack);
    releaseIfStopped();
  }

  // Native media promises cannot be aborted. Account for them even after the UI stops
  // waiting, and register every track before yielding to transition or ACK handling.
  function requestMedia(promise, signal) {
    pendingMedia += 1;
    const result = Promise.resolve(promise).then(stream => {
      for (const track of stream.getTracks()) ownedTracks.add(track);
      const stop = () => stopMediaStreamTracks(stream);
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
      return stream;
    }).finally(() => {
      pendingMedia -= 1;
      releaseIfStopped();
    });
    return raceWithAbort(result, signal);
  }

  function sendStopNativeSession(sessionId, { useBeacon = false } = {}) {
    if (!sessionId) return;
    const payload = JSON.stringify({ sessionId });
    if (
      useBeacon
      && typeof navigator !== 'undefined'
      && typeof navigator.sendBeacon === 'function'
      && typeof Blob === 'function'
    ) {
      try {
        const sent = navigator.sendBeacon(
          '/api/native-preview/stop',
          new Blob([payload], { type: 'application/json' })
        );
        if (sent) return;
      } catch (_) {}
    }
    if (typeof fetch === 'function') {
      fetch('/api/native-preview/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        keepalive: Boolean(useBeacon),
      }).catch(() => {});
    }
  }

  function revokeUrlSafe(url) {
    if (!url) return;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }
  }

  function indexOfBytes(haystack, needle, fromIndex = 0) {
    const max = haystack.length - needle.length;
    for (let i = Math.max(0, fromIndex); i <= max; i++) {
      let matched = true;
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return i;
    }
    return -1;
  }

  function decodeAscii(bytes, start, end) {
    let out = '';
    for (let i = start; i < end; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  function isValidJpegBytes(bytes) {
    return (
      bytes
      && bytes.length >= 4
      && bytes[0] === 0xff
      && bytes[1] === 0xd8
      && bytes[bytes.length - 2] === 0xff
      && bytes[bytes.length - 1] === 0xd9
    );
  }

  function createMultipartJpegParser({ maxBufferBytes = MAX_MULTIPART_BUFFER_BYTES } = {}) {
    const CRLFCRLF = new Uint8Array([13, 10, 13, 10]);
    const SOI = new Uint8Array([0xff, 0xd8]);
    const EOI = new Uint8Array([0xff, 0xd9]);
    let buffer = new Uint8Array(0);

    function append(chunk) {
      if (!chunk || chunk.length === 0) return;
      if (buffer.length === 0) {
        buffer = chunk.slice();
        return;
      }
      const merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer, 0);
      merged.set(chunk, buffer.length);
      buffer = merged;
    }

    function push(chunk) {
      if (chunk && chunk.length > 0) {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        append(bytes);
      }

      const frames = [];
      while (buffer.length > 0) {
        const headerEnd = indexOfBytes(buffer, CRLFCRLF, 0);
        if (headerEnd === -1) {
          if (buffer.length > maxBufferBytes) {
            buffer = new Uint8Array(0);
          }
          break;
        }

        const headerText = decodeAscii(buffer, 0, headerEnd);
        const bodyStart = headerEnd + 4;
        const lengthMatch = /content-length:\s*(\d+)/i.exec(headerText);

        if (lengthMatch) {
          const contentLength = Number(lengthMatch[1]);
          if (!Number.isInteger(contentLength) || contentLength <= 0 || contentLength > maxBufferBytes) {
            buffer = buffer.slice(bodyStart);
            continue;
          }
          if (buffer.length < bodyStart + contentLength) {
            break;
          }
          const frameBytes = buffer.slice(bodyStart, bodyStart + contentLength);
          let nextOffset = bodyStart + contentLength;
          if (buffer[nextOffset] === 13 && buffer[nextOffset + 1] === 10) {
            nextOffset += 2;
          }
          buffer = buffer.slice(nextOffset);
          if (isValidJpegBytes(frameBytes)) {
            frames.push(frameBytes);
          }
          continue;
        }

        // Fallback if a multipart server omits Content-Length
        const soi = indexOfBytes(buffer, SOI, bodyStart);
        if (soi === -1) {
          if (buffer.length > maxBufferBytes) {
            buffer = new Uint8Array(0);
          }
          break;
        }
        const eoi = indexOfBytes(buffer, EOI, soi + 2);
        if (eoi === -1) {
          if (buffer.length > maxBufferBytes) {
            buffer = new Uint8Array(0);
          }
          break;
        }
        const frameBytes = buffer.slice(soi, eoi + 2);
        buffer = buffer.slice(eoi + 2);
        if (isValidJpegBytes(frameBytes)) {
          frames.push(frameBytes);
        }
      }

      return frames;
    }

    function reset() {
      buffer = new Uint8Array(0);
    }

    return { push, reset };
  }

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
    if (status !== 'connecting') clearTimeout(frameTimer);
    state.connectionStatus = status;
    if (typeof firstFrameReady === 'boolean') {
      state.firstFrameReady = firstFrameReady;
    } else if (status !== 'live') {
      state.firstFrameReady = false;
    }
    if (status === 'live') freezeCameraIfReady();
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
        || UI.t(UI.elements.deviceSelect?.options.length ? 'device.selectTitle' : 'device.none');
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
      btn.className = opt.dataset.type === 'display'
        ? 'device-option-item device-option-display'
        : 'device-option-item';
      const isSelected = opt.value === select.value;
      btn.classList.toggle('selected', isSelected);
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.value = opt.value;

      const badge = opt.dataset.badge;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'device-option-name';
      nameSpan.textContent = opt.dataset.type === 'display'
        ? UI.t('device.screenWindow')
        : (opt.dataset.label || opt.textContent);

      const metaSpan = document.createElement('span');
      metaSpan.className = 'device-option-badge';
      metaSpan.textContent = badge ? UI.t(badge) : '';

      btn.appendChild(nameSpan);
      if (badge) btn.appendChild(metaSpan);

      btn.addEventListener('click', () => {
        if (!Array.from(select.options).includes(opt)) return;
        if (isSourceSwitchLocked()) {
          if (typeof root.DeskLensApp?.closePopovers === 'function') {
            root.DeskLensApp.closePopovers();
          }
          UI.showToast(UI.t('record.lockSource'), 'error');
          return;
        }
        select.value = opt.value;
        select.dispatchEvent(new Event('change'));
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

  function getLiveSourceInfo() {
    if (state.currentDeviceType === 'synthetic' && state.syntheticSource) {
      const el = state.syntheticSource;
      const w = el.naturalWidth || el.videoWidth || el.width || state.sourceWidth || 0;
      const h = el.naturalHeight || el.videoHeight || el.height || state.sourceHeight || 0;
      return { element: el, width: w, height: h };
    }
    if ((state.currentDeviceType === 'webrtc' || state.currentDeviceType === 'display') && UI.elements.preview) {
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

  // Preview, geometry, stills and recording all read the same raw source.
  // The transport continues decoding underneath the single presentation canvas.
  function getActiveSourceInfo() {
    return frozenFrame || getLiveSourceInfo();
  }

  function freezeCameraIfReady() {
    if (!presenting || frozenFrame || !state.firstFrameReady) return;
    if (state.currentDeviceType !== 'webrtc' && state.currentDeviceType !== 'native') return;
    const { element, width, height } = getLiveSourceInfo();
    if (!element || !width || !height) return;
    if (state.currentDeviceType === 'webrtc') {
      if (element.srcObject !== state.stream || element.readyState < 2 || !element.videoWidth || !element.videoHeight) return;
    } else if (!element.naturalWidth || !element.naturalHeight) return;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.classList.add('stage-media');
    try {
      canvas.getContext('2d', { alpha: false }).drawImage(element, 0, 0, width, height);
    } catch (err) {
      UI.log(err.message, 'warn');
      return;
    }
    UI.elements.stageViewport.insertBefore(canvas, UI.elements.annotationCanvas);
    element.style.opacity = '0';
    frozenFrame = { element: canvas, width, height, liveElement: element };
  }

  function releaseFrozenFrame() {
    if (!frozenFrame) return;
    frozenFrame.liveElement.style.opacity = '';
    frozenFrame.element.remove();
    frozenFrame.element.width = frozenFrame.element.height = 0;
    frozenFrame = null;
  }

  function setViewMode(mode) {
    presenting = mode === 'clean';
    if (presenting) {
      freezeCameraIfReady();
    } else if (frozenFrame) {
      releaseFrozenFrame();
      root.AnnotationHandler?.resetForSource();
    }
    setFitMode(mode === 'normal' ? 'contain' : 'cover');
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
    if (frozenFrame) targets.push(frozenFrame.element);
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

  // AVFoundation indexes are valid only within a scan. Never use them as identity.
  let choice = null;
  let activeScan = null;
  let scanNumber = 0;
  let frameTimer;
  const normalizeLabel = (label) => (label || '').trim().replace(/\s+/g, ' ').replace(/[‘’]/g, "'").toLowerCase();
  const isDesk = (name) => /desk\s*view|桌面视角|桌上视角/i.test(name);

  function cameraOptions(browser, native) {
    const counts = (devices, name) => devices.filter(d => normalizeLabel(d.label) === name).length;
    const options = [];
    const hasDesk = [...browser, ...native].some(d => isDesk(d.label));
    function add(device, index, type) {
      const name = normalizeLabel(device.label);
      const web = type === 'webrtc';
      const duplicate = !name || counts(browser, name) > 1 || counts(native, name) > 1;
      const paired = !duplicate && counts(browser, name) && counts(native, name);
      const desk = isDesk(name);
      const phone = /iphone/i.test(name);
      const preferNative = phone || desk;
      if (paired && (web ? preferNative : !preferNative)) return;

      const opt = document.createElement('option');
      opt.value = web ? `webrtc:${device.deviceId}` : `native:${device.index}`;
      opt.dataset.type = type;
      opt.dataset.browserId = web ? device.deviceId : '';
      opt.dataset.label = device.label || UI.t('device.needAuth', { index: index + 1 });
      opt.textContent = opt.dataset.label;
      if (hasDesk && (desk || phone)) opt.dataset.badge = desk ? 'device.desk' : 'device.rear';
      // Duplicate native names have no persistent identifier. Require reselection after a scan.
      opt.dataset.key = !duplicate ? 'view:' + name
        : web && device.deviceId ? opt.value : `scan:${scanNumber}:${options.length}`;
      options.push(opt);
    }
    browser.forEach((d, i) => add(d, i, 'webrtc'));
    native.forEach((d, i) => add(d, i, 'native'));
    if (supportsDisplayMedia()) {
      const opt = document.createElement('option');
      opt.value = DISPLAY_OPTION_VALUE;
      opt.dataset.type = 'display';
      opt.dataset.browserId = '';
      opt.dataset.label = UI.t('device.screenWindow');
      opt.dataset.key = DISPLAY_OPTION_VALUE;
      opt.textContent = opt.dataset.label;
      options.push(opt);
    }
    return options;
  }

  function matchesChoice(opt, target = choice) {
    if (!target || !opt?.dataset) return false;
    if (target.browserId && opt.dataset.browserId) return target.browserId === opt.dataset.browserId;
    return target.key === opt.dataset.key;
  }

  function restoreSelectToChoice(targetChoice) {
    const select = UI.elements.deviceSelect;
    choice = targetChoice ? { ...targetChoice } : null;
    if (select) {
      const options = Array.from(select.options);
      select.selectedIndex = choice
        ? options.findIndex((opt) => matchesChoice(opt, choice))
        : -1;
    }
    updateResolutionSelectState();
    syncCameraUiChrome();
  }

  function selectSource() {
    const opt = UI.elements.deviceSelect?.selectedOptions?.[0];
    if (!opt?.value) return false;
    if (isSourceSwitchLocked()) {
      restoreSelectToChoice(activeChoice);
      UI.showToast(UI.t('record.lockSource'), 'error');
      return false;
    }
    const isDisplay = opt.dataset.type === 'display' || opt.value === DISPLAY_OPTION_VALUE;
    const isActiveSession = Boolean(state.currentDeviceType || state.connectionStatus === 'connecting');
    if (isDisplay && isActiveSession) {
      // Switching to Screen/Window while another source is live keeps current UI/choice intact
      // until getDisplayMedia succeeds; cancellation restores the active source seamlessly.
      return true;
    }
    const unchanged = choice && matchesChoice(opt);
    if (!isDisplay) {
      cancelPendingDisplayRequest();
    }
    choice = { ...opt.dataset };
    updateResolutionSelectState();
    syncCameraUiChrome();
    return !unchanged || !state.currentDeviceType;
  }

  function detectDevices(options = {}) {
    const generation = state.sessionGeneration;
    return enqueueTransition(async () => {
      if (generation !== state.sessionGeneration) return { deviceValues: [] };
      activeScan = createAbortControllerSafe();
      try {
        return await runScan(options, activeScan.signal);
      } finally {
        activeScan = null;
      }
    });
  }

  async function runScan(options, signal) {
    try {
      return await raceWithAbort(scanDevices(options, signal), signal);
    } catch (err) {
      if (!isAbortError(err)) throw err;
      return { deviceValues: [] };
    }
  }

  function renderDeviceList(list, devices, emptyKey, describe) {
    if (!list) return;
    list.innerHTML = '';
    const labels = devices.length ? devices.map(describe) : [UI.t(emptyKey)];
    for (const label of labels) {
      const li = document.createElement('li');
      li.textContent = label;
      list.appendChild(li);
    }
  }

  async function scanDevices({ silent = false, starting = false }, signal) {
    if (!silent) UI.log(UI.t('log.detecting'));
    try {
      let systemDevices = [];
      let browserDevices = [];
      try {
        const response = await fetch('/api/system-cameras');
        if (response.ok) systemDevices = (await response.json()).devices || [];
      } catch (err) {
        UI.log(UI.t('log.systemFetchFailed', { message: err.message }), 'warn');
      }
      if (signal.aborted) return;
      try {
        const all = await navigator.mediaDevices?.enumerateDevices?.();
        browserDevices = (all || []).filter(d => d.kind === 'videoinput');
      } catch (err) {
        UI.log(UI.t('status.detectError', { message: err.message }), 'warn');
      }
      if (signal.aborted) return;

      renderDeviceList(UI.elements.systemDevicesList, systemDevices, 'log.noSystemCameras',
        d => UI.t('device.systemIndex', { index: d.index, label: d.label }));
      renderDeviceList(UI.elements.browserDevicesList, browserDevices, 'log.noBrowserCameras',
        (d, i) => d.label || UI.t('log.browserCamera', { index: i + 1 }));

      // A one-shot selection of indistinguishable inputs is valid only against
      // the same list. A background refresh always invalidates that selection.
      const previous = state.lastScan;
      const signature = (browser, native) => JSON.stringify([
        browser.map(d => [d.deviceId, d.label]), native.map(d => [d.index, d.label]),
      ]);
      if (!starting || signature(browserDevices, systemDevices) !== signature(previous.browserDevices, previous.systemDevices)) {
        scanNumber++;
      }
      const select = UI.elements.deviceSelect;
      const options = cameraOptions(browserDevices, systemDevices);
      if (select) {
        select.innerHTML = '';
        options.forEach(opt => select.appendChild(opt));
        select.selectedIndex = choice
          ? options.findIndex((opt) => matchesChoice(opt, choice))
          : options.length ? pickPreferredCameraIndex(options) : -1;

        if (state.connectionStatus === 'idle') {
          if (!select.value) {
            const emptyKey = choice
              ? 'status.missingCamera'
              : supportsDisplayMedia()
                ? 'status.noDevicesOrDisplay'
                : 'status.noDevices';
            UI.setStatus(UI.t(emptyKey), 'warn');
          } else if (browserDevices.some(d => !d.label) && !choice) UI.setStatus(UI.t('status.unauthorized'));
          else UI.setStatus(UI.t('status.ready'));
        }
      }
      if (!silent) UI.log(UI.t('log.merged', { count: options.length }));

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
        deviceValues: options.map(o => o.dataset.key),
        deviceLabels: options.map(o => o.textContent),
        hasIphone,
        hasIphoneInSystem,
        hasIphoneInBrowser,
      };
    } catch (err) {
      if (UI.elements.deviceSelect) UI.elements.deviceSelect.selectedIndex = -1;
      UI.log(UI.t('status.detectError', { message: err.message }), 'error');
      return { deviceValues: [], deviceLabels: [], hasIphone: false };
    }
  }

  function updateResolutionSelectState() {
    if (!UI.elements.deviceSelect || !UI.elements.resolutionMode) return;
    const selectedOption = UI.elements.deviceSelect.selectedOptions[0];
    if (!state.currentDeviceType && !selectedOption?.value) {
      UI.elements.resolutionMode.disabled = false;
      UI.elements.resolutionMode.title = '';
      return;
    }
    const effectiveType = state.currentDeviceType || selectedOption?.dataset?.type;
    const isNative = effectiveType === 'native';
    const isDisplay = effectiveType === 'display';
    UI.elements.resolutionMode.disabled = isNative || isDisplay;
    UI.elements.resolutionMode.title = isNative
      ? UI.t('settings.resolutionNativeLocked')
      : isDisplay
        ? UI.t('settings.resolutionDisplayLocked')
        : '';
  }

  function pickPreferredCameraIndex(options) {
    let bestIndex = -1;
    let bestScore = Infinity;
    for (let i = 0; i < options.length; i++) {
      if (options[i].dataset?.type === 'display' || options[i].value === DISPLAY_OPTION_VALUE) continue;
      const text = options[i].textContent || '';
      let score = 99;
      if (isDesk(text)) score = -1;
      else if (/openaicam/i.test(text)) score = 0;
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

  function describeDisplayFailure(err) {
    const name = String(err?.name || '');
    const msg = String(err?.message || '');
    if (name === 'AbortError') {
      return UI.t('status.displayCancelled');
    }
    if (name === 'NotAllowedError') {
      if (/denied/i.test(msg) && !/cancel|dismiss|abort/i.test(msg)) {
        return UI.t('status.displayDenied');
      }
      return UI.t('status.displayCancelled');
    }
    if (name === 'NotSupportedError' || name === 'TypeError') {
      return UI.t('status.displayUnsupported');
    }
    return UI.t('status.displayFailed', { message: msg || name || 'Unknown error' });
  }

  function handleDisplayFailure(message, { hadActiveSource = false } = {}) {
    if (hadActiveSource && state.currentDeviceType) {
      reportLifecycleLease(
        state.connectionStatus === 'live' ? 'live' : 'connecting',
        state.currentDeviceType
      );
      restoreSelectToChoice(activeChoice);
      UI.log(message, 'warn');
      UI.showToast(message, 'error');
      return;
    }
    reportLifecycleLease('idle', 'display');
    setConnectionStatus('idle', { firstFrameReady: false });
    UI.setStatus(message, 'warn');
    UI.showToast(message, 'error');
    syncCameraUiChrome();
  }

  function startDisplaySource() {
    const hadActiveSource = Boolean(state.currentDeviceType);
    if (!supportsDisplayMedia()) {
      handleDisplayFailure(UI.t('status.displayUnsupported'), { hadActiveSource });
      return Promise.resolve();
    }

    if (!leaseClientId || !navigator.locks?.request) {
      handleDisplayFailure(UI.t('status.displayFailed', { message: 'Lifecycle lock unavailable' }), { hadActiveSource });
      return Promise.resolve();
    }

    // Cancel any previous pending display picker request without disrupting an active live source.
    cancelPendingDisplayRequest();
    const reqAbort = createAbortControllerSafe();
    activeDisplayRequest = reqAbort;

    // Start acquiring the lock now, without awaiting it in the user gesture.
    void reportLifecycleLease('reserving', 'display');

    // Must be called synchronously inside the user gesture stack with audio: false.
    let rawDisplayPromise;
    try {
      rawDisplayPromise = navigator.mediaDevices.getDisplayMedia(buildDisplayMediaOptions());
    } catch (err) {
      if (activeDisplayRequest === reqAbort) activeDisplayRequest = null;
      handleDisplayFailure(describeDisplayFailure(err), { hadActiveSource });
      return Promise.resolve();
    }

    return requestMedia(rawDisplayPromise, reqAbort.signal).then((stream) => {
      if (reqAbort.signal.aborted) return;
      if (isSourceSwitchLocked()) {
        cancelPendingDisplayRequest();
        if (!state.currentDeviceType) reportLifecycleLease('idle', 'display');
        return;
      }

      const tracks = typeof stream?.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
      const [track] = tracks;
      if (!track || track.readyState === 'ended') {
        cancelPendingDisplayRequest();
        handleDisplayFailure(UI.t('status.displayFailed', { message: 'No video track available' }), {
          hadActiveSource: Boolean(state.currentDeviceType),
        });
        return;
      }

      // An accepted picker also supersedes an earlier camera waiting for its ACK.
      if (state.connectionStatus === 'connecting') activeAbortController?.abort();
      return enqueueTransition(async () => {
        if (reqAbort.signal.aborted) return;
        if (isSourceSwitchLocked()) {
          cancelPendingDisplayRequest();
          if (!state.currentDeviceType) reportLifecycleLease('idle', 'display');
          return;
        }

        const gen = bumpGeneration({ keepDisplayRequest: true });
        activeAbortController = reqAbort;
        teardownActiveSession({ silent: true, preserveStatus: true, nextStatus: 'connecting', keepLease: true });
        if (reqAbort.signal.aborted) return;
        // Stop and source switches synchronously abort the candidate, even if the
        // server is still waiting for FFmpeg to exit. No late ACK can reattach it.
        const onCandidateEnded = () => {
          if (!reqAbort.signal.aborted) stop({ silent: true });
        };
        track.addEventListener('ended', onCandidateEnded);
        let leaseAck;
        try {
          leaseAck = await raceWithAbort(reportLifecycleLease('connecting', 'display'), reqAbort.signal);
        } finally {
          track.removeEventListener('ended', onCandidateEnded);
        }
        if (reqAbort.signal.aborted || gen !== state.sessionGeneration) return;
        if (!leaseAck.ok || track.readyState === 'ended' || isSourceSwitchLocked()) {
          handleSessionError(
            UI.t('status.displayFailed', { message: leaseAck.error || 'Display source unavailable' }),
            gen
          );
          return;
        }

        const settings = typeof track.getSettings === 'function' ? (track.getSettings() || {}) : {};
        const surface = normalizeDisplaySurface(settings.displaySurface);
        const surfaceLabel = getDisplaySurfaceLabel(surface);

        activeDisplayRequest = null;
        state.stream = stream;
        state.activeTrack = track;
        state.currentDeviceType = 'display';
        state.currentDeviceId = DISPLAY_OPTION_VALUE;
        state.displaySurface = surface;
        state.currentDeviceLabel = surfaceLabel;
        choice = {
          type: 'display',
          key: DISPLAY_OPTION_VALUE,
          browserId: '',
          label: UI.t('device.screenWindow'),
        };
        activeChoice = { ...choice };

        if (UI.elements.deviceSelect) {
          const displayIdx = Array.from(UI.elements.deviceSelect.options)
            .findIndex((o) => o.value === DISPLAY_OPTION_VALUE || o.dataset?.type === 'display');
          if (displayIdx >= 0) UI.elements.deviceSelect.selectedIndex = displayIdx;
        }

        updateResolutionSelectState();
        setConnectionStatus('connecting', { firstFrameReady: false });
        UI.setStatus(UI.t('status.displayConnecting', { label: surfaceLabel }));
        UI.log(`Display source: ${surface}`);

        frameTimer = setTimeout(() => {
          if (gen === state.sessionGeneration && state.connectionStatus === 'connecting') {
            handleSessionError(UI.t('status.noFrame', { label: state.currentDeviceLabel }), gen);
          }
        }, 15000);

        const onDisplayEnded = () => {
          if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
          if (!state.firstFrameReady) {
            handleSessionError(UI.t('status.noFrame', { label: state.currentDeviceLabel }), gen);
            return;
          }
          // Browser/OS Stop Sharing: gracefully finish & save active recording instead of aborting.
          root.RecordingHandler?.stop();
          const stoppedMessage = UI.t('status.displayStopped');
          UI.setStatus(stoppedMessage, 'normal');
          stop({ silent: true, preserveStatus: true, nextStatus: 'idle' });
        };

        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', onDisplayEnded);
          activeTrackCleanup = () => {
            if (typeof track.removeEventListener === 'function') {
              track.removeEventListener('ended', onDisplayEnded);
            }
          };
        }

        UI.elements.preview.srcObject = stream;
        UI.elements.preview.hidden = false;
        UI.elements.nativePreview.hidden = true;
        if (typeof UI.elements.preview.play === 'function') {
          try {
            const p = UI.elements.preview.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch (_) {}
        }

        const onFirstFrame = () => {
          if (gen !== state.sessionGeneration || state.activeTrack !== track || state.firstFrameReady) return;
          const w = UI.elements.preview.videoWidth || 0;
          const h = UI.elements.preview.videoHeight || 0;
          if (w <= 0 || h <= 0) return;

          state.sourceWidth = w;
          state.sourceHeight = h;
          updateActualResolution();
          // Display sources use software quality adjustments only (never hardware camera controls).
          renderAdjustmentPanels(null);
          setConnectionStatus('live', { firstFrameReady: true });
          reportLifecycleLease('live', 'display');
          applyViewTransform();
          UI.setStatus(UI.t('status.displayStarted', { label: state.currentDeviceLabel }), 'ok');
        };

        UI.elements.preview.onloadeddata = onFirstFrame;
        UI.elements.preview.onresize = () => {
          if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
          if (!state.firstFrameReady) {
            if (UI.elements.preview.readyState >= 2) onFirstFrame();
            return;
          }
          const nextW = UI.elements.preview.videoWidth || 0;
          const nextH = UI.elements.preview.videoHeight || 0;
          if (nextW > 0 && nextH > 0) {
            state.sourceWidth = nextW;
            state.sourceHeight = nextH;
          }
          updateActualResolution();
          applyViewTransform();
        };
        UI.elements.preview.onerror = () => {
          if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
          handleSessionError(UI.t('status.noFrame', { label: state.currentDeviceLabel }), gen);
        };
      });
    }).catch((err) => {
      if (reqAbort.signal.aborted) return;
      if (activeDisplayRequest !== reqAbort) {
        handleSessionError(describeDisplayFailure(err));
        return;
      }
      cancelPendingDisplayRequest();
      handleDisplayFailure(describeDisplayFailure(err), {
        hadActiveSource: Boolean(state.currentDeviceType),
      });
    });
  }

  function start() {
    if (isSourceSwitchLocked()) {
      restoreSelectToChoice(activeChoice);
      UI.showToast(UI.t('record.lockSource'), 'error');
      return Promise.resolve();
    }

    const select = UI.elements.deviceSelect;
    const initial = select?.selectedOptions?.[0];
    if (initial && (initial.value === DISPLAY_OPTION_VALUE || initial.dataset?.type === 'display')) {
      return startDisplaySource();
    }

    root.RecordingHandler?.stop();
    const gen = bumpGeneration();
    const abortController = createAbortControllerSafe();
    activeAbortController = abortController;

    return enqueueTransition(async () => {
      if (gen !== state.sessionGeneration) return;
      teardownActiveSession({ silent: true, preserveStatus: true, nextStatus: 'idle', keepLease: true });
      if (gen !== state.sessionGeneration) return;

      const currentSelect = UI.elements.deviceSelect;
      const currentInitial = currentSelect?.selectedOptions?.[0];
      // Resolve the transport and current index again immediately before opening.
      if (!currentInitial?.value || currentInitial.dataset.key) {
        setConnectionStatus('connecting');
        await runScan({ silent: true, starting: true }, abortController.signal);
        if (gen !== state.sessionGeneration) return;
      }
      const selectedOption = currentSelect?.selectedOptions?.[0];
      if (!selectedOption?.value) {
        reportLifecycleLease('idle', 'unknown');
        setConnectionStatus('idle');
        const message = UI.t(
          choice
            ? 'status.missingCamera'
            : supportsDisplayMedia()
              ? 'status.noDevicesOrDisplay'
              : 'status.noDevices'
        );
        UI.setStatus(message, 'warn');
        UI.showToast(message, 'error');
        return;
      }

      if (selectedOption.value === DISPLAY_OPTION_VALUE || selectedOption.dataset?.type === 'display') {
        reportLifecycleLease('idle', 'display');
        setConnectionStatus('idle');
        return;
      }

      choice = { ...selectedOption.dataset };
      activeChoice = { ...choice };
      if (choice.key?.startsWith('scan:')) scanNumber++;
      UI.log(`Camera: ${choice.type} (${choice.label})`);
      frameTimer = setTimeout(() => {
        if (gen === state.sessionGeneration && state.connectionStatus === 'connecting') {
          handleSessionError(UI.t('status.noFrame', { label: state.currentDeviceLabel }), gen);
        }
      }, 15000);
      const value = selectedOption.value;
      state.currentDeviceLabel = selectedOption.dataset.label || selectedOption.textContent || 'Unknown Camera';

      if (value.startsWith('webrtc:')) {
        state.currentDeviceType = 'webrtc';
        state.currentDeviceId = value.replace('webrtc:', '');
        await startWebRTC(state.currentDeviceId, gen, abortController.signal);
      } else if (value.startsWith('native:')) {
        reportLifecycleLease('idle', 'unknown');
        state.currentDeviceType = 'native';
        state.currentDeviceId = value.replace('native:', '');
        await startNativePreview(Number(state.currentDeviceId), gen, abortController.signal);
      }
    });
  }

  async function startWebRTC(deviceId, gen, signal) {
    if (gen !== state.sessionGeneration || signal.aborted) return;
    setConnectionStatus('connecting', { firstFrameReady: false });
    UI.setStatus(UI.t('status.webrtcConnecting', { label: state.currentDeviceLabel }));
    try {
      const leaseAck = await raceWithAbort(reportLifecycleLease('connecting', 'webrtc'), signal);
      if (gen !== state.sessionGeneration || signal.aborted) return;
      if (!leaseAck.ok) {
        throw new Error(leaseAck.error || 'Failed to reserve capture lifecycle lease');
      }
      const constraints = {
        video: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          ...getResolutionConstraints(),
        },
        audio: false,
      };

      const stream = await requestMedia(navigator.mediaDevices.getUserMedia(constraints), signal);

      if (gen !== state.sessionGeneration || signal.aborted) {
        stopMediaStreamTracks(stream);
        return;
      }

      const [track] = stream.getVideoTracks();
      if (!track) {
        stopMediaStreamTracks(stream);
        throw new Error('No video track available');
      }

      state.stream = stream;
      state.activeTrack = track;

      // Refresh device labels if previously unauthorized, without stopping or switching the live stream
      if (track.label) {
        state.currentDeviceLabel = track.label;
      }
      // Permission can reveal the identity of a previously anonymous browser input.
      const actualId = track.getSettings?.().deviceId;
      if (actualId && !deviceId) {
        choice = { key: 'view:' + normalizeLabel(track.label), browserId: actualId };
        activeChoice = { ...choice };
      }
      detectDevices({ silent: true }).catch(() => {});

      // Explicit disconnect handling (never silently switch cameras)
      const onTrackEnded = () => {
        if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
        handleUnexpectedDisconnect(UI.t('status.disconnected', { label: state.currentDeviceLabel }), gen);
      };
      track.addEventListener('ended', onTrackEnded);
      activeTrackCleanup = () => {
        if (typeof track.removeEventListener === 'function') {
          track.removeEventListener('ended', onTrackEnded);
        }
      };

      UI.elements.preview.srcObject = state.stream;
      UI.elements.preview.hidden = false;
      UI.elements.nativePreview.hidden = true;
      if (UI.elements.resolutionMode) UI.elements.resolutionMode.disabled = false;

      // Wait for loadeddata. Immediately after replacing srcObject the dimensions
      // and readyState may still describe the previous stream.
      const onFirstFrame = async () => {
        if (gen !== state.sessionGeneration || state.activeTrack !== track || state.firstFrameReady) return;
        if (UI.elements.preview.srcObject !== stream) return;
        const w = UI.elements.preview.videoWidth || 0;
        const h = UI.elements.preview.videoHeight || 0;
        if (w <= 0 || h <= 0) return;

        state.sourceWidth = w;
        state.sourceHeight = h;
        await applyPreferredHardwareDefaults(track);
        if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
        updateActualResolution();
        renderAdjustmentPanels(track);
        setConnectionStatus('live', { firstFrameReady: true });
        reportLifecycleLease('live', 'webrtc');
        applyViewTransform();
        UI.setStatus(UI.t('status.webrtcStarted', { label: state.currentDeviceLabel }), 'ok');
      };

      UI.elements.preview.onloadeddata = onFirstFrame;
      UI.elements.preview.onresize = () => {
        if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
        updateActualResolution();
        applyViewTransform();
      };
      UI.elements.preview.onerror = () => {
        if (gen !== state.sessionGeneration || state.activeTrack !== track) return;
        handleSessionError(UI.t('status.noFrame', { label: state.currentDeviceLabel }), gen);
      };
    } catch (err) {
      if (gen !== state.sessionGeneration || signal.aborted) return;
      UI.setStatus(UI.t('status.webrtcFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.webrtcFailed', { message: err.message }), 'error');
      teardownActiveSession({ silent: true, preserveStatus: true, nextStatus: 'error' });
    }
  }

  function enqueueNativeFrame(gen, frameBytes) {
    if (gen !== state.sessionGeneration || state.currentDeviceType !== 'native') return;
    if (state.nativeFrameLoading) {
      if (pendingNativeFrame) {
        state.nativeDroppedFrames += 1;
      }
      pendingNativeFrame = frameBytes;
      return;
    }
    displayNativeFrame(gen, frameBytes);
  }

  function displayNativeFrame(gen, frameBytes) {
    if (gen !== state.sessionGeneration || state.currentDeviceType !== 'native') return;
    if (!UI.elements.nativePreview) return;

    state.nativeFrameLoading = true;
    const blob = frameBytes instanceof Blob
      ? frameBytes
      : new Blob([frameBytes], { type: 'image/jpeg' });
    const nextUrl = URL.createObjectURL(blob);
    state.nativeInFlightUrl = nextUrl;

    const finishFrameAttempt = () => {
      state.nativeFrameLoading = false;
      if (gen !== state.sessionGeneration || state.currentDeviceType !== 'native') {
        pendingNativeFrame = null;
        return;
      }
      if (pendingNativeFrame) {
        const queued = pendingNativeFrame;
        pendingNativeFrame = null;
        displayNativeFrame(gen, queued);
      }
    };

    UI.elements.nativePreview.onload = () => {
      if (
        gen !== state.sessionGeneration
        || state.currentDeviceType !== 'native'
        || state.nativeInFlightUrl !== nextUrl
      ) {
        revokeUrlSafe(nextUrl);
        return;
      }

      const previousUrl = state.nativeObjectUrl;
      state.nativeObjectUrl = nextUrl;
      state.nativeInFlightUrl = '';
      if (previousUrl && previousUrl !== nextUrl) {
        revokeUrlSafe(previousUrl);
      }

      state.nativeFrameSeq += 1;
      const w = UI.elements.nativePreview.naturalWidth || 0;
      const h = UI.elements.nativePreview.naturalHeight || 0;
      if (w > 0 && h > 0) {
        const wasReady = state.firstFrameReady;
        const sizeChanged = state.sourceWidth !== w || state.sourceHeight !== h;
        state.sourceWidth = w;
        state.sourceHeight = h;

        if (!wasReady) {
          setConnectionStatus('live', { firstFrameReady: true });
          UI.setStatus(UI.t('status.nativeStarted', { label: state.currentDeviceLabel }), 'ok');
        }
        if (sizeChanged || !wasReady) {
          updateActualResolution();
          applyViewTransform();
        }
      }

      finishFrameAttempt();
    };

    UI.elements.nativePreview.onerror = () => {
      revokeUrlSafe(nextUrl);
      if (gen !== state.sessionGeneration || state.nativeInFlightUrl !== nextUrl) return;
      state.nativeInFlightUrl = '';
      finishFrameAttempt();
    };

    UI.elements.nativePreview.src = nextUrl;
  }

  function startNativePollFallback(gen, sessionId, signal) {
    if (gen !== state.sessionGeneration || signal.aborted) return;
    state.nativeTransportMode = 'poll-fallback';
    UI.log('Native frame stream unavailable; falling back to bounded /api/native-preview/frame polling', 'warn');

    let inFlight = false;
    const pollOnce = async () => {
      if (
        inFlight
        || gen !== state.sessionGeneration
        || signal.aborted
        || state.currentDeviceType !== 'native'
        || state.nativeSessionId !== sessionId
      ) {
        return;
      }
      inFlight = true;
      try {
        const res = await fetch(
          `/api/native-preview/frame?sessionId=${encodeURIComponent(sessionId)}&t=${Date.now()}`,
          { cache: 'no-store', signal }
        );
        if (gen !== state.sessionGeneration || signal.aborted) return;
        if (res.status === 404 || res.status === 410) {
          handleUnexpectedDisconnect(UI.t('status.disconnected', { label: state.currentDeviceLabel }), gen);
          return;
        }
        if (res.status === 425) return;
        if (!res.ok) {
          handleSessionError(UI.t('status.nativeFailed', { message: `HTTP ${res.status}` }), gen);
          return;
        }
        const blob = await res.blob();
        if (gen !== state.sessionGeneration || signal.aborted) return;
        enqueueNativeFrame(gen, blob);
      } catch (err) {
        if (gen !== state.sessionGeneration || signal.aborted || isAbortError(err)) return;
        handleSessionError(UI.t('status.nativeFailed', { message: err.message }), gen);
      } finally {
        inFlight = false;
      }
    };

    state.nativeRefreshTimer = setInterval(pollOnce, NATIVE_POLL_FALLBACK_INTERVAL_MS);
    pollOnce();
  }

  async function consumeNativeStream(gen, sessionId, streamUrl, signal) {
    if (gen !== state.sessionGeneration || signal.aborted) return;
    state.nativeTransportMode = 'stream';

    let reader = null;
    try {
      const res = await fetch(streamUrl, { cache: 'no-store', signal });
      if (gen !== state.sessionGeneration || signal.aborted) return;

      if (res.status === 404 || res.status === 410) {
        handleUnexpectedDisconnect(UI.t('status.disconnected', { label: state.currentDeviceLabel }), gen);
        return;
      }
      if (
        res.status === 405
        || res.status === 501
        || !res.body
        || typeof res.body.getReader !== 'function'
      ) {
        startNativePollFallback(gen, sessionId, signal);
        return;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const parser = createMultipartJpegParser();
      reader = res.body.getReader();

      while (true) {
        const result = await reader.read();
        if (gen !== state.sessionGeneration || signal.aborted) {
          try { await reader.cancel(); } catch (_) {}
          return;
        }
        if (result.done) {
          handleUnexpectedDisconnect(UI.t('status.disconnected', { label: state.currentDeviceLabel }), gen);
          return;
        }
        if (result.value && result.value.length > 0) {
          const frames = parser.push(result.value);
          if (frames.length > 0) {
            if (frames.length > 1) {
              state.nativeDroppedFrames += frames.length - 1;
            }
            enqueueNativeFrame(gen, frames[frames.length - 1]);
          }
        }
      }
    } catch (err) {
      if (reader) {
        try { await reader.cancel(); } catch (_) {}
      }
      if (gen !== state.sessionGeneration || signal.aborted || isAbortError(err)) return;
      handleSessionError(UI.t('status.nativeFailed', { message: err.message }), gen);
    }
  }

  async function startNativePreview(deviceIndex, gen, signal) {
    if (gen !== state.sessionGeneration || signal.aborted) return;
    setConnectionStatus('connecting', { firstFrameReady: false });
    UI.setStatus(UI.t('status.nativeConnecting', { label: state.currentDeviceLabel }));
    try {
      if (UI.elements.resolutionMode) UI.elements.resolutionMode.disabled = true;

      // Keep the response readable after cancellation to release a late session.
      const data = await raceWithAbort(
        fetch('/api/native-preview/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            deviceIndex,
            deviceLabel: state.currentDeviceLabel,
          }),
        }).then(async response => {
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || UI.t('error.nativeSession'));
          return result;
        }),
        signal,
        late => sendStopNativeSession(late?.sessionId)
      );

      if (gen !== state.sessionGeneration || signal.aborted) {
        if (data && data.sessionId) sendStopNativeSession(data.sessionId);
        return;
      }

      state.nativeSessionId = data.sessionId;
      state.nativeFrameSeq = 0;
      state.nativeDroppedFrames = 0;
      UI.elements.preview.hidden = true;
      UI.elements.nativePreview.hidden = false;

      // Render software quality panel (native ffmpeg does not expose WebRTC hardware capabilities)
      renderAdjustmentPanels(null);

      const streamUrl = data.streamUrl
        || `/api/native-preview/stream?sessionId=${encodeURIComponent(data.sessionId)}`;

      // Start bounded latest-frame push stream asynchronously (does not block serialized start completion)
      consumeNativeStream(gen, data.sessionId, streamUrl, signal);
    } catch (err) {
      if (gen !== state.sessionGeneration || signal.aborted || isAbortError(err)) return;
      UI.setStatus(UI.t('status.nativeFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.nativeFailed', { message: err.message }), 'error');
      teardownActiveSession({ silent: true, preserveStatus: true, nextStatus: 'error' });
    }
  }

  function handleUnexpectedDisconnect(message, expectedGen) {
    if (expectedGen !== undefined && expectedGen !== state.sessionGeneration) return;
    if (!state.firstFrameReady) {
      handleSessionError(UI.t('status.noFrame', { label: state.currentDeviceLabel }), expectedGen);
      return;
    }
    UI.setStatus(message, 'error');
    UI.showToast(message, 'error');
    stop({ silent: true, preserveStatus: true, nextStatus: 'disconnected' });
  }

  function handleSessionError(message, expectedGen) {
    if (expectedGen !== undefined && expectedGen !== state.sessionGeneration) return;
    UI.setStatus(message, 'error');
    UI.showToast(message, 'error');
    stop({ silent: true, preserveStatus: true, nextStatus: 'error' });
  }

  function teardownActiveSession({
    silent = false,
    preserveStatus = false,
    nextStatus = 'idle',
    useBeacon = false,
    keepLease = false,
  } = {}) {
    const prevDeviceType = state.currentDeviceType || leaseSourceType;
    releaseFrozenFrame();
    root.AnnotationHandler?.resetForSource();
    if (activeTrackCleanup) {
      try { activeTrackCleanup(); } catch (_) {}
      activeTrackCleanup = null;
    }

    if (state.stream) {
      stopMediaStreamTracks(state.stream);
    }
    state.stream = null;
    state.activeTrack = null;
    if (UI.elements.preview) {
      UI.elements.preview.onloadeddata = null;
      UI.elements.preview.onresize = null;
      UI.elements.preview.onerror = null;
      UI.elements.preview.srcObject = null;
      UI.elements.preview.hidden = true;
    }

    if (state.nativeRefreshTimer) {
      clearInterval(state.nativeRefreshTimer);
      state.nativeRefreshTimer = null;
    }
    pendingNativeFrame = null;
    state.nativeFrameLoading = false;
    state.nativeTransportMode = 'idle';
    if (state.nativeInFlightUrl) {
      revokeUrlSafe(state.nativeInFlightUrl);
      state.nativeInFlightUrl = '';
    }
    if (state.nativeObjectUrl) {
      revokeUrlSafe(state.nativeObjectUrl);
      state.nativeObjectUrl = '';
    }
    if (UI.elements.nativePreview) {
      UI.elements.nativePreview.onload = null;
      UI.elements.nativePreview.onerror = null;
      UI.elements.nativePreview.removeAttribute('src');
      UI.elements.nativePreview.hidden = true;
    }

    if (state.nativeSessionId) {
      const sessId = state.nativeSessionId;
      state.nativeSessionId = '';
      sendStopNativeSession(sessId, { useBeacon });
    }

    if (state.syntheticSource && state.syntheticSource.parentNode) {
      state.syntheticSource.remove();
    }
    state.syntheticSource = null;

    state.currentDeviceType = null;
    state.currentDeviceId = '';
    state.currentDeviceLabel = '';
    state.displaySurface = '';
    activeChoice = null;
    updateResolutionSelectState();
    state.sourceWidth = 0;
    state.sourceHeight = 0;
    state.lastQuality = { exposure: 'unknown', brightness: 0 };

    if (UI.elements.actualResolution) {
      UI.elements.actualResolution.textContent = UI.t('res.actual');
    }

    disableAdjustmentPanels();

    if (!keepLease) {
      // Retry any track whose previous stop did not actually end it.
      ownedTracks.forEach(stopOwnedTrack);
      reportLifecycleLease('idle', prevDeviceType);
    }

    if (!preserveStatus) {
      setConnectionStatus('idle', { firstFrameReady: false });
      if (!silent) UI.setStatus(UI.t('status.cameraClosed'), 'normal');
    } else {
      setConnectionStatus(nextStatus, { firstFrameReady: false });
    }
  }

  function stop({ silent = false, preserveStatus = false, nextStatus = 'idle' } = {}) {
    if (nextStatus === 'idle') root.RecordingHandler?.stop();
    else root.RecordingHandler?.interrupt();
    if (!silent) UI.log(UI.t('log.stopping'));
    bumpGeneration();

    teardownActiveSession({ silent, preserveStatus, nextStatus });
    return Promise.resolve();
  }

  // Synchronous unload cleanup for pagehide / beforeunload / tab refresh-close
  function stopForUnload() {
    root.RecordingHandler?.interrupt();
    if (!state.stream && !state.nativeSessionId && !state.currentDeviceType && !activeAbortController && !activeDisplayRequest && !leaseOwner) {
      root.AnnotationHandler?.resetForSource();
      return;
    }
    bumpGeneration();
    teardownActiveSession({ silent: true, preserveStatus: true, nextStatus: 'idle', useBeacon: true });
  }

  // Test/verification helper: attach a synthetic image/canvas fixture without touching any physical camera
  function mountSyntheticSource(sourceEl, { width, height, label = 'Synthetic Grid Fixture' } = {}) {
    root.RecordingHandler?.stop();
    bumpGeneration();
    teardownActiveSession({ silent: true, preserveStatus: true, nextStatus: 'idle' });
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
    if ((state.currentDeviceType === 'webrtc' || state.currentDeviceType === 'display') && state.activeTrack) {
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
          ? UI.t('res.actualValue', { width: w, height: h })
          : UI.t('res.reading');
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
    if (!state.currentDeviceType || !state.firstFrameReady || state.currentDeviceType === 'display') return;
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
  function drawSource(ctx, src, plan, layer) {
    const { sx, sy, sWidth, sHeight } = plan.sourceRect;
    ctx.filter = getEffectiveSoftwareFilterString();
    ctx.drawImage(src.element, sx, sy, sWidth, sHeight, 0, 0, sWidth, sHeight);
    ctx.filter = 'none';

    if (root.AnnotationHandler) {
      root.AnnotationHandler.drawOnCapture(ctx, {
        sourceWidth: src.width,
        sourceHeight: src.height,
        sourceRect: plan.sourceRect, layer,
      });
    }
  }

  function thumbnail(source) {
    const scale = Math.min(1, 160 / Math.max(source.width, source.height));
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(source.width * scale));
    small.height = Math.max(1, Math.round(source.height * scale));
    small.getContext('2d').drawImage(source, 0, 0, small.width, small.height);
    return small.toDataURL('image/jpeg', 0.68);
  }

  function createRecordingFrame() {
    const canvas = document.createElement('canvas');
    const layer = document.createElement('canvas');
    const initial = getViewTransform();
    canvas.width = initial.rotatedWidth;
    canvas.height = initial.rotatedHeight;
    const ctx = canvas.getContext('2d', { alpha: false });
    function draw() {
      const src = getActiveSourceInfo();
      if (!src.element || !src.width || !src.height) throw new Error(UI.t('error.cameraNotReady'));
      // Follow the visible view without selection handles, chrome or transient crop state.
      const plan = root.DeskLensGeometry.computeExportPlan(getViewTransform());
      const scale = Math.min(canvas.width / plan.outputWidth, canvas.height / plan.outputHeight);
      ctx.save();
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.scale(scale, scale);
      ctx.rotate(plan.rotationDeg * Math.PI / 180);
      ctx.translate(-plan.sourceRect.sWidth / 2, -plan.sourceRect.sHeight / 2);
      drawSource(ctx, src, plan, layer);
      ctx.restore();
    }
    return { canvas, draw };
  }

  function generateCaptureFrame() {
    const src = getActiveSourceInfo();
    if (!state.firstFrameReady || !src.element || src.width <= 0 || src.height <= 0) {
      throw new Error(UI.t('error.cameraNotReady'));
    }

    const transform = getViewTransform();
    const cropBox = root.AnnotationHandler ? root.AnnotationHandler.state.cropBox : null;
    const plan = root.DeskLensGeometry.computeExportPlan(transform, { cropBox });
    const { sWidth, sHeight } = plan.sourceRect;

    const canvas = UI.elements.scratchCanvas;
    canvas.width = sWidth;
    canvas.height = sHeight;
    const ctx = canvas.getContext('2d');

    drawSource(ctx, src, plan);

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
      thumbnail: thumbnail(finalCanvas),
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
      const crop = root.AnnotationHandler?.state.cropBox;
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

      const isDisplay = state.currentDeviceType === 'display';
      const captureQuality = {
        capture_mode: isDisplay
          ? 'display-media'
          : state.currentDeviceType === 'webrtc'
            ? 'webrtc-stream'
            : state.currentDeviceType === 'native'
              ? 'native-ffmpeg-preview'
              : 'synthetic',
        is_cropped: frame.isCropped,
        annotation_count: frame.annotationCount,
      };
      if (isDisplay) {
        captureQuality.display_surface = state.displaySurface || 'unknown';
      }

      const response = await fetch('/api/captures', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          imageData: frame.imageData,
          thumbnail: frame.thumbnail,
          width: frame.width,
          height: frame.height,
          deviceLabel: getMetadataDeviceLabel(),
          quality: captureQuality,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || UI.t('error.save'));

      if (root.RecentHandler) {
        root.RecentHandler.addRecentCapture(data);
      }

      if (frame.isCropped && crop && crop === root.AnnotationHandler.state.cropBox) {
        root.AnnotationHandler.clearCropSelection();
      }

      let copied = false;
      let copyError = null;
      try {
        await root.DeskLensClipboard.copyImageSource(frame.imageData);
        copied = true;
      } catch (err) {
        copyError = err;
      }

      if (copied) {
        UI.setStatus(UI.t('status.savedAndCopied', { path: data.imagePath }), 'ok');
        UI.showToast(UI.t('toast.copiedSaved'), 'success');
      } else {
        UI.setStatus(UI.t('status.savedCopyFailed', { path: data.imagePath }), 'warn');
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

      return {
        saved: true,
        copied,
        imagePath: data.imagePath,
        isCropped: frame.isCropped,
        copyError,
      };
    } catch (err) {
      UI.setStatus(UI.t('status.captureFailed', { message: err.message }), 'error');
      UI.showToast(UI.t('status.captureFailed', { message: err.message }), 'error');
      return {
        saved: false,
        copied: false,
        error: err,
      };
    } finally {
      syncCameraUiChrome();
    }
  }

  function refreshLocalizedUi() {
    if (UI.elements.deviceSelect) {
      Array.from(UI.elements.deviceSelect.options).forEach((opt) => {
        if (opt.value === DISPLAY_OPTION_VALUE || opt.dataset?.type === 'display') {
          const localized = UI.t('device.screenWindow');
          opt.dataset.label = localized;
          opt.textContent = localized;
        }
      });
    }
    if (state.currentDeviceType === 'display') {
      state.currentDeviceLabel = getDisplaySurfaceLabel(state.displaySurface);
    }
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
    DISPLAY_OPTION_VALUE,
    supportsDisplayMedia,
    buildDisplayMediaOptions,
    getMetadataDeviceLabel,
    isSourceSwitchLocked,
    detectDevices,
    selectSource,
    start,
    stop,
    stopForUnload,
    getClientLeaseId: () => leaseClientId,
    capture,
    generateCaptureFrame,
    createRecordingFrame,
    thumbnail,
    checkQualityLoop,
    updateResolutionSelectState,
    getViewTransform,
    applyViewTransform,
    setFitMode,
    setViewMode,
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
    createMultipartJpegParser,
  };
})(window);
