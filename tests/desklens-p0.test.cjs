const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createCaptureStore, formatDateDir, formatLocalIso, formatTimestamp, resolveOutputDir } = require('../src/capture-store.cjs');
const { safeJoin } = require('../src/path-utils.cjs');
const { getOpenCommand, getOpenFolderCommand, isAvfoundationSupported } = require('../src/os-open.cjs');
const { server, store } = require('../src/server.cjs');

test('safeJoin rejects sibling prefix bypasses and parent traversal', () => {
  const root = path.resolve('/tmp/captures');
  assert.equal(safeJoin(root, '../captures2/secret.jpg'), null);
  const sibling = safeJoin(root, '/tmp/captures2/secret.jpg');
  assert.notEqual(sibling, '/tmp/captures2/secret.jpg');
  assert.ok(sibling === null || sibling.startsWith(root + path.sep));
  assert.equal(safeJoin(root, '..\\captures2\\secret.jpg'), null);
  assert.ok(safeJoin(root, '2026-06-24/frame.jpg').startsWith(root + path.sep));
  assert.equal(safeJoin(root, '/index.html'), path.join(root, 'index.html'));
});

test('safeJoin accepts relative capture paths and absolute paths inside the output dir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-join-'));
  const relative = '2026-06-24/frame.jpg';
  const absolute = path.join(root, relative);
  assert.equal(safeJoin(root, relative), absolute);
  assert.equal(safeJoin(root, absolute), absolute);
});

test('local timezone formatting uses the machine clock rather than a fixed +08:00 offset', () => {
  const date = new Date('2026-06-24T13:05:01.000Z');
  const pad = (n) => String(n).padStart(2, '0');
  assert.equal(
    formatDateDir(date),
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  );
  assert.equal(
    formatTimestamp(date),
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
  const iso = formatLocalIso(date);
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.equal(iso.includes('+08:00') && date.getTimezoneOffset() !== -480, false);
});

test('output directory prefers DESKLENS_OUTPUT_DIR and keeps CAMERA_CAPTURE_OUTPUT_DIR as an alias', () => {
  assert.equal(resolveOutputDir({ DESKLENS_OUTPUT_DIR: '/tmp/desk', CAMERA_CAPTURE_OUTPUT_DIR: '/tmp/legacy' }, '/fallback'), '/tmp/desk');
  assert.equal(resolveOutputDir({ CAMERA_CAPTURE_OUTPUT_DIR: '/tmp/legacy' }, '/fallback'), '/tmp/legacy');
  assert.equal(resolveOutputDir({}, '/fallback'), '/fallback');
});

test('cross-platform opener maps darwin, win32, and linux commands', () => {
  assert.deepEqual(getOpenCommand('http://localhost:8731', 'darwin'), { command: 'open', args: ['http://localhost:8731'] });
  assert.deepEqual(getOpenCommand('/tmp/captures/a.jpg', 'linux'), { command: 'xdg-open', args: ['/tmp/captures/a.jpg'] });
  assert.deepEqual(getOpenCommand('C:\\\\captures\\\\a.jpg', 'win32'), { command: 'cmd', args: ['/c', 'start', '', 'C:\\\\captures\\\\a.jpg'] });
  assert.deepEqual(getOpenFolderCommand('/tmp/captures', 'darwin'), { command: 'open', args: ['/tmp/captures'] });
  assert.deepEqual(getOpenFolderCommand('C:\\\\captures', 'win32'), { command: 'explorer', args: ['C:\\\\captures'] });
  assert.deepEqual(getOpenFolderCommand('/tmp/captures', 'linux'), { command: 'xdg-open', args: ['/tmp/captures'] });
  assert.equal(isAvfoundationSupported('darwin'), true);
  assert.equal(isAvfoundationSupported('linux'), false);
  assert.equal(isAvfoundationSupported('win32'), false);
});

function listen(serverInstance) {
  return new Promise((resolve) => {
    serverInstance.listen(0, '127.0.0.1', () => resolve(serverInstance.address().port));
  });
}

function request(port, { method = 'GET', path: reqPath = '/', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: body ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(JSON.stringify(body)),
      } : undefined,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

let sharedPort = null;

async function ensureServer() {
  if (!sharedPort) sharedPort = await listen(server);
  return sharedPort;
}

test('listed capture paths can be deleted and opened through safeJoin', async (t) => {
  const port = await ensureServer();
  t.after(() => {});

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0xff, 0xd9]).toString('base64');
  const created = await request(port, {
    method: 'POST',
    path: '/api/captures',
    body: {
      imageData: `data:image/jpeg;base64,${jpeg}`,
      width: 32,
      height: 24,
      deviceLabel: 'USB Camera',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.imagePath.includes(path.sep) || created.json.imagePath.includes('/'), true);
  assert.equal(path.isAbsolute(created.json.imagePath), false);

  const listed = await request(port, { path: '/api/captures?limit=10' });
  assert.equal(listed.status, 200);
  const match = (listed.json.items || []).find((item) => item.imagePath === created.json.imagePath);
  assert.ok(match, 'saved capture should appear in today listing');
  assert.equal(match.imagePath, match.relativeImagePath);
  assert.equal(path.isAbsolute(match.imagePath), false);

  const escaped = await request(port, {
    method: 'DELETE',
    path: '/api/captures',
    body: { filePath: `../${path.basename(store.outputDir)}2/nope.jpg` },
  });
  assert.equal(escaped.status, 400);

  const deleted = await request(port, {
    method: 'DELETE',
    path: '/api/captures',
    body: { filePath: match.imagePath },
  });
  assert.equal(deleted.status, 200);
  assert.equal(fs.existsSync(path.join(store.outputDir, match.imagePath)), false);
});

test('AVFoundation endpoints stay guarded off macOS', async (t) => {
  if (process.platform === 'darwin') {
    t.skip('AVFoundation guard is a non-macOS assertion');
    return;
  }
  const port = await ensureServer();
  t.after(() => {});

  const listed = await request(port, { path: '/api/system-cameras' });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.source, 'unsupported');
  assert.deepEqual(listed.json.devices, []);

  const native = await request(port, {
    method: 'POST',
    path: '/api/native-captures',
    body: { deviceIndex: 0 },
  });
  assert.equal(native.status, 400);
});

test.after(() => {
  if (server.listening) {
    return new Promise((resolve) => server.close(resolve));
  }
});
