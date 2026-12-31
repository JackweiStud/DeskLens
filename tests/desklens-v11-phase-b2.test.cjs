const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  createCaptureStore,
  createSettingsManager,
  listCaptures,
  validateWritableDirectory,
} = require('../src/capture-store.cjs');
const { resolveSafeCapturePath } = require('../src/path-utils.cjs');
const { createDeskLensApp, validateLocalMutationRequest } = require('../src/server.cjs');

const repoRoot = path.resolve(__dirname, '..');
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0xff, 0xd9]);
const SAMPLE_JPEG_DATA_URL = `data:image/jpeg;base64,${SAMPLE_JPEG.toString('base64')}`;

function makeTempDir(prefix = 'desklens-b2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function invokeHandler(requestHandler, {
  method = 'GET',
  url = '/',
  headers = {},
  body = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = {
      host: '127.0.0.1:8731',
      ...headers,
    };
    req.destroy = () => {};

    let rawBody = null;
    if (body !== null && body !== undefined) {
      rawBody = typeof body === 'string' || Buffer.isBuffer(body)
        ? Buffer.from(body)
        : Buffer.from(JSON.stringify(body), 'utf8');
      if (!req.headers['content-type'] && typeof body === 'object' && !Buffer.isBuffer(body)) {
        req.headers['content-type'] = 'application/json';
      }
      req.headers['content-length'] = String(rawBody.length);
    }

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
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      resolve({ status: res.statusCode, headers: res.headers, buffer: buf, raw: text, json });
    };

    try {
      requestHandler(req, res);
    } catch (err) {
      reject(err);
      return;
    }

    process.nextTick(() => {
      if (rawBody !== null) {
        req.emit('data', rawBody);
      }
      req.emit('end');
    });
  });
}

test('path validation rejects relative, missing, file, NUL, and non-writable directories without leaving probes', (t) => {
  const baseDir = makeTempDir('desklens-b2-val-');
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const validDir = path.join(baseDir, 'valid');
  const fileTarget = path.join(baseDir, 'not-a-dir.txt');
  const readonlyDir = path.join(baseDir, 'readonly');
  fs.mkdirSync(validDir);
  fs.writeFileSync(fileTarget, 'hello');
  fs.mkdirSync(readonlyDir);
  fs.chmodSync(readonlyDir, 0o555);
  t.after(() => {
    try { fs.chmodSync(readonlyDir, 0o755); } catch (_) {}
  });

  assert.equal(validateWritableDirectory('').ok, false);
  assert.equal(validateWritableDirectory('relative/path').code, 'not_absolute');
  assert.equal(validateWritableDirectory('/tmp/bad\0path').code, 'invalid_path');
  assert.equal(validateWritableDirectory(path.join(baseDir, 'missing')).code, 'not_found');
  assert.equal(validateWritableDirectory(fileTarget).code, 'not_directory');

  // Skip read-only check only if running as root (uid 0 ignores 0o555)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    assert.equal(validateWritableDirectory(readonlyDir).code, 'not_writable');
  }

  const ok = validateWritableDirectory(validDir);
  assert.equal(ok.ok, true);
  assert.equal(ok.canonicalPath, fs.realpathSync(validDir));
  assert.deepEqual(fs.readdirSync(validDir), [], 'write probe must not leave temp files');
});

