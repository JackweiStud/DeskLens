const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');

const { createDeskLensApp } = require('../src/server.cjs');
const { createCaptureStore, sanitizeUntrustedMeta } = require('../src/capture-store.cjs');
const { buildMp4ExportArgs, cleanupOrphanedMp4Parts } = require('../src/lifecycle-gate.cjs');
const {
  buildIdempotencyKey,
  claimCaptureForProcessing,
  completeCaptureArchive,
  failCaptureProcessing,
  recoverAbandonedClaim,
  withCaptureLock,
} = require('../src/status-lock.cjs');

const repoRoot = path.resolve(__dirname, '..');
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

async function waitForSpawn(started) {
  const deadline = Date.now() + 3000;
  while (!started() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(started(), 'expected FFmpeg to start after source hashing');
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function hasFfmpegAndFfprobe() {
  const r1 = childProcess.spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  const r2 = childProcess.spawnSync('ffprobe', ['-version'], { stdio: 'ignore' });
  return r1.status === 0 && r2.status === 0;
}

function generateSyntheticWebm(outputPath, { width = 320, height = 240, withAudio = false, durationSec = 0.4, colorMatrix } = {}) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=${durationSec}:size=${width}x${height}:rate=10`,
  ];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSec}`);
  }
  if (colorMatrix) args.push('-vf', 'scale=out_color_matrix=' + colorMatrix + ',format=yuv420p', '-colorspace', colorMatrix);
  args.push('-c:v', 'libvpx', '-b:v', '200k');
  if (withAudio) {
    args.push('-c:a', 'libopus');
  } else {
    args.push('-an');
  }
  args.push('-f', 'webm', outputPath);
  const res = childProcess.spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0) {
    throw new Error(`Failed to synthesize WebM: ${res.stderr || res.error?.message}`);
  }
}

