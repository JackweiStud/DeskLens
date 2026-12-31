const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const { createDeskLensApp, formatMjpegPart } = require('../src/server.cjs');

const repoRoot = path.resolve(__dirname, '..');
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0xff, 0xd9]);
const SAMPLE_JPEG_DATA_URL = `data:image/jpeg;base64,${SAMPLE_JPEG.toString('base64')}`;
const WEBM_HEADER = Buffer.from('1a45dfa39f428681014282847765626d', 'hex');
const WEBM_CLUSTER_CHUNK = Buffer.concat([WEBM_HEADER, Buffer.from('1f43b675ff00ff', 'hex')]);

function flushMicrotasks(turns = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    p = p.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return p;
}

async function waitForState(check, description, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(check(), 'Timed out waiting for ' + description);
}

function invokeBackend(requestHandler, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const isBinary = Buffer.isBuffer(body);
    let rawBody = null;
    if (body !== null && body !== undefined) {
      rawBody = isBinary
        ? body
        : typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : Buffer.from(JSON.stringify(body), 'utf8');
    }

    const req = rawBody ? Readable.from([rawBody]) : Readable.from([]);
    req.method = method;
    req.url = url;
    req.headers = {
      host: '127.0.0.1:8731',
      origin: 'http://127.0.0.1:8731',
      'sec-fetch-site': 'same-origin',
      ...headers,
    };
    if (rawBody) {
      req.headers['content-length'] = String(rawBody.length);
      if (!req.headers['content-type']) {
        req.headers['content-type'] = isBinary ? 'application/octet-stream' : 'application/json';
      }
    }
    req.socket = { remoteAddress: '127.0.0.1' };

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.writableEnded = false;
    res.destroyed = false;
    const chunks = [];

    res.writeHead = (status, hdrs = {}) => {
      res.statusCode = status;
      for (const [k, v] of Object.entries(hdrs)) {
        res.headers[k.toLowerCase()] = v;
      }
      return res;
    };
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      res.writableEnded = true;
      const buf = Buffer.concat(chunks);
      const raw = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch (_) {}
      resolve({ status: res.statusCode, headers: res.headers, buffer: buf, raw, json });
    };

    try {
      requestHandler(req, res);
    } catch (err) {
      reject(err);
    }
  });
}

