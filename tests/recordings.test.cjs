const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, PassThrough, Writable } = require('node:stream');
const test = require('node:test');
const { createDeskLensApp } = require('../src/server.cjs');

const start = { width: 1280, height: 720, microphone: false, deviceLabel: 'Fixture' };
const header = Buffer.from('1a45dfa39f428681014282847765626d', 'hex');
const first = Buffer.concat([header, Buffer.from('1f43b675ff00ff', 'hex')]);
const finish = { chunks: 1, bytes: first.length, durationMs: 1234 };
const origin = 'http://127.0.0.1:5555';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-video-'));
  const day = path.join(dir, '2026-12-29');
  const opened = [];
  const app = createDeskLensApp({ env: {}, defaultOutputDir: dir, configPath: path.join(dir, 'config'),
    now: () => new Date(2026, 11, 29, 10), openTargetFn: file => opened.push(file) });
  function request(route, data, headers = {}) {
    const binary = Buffer.isBuffer(data) || data instanceof Readable;
    const buf = binary ? data : Buffer.from(JSON.stringify(data ?? {}));
    const req = data instanceof Readable ? data : Readable.from([buf]);
    req.url = route.startsWith('/') ? route : '/api/recordings/' + route;
    req.method = data === undefined ? 'GET' : 'POST';
    req.headers = { host: origin.slice(7), origin, 'content-length': String(buf.length),
      'content-type': binary ? 'application/octet-stream' : 'application/json', ...headers };
    return new Promise(resolve => {
      const chunks = [];
      const res = new Writable({ write(chunk, enc, cb) { chunks.push(chunk); cb(); } });
      res.writeHead = (status, fields) => Object.assign(res, { status, fields });
      res.on('finish', () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.status, buffer, data: res.fields['content-type'].startsWith('application/json')
          ? JSON.parse(buffer) : null });
      });
      app.requestHandler(req, res);
    });
  }
  return { dir, day, request, opened, store: app.store };
}

test('ordered binary ACK, exclusive writer, final byte/count checks and canonical mixed history', async () => {
  const { request, day, opened, store } = fixture();
  const { data: { id } } = await request('start', start);
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.equal((await request(id + '/chunk/1', first)).status, 409);
  const stream = new PassThrough();
  const pending = request(id + '/chunk/0', stream, { 'content-length': String(first.length) });
  assert.equal((await request(id + '/chunk/0', first)).status, 409);
  assert.equal((await request(id + '/finish', finish)).status, 409);
  stream.end(first);
  assert.equal((await pending).data.next, 1);
  assert.equal((await request(id + '/chunk/0', first)).status, 409);
  assert.equal(store.listCaptures().items.length, 0);
  const tail = Buffer.from([0, 255, 1]);
  assert.equal((await request(id + '/chunk/1', tail)).data.next, 2);
  assert.equal((await request(id + '/finish', finish)).status, 409);
  assert.equal((await request(id + '/finish', { ...finish, chunks: 2 })).status, 409);
  const image = await store.saveCapture({ imageBuffer: first, mimeType: 'image/jpeg', width: 2, height: 2 });
  const result = await request(id + '/finish', { ...finish, chunks: 2, bytes: first.length + tail.length });
  assert.equal(result.status, 200);
  assert.equal((await request(id + '/finish', finish)).status, 404);
  const [video, still] = store.listCaptures().items;
  assert.equal(still.imagePath, image.relativeImagePath);
  assert.equal(video.kind, 'video');
  assert.equal(video.meta.durationMs, 1234);
  assert.equal(video.meta.microphone, false);
  assert.equal(video.meta.width, 1280);
  assert.match(video.imagePath, /^2026-12-29\/20261229-100000-.*\.webm$/);
  assert.equal(video.imagePath, result.data.imagePath);
  assert.deepEqual((await request(video.url)).buffer, Buffer.concat([first, tail]));
  assert.equal((await request('/api/open-file', { filePath: video.imagePath })).status, 200);
  assert.equal(opened[0], fs.realpathSync(path.join(day, path.basename(video.imagePath))));
  assert.ok(!fs.readdirSync(day).some(f => f.endsWith('.part')));
});

test('only same-origin loopback, matching content types and bounded binary uploads reach the writer', async () => {
  const { request, day } = fixture();
  for (const headers of [{ origin: '' }, { origin: origin + '/foo' }, { origin: 'http://localhost:5555' },
    { host: 'example.com' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await request('start', start, headers)).status, 403);
  }
  assert.equal((await request('start', { ...start, width: -1 })).status, 400);
  const { data: { id } } = await request('start', start);
  const url = id + '/chunk/0';
  assert.equal((await request(url, {})).status, 415);
  assert.equal((await request(url, first, { origin: '' })).status, 403);
  assert.equal((await request(url, first, { 'content-length': '8388609' })).status, 413);
  assert.equal((await request(id + '/finish', finish)).status, 404);
  assert.ok(fs.readdirSync(day)[0].endsWith('.webm.part'));
});

