const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

const { createCaptureStore, formatDateDir, resolveOutputDir } = require('./capture-store.cjs');
const { safeJoin, toPosixRelative } = require('./path-utils.cjs');
const { isAvfoundationSupported, openTarget } = require('./os-open.cjs');

const outputDir = resolveOutputDir();
const publicDir = path.join(__dirname, 'public');
const store = createCaptureStore({ outputDir });
const port = Number(process.env.PORT || 8731);
const NATIVE_PREVIEW_BOUNDARY = 'desklens-frame';
const DEFAULT_NATIVE_PREVIEW_FPS = 20;
const DEFAULT_NATIVE_IDLE_TTL_MS = 15000;
const DEFAULT_NATIVE_DISCONNECT_GRACE_MS = 3000;
const DEFAULT_KILL_GRACE_MS = 1500;
const MAX_JPEG_REMAINDER_BYTES = 4 * 1024 * 1024;
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function readRequestBody(req, limitBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function decodeDataUrl(dataUrl) {
  const match = /^data:(image\/(?:jpeg|jpg|png));base64,([a-zA-Z0-9+/=]+)$/.exec(dataUrl || '');
  if (!match) throw new Error('Expected a JPEG or PNG data URL');
  return {
    mimeType: match[1] === 'image/jpg' ? 'image/jpeg' : match[1],
    imageBuffer: Buffer.from(match[2], 'base64'),
  };
}

function resolveCapturePath(filePath) {
  return safeJoin(store.outputDir, filePath);
}

function serveFile(res, filePath) {
  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      sendError(res, 404, 'Not found');
      return;
    }
    const extension = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': contentTypes[extension] || 'application/octet-stream',
      'content-length': stat.size,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleCapture(req, res) {
  try {
    const body = JSON.parse(await readRequestBody(req));
    const { mimeType, imageBuffer } = decodeDataUrl(body.imageData);
    const result = await store.saveCapture({
      imageBuffer,
      mimeType,
      deviceLabel: body.deviceLabel || 'Unknown Camera',
      width: Number(body.width),
      height: Number(body.height),
      quality: body.quality || {},
      subject: body.subject,
      difficulty: body.difficulty,
      notes: body.notes,
    });
    sendJson(res, 201, {
      imagePath: result.relativeImagePath,
      metaPath: result.relativeMetaPath,
      imageUrl: `/captures/${result.relativeImagePath}`,
      meta: result.meta,
    });
  } catch (error) {
    sendError(res, 400, error.message);
  }
}

async function handleDeleteCapture(req, res) {
  try {
    const body = JSON.parse(await readRequestBody(req, 1024 * 1024));
    const imageFilePath = resolveCapturePath(body.filePath);
    if (!imageFilePath) {
      sendError(res, 400, 'Invalid file path or permission denied');
      return;
    }

    const parsedPath = path.parse(imageFilePath);
    const metaFilePath = path.join(parsedPath.dir, `${parsedPath.name}.json`);

    let deletedCount = 0;
    if (fs.existsSync(imageFilePath)) {
      fs.unlinkSync(imageFilePath);
      deletedCount++;
    }
    if (fs.existsSync(metaFilePath)) {
      fs.unlinkSync(metaFilePath);
      deletedCount++;
    }

    sendJson(res, 200, { success: true, deleted: imageFilePath, deletedCount });
  } catch (error) {
    sendError(res, 400, error.message);
  }
}

// 列出"今天"目录下的拍摄记录，按 mtime 倒序，最多 limit 条
// 只扫今天目录是有意 trade-off：刷新页面 = 看刚拍的，跨零点拍的看不到（接受）
function handleListCaptures(url, res) {
  try {
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 10));
    const todayDir = path.join(store.outputDir, formatDateDir(new Date()));

    if (!fs.existsSync(todayDir)) {
      sendJson(res, 200, { items: [] });
      return;
    }

    const items = [];
    for (const name of fs.readdirSync(todayDir)) {
      if (!/\.(jpg|jpeg|png)$/i.test(name)) continue;
      const imagePath = path.join(todayDir, name);
      const metaPath = path.join(todayDir, `${path.parse(name).name}.json`);
      const stat = fs.statSync(imagePath);

      let meta = {};
      if (fs.existsSync(metaPath)) {
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (_) {}
      }

      const relativeImagePath = toPosixRelative(store.outputDir, imagePath);
      items.push({
        imagePath: relativeImagePath,
        relativeImagePath,
        url: `/captures/${relativeImagePath}`,
        meta,
        mtime: stat.mtimeMs,
      });
    }

    items.sort((a, b) => b.mtime - a.mtime); // 时间倒序，最新在前
    sendJson(res, 200, { items: items.slice(0, limit) });
  } catch (error) {
    sendError(res, 500, error.message);
  }
}

