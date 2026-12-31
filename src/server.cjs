const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { URL } = require('node:url');

const {
  createCaptureStore,
  createSettingsManager,
  formatDateDir,
  resolveConfigPath,
  resolveOutputDir,
  validateWritableDirectory,
} = require('./capture-store.cjs');
const { isInsideRoot, lstatSafe, realpathSafe, resolveSafeCapturePath, safeJoin, toPosixRelative } = require('./path-utils.cjs');
const { isAvfoundationSupported, openTarget } = require('./os-open.cjs');

const { createRecordingStore } = require('./recording-store.cjs');
const { createLifecycleGate } = require('./lifecycle-gate.cjs');

const publicDir = path.join(__dirname, 'public');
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
  '.webm': 'video/webm',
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

function isLoopbackHostname(hostname) {
  const lower = String(hostname || '').toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(hostHeader.trim())) return null;
  try {
    const parsed = new URL(`http://${hostHeader.trim()}`);
    if (!isLoopbackHostname(parsed.hostname)) return null;
    return {
      host: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port || '',
    };
  } catch {
    return null;
  }
}

function validateLocalMutationRequest(req, { binary = false } = {}) {
  const hostInfo = parseHostHeader(req.headers && req.headers.host);
  if (!hostInfo) {
    return { ok: false, status: 403, error: 'Mutation requests are only allowed on loopback hosts.' };
  }

  const fetchSite = req.headers && req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.trim()) {
    const normalized = fetchSite.trim().toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'none') {
      return { ok: false, status: 403, error: 'Cross-site mutation requests are forbidden.' };
    }
  }

  const origin = req.headers && req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    let originUrl;
    try {
      originUrl = new URL(origin.trim());
    } catch {
      return { ok: false, status: 403, error: 'Invalid request origin.' };
    }
    if (
      originUrl.protocol !== 'http:'
      || !isLoopbackHostname(originUrl.hostname)
      || originUrl.host.toLowerCase() !== hostInfo.host
    ) {
      return { ok: false, status: 403, error: 'Same-origin local request required.' };
    }
  } else {
    const referer = req.headers && req.headers.referer;
    if (typeof referer === 'string' && referer.trim()) {
      let refUrl;
      try {
        refUrl = new URL(referer.trim());
      } catch {
        return { ok: false, status: 403, error: 'Invalid request referer.' };
      }
      if (
        refUrl.protocol !== 'http:'
        || !isLoopbackHostname(refUrl.hostname)
        || refUrl.host.toLowerCase() !== hostInfo.host
      ) {
        return { ok: false, status: 403, error: 'Same-origin local request required.' };
      }
    }
  }

  const contentType = req.headers && req.headers['content-type'];
  if (binary) {
    return contentType === 'application/octet-stream' ? { ok: true }
      : { ok: false, status: 415, error: 'Expected binary recording data.' };
  }
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
    return { ok: false, status: 415, error: 'Expected Content-Type: application/json.' };
  }

  return { ok: true };
}

async function readJsonObjectBody(req, limitBytes = 1024 * 1024) {
  const raw = await readRequestBody(req, limitBytes);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const err = new Error('Request body must be valid JSON.');
    err.statusCode = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Request body must be a JSON object.');
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function isNativeFolderPickerSupported(env = process.env, platform = process.platform) {
  if (platform !== 'darwin') return false;
  if (env && (env.DESKLENS_DISABLE_OS_PICKER === '1' || env.NODE_ENV === 'test')) return false;
  return true;
}

function pickFolderMacOs() {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "Choose DeskLens save folder")'],
      { timeout: 60000 },
      (error, stdout, stderr) => {
        if (error) {
          const msg = `${error.message || ''} ${stderr || ''}`;
          if (msg.includes('-128') || /User canceled/i.test(msg)) {
            resolve({ cancelled: true });
            return;
          }
          reject(new Error(stderr ? stderr.trim() : error.message));
          return;
        }
        const chosen = String(stdout || '').trim().replace(/\/+$/, '') || '/';
        resolve({ cancelled: false, path: chosen });
      }
    );
  });
}