// Synthetic canvas.captureStream-style display stream generator (no real desktop capture)
function createSimulatedDisplayStream({
  width = 1440,
  height = 900,
  displaySurface = 'window',
  rawLabel = 'iPhone 16 Pro Max - Confidential Window Title',
} = {}) {
  const listeners = new Map();
  let stopped = 0;
  let constraintsApplied = 0;
  const sourceCanvas = {
    width,
    height,
    captureStream() {
      const track = {
        kind: 'video',
        label: rawLabel,
        readyState: 'live',
        getSettings: () => ({ width: sourceCanvas.width, height: sourceCanvas.height, displaySurface }),
        getCapabilities: () => ({
          brightness: { min: 0, max: 100, step: 1 },
          exposureCompensation: { min: -2, max: 2, step: 0.5 },
          focusMode: ['continuous', 'manual'],
        }),
        applyConstraints: async () => {
          constraintsApplied += 1;
        },
        stop() {
          if (this.readyState !== 'ended') {
            this.readyState = 'ended';
          }
          stopped += 1;
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        triggerEnded() {
          this.readyState = 'ended';
          for (const fn of Array.from(listeners.get('ended') || [])) {
            fn();
          }
        },
        get listenerCount() {
          return listeners.get('ended')?.size || 0;
        },
        get stopCount() {
          return stopped;
        },
        get applyConstraintsCount() {
          return constraintsApplied;
        },
      };
      return {
        sourceCanvas,
        track,
        getTracks: () => [track],
        getVideoTracks: () => [track],
      };
    },
  };
  return sourceCanvas.captureStream();
}

function createFakeCameraStream({ label = 'Desk USB Camera', deviceId = 'usb-1', width = 1280, height = 720 } = {}) {
  const listeners = new Map();
  let stopCount = 0;
  const track = {
    kind: 'video',
    label,
    readyState: 'live',
    getSettings: () => ({ deviceId, width, height }),
    getCapabilities: () => ({}),
    applyConstraints: async () => {},
    stop() {
      this.readyState = 'ended';
      stopCount += 1;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    get stopCount() {
      return stopCount;
    },
  };
  return {
    track,
    getTracks: () => [track],
    getVideoTracks: () => [track],
  };
}

function createBrowserProfile() {
  const held = new Map();
  return {
    storage: new Map(),
    held,
    locks: {
      async request(name, { mode, ifAvailable }, run) {
        assert.equal(mode, 'exclusive');
        if (ifAvailable && held.has(name)) return run(null);
        while (held.has(name)) await held.get(name);
        let release;
        held.set(name, new Promise(resolve => { release = resolve; }));
        try { return await run({ name, mode }); }
        finally { held.delete(name); release(); }
      },
    },
  };
}

function createDisplayTestHarness({
  profile = createBrowserProfile(),
  sessionStorage,
  supportsDisplay = true,
  getDisplayMediaImpl,
  getUserMediaImpl,
  browserDevices = [],
  systemDevices = [],
  backend = null,
  customFetch = null,
  recorderBehavior = null,
} = {}) {
  function makeClassList() {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) { set.add(c); return true; }
        set.delete(c); return false;
      },
      contains: (c) => set.has(c),
    };
  }

  const drawCalls = [];
  function makeFakeCtx(target) {
    return {
      filter: 'none',
      strokeStyle: '#111111',
      fillStyle: '#111111',
      lineWidth: 2,
      lineCap: 'round',
      lineJoin: 'round',
      font: '24px sans-serif',
      globalCompositeOperation: 'source-over',
      save() {}, restore() {}, scale() {}, translate() {}, rotate() {},
      clearRect() { target.ink = []; },
      fillRect() {}, strokeRect() {}, beginPath() {},
      moveTo() {}, lineTo() {}, stroke() { target.ink.push(this.lineWidth); },
      fill() {}, arc() {}, ellipse() {},
      setLineDash() {}, fillText() {},
      drawImage(el, ...rest) {
        // Copy the frame tag at draw time, just as a canvas copies source pixels.
        if (el.frameTag !== undefined) target.frameTag = el.frameTag;
        drawCalls.push({ el, rest, target, filter: this.filter, tag: el.frameTag, ink: el.ink?.slice() });
      },
      getImageData: () => ({ data: new Uint8ClampedArray(16).fill(250) }), // bright pixels to test no overexposure warning on display
    };
  }

  const elementsById = new Map();
  function makeEl(id, tag = 'div') {
    const listeners = {};
    const el = {
      id,
      tagName: tag.toUpperCase(),
      style: { setProperty(k, v) { this[k] = v; } },
      dataset: {},
      attributes: {},
      hidden: false,
      disabled: false,
      title: '',
      value: '',
      textContent: '',
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(val) {
        this._innerHTML = String(val);
        if (val === '') {
          this.children = [];
          this.options = [];
        }
      },
      children: [],
      options: [],
      selectedIndex: -1,
      get selectedOptions() {
        return this.options[this.selectedIndex] ? [this.options[this.selectedIndex]] : [];
      },
      clientWidth: 1000,
      clientHeight: 600,
      offsetWidth: 1000,
      offsetHeight: 600,
      width: 1000,
      height: 600,
      videoWidth: 0,
      videoHeight: 0,
      naturalWidth: 0,
      naturalHeight: 0,
      currentTime: 0,
      readyState: 0,
      src: '',
      _srcObject: null,
      get srcObject() { return this._srcObject; },
      set srcObject(stream) {
        if (stream !== this._srcObject) {
          this._srcObject = stream;
          this.readyState = 0;
          this.videoWidth = this.videoHeight = 0;
        }
      },
      classList: makeClassList(),
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) {
        delete this.attributes[k];
        if (k === 'src') this.src = '';
      },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      removeEventListener(type, fn) {
        const arr = listeners[type];
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatchEvent(ev) {
        ev.preventDefault ||= () => {};
        ev.stopPropagation ||= () => {};
        (listeners[ev.type] || []).forEach((fn) => fn(ev));
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
          this.options.push(child);
        }
        return child;
      },
      insertBefore(child) { child.parentNode = this; this.children.unshift(child); return child; },
      before(node) { node.anchor = this; },
      after(node) { node.anchor = this; },
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
      },
      focus() {},
      matches() { return false; },
      contains() { return false; },
      play() { return Promise.resolve(); },
      querySelector(sel) {
        if (sel === 'input') return (this._mockInput ||= makeEl('', 'input'));
        if (sel === 'output') return (this._mockOutput ||= makeEl('', 'output'));
        if (sel === 'select') return (this._mockSelect ||= makeEl('', 'select'));
        return null;
      },
      querySelectorAll() { return []; },
      closest() { return null; },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight };
      },
      getContext() { return makeFakeCtx(this); },
      toDataURL() { return SAMPLE_JPEG_DATA_URL; },
    };
    if (id === 'deviceSelect') {
      Object.defineProperty(el, 'value', {
        get() { return this.selectedOptions[0]?.value || ''; },
        set(val) { this.selectedIndex = this.options.findIndex((o) => o.value === val); },
      });
    }
    if (id) elementsById.set(id, el);
    return el;
  }

  [
    'deviceSelect', 'deviceSelectorBtn', 'deviceTriggerLabel', 'deviceStatusPill',
    'devicePopover', 'devicePopoverList', 'iphoneNotDetectedHint', 'startCameraButton',
    'stopCameraButton', 'refreshDevicesButton', 'resolutionMode', 'actualResolution',
    'qualityHint', 'captureButton', 'fsCaptureButton', 'selectCopyButton', 'fsSelectCopyButton',
    'cleanCropButton', 'cleanModeButton', 'cleanModeBar', 'cleanAnnotateButton', 'cleanExitButton',
    'fullscreenToolbar', 'fullscreenToolbarDragHandle', 'fullscreenToggleBtn', 'fsExitFullscreenButton',
    'recordControls', 'recordButton', 'recordLabel', 'recordOptions', 'recordTime', 'recordMic',
    'recordPopover', 'micToggle', 'micStatus',
    'settingsButton', 'settingsPopover', 'previewWrap', 'stageViewport', 'preview', 'nativePreview',
    'penWidth', 'penWidthValue', 'textEditorContainer', 'textEditorInput', 'textConfirmBtn',
    'annotationCanvas', 'scratchCanvas', 'shutterFlash', 'standbyOverlay',
    'leftToolbar', 'leftToolbarDragHandle', 'toolbarToggleBtn', 'annotationToolbar',
    'undoButton', 'clearAnnotationsButton', 'colorPicker', 'customColorButton',
    'colorPickerPopover', 'cropActionToolbar', 'cropConfirmButton', 'cropCancelButton',
    'qualityButton', 'fsQualityButton', 'qualityPopover', 'cameraControls',
    'hardwareControlsWrapper', 'softwareControlsWrapper', 'controlsList', 'softwareControlsList',
    'unsupportedControlsHint', 'qualityResetButton', 'toastContainer', 'logsConsole',
    'recentStrip', 'recentList', 'recentEmptyHint', 'historyLoadMoreBtn', 'historyButton',
    'historyPopover', 'openFolderButton', 'settingsOpenFolderButton', 'saveFolderDisplay',
    'saveFolderSourceNote', 'changeSaveFolderButton', 'saveFolderEditor', 'saveFolderInput',
    'pickSaveFolderButton', 'resetSaveFolderButton', 'cancelSaveFolderButton',
    'applySaveFolderButton', 'saveFolderError', 'langEnBtn', 'langZhBtn',
    'systemDevicesList', 'browserDevicesList',
  ].forEach((id) => makeEl(id, id === 'deviceSelect' ? 'select' : 'div'));

  elementsById.get('textEditorContainer').hidden = true;
  const statusTextEl = makeEl('', 'span');
  elementsById.get('deviceStatusPill').querySelector = () => statusTextEl;

  const toasts = [];
  const { storage } = profile;
  const windowListeners = {};
  const documentListeners = {};
  const fetchCalls = [];
  const recorderInstances = [];
  let clockMs = 100;
  let activeRecorder = null;

  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime.startsWith('video/webm');
    }
    constructor(stream, options) {
      this.stream = stream;
      this.options = options;
      this.state = 'inactive';
      activeRecorder = this;
      recorderInstances.push(this);
    }
    start() {
      this.state = 'recording';
      if (recorderBehavior?.onStart) recorderBehavior.onStart(this);
    }
    emitChunk(buf = WEBM_CLUSTER_CHUNK) {
      this.ondataavailable?.({ data: new Blob([buf], { type: 'video/webm' }) });
    }
    stop() {
      this.state = 'inactive';
      if (recorderBehavior?.onStop) {
        recorderBehavior.onStop(this);
        return;
      }
      queueMicrotask(() => {
        this.emitChunk(Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xaa, 0xbb]));
        this.onstop?.();
      });
    }
  }

  const fakeDocument = {
    documentElement: { lang: 'en' },
    title: 'DeskLens',
    fullscreenElement: null,
    activeElement: null,
    body: { dataset: {}, classList: makeClassList() },
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => {
      const node = makeEl('', tag);
      if (tag === 'canvas') {
        node.captureStream = () => {
          const canvasTrack = {
            kind: 'video',
            readyState: 'live',
            contentHint: '',
            stop() { this.readyState = 'ended'; },
          };
          const tracks = [canvasTrack];
          return {
            canvas: node,
            getTracks: () => tracks,
            getVideoTracks: () => [canvasTrack],
            addTrack: (t) => tracks.push(t),
          };
        };
      }
      return node;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn); },
  };

  const deviceListState = { browser: browserDevices.slice(), system: systemDevices.slice() };
  const mediaDevices = {
    enumerateDevices: async () => deviceListState.browser.slice(),
    getUserMedia: getUserMediaImpl || (async () => { throw new Error('getUserMedia not mocked'); }),
    addEventListener() {},
  };
  if (supportsDisplay) {
    mediaDevices.getDisplayMedia = getDisplayMediaImpl || (async () => createSimulatedDisplayStream());
  }

  async function defaultFetch(url, opts = {}) {
    fetchCalls.push({ url, opts });
    if (customFetch) {
      const handled = await customFetch(url, opts);
      if (handled !== undefined) return handled;
    }
    if (!backend && url === '/api/lifecycle/lease') {
      return { ok: true, json: async () => ({ ok: true, ignored: false }) };
    }
    if (url === '/api/system-cameras') {
      return { ok: true, status: 200, json: async () => ({ devices: deviceListState.system.slice() }) };
    }
    if (backend) {
      const method = (opts.method || 'GET').toUpperCase();
      let payload = opts.body ?? null;
      if (payload instanceof Blob) {
        payload = Buffer.from(await payload.arrayBuffer());
      }
      const res = await invokeBackend(backend.requestHandler, {
        method,
        url,
        headers: opts.headers || {},
        body: payload,
      });
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        json: async () => res.json,
        blob: async () => new Blob([res.buffer]),
      };
    }
    return { ok: true, status: 200, json: async () => ({ items: [], hasMore: false, nextOffset: null }) };
  }

  const sandbox = {
    window: null,
    document: fakeDocument,
    sessionStorage,
    crypto: require('node:crypto'),
    navigator: {
      locks: profile.locks,
      language: 'en-US',
      mediaDevices,
      sendBeacon: () => true,
    },
    localStorage: {
      get length() { return storage.size; },
      key: i => [...storage.keys()][i] ?? null,
      removeItem: k => storage.delete(k),
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
    },
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    Blob,
    URL,
    AbortController,
    AbortSignal,
    MediaRecorder: FakeMediaRecorder,
    performance: { now: () => clockMs },
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    Event: class Event { constructor(type) { this.type = type; } },
    fetch: defaultFetch,
    confirm: () => true,
    setTimeout: (...args) => {
      const id = setTimeout(...args);
      if (id && typeof id.unref === 'function') id.unref();
      return id;
    },
    clearTimeout,
    setInterval: (...args) => {
      const id = setInterval(...args);
      if (id && typeof id.unref === 'function') id.unref();
      return id;
    },
    clearInterval,
    requestAnimationFrame: (fn) => fn(),
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Date,
    Error,
    Uint8Array,
    Uint8ClampedArray,
    Promise,
    addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
    dispatchEvent(ev) { (windowListeners[ev.type] || []).forEach((fn) => fn(ev)); },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const scripts = [
    'src/public/i18n.js',
    'src/public/geometry.js',
    'src/public/ui-logic.js',
    'src/public/clipboard.js',
    'src/public/capture-effects.js',
    'src/public/ui.js',
    'src/public/annotation-handler.js',
    'src/public/camera-handler.js',
    'src/public/recent-handler.js',
    'src/public/recording-handler.js',
    'src/public/app.js',
  ];

  const context = vm.createContext(sandbox);
  for (const rel of scripts) {
    vm.runInContext(fs.readFileSync(path.join(repoRoot, rel), 'utf8'), context, { filename: rel });
  }

  // Record toasts while preserving UI.showToast behavior
  const origShowToast = sandbox.UI.showToast;
  sandbox.UI.showToast = (msg, type, opts) => {
    toasts.push({ msg, type });
    return origShowToast(msg, type, opts);
  };
  sandbox.DeskLensClipboard.copyImageSource = async () => new Blob([SAMPLE_JPEG], { type: 'image/png' });

  const el = (id) => elementsById.get(id);
  async function boot() {
    sandbox.dispatchEvent(new sandbox.Event('DOMContentLoaded'));
    await flushMicrotasks();
  }
  async function click(target) {
    const node = typeof target === 'string' ? el(target) : target;
    node.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    await flushMicrotasks();
  }
  function deliverVideoFrame(width, height) {
    const video = el('preview');
    video.videoWidth = width;
    video.videoHeight = height;
    video.readyState = 4;
    if (typeof video.onloadeddata === 'function') video.onloadeddata();
  }
  function resizeVideoFrame(width, height) {
    const video = el('preview');
    video.videoWidth = width;
    video.videoHeight = height;
    if (typeof video.onresize === 'function') video.onresize();
  }

  return {
    sandbox,
    el,
    statusTextEl,
    toasts,
    storage,
    fetchCalls,
    drawCalls,
    deviceListState,
    recorderInstances,
    get activeRecorder() { return activeRecorder; },
    setClock(ms) { clockMs = ms; },
    boot,
    click,
    deliverVideoFrame,
    resizeVideoFrame,
  };
}

