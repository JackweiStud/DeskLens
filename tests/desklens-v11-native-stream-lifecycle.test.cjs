const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  DEFAULT_NATIVE_PREVIEW_FPS,
  NATIVE_PREVIEW_BOUNDARY,
  createNativePreviewManager,
  formatMjpegPart,
} = require('../src/server.cjs');

const repoRoot = path.resolve(__dirname, '..');

function makeSyntheticJpeg(tagByte, payloadLen = 8) {
  const body = Buffer.alloc(payloadLen, tagByte);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), body, Buffer.from([0xff, 0xd9])]);
}

function createFakeFfmpegProcess({ autoExitOnTerm = true } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.signals = [];
  proc.kill = (sig = 'SIGTERM') => {
    proc.signals.push(sig);
    proc.killed = true;
    if (autoExitOnTerm || sig === 'SIGKILL') {
      queueMicrotask(() => {
        proc.emit('exit', 0, sig);
        proc.emit('close', 0, sig);
      });
    }
    return true;
  };
  return proc;
}

function createFakeStreamResponse({ backpressure = false } = {}) {
  const res = new EventEmitter();
  res.headers = null;
  res.statusCode = null;
  res.chunks = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.backpressure = backpressure;
  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
  };
  res.write = (chunk) => {
    res.chunks.push(Buffer.from(chunk));
    return !res.backpressure;
  };
  res.end = (chunk) => {
    if (chunk) res.chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.emit('finish');
  };
  return res;
}

function flushMicrotasks(turns = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    p = p.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return p;
}

// ---------- Server-side Native Preview Manager tests ----------

test('native preview manager streams valid MJPEG frames at >=15fps budget and drops stale frames under backpressure', () => {
  assert.ok(DEFAULT_NATIVE_PREVIEW_FPS >= 15, `expected default fps >= 15, got ${DEFAULT_NATIVE_PREVIEW_FPS}`);

  const spawned = [];
  const manager = createNativePreviewManager({
    spawn(cmd, args) {
      const proc = createFakeFfmpegProcess();
      spawned.push({ cmd, args, proc });
      return proc;
    },
    idleTtlMs: 5000,
    disconnectGraceMs: 2000,
  });

  const session = manager.startSession({ deviceIndex: 1, deviceLabel: 'Desk iPhone Camera' });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'ffmpeg');
  assert.ok(spawned[0].args.includes(`fps=${DEFAULT_NATIVE_PREVIEW_FPS},scale=1280:-2`));

  const req = new EventEmitter();
  const res = createFakeStreamResponse({ backpressure: true });
  const sub = manager.attachStream(session.id, req, res);
  assert.ok(sub);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], new RegExp(`multipart/x-mixed-replace; boundary=${NATIVE_PREVIEW_BOUNDARY}`));

  // Emit 1st frame split across 2 chunks -> sent immediately, triggers backpressure
  const frame1 = makeSyntheticJpeg(0x11, 10);
  spawned[0].proc.stdout.emit('data', frame1.subarray(0, 5));
  assert.equal(res.chunks.length, 0);
  spawned[0].proc.stdout.emit('data', frame1.subarray(5));
  assert.equal(res.chunks.length, 1);
  assert.equal(sub.sentFrames, 1);
  assert.equal(sub.backpressured, true);

  // While backpressured, emit frames 2, 3, 4, 5 -> old frames dropped, only latest kept in 1-slot pending buffer
  const frame2 = makeSyntheticJpeg(0x22, 10);
  const frame3 = makeSyntheticJpeg(0x33, 10);
  const frame4 = makeSyntheticJpeg(0x44, 10);
  const frame5 = makeSyntheticJpeg(0x55, 12);
  spawned[0].proc.stdout.emit('data', frame2);
  spawned[0].proc.stdout.emit('data', frame3);
  spawned[0].proc.stdout.emit('data', frame4);
  spawned[0].proc.stdout.emit('data', frame5);

  assert.equal(res.chunks.length, 1, 'must not write while backpressured');
  assert.equal(sub.droppedFrames, 3, 'frames 2, 3, 4 should be dropped in favor of latest frame 5');
  assert.equal(sub.pendingFrame.frame.equals(frame5), true);

  // Drain -> flushes ONLY the latest frame (frame 5)
  res.backpressure = false;
  res.emit('drain');
  assert.equal(res.chunks.length, 2);
  assert.equal(sub.sentFrames, 2);
  assert.equal(sub.pendingFrame, null);

  const partText = res.chunks[1].toString('latin1');
  assert.match(partText, new RegExp(`--${NATIVE_PREVIEW_BOUNDARY}\\r\\nContent-Type: image/jpeg\\r\\nContent-Length: ${frame5.length}`));
  assert.ok(res.chunks[1].includes(frame5));

  manager.stopAll('test-end');
});

