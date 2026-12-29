const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(repoRoot, 'src/public/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(repoRoot, 'src/public/app.js'), 'utf8');
const stylesCss = fs.readFileSync(path.join(repoRoot, 'src/public/styles.css'), 'utf8');
const uiJs = fs.readFileSync(path.join(repoRoot, 'src/public/ui.js'), 'utf8');
const cameraJs = fs.readFileSync(path.join(repoRoot, 'src/public/camera-handler.js'), 'utf8');
const annotationJs = fs.readFileSync(path.join(repoRoot, 'src/public/annotation-handler.js'), 'utf8');
const recentJs = fs.readFileSync(path.join(repoRoot, 'src/public/recent-handler.js'), 'utf8');
const i18nJs = fs.readFileSync(path.join(repoRoot, 'src/public/i18n.js'), 'utf8');

test('DeskLens does not auto-open the camera and wires the main control buttons', () => {
  assert.match(indexHtml, /id="startCameraButton"/);
  assert.match(indexHtml, /id="stopCameraButton"/);
  assert.match(indexHtml, /id="refreshDevicesButton"/);
  assert.match(indexHtml, /id="deviceSelect"/);
  assert.match(indexHtml, /id="browserDevicesList"/);
  assert.match(indexHtml, /id="systemDevicesList"/);
  assert.match(appJs, /startCameraButton\.addEventListener\('click'/);
  assert.match(appJs, /stopCameraButton\.addEventListener\('click'/);
});

test('camera controls render from device capabilities and support software fallback', () => {
  assert.match(indexHtml, /id="cameraControls"/);
  assert.match(indexHtml, /id="controlsList"/);
  assert.match(indexHtml, /id="softwareControlsList"/);
  assert.match(indexHtml, /capture-effects\.js/);
  assert.match(cameraJs, /getCapabilities\(\)/);
  assert.match(cameraJs, /applyConstraints/);
  assert.match(cameraJs, /renderAdjustmentPanels/);
  assert.match(cameraJs, /renderSoftwareControlsList/);
  assert.match(cameraJs, /computeExportPlan/);
  assert.match(cameraJs, /computeQualityControlSplit/);
  assert.match(cameraJs, /software_adjustments/);
  assert.match(cameraJs, /zoom/);
  assert.match(cameraJs, /brightness/);
  assert.match(cameraJs, /focusDistance/);
});

test('DeskLens prefers native max resolution and shows the live stream size', () => {
  assert.match(indexHtml, /id="resolutionMode"/);
  assert.match(indexHtml, /id="actualResolution"/);
  assert.match(indexHtml, /settings.resolutionMax/);
  assert.match(i18nJs, /Highest resolution \(device native\)/);
  assert.match(i18nJs, /最高分辨率（设备原生）/);
  assert.match(cameraJs, /3840/);
  assert.match(cameraJs, /3032/);
  assert.match(cameraJs, /openaicam/i);
  assert.match(cameraJs, /focusMode: continuousMode/);
  assert.match(cameraJs, /applyPreferredHardwareDefaults/);
  assert.match(cameraJs, /updateActualResolution/);
  assert.match(appJs, /resolutionMode\.addEventListener\('change'/);
});

test('annotation tools include shapes, pen, eraser, crop, and text', () => {
  assert.match(indexHtml, /id="annotationCanvas"/);
  assert.match(indexHtml, /id="annotationToolbar"/);
  assert.match(indexHtml, /data-tool="rect"/);
  assert.match(indexHtml, /data-tool="circle"/);
  assert.match(indexHtml, /data-tool="pen"/);
  assert.match(indexHtml, /data-tool="eraser"/);
  assert.match(indexHtml, /data-tool="crop"/);
  assert.match(indexHtml, /id="colorPicker"/);
  assert.match(indexHtml, /id="undoButton"/);
  assert.match(indexHtml, /id="clearAnnotationsButton"/);
  assert.match(annotationJs, /currentTool/);
  assert.match(annotationJs, /currentColor/);
  assert.match(annotationJs, /drawOnCapture/);
  assert.match(annotationJs, /undoButton/);
  assert.match(annotationJs, /cropBox/);
  assert.match(annotationJs, /canvas\.addEventListener\('pointerdown'/);
});

test('DeskLens merges WebRTC and system ffmpeg devices', () => {
  assert.match(cameraJs, /detectDevices/);
  assert.match(cameraJs, /fetch\('\/api\/system-cameras'\)/);
  assert.match(cameraJs, /webrtc:/);
  assert.match(cameraJs, /native:/);
  assert.match(cameraJs, /stop\(\)/);
});

test('native preview sessions stream frames with fallback and stop cleanly on stop/pagehide', () => {
  assert.match(indexHtml, /id="nativePreview"/);
  assert.match(cameraJs, /startNativePreview/);
  assert.match(cameraJs, /stop/);
  assert.match(cameraJs, /stopForUnload/);
  assert.match(cameraJs, /\/api\/native-preview\/start/);
  assert.match(cameraJs, /\/api\/native-preview\/stream/);
  assert.match(cameraJs, /\/api\/native-preview\/frame/);
  assert.match(cameraJs, /\/api\/native-preview\/stop/);
  assert.match(cameraJs, /createMultipartJpegParser/);
  assert.match(cameraJs, /nativeRefreshTimer/);
  assert.match(cameraJs, /nativePreview\.src/);
  assert.match(cameraJs, /drawImage\(\s*src\.element/);
  assert.match(appJs, /addEventListener\('pagehide'/);
  assert.match(stylesCss, /\.preview-wrap video,\s*\.preview-wrap \.native-preview/);
  assert.match(stylesCss, /\[hidden\]/);
});

test('labels, no A4 UI, shutter/toast feedback, recent delete, and v1.1 panel chrome stay wired', () => {
  assert.match(indexHtml, /id="presetSubject"/);
  assert.match(indexHtml, /id="presetDifficulty"/);
  assert.match(indexHtml, /id="presetNotes"/);
  assert.match(uiJs, /presetSubject:\s*document\.getElementById/);
  assert.match(cameraJs, /presetSubject/);

  // v1.1 removes A4 guide UI and bottom-bar save path
  assert.doesNotMatch(indexHtml, /id="a4GuideMode"/);
  assert.doesNotMatch(indexHtml, /id="a4Guide"/);

  assert.match(indexHtml, /id="toastContainer"/);
  assert.match(indexHtml, /id="shutterFlash"/);
  assert.match(uiJs, /showToast/);
  assert.match(cameraJs, /shutterFlash/);
  assert.match(stylesCss, /\.shutter-flash/);
  assert.match(stylesCss, /\.toast-container/);

  assert.match(recentJs, /delete-btn/);
  assert.match(recentJs, /method:\s*'DELETE'/);
  assert.match(stylesCss, /\.delete-btn/);

  assert.match(indexHtml, /id="fullscreenToggleBtn"/);
  assert.match(indexHtml, /id="toolbarToggleBtn"/);
  assert.match(indexHtml, /id="fullscreenToolbar"/);
  assert.match(uiJs, /fullscreenToggleBtn:\s*document\.getElementById/);
  assert.match(uiJs, /toolbarToggleBtn:\s*document\.getElementById/);
  assert.match(appJs, /fullscreenToggleBtn\.addEventListener\('click'/);
  assert.match(appJs, /toolbarToggleBtn\.addEventListener\('click'/);
  assert.match(stylesCss, /\.left-toolbar\s*\{\s*position:\s*absolute/);
  assert.match(stylesCss, /\.preview-wrap:fullscreen/);

  assert.match(indexHtml, /id="qualityButton"/);
  assert.match(indexHtml, /id="qualityPopover"/);
  assert.match(appJs, /qualityButton\.addEventListener\('click'/);
});