test('no-camera setup exposes bilingual Screen/Window option without auto-selecting or memorizing it, and unsupported browsers do not falsely claim support', async () => {
  // 1. Browser supporting getDisplayMedia, zero cameras
  const displayCalls = [];
  let syncGestureObserved = false;
  let insideGesture = false;
  const simStream = createSimulatedDisplayStream({ displaySurface: 'browser', width: 1280, height: 800 });

  const rt = createDisplayTestHarness({
    supportsDisplay: true,
    browserDevices: [],
    systemDevices: [],
    getDisplayMediaImpl: (opts) => {
      syncGestureObserved = insideGesture;
      displayCalls.push(opts);
      return Promise.resolve(simStream);
    },
  });
  await rt.boot();

  const select = rt.el('deviceSelect');
  const popoverList = rt.el('devicePopoverList');
  assert.deepEqual(select.options.map((o) => o.value), ['display:screen']);
  assert.equal(select.selectedIndex, -1, 'must never auto-select Screen / Window');
  assert.equal(popoverList.children.length, 1);
  assert.equal(popoverList.children[0].children[0].textContent, 'Screen / Window');
  assert.equal(rt.storage.size, 0, 'must not memorize screen selection');

  // Switch language to Chinese -> dropdown updates to 屏幕／窗口
  rt.sandbox.I18n.setLanguage('zh');
  assert.equal(popoverList.children[0].children[0].textContent, '屏幕／窗口');
  rt.sandbox.I18n.setLanguage('en');

  // Explicitly choose Screen / Window, then click Start -> getDisplayMedia called synchronously in user gesture
  await rt.click(popoverList.children[0]);
  assert.equal(select.value, 'display:screen');
  assert.equal(rt.el('resolutionMode').disabled, true);

  const fetchCountBeforeStart = rt.fetchCalls.length;
  insideGesture = true;
  rt.el('startCameraButton').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  insideGesture = false;
  await flushMicrotasks();

  assert.equal(syncGestureObserved, true, 'getDisplayMedia must be invoked synchronously inside the user gesture');
  assert.equal(
    rt.fetchCalls.filter((c) => c.url !== '/api/lifecycle/lease').length,
    fetchCountBeforeStart,
    'starting display source must not depend on camera rescan'
  );
  assert.equal(displayCalls.length, 1);
  assert.equal(displayCalls[0].audio, false);
  assert.equal(displayCalls[0].selfBrowserSurface, 'exclude');
  assert.equal(displayCalls[0].preferCurrentTab, false);
  assert.equal(displayCalls[0].video.displaySurface, 'window');
  assert.equal(displayCalls[0].monitorTypeSurfaces, 'include');

  // Before first frame -> connecting, capture/record still disabled
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'connecting');
  assert.equal(rt.sandbox.CameraHandler.state.firstFrameReady, false);
  assert.equal(rt.el('captureButton').disabled, true);
  assert.equal(rt.el('recordButton').disabled, true);

  // First frame arrives -> Live, shows actual type without leaking raw window title
  rt.deliverVideoFrame(1280, 800);
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(rt.sandbox.CameraHandler.state.firstFrameReady, true);
  assert.equal(rt.el('deviceTriggerLabel').textContent, 'Browser Tab');
  assert.doesNotMatch(rt.el('deviceTriggerLabel').textContent, /Confidential|iPhone/);
  assert.equal(simStream.track.applyConstraintsCount, 0, 'must not apply camera hardware defaults to display track');
  assert.equal(rt.el('hardwareControlsWrapper').hidden, true);
  assert.equal(rt.el('softwareControlsWrapper').hidden, false);

  // Chinese live label reflects actual surface type
  rt.sandbox.I18n.setLanguage('zh');
  assert.equal(rt.el('deviceTriggerLabel').textContent, '标签页');

  // Quality loop does not emit overexposure warnings for display sources
  const hintBeforeLoop = rt.el('qualityHint').textContent;
  rt.sandbox.CameraHandler.checkQualityLoop();
  assert.equal(rt.el('qualityHint').textContent, hintBeforeLoop);

  await rt.sandbox.CameraHandler.stop();
  assert.equal(simStream.track.stopCount, 1);

  // 2. Browser NOT supporting getDisplayMedia
  const unsupported = createDisplayTestHarness({ supportsDisplay: false, browserDevices: [], systemDevices: [] });
  await unsupported.boot();
  assert.equal(unsupported.sandbox.CameraHandler.supportsDisplayMedia(), false);
  assert.equal(unsupported.el('deviceSelect').options.length, 0, 'unsupported browser must not show Screen / Window option');
});