test('native preview manager enforces single owned session (no duplicate ffmpeg), ignores stale stop, and escalates stuck process to SIGKILL', async () => {
  const procs = [];
  const manager = createNativePreviewManager({
    spawn() {
      // First process ignores SIGTERM so we verify SIGKILL escalation
      const proc = createFakeFfmpegProcess({ autoExitOnTerm: procs.length > 0 });
      procs.push(proc);
      return proc;
    },
    killGraceMs: 25,
    idleTtlMs: 5000,
    disconnectGraceMs: 2000,
  });

  const s1 = manager.startSession({ deviceIndex: 0, deviceLabel: 'Cam A' });
  const req1 = new EventEmitter();
  const res1 = createFakeStreamResponse();
  manager.attachStream(s1.id, req1, res1);

  // Starting a second session stops & replaces the first session (no duplicate ffmpeg)
  const s2 = manager.startSession({ deviceIndex: 1, deviceLabel: 'Cam B' });
  assert.equal(manager.sessions.size, 1);
  assert.equal(manager.activeSessionId, s2.id);
  assert.equal(res1.writableEnded, true, 'replaced session subscriber must be closed');
  assert.deepEqual(procs[0].signals, ['SIGTERM']);

  // Stale stop for s1 must NOT affect s2
  assert.equal(manager.stopSession(s1.id), false);
  assert.equal(manager.getSession(s2.id), s2);
  assert.deepEqual(procs[1].signals, []);

  // Wait past killGraceMs so stuck proc 0 receives SIGKILL
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(procs[0].signals, ['SIGTERM', 'SIGKILL']);

  // Unexpected crash of s2 closes its subscribers and removes the session
  const req2 = new EventEmitter();
  const res2 = createFakeStreamResponse();
  manager.attachStream(s2.id, req2, res2);
  procs[1].emit('close', 1, null);
  assert.equal(manager.sessions.size, 0);
  assert.equal(res2.writableEnded, true);
});

test('native preview manager reaps idle sessions and post-disconnect sessions within bounded TTL', () => {
  let fakeNow = 10_000;
  const procs = [];
  const manager = createNativePreviewManager({
    spawn() {
      const proc = createFakeFfmpegProcess();
      procs.push(proc);
      return proc;
    },
    now: () => fakeNow,
    idleTtlMs: 1000,
    disconnectGraceMs: 300,
  });

  // Case 1: Session never attaches a stream -> reaped after idleTtlMs
  const s1 = manager.startSession({ deviceIndex: 0 });
  fakeNow += 600;
  assert.equal(manager.sweepIdleSessions(), 0);
  // /frame touch extends idle TTL
  assert.ok(manager.touchSession(s1.id));
  fakeNow += 600;
  assert.equal(manager.sweepIdleSessions(), 0);
  fakeNow += 500;
  assert.equal(manager.sweepIdleSessions(), 1);
  assert.equal(manager.sessions.size, 0);
  assert.deepEqual(procs[0].signals, ['SIGTERM']);

  // Case 2: Stream subscriber disconnects -> reaped after disconnectGraceMs
  const s2 = manager.startSession({ deviceIndex: 1 });
  const req = new EventEmitter();
  const res = createFakeStreamResponse();
  manager.attachStream(s2.id, req, res);

  // While subscriber is connected, even advancing past idleTtlMs keeps session alive
  fakeNow += 5000;
  assert.equal(manager.sweepIdleSessions(), 0);
  assert.equal(manager.sessions.size, 1);

  // Subscriber closes (e.g. tab closed without stop beacon)
  res.emit('close');
  fakeNow += 200;
  assert.equal(manager.sweepIdleSessions(), 0);
  fakeNow += 150;
  assert.equal(manager.sweepIdleSessions(), 1);
  assert.equal(manager.sessions.size, 0);
  assert.deepEqual(procs[1].signals, ['SIGTERM']);
});

// ---------- Client-side CameraHandler + app.js lifecycle harness ----------