function probeMedia(filePath) {
  const res = childProcess.spawnSync('ffprobe', [
    '-v', 'error',
    '-show_streams',
    '-show_format',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8', timeout: 10000 });
  assert.equal(res.status, 0, `ffprobe failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function invokeHandler(handler, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  const payload = body === null
    ? null
    : Buffer.isBuffer(body)
      ? body
      : typeof body === 'string'
        ? Buffer.from(body, 'utf8')
        : Buffer.from(JSON.stringify(body), 'utf8');

  const req = payload ? Readable.from([payload]) : Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = {
    host: '127.0.0.1:8731',
    origin: 'http://127.0.0.1:8731',
    'sec-fetch-site': 'same-origin',
    ...(payload && !headers['content-type'] ? { 'content-type': 'application/json' } : {}),
    ...(payload && !headers['content-length'] ? { 'content-length': String(payload.length) } : {}),
    ...headers,
  };
  req.socket = { remoteAddress: '127.0.0.1' };

  return new Promise((resolve) => {
    const chunks = [];
    let status = 200;
    let resHeaders = {};
    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    res.writeHead = (code, hdrs = {}) => {
      status = code;
      resHeaders = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
      res.headersSent = true;
    };
    res.on('finish', () => {
      const buffer = Buffer.concat(chunks);
      let json = null;
      if ((resHeaders['content-type'] || '').includes('application/json')) {
        try { json = JSON.parse(buffer.toString('utf8')); } catch (_) {}
      }
      resolve({ status, headers: resHeaders, buffer, json });
    });
    handler(req, res);
  });
}

function makeFakeRecordingName(dateStr = '20261230-120000', hex = 'a'.repeat(32)) {
  return `${dateStr}-recording-${hex}-001.webm`;
}

function writeVideoFixture(rootDir, dateDir, fileName, webmBytes, metaObj) {
  const dirPath = path.join(rootDir, dateDir);
  fs.mkdirSync(dirPath, { recursive: true });
  const webmPath = path.join(dirPath, fileName);
  fs.writeFileSync(webmPath, webmBytes);
  const baseName = path.parse(fileName).name;
  const metaPath = path.join(dirPath, `${baseName}.json`);
  if (metaObj !== null) {
    fs.writeFileSync(metaPath, JSON.stringify(metaObj, null, 2) + '\n', 'utf8');
  }
  return {
    relativePath: `${dateDir}/${fileName}`,
    webmPath,
    metaPath,
    mp4Path: path.join(dirPath, `${baseName}.mp4`),
  };
}

function makeFakeProc() {
  const proc = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.signals = [];
  proc.kill = (sig = 'SIGTERM') => {
    proc.killed = true;
    proc.signals.push(sig);
    return true;
  };
  return proc;
}

test('real FFmpeg exports audio, silent, and odd-dimension WebM to decodable MP4 without touching originals or duplicating list items', {
  skip: !hasFfmpegAndFfprobe(),
}, async (t) => {
  const root = makeTempDir('desklens-v14-ffmpeg-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const opened = [];
  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
    openTargetFn: (target) => opened.push(target),
  });

  const dateDir = '2026-12-30';
  fs.mkdirSync(path.join(root, dateDir), { recursive: true });

  const cases = [
    { name: makeFakeRecordingName('20261230-100001', '1'.repeat(32)), width: 320, height: 240, withAudio: true, colorMatrix: 'bt709' },
    { name: makeFakeRecordingName('20261230-100002', '2'.repeat(32)), width: 320, height: 240, withAudio: false },
    { name: makeFakeRecordingName('20261230-100003', '3'.repeat(32)), width: 321, height: 241, withAudio: false },
  ];

  for (const c of cases) {
    const webmPath = path.join(root, dateDir, c.name);
    generateSyntheticWebm(webmPath, { width: c.width, height: c.height, withAudio: c.withAudio, colorMatrix: c.colorMatrix });
    const baseName = path.parse(c.name).name;
    fs.writeFileSync(
      path.join(root, dateDir, `${baseName}.json`),
      JSON.stringify({
        started_at: '2026-12-30T10:00:00+08:00',
        captured_at: '2026-12-30T10:00:01+08:00',
        source: 'recording',
        status: 'unprocessed',
        width: c.width,
        height: c.height,
        microphone: c.withAudio,
        durationMs: 400,
      }, null, 2) + '\n'
    );

    const rel = `${dateDir}/${c.name}`;
    const originalHash = sha256File(webmPath);

    const exported = await invokeHandler(app.requestHandler, {
      method: 'POST',
      url: '/api/captures/export-mp4',
      body: { filePath: rel },
    });
    assert.equal(exported.status, 200, `export failed for ${c.name}: ${JSON.stringify(exported.json)}`);
    assert.equal(exported.json.ok, true);
    assert.equal(exported.json.alreadyExisted, false);
    assert.equal(exported.json.mp4Path, `${dateDir}/${baseName}.mp4`);

    // Original WebM byte-for-byte unchanged
    assert.equal(sha256File(webmPath), originalHash);

    // Probe real MP4 output + verify true faststart (moov atom before mdat atom)
    const mp4Full = path.join(root, dateDir, `${baseName}.mp4`);
    assert.ok(fs.existsSync(mp4Full));
    const mp4Bytes = fs.readFileSync(mp4Full);
    const moovIdx = mp4Bytes.indexOf(Buffer.from('moov'));
    const mdatIdx = mp4Bytes.indexOf(Buffer.from('mdat'));
    assert.ok(moovIdx > 0 && mdatIdx > 0 && moovIdx < mdatIdx, `MP4 must be faststart (moov ${moovIdx} < mdat ${mdatIdx})`);
    const probed = probeMedia(mp4Full);
    const vStream = probed.streams.find((s) => s.codec_type === 'video');
    const aStream = probed.streams.find((s) => s.codec_type === 'audio');
    assert.ok(vStream, 'MP4 must contain video stream');
    assert.equal(vStream.codec_name, 'h264');
    assert.equal(vStream.pix_fmt, 'yuv420p');
    if (c.colorMatrix) {
      assert.equal(probeMedia(webmPath).streams[0].color_space, c.colorMatrix);
      assert.equal(vStream.color_space, c.colorMatrix);
    }
    assert.equal(vStream.width % 2, 0, 'MP4 width must be even');
    assert.equal(vStream.height % 2, 0, 'MP4 height must be even');
    if (c.width === 321) {
      assert.equal(vStream.width, 322);
      assert.equal(vStream.height, 242);
    }
    if (c.withAudio) {
      assert.ok(aStream, 'audio WebM must preserve audio stream in MP4');
      assert.equal(aStream.codec_name, 'aac');
    } else {
      assert.equal(aStream, undefined, 'silent WebM must export cleanly without audio stream');
    }

    // Re-calling export reports alreadyExisted without re-encoding
    const second = await invokeHandler(app.requestHandler, {
      method: 'POST',
      url: '/api/captures/export-mp4',
      body: { filePath: rel },
    });
    assert.equal(second.status, 200);
    assert.equal(second.json.alreadyExisted, true);

    // Open MP4 variant resolves and opens canonical .mp4
    const openRes = await invokeHandler(app.requestHandler, {
      method: 'POST',
      url: '/api/open-file',
      body: { filePath: rel, variant: 'mp4' },
    });
    assert.equal(openRes.status, 200);
    assert.equal(openRes.json.variant, 'mp4');
    assert.equal(opened.at(-1), fs.realpathSync(mp4Full));

    // Resolve path returns verified canonical absolute paths for webm and mp4
    const webmPathRes = await invokeHandler(app.requestHandler, {
      method: 'POST',
      url: '/api/captures/path',
      body: { filePath: rel, variant: 'webm' },
    });
    assert.equal(webmPathRes.status, 200);
    assert.equal(webmPathRes.json.path, fs.realpathSync(webmPath));

    const mp4PathRes = await invokeHandler(app.requestHandler, {
      method: 'POST',
      url: '/api/captures/path',
      body: { filePath: rel, variant: 'mp4' },
    });
    assert.equal(mp4PathRes.status, 200);
    assert.equal(mp4PathRes.json.path, fs.realpathSync(mp4Full));
  }

  // listCaptures must have exactly 3 items (no duplicate .mp4 rows) and hasMp4 === true
  const listed = await invokeHandler(app.requestHandler, {
    method: 'GET',
    url: '/api/captures?limit=20',
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.items.length, 3);
  assert.ok(listed.json.items.every((it) => it.kind === 'video' && it.hasMp4 === true));

  // Linked safe delete removes .webm, .json, and sibling .mp4 together
  const targetRel = `${dateDir}/${cases[0].name}`;
  const targetBase = path.parse(cases[0].name).name;
  const delRes = await invokeHandler(app.requestHandler, {
    method: 'DELETE',
    url: '/api/captures',
    body: { filePath: targetRel },
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.deletedMp4, true);
  assert.equal(fs.existsSync(path.join(root, dateDir, cases[0].name)), false);
  assert.equal(fs.existsSync(path.join(root, dateDir, `${targetBase}.json`)), false);
  assert.equal(fs.existsSync(path.join(root, dateDir, `${targetBase}.mp4`)), false);
});

test('MP4 export guards: concurrency 409, ENOENT 503, timeout SIGTERM->SIGKILL, delete-during-export 409, source/folder change, and orphan cleanup', async (t) => {
  const root = makeTempDir('desklens-v14-export-guards-');
  const otherDir = makeTempDir('desklens-v14-export-other-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  });

  // Verify buildMp4ExportArgs contains required flags
  const args = buildMp4ExportArgs({ inputPath: '/in.webm', outputPartPath: '/out.part' });
  assert.ok(args.includes('0:v:0') && args.includes('0:a?'));
  assert.ok(args.includes('pad=ceil(iw/2)*2:ceil(ih/2)*2'));
  assert.ok(args.includes('libx264') && args.includes('yuv420p'));
  assert.equal(args[args.indexOf('-crf')+1], '18');
  const tagged = buildMp4ExportArgs({inputPath: '/in.webm', outputPartPath: '/out.part', colorMatrix: 'bt709'});
  assert.equal(tagged[tagged.indexOf('-vf')+1], 'setparams=colorspace=bt709,pad=ceil(iw/2)*2:ceil(ih/2)*2');
  assert.ok(args.includes('+faststart') && args.includes('aac') && args.includes('-f') && args.includes('mp4'));

  // 1. Missing ffmpeg -> 503 and no stray .part
  const missingApp = createDeskLensApp({
    env: {},
    configPath: path.join(root, 's1.json'),
    defaultOutputDir: root,
    exportSpawn: () => {
      const p = makeFakeProc();
      setImmediate(() => p.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })));
      return p;
    },
  });
  const vid1 = writeVideoFixture(root, '2026-12-30', makeFakeRecordingName('20261230-110001', 'a'.repeat(32)), Buffer.from('webm-bytes'), { status: 'unprocessed' });
  const missRes = await invokeHandler(missingApp.requestHandler, {
    method: 'POST',
    url: '/api/captures/export-mp4',
    body: { filePath: vid1.relativePath },
  });
  assert.equal(missRes.status, 503);
  assert.equal(missRes.json.code, 'ffmpeg_missing');
  assert.equal(fs.readdirSync(path.join(root, '2026-12-30')).some((f) => f.endsWith('.part')), false);

  // 2. Concurrent export 409 + delete-during-export 409 + folder switch cancels & cleans part
  let spawnedProcs = [];
  let lastPartPath = '';
  const controlledApp = createDeskLensApp({
    env: {},
    configPath: path.join(root, 's2.json'),
    defaultOutputDir: root,
    killGraceMs: 25,
    exportTimeoutMs: 5000,
    exportSpawn: (_cmd, spawnArgs) => {
      lastPartPath = spawnArgs.at(-1);
      fs.writeFileSync(lastPartPath, Buffer.from('partial-mp4'));
      const p = makeFakeProc();
      p.kill = (sig) => {
        p.killed = true;
        p.signals.push(sig);
        setImmediate(() => p.emit('close', null, sig));
        return true;
      };
      spawnedProcs.push(p);
      return p;
    },
  });

  const exportPromise = invokeHandler(controlledApp.requestHandler, {
    method: 'POST',
    url: '/api/captures/export-mp4',
    body: { filePath: vid1.relativePath },
  });
  await waitForSpawn(() => spawnedProcs.length);
  assert.equal(spawnedProcs.length, 1);

  // Second concurrent export rejected with 409 export_busy
  const busyRes = await invokeHandler(controlledApp.requestHandler, {
    method: 'POST',
    url: '/api/captures/export-mp4',
    body: { filePath: vid1.relativePath },
  });
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.json.code, 'export_busy');

  // Deleting video during active export rejected with 409 export_in_progress
  const delDuring = await invokeHandler(controlledApp.requestHandler, {
    method: 'DELETE',
    url: '/api/captures',
    body: { filePath: vid1.relativePath },
  });
  assert.equal(delDuring.status, 409);
  assert.equal(delDuring.json.code, 'export_in_progress');

  // Switching folder cancels export, waits for FFmpeg exit, cleans part, and never publishes MP4
  const switchRes = await invokeHandler(controlledApp.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: otherDir },
  });
  assert.equal(switchRes.status, 200);
  const cancelledRes = await exportPromise;
  assert.equal(cancelledRes.status, 409);
  assert.equal(cancelledRes.json.code, 'export_cancelled');
  assert.equal(fs.existsSync(vid1.mp4Path), false);
  assert.equal(fs.existsSync(lastPartPath), false);
  assert.equal(fs.readFileSync(vid1.webmPath, 'utf8'), 'webm-bytes');

  // 3. Timeout triggers SIGTERM -> SIGKILL escalation and cleans part
  let stuckProc;
  const timeoutApp = createDeskLensApp({
    env: {},
    configPath: path.join(root, 's3.json'),
    defaultOutputDir: root,
    exportTimeoutMs: 30,
    killGraceMs: 25,
    exportSpawn: (_cmd, spawnArgs) => {
      const part = spawnArgs.at(-1);
      fs.writeFileSync(part, Buffer.from('partial'));
      stuckProc = makeFakeProc();
      stuckProc.kill = (sig) => {
        stuckProc.killed = true;
        stuckProc.signals.push(sig);
        if (sig === 'SIGKILL') {
          setImmediate(() => stuckProc.emit('close', null, 'SIGKILL'));
        }
        return true;
      };
      return stuckProc;
    },
  });
  const timeoutRes = await invokeHandler(timeoutApp.requestHandler, {
    method: 'POST',
    url: '/api/captures/export-mp4',
    body: { filePath: vid1.relativePath },
  });
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.json.code, 'export_timeout');
  assert.deepEqual(stuckProc.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(fs.existsSync(vid1.mp4Path), false);

  // 4. Source inode replaced mid-export refuses publish
  const swappedApp = createDeskLensApp({
    env: {},
    configPath: path.join(root, 's4.json'),
    defaultOutputDir: root,
    exportSpawn: (_cmd, spawnArgs) => {
      const part = spawnArgs.at(-1);
      fs.writeFileSync(part, Buffer.from('valid-looking-mp4'));
      const p = makeFakeProc();
      setImmediate(() => {
        // Replace source file with a new inode
        fs.unlinkSync(vid1.webmPath);
        fs.writeFileSync(vid1.webmPath, Buffer.from('swapped-webm-new-inode'));
        p.emit('close', 0, null);
      });
      return p;
    },
  });
  const swapRes = await invokeHandler(swappedApp.requestHandler, {
    method: 'POST',
    url: '/api/captures/export-mp4',
    body: { filePath: vid1.relativePath },
  });
  assert.equal(swapRes.status, 409);
  assert.equal(swapRes.json.code, 'source_changed');
  assert.equal(fs.existsSync(vid1.mp4Path), false);

  // 5. Orphan cleanup removes ONLY dead-PID mp4 parts, preserves live-PID mp4 parts and .webm.part recovery files
  const dayDir = path.join(root, '2026-12-30');
  const deadPart = path.join(dayDir, `.foo.desklens-mp4-999999-${crypto.randomUUID()}.part`);
  const livePart = path.join(dayDir, `.foo.desklens-mp4-${process.pid}-${crypto.randomUUID()}.part`);
  const recPart = path.join(dayDir, `${makeFakeRecordingName('20261230-110009', 'f'.repeat(32))}.part`);
  fs.writeFileSync(deadPart, 'dead');
  fs.writeFileSync(livePart, 'live');
  fs.writeFileSync(recPart, 'recording-recovery');

  const removed = cleanupOrphanedMp4Parts(root);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(deadPart), false);
  assert.equal(fs.existsSync(livePart), true);
  assert.equal(fs.existsSync(recPart), true);
});

test('unified lifecycle mutex: multi-tab leases, unverified disconnect block, stale generation ignored, native/recording preemption awaits FFmpeg exit', async (t) => {
  const root = makeTempDir('desklens-v14-lifecycle-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let clockMs = 1_700_000_000_000;
  let exportProc = null;
  let exportExitedAt = 0;
  let nativeStartedAt = 0;

  const fakePreviewManager = (() => {
    const sessions = new Map();
    let exitingCount = 0;
    return {
      sessions,
      getActiveProcessCount: () => sessions.size + exitingCount,
      setExitingCount: (n) => { exitingCount = n; },
      startSession: ({ deviceIndex, deviceLabel }) => {
        nativeStartedAt = Date.now();
        const s = { id: 'nat-1', deviceIndex, deviceLabel, fps: 20 };
        sessions.set(s.id, s);
        return s;
      },
      stopSession: (id) => sessions.delete(id),
      stopAll: () => sessions.clear(),
      getSession: (id) => sessions.get(id) || null,
      touchSession: (id) => sessions.get(id) || null,
      attachStream: () => {},
    };
  })();

  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
    now: () => new Date(clockMs),
    leaseTtlMs: 5000,
    unverifiedHoldMs: 10000,
    previewManager: fakePreviewManager,
    exportSpawn: (_cmd, spawnArgs) => {
      fs.writeFileSync(spawnArgs.at(-1), Buffer.from('mp4-data'));
      const p = makeFakeProc();
      p.kill = (sig) => {
        p.killed = true;
        p.signals.push(sig);
        setTimeout(() => {
          exportExitedAt = Date.now();
          p.emit('close', null, sig);
        }, 35);
        return true;
      };
      exportProc = p;
      return p;
    },
  });

  const vid = writeVideoFixture(root, '2026-12-30', makeFakeRecordingName('20261230-120000', 'b'.repeat(32)), Buffer.from('webm'), { status: 'unprocessed' });

  // Multi-tab: Tab A live, Tab B live -> Tab A releases -> still blocked by Tab B
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-A', generation: 2, state: 'live', sourceType: 'webrtc' },
  })).status, 200);
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-B', generation: 1, state: 'live', sourceType: 'display' },
  })).status, 200);

  // Stale generation (1 < 2) cannot release Tab A
  const staleRes = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-A', generation: 1, state: 'idle', sourceType: 'webrtc' },
  });
  assert.equal(staleRes.json.ignored, true);

  // Release Tab A with gen 3 -> Tab B still active -> export blocked
  await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-A', generation: 3, state: 'idle', sourceType: 'webrtc' },
  });
  const blockedByB = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4',
    body: { filePath: vid.relativePath },
  });
  assert.equal(blockedByB.status, 409);
  assert.equal(blockedByB.json.code, 'capture_active');

  // Advance clock past TTL (5000ms) into unverified hold window (5000..15000ms): MUST STILL BLOCK!
  clockMs += 7000;
  const blockedUnverified = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4',
    body: { filePath: vid.relativePath },
  });
  assert.equal(blockedUnverified.status, 409);
  assert.equal(blockedUnverified.json.blockingReasons[0].code, 'client_lease_unverified');

  // Release Tab B -> now idle
  await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-B', generation: 2, state: 'idle', sourceType: 'display' },
  });

  // Exiting native preview process (sessions empty, process not yet exited) MUST STILL BLOCK export!
  fakePreviewManager.setExitingCount(1);
  const blockedNativeExit = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4',
    body: { filePath: vid.relativePath },
  });
  assert.equal(blockedNativeExit.status, 409);
  fakePreviewManager.setExitingCount(0);

  // Start MP4 export, then preempt with client capture lease -> waits until FFmpeg actually exits!
  const exp1 = invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4',
    body: { filePath: vid.relativePath },
  });
  await waitForSpawn(() => exportProc);
  assert.ok(exportProc);

  const tBeforePreempt = Date.now();
  const leasePreempt = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-C', generation: 1, state: 'reserving', sourceType: 'display' },
  });
  const tAfterPreempt = Date.now();
  assert.equal(leasePreempt.status, 200);
  assert.equal(leasePreempt.json.preempted, true);
  assert.ok(exportExitedAt >= tBeforePreempt && tAfterPreempt >= exportExitedAt, 'lease preemption must wait for FFmpeg exit');
  assert.equal((await exp1).status, 409);

  await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/lifecycle/lease',
    body: { clientId: 'tab-C', generation: 2, state: 'idle', sourceType: 'display' },
  });

  // Start MP4 export, then preempt with /api/recordings/start -> recording waits for FFmpeg exit & blocks further exports!
  exportExitedAt = 0;
  exportProc = null;
  const exp2 = invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4',
    body: { filePath: vid.relativePath },
  });
  await waitForSpawn(() => exportProc);

  const recStart = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/recordings/start',
    body: { width: 640, height: 480, microphone: false, deviceLabel: 'Test' },
  });
  assert.equal(recStart.status, 201);
  assert.ok(exportExitedAt > 0, 'recording start must wait for FFmpeg exit');
  assert.equal((await exp2).status, 409);

  // While recording is active, export is blocked
  const blockedByRec = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4',
    body: { filePath: vid.relativePath },
  });
  assert.equal(blockedByRec.status, 409);
  assert.equal(blockedByRec.json.blockingReasons[0].code, 'recording_active');

  // Abort recording -> idle again
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: `/api/recordings/${recStart.json.id}/abort`,
    body: {},
  })).status, 200);

  // If on macOS, also verify native-preview/start waits for FFmpeg exit before starting native session
  if (process.platform === 'darwin') {
    exportExitedAt = 0;
    exportProc = null;
    nativeStartedAt = 0;
    const exp3 = invokeHandler(app.requestHandler, {
      method: 'POST', url: '/api/captures/export-mp4',
      body: { filePath: vid.relativePath },
    });
    await waitForSpawn(() => exportProc);
    const natStart = await invokeHandler(app.requestHandler, {
      method: 'POST', url: '/api/native-preview/start',
      body: { deviceIndex: 0, deviceLabel: 'Cam' },
    });
    assert.equal(natStart.status, 201);
    assert.ok(exportExitedAt > 0 && nativeStartedAt >= exportExitedAt, 'native preview must start only after FFmpeg exits');
    assert.equal((await exp3).status, 409);
    fakePreviewManager.stopAll();
  }
});

test('dual-process mock consumer: competing processes share lock, only one claims, preserves all video fields, crash-before-writeback retries idempotently, processing blocks delete/undo, archived deletes local only, bad JSON refuses write', async (t) => {
  const root = makeTempDir('desklens-v14-dualproc-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
  });

  // Rich video metadata with fields that sanitizeUntrustedMeta does NOT keep by default
  const vid = writeVideoFixture(
    root,
    '2026-12-30',
    makeFakeRecordingName('20261230-140000', 'c'.repeat(32)),
    Buffer.from('webm-payload'),
    {
      started_at: '2026-12-30T14:00:00+08:00',
      captured_at: '2026-12-30T14:01:00+08:00',
      source: 'recording',
      width: 1920,
      height: 1080,
      bytes: 123456,
      chunks: 7,
      durationMs: 60000,
      microphone: true,
      thumbnail: 'data:image/jpeg;base64,/9j/2Q==',
      custom_external_field: { keepMe: 42 },
      // Notice: legacy file without status field -> treated as unprocessed!
    }
  );

  // Queue via UI API
  const qRes = await invokeHandler(app.requestHandler, {
    method: 'POST',
    url: '/api/captures/status',
    body: { filePaths: [vid.relativePath], status: 'queued' },
  });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.json.updated.length, 1);
  const firstIdemKey = qRes.json.updated[0].idempotency_key;
  assert.equal(firstIdemKey, buildIdempotencyKey(vid.relativePath));

  // Verify ALL original video fields are preserved on disk
  const afterQueue = JSON.parse(fs.readFileSync(vid.metaPath, 'utf8'));
  assert.equal(afterQueue.status, 'queued');
  assert.equal(afterQueue.started_at, '2026-12-30T14:00:00+08:00');
  assert.equal(afterQueue.bytes, 123456);
  assert.equal(afterQueue.chunks, 7);
  assert.equal(afterQueue.durationMs, 60000);
  assert.equal(afterQueue.microphone, true);
  assert.deepEqual(afterQueue.custom_external_field, { keepMe: 42 });

  // Spawn TWO real separate Node child processes racing to claim the exact same capture!
  const workerCode = `
    const { claimCaptureForProcessing } = require(${JSON.stringify(path.join(repoRoot, 'src/status-lock.cjs'))});
    (async () => {
      const res = await claimCaptureForProcessing(process.argv[1], process.argv[2], { agentId: process.argv[3] });
      process.stdout.write(JSON.stringify(res));
    })();
  `;
  const runWorker = (agentId) => new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ['-e', workerCode, root, vid.relativePath, agentId], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`Worker exited ${code}: ${err}`));
      resolve(JSON.parse(out));
    });
  });

  const [w1, w2] = await Promise.all([runWorker('agent-1'), runWorker('agent-2')]);
  const winners = [w1, w2].filter((r) => r.claimed);
  const losers = [w1, w2].filter((r) => !r.claimed);
  assert.equal(winners.length, 1, 'exactly one competing process must win the claim');
  assert.equal(losers.length, 1);
  const claimId = winners[0].claimId;
  assert.equal(winners[0].idempotencyKey, firstIdemKey);

  // While processing: UI undo is skipped, UI re-queue is skipped, DELETE returns 409 in_processing
  const undoWhileProc = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/status',
    body: { filePaths: [vid.relativePath], status: 'unprocessed' },
  });
  assert.equal(undoWhileProc.json.updated.length, 0);
  assert.equal(undoWhileProc.json.skipped[0].reason, 'in_processing');

  const delWhileProc = await invokeHandler(app.requestHandler, {
    method: 'DELETE', url: '/api/captures',
    body: { filePath: vid.relativePath },
  });
  assert.equal(delWhileProc.status, 409);
  assert.equal(delWhileProc.json.code, 'in_processing');

  // Wrong claimId cannot complete or fail
  const wrongClaim = await completeCaptureArchive(root, vid.relativePath, { claimId: 'wrong-id', archiveRef: 'https://notes.local/1' });
  assert.equal(wrongClaim.completed, false);
  assert.equal(wrongClaim.reason, 'claim_mismatch');

  // Simulate external archive write succeeded, then crash BEFORE JSON write-back -> fail with short reason
  const externalArchiveDb = new Map();
  function upsertExternalArchive(idempotencyKey, payload) {
    if (!externalArchiveDb.has(idempotencyKey)) {
      externalArchiveDb.set(idempotencyKey, { id: `ext-${externalArchiveDb.size + 1}`, writes: 1, payload });
    }
    return externalArchiveDb.get(idempotencyKey);
  }
  upsertExternalArchive(firstIdemKey, { title: 'Fraction division' });
  const failRes = await failCaptureProcessing(root, vid.relativePath, {
    claimId,
    reason: '暂未入库 · 连接超时',
  });
  assert.equal(failRes.failed, true);

  // Manual retry via UI: failed -> queued, MUST reuse exact same idempotency_key!
  const retryRes = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/status',
    body: { filePaths: [vid.relativePath], status: 'queued' },
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.json.updated[0].idempotency_key, firstIdemKey);

  // Second claim + idempotent external upsert + completeArchive
  const claim2 = await claimCaptureForProcessing(root, vid.relativePath, { agentId: 'agent-retry' });
  assert.equal(claim2.claimed, true);
  assert.equal(claim2.idempotencyKey, firstIdemKey);
  const extRecord = upsertExternalArchive(claim2.idempotencyKey, { title: 'Fraction division' });
  assert.equal(externalArchiveDb.size, 1, 'idempotent retry must archive externally ONLY ONCE');

  const doneRes = await completeCaptureArchive(root, vid.relativePath, {
    claimId: claim2.claimId,
    archiveRef: `https://notes.example/${extRecord.id}`,
    subject: '分数与除法',
    notes: '重点错题',
  });
  assert.equal(doneRes.completed, true);

  // Verify ALL original video fields STILL intact after full 5-state round-trip!
  const finalMeta = JSON.parse(fs.readFileSync(vid.metaPath, 'utf8'));
  assert.equal(finalMeta.status, 'archived');
  assert.equal(finalMeta.bytes, 123456);
  assert.equal(finalMeta.chunks, 7);
  assert.equal(finalMeta.durationMs, 60000);
  assert.equal(finalMeta.microphone, true);
  assert.deepEqual(finalMeta.custom_external_field, { keepMe: 42 });
  assert.equal(finalMeta.subject, '分数与除法');

  // Archived item cannot be overwritten by UI
  const requeueArchived = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/status',
    body: { filePaths: [vid.relativePath], status: 'queued' },
  });
  assert.equal(requeueArchived.json.updated.length, 0);
  assert.equal(requeueArchived.json.skipped[0].reason, 'already_archived');

  // Deleting archived item deletes ONLY local files; external archive record remains untouched!
  const delArchived = await invokeHandler(app.requestHandler, {
    method: 'DELETE', url: '/api/captures',
    body: { filePath: vid.relativePath },
  });
  assert.equal(delArchived.status, 200);
  assert.equal(fs.existsSync(vid.webmPath), false);
  assert.equal(externalArchiveDb.size, 1);

  // Bad JSON / symlink JSON / oversized JSON MUST refuse write, while missing JSON (ENOENT) can be backfilled
  const dateDir = '2026-12-29';
  fs.mkdirSync(path.join(root, dateDir), { recursive: true });

  const missingJsonImg = path.join(root, dateDir, '20261229-090001-camera-001.jpg');
  fs.writeFileSync(missingJsonImg, SAMPLE_JPEG);
  const corruptImg = path.join(root, dateDir, '20261229-090002-camera-001.jpg');
  const corruptJson = path.join(root, dateDir, '20261229-090002-camera-001.json');
  fs.writeFileSync(corruptImg, SAMPLE_JPEG);
  fs.writeFileSync(corruptJson, '{not valid json!!!');

  const outsideTarget = path.join(root, 'outside.json');
  fs.writeFileSync(outsideTarget, JSON.stringify({ status: 'unprocessed' }));
  const symlinkImg = path.join(root, dateDir, '20261229-090003-camera-001.jpg');
  const symlinkJson = path.join(root, dateDir, '20261229-090003-camera-001.json');
  fs.writeFileSync(symlinkImg, SAMPLE_JPEG);
  fs.symlinkSync(outsideTarget, symlinkJson);

  const mixedRes = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/status',
    body: {
      filePaths: [
        `${dateDir}/20261229-090001-camera-001.jpg`,
        `${dateDir}/20261229-090002-camera-001.jpg`,
        `${dateDir}/20261229-090003-camera-001.jpg`,
      ],
      status: 'queued',
    },
  });
  assert.equal(mixedRes.status, 200);
  assert.deepEqual(mixedRes.json.updated.map((u) => u.filePath), [`${dateDir}/20261229-090001-camera-001.jpg`]);
  assert.equal(mixedRes.json.skipped.length, 2);
  assert.equal(fs.readFileSync(corruptJson, 'utf8'), '{not valid json!!!', 'corrupt JSON must never be overwritten');
  assert.equal(JSON.parse(fs.readFileSync(outsideTarget, 'utf8')).status, 'unprocessed', 'symlink target must never be modified');

  // Dangerous archive_ref schemes sanitized away
  assert.equal(sanitizeUntrustedMeta({ archive_ref: 'javascript:alert(1)' }).archive_ref, undefined);
  assert.equal(sanitizeUntrustedMeta({ archive_ref: 'data:text/html,<script>' }).archive_ref, undefined);
  assert.equal(sanitizeUntrustedMeta({ archive_ref: 'https://notion.so/page-1' }).archive_ref, 'https://notion.so/page-1');
});