test('cancelling or denying getDisplayMedia preserves previous active camera; confirming releases old source and waits for new first frame', async () => {
  const camStream = createFakeCameraStream({ label: 'Desk USB Camera', deviceId: 'usb-1' });
  const displayStream = createSimulatedDisplayStream({
    displaySurface: 'monitor',
    width: 1920,
    height: 1080,
    rawLabel: 'iPhone Mirroring Monitor - Secret',
  });
  let attempt = 0;

  const rt = createDisplayTestHarness({
    supportsDisplay: true,
    browserDevices: [{ kind: 'videoinput', label: 'Desk USB Camera', deviceId: 'usb-1' }],
    getUserMediaImpl: async () => camStream,
    getDisplayMediaImpl: async () => {
      attempt += 1;
      if (attempt === 1) {
        const err = new Error('User cancelled screen picker');
        err.name = 'NotAllowedError';
        throw err;
      }
      if (attempt === 2) {
        const err = new Error('Permission denied by system');
        err.name = 'NotAllowedError';
        throw err;
      }
      return displayStream;
    },
  });
  await rt.boot();

  // Start camera first -> Live
  await rt.click('startCameraButton');
  rt.deliverVideoFrame(1280, 720);
  await waitForState(() => rt.sandbox.CameraHandler.state.connectionStatus === 'live', 'camera first-frame initialization');
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'webrtc');
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(rt.el('deviceTriggerLabel').textContent, 'Desk USB Camera');

  // Attempt 1 (Cancel): previous camera stays live, tracks untouched, selection restored
  const displayItem = () => rt.el('devicePopoverList').children.find((b) => b.dataset.value === 'display:screen');
  await rt.click(displayItem());
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'webrtc');
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(camStream.track.stopCount, 0);
  assert.equal(rt.el('deviceSelect').value, 'webrtc:usb-1');
  assert.equal(rt.el('deviceTriggerLabel').textContent, 'Desk USB Camera');
  assert.match(rt.toasts.at(-1).msg, /cancelled/i);

  // Attempt 2 (Denied): previous camera still preserved with concise denied notice
  await rt.click(displayItem());
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'webrtc');
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(camStream.track.stopCount, 0);
  assert.match(rt.toasts.at(-1).msg, /denied/i);

  // Attempt 3 (Success): old camera tracks stopped, transitions to connecting until display first frame arrives
  await rt.click(displayItem());
  assert.equal(camStream.track.stopCount, 1, 'old camera track must be released after display selection succeeds');
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'display');
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'connecting');
  assert.equal(rt.sandbox.CameraHandler.state.firstFrameReady, false);

  rt.deliverVideoFrame(1920, 1080);
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(rt.el('deviceTriggerLabel').textContent, 'Screen');
  assert.doesNotMatch(rt.el('deviceTriggerLabel').textContent, /iPhone|Secret/);

  // Background device refresh does not disrupt active display source
  rt.deviceListState.browser.push({ kind: 'videoinput', label: 'Extra Cam', deviceId: 'usb-2' });
  await rt.sandbox.CameraHandler.detectDevices({ silent: true });
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'display');
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(rt.el('deviceTriggerLabel').textContent, 'Screen');

  await rt.sandbox.CameraHandler.stop();
  assert.equal(displayStream.track.stopCount, 1);
});

test('rapid double start, late-resolving getDisplayMedia, Stop Sharing, and pagehide release all tracks and never auto-fallback to camera', async () => {
  const resolvers = [];
  const streams = [
    createSimulatedDisplayStream({ displaySurface: 'window', width: 1280, height: 720 }),
    createSimulatedDisplayStream({ displaySurface: 'monitor', width: 1600, height: 900 }),
    createSimulatedDisplayStream({ displaySurface: 'window', width: 1024, height: 768 }),
  ];
  let idx = 0;
  let gumCalls = 0;

  const rt = createDisplayTestHarness({
    supportsDisplay: true,
    browserDevices: [{ kind: 'videoinput', label: 'Built-in Camera', deviceId: 'cam-1' }],
    getUserMediaImpl: async () => {
      gumCalls += 1;
      return createFakeCameraStream();
    },
    getDisplayMediaImpl: () => new Promise((resolve) => {
      const s = streams[idx++];
      resolvers.push(() => resolve(s));
    }),
  });
  await rt.boot();

  const displayBtn = rt.el('devicePopoverList').children.find((b) => b.dataset.value === 'display:screen');
  await rt.click(displayBtn);

  // Rapid repeated start calls -> 1st request superseded by 2nd
  const p1 = rt.sandbox.CameraHandler.start();
  const p2 = rt.sandbox.CameraHandler.start();
  assert.equal(resolvers.length, 2);

  // 2nd resolves first -> becomes active connecting display
  resolvers[1]();
  await p2;
  await flushMicrotasks();
  rt.deliverVideoFrame(1600, 900);
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(rt.sandbox.CameraHandler.state.stream, streams[1]);

  // 1st resolves LATE -> must be immediately stopped without hijacking active stream
  resolvers[0]();
  await p1;
  await flushMicrotasks();
  assert.equal(streams[0].track.stopCount, 1, 'late-resolving superseded display stream must be released immediately');
  assert.equal(rt.sandbox.CameraHandler.state.stream, streams[1]);
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'live');

  // Stop Sharing (track ended) -> cleans up tracks & listeners, goes idle, never falls back to camera
  assert.equal(streams[1].track.listenerCount, 1);
  streams[1].track.triggerEnded();
  await flushMicrotasks();
  assert.equal(streams[1].track.stopCount, 1);
  assert.equal(streams[1].track.listenerCount, 0);
  assert.equal(rt.el('preview').srcObject, null);
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'idle');
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, null);
  assert.equal(gumCalls, 0, 'must never silently switch back to camera after sharing ends');

  // Pending request aborted on pagehide -> late resolve releases tracks cleanly
  const p3 = rt.sandbox.CameraHandler.start();
  assert.equal(resolvers.length, 3);
  rt.sandbox.dispatchEvent(new rt.sandbox.Event('pagehide'));
  resolvers[2]();
  await p3;
  await flushMicrotasks();
  assert.equal(streams[2].track.stopCount, 1, 'late display stream after pagehide must be stopped immediately');
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, null);
});

