const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const i18n = require('../src/public/i18n.js');
const uiLogic = require('../src/public/ui-logic.js');
const clipboard = require('../src/public/clipboard.js');

const repoRoot = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(repoRoot, 'src/public/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(repoRoot, 'src/public/app.js'), 'utf8');
const cameraJs = fs.readFileSync(path.join(repoRoot, 'src/public/camera-handler.js'), 'utf8');
const recentJs = fs.readFileSync(path.join(repoRoot, 'src/public/recent-handler.js'), 'utf8');
const stylesCss = fs.readFileSync(path.join(repoRoot, 'src/public/styles.css'), 'utf8');

test('i18n dictionaries stay aligned and default to English unless Chinese is stored or preferred', () => {
  const enKeys = Object.keys(i18n.messages.en).sort();
  const zhKeys = Object.keys(i18n.messages.zh).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.equal(i18n.resolveInitialLanguage({ stored: null, navigatorLanguage: 'en-US' }), 'en');
  assert.equal(i18n.resolveInitialLanguage({ stored: null, navigatorLanguage: 'zh-CN' }), 'zh');
  assert.equal(i18n.resolveInitialLanguage({ stored: 'en', navigatorLanguage: 'zh-CN' }), 'en');
  i18n.setLanguage('zh', { persist: false });
  assert.equal(i18n.t('toast.copiedSaved'), '已复制到剪贴板并保存');
  i18n.setLanguage('en', { persist: false });
  assert.equal(i18n.t('toast.copiedSaved'), 'Copied to clipboard & saved');
});

test('settings popover exposes EN / 中文 switcher (not in top bar) with persistence hooks', () => {
  const topBarMatch = indexHtml.match(/<header class="top-bar"[\s\S]*?<\/header>/);
  assert.ok(topBarMatch, 'top bar should exist');
  assert.doesNotMatch(topBarMatch[0], /id="langToggle"/);

  const settingsMatch = indexHtml.match(/id="settingsPopover"[\s\S]*?<\/div>\s*<!-- Floating History Popover -->/);
  assert.ok(settingsMatch, 'settings popover should exist');
  assert.match(settingsMatch[0], /id="langToggle"/);
  assert.match(settingsMatch[0], /id="langEnBtn"/);
  assert.match(settingsMatch[0], /id="langZhBtn"/);
  assert.match(indexHtml, /\/i18n\.js/);
  assert.match(appJs, /langEnBtn\.addEventListener\('click'/);
  assert.match(appJs, /langZhBtn\.addEventListener\('click'/);
  assert.match(appJs, /setLanguage/);
  assert.equal(i18n.STORAGE_KEY, 'desklens-lang');
});

test('region crop copies the image to the clipboard and recent captures can copy too', () => {
  assert.match(cameraJs, /frame\.isCropped/);
  assert.match(cameraJs, /DeskLensClipboard\.copyImageSource/);
  assert.match(cameraJs, /toast\.copiedSaved/);
  assert.match(cameraJs, /toast\.copiedSavedFallback/);
  assert.match(recentJs, /copy-image-btn/);
  assert.match(recentJs, /copyCaptureImage/);
  assert.match(indexHtml, /clipboard\.js/);
  const blob = clipboard.dataUrlToBlob('data:image/png;base64,aaaa');
  assert.equal(blob.type, 'image/png');
});

test('clean projection mode has a toggle, P/Esc shortcuts, and a floating control bar', () => {
  assert.match(indexHtml, /id="cleanModeButton"/);
  assert.match(indexHtml, /id="cleanModeBar"/);
  assert.match(indexHtml, /id="cleanAnnotateButton"/);
  assert.match(indexHtml, /id="cleanCropButton"/);
  assert.match(indexHtml, /id="cleanExitButton"/);
  assert.match(appJs, /setCleanMode/);
  assert.match(appJs, /resolveCleanModeKey/);
  assert.match(stylesCss, /body\.clean-mode/);
  assert.match(stylesCss, /\.clean-mode-bar/);

  assert.equal(uiLogic.resolveCleanModeKey({ key: 'p', target: { matches: () => false } }, { cleanMode: false }), 'enter-clean');
  assert.equal(uiLogic.resolveCleanModeKey({ key: 'Escape', target: { matches: () => false } }, { cleanMode: true }), 'exit-clean');
  assert.equal(uiLogic.resolveCleanModeKey({ key: 'p', target: { matches: () => true } }, { cleanMode: false }), null);
  assert.equal(uiLogic.nextCleanModeState(false, 'toggle'), true);
});