test('settings persist atomically across restart, retain env override precedence, and keep prior captures untouched', async (t) => {
  const workDir = makeTempDir('desklens-b2-settings-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const defaultDir = path.join(workDir, 'default-captures');
  const folderA = path.join(workDir, 'folder-a');
  const folderB = path.join(workDir, 'folder-b');
  const envDir = path.join(workDir, 'env-override');
  const configPath = path.join(workDir, 'config', 'settings.json');
  fs.mkdirSync(defaultDir);
  fs.mkdirSync(folderA);
  fs.mkdirSync(folderB);
  fs.mkdirSync(envDir);

  const app1 = createDeskLensApp({
    env: {},
    configPath,
    defaultOutputDir: defaultDir,
    pickerSupported: false,
  });

  // Initial settings point to default folder
  const initial = await invokeHandler(app1.requestHandler, { method: 'GET', url: '/api/settings' });
  assert.equal(initial.status, 200);
  assert.equal(initial.json.source, 'default');
  assert.equal(initial.json.outputDir, path.resolve(defaultDir));
  assert.equal(initial.json.envOverride, false);

  // Switch to folderA
  const switchedA = await invokeHandler(app1.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: folderA },
  });
  assert.equal(switchedA.status, 200);
  assert.equal(switchedA.json.source, 'config');
  assert.equal(switchedA.json.outputDir, fs.realpathSync(folderA));

  // Save a capture into folderA
  const savedInA = await invokeHandler(app1.requestHandler, {
    method: 'POST',
    url: '/api/captures',
    body: {
      imageData: SAMPLE_JPEG_DATA_URL,
      width: 64,
      height: 48,
      deviceLabel: 'USB Camera',
    },
  });
  assert.equal(savedInA.status, 201);
  const fullPathInA = path.join(fs.realpathSync(folderA), savedInA.json.imagePath);
  assert.equal(fs.existsSync(fullPathInA), true);

  // Invalid folder update returns explicit error and does NOT lose folderA
  const badUpdate = await invokeHandler(app1.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: path.join(workDir, 'does-not-exist') },
  });
  assert.equal(badUpdate.status, 400);
  assert.match(badUpdate.json.error, /does not exist/i);
  assert.equal(app1.store.outputDir, fs.realpathSync(folderA));

  // Switch to folderB -> folderA captures remain untouched, folderB lists empty
  const switchedB = await invokeHandler(app1.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: folderB },
  });
  assert.equal(switchedB.status, 200);
  assert.equal(switchedB.json.outputDir, fs.realpathSync(folderB));
  assert.equal(fs.existsSync(fullPathInA), true, 'prior captures in old folder must not be moved or deleted');

  const listB = await invokeHandler(app1.requestHandler, { method: 'GET', url: '/api/captures?limit=20' });
  assert.equal(listB.status, 200);
  assert.deepEqual(listB.json.items, []);

  // Restart simulation: new app instance loads persisted folderB from configPath
  const appRestarted = createDeskLensApp({
    env: {},
    configPath,
    defaultOutputDir: defaultDir,
    pickerSupported: false,
  });
  const afterRestart = await invokeHandler(appRestarted.requestHandler, { method: 'GET', url: '/api/settings' });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.json.source, 'config');
  assert.equal(afterRestart.json.outputDir, fs.realpathSync(folderB));

  // Env override takes precedence over persisted config and blocks Settings mutation with 409
  const appWithEnv = createDeskLensApp({
    env: { DESKLENS_OUTPUT_DIR: envDir },
    configPath,
    defaultOutputDir: defaultDir,
    pickerSupported: false,
  });
  const envSettings = await invokeHandler(appWithEnv.requestHandler, { method: 'GET', url: '/api/settings' });
  assert.equal(envSettings.status, 200);
  assert.equal(envSettings.json.source, 'env');
  assert.equal(envSettings.json.envOverride, true);
  assert.equal(envSettings.json.envVar, 'DESKLENS_OUTPUT_DIR');
  assert.equal(envSettings.json.outputDir, path.resolve(envDir));

  const envBlocked = await invokeHandler(appWithEnv.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: folderA },
  });
  assert.equal(envBlocked.status, 409);
  assert.equal(appWithEnv.store.outputDir, path.resolve(envDir));

  // Reset to default on non-env instance
  const resetRes = await invokeHandler(appRestarted.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { reset: true },
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.json.source, 'default');
  assert.equal(resetRes.json.outputDir, path.resolve(defaultDir));
});