test('display resize updates geometry across normal/fullscreen/presentation modes and saves truthful non-iPhone metadata for full & cropped captures', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-v13-cap-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const backend = createDeskLensApp({
    env: {},
    configPath: path.join(workDir, 'settings.json'),
    defaultOutputDir: workDir,
    pickerSupported: false,
  });

  const displayStream = createSimulatedDisplayStream({
    displaySurface: 'window',
    width: 1600,
    height: 900,
    rawLabel: 'iPhone 16 Pro Docs - Window',
  });

  const rt = createDisplayTestHarness({
    supportsDisplay: true,
    backend,
    getDisplayMediaImpl: async () => displayStream,
  });
  await rt.boot();

  const displayBtn = rt.el('devicePopoverList').children.find((b) => b.dataset.value === 'display:screen');
  await rt.click(displayBtn);
  await rt.click('startCameraButton');
  rt.deliverVideoFrame(1600, 900);

  assert.equal(rt.sandbox.CameraHandler.state.sourceWidth, 1600);
  assert.equal(rt.sandbox.CameraHandler.state.sourceHeight, 900);
  assert.match(rt.el('actualResolution').textContent, /1600 × 900/);

  // Annotate + set crop box in normalized coordinates
  rt.sandbox.AnnotationHandler.state.shapes.push({
    type: 'rect',
    color: '#E11D48',
    start: { x: 0.1, y: 0.1 },
    end: { x: 0.4, y: 0.4 },
  });
  rt.sandbox.AnnotationHandler.state.cropBox = {
    start: { x: 0.25, y: 0.2 },
    end: { x: 0.75, y: 0.7 },
  };

  // Window resizes dynamically -> mapping & actual resolution update immediately
  rt.resizeVideoFrame(1200, 1000);
  assert.equal(rt.sandbox.CameraHandler.state.sourceWidth, 1200);
  assert.equal(rt.sandbox.CameraHandler.state.sourceHeight, 1000);
  assert.match(rt.el('actualResolution').textContent, /1200 × 1000/);

  const croppedExport = rt.sandbox.CameraHandler.generateCaptureFrame();
  assert.equal(croppedExport.isCropped, true);
  assert.equal(croppedExport.width, 600);
  assert.equal(croppedExport.height, 500);

  // Save cropped capture -> verify truthful metadata (never labeled iPhone or leaking raw title)
  const cropRes = await rt.sandbox.CameraHandler.capture();
  assert.equal(cropRes.saved, true);
  assert.match(cropRes.imagePath, /-window-\d{3}\.jpg$/);
  assert.doesNotMatch(cropRes.imagePath, /iphone/i);

  // Switch modes: fullscreen (cover) & presentation (cover) & back to normal (contain)
  rt.sandbox.DeskLensApp.enterFullscreenWorkMode();
  assert.equal(rt.sandbox.CameraHandler.state.fitMode, 'cover');
  rt.sandbox.CameraHandler.rotate90();
  const fsFrame = rt.sandbox.CameraHandler.generateCaptureFrame();
  assert.equal(fsFrame.exportPlan.rotationDeg, 90);
  assert.equal(fsFrame.exportPlan.fitMode, 'cover');

  rt.sandbox.DeskLensApp.setCleanMode(true);
  assert.equal(rt.sandbox.CameraHandler.state.fitMode, 'cover');
  rt.sandbox.DeskLensApp.setCleanMode(false);
  rt.sandbox.DeskLensApp.exitFullscreenWorkMode();
  rt.sandbox.CameraHandler.resetView();
  assert.equal(rt.sandbox.CameraHandler.state.fitMode, 'contain');

  // Full capture after clearing crop
  const fullRes = await rt.sandbox.CameraHandler.capture();
  assert.equal(fullRes.saved, true);
  assert.equal(fullRes.isCropped, false);

  const listed = backend.store.listCaptures({ limit: 10 });
  assert.equal(listed.items.length, 2);
  for (const item of listed.items) {
    assert.equal(item.meta.source, 'window');
    assert.equal(item.meta.device_label, 'Window');
    assert.equal(item.meta.quality.capture_mode, 'display-media');
    assert.equal(item.meta.quality.display_surface, 'window');
    assert.doesNotMatch(JSON.stringify(item.meta), /iPhone|Docs/i);
  }

  await rt.sandbox.CameraHandler.stop();
});

