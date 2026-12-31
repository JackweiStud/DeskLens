const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { formatDateDir, formatTimestamp, formatLocalIso, safeThumbnail } = require('./capture-store.cjs');
const { resolveSafeCapturePath } = require('./path-utils.cjs');

const MAX_CHUNK = 8 * 1024 * 1024;
const WEBM_HEADER = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

const CLUSTER = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
const ALLOWED_SOURCE_TYPES = new Set(['webrtc', 'native', 'display', 'synthetic']);
const ALLOWED_DISPLAY_SURFACES = new Set(['monitor', 'window', 'browser', 'unknown']);

// Detect header-only stops without buffering the stream or invoking a transcoder.
// Both four-byte markers can straddle network reads or MediaRecorder events.
function inspectWebM(session, chunk) {
  if (session.hasMedia) return;
  const boundary = Buffer.concat([session.tail, chunk.subarray(0, 3)]);
  session.webm ||= boundary.includes('webm') || chunk.includes('webm');
  session.hasMedia = session.webm && (boundary.includes(CLUSTER) || chunk.includes(CLUSTER));
  session.tail = chunk.length >= 3 ? Buffer.from(chunk.subarray(-3)) : boundary.subarray(-3);
}

function error(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

async function assertFree(file) {
  const stat = await fs.lstat(file).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (stat) throw error(409, 'Recording destination occupied.');
}

function createRecordingStore(store, now, { idleMs = 30000 } = {}) {
  const sessions = new Map();

  function arm(session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => discard(session), idleMs);
    session.timer.unref();
  }

  async function discard(session) {
    sessions.delete(session.id);
    clearTimeout(session.timer);
    session.request?.destroy();
    await session.file?.close().catch(() => {});
  }

  async function start({ width, height, microphone, deviceLabel, sourceType, displaySurface }) {
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 32768)
        || typeof microphone !== 'boolean') throw error(400, 'Invalid recording settings.');
    if (sessions.size >= 4) throw error(409, 'Too many active recordings.');
    const date = now();
    const id = randomUUID();
    const suffix = '-recording-' + id.replaceAll('-', '') + '-001.webm';
    const day = formatDateDir(date);
    const relative = day + '/' + formatTimestamp(date) + suffix;
    const output = store.getOutputDir();
    const meta = {
      started_at: formatLocalIso(date), source: 'recording', status: 'unprocessed', width, height, microphone,
      device_label: typeof deviceLabel === 'string' ? deviceLabel.slice(0, 512) : '',
    };
    if (typeof sourceType === 'string' && ALLOWED_SOURCE_TYPES.has(sourceType)) {
      meta.source_type = sourceType;
    }
    if (typeof displaySurface === 'string' && ALLOWED_DISPLAY_SURFACES.has(displaySurface)) {
      meta.display_surface = displaySurface;
    }
    const session = {
      id, suffix, next: 0, bytes: 0, busy: true, tail: Buffer.alloc(0),
      meta,
    };
    sessions.set(id, session);
    try {
      await fs.mkdir(output, { recursive: true });
      if (!(await fs.lstat(output)).isDirectory()) throw error(400, 'Invalid archive folder.');
      session.root = await fs.realpath(output);
      await fs.mkdir(path.join(session.root, day), { recursive: true });
      const resolved = resolveSafeCapturePath(session.root, relative, { mustExist: false });
      if (!resolved?.metaPath || resolved.stat) throw error(400, 'Invalid recording path.');
      session.part = resolved.imagePath + '.part';
      session.file = await fs.open(session.part, 'wx', 0o600);
      session.stat = await session.file.stat();
      session.busy = false;
      arm(session);
      return { id };
    } catch (err) {
      await discard(session);
      throw err;
    }
  }

  function acquire(id) {
    const session = sessions.get(id);
    if (!session) throw error(404, 'Recording unavailable.');
    if (session.busy) throw error(409, 'Recording busy.');
    session.busy = true;
    return session;
  }

  async function append(id, sequence, req) {
    const s = acquire(id);
    if (s.next !== sequence) {
      s.busy = false;
      throw error(409, 'Unexpected chunk sequence.');
    }
    try {
      const length = Number(req.headers['content-length']);
      if (length > MAX_CHUNK) throw error(413, 'Recording chunk too large.');
      if (!Number.isSafeInteger(length) || length <= 0) throw error(400, 'Expected bounded binary chunk.');
      s.request = req;
      arm(s);
      let size = 0;
      // Stream directly to the one open handle. ACK only after all writes (including short writes).
      for await (const chunk of req) {
        if (size + chunk.length > length) throw error(413, 'Chunk exceeds declared length.');
        for (let i = 0; i < chunk.length && s.bytes + size + i < WEBM_HEADER.length; i++) {
          if (chunk[i] !== WEBM_HEADER[s.bytes + size + i]) throw error(400, 'Expected WebM.');
        }
        inspectWebM(s, chunk);
        await s.file.writeFile(chunk);
        size += chunk.length;
      }
      if (size !== length) throw error(400, 'Incomplete recording chunk.');
      if ((s.next + 1) % 5 === 0) await s.file.sync();
      if (!sessions.has(id)) throw error(408, 'Recording expired.');
      s.request = null;
      s.bytes += size;
      s.next++;
      s.busy = false;
      arm(s);
      return { next: s.next };
    } catch (err) {
      await discard(s);
      throw err;
    }
  }

  async function finish(id, { chunks, bytes, durationMs, thumbnail }) {
    const s = acquire(id);
    if (s.next !== chunks || bytes !== s.bytes || bytes <= WEBM_HEADER.length
        || !Number.isSafeInteger(durationMs) || durationMs <= 0) {
      s.busy = false;
      throw error(409, 'Recording does not match acknowledged data.');
    }
    clearTimeout(s.timer);
    try {
      if (!s.hasMedia) throw error(400, 'Recording has no WebM media cluster.');
      const completed = now();
      const published = new Date();
      await s.file.utimes(published, published);
      await s.file.sync();
      await s.file.close();
      s.file = null;
      const relative = formatDateDir(completed) + '/' + formatTimestamp(completed) + s.suffix;
      if (await fs.realpath(s.root) !== s.root) throw error(409, 'Archive folder changed.');
      await fs.mkdir(path.join(s.root, formatDateDir(completed)), { recursive: true });
      const meta = {
        ...s.meta, captured_at: formatLocalIso(completed), bytes, durationMs,
        thumbnail: safeThumbnail(thumbnail),
      };
      const target = resolveSafeCapturePath(s.root, relative, { mustExist: false });
      if (!target?.metaPath || target.stat || target.rootDir !== s.root
          || await fs.realpath(path.dirname(s.part)) !== path.dirname(s.part)) {
        throw error(409, 'Recording path changed.');
      }
      const current = await fs.lstat(s.part);
      if (!current.isFile() || current.dev !== s.stat.dev || current.ino !== s.stat.ino
          || current.size !== bytes || current.nlink !== 1) throw error(409, 'Recording file changed.');
      // Publish the media last. An orphan sidecar cannot enter history.
      await fs.writeFile(target.metaPath, JSON.stringify(meta, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await assertFree(target.imagePath);
      await fs.rename(s.part, target.imagePath);
      return { kind: 'video', imagePath: relative, imageUrl: '/captures/' + relative, meta,
        currentFolder: await fs.realpath(store.getOutputDir()).catch(() => null) === s.root };
    } finally {
      sessions.delete(id);
      await s.file?.close().catch(() => {});
    }
  }

  async function abort(id) {
    const writing = sessions.get(id);
    await discard(writing?.request ? writing : acquire(id));
    return { aborted: true };
  }

  return {
    start,
    append,
    finish,
    abort,
    getActiveCount: () => sessions.size,
    hasActive: () => sessions.size > 0,
    close: () => Promise.all([...sessions.values()].map(discard)),
  };
}

module.exports = { createRecordingStore };