function createClientRuntime({ fetchImpl, getUserMediaImpl, sendBeaconImpl } = {}) {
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
  function makeFakeCtx() {
    return {
      filter: 'none',
      save() {}, restore() {}, scale() {}, translate() {}, rotate() {},
      clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {},
      moveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() {}, ellipse() {},
      setLineDash() {}, fillText() {},
      drawImage(el, ...rest) {
        drawCalls.push({ el, src: el?.src || null, rest });
      },
      getImageData: () => ({ data: new Uint8ClampedArray(16).fill(140) }),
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
      value: '',
      textContent: '',
      innerHTML: '',
      children: [],
      options: [],
      selectedIndex: 0,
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
      readyState: 0,
      src: '',
      srcObject: null,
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
      dispatchEvent(ev) { (listeners[ev.type] || []).forEach((fn) => fn(ev)); },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
          this.options.push(child);
        }
        return child;
      },
      insertBefore(child) { child.parentNode = this; this.children.unshift(child); return child; },
      remove() {},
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
      getContext() { return makeFakeCtx(); },
      toDataURL() { return 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='; },
    };
    if (id === 'deviceSelect') {
      Object.defineProperty(el, 'value', {
        get() { return this.selectedOptions[0]?.value || ''; },
        set(value) { this.selectedIndex = this.options.findIndex(o => o.value === value); },
      });
    }
    if (id === 'deviceSelect' || id === 'devicePopoverList') {
      Object.defineProperty(el, 'innerHTML', {
        set() { this.children = []; this.options = []; },
      });
    }
    if (id) elementsById.set(id, el);
    return el;
  }

  [
    'deviceSelect', 'deviceSelectorBtn', 'deviceTriggerLabel', 'deviceStatusPill',
    'devicePopover', 'devicePopoverList', 'iphoneNotDetectedHint', 'startCameraButton',
    'stopCameraButton', 'refreshDevicesButton', 'resolutionMode', 'actualResolution',
    'qualityHint', 'captureButton', 'fsCaptureButton', 'selectCopyButton', 'cleanModeButton',
    'settingsButton', 'previewWrap', 'stageViewport', 'preview', 'nativePreview',
    'annotationCanvas', 'scratchCanvas', 'shutterFlash', 'standbyOverlay',
    'leftToolbar', 'leftToolbarDragHandle', 'toolbarToggleBtn', 'annotationToolbar',
    'undoButton', 'clearAnnotationsButton', 'colorPicker', 'customColorButton',
    'colorPickerPopover', 'cropActionToolbar', 'cropConfirmButton', 'cropCancelButton',
    'qualityButton', 'qualityPopover', 'cameraControls', 'hardwareControlsWrapper',
    'softwareControlsWrapper', 'controlsList', 'softwareControlsList',
    'unsupportedControlsHint', 'qualityResetButton', 'toastContainer', 'logsConsole',
  ].forEach((id) => makeEl(id, id === 'deviceSelect' ? 'select' : 'div'));

  const statusTextEl = makeEl('', 'span');
  elementsById.get('deviceStatusPill').querySelector = () => statusTextEl;

  let nextUrlId = 0;
  const createdUrls = [];
  const revokedUrls = [];
  const windowListeners = {};

  const fakeDocument = {
    documentElement: { lang: 'en' },
    title: 'DeskLens',
    body: { dataset: {}, classList: makeClassList() },
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => makeEl('', tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  const lifecycle = require('../src/lifecycle-gate.cjs').createLifecycleGate();
  const storage = new Map();
  const sandbox = {
    window: null,
    crypto: require('node:crypto'),
    document: fakeDocument,
    navigator: {
      locks: { request: async (name, options, run) => run({ name }) },
      language: 'en-US',
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: getUserMediaImpl || (async () => { throw new Error('getUserMedia not mocked'); }),
      },
      sendBeacon: sendBeaconImpl,
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    devicePixelRatio: 1,
    Blob,
    URL: {
      createObjectURL(blob) {
        const url = `blob:synthetic-${++nextUrlId}`;
        createdUrls.push({ url, blob });
        return url;
      },
      revokeObjectURL(url) {
        revokedUrls.push(url);
      },
    },
    AbortController,
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    Event: class Event { constructor(type) { this.type = type; } },
    fetch: async (url, init) => {
      if (url === '/api/lifecycle/lease') {
        const data = await lifecycle.updateClientLease(JSON.parse(init.body));
        return { ok: true, json: async () => data };
      }
      if (!fetchImpl) throw new Error('fetch not mocked');
      return fetchImpl(url, init);
    },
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
    'src/public/app.js',
  ];

  const context = vm.createContext(sandbox);
  for (const rel of scripts) {
    const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    vm.runInContext(code, context, { filename: rel });
  }

  function selectDeviceOption({ value, label, type }) {
    const select = elementsById.get('deviceSelect');
    const opt = makeEl('', 'option');
    opt.value = value;
    opt.textContent = label;
    opt.dataset.label = label;
    opt.dataset.type = type;
    select.options = [opt];
    select.selectedIndex = 0;
    select.value = value;
  }

  return {
    sandbox,
    elementsById,
    createdUrls,
    revokedUrls,
    drawCalls,
    windowListeners,
    selectDeviceOption,
  };
}

function createControllableStreamBody() {
  const queue = [];
  let waitingResolve = null;
  let closed = false;
  let cancelled = false;

  return {
    push(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (waitingResolve) {
        const res = waitingResolve;
        waitingResolve = null;
        res({ value: bytes, done: false });
      } else {
        queue.push({ value: bytes, done: false });
      }
    },
    end() {
      closed = true;
      if (waitingResolve) {
        const res = waitingResolve;
        waitingResolve = null;
        res({ value: undefined, done: true });
      } else {
        queue.push({ value: undefined, done: true });
      }
    },
    get cancelled() {
      return cancelled;
    },
    getReader() {
      return {
        read() {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          if (closed || cancelled) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { waitingResolve = resolve; });
        },
        cancel() {
          cancelled = true;
          if (waitingResolve) {
            const res = waitingResolve;
            waitingResolve = null;
            res({ value: undefined, done: true });
          }
          return Promise.resolve();
        },
      };
    },
  };
}

test('client multipart parser decodes valid JPEGs across 1-byte and multi-frame chunk splits', () => {
  const rt = createClientRuntime();
  const parser = rt.sandbox.CameraHandler.createMultipartJpegParser();

  const f1 = makeSyntheticJpeg(0xa1, 6);
  const f2 = makeSyntheticJpeg(0xb2, 9);
  const streamBytes = Buffer.concat([
    formatMjpegPart(f1, { seq: 1 }),
    formatMjpegPart(f2, { seq: 2 }),
  ]);

  // Feed 1 byte at a time
  const parsed = [];
  for (let i = 0; i < streamBytes.length; i++) {
    parsed.push(...parser.push(streamBytes.subarray(i, i + 1)));
  }

  assert.equal(parsed.length, 2);
  assert.deepEqual(Buffer.from(parsed[0]), f1);
  assert.deepEqual(Buffer.from(parsed[1]), f2);
});