test('recording locks source switching, supports all 3 modes & EN/ZH, saves cleanly on active Stop Sharing, and keeps .part recovery on write failure', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-v13-rec-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const backend = createDeskLensApp({
    env: {},
    configPath: path.join(workDir, 'settings.json'),
    defaultOutputDir: workDir,
    now: () => new Date(2026, 11, 29, 14, 30, 0),
    pickerSupported: false,
  });

  const displayStream = createSimulatedDisplayStream({
    displaySurface: 'window',
    width: 1280,
    height: 720,
    rawLabel: 'iPhone Simulator - Demo App',
  });
  let gumCalls = 0;
  let gdmCalls = 0;

  const rt = createDisplayTestHarness({
    supportsDisplay: true,
    backend,
    browserDevices: [{ kind: 'videoinput', label: 'USB Camera', deviceId: 'usb-1' }],
    getUserMediaImpl: async () => {
      gumCalls += 1;
      return createFakeCameraStream();
    },
    getDisplayMediaImpl: async () => {
      gdmCalls += 1;
      return displayStream;
    },
  });
  await rt.boot();

  // Start display source
  const displayBtn = rt.el('devicePopoverList').children.find((b) => b.dataset.value === 'display:screen');
  await rt.click(displayBtn);
  await rt.click('startCameraButton');
  rt.deliverVideoFrame(1280, 720);
  assert.equal(gdmCalls, 1);

  // Start recording (default mic off -> no getUserMedia call for mic)
  await rt.click('recordButton');
  await waitForState(() => rt.el('recordControls').dataset.phase === 'recording', 'recording start acknowledgement');
  assert.equal(rt.el('recordControls').dataset.phase, 'recording');
  assert.equal(rt.sandbox.RecordingHandler.isActive(), true);
  assert.equal(rt.activeRecorder.options.videoBitsPerSecond, 1000000);
  assert.equal(rt.activeRecorder.stream.getVideoTracks()[0].contentHint, 'text');
  assert.equal(gumCalls, 0, 'microphone must stay off by default');
  assert.equal(rt.el('deviceSelect').disabled, true);
  assert.equal(rt.el('deviceSelectorBtn').classList.contains('is-locked'), true);

  // Emit an encoded WebM chunk with header + cluster while recording
  rt.activeRecorder.emitChunk(WEBM_CLUSTER_CHUNK);
  await flushMicrotasks();

  // Attempt 1: clicking deviceSelectorBtn during recording is blocked
  await rt.click('deviceSelectorBtn');
  assert.equal(rt.sandbox.DeskLensApp.getOpenPopover(), null);
  assert.match(rt.toasts.at(-1).msg, /Stop recording before switching/i);

  // Attempt 2: clicking camera option directly or dispatching change is blocked
  const camBtn = rt.el('devicePopoverList').children.find((b) => b.dataset.value === 'webrtc:usb-1');
  await rt.click(camBtn);
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'display');
  assert.equal(rt.el('recordControls').dataset.phase, 'recording');
  assert.equal(gumCalls, 0);

  // Attempt 3: direct CameraHandler.start() during recording is blocked
  rt.el('deviceSelect').value = 'webrtc:usb-1';
  await rt.sandbox.CameraHandler.start();
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, 'display');
  assert.equal(rt.el('deviceSelect').value, 'display:screen');
  assert.equal(gumCalls, 0);

  // Verify 3 modes + EN/ZH switching while recording display source
  rt.sandbox.DeskLensApp.enterFullscreenWorkMode();
  assert.equal(rt.el('recordControls').anchor, rt.el('fsSelectCopyButton'));
  rt.sandbox.DeskLensApp.setCleanMode(true);
  assert.equal(rt.el('recordControls').anchor, rt.el('cleanCropButton'));
  rt.sandbox.I18n.setLanguage('zh');
  assert.equal(rt.el('recordLabel').textContent, '停止录制');
  assert.equal(rt.el('deviceTriggerLabel').textContent, '窗口');
  rt.setClock(4600);

  // Active Stop Sharing (display track ended) -> must gracefully finish & save recording without dropping written chunks
  displayStream.track.triggerEnded();
  await waitForState(() => !rt.sandbox.RecordingHandler.isActive() && rt.sandbox.CameraHandler.state.connectionStatus === 'idle', 'source stop and durable recording finalization');

  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'idle');
  assert.equal(rt.sandbox.CameraHandler.state.currentDeviceType, null);
  assert.equal(rt.sandbox.RecordingHandler.isActive(), false);
  assert.equal(rt.el('recordControls').dataset.phase, 'idle');
  assert.equal(rt.el('deviceSelect').disabled, false);

  const items = backend.store.listCaptures({ limit: 10 }).items;
  assert.equal(items.length, 1, 'active Stop Sharing must publish the completed WebM recording');
  assert.equal(items[0].kind, 'video');
  assert.equal(items[0].meta.device_label, 'Window');
  assert.equal(items[0].meta.source_type, 'display');
  assert.equal(items[0].meta.display_surface, 'window');
  assert.equal(items[0].meta.microphone, false);
  assert.doesNotMatch(JSON.stringify(items[0].meta), /iPhone|Simulator/i);

  const dayDir = path.join(workDir, '2026-12-29');
  assert.ok(!fs.readdirSync(dayDir).some((f) => f.endsWith('.part')), 'completed save must not leave .part file');

  // Abnormal path: chunk upload fails during display recording -> aborts and retains .part recovery file
  const errWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-v13-rec-fail-'));
  t.after(() => fs.rmSync(errWorkDir, { recursive: true, force: true }));
  const errBackend = createDeskLensApp({
    env: {},
    configPath: path.join(errWorkDir, 'settings.json'),
    defaultOutputDir: errWorkDir,
    now: () => new Date(2026, 11, 29, 15, 0, 0),
    pickerSupported: false,
  });
  const errStream = createSimulatedDisplayStream({ displaySurface: 'monitor', width: 1280, height: 720 });
  let failNextChunk = false;
  const rtErr = createDisplayTestHarness({
    supportsDisplay: true,
    backend: errBackend,
    getDisplayMediaImpl: async () => errStream,
    customFetch: async (url) => {
      if (failNextChunk && String(url).includes('/chunk/1')) {
        return { ok: false, status: 500, json: async () => ({ error: 'Disk full' }) };
      }
      return undefined;
    },
  });
  await rtErr.boot();
  await rtErr.click(rtErr.el('devicePopoverList').children[0]);
  await rtErr.click('startCameraButton');
  rtErr.deliverVideoFrame(1280, 720);
  await rtErr.click('recordButton');
  await waitForState(() => rtErr.el('recordControls').dataset.phase === 'recording', 'failed-write fixture recording start');

  // Chunk 0 writes to disk, then Chunk 1 fails -> abort retains .part
  rtErr.activeRecorder.emitChunk(WEBM_CLUSTER_CHUNK);
  await flushMicrotasks();
  failNextChunk = true;
  rtErr.activeRecorder.emitChunk(Buffer.from([0x01, 0x02, 0x03]));
  await waitForState(() => !rtErr.sandbox.RecordingHandler.isActive(), 'failed write abort');

  assert.equal(rtErr.sandbox.RecordingHandler.isActive(), false);
  assert.equal(errBackend.store.listCaptures({ limit: 10 }).items.length, 0, 'failed write must not publish finished video');
  const errDayDir = path.join(errWorkDir, '2026-12-29');
  assert.ok(fs.readdirSync(errDayDir).some((f) => f.endsWith('.webm.part')), 'abnormal failure must retain .part recovery file');
  await rtErr.sandbox.CameraHandler.stop();
});

async function cameraFixture(options = {}) {
  const rt = createDisplayTestHarness({
    browserDevices: [{ kind: 'videoinput', label: 'Desk USB Camera', deviceId: 'usb-1' }],
    getUserMediaImpl: async () => createSimulatedDisplayStream({ rawLabel: 'Desk USB Camera' }),
    ...options,
  });
  await rt.boot();
  const { CameraHandler: camera, AnnotationHandler: ink, DeskLensApp: app } = rt.sandbox;
  const video = rt.el('preview');
  const pointer = (type, x = 200, y = 200, pointerId = 1) =>
    rt.el('annotationCanvas').dispatchEvent({ type: 'pointer' + type, pointerId, clientX: x, clientY: y });
  function stroke(tool = 'pen') {
    ink.selectTool(tool, { toggle: false });
    pointer('down');
    pointer('move', 600, 400);
    pointer('up', 600, 400);
  }
  function setWidth(width) {
    const slider = rt.el('penWidth');
    slider.value = String(width);
    slider.dispatchEvent({ type: 'input' });
  }
  async function firstFrame(tag = 'A') {
    video.frameTag = tag;
    rt.deliverVideoFrame(1280, 720);
    await waitForState(() => camera.state.firstFrameReady, 'first video frame ' + tag);
  }
  function assertReset() {
    assert.equal(ink.state.undoHistory.length, 0);
    ink.undo();
    assert.equal(ink.state.shapes.length, 0);
    assert.equal(ink.isGestureActive() || ink.isTextEditing() || ink.hasActiveCrop(), false);
    assert.equal(ink.state.dragStartPoint, null);
    assert.equal(ink.state.dragStartBox, null);
    assert.equal(ink.state.panLastClient, null);
    assert.equal(rt.el('cropActionToolbar').hidden, true);
    assert.deepEqual(rt.el('annotationCanvas').ink, []);
    assert.equal(rt.el('stageViewport').children.length, 0);
  }
  return { rt, camera, app, ink, video, pointer, stroke, setWidth, firstFrame, assertReset };
}