test('cross-day sparse filtering across >2,100 items paginates with continuation cursor without duplicates or skips', async (t) => {
  const root = makeTempDir('desklens-v14-sparse-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const days = ['2026-12-30', '2026-12-29', '2026-12-28'];
  const expectedMatches = [];

  // Create 2,150 items across 3 days (750 + 700 + 700), with 5 sparse matches spread across all 3 days including past index 2,000!
  let total = 0;
  for (let d = 0; d < days.length; d++) {
    const day = days[d];
    const dir = path.join(root, day);
    fs.mkdirSync(dir, { recursive: true });
    const count = d === 0 ? 750 : 700;
    const compactDay = day.replaceAll('-', '');

    for (let i = count; i >= 1; i--) {
      total += 1;
      const hour = String(Math.floor(i / 60)).padStart(2, '0');
      const min = String(i % 60).padStart(2, '0');
      const seq = String(i).padStart(4, '0');
      const fileName = `${compactDay}-${hour}${min}00-camera-${seq}.jpg`;
      fs.writeFileSync(path.join(dir, fileName), SAMPLE_JPEG);

      const isTarget = total === 5 || total === 900 || total === 1500 || total === 2050 || total === 2145;
      if (isTarget) {
        fs.writeFileSync(
          path.join(dir, `${compactDay}-${hour}${min}00-camera-${seq}.json`),
          JSON.stringify({
            status: 'failed',
            subject: 'geometry-needle',
            failed_reason: 'Timeout',
          })
        );
        expectedMatches.push(`${day}/${fileName}`);
      }
    }
  }
  assert.equal(total, 2150);

  const store = createCaptureStore({ outputDir: root });
  const collected = [];
  let cursor = '';
  let sawScanTruncated = false;
  let pages = 0;

  while (true) {
    pages += 1;
    assert.ok(pages <= 20, 'pagination must terminate cleanly');
    const page = store.listCaptures({
      limit: 2,
      kind: 'image',
      status: 'failed',
      q: 'geometry-needle',
      cursor,
      maxScan: 800,
    });
    if (page.scanTruncated) sawScanTruncated = true;
    for (const it of page.items) {
      collected.push(it.relativeImagePath);
    }
    if (!page.hasMore) break;
    assert.ok(page.nextCursor, 'hasMore=true must provide nextCursor');
    cursor = page.nextCursor;
  }

  assert.equal(sawScanTruncated, true, 'must exercise scan-budget continuation cursor');
  assert.deepEqual(collected, expectedMatches, 'must find all 5 sparse matches across >2,000 items with zero duplicates and zero skips');
});

test('frontend history panel: independent recentStrip, filters, auto-refresh, stale discard, multi-select batch, and video WebM/MP4 copy path vs image copy', async (t) => {
  const root = makeTempDir('desklens-v14-ui-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
  });

  // Seed 2 images + 2 videos (one with MP4, one without MP4)
  const dateDir = '2026-12-30';
  fs.mkdirSync(path.join(root, dateDir), { recursive: true });
  const img1 = await app.store.saveCapture({ imageBuffer: SAMPLE_JPEG, mimeType: 'image/jpeg', width: 800, height: 600, subject: 'fractions', notes: 'notes1' });
  const vidNoMp4 = writeVideoFixture(root, dateDir, makeFakeRecordingName('20261230-150001', 'd'.repeat(32)), Buffer.from('webm1'), {
    status: 'failed', failed_reason: '连接超时', width: 1280, height: 720, durationMs: 5000,
  });
  const vidWithMp4 = writeVideoFixture(root, dateDir, makeFakeRecordingName('20261230-150002', 'e'.repeat(32)), Buffer.from('webm2'), {
    status: 'processing', width: 1920, height: 1080, durationMs: 8000,
  });
  fs.writeFileSync(vidWithMp4.mp4Path, Buffer.from('mp4-bytes'));
  const img2 = writeVideoFixture(root, dateDir, '20261230-150003-camera-001.jpg', SAMPLE_JPEG, {
    status: 'archived', subject: 'area', width: 1000, height: 800,
  });

  // Build lightweight DOM VM for recent-handler.js
  const elementsById = new Map();
  function makeClassList(el) {
    const set = new Set();
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? (set.delete(c), false) : (set.add(c), true)) : (force ? (set.add(c), true) : (set.delete(c), false))),
      contains: (c) => set.has(c),
      toString: () => Array.from(set).join(' '),
    };
  }
  function makeEl(id, tag = 'div') {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      id, tagName: tag.toUpperCase(), hidden: false, disabled: false, value: '', textContent: '', innerHTML: '',
      checked: false, type: '', className: '', title: '', dataset: {}, style: {}, children: [],
      classList: null,
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      remove() {},
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        const list = listeners.get(ev.type) || [];
        for (const fn of list) fn({ stopPropagation() {}, preventDefault() {}, target: this, ...ev });
      },
      closest() { return null; },
    };
    el.classList = makeClassList(el);
    if (id) elementsById.set(id, el);
    return el;
  }

  [
    'historyPopover', 'historySearchInput', 'historyKindFilter', 'historyStatusFilter',
    'historyBatchBar', 'historyBatchCount', 'historyBatchQueueBtn', 'historyBatchUndoBtn', 'historyBatchCancelBtn',
    'recentStrip', 'recentList', 'recentEmptyHint', 'historyLoadMoreBtn', 'openFolderButton',
    'settingsOpenFolderButton', 'saveFolderDisplay', 'saveFolderSourceNote', 'changeSaveFolderButton',
    'saveFolderEditor', 'saveFolderInput', 'pickSaveFolderButton', 'resetSaveFolderButton',
    'cancelSaveFolderButton', 'applySaveFolderButton', 'saveFolderError', 'toastContainer', 'logsConsole',
  ].forEach((id) => makeEl(id));

  const copiedTexts = [];
  const copiedImages = [];

  const sandbox = {
    window: null,
    document: {
      documentElement: { lang: 'en' },
      title: 'DeskLens',
      body: { dataset: {}, classList: makeClassList() },
      getElementById: (id) => elementsById.get(id) || null,
      createElement: (tag) => makeEl('', tag),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    navigator: {
      language: 'en-US',
      clipboard: {
        writeText: async (text) => { copiedTexts.push(text); },
      },
    },
    localStorage: { getItem: () => null, setItem() {} },
    Blob,
    confirm: () => true,
    setTimeout,
    clearTimeout,
    console,
    Math, Number, String, Array, Object, Set, Map, Date, Error,
    fetch: async (url, opts = {}) => {
      const res = await invokeHandler(app.requestHandler, {
        method: (opts.method || 'GET').toUpperCase(),
        url,
        headers: opts.headers || {},
        body: opts.body ?? null,
      });
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        json: async () => res.json,
        blob: async () => new Blob([res.buffer]),
      };
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  for (const rel of ['src/public/i18n.js', 'src/public/ui-logic.js', 'src/public/clipboard.js', 'src/public/ui.js', 'src/public/recent-handler.js']) {
    vm.runInContext(fs.readFileSync(path.join(repoRoot, rel), 'utf8'), ctx, { filename: rel });
  }
  sandbox.DeskLensClipboard.copyImageSource = async (src) => { copiedImages.push(src); };

  sandbox.RecentHandler.init();
  await sandbox.RecentHandler.loadStrip();
  await sandbox.RecentHandler.loadCaptures({ reset: true });

  // Strip has 3 newest unfiltered items; history has all 4
  assert.equal(sandbox.RecentHandler.getStripItems().length, 3);
  assert.equal(sandbox.RecentHandler.getItems().length, 4);
  const stripBeforeFilter = sandbox.RecentHandler.getStripItems().map((x) => x.imagePath);

  // Filter history to video + failed -> history has 1 item, recentStrip is 100% UNCHANGED!
  await sandbox.RecentHandler.setFilters({ kind: 'video', status: 'failed' });
  assert.equal(sandbox.RecentHandler.getItems().length, 1);
  assert.equal(sandbox.RecentHandler.getItems()[0].imagePath, vidNoMp4.relativePath);
  assert.deepEqual(sandbox.RecentHandler.getStripItems().map((x) => x.imagePath), stripBeforeFilter);

  // Reset filters -> check disabled checkboxes for processing & archived items
  await sandbox.RecentHandler.setFilters({ kind: 'all', status: 'all', q: '' });
  const listChildren = elementsById.get('recentList').children;
  const processingRow = listChildren.find((li) => li.dataset.imagePath === vidWithMp4.relativePath);
  const archivedRow = listChildren.find((li) => li.dataset.imagePath === img2.relativePath);
  const failedRow = listChildren.find((li) => li.dataset.imagePath === vidNoMp4.relativePath);
  assert.equal(processingRow.children[0].disabled, true, 'processing item checkbox must be disabled');
  assert.equal(archivedRow.children[0].disabled, true, 'archived item checkbox must be disabled');
  assert.equal(failedRow.children[0].disabled, false, 'failed item checkbox must be enabled for retry');

  // Select failed video -> batch bar appears -> mark pending -> status updates to queued!
  failedRow.children[0].checked = true;
  failedRow.children[0].dispatchEvent({ type: 'change' });
  assert.equal(elementsById.get('historyBatchBar').hidden, false);
  const batchRes = await sandbox.RecentHandler.updateSelectedStatus('queued');
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.updated.length, 1);
  assert.equal(sandbox.RecentHandler.getItems().find((i) => i.imagePath === vidNoMp4.relativePath).status, 'queued');

  // Video path copy: without MP4 copies verified absolute WebM path; with MP4 copies distinct WebM and MP4 paths!
  const copyWebm = await sandbox.RecentHandler.copyVideoPath(vidNoMp4.relativePath, 'webm');
  assert.equal(copyWebm.ok, true);
  assert.equal(copyWebm.path, fs.realpathSync(vidNoMp4.webmPath));
  assert.equal(copiedTexts.at(-1), fs.realpathSync(vidNoMp4.webmPath));

  const copyMp4 = await sandbox.RecentHandler.copyVideoPath(vidWithMp4.relativePath, 'mp4');
  assert.equal(copyMp4.ok, true);
  assert.equal(copyMp4.path, fs.realpathSync(vidWithMp4.mp4Path));
  assert.equal(copiedTexts.at(-1), fs.realpathSync(vidWithMp4.mp4Path));
  assert.notEqual(copyWebm.path, copyMp4.path);

  // Existing image copy still copies image data (never path)
  await sandbox.RecentHandler.copyCaptureImage(`/captures/${img1.relativeImagePath}`, img1.relativeImagePath);
  assert.equal(copiedImages.at(-1), `/captures/${img1.relativeImagePath}`);
});