function serveFile(res, filePath, { noStore = false } = {}) {
  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      sendError(res, 404, 'Not found');
      return;
    }
    const extension = path.extname(filePath).toLowerCase();
    const headers = {
      'content-type': contentTypes[extension] || 'application/octet-stream',
      'content-length': stat.size,
    };
    if (noStore) {
      headers['cache-control'] = 'no-store';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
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

async function captureAvfoundationFrame({ store: targetStore, deviceIndex, deviceLabel, subject, difficulty, notes }) {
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
    return await targetStore.saveCapture({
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
  const aliveProcesses = new Set();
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
    aliveProcesses.add(session);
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
      aliveProcesses.delete(session);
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
      aliveProcesses.delete(session);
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
    getActiveProcessCount: () => Math.max(sessions.size, aliveProcesses.size),
    startSession,
    stopSession,
    stopAll,
    getSession,
    touchSession,
    attachStream,
    sweepIdleSessions,
  };
}

function createDeskLensApp({
  env = process.env,
  configPath = resolveConfigPath(env),
  defaultOutputDir,
  now = () => new Date(),
  openTargetFn = (target, opts) => openTarget(childProcess, target, opts),
  pickFolderFn = pickFolderMacOs,
  pickerSupported = isNativeFolderPickerSupported(env),
  previewManager = createNativePreviewManager(),
  exportSpawn = childProcess.spawn,
  ffmpegBinary = 'ffmpeg',
  exportTimeoutMs,
  leaseTtlMs,
  unverifiedHoldMs,
  killGraceMs,
  cleanupOrphansOnStart = true,
} = {}) {
  const settingsManager = createSettingsManager({
    env,
    configPath,
    defaultOutputDir,
  });
  const appStore = createCaptureStore({
    outputDir: settingsManager.getOutputDir(),
    now,
  });

  const recordings = createRecordingStore(appStore, now);
  const lifecycleGate = createLifecycleGate({
    store: appStore,
    getNativePreviewActiveCount: () => (
      typeof previewManager.getActiveProcessCount === 'function'
        ? previewManager.getActiveProcessCount()
        : previewManager.sessions.size
    ),
    getRecordingActiveCount: () => recordings.getActiveCount(),
    spawn: exportSpawn,
    ffmpegBinary,
    now: () => now().getTime(),
    exportTimeoutMs,
    leaseTtlMs,
    unverifiedHoldMs,
    killGraceMs,
  });

  if (cleanupOrphansOnStart) {
    try {
      lifecycleGate.cleanupOrphanedMp4Parts(appStore.getOutputDir());
    } catch (_) {}
  }

  function resolveCapturePath(filePath, { mustExist = true } = {}) {
    const resolved = appStore.resolveCapture(filePath, { mustExist });
    return resolved ? resolved.imagePath : null;
  }

  function requireLocalMutation(req, res) {
    const check = validateLocalMutationRequest(req);
    if (!check.ok) {
      sendError(res, check.status, check.error);
      return false;
    }
    return true;
  }

  function handleGetSettings(res) {
    sendJson(res, 200, {
      ...settingsManager.getSettings(),
      pickerSupported: Boolean(pickerSupported),
    });
  }

  async function handleUpdateSettings(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 64 * 1024);
      await lifecycleGate.preemptExport('folder_changed');
      let updated;
      if (body.reset === true) {
        updated = settingsManager.resetOutputDir();
      } else {
        updated = settingsManager.setOutputDir(body.outputDir);
      }
      appStore.setOutputDir(updated.outputDir);
      sendJson(res, 200, {
        ...updated,
        pickerSupported: Boolean(pickerSupported),
      });
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        error: error.message,
        code: error.code || 'invalid_settings',
      });
    }
  }

  async function handlePickFolder(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      await readJsonObjectBody(req, 16 * 1024);
      if (!pickerSupported) {
        sendError(res, 400, 'Native folder picker is not available in this environment.');
        return;
      }
      const picked = await pickFolderFn();
      if (!picked || picked.cancelled) {
        sendJson(res, 200, { cancelled: true });
        return;
      }
      sendJson(res, 200, { cancelled: false, path: picked.path });
    } catch (error) {
      sendError(res, 400, error.message);
    }
  }

  async function handleRecording(req, res) {
    const match = /^\/api\/recordings\/(?:start|([a-f0-9-]{36})\/(finish|abort|chunk\/(0|[1-9]\d{0,9})))$/.exec(req.url);
    if (!match) return sendError(res, 400, 'Invalid recording request.');
    const [, id, action, seq] = match;
    const check = validateLocalMutationRequest(req, { binary: seq !== undefined });
    if (!check.ok) return sendError(res, check.status, check.error);
    if (req.headers.origin !== 'http://' + req.headers.host
        || (req.socket && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))) {
      return sendError(res, 403, 'Same-origin loopback required.');
    }
    try {
      if (seq !== undefined) {
        return sendJson(res, 200, await recordings.append(id, Number(seq), req));
      }
      const body = await readJsonObjectBody(req, 32 * 1024);
      if (!id) {
        const releaseStart = await lifecycleGate.beginRecordingStart();
        try {
          return sendJson(res, 201, await recordings.start(body));
        } finally {
          releaseStart();
        }
      }
      if (action === 'abort') return sendJson(res, 200, await recordings.abort(id));
      sendJson(res, 200, await recordings.finish(id, body));
    } catch (err) {
      sendError(res, err.statusCode || 500, err.statusCode ? err.message : 'Recording storage failed.');
    }
  }

  async function handleCapture(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 25 * 1024 * 1024);
      const { mimeType, imageBuffer } = decodeDataUrl(body.imageData);
      const result = await appStore.saveCapture({
        imageBuffer,
        mimeType,
        thumbnail: body.thumbnail,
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
      sendError(res, error.statusCode || 400, error.message);
    }
  }

  async function handleDeleteCapture(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 1024 * 1024);
      const candidate = appStore.resolveCapture(body.filePath, { mustExist: false });
      if (!candidate) {
        sendError(res, 400, 'Invalid file path or permission denied');
        return;
      }
      const deleted = await appStore.deleteCaptureLocked(body.filePath, {
        beforeDelete: (resolved) => {
          if (lifecycleGate.isExportingCapture(resolved)) {
            const err = new Error('Cannot delete a video while MP4 export is in progress.');
            err.statusCode = 409;
            err.code = 'export_in_progress';
            throw err;
          }
        },
      });
      if (!deleted) {
        sendError(res, 404, 'Capture file not found');
        return;
      }
      sendJson(res, 200, {
        success: true,
        deleted: deleted.deleted,
        relativeImagePath: deleted.relativeImagePath,
        deletedCount: deleted.deletedCount,
        deletedMp4: Boolean(deleted.deletedMp4),
      });
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        error: error.message,
        code: error.code || 'delete_failed',
      });
    }
  }

  function handleListCaptures(url, res) {
    try {
      const rawLimit = url.searchParams.get('limit');
      const rawOffset = url.searchParams.get('offset');
      const rawMaxScan = url.searchParams.get('maxScan');
      const limit = rawLimit !== null ? Number(rawLimit) : 20;
      const offset = rawOffset !== null ? Number(rawOffset) : 0;
      const kind = url.searchParams.get('kind') || 'all';
      const status = url.searchParams.get('status') || 'all';
      const q = url.searchParams.get('q') || '';
      const cursor = url.searchParams.get('cursor') || '';
      const maxScan = rawMaxScan !== null ? Number(rawMaxScan) : undefined;
      const page = appStore.listCaptures({ limit, offset, kind, status, q, cursor, maxScan });
      sendJson(res, 200, {
        ...page,
        outputDir: appStore.outputDir,
      });
    } catch (error) {
      sendError(res, 500, error.message);
    }
  }

  async function handleExportMp4(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 64 * 1024);
      const candidate = appStore.resolveCapture(body.filePath, { mustExist: false });
      if (!candidate) {
        sendJson(res, 400, { error: 'Invalid file path or permission denied', code: 'invalid_path' });
        return;
      }
      const result = await lifecycleGate.exportMp4(body.filePath);
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, error.statusCode || 500, {
        error: error.message,
        code: error.code || 'export_failed',
        ...(error.blockingReasons ? { blockingReasons: error.blockingReasons } : {}),
      });
    }
  }

  async function handleUpdateCaptureStatus(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 256 * 1024);
      const result = await appStore.updateCaptureStatus(body.filePaths, body.status);
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        error: error.message,
        code: error.code || 'status_update_failed',
      });
    }
  }

  async function handleRecoverAbandonedCaptures(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 256 * 1024);
      const result = await appStore.recoverAbandonedCaptures(body.filePaths, {
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        error: error.message,
        code: error.code || 'recover_failed',
      });
    }
  }

  async function handleResolveCapturePath(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 64 * 1024);
      const variant = typeof body.variant === 'string' && body.variant.trim()
        ? body.variant.trim().toLowerCase()
        : 'webm';
      if (variant !== 'webm' && variant !== 'mp4') {
        sendJson(res, 400, { error: 'Variant must be webm or mp4.', code: 'invalid_variant' });
        return;
      }
      const candidate = appStore.resolveCapture(body.filePath, { mustExist: false });
      if (!candidate) {
        sendJson(res, 400, { error: 'Invalid file path or permission denied', code: 'invalid_path' });
        return;
      }
      if (!candidate.fileName.toLowerCase().endsWith('.webm')) {
        sendJson(res, 400, { error: 'Path resolution is only supported for recorded videos.', code: 'not_video' });
        return;
      }
      const resolved = appStore.resolveCaptureVariant(body.filePath, variant);
      if (!resolved) {
        sendJson(res, 404, { error: 'Requested video file not found.', code: 'not_found' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        variant: resolved.variant,
        path: resolved.path,
        relativePath: resolved.relativePath,
      });
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        error: error.message,
        code: error.code || 'resolve_path_failed',
      });
    }
  }

  async function handleLifecycleLease(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 32 * 1024);
      const result = await lifecycleGate.updateClientLease(body);
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        error: error.message,
        code: error.code || 'invalid_lease',
      });
    }
  }

  function handleLifecycleStatus(res) {
    sendJson(res, 200, lifecycleGate.getStatus());
  }

  async function handleOpenScans(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      await readJsonObjectBody(req, 16 * 1024);
      const activeDir = appStore.outputDir;
      const currentSettings = settingsManager.getSettings();
      if (currentSettings.source === 'default' && !fs.existsSync(activeDir)) {
        fs.mkdirSync(activeDir, { recursive: true });
      }
      const check = validateWritableDirectory(activeDir);
      if (!check.ok) {
        sendError(res, 400, `Save folder is not accessible: ${check.error}`);
        return;
      }
      openTargetFn(check.canonicalPath, { folder: true });
      sendJson(res, 200, { opened: check.canonicalPath });
    } catch (error) {
      sendError(res, error.statusCode || 400, error.message);
    }
  }

  async function handleOpenFile(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 1024 * 1024);
      const candidate = appStore.resolveCapture(body.filePath, { mustExist: false });
      if (!candidate) {
        sendError(res, 400, 'Invalid file path or permission denied');
        return;
      }
      const variant = typeof body.variant === 'string' && body.variant.trim()
        ? body.variant.trim().toLowerCase()
        : 'primary';
      if (variant !== 'primary' && variant !== 'webm' && variant !== 'mp4') {
        sendError(res, 400, 'Invalid file variant');
        return;
      }
      const resolved = appStore.resolveCaptureVariant(body.filePath, variant);
      if (!resolved) {
        sendError(res, 404, 'File not found or invalid path');
        return;
      }
      openTargetFn(resolved.path, { folder: false });
      sendJson(res, 200, {
        opened: resolved.path,
        relativeImagePath: resolved.relativePath,
        variant: resolved.variant,
      });
    } catch (error) {
      sendError(res, error.statusCode || 400, error.message);
    }
  }

  async function handleNativeCapture(req, res) {
    if (!requireLocalMutation(req, res)) return;
    if (!isAvfoundationSupported()) {
      rejectUnsupportedAvfoundation(res);
      return;
    }
    try {
      const body = await readJsonObjectBody(req, 1024 * 1024);
      const deviceIndex = Number(body.deviceIndex);
      const releaseCapture = await lifecycleGate.beginNativeCapture();
      try {
        const result = await captureAvfoundationFrame({
          store: appStore,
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
      } finally {
        releaseCapture();
      }
    } catch (error) {
      sendError(res, error.statusCode || 400, error.stderr || error.message);
    }
  }

  async function handleStartNativePreview(req, res) {
    if (!requireLocalMutation(req, res)) return;
    if (!isAvfoundationSupported()) {
      rejectUnsupportedAvfoundation(res);
      return;
    }
    try {
      const body = await readJsonObjectBody(req, 1024 * 1024);
      const deviceIndex = Number(body.deviceIndex);
      const releaseStart = await lifecycleGate.beginNativePreviewStart();
      try {
        const session = previewManager.startSession({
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
      } finally {
        releaseStart();
      }
    } catch (error) {
      sendError(res, error.statusCode || 400, error.message);
    }
  }

  async function handleStopNativePreview(req, res) {
    if (!requireLocalMutation(req, res)) return;
    try {
      const body = await readJsonObjectBody(req, 1024 * 1024);
      const stopped = body.sessionId ? previewManager.stopSession(body.sessionId) : false;
      sendJson(res, 200, { stopped });
    } catch (error) {
      sendError(res, error.statusCode || 400, error.message);
    }
  }

  function handleNativePreviewStream(url, req, res) {
    const sessionId = url.searchParams.get('sessionId');
    const session = previewManager.getSession(sessionId);
    if (!session || session.closed) {
      sendError(res, 404, 'Native preview session not found');
      return;
    }
    previewManager.attachStream(sessionId, req, res);
  }

  function handleNativePreviewFrame(url, res) {
    const sessionId = url.searchParams.get('sessionId');
    const session = previewManager.touchSession(sessionId);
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

  async function handleNativePreview(url, req, res) {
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
    const releaseStart = await lifecycleGate.beginNativePreviewStart();
    try {
      if (req.destroyed || res.destroyed || res.writableEnded) return;
      const session = previewManager.startSession({ deviceIndex, deviceLabel });
      previewManager.attachStream(session.id, req, res, { stopOnDisconnect: true });
    } catch (error) {
      if (!res.headersSent) sendError(res, error.statusCode || 400, error.message);
    } finally {
      releaseStart();
    }
  }

  function requestHandler(req, res) {
    const hostInfo = parseHostHeader(req.headers && req.headers.host);
    if (!hostInfo) {
      sendError(res, 403, 'Loopback Host required.');
      return;
    }
    const rawPathname = String(req.url || '/').split('?')[0];
    let url;
    try {
      url = new URL(req.url, `http://${hostInfo.host}`);
    } catch {
      sendError(res, 400, 'Invalid request URL.');
      return;
    }
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if ((url.pathname.startsWith('/api/') || rawPathname.startsWith('/captures/')) &&
        fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      sendError(res, 403, 'Cross-site local API requests are forbidden.');
      return;
    }

    if (req.method === 'GET' && rawPathname.startsWith('/captures/')) {
      const requestedRel = rawPathname.replace(/^\/captures\//, '');
      const candidate = appStore.resolveCapture(requestedRel, { mustExist: false });
      if (!candidate) {
        sendError(res, 400, 'Invalid path');
        return;
      }
      const resolved = appStore.resolveCapture(requestedRel, { mustExist: true });
      if (!resolved) {
        sendError(res, 404, 'Not found');
        return;
      }
      serveFile(res, resolved.imagePath, { noStore: true });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/settings') {
      handleGetSettings(res);
      return;
    }

    if ((req.method === 'PUT' || req.method === 'POST') && url.pathname === '/api/settings') {
      handleUpdateSettings(req, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/pick-folder') {
      handlePickFolder(req, res);
      return;
    }

    if (req.method === 'POST' && rawPathname.startsWith('/api/recordings/')) {
      void handleRecording(req, res);
      return;
    }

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

    if (req.method === 'POST' && url.pathname === '/api/captures/export-mp4') {
      handleExportMp4(req, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/captures/status') {
      handleUpdateCaptureStatus(req, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/captures/recover') {
      handleRecoverAbandonedCaptures(req, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/captures/path') {
      handleResolveCapturePath(req, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/lifecycle/lease') {
      handleLifecycleLease(req, res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/lifecycle/status') {
      handleLifecycleStatus(res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/open-scans') {
      handleOpenScans(req, res);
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
      void handleNativePreview(url, req, res);
      return;
    }

    if (req.method === 'GET') {
      const requestPath = url.pathname === '/' ? '/index.html' : url.pathname;
      const filePath = safeJoin(publicDir, requestPath);
      if (!filePath) {
        sendError(res, 400, 'Invalid path');
        return;
      }
      const realPublic = realpathSafe(publicDir);
      const lstat = lstatSafe(filePath);
      if (!realPublic || !lstat || lstat.isSymbolicLink() || !lstat.isFile()) {
        sendError(res, 404, 'Not found');
        return;
      }
      const realFile = realpathSafe(filePath);
      if (!realFile || !isInsideRoot(realPublic, realFile)) {
        sendError(res, 400, 'Invalid path');
        return;
      }
      serveFile(res, realFile);
      return;
    }

    sendError(res, 405, 'Method not allowed');
  }

  const httpServer = http.createServer(requestHandler);
  httpServer.on('close', () => {
    void recordings.close();
    previewManager.stopAll('server-close');
    void lifecycleGate.preemptExport('server_close');
  });

  return {
    server: httpServer,
    requestHandler,
    store: appStore,
    settingsManager,
    nativePreviewManager: previewManager,
    lifecycleGate,
    recordings,
    resolveCapturePath,
  };
}

const defaultApp = createDeskLensApp();
const nativePreviewManager = defaultApp.nativePreviewManager;
const server = defaultApp.server;
const store = defaultApp.store;
const settingsManager = defaultApp.settingsManager;
const resolveCapturePath = defaultApp.resolveCapturePath;

if (require.main === module) {
  const handleProcessShutdown = () => {
    nativePreviewManager.stopAll('process-signal');
    void defaultApp.lifecycleGate.preemptExport('process_signal');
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
  createDeskLensApp,
  isNativeFolderPickerSupported,
  validateLocalMutationRequest,
  nativePreviewManager,
  server,
  decodeDataUrl,
  parseAvfoundationVideoDevices,
  parseFfprobeDimensions,
  safeJoin,
  resolveCapturePath,
  settingsManager,
  store,
};