test('source-pixel pen width follows the original default, then stays per stroke across modes, undo and export', async () => {
  const { rt, camera, app, ink, stroke, pointer, setWidth, firstFrame } = await cameraFixture();
  await camera.start();
  await firstFrame();
  assert.equal(rt.el('penWidth').value, '4');
  stroke();
  setWidth(1);
  pointer('down');
  setWidth(12);
  pointer('move', 450, 350);
  pointer('up', 450, 350);
  app.enterFullscreenWorkMode();
  ink.setCurrentColor('#0066FF');
  stroke();
  app.setCleanMode(true);
  await rt.click('cleanAnnotateButton');
  assert.deepEqual(rt.el('annotationCanvas').ink, [4, 1, 12]);
  assert.equal(rt.el('penWidthValue').value, '12');
  ink.clearAll();
  ink.undo();
  camera.generateCaptureFrame();
  assert.deepEqual(rt.drawCalls.filter(c => c.target === rt.el('scratchCanvas')).at(-1).ink, [4, 1, 12]);
  ink.undo();
  assert.deepEqual(rt.el('annotationCanvas').ink, [4, 1]);
  app.setCleanMode(false);
  assert.equal(ink.state.currentColor, '#0066FF');
  assert.equal(ink.state.penWidth, 12);
  await camera.stop();
});

test('one recorder follows live, raw frozen and restored camera frames with matching ink, crop and filters', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-freeze-'));
  const backend = createDeskLensApp({ env: {}, configPath: path.join(dir, 'settings.json'),
    defaultOutputDir: dir, pickerSupported: false });
  const { rt, camera, app, video, stroke, pointer, setWidth, firstFrame, assertReset } =
    await cameraFixture({ backend, getUserMediaImpl: async () => createFakeCameraStream() });
  await camera.start();
  await firstFrame();
  const stream = video.srcObject;
  const brightness = rt.el('softwareControlsList').children[0].querySelector('input');
  brightness.value = '120';
  brightness.dispatchEvent({ type: 'input' });
  setWidth(2);
  stroke();
  await rt.sandbox.RecordingHandler.start();
  const recorder = rt.activeRecorder;
  const output = recorder.stream.canvas;
  recorder.emitChunk();
  app.enterFullscreenWorkMode();
  video.frameTag = 'A2';
  await waitForState(() => output.frameTag === 'A2', 'fullscreen video advancing');
  app.setCleanMode(true);
  const [still] = rt.el('stageViewport').children;
  assert.equal(still.frameTag, 'A2');
  assert.equal(rt.drawCalls.find(c => c.target === still).filter, 'none');
  assert.equal(rt.el('fsCaptureButton').anchor, rt.el('cleanCropButton'));
  video.frameTag = 'B';
  video.currentTime++;
  rt.resizeVideoFrame(800, 600);
  await rt.click('cleanAnnotateButton');
  assert.equal(rt.el('stageViewport').children.length, 1);
  assert.equal(camera.getViewTransform().sourceWidth, 1280);
  assert.equal(video.srcObject, stream);
  assert.equal(stream.track.stopCount, 0);
  setWidth(9);
  pointer('down');
  pointer('move', 350, 350);
  const recorded = () => rt.drawCalls.filter(c => c.target === output);
  await waitForState(() => recorded().at(-1)?.ink?.includes(9), 'in-progress ink on recording');
  assert.deepEqual(recorded().at(-1).ink, [2, 9]);
  assert.equal(recorded().at(-2).el, still);
  assert.equal(recorded().at(-2).tag, 'A2');
  pointer('up', 350, 350);
  camera.setZoom(2);
  camera.rotate90();
  camera.panBy(15, 25);
  const full = camera.generateCaptureFrame();
  assert.equal(full.exportPlan.rotationDeg, 90);
  stroke('crop');
  const saved = await camera.capture();
  assert.ok(saved.saved && saved.isCropped);
  const draws = rt.drawCalls.filter(c => c.target === rt.el('scratchCanvas'));
  for (const call of [draws.at(-4), draws.at(-2)]) {
    assert.equal(call.el, still);
    assert.equal(call.tag, 'A2');
    assert.equal(call.filter, still.style.filter);
    assert.match(call.filter, /brightness\(120%\)/);
  }
  assert.deepEqual(draws.at(-1).ink, [2, 9]);
  stroke('crop');
  pointer('down', 400, 300);
  app.setCleanMode(false);
  assertReset();
  assert.equal(still.width, 0);
  assert.equal(video.style.opacity, '');
  assert.equal(camera.getViewTransform().sourceWidth, 800);
  assert.equal(video.srcObject, stream);
  await waitForState(() => output.frameTag === 'B', 'same recorder resumed live video');
  assert.equal(rt.recorderInstances.length, 1);
  assert.equal(recorded().at(-1).el, video);
  assert.equal(rt.fetchCalls.filter(c => c.url === '/api/captures' && c.opts.method === 'POST').length, 1);
  await camera.stop();
  await waitForState(() => !rt.sandbox.RecordingHandler.isActive(), 'recording finish');
  assert.equal(backend.store.listCaptures({ limit: 10 }).items.length, 2);
  assert.equal(stream.track.stopCount, 1);
});

test('picker cancellation and scan preserve the frozen camera, switching clears ink and display stays live', async () => {
  let cancelled = true;
  const display = createSimulatedDisplayStream();
  const { rt, camera, app, video, ink, firstFrame, stroke, pointer, assertReset } = await cameraFixture({
    getDisplayMediaImpl: async () => {
      if (cancelled) throw Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
      return display;
    },
  });
  await camera.start();
  const oldFrame = video.onloadeddata;
  app.setCleanMode(true);
  assert.equal(rt.el('stageViewport').children.length, 0);
  assert.throws(() => camera.generateCaptureFrame());
  await firstFrame();
  const [still] = rt.el('stageViewport').children;
  stroke();
  stroke('crop');
  pointer('down', 400, 300);
  assert.equal(ink.state.dragHandle, 'MOVE');
  await camera.detectDevices();
  const chooseDisplay = () => rt.click(rt.el('devicePopoverList').children.find(b => b.dataset.value === 'display:screen'));
  await chooseDisplay();
  assert.equal(rt.el('stageViewport').children[0], still);
  assert.equal(ink.state.shapes.length, 1);
  assert.equal(ink.state.dragHandle, 'MOVE');
  cancelled = false;
  await chooseDisplay();
  assertReset();
  assert.equal(still.width, 0);
  await oldFrame();
  assert.equal(camera.state.firstFrameReady, false);
  await firstFrame('window A');
  video.frameTag = 'window B';
  camera.generateCaptureFrame();
  assert.equal(rt.el('scratchCanvas').frameTag, 'window B');
  stroke();
  app.setCleanMode(false);
  assert.equal(ink.state.shapes.length, 1);
  display.track.triggerEnded();
  await waitForState(() => camera.state.connectionStatus === 'idle', 'display stopped');
  assertReset();
});