test('native preview stream enters Live on first frame, drops backpressured frames, derives capture from displayed frame/geometry, and transitions explicitly on EOF', async () => {
  const streamBody = createControllableStreamBody();
  const stopCalls = [];

  const rt = createClientRuntime({
    fetchImpl: async (url, init = {}) => {
      if (url === '/api/native-preview/start') {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            sessionId: 'sess-native-1',
            deviceIndex: 1,
            deviceLabel: 'Desk iPhone',
            streamUrl: '/api/native-preview/stream?sessionId=sess-native-1',
          }),
        };
      }
      if (String(url).startsWith('/api/native-preview/stream')) {
        return {
          ok: true,
          status: 200,
          body: streamBody,
        };
      }
      if (url === '/api/native-preview/stop') {
        stopCalls.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ stopped: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
  });

  rt.selectDeviceOption({ value: 'native:1', label: 'Desk iPhone', type: 'native' });
  const { CameraHandler } = rt.sandbox;
  const nativeImg = rt.elementsById.get('nativePreview');

  await CameraHandler.start();
  await flushMicrotasks();

  // Before first frame finishes loading: connecting, capture disabled
  assert.equal(CameraHandler.state.connectionStatus, 'connecting');
  assert.equal(CameraHandler.state.firstFrameReady, false);
  assert.equal(CameraHandler.state.nativeTransportMode, 'stream');
  assert.equal(rt.elementsById.get('captureButton').disabled, true);

  // Push frame 1 -> starts loading into nativePreview
  const f1 = makeSyntheticJpeg(0x01, 16);
  streamBody.push(formatMjpegPart(f1, { seq: 1 }));
  await flushMicrotasks();
  assert.equal(CameraHandler.state.nativeFrameLoading, true);
  assert.equal(CameraHandler.state.firstFrameReady, false);

  // While frame 1 is still decoding, frames 2 & 3 arrive -> frame 2 dropped, frame 3 queued
  const f2 = makeSyntheticJpeg(0x02, 16);
  const f3 = makeSyntheticJpeg(0x03, 16);
  streamBody.push(formatMjpegPart(f2, { seq: 2 }));
  streamBody.push(formatMjpegPart(f3, { seq: 3 }));
  await flushMicrotasks();
  assert.equal(CameraHandler.state.nativeDroppedFrames, 1);

  // Complete frame 1 load -> enters Live, capture enabled, immediately begins loading queued frame 3
  nativeImg.naturalWidth = 1280;
  nativeImg.naturalHeight = 960;
  const url1 = nativeImg.src;
  nativeImg.onload();
  assert.equal(CameraHandler.state.connectionStatus, 'live');
  assert.equal(CameraHandler.state.firstFrameReady, true);
  assert.equal(CameraHandler.state.nativeFrameSeq, 1);
  assert.equal(rt.elementsById.get('captureButton').disabled, false);

  // Complete frame 3 load -> revokes frame 1 URL, displays frame 3
  const url3 = nativeImg.src;
  assert.notEqual(url3, url1);
  nativeImg.onload();
  assert.equal(CameraHandler.state.nativeFrameSeq, 2);
  assert.equal(CameraHandler.state.nativeObjectUrl, url3);
  assert.ok(rt.revokedUrls.includes(url1), 'previous frame object URL should be revoked after swap');

  // Preview and capture derive the exact same displayed frame element and geometry
  CameraHandler.rotate90();
  CameraHandler.setZoom(2);
  const viewTransform = CameraHandler.getViewTransform();
  assert.equal(viewTransform.sourceWidth, 1280);
  assert.equal(viewTransform.sourceHeight, 960);
  const capture = CameraHandler.generateCaptureFrame();
  assert.equal(capture.exportPlan.rotationDeg, 90);
  assert.equal(capture.width, capture.exportPlan.outputWidth);
  assert.equal(capture.height, capture.exportPlan.outputHeight);
  const nativeDraw = rt.drawCalls.find((c) => c.el === nativeImg);
  assert.ok(nativeDraw, 'capture must draw from the currently displayed nativePreview element');
  assert.equal(nativeDraw.src, url3);

  // Explicit disconnect on stream EOF (no silent camera switch!)
  streamBody.end();
  await flushMicrotasks();
  assert.equal(CameraHandler.state.connectionStatus, 'disconnected');
  assert.equal(CameraHandler.state.firstFrameReady, false);
  assert.equal(CameraHandler.state.currentDeviceType, null);
  assert.equal(rt.elementsById.get('captureButton').disabled, true);
  assert.deepEqual(stopCalls, [{ sessionId: 'sess-native-1' }]);
});

