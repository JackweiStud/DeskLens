const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture({ permission, upload, width = 640, height = 480 } = {}) {
  const calls = [], timers = new Set(), messages = [], saved = [];
  let time = 10, recorder;
  const track = () => ({ readyState: 'live', stop() { this.readyState = 'ended'; } });
  const video = { ...track(), contentHint: '' }, audio = track(), tracks = [video];
  const canvas = { width, height, captureStream: () => ({
    getTracks: () => tracks, getVideoTracks: () => [video], addTrack: t => tracks.push(t),
  }) };
  class Recorder {
    static isTypeSupported(mime) { return mime.startsWith('video/webm'); }
    constructor(stream, options) { recorder = this; this.options = options; }
    start(ms) { assert.equal(ms, 1000); this.state = 'recording'; }
    emit(size) { this.ondataavailable?.({ data: new Blob([new Uint8Array(size)]) }); }
    stop() {
      assert.equal(this.state, 'recording');
      this.state = 'inactive';
      queueMicrotask(() => { this.emit(2); this.onstop?.(); });
    }
  }
  const camera = { state: { connectionStatus: 'live', firstFrameReady: true, sessionGeneration: 1 },
    createRecordingFrame: () => ({ canvas, draw() {} }), thumbnail: () => 'thumbnail' };
  const mic = { getAudioTracks: () => [audio], getTracks: () => [audio] };
  const context = {
    DeskLensUiLogic: require('../src/public/ui-logic.js'),
    MediaRecorder: Recorder, CameraHandler: camera, performance: { now: () => time },
    UI: { t: key => key, showToast: key => messages.push(key), log() {}, elements: {} },
    RecentHandler: { addRecentCapture: data => saved.push(data) },
    navigator: { mediaDevices: { getUserMedia: async opts => {
      calls.push({ url: 'permission', body: opts });
      return permission ? permission(mic) : mic;
    } } },
    setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); },
    setTimeout, clearTimeout, AbortSignal, Blob, console,
    fetch: async (url, options) => {
      const body = options.body instanceof Blob ? options.body : JSON.parse(options.body);
      calls.push({ url, body });
      if (url.includes('/chunk/') && upload) await upload();
      return { ok: true, json: async () => ({ id: 'fixture', next: Number(url.split('/').pop()) + 1,
        imagePath: 'video.webm', meta: body }) };
    },
  };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/public/recording-handler.js'), 'utf8'), context);
  return { handler: context.RecordingHandler, calls, timers, video, audio, messages, camera, saved,
    get recorder() { return recorder; }, advance(ms) { time += ms; for (const fn of timers) fn(); } };
}

test('silent by default, duplicate actions suppressed, drains final event after ordered ACKs', async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ upload: () => wait });
  await Promise.all([f.handler.start(), f.handler.start()]);
  f.recorder.emit(10);
  f.recorder.emit(20);
  f.advance(2456);
  f.handler.stop();
  f.handler.stop();
  await flush();
  assert.deepEqual(f.calls.map(c => c.url), ['/api/recordings/start', '/api/recordings/fixture/chunk/0']);
  assert.equal(f.video.readyState, 'ended');
  release();
  await flush();
  assert.deepEqual(f.calls.slice(1, 4).map(c => c.body.size), [10, 20, 2]);
  assert.equal(f.calls.at(-1).body.bytes, 32);
  assert.equal(f.calls.at(-1).body.durationMs, 2456);
  assert.equal(f.saved.length, 1);
  assert.match(f.messages.at(-1), /record.saved/);
  assert.equal(f.timers.size, 0);
});

test('mic denial and cancelled late permission do not leave tracks or start a writer', async () => {
  const denied = fixture({ permission: async () => { throw new Error('denied'); } });
  await denied.handler.start(true);
  assert.equal(denied.calls.length, 1);
  assert.ok(denied.messages.length);
  let resolve;
  const late = fixture({ permission: mic => new Promise(done => { resolve = () => done(mic); }) });
  const starting = late.handler.start(true);
  late.handler.stop();
  resolve();
  await starting;
  assert.equal(late.audio.readyState, 'ended');
  assert.equal(late.calls.length, 1);
  assert.equal(late.timers.size, 0);
});

test('backpressure counts in-flight bytes, write failures and lost sources retain partial only', async () => {
  for (const reason of ['overflow', 'write', 'disconnect', 'encoder']) {
    const f = fixture({ upload: async () => { if (reason === 'write') throw new Error('ENOSPC'); } });
    await f.handler.start(true);
    assert.equal(f.calls[0].body.audio, true);
    assert.equal(f.calls[0].body.video, false);
    if (reason === 'overflow') {
      f.recorder.emit(8 * 1024 * 1024);
      f.recorder.emit(1);
    } else if (reason === 'write') f.recorder.emit(42);
    else if (reason === 'encoder') f.recorder.onerror(new Error('failed'));
    else {
      f.camera.state.connectionStatus = 'disconnected';
      f.advance(100);
    }
    await flush();
    assert.equal(f.saved.length, 0);
    assert.ok(f.calls.some(c => c.url.endsWith('/abort')), reason);
    assert.equal(f.video.readyState, 'ended');
    assert.equal(f.audio.readyState, 'ended');
    assert.equal(f.timers.size, 0);
    assert.ok(f.messages.length);
  }
});

test('missing encoder data, microphone loss and frozen native preview never yield a saved toast', async () => {
  for (const reason of ['mic', 'stalled', 'no-data']) {
    const f = fixture();
    f.camera.state.currentDeviceType = reason === 'stalled' ? 'native' : 'synthetic';
    await f.handler.start(true);
    if (reason === 'mic') f.audio.onended();
    else f.advance(reason === 'stalled' ? 5100 : 15100);
    await flush();
    assert.equal(f.calls.at(-1).url, '/api/recordings/fixture/abort');
    assert.equal(f.video.readyState, 'ended');
    assert.equal(f.audio.readyState, 'ended');
    assert.equal(f.saved.length, 0);
    assert.equal(f.timers.size, 0);
  }
});

test('display recording budgets actual pixel throughput; camera defaults and queue policy are unchanged', async () => {
  for (const [width, height, bits] of [[1920,1080,2073600], [3840,2160,8294400], [7680,4320,12000000], [640,480,1000000]]) {
    const f = fixture({ width, height });
    f.camera.state.currentDeviceType = 'display';
    await f.handler.start();
    assert.equal(f.recorder.options.videoBitsPerSecond, bits);
    assert.equal(f.video.contentHint, 'text');
    f.handler.interrupt();
  }
  const camera = fixture({ width: 3840, height: 2160 });
  camera.camera.state.currentDeviceType = 'webrtc';
  await camera.handler.start();
  assert.equal(camera.recorder.options.videoBitsPerSecond, undefined);
  assert.equal(camera.video.contentHint, '');
  camera.handler.interrupt();
});