test('cross-day chronological listing spans midnight/year boundaries with bounded pagination and ignores untrusted files/metadata', async (t) => {
  const rootDir = makeTempDir('desklens-b2-dates-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const timestamps = [
    new Date(2025, 11, 31, 23, 58, 10),
    new Date(2025, 11, 31, 23, 59, 55),
    new Date(2026, 0, 1, 0, 0, 5),
    new Date(2026, 0, 1, 8, 15, 0),
    new Date(2026, 5, 24, 23, 59, 59),
    new Date(2026, 5, 25, 0, 0, 1),
  ];

  // Intentionally save out of chronological order so disk mtime differs from capture date/time
  const saveOrder = [2, 0, 5, 1, 4, 3];
  const savedPathsByChronoIdx = [];
  for (const idx of saveOrder) {
    const store = createCaptureStore({ outputDir: rootDir, now: () => timestamps[idx] });
    const res = await store.saveCapture({
      imageBuffer: SAMPLE_JPEG,
      mimeType: 'image/jpeg',
      deviceLabel: 'USB Camera',
      width: 320,
      height: 240,
      notes: `item-${idx}`,
    });
    savedPathsByChronoIdx[idx] = res.relativeImagePath;
  }

  // Add noise/untrusted files and bogus directories that MUST be ignored
  fs.mkdirSync(path.join(rootDir, 'not-a-date'));
  fs.mkdirSync(path.join(rootDir, '2026-02-31')); // invalid calendar date
  fs.writeFileSync(path.join(rootDir, 'not-a-date', '20260625-120000-camera-001.jpg'), SAMPLE_JPEG);
  fs.writeFileSync(path.join(rootDir, '2026-06-25', 'unrelated.jpg'), SAMPLE_JPEG);
  fs.writeFileSync(path.join(rootDir, '2026-06-25', 'notes.txt'), 'secret');

  // Tamper with one paired JSON metadata file to test untrusted JSON defense
  const newestRel = savedPathsByChronoIdx[5];
  const newestMetaPath = path.join(rootDir, newestRel.replace(/\.jpg$/, '.json'));
  fs.writeFileSync(newestMetaPath, JSON.stringify({
    captured_at: '2026-06-25T00:00:01+00:00',
    imagePath: '../../etc/passwd',
    url: 'https://evil.example/x.jpg',
    width: 320,
    height: 240,
    notes: 'safe-note',
  }));

  // Corrupt another JSON metadata file completely
  const secondRel = savedPathsByChronoIdx[4];
  fs.writeFileSync(path.join(rootDir, secondRel.replace(/\.jpg$/, '.json')), '{broken json');

  // Page 1: newest 3 across all dates
  const page1 = listCaptures(rootDir, { limit: 3, offset: 0 });
  assert.equal(page1.items.length, 3);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextOffset, 3);
  assert.deepEqual(
    page1.items.map((it) => it.imagePath),
    [savedPathsByChronoIdx[5], savedPathsByChronoIdx[4], savedPathsByChronoIdx[3]]
  );
  // Untrusted JSON fields never override imagePath/url and never leak into meta
  assert.equal(page1.items[0].imagePath, newestRel);
  assert.equal(page1.items[0].url, `/captures/${newestRel}`);
  assert.equal(page1.items[0].meta.url, undefined);
  assert.equal(page1.items[0].meta.imagePath, undefined);
  assert.deepEqual(page1.items[1].meta, {});

  // Page 2: remaining 3 spanning 2026-01-01 and 2025-12-31
  const page2 = listCaptures(rootDir, { limit: 3, offset: page1.nextOffset });
  assert.equal(page2.items.length, 3);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextOffset, null);
  assert.deepEqual(
    page2.items.map((it) => it.imagePath),
    [savedPathsByChronoIdx[2], savedPathsByChronoIdx[1], savedPathsByChronoIdx[0]]
  );
});