test('directory pinned at start, incomplete files inaccessible, abort retains bytes', async () => {
  const { request, day, store, dir } = fixture();
  const { data: { id } } = await request('start', start);
  store.setOutputDir(path.join(dir, 'other'));
  await request(id + '/chunk/0', first);
  assert.equal((await request(id + '/finish', finish)).status, 200);
  assert.equal(store.listCaptures().items.length, 0);
  store.setOutputDir(dir);
  assert.equal(store.listCaptures().items.length, 1);
  const { data: next } = await request('start', start);
  await request(next.id + '/chunk/0', first);
  assert.equal((await request(next.id + '/abort', {})).status, 200);
  const part = fs.readdirSync(day).find(n => n.endsWith('.part'));
  assert.deepEqual(fs.readFileSync(path.join(day, part)), first);
  assert.equal(store.resolveCapture('2026-12-29/' + part), null);
  assert.equal((await request(next.id + '/finish', finish)).status, 404);
});

test('reject date and destination symlinks and never publish failed writes', async () => {
  const { request, dir, day } = fixture();
  fs.symlinkSync(dir, day);
  assert.ok((await request('start', start)).status >= 400);
  const other = fixture();
  const { data: { id } } = await other.request('start', start);
  await other.request(id + '/chunk/0', first);
  const part = fs.readdirSync(other.day)[0];
  fs.symlinkSync(path.join(other.day, part), path.join(other.day, part.slice(0, -5)));
  assert.ok((await other.request(id + '/finish', finish)).status >= 400);
  assert.equal(other.store.listCaptures().items.length, 0);
  assert.ok(fs.existsSync(path.join(other.day, part)));
});

test('disk full and final fsync failure close the writer, leaving no finished video', async t => {
  const io = require('node:fs/promises');
  const open = io.open;
  let fault;
  t.mock.method(io, 'open', async (...args) => {
    const file = await open(...args);
    if (String(args[0]).endsWith('.part')) {
      const method = fault;
      file[method] = async () => { throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); };
    }
    return file;
  });
  for (fault of ['writeFile', 'sync']) {
    const { request, day, store } = fixture();
    const { data: { id } } = await request('start', start);
    const chunk = await request(id + '/chunk/0', first);
    if (fault === 'sync') {
      assert.equal(chunk.status, 200);
      assert.equal((await request(id + '/finish', finish)).status, 500);
    } else assert.equal(chunk.status, 500);
    assert.equal((await request(id + '/finish', finish)).status, 404);
    assert.equal(store.listCaptures().items.length, 0);
    assert.equal(fs.readdirSync(day).length, 1);
    assert.ok(fs.readdirSync(day)[0].endsWith('.part'));
  }
});

test('idle expiry, mismatched size, invalid signatures and traversal never publish data', async () => {
  const { store, request, day } = fixture();
  const { createRecordingStore } = require('../src/recording-store.cjs');
  const writer = createRecordingStore(store, () => new Date(2026, 11, 29), { idleMs: 10 });
  const { id } = await writer.start(start);
  await new Promise(resolve => setTimeout(resolve, 40));
  await assert.rejects(writer.finish(id, finish), { statusCode: 404 });
  for (const [body, length] of [[first, first.length + 1], [Buffer.from('fake'), 4], [first, 1]]) {
    const { data } = await request('start', start);
    assert.ok((await request(data.id + '/chunk/0', body, { 'content-length': String(length) })).status >= 400);
    assert.equal((await request(data.id + '/finish', finish)).status, 404);
  }
  assert.equal((await request('/api/recordings/../start', start)).status, 400);
  assert.ok(fs.readdirSync(day).every(f => f.endsWith('.part')));
  assert.equal(store.listCaptures().items.length, 0);
});

test('small previews round-trip separately from originals and unsafe thumbnail sources are ignored', async () => {
  const { store, request } = fixture();
  const thumbnail = 'data:image/jpeg;base64,/9j/2Q==';
  const image = await store.saveCapture({ imageBuffer: first, mimeType: 'image/jpeg', width: 2, height: 2, thumbnail });
  const { data: { id } } = await request('start', start);
  await request(id + '/chunk/0', first);
  await request(id + '/finish', { ...finish, thumbnail });
  const list = store.listCaptures().items;
  assert.equal(list.length, 2);
  assert.ok(list.every(entry => entry.meta.thumbnail === thumbnail));
  assert.deepEqual(fs.readFileSync(image.imagePath), first);
  const { sanitizeUntrustedMeta } = require('../src/capture-store.cjs');
  for (const value of ['https://invalid.example', 'data:image/svg+xml;base64,AAAA', thumbnail.repeat(5000)]) {
    assert.equal(sanitizeUntrustedMeta({ thumbnail: value }).thumbnail, undefined);
  }
});

test('header-only stops stay partial, WebM markers can span HTTP chunks', async () => {
  const { request, store } = fixture();
  const { data: { id } } = await request('start', start);
  await request(id + '/chunk/0', header);
  assert.equal((await request(id + '/finish', { ...finish, bytes: header.length })).status, 400);
  assert.equal(store.listCaptures().items.length, 0);
  const { data: next } = await request('start', start);
  for (let i = 0; i < first.length; i++) {
    const res = await request(next.id + '/chunk/' + i, first.subarray(i, i + 1));
    assert.equal(res.data.next, i + 1);
  }
  assert.equal((await request(next.id + '/finish', { ...finish, chunks: first.length })).status, 200);
});