function handleOpenScans(res) {
  fs.mkdirSync(store.outputDir, { recursive: true });
  openTarget(childProcess, store.outputDir, { folder: true });
  sendJson(res, 200, { opened: store.outputDir });
}

async function handleOpenFile(req, res) {
  try {
    const body = JSON.parse(await readRequestBody(req, 1024 * 1024));
    const filePath = resolveCapturePath(body.filePath);
    if (!filePath || !fs.existsSync(filePath)) {
      sendError(res, 404, 'File not found or invalid path');
      return;
    }
    openTarget(childProcess, filePath);
    sendJson(res, 200, { opened: filePath });
  } catch (error) {
    sendError(res, 400, error.message);
  }
}

function parseAvfoundationVideoDevices(output) {
  const devices = [];
  let insideVideoSection = false;

  for (const line of String(output || '').split(/\r?\n/)) {
    if (line.includes('AVFoundation video devices:')) {
      insideVideoSection = true;
      continue;
    }
    if (line.includes('AVFoundation audio devices:')) {
      insideVideoSection = false;
      continue;
    }
    if (!insideVideoSection) continue;

    const match = line.match(/\]\s+\[(\d+)\]\s+(.+)$/);
    if (!match) continue;
    const label = match[2].trim();
    if (/^Capture screen/i.test(label)) continue;
    devices.push({
      index: Number(match[1]),
      label,
    });
  }

  return devices;
}

function listAvfoundationVideoDevices() {
  return new Promise((resolve) => {
    childProcess.execFile(
      'ffmpeg',
      ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''],
      { timeout: 6000 },
      (error, stdout, stderr) => {
        const output = `${stdout || ''}\n${stderr || ''}`;
        resolve({
          devices: parseAvfoundationVideoDevices(output),
          error: error ? error.message : '',
        });
      }
    );
  });
}

const DESKLENS_VIDEO_SIZE = '3840x3032';

function nativeVideoSizeForDevice(deviceLabel) {
  return /openaicam/i.test(String(deviceLabel || '')) ? DESKLENS_VIDEO_SIZE : '';
}

function buildAvfoundationCaptureArgs({ deviceIndex, outputPath, deviceLabel, videoSize } = {}) {
  const size = videoSize || nativeVideoSizeForDevice(deviceLabel);
  const args = [
    '-hide_banner',
    '-y',
    '-f',
    'avfoundation',
    '-framerate',
    '30',
  ];
  if (size) {
    args.push('-video_size', size);
  }
  args.push(
    '-i',
    `${deviceIndex}:none`,
    '-frames:v',
    '1',
    outputPath,
  );
  return args;
}

function buildAvfoundationPreviewArgs({
  deviceIndex,
  deviceLabel,
  videoSize,
  fps = DEFAULT_NATIVE_PREVIEW_FPS,
} = {}) {
  const size = videoSize || nativeVideoSizeForDevice(deviceLabel);
  const safeFps = Number.isFinite(Number(fps)) && Number(fps) >= 1
    ? Math.min(30, Math.round(Number(fps)))
    : DEFAULT_NATIVE_PREVIEW_FPS;
  const args = [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-f',
    'avfoundation',
    '-framerate',
    '30',
  ];
  if (size) {
    args.push('-video_size', size);
  }
  args.push(
    '-i',
    `${deviceIndex}:none`,
    '-an',
    '-vf',
    `fps=${safeFps},scale=1280:-2`,
    '-q:v',
    '7',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  );
  return args;
}