test('safe traversal, symlink containment, open/delete/read guards, and same-origin JSON mutation enforcement', async (t) => {
  const workDir = makeTempDir('desklens-b2-sec-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const rootDir = path.join(workDir, 'captures');
  const outsideDir = path.join(workDir, 'outside');
  const configPath = path.join(workDir, 'settings.json');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(outsideDir);

  const outsideSecretImg = path.join(outsideDir, 'secret.jpg');
  const outsideSecretJson = path.join(outsideDir, 'secret.json');
  fs.writeFileSync(outsideSecretImg, SAMPLE_JPEG);
  fs.writeFileSync(outsideSecretJson, '{"secret":true}');

  const openedTargets = [];
  const fixedDate = new Date(2026, 5, 24, 14, 30, 0);
  const app = createDeskLensApp({
    env: {},
    configPath,
    defaultOutputDir: rootDir,
    now: () => fixedDate,
    openTargetFn: (target, opts) => openedTargets.push({ target, opts }),
    pickerSupported: false,
  });

  // Create a legitimate capture
  const created = await invokeHandler(app.requestHandler, {
    method: 'POST',
    url: '/api/captures',
    headers: {
      host: 'localhost:8731',
      origin: 'http://localhost:8731',
      'sec-fetch-site': 'same-origin',
    },
    body: {
      imageData: SAMPLE_JPEG_DATA_URL,
      width: 64,
      height: 48,
      deviceLabel: 'USB Camera',
    },
  });
  assert.equal(created.status, 201);
  const validRel = created.json.imagePath;

  // Create symlinked date dir & symlinked capture file inside rootDir
  fs.symlinkSync(outsideDir, path.join(rootDir, '2026-06-23'));
  fs.symlinkSync(outsideSecretImg, path.join(rootDir, '2026-06-24', '20260624-150000-camera-001.jpg'));
  fs.writeFileSync(path.join(rootDir, '2026-06-24', 'arbitrary.jpg'), SAMPLE_JPEG);

  // Listing ignores symlinks and arbitrary filenames
  const listed = await invokeHandler(app.requestHandler, { method: 'GET', url: '/api/captures?limit=20' });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.items.map((it) => it.imagePath), [validRel]);

  // GET /captures/* blocks traversal, symlinks, JSON files, and arbitrary filenames
  assert.equal((await invokeHandler(app.requestHandler, { url: `/captures/${validRel}` })).status, 200);
  assert.equal((await invokeHandler(app.requestHandler, { url: '/captures/2026-06-24/20260624-150000-camera-001.jpg' })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, { url: '/captures/2026-06-23/20260623-120000-camera-001.jpg' })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, { url: '/captures/2026-06-24/arbitrary.jpg' })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, { url: `/captures/${validRel.replace(/\.jpg$/, '.json')}` })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, { url: '/captures/%2e%2e/outside/secret.jpg' })).status, 400);
  const dotDotRes = await invokeHandler(app.requestHandler, { url: '/captures/../outside/secret.jpg' });
  assert.ok(dotDotRes.status === 400 || dotDotRes.status === 404);
  assert.equal(dotDotRes.raw.includes('secret'), false);
  assert.equal((await invokeHandler(app.requestHandler, { url: '/captures/2026-06-20/20260620-120000-camera-001.jpg' })).status, 404);

  // POST /api/open-file opens only verified existing capture
  const openValid = await invokeHandler(app.requestHandler, {
    method: 'POST',
    url: '/api/open-file',
    body: { filePath: validRel },
  });
  assert.equal(openValid.status, 200);
  assert.equal(openedTargets.length, 1);
  assert.equal(openedTargets[0].target, fs.realpathSync(path.join(rootDir, validRel)));

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST',
    url: '/api/open-file',
    body: { filePath: '2026-06-24/20260624-150000-camera-001.jpg' },
  })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST',
    url: '/api/open-file',
    body: { filePath: '2026-06-24/arbitrary.jpg' },
  })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST',
    url: '/api/open-file',
    body: { filePath: '2026-06-20/20260620-120000-camera-001.jpg' },
  })).status, 404);

  // Replace paired JSON with symlink to outsideSecretJson -> delete MUST NOT unlink outsideSecretJson!
  const pairedJsonPath = path.join(rootDir, validRel.replace(/\.jpg$/, '.json'));
  fs.unlinkSync(pairedJsonPath);
  fs.symlinkSync(outsideSecretJson, pairedJsonPath);

  const deleted = await invokeHandler(app.requestHandler, {
    method: 'DELETE',
    url: '/api/captures',
    body: { filePath: validRel },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.deletedCount, 1, 'must delete image only and skip symlinked JSON');
  assert.equal(fs.existsSync(outsideSecretJson), true, 'outside symlink target must remain untouched');
  assert.equal(fs.existsSync(path.join(rootDir, validRel)), false);

  // Mutation security guards: host, origin, sec-fetch-site, content-type, valid JSON object
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'evil.example:8731' },
    body: { outputDir: rootDir },
  })).status, 403);

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'localhost:8731', origin: 'https://evil.example' },
    body: { outputDir: rootDir },
  })).status, 403);

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'localhost:8731', origin: 'http://localhost:9999' },
    body: { outputDir: rootDir },
  })).status, 403);

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'localhost:8731', 'sec-fetch-site': 'cross-site' },
    body: { outputDir: rootDir },
  })).status, 403);

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'localhost:8731', 'content-type': 'text/plain' },
    body: JSON.stringify({ outputDir: rootDir }),
  })).status, 415);

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'localhost:8731', 'content-type': 'application/json' },
    body: '{not-valid-json',
  })).status, 400);

  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    headers: { host: 'localhost:8731', 'content-type': 'application/json' },
    body: '["array-not-object"]',
  })).status, 400);

  assert.equal(resolveSafeCapturePath(rootDir, '../outside/secret.jpg'), null);
  assert.equal(validateLocalMutationRequest({
    headers: { host: '127.0.0.1:8731', origin: 'http://127.0.0.1:8731', 'content-type': 'application/json' },
  }).ok, true);
});