test('security regression: new v1.4 routes enforce loopback, same-origin, JSON content-type, relative paths, and symlink rejection', async (t) => {
  const root = makeTempDir('desklens-v14-sec-');
  const outside = makeTempDir('desklens-v14-sec-out-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
  });

  const vid = writeVideoFixture(root, '2026-12-30', makeFakeRecordingName('20261230-160000', '9'.repeat(32)), Buffer.from('webm'), { status: 'unprocessed' });
  // Create a symlink .mp4 pointing outside the archive
  const outsideSecret = path.join(outside, 'secret.mp4');
  fs.writeFileSync(outsideSecret, 'secret');
  fs.symlinkSync(outsideSecret, vid.mp4Path);

  const routes = [
    ['/api/captures/export-mp4', { filePath: vid.relativePath }],
    ['/api/captures/status', { filePaths: [vid.relativePath], status: 'queued' }],
    ['/api/captures/path', { filePath: vid.relativePath, variant: 'webm' }],
    ['/api/lifecycle/lease', { clientId: 'tab-1', generation: 1, state: 'idle' }],
  ];

  for (const [url, body] of routes) {
    assert.equal((await invokeHandler(app.requestHandler, { method: 'POST', url, body, headers: { host: 'evil.com' } })).status, 403);
    assert.equal((await invokeHandler(app.requestHandler, { method: 'POST', url, body, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await invokeHandler(app.requestHandler, { method: 'POST', url, body, headers: { origin: 'http://evil.com' } })).status, 403);
    assert.equal((await invokeHandler(app.requestHandler, { method: 'POST', url, body, headers: { 'content-type': 'text/plain' } })).status, 415);
  }

  // Symlink .mp4 rejected by /api/captures/path, /api/open-file, and /api/captures/export-mp4
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/path', body: { filePath: vid.relativePath, variant: 'mp4' },
  })).status, 404);
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/open-file', body: { filePath: vid.relativePath, variant: 'mp4' },
  })).status, 404);
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4', body: { filePath: vid.relativePath },
  })).status, 409);

  // Path traversal rejected
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/path', body: { filePath: '../outside/secret.webm', variant: 'webm' },
  })).status, 400);
  assert.equal((await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/path', body: { filePath: '/etc/passwd', variant: 'webm' },
  })).status, 400);
});