test('explicit fallback to /api/native-preview/frame only triggers when stream reader is unavailable and stops cleanly', async () => {
  const frameFetches = [];
  const rt = createClientRuntime({
    fetchImpl: async (url) => {
      if (url === '/api/native-preview/start') {
        return {
          ok: true,
          status: 201,
          json: async () => ({ sessionId: 'sess-fallback-1', deviceIndex: 2 }),
        };
      }
      if (String(url).startsWith('/api/native-preview/stream')) {
        return { ok: false, status: 501, body: null };
      }
      if (String(url).startsWith('/api/native-preview/frame')) {
        frameFetches.push(url);
        return {
          ok: true,
          status: 200,
          blob: async () => new Blob([makeSyntheticJpeg(0x77, 10)], { type: 'image/jpeg' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ stopped: true }) };
    },
  });

  rt.selectDeviceOption({ value: 'native:2', label: 'Fallback Cam', type: 'native' });
  const { CameraHandler } = rt.sandbox;
  const nativeImg = rt.elementsById.get('nativePreview');

  await CameraHandler.start();
  await flushMicrotasks();

  assert.equal(CameraHandler.state.nativeTransportMode, 'poll-fallback');
  assert.ok(frameFetches.length >= 1);
  assert.ok(CameraHandler.state.nativeRefreshTimer !== null);

  nativeImg.naturalWidth = 1280;
  nativeImg.naturalHeight = 720;
  nativeImg.onload();
  assert.equal(CameraHandler.state.connectionStatus, 'live');

  await CameraHandler.stop();
  assert.equal(CameraHandler.state.nativeRefreshTimer, null);
  assert.equal(CameraHandler.state.connectionStatus, 'idle');
});

test('generation cancellation stops late-resolving native start and WebRTC getUserMedia without leaks or stale callbacks', async () => {
  // 1. Late-resolving native /start after stop() must immediately stop the orphan server session
  let resolveNativeStart;
  const stopCalls = [];
  const rtNative = createClientRuntime({
    fetchImpl: (url, init = {}) => {
      if (url === '/api/native-preview/start') {
        return new Promise((resolve) => {
          resolveNativeStart = () => resolve({
            ok: true,
            status: 201,
            json: async () => ({ sessionId: 'orphan-sess-99', deviceIndex: 0 }),
          });
        });
      }
      if (url === '/api/native-preview/stop') {
        stopCalls.push(JSON.parse(init.body));
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ stopped: true }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    },
  });

  rtNative.selectDeviceOption({ value: 'native:0', label: 'Slow Cam', type: 'native' });
  const startPromise = rtNative.sandbox.CameraHandler.start();
  await flushMicrotasks(2);
  await rtNative.sandbox.CameraHandler.stop();
  await startPromise;

  // Now the stale /start resolves AFTER stop()
  resolveNativeStart();
  await flushMicrotasks();
  assert.deepEqual(stopCalls, [{ sessionId: 'orphan-sess-99' }]);
  assert.equal(rtNative.sandbox.CameraHandler.state.connectionStatus, 'idle');
  assert.equal(rtNative.sandbox.CameraHandler.state.nativeSessionId, '');

  // 2. Late-resolving WebRTC getUserMedia after stop() must stop all tracks immediately
  let resolveGum;
  let trackStopped = 0;
  const fakeTrack = {
    label: 'USB Camera',
    readyState: 'live',
    stop() { this.readyState = 'ended'; trackStopped += 1; },
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeStream = {
    getTracks: () => [fakeTrack],
    getVideoTracks: () => [fakeTrack],
  };

  const rtWebrtc = createClientRuntime({
    getUserMediaImpl: () => new Promise((resolve) => { resolveGum = () => resolve(fakeStream); }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ devices: [] }) }),
  });

  rtWebrtc.selectDeviceOption({ value: 'webrtc:cam-1', label: 'USB Camera', type: 'webrtc' });
  const gumStart = rtWebrtc.sandbox.CameraHandler.start();
  await flushMicrotasks(2);
  await rtWebrtc.sandbox.CameraHandler.stop();
  await gumStart;

  resolveGum();
  await flushMicrotasks();
  assert.equal(trackStopped, 1, 'late-resolving WebRTC stream tracks must be stopped immediately');
  assert.equal(rtWebrtc.sandbox.CameraHandler.state.connectionStatus, 'idle');
  assert.equal(rtWebrtc.sandbox.CameraHandler.state.stream, null);
});

