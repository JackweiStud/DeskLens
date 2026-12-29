const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const pub = path.join(__dirname, '../src/public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
test('clear annotations resides in shared left rail, not Settings', () => {
  assert.equal((html.match(/id="clearAnnotationsButton"/g) || []).length, 1);
  assert.match(html.split('id="leftToolbar"')[1].split('</aside>')[0], /id="clearAnnotationsButton"/);
  assert.doesNotMatch(html.split('id="settingsPopover"')[1], /id="clearAnnotationsButton"/);
});
test('header places brand, central operations, and settings in distinct groups', () => {
  const header = html.split('id="topBar"')[1].split('</header>')[0];
  const center = header.split('class="top-bar-center"')[1].split('class="top-bar-right"')[0];
  for (const id of ['deviceSelectorBtn','startCameraButton','stopCameraButton','captureButton','selectCopyButton','cleanModeButton']) assert.ok(center.includes('id="'+id+'"'));
  assert.match(header.split('class="top-bar-right"')[1], /id="settingsButton"/);
});
test('one click clears all annotations; undo restores all, leaving crop and prior history intact', () => {
  const sandbox = { window: {}, UI: { elements: {}, t: key => key, log(){} } };
  vm.runInNewContext(fs.readFileSync(path.join(pub,'annotation-handler.js'),'utf8'),sandbox);
  const h = sandbox.window.AnnotationHandler;
  const a = {type:'pen'}, b = {type:'rect'}, crop = {start:{x:.1,y:.2},end:{x:.4,y:.5}};
  h.state.shapes = [a,b]; h.state.undoHistory = [[a]]; h.state.cropBox = crop;
  h.clearAll(); assert.equal(h.state.shapes.length,0); assert.equal(h.state.undoHistory.length,2); assert.equal(h.state.cropBox,crop);
  h.clearAll(); assert.equal(h.state.undoHistory.length,2);
  h.undo(); assert.equal(h.state.shapes.length,2); assert.equal(h.state.shapes[0],a); assert.equal(h.state.shapes[1],b);
  h.undo(); assert.equal(h.state.shapes.length,1); assert.equal(h.state.cropBox,crop);
});