test('red-team item_31 & item_50: folder switch while waiting for lock never deletes new folder, and deleted media never recreates orphan sidecar', async (t) => {
  const workDir = makeTempDir('desklens-v14-rt-31-50-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const dirA = path.join(workDir, 'A');
  const dirB = path.join(workDir, 'B');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);

  const fileName = makeFakeRecordingName('20261230-134000', 'e'.repeat(32));
  const vidA = writeVideoFixture(dirA, '2026-12-30', fileName, Buffer.from('video-A'), { status: 'unprocessed' });
  const vidB = writeVideoFixture(dirB, '2026-12-30', fileName, Buffer.from('video-B'), { status: 'unprocessed' });

  const app = createDeskLensApp({
    env: {},
    configPath: path.join(workDir, 'settings.json'),
    defaultOutputDir: dirA,
    cleanupOrphansOnStart: false,
  });

  // item_31: hold lock in A, start DELETE, switch folder to B, release lock -> MUST NOT delete B!
  let releaseLock;
  const held = withCaptureLock(app.store.resolveCapture(vidA.relativePath), () => new Promise((r) => { releaseLock = r; }));
  await new Promise((r) => setImmediate(r));

  const delPromise = invokeHandler(app.requestHandler, {
    method: 'DELETE',
    url: '/api/captures',
    body: { filePath: vidA.relativePath },
  });
  await new Promise((r) => setImmediate(r));

  const switchRes = await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: dirB },
  });
  assert.equal(switchRes.status, 200);

  releaseLock();
  await held;
  const delRes = await delPromise;
  assert.equal(delRes.status, 409);
  assert.equal(delRes.json.code, 'folder_changed');
  assert.equal(fs.existsSync(vidB.webmPath), true, 'new folder B file MUST NOT be deleted');
  assert.equal(fs.existsSync(vidA.webmPath), true, 'original folder A file remains intact on folder_changed');

  // item_50: switch back to A, hold lock, queue status update, delete media+meta, release lock -> MUST NOT recreate orphan JSON!
  await invokeHandler(app.requestHandler, {
    method: 'PUT',
    url: '/api/settings',
    body: { outputDir: dirA },
  });
  let releaseLock2;
  const held2 = withCaptureLock(app.store.resolveCapture(vidA.relativePath), () => new Promise((r) => { releaseLock2 = r; }));
  await new Promise((r) => setImmediate(r));

  const statusPromise = app.store.updateCaptureStatus([vidA.relativePath], 'queued');
  await new Promise((r) => setImmediate(r));
  fs.unlinkSync(vidA.webmPath);
  fs.unlinkSync(vidA.metaPath);
  releaseLock2();
  await held2;

  const statusRes = await statusPromise;
  assert.equal(statusRes.updated.length, 0);
  assert.equal(statusRes.skipped[0].reason, 'not_found');
  assert.equal(fs.existsSync(vidA.metaPath), false, 'must NEVER recreate orphan sidecar after media deletion');
});

test('red-team item_51: MP4 export refuses swapped part, concurrent existing target, failed swapped part deletion, and same-inode in-place source overwrite', async (t) => {
  for (const scenario of ['different-part', 'other-target', 'failed-new-part', 'same-inode-source']) {
    const root = makeTempDir(`desklens-v14-rt-51-${scenario}-`);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const vid = writeVideoFixture(
      root,
      '2026-12-30',
      makeFakeRecordingName('20261230-135000', '7'.repeat(32)),
      Buffer.from('original-source-webm-bytes'),
      { status: 'unprocessed' }
    );

    let proc;
    let partPath;
    const app = createDeskLensApp({
      env: {},
      configPath: path.join(root, 'settings.json'),
      defaultOutputDir: root,
      cleanupOrphansOnStart: false,
      exportSpawn: (_cmd, args) => {
        proc = makeFakeProc();
        partPath = args.at(-1);
        // Write valid bytes in-place to our pinned part file
        fs.writeFileSync(partPath, Buffer.from('original-export-bytes'));
        return proc;
      },
    });

    const expPromise = invokeHandler(app.requestHandler, {
      method: 'POST',
      url: '/api/captures/export-mp4',
      body: { filePath: vid.relativePath },
    });
    await waitForSpawn(() => proc);
    assert.ok(proc && partPath);

    if (scenario === 'different-part' || scenario === 'failed-new-part') {
      // Hold the original inode even across unlink; otherwise Linux can reuse it
      // immediately and an ownership check based only on the old number can pass.
      const originalPartInode = fs.lstatSync(partPath).ino;
      fs.unlinkSync(partPath);
      fs.writeFileSync(partPath, Buffer.from('unrelated-file-bytes'));
      assert.notEqual(fs.lstatSync(partPath).ino, originalPartInode,
        'the export must keep the original part inode pinned until cleanup');
    } else if (scenario === 'other-target') {
      fs.writeFileSync(vid.mp4Path, Buffer.from('previous-target-mp4'));
    } else if (scenario === 'same-inode-source') {
      // Overwrite source file IN-PLACE (keeps exact same dev/ino, changes content!)
      const beforeIno = fs.lstatSync(vid.webmPath).ino;
      fs.writeFileSync(vid.webmPath, Buffer.from('mutated-in-place-webm-data'));
      assert.equal(fs.lstatSync(vid.webmPath).ino, beforeIno, 'must preserve inode to test same-inode overwrite');
    }

    proc.emit('close', scenario === 'failed-new-part' ? 1 : 0, null);
    const res = await expPromise;

    if (scenario === 'different-part') {
      assert.equal(res.status, 409);
      assert.equal(res.json.code, 'part_changed');
      assert.equal(fs.existsSync(vid.mp4Path), false);
      assert.equal(fs.readFileSync(partPath, 'utf8'), 'unrelated-file-bytes', 'must NOT delete unrelated swapped part');
    } else if (scenario === 'other-target') {
      assert.equal(res.status, 409);
      assert.equal(res.json.code, 'target_exists');
      assert.equal(fs.readFileSync(vid.mp4Path, 'utf8'), 'previous-target-mp4', 'must NEVER overwrite existing target');
      assert.equal(fs.existsSync(partPath), false, 'own part file must be cleaned up');
    } else if (scenario === 'failed-new-part') {
      assert.equal(res.status, 500);
      assert.equal(fs.existsSync(vid.mp4Path), false);
      assert.equal(fs.readFileSync(partPath, 'utf8'), 'unrelated-file-bytes', 'failed cleanup must NOT delete swapped file');
    } else if (scenario === 'same-inode-source') {
      assert.equal(res.status, 409);
      assert.equal(res.json.code, 'source_changed');
      assert.equal(fs.existsSync(vid.mp4Path), false);
      assert.equal(fs.existsSync(partPath), false);
    }
  }
});