test('20 camera cycles release snapshots, tracks, gestures and history on stop, ended, error and pagehide', async () => {
  const { rt, camera, app, video, ink, firstFrame, setWidth, stroke, pointer, assertReset } = await cameraFixture();
  setWidth(8);
  ink.setCurrentColor('#E11D48');
  for (let i = 0; i < 20; ++i) {
    await camera.start();
    await firstFrame(i);
    const { track } = video.srcObject;
    app.setCleanMode(true);
    const [first] = rt.el('stageViewport').children;
    assert.equal(first.frameTag, i);
    video.frameTag = i + 100;
    stroke();
    app.setCleanMode(false);
    assertReset();
    assert.equal(first.width, 0);
    assert.equal(track.stopCount, 0);
    app.setCleanMode(true);
    const [still] = rt.el('stageViewport').children;
    assert.equal(still.frameTag, i + 100);
    stroke();
    assert.equal(ink.state.shapes[0].width, 8);
    assert.equal(ink.state.shapes[0].color, '#E11D48');
    ink.selectTool(['pen', 'pan', 'crop', 'text'][i % 4], { toggle: false });
    pointer('down');
    rt.el('textEditorInput').value = 'stale';
    const late = video.onloadeddata;
    if (i % 4 === 0) await camera.stop();
    if (i % 4 === 1) track.triggerEnded();
    if (i % 4 === 2) video.onerror();
    if (i % 4 === 3) rt.sandbox.dispatchEvent({ type: 'pagehide' });
    await waitForState(() => !camera.state.currentDeviceType, 'source teardown ' + i);
    await late();
    pointer('up');
    assert.equal(rt.el('textEditorInput').value, '');
    rt.el('textConfirmBtn').dispatchEvent({ type: 'click' });
    assertReset();
    assert.equal(still.width, 0);
    assert.equal(track.stopCount, 1);
    assert.equal(track.listenerCount, 0);
    assert.equal(video.srcObject, null);
    app.setCleanMode(false);
  }
});

test('switching into Native during presentation freezes its first decoded frame and keeps MJPEG flowing until EOF', async () => {
  let transport;
  const body = new ReadableStream({ start(controller) { transport = controller; } });
  const { rt, camera, app, stroke, firstFrame, assertReset } = await cameraFixture({
    systemDevices: [{ index: 1, label: 'Native fixture' }],
    customFetch: async url => {
      if (url === '/api/native-preview/start') return { ok: true, json: async () => ({ sessionId: 'fixture' }) };
      if (url.startsWith('/api/native-preview/stream')) return { ok: true, body };
    },
  });
  const image = rt.el('nativePreview');
  async function deliver(tag, width) {
    transport.enqueue(formatMjpegPart(SAMPLE_JPEG));
    await waitForState(() => camera.state.nativeFrameLoading, 'MJPEG frame ' + tag);
    Object.assign(image, { naturalWidth: width, naturalHeight: 720, frameTag: tag });
    image.onload();
  }
  rt.el('deviceSelect').value = 'webrtc:usb-1';
  camera.selectSource();
  await camera.start();
  await firstFrame();
  app.setCleanMode(true);
  stroke();
  const [old] = rt.el('stageViewport').children;
  rt.el('deviceSelect').value = 'native:1';
  camera.selectSource();
  await camera.start();
  assertReset();
  assert.equal(old.width, 0);
  assert.equal(camera.state.firstFrameReady, false);
  await deliver('native A', 1280);
  const [still] = rt.el('stageViewport').children;
  assert.equal(still.frameTag, 'native A');
  await deliver('native B', 960);
  assert.equal(camera.state.nativeFrameSeq, 2);
  assert.equal(camera.getViewTransform().sourceWidth, 1280);
  camera.generateCaptureFrame();
  assert.equal(rt.el('scratchCanvas').frameTag, 'native A');
  app.setCleanMode(false);
  assert.equal(camera.getViewTransform().sourceWidth, 960);
  camera.generateCaptureFrame();
  assert.equal(rt.el('scratchCanvas').frameTag, 'native B');
  assert.equal(camera.state.nativeSessionId, 'fixture');
  app.setCleanMode(true);
  stroke();
  transport.close();
  await waitForState(() => camera.state.connectionStatus === 'disconnected', 'native EOF');
  assertReset();
  assert.equal(camera.state.nativeObjectUrl, '');
  assert.equal(rt.fetchCalls.filter(c => c.url === '/api/native-preview/stop').length, 1);
});

test('late save of a presentation crop cannot clear a new live selection', async () => {
  let acknowledge;
  const { rt, app, camera, ink, firstFrame, stroke } = await cameraFixture({
    customFetch: async (url, opts) => {
      if (url === '/api/captures' && opts.method === 'POST') {
        return new Promise(resolve => { acknowledge = resolve; });
      }
    },
  });
  await camera.start();
  await firstFrame();
  app.setCleanMode(true);
  stroke();
  stroke('crop');
  const saving = camera.capture();
  assert.equal(typeof acknowledge, 'function');
  app.setCleanMode(false);
  stroke('crop');
  const next = ink.state.cropBox;
  assert.ok(next);
  acknowledge({ ok: true, json: async () => ({ imagePath: 'fixture.jpg', imageUrl: '/captures/fixture.jpg' }) });
  assert.equal((await saving).saved, true);
  assert.equal(ink.state.cropBox, next);
  assert.equal(rt.el('cropActionToolbar').hidden, false);
  await camera.stop();
});

test('rapid geometry commits the pointerup endpoint, including no intermediate move, and skips zero-area history', async () => {
  const { camera, ink, pointer, firstFrame } = await cameraFixture();
  await camera.start();
  await firstFrame();
  for (const tool of ['rect', 'circle']) {
    const drag = (start, end, intermediate) => {
      ink.resetForSource();
      ink.selectTool(tool, { toggle: false });
      pointer('down', ...start);
      if (intermediate) pointer('move', ...intermediate);
      pointer('up', ...end);
      assert.equal(ink.state.shapes.length, 1, tool + ' commits one shape');
      assert.equal(ink.state.undoHistory.length, 1);
      return ink.state.shapes[0];
    };
    const a = [200, 200], b = [600, 400];
    const slow = drag(a, b, b);
    const fast = drag(a, b);
    assert.deepEqual(fast, slow, tool + ' must use the release point without a move');
    const partial = drag(a, b, [300, 250]);
    assert.deepEqual(partial, slow, tool + ' must not keep the stale last move');
    const reverse = drag(b, a);
    assert.deepEqual(reverse.start, slow.end);
    assert.deepEqual(reverse.end, slow.start);
    ink.resetForSource();
    pointer('down', ...a);
    pointer('up', ...a);
    assert.equal(ink.state.shapes.length, 0, 'same-point click is not a shape');
    assert.equal(ink.state.undoHistory.length, 0, 'same-point click is not undoable');
    pointer('down', ...a);
    pointer('move', ...b);
    pointer('cancel', ...b);
    pointer('up', ...b);
    assert.equal(ink.state.shapes.length, 0, 'cancelled gesture stays cancelled');
  }
  ink.selectTool('crop', { toggle: false });
  pointer('down', 200, 200);
  pointer('up', 600, 400);
  assert.ok(ink.state.cropBox, 'quick crop also receives final endpoint');
  ink.resetForSource();
  ink.selectTool('pen', { toggle: false });
  pointer('down', 200, 200);
  pointer('up', 200, 200);
  assert.equal(ink.state.shapes[0].points.length, 1, 'pen single tap remains meaningful');
  await camera.stop();
});