function extractJpegFrames(buffer) {
  const frames = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    const start = buffer.indexOf(JPEG_SOI, cursor);
    if (start === -1) break;
    const end = buffer.indexOf(JPEG_EOI, start + 2);
    if (end === -1) {
      return {
        frames,
        remainder: buffer.subarray(start),
      };
    }
    frames.push(buffer.subarray(start, end + 2));
    cursor = end + 2;
  }

  return {
    frames,
    remainder: Buffer.alloc(0),
  };
}

function formatMjpegPart(frameBuffer, { boundary = NATIVE_PREVIEW_BOUNDARY, seq } = {}) {
  const headers = [
    `--${boundary}`,
    'Content-Type: image/jpeg',
    `Content-Length: ${frameBuffer.length}`,
  ];
  if (Number.isInteger(seq)) {
    headers.push(`X-Frame-Seq: ${seq}`);
  }
  return Buffer.concat([
    Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'ascii'),
    frameBuffer,
    Buffer.from('\r\n', 'ascii'),
  ]);
}

function parseFfprobeDimensions(output) {
  const payload = JSON.parse(output || '{}');
  const stream = Array.isArray(payload.streams) ? payload.streams[0] : null;
  const width = Number(stream?.width);
  const height = Number(stream?.height);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error('Unable to read captured image dimensions');
  }
  return { width, height };
}

function execFileBuffered(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function readImageDimensions(imagePath) {
  const { stdout } = await execFileBuffered('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height',
    '-of',
    'json',
    imagePath,
  ], { timeout: 6000 });
  return parseFfprobeDimensions(stdout);
}