test('red-team item_33 & item_79: pre-write 64KB cap, fail-closed oversized/corrupt delete, living-PID lock never stolen past TTL, and dead-PID claim recovery to failed', async (t) => {
  const root = makeTempDir('desklens-v14-rt-33-79-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
    cleanupOrphansOnStart: false,
  });

  // 1. item_33a: 65,286-byte JSON stays <= 64KB on queue (65,473 bytes), then claim MUST refuse BEFORE exceeding 64KB!
  const bigVid = writeVideoFixture(
    root,
    '2026-12-30',
    makeFakeRecordingName('20261230-141000', '1'.repeat(32)),
    Buffer.from('webm-big'),
    { old_extra: 'a'.repeat(65270) }
  );
  const bigQueue = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/status',
    body: { filePaths: [bigVid.relativePath], status: 'queued' },
  });
  assert.equal(bigQueue.status, 200);
  assert.equal(bigQueue.json.updated.length, 1);
  assert.ok(fs.lstatSync(bigVid.metaPath).size <= 64 * 1024);

  const bigClaim = await claimCaptureForProcessing(root, bigVid.relativePath, { agentId: 'agent-big' });
  assert.equal(bigClaim.claimed, false, 'claim exceeding 64KB MUST be refused before disk write');
  assert.equal(bigClaim.reason, 'meta_too_large');
  assert.ok(fs.lstatSync(bigVid.metaPath).size <= 64 * 1024, 'metadata on disk must remain <= 64KB');
  assert.equal(JSON.parse(fs.readFileSync(bigVid.metaPath, 'utf8')).status, 'queued');

  // 2. item_33b: Already-oversized processing JSON on disk fails closed in listCaptures AND DELETE!
  fs.writeFileSync(bigVid.metaPath, JSON.stringify({ status: 'processing', old_extra: 'b'.repeat(70000) }));
  const listedBig = app.store.listCaptures({ limit: 10 });
  const bigItem = listedBig.items.find((it) => it.imagePath === bigVid.relativePath);
  assert.equal(bigItem.status, 'unknown', 'oversized JSON must NEVER be listed as unprocessed');
  assert.equal(bigItem.metaError, 'meta_too_large');
  const delBig = await invokeHandler(app.requestHandler, {
    method: 'DELETE', url: '/api/captures',
    body: { filePath: bigVid.relativePath },
  });
  assert.equal(delBig.status, 409);
  assert.equal(delBig.json.code, 'meta_too_large');
  assert.equal(fs.existsSync(bigVid.webmPath), true, 'oversized metadata capture must NOT be deleted');

  // 3. item_33c: Dead-PID claim safely recovers to `failed` preserving idempotency_key & unknown fields, while living-PID claim is NEVER stolen!
  const recVid = writeVideoFixture(
    root,
    '2026-12-30',
    makeFakeRecordingName('20261230-141005', '2'.repeat(32)),
    Buffer.from('webm-rec'),
    { status: 'queued', idempotency_key: 'desklens:v1:fixed-key', custom_keep: { ok: true }, bytes: 999 }
  );
  // Spawn a real short-lived child process to claim and then exit without calling complete/fail (simulating a real crash)
  const crashClaimCode = `
    const { claimCaptureForProcessing } = require(${JSON.stringify(path.join(repoRoot, 'src/status-lock.cjs'))});
    claimCaptureForProcessing(process.argv[1], process.argv[2], { agentId: 'crashed-agent' })
      .then((r) => { process.stdout.write(JSON.stringify({ pid: process.pid, ...r })); process.exit(0); });
  `;
  const crashChild = childProcess.spawnSync(process.execPath, ['-e', crashClaimCode, root, recVid.relativePath], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(crashChild.status, 0, crashChild.stderr);
  const crashResult = JSON.parse(crashChild.stdout);
  assert.equal(crashResult.claimed, true);

  // Confirm listCaptures flags claimantDead=true (read-only) while status is still processing
  const listedDead = app.store.listCaptures({ limit: 10 }).items.find((it) => it.imagePath === recVid.relativePath);
  assert.equal(listedDead.status, 'processing');
  assert.equal(listedDead.claimantDead, true);

  // Recover via HTTP endpoint -> safely moves to `failed`, preserves idempotency_key & custom_keep & bytes
  const recoverRes = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/recover',
    body: { filePaths: [recVid.relativePath] },
  });
  assert.equal(recoverRes.status, 200);
  assert.equal(recoverRes.json.recovered.length, 1);
  assert.equal(recoverRes.json.recovered[0].status, 'failed');
  assert.equal(recoverRes.json.recovered[0].idempotency_key, 'desklens:v1:fixed-key');

  const metaAfterRecover = JSON.parse(fs.readFileSync(recVid.metaPath, 'utf8'));
  assert.equal(metaAfterRecover.status, 'failed');
  assert.equal(metaAfterRecover.idempotency_key, 'desklens:v1:fixed-key');
  assert.deepEqual(metaAfterRecover.custom_keep, { ok: true });
  assert.equal(metaAfterRecover.bytes, 999);

  // Manual retry failed -> queued keeps exact same idempotency_key
  const retryRes = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/status',
    body: { filePaths: [recVid.relativePath], status: 'queued' },
  });
  assert.equal(retryRes.json.updated[0].idempotency_key, 'desklens:v1:fixed-key');

  // Living PID claim MUST NOT be recovered!
  const liveClaim = await claimCaptureForProcessing(root, recVid.relativePath, { agentId: 'live-agent', pid: process.pid });
  assert.equal(liveClaim.claimed, true);
  const tryRecoverLive = await recoverAbandonedClaim(root, recVid.relativePath);
  assert.equal(tryRecoverLive.recovered, false);
  assert.equal(tryRecoverLive.reason, 'claimant_alive');

  // 4. item_79: Real two-PID test — living process holding lock past TTL is NEVER stolen!
  const lockVid = writeVideoFixture(
    root,
    '2026-12-30',
    makeFakeRecordingName('20261230-141010', '3'.repeat(32)),
    Buffer.from('webm-lock'),
    { status: 'queued' }
  );
  const holderCode = `
    const { resolveSafeCapturePath } = require(${JSON.stringify(path.join(repoRoot, 'src/path-utils.cjs'))});
    const { withCaptureLock, readRawMetaForMutation, writeMetaAtomic } = require(${JSON.stringify(path.join(repoRoot, 'src/status-lock.cjs'))});
    (async () => {
      const resolved = resolveSafeCapturePath(process.argv[1], process.argv[2], { mustExist: true });
      await withCaptureLock(resolved, async (ctx) => {
        process.stdout.write('LOCKED\\n');
        await new Promise((r) => setTimeout(r, 320));
        const loaded = readRawMetaForMutation(resolved);
        loaded.data.status = 'processing';
        loaded.data.claimed_by = 'holder-A';
        writeMetaAtomic(resolved.realDateDir, resolved.baseName, loaded.metaPath, loaded.data, { lockContext: ctx });
      }, { lockTtlMs: 60, waitTimeoutMs: 1000 });
      process.stdout.write('DONE\\n');
    })();
  `;
  const holder = childProcess.spawn(process.execPath, ['-e', holderCode, root, lockVid.relativePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let out = '';
    holder.stdout.on('data', (d) => {
      out += d.toString('utf8');
      if (out.includes('LOCKED')) resolve();
    });
    holder.on('exit', (code) => { if (code !== 0) reject(new Error(`holder exited ${code}`)); });
  });

  // Wait PAST lockTtlMs (60ms -> wait 120ms) while holder PID is STILL ALIVE, then spawn competing PID B!
  await new Promise((r) => setTimeout(r, 120));
  const competitorCode = `
    const { claimCaptureForProcessing } = require(${JSON.stringify(path.join(repoRoot, 'src/status-lock.cjs'))});
    claimCaptureForProcessing(process.argv[1], process.argv[2], {
      agentId: 'competitor-B',
      lockOptions: { lockTtlMs: 60, waitTimeoutMs: 100 },
    }).then(
      (r) => process.stdout.write(JSON.stringify({ ok: true, r })),
      (err) => process.stdout.write(JSON.stringify({ ok: false, code: err.code }))
    );
  `;
  const compRes = childProcess.spawnSync(process.execPath, ['-e', competitorCode, root, lockVid.relativePath], {
    encoding: 'utf8',
    timeout: 10000,
  });
  const compOut = JSON.parse(compRes.stdout);
  assert.equal(compOut.ok, false, 'competitor PID MUST NOT steal lock from living PID past TTL');
  assert.equal(compOut.code, 'lock_timeout');

  await new Promise((resolve) => holder.on('close', resolve));
  const finalLockMeta = JSON.parse(fs.readFileSync(lockVid.metaPath, 'utf8'));
  assert.equal(finalLockMeta.claimed_by, 'holder-A');
});

function displayHarness() {
  // Load v13 display harness helper to exercise real CameraHandler + RecentHandler cleanly
  const harnessSrc = fs.readFileSync(path.join(repoRoot, 'tests/desklens-v13-display-source.test.cjs'), 'utf8')
    .split('\ntest(')[0];
  return new Function('require', '__dirname', `${harnessSrc}\nreturn { createBrowserProfile, createDisplayTestHarness, createSimulatedDisplayStream, createFakeCameraStream, flushMicrotasks };`)(
    require,
    path.join(repoRoot, 'tests')
  );
}