test('WebRTC lifecycle stops tracks on stop/disconnect, ignores stale callbacks, and cleans up safely on pagehide', async () => {
  const trackListeners = {};
  let trackStopped = 0;
  const fakeTrack = {
    label: 'Desk USB Camera',
    readyState: 'live',
    stop() { this.readyState = 'ended'; trackStopped += 1; },
    getSettings: () => ({ width: 1920, height: 1080 }),
    getCapabilities: () => ({}),
    addEventListener(type, fn) { (trackListeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const arr = trackListeners[type];
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  const fakeStream = {
    getTracks: () => [fakeTrack],
    getVideoTracks: () => [fakeTrack],
  };

  const beacons = [];
  const rt = createClientRuntime({
    getUserMediaImpl: async () => fakeStream,
    sendBeaconImpl: (url, body) => {
      beacons.push({ url, body });
      return true;
    },
    fetchImpl: async (url) => {
      if (url === '/api/native-preview/start') {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            sessionId: 'sess-unload-1',
            deviceIndex: 0,
            streamUrl: '/api/native-preview/stream?sessionId=sess-unload-1',
          }),
        };
      }
      if (String(url).startsWith('/api/native-preview/stream')) {
        return { ok: true, status: 200, body: createControllableStreamBody() };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
  });

  // Wire app.js DOMContentLoaded listeners (including pagehide/beforeunload)
  rt.sandbox.dispatchEvent(new rt.sandbox.Event('DOMContentLoaded'));
  await flushMicrotasks();

  const { CameraHandler } = rt.sandbox;
  const videoEl = rt.elementsById.get('preview');
  rt.selectDeviceOption({ value: 'webrtc:usb-1', label: 'Desk USB Camera', type: 'webrtc' });

  await CameraHandler.start();
  assert.equal(CameraHandler.state.connectionStatus, 'connecting');
  assert.equal(CameraHandler.state.firstFrameReady, false);

  // First frame ready -> Live
  videoEl.videoWidth = 1920;
  videoEl.videoHeight = 1080;
  const savedOnLoadedData = videoEl.onloadeddata;
  await savedOnLoadedData();
  assert.equal(CameraHandler.state.connectionStatus, 'live');
  assert.equal(CameraHandler.state.firstFrameReady, true);

  // Track ended -> explicit disconnected (no silent switch to another source)
  (trackListeners.ended || []).slice().forEach((fn) => fn());
  await flushMicrotasks();
  assert.equal(CameraHandler.state.connectionStatus, 'disconnected');
  assert.equal(CameraHandler.state.currentDeviceType, null);
  assert.equal(trackStopped, 1);

  // Firing stale saved onloadeddata after stop/disconnect must NOT flip state back to live
  await savedOnLoadedData();
  assert.equal(CameraHandler.state.connectionStatus, 'disconnected');
  assert.equal(CameraHandler.state.firstFrameReady, false);

  // Start native session then trigger pagehide + beforeunload -> sends single beacon and stops cleanly
  rt.selectDeviceOption({ value: 'native:0', label: 'Desk iPhone', type: 'native' });
  await CameraHandler.start();
  assert.equal(CameraHandler.state.nativeSessionId, 'sess-unload-1');

  rt.sandbox.dispatchEvent(new rt.sandbox.Event('pagehide'));
  rt.sandbox.dispatchEvent(new rt.sandbox.Event('beforeunload'));
  assert.equal(beacons.length, 1, 'pagehide + beforeunload should sendBeacon stop exactly once');
  assert.equal(beacons[0].url, '/api/native-preview/stop');
  assert.equal(CameraHandler.state.nativeSessionId, '');
  assert.equal(CameraHandler.state.connectionStatus, 'idle');
});

test('serialized device transitions stop prior session before starting next and surface explicit errors without silent fallback', async () => {
  const events = [];
  let startCount = 0;

  const rt = createClientRuntime({
    fetchImpl: async (url, init = {}) => {
      if (url === '/api/native-preview/start') {
        const body = JSON.parse(init.body);
        startCount += 1;
        events.push(`start:${body.deviceIndex}`);
        if (body.deviceIndex === 9) {
          return { ok: false, status: 500, json: async () => ({ error: 'Camera busy' }) };
        }
        return {
          ok: true,
          status: 201,
          json: async () => ({
            sessionId: `sess-${body.deviceIndex}-${startCount}`,
            deviceIndex: body.deviceIndex,
            streamUrl: `/api/native-preview/stream?sessionId=sess-${body.deviceIndex}-${startCount}`,
          }),
        };
      }
      if (String(url).startsWith('/api/native-preview/stream')) {
        return { ok: true, status: 200, body: createControllableStreamBody() };
      }
      if (url === '/api/native-preview/stop') {
        const body = JSON.parse(init.body);
        events.push(`stop:${body.sessionId}`);
        return { ok: true, status: 200, json: async () => ({ stopped: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
  });

  const { CameraHandler } = rt.sandbox;

  // Start native:0 then switch to native:1 -> session 0 stopped before session 1 starts
  rt.selectDeviceOption({ value: 'native:0', label: 'Cam 0', type: 'native' });
  await CameraHandler.start();
  const firstSessionId = CameraHandler.state.nativeSessionId;
  assert.equal(firstSessionId, 'sess-0-1');

  rt.selectDeviceOption({ value: 'native:1', label: 'Cam 1', type: 'native' });
  await CameraHandler.start();
  assert.equal(CameraHandler.state.nativeSessionId, 'sess-1-2');
  assert.deepEqual(events, ['start:0', 'stop:sess-0-1', 'start:1']);

  // Switching to failing device 9 transitions explicitly to 'error' (never falls back silently to Cam 1)
  rt.selectDeviceOption({ value: 'native:9', label: 'Broken Cam', type: 'native' });
  await CameraHandler.start();
  assert.equal(CameraHandler.state.connectionStatus, 'error');
  assert.equal(CameraHandler.state.firstFrameReady, false);
  assert.equal(CameraHandler.state.currentDeviceType, null);
  assert.equal(CameraHandler.state.nativeSessionId, '');
});

async function cameraPage() {
  const devices = { native: [], browser: [] };
  const starts = [];
  const stream = createControllableStreamBody();
  const rt = createClientRuntime({
    fetchImpl: async (url, init) => {
      if (url === '/api/system-cameras') return { ok: true, json: () => ({ devices: devices.native }) };
      if (url === '/api/native-preview/start') {
        starts.push(JSON.parse(init.body).deviceIndex);
        return { ok: true, json: () => ({ sessionId: 'paper' }) };
      }
      return { ok: true, status: 200, body: stream };
    },
    getUserMediaImpl: async ({ video }) => {
      starts.push(video.deviceId.exact);
      const track = { readyState: 'live', stop() { this.readyState = 'ended'; }, addEventListener() {}, getSettings: () => ({ deviceId: video.deviceId.exact }) };
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    },
  });
  const { sandbox } = rt;
  const media = sandbox.navigator.mediaDevices;
  media.enumerateDevices = async () => devices.browser;
  media.addEventListener = (event, fn) => { media[event] = fn; };
  const el = id => rt.elementsById.get(id);
  const click = async target => {
    (typeof target === 'string' ? el(target) : target).dispatchEvent({ type: 'click', stopPropagation() {} });
    await flushMicrotasks();
  };
  sandbox.dispatchEvent(new sandbox.Event('DOMContentLoaded'));
  await flushMicrotasks();
  return { sandbox, devices, media, starts, stream, el, click, select: el('deviceSelect'), camera: sandbox.CameraHandler };
}

const browserCam = (label, deviceId) => ({ kind: 'videoinput', label, deviceId });

test('Start discovers both iPhone views, prefers Desk View, and keeps live view through menu refresh', async () => {
  const { devices, click, starts, select, el, stream, camera, sandbox } = await cameraPage();
  await click('startCameraButton');
  assert.match(el('qualityHint').textContent, /Connect a camera/);
  devices.native = [{ label: 'iPhone Camera', index: 0 }, { label: 'iPhone Desk View Camera', index: 1 }];
  devices.browser = [browserCam('iPhone Camera', 'phone')];
  await click('startCameraButton');
  assert.deepEqual(starts, [1]);
  assert.deepEqual(select.options.map(o => o.value), ['native:0', 'native:1']);
  assert.equal(el('resolutionMode').disabled, true);
  assert.match(el('devicePopoverList').children[1].children[1].textContent, /Recommended/);
  stream.push(formatMjpegPart(makeSyntheticJpeg(1, 16), { seq: 1 }));
  await flushMicrotasks();
  const img = el('nativePreview');
  img.naturalWidth = 1024;
  img.naturalHeight = 768;
  img.onload();
  sandbox.I18n.setLanguage('zh');
  assert.match(el('actualResolution').textContent, /实际分辨率.*1024 × 768/);
  assert.match(el('devicePopoverList').children[1].children[1].textContent, /推荐/);
  devices.native = [];
  devices.browser = [];
  await click('deviceSelectorBtn');
  await click('refreshDevicesButton');
  assert.equal(select.options.length, 0);
  assert.equal(camera.state.connectionStatus, 'live');
  assert.equal(el('deviceTriggerLabel').textContent, 'iPhone Desk View Camera');
  assert.equal(el('resolutionMode').disabled, true);
  assert.deepEqual(starts, [1]);
  await click('stopCameraButton');
  assert.match(el('actualResolution').textContent, /实际分辨率.*--/);
});

test('explicit ordinary view follows new native index and never opens its replacement', async () => {
  const { devices, media, click, starts, el, select } = await cameraPage();
  media.enumerateDevices = async () => { throw new Error('denied'); };
  devices.native = [{ label: 'iPhone Camera', index: 0 }, { label: 'iPhone Desk View Camera', index: 1 }];
  await click('refreshDevicesButton');
  await click(el('devicePopoverList').children[0]);
  devices.native = [{ label: 'iPhone Desk View Camera', index: 0 }, { label: 'iPhone Camera', index: 2 }];
  await click('startCameraButton');
  assert.deepEqual(starts, [2]);
  await click('stopCameraButton');
  devices.native = [{ label: 'Other Camera', index: 2 }];
  await click('startCameraButton');
  assert.deepEqual(starts, [2]);
  assert.equal(select.value, '');
  assert.match(el('qualityHint').textContent, /unavailable/);
});

test('exact unique labels only, preserving ambiguous names, browser priority and browser-only startup', async () => {
  const { devices, click, starts, select, el } = await cameraPage();
  devices.native = ["Jack’s  iPhone Camera", 'USB Camera', 'USB', 'Twin', 'Twin'].map((label, index) => ({ label, index }));
  devices.browser = [browserCam(" Jack's iPhone Camera ", 'p'), browserCam('USB Camera', 'usb'), browserCam('Twin', 't')];
  await click('refreshDevicesButton');
  assert.deepEqual(select.options.map(o => o.value), ['webrtc:usb', 'webrtc:t', 'native:0', 'native:2', 'native:3', 'native:4']);
  assert.equal(el('devicePopoverList').children[2].children.length, 1);
  devices.native = [];
  devices.browser = [browserCam('USB Camera', 'usb')];
  await click('refreshDevicesButton');
  await click('startCameraButton');
  assert.deepEqual(starts, ['usb']);
  assert.equal(el('resolutionMode').disabled, false);
  await click('stopCameraButton');
});

test('debounced insertion only refreshes, Stop cancels pending discovery and duplicate Start opens once', async () => {
  const { devices, media, click, starts, sandbox, el, camera } = await cameraPage();
  const timers = new Map();
  sandbox.setTimeout = (fn, delay) => { timers.set(fn, delay); return fn; };
  sandbox.clearTimeout = fn => timers.delete(fn);
  devices.browser = [browserCam('USB', 'one')];
  media.devicechange();
  media.devicechange();
  assert.equal(timers.size, 1);
  timers.keys().next().value();
  await flushMicrotasks();
  assert.equal(el('deviceSelect').value, 'webrtc:one');
  assert.deepEqual(starts, []);
  let resolve;
  media.enumerateDevices = () => new Promise(done => { resolve = done; });
  await click('startCameraButton');
  await click('stopCameraButton');
  media.enumerateDevices = async () => devices.browser;
  await Promise.all([click('startCameraButton'), click('startCameraButton')]);
  resolve([browserCam('Stale', 'old')]);
  await flushMicrotasks();
  assert.deepEqual(starts, ['one']);
  assert.equal(el('deviceSelect').value, 'webrtc:one');
  assert.equal(camera.state.firstFrameReady, false);
  const timeout = [...timers].find(([, delay]) => delay === 15000);
  timeout[0]();
  await flushMicrotasks();
  assert.equal(camera.state.connectionStatus, 'error');
  assert.match(el('qualityHint').textContent, /No playable frame/);
});

test('a replacement browser ID requires reselection even with an identical label', async () => {
  const { devices, click, starts, el } = await cameraPage();
  devices.browser = [browserCam('USB', 'first')];
  await click('refreshDevicesButton');
  await click(el('devicePopoverList').children[0]);
  devices.browser = [browserCam('USB', 'second')];
  await click('startCameraButton');
  assert.deepEqual(starts, []);
  assert.match(el('qualityHint').textContent, /unavailable/);
  await click(el('devicePopoverList').children[0]);
  await click('startCameraButton');
  assert.deepEqual(starts, ['second']);
  await click('stopCameraButton');
});

test('native index reuse does not suppress an explicit switch or restart the same view', async () => {
  const { devices, click, starts, el } = await cameraPage();
  devices.native = [{ index: 0, label: 'iPhone Camera' }];
  await click('startCameraButton');
  devices.native = [{ index: 0, label: 'iPhone Desk View Camera' }, { index: 1, label: 'iPhone Camera' }];
  await click('refreshDevicesButton');
  await click(el('devicePopoverList').children[1]);
  assert.deepEqual(starts, [0]);
  await click(el('devicePopoverList').children[0]);
  assert.deepEqual(starts, [0, 0]);
  assert.equal(el('deviceTriggerLabel').textContent, 'iPhone Desk View Camera');
  await click('stopCameraButton');
});

test('intentional native cancellation handles an errored reader without an unhandled rejection', async () => {
  let streamStarted = false;
  const stopCalls = [];
  const rt = createClientRuntime({
    fetchImpl: async (url, init = {}) => {
      if (url === '/api/native-preview/start') return {
        ok: true, status: 201, json: async () => ({
          sessionId: 'abort-regression', deviceIndex: 1,
          streamUrl: '/api/native-preview/stream?sessionId=abort-regression',
        }),
      };
      if (String(url).startsWith('/api/native-preview/stream')) {
        streamStarted = true;
        const stream = new ReadableStream({
          start(controller) {
            init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
          },
        });
        return { ok: true, status: 200, body: stream };
      }
      if (url === '/api/native-preview/stop') {
        stopCalls.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ stopped: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    },
  });
  rt.selectDeviceOption({ value: 'native:1', label: 'Synthetic Camera', type: 'native' });
  await rt.sandbox.CameraHandler.start();
  await flushMicrotasks();
  assert.equal(streamStarted, true);
  await rt.sandbox.CameraHandler.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rt.sandbox.CameraHandler.state.connectionStatus, 'idle');
  assert.deepEqual(stopCalls, [{ sessionId: 'abort-regression' }]);
});

test('shared recording controls follow modes, composite live ink and stop on camera change without copying video', async () => {
  const posts = [];
  const rt = createClientRuntime({ fetchImpl: async (url, opts) => {
    if (opts?.method === 'POST') posts.push({ url, body: opts.body });
    const data = url.endsWith('/finish') ? { kind: 'video', imagePath: 'clip.webm',
      imageUrl: '/captures/clip.webm', meta: JSON.parse(opts.body) }
      : { devices: [], id: 'session', next: 1 };
    return { ok: true, json: async () => data };
  } });
  const w = rt.sandbox;
  const el = w.UI.elements;
  const make = w.document.createElement;
  for (const name of ['recordControls', 'recordButton', 'recordLabel', 'recordTime', 'recordOptions',
    'recordMic', 'recordPopover', 'micToggle', 'micStatus', 'fsSelectCopyButton', 'cleanCropButton', 'recentStrip', 'recentList']) {
    el[name] = make('div');
  }
  for (const button of [el.selectCopyButton, el.fsSelectCopyButton, el.cleanCropButton]) {
    button.before = button.after = item => { item.anchor = button; };
  }
  el.micToggle.focus = () => {};
  let stopped = 0, copied = 0, clock = 0, encoded;
  w.document.createElement = tag => {
    const item = make(tag);
    if (tag === 'canvas') item.captureStream = () => {
      encoded = item;
      return { getTracks: () => [{ stop() { stopped++; } }] };
    };
    return item;
  };
  Object.assign(w, {
    innerWidth: 1280, innerHeight: 720, AbortSignal,
    performance: { now: () => clock },
    MediaRecorder: class {
      static isTypeSupported() { return true; }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        this.ondataavailable({ data: new Blob(['final']) });
        this.onstop();
      }
    },
  });
  w.DeskLensClipboard.copyImageSource = () => { copied++; };
  for (const file of ['recent-handler.js', 'recording-handler.js']) {
    vm.runInContext(fs.readFileSync(path.join(repoRoot, 'src/public', file), 'utf8'), w);
  }
  w.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(el.recordButton.disabled, true);
  const camera = w.CameraHandler;
  const source = make('canvas');
  source.width = 1280;
  source.height = 720;
  camera.mountSyntheticSource(source);
  assert.equal(el.recordButton.disabled, false);
  el.recordOptions.dispatchEvent({ type: 'click' });
  assert.equal(el.recordOptions.attributes['aria-expanded'], 'true');
  assert.equal(el.micToggle.attributes['aria-checked'], 'false');
  el.micToggle.dispatchEvent({ type: 'click' });
  assert.equal(el.micToggle.attributes['aria-checked'], 'true');
  el.micToggle.dispatchEvent({ type: 'click' });
  w.AnnotationHandler.state.activeShape = { type: 'pen', points: [{ x: .3, y: .4 }] };
  rt.drawCalls.length = 0;
  el.recordButton.dispatchEvent({ type: 'click' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(el.recordControls.dataset.phase, 'recording');
  assert.equal(el.recordPopover.hidden, true);
  assert.equal(el.recordLabel.textContent, 'Stop recording');
  assert.deepEqual([encoded.width, encoded.height], [1280, 720]);
  assert.equal(rt.drawCalls[0].el, source);
  assert.equal(rt.drawCalls[1].el.tagName, 'CANVAS');
  assert.equal(rt.drawCalls[1].el, rt.drawCalls[3].el, 'reuses annotation layer');
  w.DeskLensApp.enterFullscreenWorkMode();
  assert.equal(el.recordControls.anchor, el.fsSelectCopyButton);
  w.DeskLensApp.setCleanMode(true);
  assert.equal(el.recordControls.anchor, el.cleanCropButton);
  camera.rotate90();
  clock = 27000;
  w.I18n.setLanguage('zh');
  assert.equal(el.recordTime.textContent, '00:27');
  assert.equal(el.recordLabel.textContent, '停止录制');
  camera.mountSyntheticSource(make('canvas'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, 1);
  assert.equal(posts.filter(p => p.url.endsWith('/finish')).length, 1);
  assert.equal(el.recordControls.dataset.phase, 'idle');
  assert.equal(el.recordLabel.textContent, '录制');
  w.DeskLensApp.setCleanMode(false);
  assert.equal(el.recordControls.anchor, el.selectCopyButton);
  const thumb = el.recentStrip.children.at(-1).children[0];
  assert.equal(thumb.className, 'video-thumb');
  assert.equal(thumb.children.at(-1).textContent, '▶ 00:27');
  assert.ok(thumb.children[0].src.startsWith('data:image/jpeg'));
  thumb.dispatchEvent({ type: 'contextmenu' });
  thumb.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(posts.at(-1).url, '/api/open-file');
  assert.equal(copied, 0);
});