async function captureAvfoundationFrame({ deviceIndex, deviceLabel, subject, difficulty, notes }) {
  if (!Number.isInteger(deviceIndex) || deviceIndex < 0) {
    throw new Error('deviceIndex must be a non-negative integer');
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-camera-'));
  const tempImagePath = path.join(tempDir, 'frame.jpg');

  try {
    await execFileBuffered(
      'ffmpeg',
      buildAvfoundationCaptureArgs({ deviceIndex, outputPath: tempImagePath, deviceLabel }),
      { timeout: 20000 }
    );
    const imageBuffer = fs.readFileSync(tempImagePath);
    const dimensions = await readImageDimensions(tempImagePath);
    return await store.saveCapture({
      imageBuffer,
      mimeType: 'image/jpeg',
      deviceLabel: deviceLabel || `AVFoundation Camera ${deviceIndex}`,
      width: dimensions.width,
      height: dimensions.height,
      quality: {
        capture_mode: 'native-avfoundation',
        avfoundation_index: deviceIndex,
      },
      subject,
      difficulty,
      notes,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function rejectUnsupportedAvfoundation(res) {
  sendError(res, 400, 'AVFoundation capture is only available on macOS');
}

async function handleSystemCameras(res) {
  if (!isAvfoundationSupported()) {
    sendJson(res, 200, {
      source: 'unsupported',
      devices: [],
      warning: 'AVFoundation device discovery is only available on macOS',
    });
    return;
  }
  const result = await listAvfoundationVideoDevices();
  sendJson(res, 200, {
    source: 'ffmpeg-avfoundation',
    devices: result.devices,
    warning: result.devices.length === 0 ? result.error : '',
  });
}

async function handleNativeCapture(req, res) {
  if (!isAvfoundationSupported()) {
    rejectUnsupportedAvfoundation(res);
    return;
  }
  try {
    const body = JSON.parse(await readRequestBody(req, 1024 * 1024));
    const deviceIndex = Number(body.deviceIndex);
    const result = await captureAvfoundationFrame({
      deviceIndex,
      deviceLabel: body.deviceLabel || `AVFoundation Camera ${deviceIndex}`,
      subject: body.subject,
      difficulty: body.difficulty,
      notes: body.notes,
    });
    sendJson(res, 201, {
      imagePath: result.relativeImagePath,
      metaPath: result.relativeMetaPath,
      imageUrl: `/captures/${result.relativeImagePath}`,
      meta: result.meta,
    });
  } catch (error) {
    sendError(res, 400, error.stderr || error.message);
  }
}

function createNativePreviewManager({
  spawn = childProcess.spawn,
  now = () => Date.now(),
  idleTtlMs = DEFAULT_NATIVE_IDLE_TTL_MS,
  disconnectGraceMs = DEFAULT_NATIVE_DISCONNECT_GRACE_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  fps = DEFAULT_NATIVE_PREVIEW_FPS,
  boundary = NATIVE_PREVIEW_BOUNDARY,
  maxRemainderBytes = MAX_JPEG_REMAINDER_BYTES,
} = {}) {
  const sessions = new Map();
  let activeSessionId = null;
  let sweepTimer = null;

  function unrefTimer(timer) {
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function ensureSweepTimer() {
    if (sweepTimer || sessions.size === 0) return;
    const intervalMs = Math.max(20, Math.min(Math.floor(Math.min(idleTtlMs, disconnectGraceMs) / 2) || 20, 2000));
    sweepTimer = unrefTimer(setInterval(() => {
      sweepIdleSessions();
    }, intervalMs));
  }

  function clearSweepTimerIfEmpty() {
    if (sessions.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function closeSubscriber(session, subscriber) {
    if (subscriber.closed) return;
    subscriber.closed = true;
    subscriber.pendingFrame = null;
    session.subscribers.delete(subscriber);
    if (subscriber.cleanup) {
      subscriber.cleanup();
      subscriber.cleanup = null;
    }
    if (!subscriber.res.writableEnded && !subscriber.res.destroyed) {
      try {
        subscriber.res.end();
      } catch (_) {}
    }
  }

  function writeLatestToSubscriber(session, subscriber, frameEntry) {
    if (subscriber.closed || session.closed) return;
    if (subscriber.res.destroyed || subscriber.res.writableEnded) {
      closeSubscriber(session, subscriber);
      return;
    }
    if (subscriber.backpressured) {
      if (subscriber.pendingFrame) {
        subscriber.droppedFrames += 1;
        session.droppedFrames += 1;
      }
      subscriber.pendingFrame = frameEntry;
      return;
    }

    const payload = formatMjpegPart(frameEntry.frame, { boundary, seq: frameEntry.seq });
    subscriber.sentFrames += 1;
    session.lastActivityAt = now();
    try {
      const ok = subscriber.res.write(payload);
      if (ok === false) {
        subscriber.backpressured = true;
      }
    } catch (_) {
      closeSubscriber(session, subscriber);
    }
  }

  function terminateProcess(session) {
    const proc = session.process;
    if (!proc || session.processExited) return;

    if (!proc.killed) {
      try {
        proc.kill('SIGTERM');
      } catch (_) {}
    }

    if (!session.killTimer && killGraceMs > 0) {
      session.killTimer = unrefTimer(setTimeout(() => {
        session.killTimer = null;
        if (session.processExited) return;
        try {
          proc.kill('SIGKILL');
        } catch (_) {}
      }, killGraceMs));
    }
  }

  function finalizeSession(session, reason = 'stopped') {
    if (session.closed) return false;
    session.closed = true;
    session.closeReason = reason;

    if (sessions.get(session.id) === session) {
      sessions.delete(session.id);
    }
    if (activeSessionId === session.id) {
      activeSessionId = null;
    }

    for (const subscriber of Array.from(session.subscribers)) {
      closeSubscriber(session, subscriber);
    }

    terminateProcess(session);
    clearSweepTimerIfEmpty();
    return true;
  }

  function stopSession(sessionId, reason = 'stopped') {
    const session = sessions.get(sessionId);
    if (!session) return false;
    return finalizeSession(session, reason);
  }

  function stopAll(reason = 'shutdown') {
    let count = 0;
    for (const session of Array.from(sessions.values())) {
      if (finalizeSession(session, reason)) count += 1;
    }
    return count;
  }

  function sweepIdleSessions() {
    const current = now();
    let reaped = 0;
    for (const session of Array.from(sessions.values())) {
      if (session.closed) continue;
      if (session.subscribers.size > 0) {
        session.lastActivityAt = current;
        session.disconnectedAt = null;
        continue;
      }
      if (session.disconnectedAt !== null && current - session.disconnectedAt >= disconnectGraceMs) {
        if (finalizeSession(session, 'subscriber-disconnected-ttl')) reaped += 1;
        continue;
      }
      if (current - session.lastActivityAt >= idleTtlMs) {
        if (finalizeSession(session, 'idle-ttl')) reaped += 1;
      }
    }
    return reaped;
  }

  function startSession({ deviceIndex, deviceLabel, videoSize } = {}) {
    if (!Number.isInteger(deviceIndex) || deviceIndex < 0) {
      throw new Error('deviceIndex must be a non-negative integer');
    }

    // Single owned native preview session: stop any prior active session before spawning a new ffmpeg
    stopAll('replaced');

    const sessionId = randomUUID();
    const resolvedLabel = deviceLabel || `AVFoundation Camera ${deviceIndex}`;
    const args = buildAvfoundationPreviewArgs({
      deviceIndex,
      deviceLabel: resolvedLabel,
      videoSize,
      fps,
    });
    const ffmpeg = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const startedMs = now();
    const session = {
      id: sessionId,
      deviceIndex,
      deviceLabel: resolvedLabel,
      fps,
      boundary,
      process: ffmpeg,
      processExited: false,
      closed: false,
      closeReason: '',
      killTimer: null,
      latestFrame: null,
      frameSeq: 0,
      droppedFrames: 0,
      remainder: Buffer.alloc(0),
      stderr: '',
      startedAt: new Date(startedMs),
      lastActivityAt: startedMs,
      disconnectedAt: null,
      subscribers: new Set(),
    };

    sessions.set(sessionId, session);
    activeSessionId = sessionId;
    ensureSweepTimer();

    if (ffmpeg.stdout) {
      ffmpeg.stdout.on('data', (chunk) => {
        if (session.closed) return;
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const combined = session.remainder.length > 0
          ? Buffer.concat([session.remainder, bufChunk])
          : bufChunk;
        const parsed = extractJpegFrames(combined);

        if (parsed.remainder.length > maxRemainderBytes) {
          const lastSoi = parsed.remainder.lastIndexOf(JPEG_SOI);
          session.remainder = lastSoi >= 0 && (parsed.remainder.length - lastSoi) <= maxRemainderBytes
            ? Buffer.from(parsed.remainder.subarray(lastSoi))
            : Buffer.alloc(0);
        } else {
          session.remainder = parsed.remainder.length > 0 ? Buffer.from(parsed.remainder) : Buffer.alloc(0);
        }

        if (parsed.frames.length > 0) {
          // Bounded latest-frame semantics: if multiple frames arrived in one read, drop older frames
          if (parsed.frames.length > 1) {
            session.droppedFrames += parsed.frames.length - 1;
          }
          const latest = Buffer.from(parsed.frames[parsed.frames.length - 1]);
          session.latestFrame = latest;
          session.frameSeq += 1;
          const entry = { frame: latest, seq: session.frameSeq };

          for (const subscriber of Array.from(session.subscribers)) {
            writeLatestToSubscriber(session, subscriber, entry);
          }
        }
      });
    }

    if (ffmpeg.stderr) {
      ffmpeg.stderr.on('data', (chunk) => {
        session.stderr += chunk.toString('utf8');
        if (session.stderr.length > 8000) session.stderr = session.stderr.slice(-8000);
      });
    }

    const onProcessEnd = (reason) => {
      session.processExited = true;
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = null;
      }
      if (!session.closed) {
        finalizeSession(session, reason);
      }
    };

    ffmpeg.on('close', () => onProcessEnd('process-closed'));
    ffmpeg.on('exit', () => {
      session.processExited = true;
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = null;
      }
    });
    ffmpeg.on('error', (error) => {
      session.stderr += `\n${error.message}`;
      onProcessEnd('process-error');
    });

    return session;
  }

  function getSession(sessionId) {
    return sessions.get(sessionId) || null;
  }

  function touchSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session || session.closed) return null;
    session.lastActivityAt = now();
    session.disconnectedAt = null;
    return session;
  }

  function attachStream(sessionId, req, res, { stopOnDisconnect = false } = {}) {
    const session = sessions.get(sessionId);
    if (!session || session.closed) return null;

    session.lastActivityAt = now();
    session.disconnectedAt = null;

    res.writeHead(200, {
      'content-type': `multipart/x-mixed-replace; boundary=${boundary}`,
      'cache-control': 'no-store, no-cache, must-revalidate',
      'x-accel-buffering': 'no',
      connection: 'close',
    });

    const subscriber = {
      res,
      closed: false,
      backpressured: false,
      pendingFrame: null,
      sentFrames: 0,
      droppedFrames: 0,
      cleanup: null,
    };

    const onDrain = () => {
      if (subscriber.closed || session.closed) return;
      subscriber.backpressured = false;
      const pending = subscriber.pendingFrame;
      subscriber.pendingFrame = null;
      if (pending) {
        writeLatestToSubscriber(session, subscriber, pending);
      }
    };

    const onDisconnect = () => {
      if (subscriber.closed) return;
      closeSubscriber(session, subscriber);
      if (stopOnDisconnect) {
        finalizeSession(session, 'direct-stream-closed');
        return;
      }
      if (!session.closed && session.subscribers.size === 0) {
        session.disconnectedAt = now();
      }
    };

    res.on('drain', onDrain);
    res.on('close', onDisconnect);
    res.on('error', onDisconnect);
    if (req && typeof req.on === 'function') {
      req.on('close', onDisconnect);
    }

    subscriber.cleanup = () => {
      if (typeof res.off === 'function') {
        res.off('drain', onDrain);
        res.off('close', onDisconnect);
        res.off('error', onDisconnect);
      }
      if (req && typeof req.off === 'function') {
        req.off('close', onDisconnect);
      }
    };

    session.subscribers.add(subscriber);

    if (session.latestFrame) {
      writeLatestToSubscriber(session, subscriber, {
        frame: session.latestFrame,
        seq: session.frameSeq,
      });
    }

    return subscriber;
  }

  return {
    sessions,
    get activeSessionId() {
      return activeSessionId;
    },
    startSession,
    stopSession,
    stopAll,
    getSession,
    touchSession,
    attachStream,
    sweepIdleSessions,
  };
}

const nativePreviewManager = createNativePreviewManager();

function startNativePreviewSession({ deviceIndex, deviceLabel }) {
  return nativePreviewManager.startSession({ deviceIndex, deviceLabel });
}

function stopNativePreviewSession(sessionId) {
  return nativePreviewManager.stopSession(sessionId);
}

async function handleStartNativePreview(req, res) {
  if (!isAvfoundationSupported()) {
    rejectUnsupportedAvfoundation(res);
    return;
  }
  try {
    const body = JSON.parse(await readRequestBody(req, 1024 * 1024));
    const deviceIndex = Number(body.deviceIndex);
    const session = startNativePreviewSession({
      deviceIndex,
      deviceLabel: body.deviceLabel || `AVFoundation Camera ${deviceIndex}`,
    });
    sendJson(res, 201, {
      sessionId: session.id,
      deviceIndex: session.deviceIndex,
      deviceLabel: session.deviceLabel,
      fps: session.fps,
      streamUrl: `/api/native-preview/stream?sessionId=${encodeURIComponent(session.id)}`,
      frameUrl: `/api/native-preview/frame?sessionId=${encodeURIComponent(session.id)}`,
    });
  } catch (error) {
    sendError(res, 400, error.message);
  }
}

async function handleStopNativePreview(req, res) {
  try {
    const rawBody = await readRequestBody(req, 1024 * 1024);
    const body = rawBody.trim() ? JSON.parse(rawBody) : {};
    const stopped = body.sessionId ? stopNativePreviewSession(body.sessionId) : false;
    sendJson(res, 200, { stopped });
  } catch (error) {
    sendError(res, 400, error.message);
  }
}

function handleNativePreviewStream(url, req, res) {
  const sessionId = url.searchParams.get('sessionId');
  const session = nativePreviewManager.getSession(sessionId);
  if (!session || session.closed) {
    sendError(res, 404, 'Native preview session not found');
    return;
  }
  nativePreviewManager.attachStream(sessionId, req, res);
}

function handleNativePreviewFrame(url, res) {
  const sessionId = url.searchParams.get('sessionId');
  const session = nativePreviewManager.touchSession(sessionId);
  if (!session) {
    sendError(res, 404, 'Native preview session not found');
    return;
  }
  if (!session.latestFrame) {
    sendError(res, 425, session.stderr || 'Native preview frame is not ready');
    return;
  }

  res.writeHead(200, {
    'content-type': 'image/jpeg',
    'content-length': session.latestFrame.length,
    'cache-control': 'no-store, no-cache, must-revalidate',
  });
  res.end(session.latestFrame);
}

function handleNativePreview(url, req, res) {
  if (!isAvfoundationSupported()) {
    rejectUnsupportedAvfoundation(res);
    return;
  }
  const deviceIndex = Number(url.searchParams.get('deviceIndex'));
  if (!Number.isInteger(deviceIndex) || deviceIndex < 0) {
    sendError(res, 400, 'deviceIndex must be a non-negative integer');
    return;
  }
  const deviceLabel = url.searchParams.get('deviceLabel') || undefined;
  const session = nativePreviewManager.startSession({ deviceIndex, deviceLabel });
  nativePreviewManager.attachStream(session.id, req, res, { stopOnDisconnect: true });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'POST' && url.pathname === '/api/captures') {
    handleCapture(req, res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/captures') {
    handleListCaptures(url, res);
    return;
  }

  if (req.method === 'DELETE' && url.pathname === '/api/captures') {
    handleDeleteCapture(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/open-scans') {
    handleOpenScans(res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/open-file') {
    handleOpenFile(req, res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/system-cameras') {
    handleSystemCameras(res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/native-captures') {
    handleNativeCapture(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/native-preview/start') {
    handleStartNativePreview(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/native-preview/stop') {
    handleStopNativePreview(req, res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/native-preview/stream') {
    handleNativePreviewStream(url, req, res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/native-preview/frame') {
    handleNativePreviewFrame(url, res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/native-preview') {
    handleNativePreview(url, req, res);
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/captures/')) {
    const filePath = safeJoin(store.outputDir, url.pathname.replace(/^\/captures\//, ''));
    if (!filePath) {
      sendError(res, 400, 'Invalid path');
      return;
    }
    serveFile(res, filePath);
    return;
  }

  if (req.method === 'GET') {
    const requestPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = safeJoin(publicDir, requestPath);
    if (!filePath) {
      sendError(res, 400, 'Invalid path');
      return;
    }
    serveFile(res, filePath);
    return;
  }

  sendError(res, 405, 'Method not allowed');
});

server.on('close', () => {
  nativePreviewManager.stopAll('server-close');
});

if (require.main === module) {
  const handleProcessShutdown = () => {
    nativePreviewManager.stopAll('process-signal');
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', handleProcessShutdown);
  process.on('SIGTERM', handleProcessShutdown);
  process.on('exit', () => {
    nativePreviewManager.stopAll('process-exit');
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}`;
    console.log(`DeskLens is running: ${url}`);
    console.log(`Output directory: ${store.outputDir}`);
    if (process.env.DESKLENS_NO_OPEN !== '1') {
      openTarget(childProcess, url);
    }
  });
}

module.exports = {
  NATIVE_PREVIEW_BOUNDARY,
  DEFAULT_NATIVE_PREVIEW_FPS,
  DEFAULT_NATIVE_IDLE_TTL_MS,
  DEFAULT_NATIVE_DISCONNECT_GRACE_MS,
  buildAvfoundationCaptureArgs,
  buildAvfoundationPreviewArgs,
  nativeVideoSizeForDevice,
  extractJpegFrames,
  formatMjpegPart,
  createNativePreviewManager,
  nativePreviewManager,
  server,
  decodeDataUrl,
  parseAvfoundationVideoDevices,
  parseFfprobeDimensions,
  safeJoin,
  resolveCapturePath,
  store,
};