test('red-team item_35, item_64 & item_71: strict client ACK before getUserMedia/display preview, fail-closed unverified lease, generation tombstone, and delayed history never overwrites recentStrip', async (t) => {
  const root = makeTempDir('desklens-v14-rt-35-64-71-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const vid = writeVideoFixture(
    root,
    '2026-12-30',
    makeFakeRecordingName('20261230-142000', '8'.repeat(32)),
    Buffer.from('webm-lc'),
    { status: 'unprocessed' }
  );

  const { createDisplayTestHarness, createSimulatedDisplayStream, createFakeCameraStream, flushMicrotasks } = displayHarness();

  let clockMs = 1_000_000;
  let exportProc = null;
  const app = createDeskLensApp({
    env: {},
    configPath: path.join(root, 'settings.json'),
    defaultOutputDir: root,
    now: () => new Date(clockMs),
    leaseTtlMs: 15000,
    cleanupOrphansOnStart: false,
    exportSpawn: (_cmd, args) => {
      fs.writeFileSync(args.at(-1), Buffer.from('mp4-bytes'));
      exportProc = makeFakeProc();
      return exportProc;
    },
  });

  // 1. item_35a: Dropped WebRTC lease ACK MUST NOT call getUserMedia or start preview!
  const exp1 = invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4', body: { filePath: vid.relativePath },
  });
  await waitForSpawn(() => exportProc);
  assert.ok(exportProc);

  const camStream = createFakeCameraStream();
  let gumCount = 0;
  const camRt = createDisplayTestHarness({
    browserDevices: [{ kind: 'videoinput', deviceId: 'usb-1', label: camStream.track.label }],
    getUserMediaImpl: async () => { gumCount += 1; return camStream; },
    customFetch: async (url) => {
      if (url === '/api/lifecycle/lease') throw new Error('dropped lease');
    },
  });
  await camRt.boot();
  await camRt.click('startCameraButton');
  await flushMicrotasks(5);
  assert.equal(gumCount, 0, 'dropped lease ACK must NEVER call getUserMedia');
  assert.notEqual(camRt.sandbox.CameraHandler.state.connectionStatus, 'live');
  assert.ok(app.lifecycleGate.getStatus().exporting, 'export stays undisturbed when lease never reached server');

  // 2. item_35b: Display preserves sync getDisplayMedia gesture, awaits server ACK + FFmpeg exit BEFORE attaching <video> or entering live!
  const dispStream = createSimulatedDisplayStream();
  let syncGestureOk = false;
  let inClick = false;
  const dispRt = createDisplayTestHarness({
    getDisplayMediaImpl: async () => {
      syncGestureOk = inClick;
      return dispStream;
    },
    customFetch: async (url, opts) => {
      if (url === '/api/lifecycle/lease') {
        const res = await app.lifecycleGate.updateClientLease(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => res };
      }
    },
  });
  dispRt.sandbox.navigator.sendBeacon = (url, blob) => {
    if (url === '/api/lifecycle/lease') {
      void blob.text().then((txt) => app.lifecycleGate.updateClientLease(JSON.parse(txt)));
    }
    return true;
  };
  await dispRt.boot();
  await dispRt.click(dispRt.el('devicePopoverList').children[0]);

  inClick = true;
  dispRt.el('startCameraButton').dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  inClick = false;
  await flushMicrotasks(6);

  assert.equal(syncGestureOk, true, 'getDisplayMedia must remain synchronous inside user gesture');
  assert.deepEqual(exportProc.signals, ['SIGTERM'], 'FFmpeg must be signalled to stop');
  // While FFmpeg has NOT yet emitted close, client MUST NOT attach <video> or enter live!
  assert.equal(dispRt.el('preview').srcObject, null, 'must NOT attach stream before FFmpeg exits & ACK returns');
  assert.notEqual(dispRt.sandbox.CameraHandler.state.connectionStatus, 'live');

  // Now FFmpeg exits -> ACK resolves -> stream attaches and first frame enters live!
  exportProc.emit('close', null, 'SIGTERM');
  assert.equal((await exp1).status, 409);
  await flushMicrotasks(8);
  assert.equal(dispRt.el('preview').srcObject, dispStream, 'stream attaches only after ACK + FFmpeg exit');
  dispRt.deliverVideoFrame(1440, 900);
  await flushMicrotasks(4);
  assert.equal(dispRt.sandbox.CameraHandler.state.connectionStatus, 'live');

  // 3. item_35c: Missed heartbeats past 45s / 120s MUST stay fail-closed (unverified), NEVER allow MP4 export while track is live!
  clockMs += 120_000;
  const stAfter120s = app.lifecycleGate.getStatus();
  assert.equal(stAfter120s.idle, false, 'lost heartbeats must NOT mark live capture idle');
  assert.equal(stAfter120s.unverifiedClients, 1);
  const blockedExport = await invokeHandler(app.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4', body: { filePath: vid.relativePath },
  });
  assert.equal(blockedExport.status, 409);
  assert.equal(blockedExport.json.blockingReasons[0].code, 'client_lease_unverified');

  // Normal Stop releases lease cleanly -> server recovers to idle!
  await dispRt.sandbox.CameraHandler.stop();
  await flushMicrotasks(6);
  assert.equal(app.lifecycleGate.getStatus().idle, true, 'normal stop must cleanly release lease and restore idle');

  // 4. item_35d: Display rejected lease ACK stops candidate stream tracks immediately!
  const rejectedStream = createSimulatedDisplayStream();
  const rejRt = createDisplayTestHarness({
    getDisplayMediaImpl: async () => rejectedStream,
    customFetch: async (url) => {
      if (url === '/api/lifecycle/lease') return { ok: false, status: 500, json: async () => ({ error: 'lease down' }) };
    },
  });
  await rejRt.boot();
  await rejRt.click(rejRt.el('devicePopoverList').children[0]);
  await rejRt.click('startCameraButton');
  await flushMicrotasks(6);
  assert.equal(rejectedStream.track.readyState, 'ended', 'failed ACK must immediately stop candidate display track');
  assert.equal(rejRt.el('preview').srcObject, null);
  assert.notEqual(rejRt.sandbox.CameraHandler.state.connectionStatus, 'live');

  // 5. item_64: Generation tombstone prevents stale `live` from resurrecting after `idle`!
  const g = app.lifecycleGate;
  assert.equal((await g.updateClientLease({ clientId: 'tab-tomb', generation: 2, state: 'live' })).ignored, false);
  assert.equal(g.getStatus().idle, false);
  assert.equal((await g.updateClientLease({ clientId: 'tab-tomb', generation: 3, state: 'idle' })).ignored, false);
  assert.equal(g.getStatus().idle, true);
  const staleResurrect = await g.updateClientLease({ clientId: 'tab-tomb', generation: 2, state: 'live' });
  assert.equal(staleResurrect.ignored, true, 'stale generation after idle tombstone MUST be ignored');
  assert.equal(g.getStatus().idle, true, 'stale generation MUST NOT resurrect lease');
  const sameGenResurrect = await g.updateClientLease({ clientId: 'tab-tomb', generation: 3, state: 'live' });
  assert.equal(sameGenResurrect.ignored, true, 'same generation as idle tombstone MUST be ignored');
  assert.equal(g.getStatus().idle, true);
  // Newer generation (4 > 3) recovers normally!
  assert.equal((await g.updateClientLease({ clientId: 'tab-tomb', generation: 4, state: 'live' })).ignored, false);
  assert.equal(g.getStatus().idle, false);
  await g.updateClientLease({ clientId: 'tab-tomb', generation: 5, state: 'idle' });
  assert.equal(g.getStatus().idle, true);

  // 6. item_71: Delayed History response MUST NOT overwrite newly saved capture in recentStrip!
  let resolveDelayedHistory;
  let holdHistory = false;
  const oldEntries = ['one', 'two', 'three'].map((x) => ({
    imagePath: `2026-12-30/${x}.webm`,
    kind: 'video',
    hasMp4: true,
    meta: { width: 320, height: 240 },
  }));
  const stripRt = createDisplayTestHarness({
    customFetch: async (url) => {
      if (url.startsWith('/api/captures?limit=20') && holdHistory) {
        await new Promise((r) => { resolveDelayedHistory = r; });
      }
      if (url.startsWith('/api/captures?')) {
        return { ok: true, status: 200, json: async () => ({ items: oldEntries, hasMore: false }) };
      }
    },
  });
  await stripRt.boot();
  const rh = stripRt.sandbox.RecentHandler;
  const peekStrip = () => Array.from(rh.getStripItems()).map((x) => x.imagePath.split('/')[1]);

  holdHistory = true;
  const openPromise = rh.onHistoryOpen();
  await new Promise((r) => setImmediate(r));
  rh.addRecentCapture({ imagePath: '2026-12-30/new.webm', kind: 'video', meta: {} });
  assert.deepEqual(peekStrip(), ['new.webm', 'one.webm', 'two.webm']);

  resolveDelayedHistory();
  await openPromise;
  assert.deepEqual(
    peekStrip(),
    ['new.webm', 'one.webm', 'two.webm'],
    'delayed history response MUST NEVER overwrite newly saved item in recentStrip'
  );
  assert.equal(rh.getItems()[0].imagePath, '2026-12-30/new.webm', 'delayed history response must not drop newly saved item from history');
});