test('UI & frontend runtime: Settings-only folder change, cross-day History pagination, right-click copy, dblclick open, and full Capture save+copy without duplicate archive', async (t) => {
  const workDir = makeTempDir('desklens-b2-ui-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const folderA = path.join(workDir, 'folder-a');
  const folderB = path.join(workDir, 'folder-b');
  const configPath = path.join(workDir, 'settings.json');
  fs.mkdirSync(folderA);
  fs.mkdirSync(folderB);

  // Seed 4 cross-day captures in folderA so we verify latest-3 strip + pagination
  const dates = [
    new Date(2026, 4, 1, 10, 0, 0),
    new Date(2026, 4, 2, 11, 0, 0),
    new Date(2026, 4, 3, 12, 0, 0),
    new Date(2026, 4, 4, 13, 0, 0),
  ];
  for (const d of dates) {
    const s = createCaptureStore({ outputDir: folderA, now: () => d });
    await s.saveCapture({
      imageBuffer: SAMPLE_JPEG,
      mimeType: 'image/jpeg',
      deviceLabel: 'USB Camera',
      width: 640,
      height: 480,
    });
  }

  const openedFiles = [];
  const backend = createDeskLensApp({
    env: {},
    configPath,
    defaultOutputDir: folderA,
    openTargetFn: (target, opts) => openedFiles.push({ target, opts }),
    pickerSupported: false,
  });

  // Verify index.html keeps save folder strictly in Settings (no footer path, no Phase B placeholder)
  const indexHtml = fs.readFileSync(path.join(repoRoot, 'src/public/index.html'), 'utf8');
  const footerMatch = indexHtml.match(/<footer class="bottom-bar"[\s\S]*?<\/footer>/);
  assert.ok(footerMatch);
  assert.doesNotMatch(footerMatch[0], /saveFolder/);
  assert.doesNotMatch(indexHtml, /saveFolderPhaseB/);
  assert.match(indexHtml, /id="saveFolderDisplay"/);
  assert.match(indexHtml, /id="changeSaveFolderButton"/);
  assert.match(indexHtml, /id="saveFolderInput"/);
  assert.match(indexHtml, /id="historyLoadMoreBtn"/);

  // Build synthetic DOM environment wired directly to backend.requestHandler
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
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(val) {
        this._innerHTML = String(val);
        if (val === '') this.children = [];
      },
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
      dispatchEvent(ev) {
        ev.preventDefault ||= () => {};
        ev.stopPropagation ||= () => {};
        (listeners[ev.type] || []).forEach((fn) => fn(ev));
      },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      insertBefore(child) { child.parentNode = this; this.children.unshift(child); return child; },
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
      },
      focus() {},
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
      toDataURL() { return SAMPLE_JPEG_DATA_URL; },
    };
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
    'recentStrip', 'recentList', 'recentEmptyHint', 'historyLoadMoreBtn',
    'openFolderButton', 'settingsOpenFolderButton', 'saveFolderDisplay',
    'saveFolderSourceNote', 'changeSaveFolderButton', 'saveFolderEditor',
    'saveFolderInput', 'pickSaveFolderButton', 'resetSaveFolderButton',
    'cancelSaveFolderButton', 'applySaveFolderButton', 'saveFolderError',
  ].forEach((id) => makeEl(id));

  const statusTextEl = makeEl('', 'span');
  elementsById.get('deviceStatusPill').querySelector = () => statusTextEl;

  let capturePostCount = 0;
  async function fakeFetch(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'POST' && url === '/api/captures') {
      const payload = JSON.parse(opts.body);
      assert.equal('subject' in payload, false);
      assert.equal('difficulty' in payload, false);
      assert.equal('notes' in payload, false);
      assert.equal('exposure' in (payload.quality || {}), false);
      assert.equal('brightness' in (payload.quality || {}), false);
      assert.equal('software_adjustments' in (payload.quality || {}), false);
      assert.equal('capture_geometry' in (payload.quality || {}), false);
      capturePostCount += 1;
    }
    const headers = {
      host: '127.0.0.1:8731',
      origin: 'http://127.0.0.1:8731',
      'sec-fetch-site': 'same-origin',
      ...(opts.headers || {}),
    };
    const res = await invokeHandler(backend.requestHandler, {
      method,
      url,
      headers,
      body: opts.body !== undefined ? opts.body : null,
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => res.json,
      blob: async () => new Blob([res.buffer], { type: res.headers['content-type'] || 'image/jpeg' }),
    };
  }

  let clipboardCalls = [];
  let shouldFailClipboard = false;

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

  const sandbox = {
    window: null,
    document: fakeDocument,
    navigator: { language: 'en-US' },
    localStorage: { getItem: () => null, setItem() {} },
    devicePixelRatio: 1,
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    Event: class Event { constructor(type) { this.type = type; } },
    fetch: fakeFetch,
    Blob,
    confirm: () => true,
    setTimeout: (fn) => { return 0; },
    clearTimeout() {},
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
    'src/public/recent-handler.js',
  ];

  const context = vm.createContext(sandbox);
  for (const rel of scripts) {
    const code = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    vm.runInContext(code, context, { filename: rel });
  }

  // Override DeskLensClipboard.copyImageSource with controllable test spy
  sandbox.DeskLensClipboard.copyImageSource = async (src) => {
    clipboardCalls.push(src);
    if (shouldFailClipboard) {
      throw new Error('Clipboard permission denied');
    }
    return new Blob([SAMPLE_JPEG], { type: 'image/png' });
  };

  sandbox.AnnotationHandler.init();
  sandbox.RecentHandler.init();

  // Wait for initial async settings + captures load
  await sandbox.RecentHandler.loadSettings();
  await sandbox.RecentHandler.loadCaptures({ reset: true, limit: 2 });

  // Verify Settings displays active path and History shows latest 2 (with hasMore=true)
  assert.equal(elementsById.get('saveFolderDisplay').textContent, path.resolve(folderA));
  assert.equal(sandbox.RecentHandler.getItems().length, 2);
  assert.equal(sandbox.RecentHandler.getPaginationState().hasMore, true);
  assert.equal(elementsById.get('historyLoadMoreBtn').hidden, false);

  // Load page 2 via pagination -> 4 items total across dates, strip still capped at newest 3
  await sandbox.RecentHandler.loadCaptures({ reset: false, limit: 2 });
  assert.equal(sandbox.RecentHandler.getItems().length, 4);
  assert.equal(sandbox.RecentHandler.getPaginationState().hasMore, false);
  assert.equal(elementsById.get('recentStrip').children.length, 3);
  assert.equal(elementsById.get('recentList').children.length, 4);

  // Right-click first thumbnail copies immediately with success toast
  const firstThumb = elementsById.get('recentStrip').children[0];
  firstThumb.dispatchEvent({ type: 'contextmenu' });
  await new Promise((r) => setImmediate(r));
  assert.equal(clipboardCalls.length, 1);
  assert.equal(clipboardCalls[0], firstThumb.dataset.imageSrc);

  // Double-click first thumbnail opens existing capture natively
  firstThumb.dispatchEvent({ type: 'dblclick' });
  await new Promise((r) => setImmediate(r));
  assert.equal(openedFiles.length, 1);
  assert.ok(openedFiles[0].target.endsWith(firstThumb.dataset.imagePath));

  // Mount synthetic source & test full Capture (no crop): saves ONCE and copies image!
  const synthetic = makeEl('synth', 'canvas');
  synthetic.width = 800;
  synthetic.height = 600;
  sandbox.CameraHandler.mountSyntheticSource(synthetic, { width: 800, height: 600 });

  const fullOk = await sandbox.CameraHandler.capture();
  assert.equal(fullOk.saved, true);
  assert.equal(fullOk.copied, true);
  assert.equal(fullOk.isCropped, false);
  assert.equal(capturePostCount, 1);
  // History references the saved archive, not a second in-memory full image.
  const newEntry = sandbox.RecentHandler.getItems()[0];
  assert.equal(newEntry.imageSrc, '/captures/' + newEntry.imagePath);

  // Test full Capture when clipboard fails: saved=true, copied=false, retry button copies WITHOUT duplicate archive!
  shouldFailClipboard = true;
  const fullCopyFail = await sandbox.CameraHandler.capture();
  assert.equal(fullCopyFail.saved, true);
  assert.equal(fullCopyFail.copied, false);
  assert.equal(capturePostCount, 2);

  // Click the toast's Retry Copy fallback button
  shouldFailClipboard = false;
  const toasts = elementsById.get('toastContainer').children;
  const lastToast = toasts[toasts.length - 1];
  const retryBtn = lastToast.children.find((c) => c.className === 'toast-action-btn');
  assert.ok(retryBtn, 'copy failure toast must provide a clickable retry fallback');
  const callsBeforeRetry = clipboardCalls.length;
  retryBtn.dispatchEvent({ type: 'click' });
  await new Promise((r) => setImmediate(r));
  assert.equal(clipboardCalls.length, callsBeforeRetry + 1);
  assert.equal(capturePostCount, 2, 'retry copy must NEVER create a duplicate archive');

  // Test region crop capture also saves once, copies image, and clears crop selection
  sandbox.AnnotationHandler.state.cropBox = {
    start: { x: 0.1, y: 0.1 },
    end: { x: 0.6, y: 0.6 },
  };
  const cropOk = await sandbox.CameraHandler.capture();
  assert.equal(cropOk.saved, true);
  assert.equal(cropOk.copied, true);
  assert.equal(cropOk.isCropped, true);
  assert.equal(capturePostCount, 3);
  assert.equal(sandbox.AnnotationHandler.state.cropBox, null);

  // Test Settings folder change failure keeps old folder & shows inline error
  const badRes = await sandbox.RecentHandler.applySaveFolder('/definitely/not/a/real/desklens/dir');
  assert.equal(badRes.ok, false);
  assert.equal(elementsById.get('saveFolderError').hidden, false);
  assert.equal(elementsById.get('saveFolderDisplay').textContent, path.resolve(folderA));

  // Test Settings folder switch to folderB updates path & reloads History to empty without deleting folderA
  const switchRes = await sandbox.RecentHandler.applySaveFolder(folderB);
  assert.equal(switchRes.ok, true);
  assert.equal(elementsById.get('saveFolderDisplay').textContent, fs.realpathSync(folderB));
  assert.equal(sandbox.RecentHandler.getItems().length, 0);
  assert.equal(elementsById.get('recentStrip').children.length, 0);
});

test('archive writes reject a symlink date directory, never writing outside chosen folder', async (t) => {
  const workDir = makeTempDir('desklens-b2-write-boundary-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const root = path.join(workDir, 'archive');
  const outside = path.join(workDir, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, '2026-12-29'), 'dir');
  const store = createCaptureStore({ outputDir: root, now: () => new Date(2026, 11, 29, 12, 0, 0) });
  await assert.rejects(store.saveCapture({ imageBuffer: SAMPLE_JPEG, mimeType: 'image/jpeg', width: 10, height: 10 }), /directory|path|symlink/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('all HTTP routes reject non-loopback Host and cross-site camera GET before dispatch', async (t) => {
  const root = makeTempDir('desklens-b2-host-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = createDeskLensApp({ env: {}, configPath: path.join(root,'settings.json'), defaultOutputDir: root, pickerSupported: false });
  for (const host of ['evil.example:8731', 'evil.example@localhost:8731', 'localhost:bad']) {
    const r = await invokeHandler(app.requestHandler, { url: '/api/settings', headers: { host } });
    assert.equal(r.status, 403);
  }
  const r = await invokeHandler(app.requestHandler, { url: '/api/native-preview', headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(r.status, 403);
});
