const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const geometry = require('../src/public/geometry.js');
const uiLogic = require('../src/public/ui-logic.js');

const repoRoot = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(repoRoot, 'src/public/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(repoRoot, 'src/public/app.js'), 'utf8');
const stylesCss = fs.readFileSync(path.join(repoRoot, 'src/public/styles.css'), 'utf8');
const recentJs = fs.readFileSync(path.join(repoRoot, 'src/public/recent-handler.js'), 'utf8');
const annotationJs = fs.readFileSync(path.join(repoRoot, 'src/public/annotation-handler.js'), 'utf8');

test('source <-> viewport transform round-trips sub-pixel accurately across aspect ratios, fit modes, rotations, zoom, and pan', () => {
  const cases = [
    { sw: 1920, sh: 1080, vw: 1200, vh: 800, fitMode: 'contain' },
    { sw: 1920, sh: 1080, vw: 1200, vh: 800, fitMode: 'cover' },
    { sw: 3840, sh: 3032, vw: 1440, vh: 900, fitMode: 'cover' },
    { sw: 1600, sh: 1200, vw: 900, vh: 600, fitMode: 'contain' },
    { sw: 1080, sh: 1920, vw: 1280, vh: 720, fitMode: 'cover' },
  ];

  const rotations = [0, 90, 180, 270];
  const zooms = [1, 1.5, 2.5, 4];
  const samplePoints = [
    { sx: 0, sy: 0 },
    { sx: 1, sy: 0 },
    { sx: 0, sy: 1 },
    { sx: 0.5, sy: 0.5 },
    { sx: 0.23, sy: 0.77 },
    { sx: 0.81, sy: 0.19 },
  ];

  for (const c of cases) {
    for (const rot of rotations) {
      for (const zoom of zooms) {
        const t = geometry.computeTransform({
          sourceWidth: c.sw,
          sourceHeight: c.sh,
          viewportWidth: c.vw,
          viewportHeight: c.vh,
          fitMode: c.fitMode,
          rotationDeg: rot,
          zoom,
          panX: 135,
          panY: -95,
        });

        for (const p of samplePoints) {
          const sx = p.sx * c.sw;
          const sy = p.sy * c.sh;
          const vp = geometry.sourceToViewport(sx, sy, t);
          const back = geometry.viewportToSource(vp.x, vp.y, t);
          assert.ok(Math.abs(back.x - sx) < 1e-6, `x mismatch (${back.x} vs ${sx})`);
          assert.ok(Math.abs(back.y - sy) < 1e-6, `y mismatch (${back.y} vs ${sy})`);
        }
      }
    }
  }
});

test('cover mode fills viewport without stretching or black bars and allows panning overflowing axis at zoom=1', () => {
  // 4:3 source (1600x1200) inside 16:9 viewport (1600x900) in cover mode overflows vertically
  const t = geometry.computeTransform({
    sourceWidth: 1600,
    sourceHeight: 1200,
    viewportWidth: 1600,
    viewportHeight: 900,
    fitMode: 'cover',
    rotationDeg: 0,
    zoom: 1,
    panX: 500,
    panY: 500,
  });

  // Aspect ratio preserved (scale identical on X & Y), full-bleed cover
  assert.equal(t.scale, 1);
  assert.equal(t.displayWidth, 1600);
  assert.equal(t.displayHeight, 1200);
  assert.ok(t.displayWidth >= t.viewportWidth);
  assert.ok(t.displayHeight >= t.viewportHeight);

  // Horizontal overflow is 0 -> panX clamped to 0; vertical overflow is 300px -> panY clamped to 150px
  assert.equal(t.maxPanX, 0);
  assert.equal(t.maxPanY, 150);
  assert.equal(t.panX, 0);
  assert.equal(t.panY, 150);

  // Visible source rect at max positive panY shows top 900 source pixels (0..900) with zero black bar
  const vis = geometry.getVisibleSourceRect(t);
  assert.equal(vis.x, 0);
  assert.equal(vis.y, 0);
  assert.equal(vis.width, 1600);
  assert.equal(vis.height, 900);

  // Export plan explicitly marks cover cropping vs full source
  const plan = geometry.computeExportPlan(t);
  assert.equal(plan.isCoverCropped, true);
  assert.equal(plan.isFullSource, false);
  assert.deepEqual(plan.sourceRect, { sx: 0, sy: 0, sWidth: 1600, sHeight: 900 });
  assert.equal(plan.outputWidth, 1600);
  assert.equal(plan.outputHeight, 900);
});

test('contain mode at zoom=1 exports exact full source and rotated 90/270 swaps output dimensions', () => {
  const t90 = geometry.computeTransform({
    sourceWidth: 1920,
    sourceHeight: 1080,
    viewportWidth: 1000,
    viewportHeight: 800,
    fitMode: 'contain',
    rotationDeg: 90,
    zoom: 1,
    panX: 0,
    panY: 0,
  });

  const plan = geometry.computeExportPlan(t90);
  assert.equal(plan.isFullSource, true);
  assert.equal(plan.isCoverCropped, false);
  assert.deepEqual(plan.sourceRect, { sx: 0, sy: 0, sWidth: 1920, sHeight: 1080 });
  assert.equal(plan.outputWidth, 1080);
  assert.equal(plan.outputHeight, 1920);
});

test('viewport-drawn region crop maps to upright export within <= 2 source pixels under rotation, zoom, pan, and cover', () => {
  const rotations = [0, 90, 180, 270];
  for (const rot of rotations) {
    const t = geometry.computeTransform({
      sourceWidth: 3840,
      sourceHeight: 3032,
      viewportWidth: 1280,
      viewportHeight: 720,
      fitMode: 'cover',
      rotationDeg: rot,
      zoom: 2,
      panX: -140,
      panY: 90,
    });

    // User draws a rectangle on screen from viewport (260, 140) to (920, 560)
    const vStart = { x: 260, y: 140 };
    const vEnd = { x: 920, y: 560 };
    const nStart = geometry.viewportToSourceNorm(vStart.x, vStart.y, t, { clampToSource: true });
    const nEnd = geometry.viewportToSourceNorm(vEnd.x, vEnd.y, t, { clampToSource: true });
    const cropBox = { start: nStart, end: nEnd };

    const plan = geometry.computeExportPlan(t, { cropBox });
    assert.equal(plan.isCropped, true);

    // Pick an interior grid marker at viewport (590, 350) (exact midpoint of drawn box)
    const midViewport = { x: 590, y: 350 };
    const midSource = geometry.viewportToSource(midViewport.x, midViewport.y, t);
    const exportedMid = geometry.sourceToExportPixel(midSource.x, midSource.y, plan);

    // Expected midpoint in exported upright image is (outputWidth / 2, outputHeight / 2)
    const errX = Math.abs(exportedMid.x - plan.outputWidth / 2);
    const errY = Math.abs(exportedMid.y - plan.outputHeight / 2);
    assert.ok(errX <= 2, `rot=${rot} errX=${errX} exceeded 2 source pixels`);
    assert.ok(errY <= 2, `rot=${rot} errY=${errY} exceeded 2 source pixels`);

    // Viewport bounding box of stored cropBox matches original screen box
    const roundTripRect = geometry.sourceNormBoxToViewportRect(cropBox, t);
    assert.ok(Math.abs(roundTripRect.left - vStart.x) < 1e-6);
    assert.ok(Math.abs(roundTripRect.top - vStart.y) < 1e-6);
    assert.ok(Math.abs(roundTripRect.right - vEnd.x) < 1e-6);
    assert.ok(Math.abs(roundTripRect.bottom - vEnd.y) < 1e-6);
  }
});

test('safe Esc precedence cancels operations before exiting mode and never clears annotations', () => {
  assert.equal(uiLogic.resolveEscapeAction({ textEditing: true, openPopover: 'settings', hasActiveCrop: true, cleanMode: true }), 'cancel-text-edit');
  assert.equal(uiLogic.resolveEscapeAction({ openPopover: 'quality', hasActiveCrop: true, cleanMode: true }), 'close-popover');
  assert.equal(uiLogic.resolveEscapeAction({ hasActiveCrop: true, isDrawing: true, cleanMode: true }), 'cancel-crop');
  assert.equal(uiLogic.resolveEscapeAction({ isDrawing: true, fullscreenMode: true }), 'cancel-gesture');
  assert.equal(uiLogic.resolveEscapeAction({ isPanning: true, fullscreenMode: true }), 'cancel-gesture');
  assert.equal(uiLogic.resolveEscapeAction({ cleanMode: true }), 'exit-clean');
  assert.equal(uiLogic.resolveEscapeAction({ fullscreenMode: true }), 'exit-fullscreen');
  assert.equal(uiLogic.resolveEscapeAction({}), 'none');

  // Verify app.js never wires Escape to clearAnnotationsButton
  assert.doesNotMatch(appJs, /Escape[\s\S]{0,120}clearAnnotationsButton/);
});

test('actual-use 3-color MRU initializes black/red/green, deduplicates, and updates only when used', () => {
  let mru = uiLogic.DEFAULT_MRU_COLORS.slice();
  assert.deepEqual(mru, ['#111111', '#E11D48', '#15803D']);

  // Using an existing color moves it to front without duplicates
  mru = uiLogic.recordColorUsage(mru, '#15803d');
  assert.deepEqual(mru, ['#15803D', '#111111', '#E11D48']);

  // Using a custom color shifts the oldest out and keeps length 3
  mru = uiLogic.recordColorUsage(mru, '#06f');
  assert.deepEqual(mru, ['#0066FF', '#15803D', '#111111']);

  // Invalid color does not corrupt MRU
  mru = uiLogic.recordColorUsage(mru, 'not-a-hex');
  assert.deepEqual(mru, ['#0066FF', '#15803D', '#111111']);

  // Verify annotation-handler records color on commit, not on swatch click
  assert.match(annotationJs, /recordUsedColor\(state\.activeShape\.color\)/);
  assert.match(annotationJs, /recordUsedColor\(state\.currentColor\)/);
});

test('mutually exclusive tool state allows only one active tool at a time including pan and crop', () => {
  let tool = 'pen';
  tool = uiLogic.selectActiveTool(tool, 'pan');
  assert.equal(tool, 'pan');
  tool = uiLogic.selectActiveTool(tool, 'crop');
  assert.equal(tool, 'crop');
  tool = uiLogic.selectActiveTool(tool, 'crop', { toggle: true });
  assert.equal(tool, null);
  tool = uiLogic.selectActiveTool(tool, 'crop', { toggle: false });
  assert.equal(tool, 'crop');
  tool = uiLogic.selectActiveTool(tool, 'crop', { toggle: false });
  assert.equal(tool, 'crop');
});

test('floating toolbar clamping keeps toolbars inside viewport including 899/900/901px boundaries', () => {
  for (const vw of [899, 900, 901, 1440]) {
    const clampedRight = uiLogic.clampToolbarPosition({
      left: vw + 200,
      top: 900,
      toolbarWidth: 50,
      toolbarHeight: 360,
      viewportWidth: vw,
      viewportHeight: 600,
      margin: 12,
    });
    assert.equal(clampedRight.left, vw - 50 - 12);
    assert.equal(clampedRight.top, 600 - 360 - 12);

    const clampedLeft = uiLogic.clampToolbarPosition({
      left: -80,
      top: -40,
      toolbarWidth: 50,
      toolbarHeight: 360,
      viewportWidth: vw,
      viewportHeight: 600,
      margin: 12,
    });
    assert.equal(clampedLeft.left, 12);
    assert.equal(clampedLeft.top, 12);
  }
});

test('quality capability split avoids duplicating overlapping hardware/software controls', () => {
  const splitPartial = uiLogic.computeQualityControlSplit({
    brightness: { min: 0, max: 100, step: 1 },
    sharpness: { min: 0, max: 10, step: 1 },
    focusMode: ['continuous', 'manual'],
  });
  assert.deepEqual(splitPartial.hardwareNumericKeys, ['brightness', 'sharpness']);
  assert.deepEqual(splitPartial.hardwareEnumKeys, ['focusMode']);
  assert.deepEqual(splitPartial.softwareQualityKeys, ['contrast', 'saturation']);

  const splitNone = uiLogic.computeQualityControlSplit(null);
  assert.deepEqual(splitNone.hardwareNumericKeys, []);
  assert.deepEqual(splitNone.softwareQualityKeys, ['brightness', 'contrast', 'saturation']);
});

test('v1.1 UI contract: 04 SVG mark, neutral Start/Stop, no bottom path, latest 3 thumbnails, fullscreen 3-group pill, and 900px breakpoint', () => {
  // 04 brand mark SVG
  assert.match(indexHtml, /class="brand-mark"/);
  assert.match(indexHtml, /#1A6BFF/);

  // Top bar device selector + status pill + neutral Start/Stop
  assert.match(indexHtml, /id="deviceSelectorBtn"/);
  assert.match(indexHtml, /id="deviceStatusPill"/);
  assert.match(indexHtml, /id="startCameraButton"/);
  assert.match(indexHtml, /id="stopCameraButton"/);

  // Bottom bar: History + recentStrip + 7 icon-only controls, NO save path or zoom percentage readout
  assert.match(indexHtml, /id="historyButton"/);
  assert.match(indexHtml, /id="recentStrip"/);
  assert.match(indexHtml, /id="qualityButton"/);
  assert.match(indexHtml, /id="panToolButton"/);
  assert.match(indexHtml, /id="zoomOutButton"/);
  assert.match(indexHtml, /id="zoomInButton"/);
  assert.match(indexHtml, /id="rotate90Button"/);
  assert.match(indexHtml, /id="resetViewButton"/);
  assert.match(indexHtml, /id="fullscreenToggleBtn"/);
  assert.match(recentJs, /MAX_STRIP_ITEMS = 3/);
  assert.match(recentJs, /contextmenu/);
  assert.match(recentJs, /dblclick/);
  assert.match(recentJs, /thumb-copy-fallback/);

  // Fullscreen narrow centered toolbar with 3 groups and distinct exit fullscreen button
  assert.match(indexHtml, /id="fullscreenToolbar"/);
  assert.match(indexHtml, /id="fsCaptureButton"/);
  assert.match(indexHtml, /id="fsSelectCopyButton"/);
  assert.match(indexHtml, /id="fsQualityButton"/);
  assert.match(indexHtml, /id="fsPanToolButton"/);
  assert.match(indexHtml, /id="fsRotate90Button"/);
  assert.match(indexHtml, /id="fsResetViewButton"/);
  assert.match(indexHtml, /id="fsExitFullscreenButton"/);

  // 900px responsive media query
  assert.match(stylesCss, /@media \(max-width: 900px\)/);

  // Optional archive labels default to unlabeled (none)
  assert.match(indexHtml, /<option value="none" selected data-i18n="settings\.subject\.none">/);
});

test('end-to-end synthetic fixture runtime: mount, annotate, MRU actual-use, zoom/pan/rotate, view vs quality reset, and export', async () => {
  const vm = require('node:vm');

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

  function makeFakeCtx() {
    return {
      save() {}, restore() {}, scale() {}, translate() {}, rotate() {},
      clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {},
      moveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() {}, ellipse() {},
      setLineDash() {}, fillText() {}, drawImage() {},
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
      selectedOptions: [],
      clientWidth: 1000,
      clientHeight: 600,
      offsetWidth: 1000,
      offsetHeight: 600,
      width: 1000,
      height: 600,
      classList: makeClassList(),
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatchEvent(ev) { (listeners[ev.type] || []).forEach((fn) => fn(ev)); },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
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
      getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight }; },
      getContext() { return makeFakeCtx(); },
      toDataURL() { return 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='; },
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  // Create key DOM elements referenced by UI/Camera/Annotation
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
  ].forEach((id) => makeEl(id));

  const statusTextEl = makeEl('', 'span');
  elementsById.get('deviceStatusPill').querySelector = () => statusTextEl;

  const docListeners = {};
  const fakeDocument = {
    documentElement: { lang: 'en' },
    title: 'DeskLens',
    body: { dataset: {}, classList: makeClassList() },
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => makeEl('', tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
  };

  const sandbox = {
    window: null,
    document: fakeDocument,
    navigator: { language: 'en-US' },
    localStorage: { getItem: () => null, setItem() {} },
    devicePixelRatio: 1,
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    Event: class Event { constructor(type) { this.type = type; } },
    setTimeout,
    clearTimeout,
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
    Uint8ClampedArray,
    addEventListener() {},
    dispatchEvent() {},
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
  ];

  const context = vm.createContext(sandbox);
  for (const rel of scripts) {
    const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    vm.runInContext(code, context, { filename: rel });
  }

  sandbox.AnnotationHandler.init();

  // Mount synthetic 1600x1200 calibration fixture (no real camera touched)
  const syntheticFixture = makeEl('syntheticGrid', 'canvas');
  syntheticFixture.width = 1600;
  syntheticFixture.height = 1200;
  sandbox.CameraHandler.mountSyntheticSource(syntheticFixture, {
    width: 1600,
    height: 1200,
    label: 'Synthetic Grid 1600x1200',
  });

  assert.equal(sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.equal(sandbox.CameraHandler.state.firstFrameReady, true);
  assert.equal(elementsById.get('captureButton').disabled, false);

  // Selecting custom color does NOT mutate MRU until actually used
  sandbox.AnnotationHandler.setCurrentColor('#0066FF');
  assert.deepEqual(Array.from(sandbox.AnnotationHandler.state.mruColors), ['#111111', '#E11D48', '#15803D']);

  // Commit a stroke using custom color -> promotes #0066FF to MRU[0]
  sandbox.AnnotationHandler.state.shapes.push({
    type: 'pen',
    color: '#0066FF',
    points: [{ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.4 }],
  });
  sandbox.AnnotationHandler.recordUsedColor('#0066FF');
  assert.deepEqual(Array.from(sandbox.AnnotationHandler.state.mruColors), ['#0066FF', '#111111', '#E11D48']);

  // Changing brush color does NOT mutate existing strokes
  sandbox.AnnotationHandler.setCurrentColor('#15803D');
  assert.equal(sandbox.AnnotationHandler.state.shapes[0].color, '#0066FF');

  // Rotate 90°, zoom 2x, pan, switch to cover mode (fullscreen/clean)
  sandbox.CameraHandler.setFitMode('cover');
  sandbox.CameraHandler.rotate90();
  sandbox.CameraHandler.setZoom(2);
  sandbox.CameraHandler.panBy(80, -60);

  // Capture frame uses unified geometry export plan
  const coverFrame = sandbox.CameraHandler.generateCaptureFrame();
  assert.equal(coverFrame.exportPlan.rotationDeg, 90);
  assert.equal(coverFrame.exportPlan.fitMode, 'cover');
  assert.equal(coverFrame.annotationCount, 1);

  // Manual crop frame maps accurately through the same transform
  sandbox.AnnotationHandler.state.cropBox = {
    start: { x: 0.25, y: 0.25 },
    end: { x: 0.75, y: 0.75 },
  };
  const cropFrame = sandbox.CameraHandler.generateCaptureFrame();
  assert.equal(cropFrame.isCropped, true);
  assert.equal(cropFrame.width, 600);  // 0.5 * 1200 rotated 90° -> width=600, height=800
  assert.equal(cropFrame.height, 800);

  // Reset View resets ONLY zoom/pan/rotation, preserving annotations
  sandbox.CameraHandler.resetView();
  assert.equal(sandbox.CameraHandler.state.zoom, 1);
  assert.equal(sandbox.CameraHandler.state.panX, 0);
  assert.equal(sandbox.CameraHandler.state.panY, 0);
  assert.equal(sandbox.CameraHandler.state.rotationDeg, 0);
  assert.equal(sandbox.AnnotationHandler.state.shapes.length, 1);

  // Quality Reset preserves view state & annotations
  sandbox.CameraHandler.setZoom(2);
  sandbox.CameraHandler.rotate90();
  await sandbox.CameraHandler.resetQuality();
  assert.equal(sandbox.CameraHandler.state.zoom, 2);
  assert.equal(sandbox.CameraHandler.state.rotationDeg, 90);
  assert.equal(sandbox.AnnotationHandler.state.shapes.length, 1);
});