test('cloned session cannot release live parent, lost unload is recoverable only under its Web Lock', async t => {
  const { createBrowserProfile, createDisplayTestHarness, createFakeCameraStream, flushMicrotasks } = displayHarness();
  const root = makeTempDir('desklens-lease-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 100000;
  const backend = createDeskLensApp({
    env: {}, defaultOutputDir: root, configPath: path.join(root, 'settings.json'), now: () => new Date(now),
    exportSpawn: (_, args) => {
      const proc = makeFakeProc();
      fs.writeFileSync(args.at(-1), 'mp4');
      setImmediate(() => proc.emit('close', 0));
      return proc;
    },
  });
  const video = writeVideoFixture(root, '2026-12-30', makeFakeRecordingName(), Buffer.from('webm'), {});
  const exportVideo = () => invokeHandler(backend.requestHandler, {
    method: 'POST', url: '/api/captures/export-mp4', body: { filePath: video.relativePath },
  });
  const profile = createBrowserProfile();
  const camera = createFakeCameraStream();
  let drops = 0;
  const parent = createDisplayTestHarness({
    profile, backend,
    browserDevices: [{ kind: 'videoinput', label: camera.track.label, deviceId: 'usb-1' }],
    getUserMediaImpl: async () => camera,
    customFetch: async (url, opts) => {
      if (url === '/api/lifecycle/lease' && JSON.parse(opts.body).state === 'idle') {
        drops++;
        throw new Error('unload packet lost');
      }
    },
  });
  await parent.boot();
  await parent.click('startCameraButton');
  parent.deliverVideoFrame(640, 480);
  await flushMicrotasks();
  const handler = parent.sandbox.CameraHandler;
  const id = handler.getClientLeaseId();
  assert.equal(handler.state.connectionStatus, 'live');
  assert.equal(profile.held.size, 1);
  const copied = {
    'desklens-lease-client-id': id, 'desklens-lease-generation': '3', 'desklens-lease-active': '1',
  };
  const child = createDisplayTestHarness({ profile, backend, sessionStorage: { getItem: k => copied[k] } });
  await child.boot();
  assert.notEqual(child.sandbox.CameraHandler.getClientLeaseId(), id);
  assert.equal(backend.lifecycleGate.getStatus().activeClients, 1);
  assert.equal((await exportVideo()).status, 409);
  now += 86400000;
  await createDisplayTestHarness({ profile, backend }).boot();
  assert.equal(camera.track.readyState, 'live');
  assert.equal((await exportVideo()).json.blockingReasons[0].code, 'client_lease_unverified');

  parent.sandbox.dispatchEvent(new parent.sandbox.Event('pagehide'));
  assert.equal(camera.track.readyState, 'ended');
  await flushMicrotasks();
  assert.equal(drops, 1);
  assert.equal(profile.held.size, 0);
  assert.equal(profile.storage.size, 1);
  await createDisplayTestHarness({ backend }).boot(); // separate profile
  await createDisplayTestHarness({ backend, profile: { ...profile, locks: undefined } }).boot();
  assert.equal((await exportVideo()).status, 409);
  await createDisplayTestHarness({
    profile, backend, customFetch: async url => {
      if (url === '/api/lifecycle/lease') return { ok: true, json: async () => ({}) };
    },
  }).boot();
  assert.equal(profile.storage.size, 1, 'malformed or missing idle ACK must retain the marker');
  await createDisplayTestHarness({ profile, backend }).boot();
  assert.equal(profile.storage.size, 0);
  assert.equal(backend.lifecycleGate.getStatus().idle, true);
  assert.equal((await exportVideo()).status, 200);
});

test('Stop, switch and pagehide stop a display candidate synchronously during delayed ACK', async () => {
  const { createBrowserProfile, createDisplayTestHarness, createSimulatedDisplayStream, flushMicrotasks } = displayHarness();
  for (const action of ['stop', 'switch', 'pagehide', 'ended']) {
    const gate = require('../src/lifecycle-gate.cjs').createLifecycleGate();
    const profile = createBrowserProfile();
    const candidate = createSimulatedDisplayStream();
    const next = createSimulatedDisplayStream();
    let picks = 0;
    let delayed;
    let acknowledge;
    const rt = createDisplayTestHarness({
      profile, getDisplayMediaImpl: async () => ++picks === 1 ? candidate : next,
      customFetch: async (url, opts) => {
        if (url !== '/api/lifecycle/lease') return;
        const payload = JSON.parse(opts.body);
        const data = await gate.updateClientLease(payload);
        if (payload.state === 'connecting' && !delayed) {
          delayed = payload;
          await new Promise(resolve => { acknowledge = resolve; });
        }
        return { ok: true, json: async () => data };
      },
    });
    await rt.boot();
    await rt.click(rt.el('devicePopoverList').children[0]);
    const camera = rt.sandbox.CameraHandler;
    const start = camera.start();
    assert.equal(picks, 1);
    await flushMicrotasks();
    assert.ok(acknowledge);
    assert.equal(rt.el('preview').srcObject, null);
    assert.equal(rt.el('stopCameraButton').disabled, false);
    assert.equal(rt.el('stopCameraButton').hidden, false);
    assert.equal(candidate.track.readyState, 'live');
    if (action === 'switch') void camera.start();
    else if (action === 'pagehide') rt.sandbox.dispatchEvent(new rt.sandbox.Event('pagehide'));
    else if (action === 'ended') candidate.track.triggerEnded();
    else rt.el('stopCameraButton').dispatchEvent({ type: 'click' });
    assert.equal(candidate.track.readyState, 'ended', action);
    await flushMicrotasks();
    if (action === 'switch') {
      assert.equal(rt.el('preview').srcObject, next, 'replacement starts before prior ACK');
      await camera.stop();
    }
    assert.equal(camera.state.connectionStatus, 'idle', action);
    assert.equal(gate.getStatus().idle, true);
    assert.equal(profile.held.size, 0);
    assert.equal((await gate.updateClientLease(delayed)).ignored, true);
    acknowledge();
    await start;
    await flushMicrotasks();
    assert.equal(candidate.track.stopCount, 1);
    assert.equal(rt.el('preview').srcObject, null);
    assert.equal(camera.state.connectionStatus, 'idle');
  }
});

test('lockless capture fails closed and a track that fails to stop keeps its lease until confirmed ended', async () => {
  const { createBrowserProfile, createDisplayTestHarness, createSimulatedDisplayStream, flushMicrotasks } = displayHarness();
  const profile = createBrowserProfile();
  let picks = 0;
  const stream = createSimulatedDisplayStream();
  const options = { getDisplayMediaImpl: async () => { picks++; return stream; } };
  const unsupported = createDisplayTestHarness({ ...options, profile: { ...profile, locks: null } });
  await unsupported.boot();
  await unsupported.click(unsupported.el('devicePopoverList').children[0]);
  await unsupported.click('startCameraButton');
  assert.equal(picks, 0);
  const rt = createDisplayTestHarness({ profile, ...options });
  await rt.boot();
  await rt.click(rt.el('devicePopoverList').children[0]);
  await rt.click('startCameraButton');
  rt.deliverVideoFrame(640, 480);
  await flushMicrotasks();
  const stop = stream.track.stop;
  stream.track.stop = () => {};
  await rt.sandbox.CameraHandler.stop();
  assert.equal(stream.track.readyState, 'live');
  assert.equal(profile.held.size, 1);
  assert.equal(rt.fetchCalls.some(c => c.url === '/api/lifecycle/lease' && JSON.parse(c.opts.body).state === 'idle'), false);
  stream.track.stop = stop;
  await rt.sandbox.CameraHandler.stop();
  await flushMicrotasks();
  assert.equal(stream.track.readyState, 'ended');
  assert.equal(profile.held.size, 0);
  assert.equal(profile.storage.size, 0);
});

test('both SHA passes yield between bounded reads, reserve synchronously and drain before capture or recording', async t => {
  const root = makeTempDir('desklens-async-sha-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const video = writeVideoFixture(root, '2026-12-30', makeFakeRecordingName(), Buffer.alloc(2 ** 21, 7), {});
  let spawned = 0;
  const { lifecycleGate: gate } = createDeskLensApp({
    env: {}, configPath: path.join(root, 'settings.json'), defaultOutputDir: root,
    exportSpawn: (_, args) => {
      spawned++;
      fs.writeFileSync(args.at(-1), 'mp4');
      const proc = makeFakeProc();
      setImmediate(() => proc.emit('close', 0));
      return proc;
    },
  });
  const open = fs.promises.open;
  for (const phase of ['before', 'after', 'read-error', 'digest-mismatch']) {
    let passes = 0;
    let closed = 0;
    let reads = 0;
    let start;
    let acknowledged = false;
    const hook = t.mock.method(fs.promises, 'open', async (...args) => {
      const file = await open(...args);
      if (args[0] !== fs.realpathSync(video.webmPath)) return file;
      const pass = ++passes;
      const read = file.read.bind(file);
      const close = file.close.bind(file);
      file.close = async () => {
        await close();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(acknowledged, false);
        closed++;
      };
      file.read = async (...params) => {
        assert.ok(params[2] <= 256 * 1024);
        const result = await read(...params);
        reads++;
        if (phase === 'read-error') throw Object.assign(new Error('disk read failed'), { code: 'EIO' });
        if (phase === 'digest-mismatch' && pass === 2) params[0][0] ^= 1;
        if ((phase === 'before' && pass === 1) || (phase === 'after' && pass === 2)) {
          start = (phase === 'before' ? gate.beginNativeCapture() : gate.beginRecordingStart())
            .then(release => { acknowledged = true; return release; });
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(acknowledged, false);
        }
        return result;
      };
      return file;
    });
    spawned = 0;
    const result = gate.exportMp4(video.relativePath);
    assert.ok(gate.getStatus().exporting);
    assert.throws(() => gate.exportMp4(video.relativePath), { code: 'export_busy' });
    const code = phase === 'read-error' ? 'EIO' : phase === 'digest-mismatch' ? 'source_changed' : 'export_cancelled';
    await assert.rejects(result, { code });
    if (code === 'export_cancelled') {
      const release = await start;
      assert.equal(typeof release, 'function');
      assert.equal(gate.getStatus().idle, false);
      release();
    }
    assert.equal(reads, { before: 1, after: 9, 'read-error': 1, 'digest-mismatch': 16 }[phase]);
    assert.equal(spawned, Number(phase === 'after' || phase === 'digest-mismatch'));
    assert.equal(closed, spawned + 1);
    assert.equal(gate.getStatus().idle, true);
    assert.equal(fs.existsSync(video.mp4Path), false);
    assert.equal(fs.readdirSync(path.dirname(video.webmPath)).some(name => name.endsWith('.part')), false);
    hook.mock.restore();
  }
});

test('late camera grant stays covered until stopped and a delayed idle ACK cannot erase a new lease', async () => {
  const { createBrowserProfile, createDisplayTestHarness, createFakeCameraStream, flushMicrotasks } = displayHarness();
  const gate = require('../src/lifecycle-gate.cjs').createLifecycleGate();
  const profile = createBrowserProfile();
  const late = createFakeCameraStream();
  const current = createFakeCameraStream();
  let grant;
  let acknowledge;
  const rt = createDisplayTestHarness({
    profile,
    browserDevices: [{ kind: 'videoinput', label: late.track.label, deviceId: 'usb-1' }],
    getUserMediaImpl: async () => grant ? current : new Promise(resolve => { grant = resolve; }),
    customFetch: async (url, opts) => {
      if (url !== '/api/lifecycle/lease') return;
      const payload = JSON.parse(opts.body);
      const data = await gate.updateClientLease(payload);
      if (payload.state === 'idle' && !acknowledge) await new Promise(resolve => { acknowledge = resolve; });
      return { ok: true, json: async () => data };
    },
  });
  await rt.boot();
  await rt.click('startCameraButton');
  assert.ok(grant);
  const camera = rt.sandbox.CameraHandler;
  await camera.stop();
  await flushMicrotasks();
  assert.equal(gate.getStatus().activeClients, 1);
  assert.equal(profile.held.size, 1);
  grant(late);
  await flushMicrotasks();
  assert.equal(late.track.readyState, 'ended');
  assert.equal(gate.getStatus().idle, true);
  assert.equal(profile.storage.size, 1);
  await camera.start();
  assert.equal(rt.el('preview').srcObject, current);
  acknowledge();
  await flushMicrotasks();
  assert.equal(gate.getStatus().activeClients, 1);
  assert.equal(profile.storage.size, 1);
  await camera.stop();
  await flushMicrotasks();
  assert.equal(current.track.readyState, 'ended');
  assert.equal(profile.storage.size, 0);
  assert.equal(gate.getStatus().idle, true);
});

test('a process error during preemption is reported and cannot acknowledge capture before FFmpeg closes', async t => {
  const root = makeTempDir('desklens-drain-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const video = writeVideoFixture(root, '2026-12-30', makeFakeRecordingName(), Buffer.from('webm'), {});
  const proc = makeFakeProc();
  proc.pid = 12345;
  let part;
  const { lifecycleGate: gate } = createDeskLensApp({
    env: {}, configPath: path.join(root, 'settings.json'), defaultOutputDir: root,
    exportSpawn: (_, args) => { part = args.at(-1); return proc; },
  });
  const result = gate.exportMp4(video.relativePath);
  await waitForSpawn(() => part);
  let acknowledged = false;
  const capture = gate.beginNativePreviewStart().then(release => { acknowledged = true; return release; });
  assert.deepEqual(proc.signals, ['SIGTERM']);
  proc.emit('error', new Error('signal failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(acknowledged, false);
  assert.equal(fs.existsSync(part), true);
  proc.emit('close', null, 'SIGKILL');
  await assert.rejects(result, { code: 'export_failed', message: /signal failed/ });
  const release = await capture;
  assert.equal(fs.existsSync(part), false);
  release();
  assert.equal(gate.getStatus().idle, true);
});
