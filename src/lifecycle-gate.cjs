const childProcess = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  inspectSafeSiblingFile,
  isInsideRoot,
  isValidDateDirName,
  lstatSafe,
  realpathSafe,
} = require('./path-utils.cjs');

const DEFAULT_LEASE_TTL_MS = 15000;
const DEFAULT_EXPORT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 1500;
const MAX_TOMBSTONES = 10000;
const VP8_COLOR_MATRICES = new Set(['bt709', 'bt470bg', 'smpte170m', 'smpte240m', 'bt2020nc', 'bt2020c']);
const ORPHAN_MP4_PART_RE = /^\..+\.desklens-mp4-(\d+)-[0-9a-f-]{36}\.part$/i;
const ACTIVE_LEASE_STATES = new Set(['reserving', 'connecting', 'live']);
const ALLOWED_LEASE_SOURCES = new Set(['webrtc', 'display', 'native', 'synthetic', 'unknown']);

function createError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function isPidConfirmedDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === 'ESRCH');
  }
}

function checkCancellation(job) {
  if (job.cancelled) throw createError(409, 'export_cancelled', 'MP4 export was cancelled.');
}

function checkSourceStat(job, st) {
  if (!st?.isFile() || st.dev !== job.srcDev || st.ino !== job.srcIno
      || st.size !== job.srcSize || st.mtimeMs !== job.srcMtime || st.ctimeMs !== job.srcCtime) {
    throw createError(409, 'source_changed', 'Source WebM recording changed or was removed during export.');
  }
}

// At most one read in flight. Preemption waits for that read and close(), never the whole file.
async function hashSource(job) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  try {
    const file = await fs.promises.open(job.srcPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      checkSourceStat(job, await file.stat());
      let remaining = job.srcSize;
      while (remaining > 0) {
        checkCancellation(job);
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, remaining), null);
        checkCancellation(job);
        if (!bytesRead) throw createError(409, 'source_changed', 'Unexpected end of WebM recording.');
        hash.update(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      return hash.digest('hex');
    } finally {
      await file.close();
    }
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err.code)) {
      throw createError(409, 'source_changed', 'Source WebM recording was removed or replaced.');
    }
    throw err;
  }
}

function buildMp4ExportArgs({ inputPath, outputPartPath, colorMatrix }) {
  const pad = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  // Native VP8 decoding can replace the WebM container's declared matrix.
  // Restore that declaration before any filter or encoder conversion, without
  // resampling the YUV data. Unknown/unprobed inputs retain normal FFmpeg behavior.
  const filter = VP8_COLOR_MATRICES.has(colorMatrix)
    ? 'setparams=colorspace=' + colorMatrix + ',' + pad : pad;
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-vf',
    filter,
    '-c:v',
    'libx264',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-c:a',
    'aac',
    '-f',
    'mp4',
    outputPartPath,
  ];
}

function cleanupOrphanedMp4Parts(rootDir) {
  const realRoot = realpathSafe(rootDir);
  if (!realRoot) return 0;

  let removed = 0;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!isValidDateDirName(entry.name)) continue;
    const dateDirPath = path.join(realRoot, entry.name);
    const realDateDir = realpathSafe(dateDirPath);
    if (!realDateDir || !isInsideRoot(realRoot, realDateDir) || realDateDir === realRoot) continue;

    let files;
    try {
      files = fs.readdirSync(realDateDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const file of files) {
      if (file.isSymbolicLink() || !file.isFile()) continue;
      const match = ORPHAN_MP4_PART_RE.exec(file.name);
      if (!match) continue;
      const ownerPid = Number(match[1]);
      if (!isPidConfirmedDead(ownerPid)) continue;
      const check = inspectSafeSiblingFile(realDateDir, file.name);
      if (check.status === 'ok') {
        try {
          fs.unlinkSync(check.path);
          removed += 1;
        } catch (_) {}
      }
    }
  }

  return removed;
}

function createLifecycleGate({
  store,
  getNativePreviewActiveCount = () => 0,
  getRecordingActiveCount = () => 0,
  spawn = childProcess.spawn,
  ffmpegBinary = 'ffmpeg',
  now = () => Date.now(),
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  exportTimeoutMs = DEFAULT_EXPORT_TIMEOUT_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
} = {}) {
  const clientLeases = new Map();
  const clientTombstones = new Map();
  let activeNativeCaptures = 0;
  let pendingNativeStarts = 0;
  let pendingRecordingStarts = 0;
  let activeExport = null;

  function recordTombstone(clientId, generation, releasedAt) {
    const prev = clientTombstones.get(clientId);
    const nextGen = prev ? Math.max(prev.generation, generation) : generation;
    clientTombstones.delete(clientId);
    clientTombstones.set(clientId, { generation: nextGen, releasedAt });
    if (clientTombstones.size > MAX_TOMBSTONES) {
      const oldestKey = clientTombstones.keys().next().value;
      if (oldestKey !== undefined) clientTombstones.delete(oldestKey);
    }
  }

  /**
   * Fail-closed lease inspection:
   * Missing heartbeats NEVER auto-expire a live capture into `idle`.
   * Leases past `expiresAt` remain `unverified` and continue blocking MP4 export
   * until the client explicitly renews or releases (`state: 'idle'`).
   */
  function getClientLeaseSnapshot() {
    const currentMs = now();
    const active = [];
    const unverified = [];
    for (const lease of clientLeases.values()) {
      if (currentMs < lease.expiresAt) {
        active.push({ ...lease, status: 'active' });
      } else {
        unverified.push({ ...lease, status: 'unverified' });
      }
    }
    return { active, unverified };
  }

  function getBlockingReasons() {
    const reasons = [];
    const leases = getClientLeaseSnapshot();
    if (leases.active.length > 0) {
      reasons.push({ code: 'client_capture_active', count: leases.active.length });
    }
    if (leases.unverified.length > 0) {
      reasons.push({ code: 'client_lease_unverified', count: leases.unverified.length });
    }
    const nativePreviewCount = Number(getNativePreviewActiveCount()) || 0;
    if (nativePreviewCount > 0 || pendingNativeStarts > 0) {
      reasons.push({ code: 'native_preview_active', count: nativePreviewCount + pendingNativeStarts });
    }
    if (activeNativeCaptures > 0) {
      reasons.push({ code: 'native_capture_active', count: activeNativeCaptures });
    }
    const recordingCount = Number(getRecordingActiveCount()) || 0;
    if (recordingCount > 0 || pendingRecordingStarts > 0) {
      reasons.push({ code: 'recording_active', count: recordingCount + pendingRecordingStarts });
    }
    return reasons;
  }

  function terminateExportProc(job) {
    const proc = job.proc;
    if (!proc || job.procExited) return;
    if (!proc.killed) {
      try {
        proc.kill('SIGTERM');
      } catch (_) {}
    }
    if (!job.killTimer && killGraceMs > 0) {
      job.killTimer = setTimeout(() => {
        job.killTimer = null;
        if (job.procExited) return;
        try {
          proc.kill('SIGKILL');
        } catch (_) {}
      }, killGraceMs);
    }
  }

  function preemptExport(reason = 'preempted') {
    const job = activeExport;
    if (!job) return Promise.resolve(false);
    if (!job.cancelled) {
      job.cancelled = true;
      job.cancelReason = reason;
      terminateExportProc(job);
    }
    return job.donePromise.then(() => true);
  }

  async function updateClientLease({ clientId, generation, state, sourceType = 'unknown' } = {}) {
    if (typeof clientId !== 'string' || !/^[a-zA-Z0-9._-]{4,128}$/.test(clientId.trim())) {
      throw createError(400, 'invalid_client_id', 'clientId must be a valid identifier.');
    }
    const id = clientId.trim();
    const gen = Number(generation);
    if (!Number.isInteger(gen) || gen < 0) {
      throw createError(400, 'invalid_generation', 'generation must be a non-negative integer.');
    }
    const nextState = typeof state === 'string' ? state.trim().toLowerCase() : '';
    if (nextState !== 'idle' && !ACTIVE_LEASE_STATES.has(nextState)) {
      throw createError(400, 'invalid_state', 'state must be idle, reserving, connecting, or live.');
    }
    const normalizedSource = ALLOWED_LEASE_SOURCES.has(sourceType) ? sourceType : 'unknown';

    const existing = clientLeases.get(id);
    const tombstone = clientTombstones.get(id);
    const maxKnownGen = Math.max(
      existing ? existing.generation : -1,
      tombstone ? tombstone.generation : -1
    );

    // Reject stale generations (including stale heartbeats arriving after an `idle` tombstone).
    if (gen < maxKnownGen) {
      return {
        ok: true,
        ignored: true,
        preempted: false,
        lease: existing ? { ...existing } : null,
      };
    }
    if (!existing && tombstone && gen === tombstone.generation && nextState !== 'idle') {
      return {
        ok: true,
        ignored: true,
        preempted: false,
        lease: null,
      };
    }

    const currentMs = now();
    if (nextState === 'idle') {
      clientLeases.delete(id);
      recordTombstone(id, gen, currentMs);
      return {
        ok: true,
        ignored: false,
        preempted: false,
        lease: null,
      };
    }

    // Synchronous reservation BEFORE awaiting export preemption so no export can slip in.
    const lease = {
      clientId: id,
      generation: gen,
      state: nextState,
      sourceType: normalizedSource,
      lastHeartbeatAt: currentMs,
      expiresAt: currentMs + leaseTtlMs,
    };
    clientLeases.set(id, lease);

    const preempted = await preemptExport(`client_${nextState}`);
    return {
      ok: true,
      ignored: false,
      preempted,
      lease: { ...lease },
    };
  }

  async function beginNativePreviewStart() {
    pendingNativeStarts += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pendingNativeStarts = Math.max(0, pendingNativeStarts - 1);
    };
    try {
      await preemptExport('native_preview_started');
      return release;
    } catch (err) {
      release();
      throw err;
    }
  }

  async function beginNativeCapture() {
    activeNativeCaptures += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeNativeCaptures = Math.max(0, activeNativeCaptures - 1);
    };
    try {
      await preemptExport('native_capture_started');
      return release;
    } catch (err) {
      release();
      throw err;
    }
  }

  async function beginRecordingStart() {
    pendingRecordingStarts += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pendingRecordingStarts = Math.max(0, pendingRecordingStarts - 1);
    };
    try {
      await preemptExport('recording_started');
      return release;
    } catch (err) {
      release();
      throw err;
    }
  }

  function isExportingCapture(resolvedCapture) {
    if (!activeExport || !resolvedCapture) return false;
    if (
      activeExport.realRoot === resolvedCapture.rootDir
      && activeExport.relativeWebm === resolvedCapture.relativeImagePath
    ) {
      return true;
    }
    if (
      resolvedCapture.stat
      && activeExport.srcDev === resolvedCapture.stat.dev
      && activeExport.srcIno === resolvedCapture.stat.ino
    ) {
      return true;
    }
    return false;
  }

  function getStatus() {
    const leases = getClientLeaseSnapshot();
    const blockingReasons = getBlockingReasons();
    return {
      idle: blockingReasons.length === 0 && !activeExport,
      blockingReasons,
      activeClients: leases.active.length,
      unverifiedClients: leases.unverified.length,
      nativePreviewActive: (Number(getNativePreviewActiveCount()) || 0) + pendingNativeStarts,
      nativeCaptureActive: activeNativeCaptures,
      recordingActive: (Number(getRecordingActiveCount()) || 0) + pendingRecordingStarts,
      exporting: activeExport ? {
        id: activeExport.id,
        filePath: activeExport.relativeWebm,
        startedAt: activeExport.startedAt,
      } : null,
    };
  }

  function exportMp4(filePath) {
    // All checks and slot reservation MUST remain strictly synchronous before any await!
    const resolved = store.resolveCapture(filePath, { mustExist: true });
    if (!resolved) {
      throw createError(404, 'not_found', 'Recording file not found or invalid path.');
    }
    if (!resolved.fileName.toLowerCase().endsWith('.webm')) {
      throw createError(400, 'not_video', 'Only WebM recordings can be exported to MP4.');
    }

    if (activeExport) {
      throw createError(409, 'export_busy', 'Another MP4 export is already in progress.');
    }

    const blocking = getBlockingReasons();
    if (blocking.length > 0) {
      const hasUnverified = blocking.some((b) => b.code === 'client_lease_unverified');
      const msg = hasUnverified
        ? 'Cannot export MP4 while a disconnected preview session is still unverified.'
        : 'Stop live preview or recording before exporting MP4.';
      const err = createError(409, 'capture_active', msg);
      err.blockingReasons = blocking;
      throw err;
    }

    const mp4Name = `${resolved.baseName}.mp4`;
    const targetCheck = inspectSafeSiblingFile(resolved.realDateDir, mp4Name);
    if (targetCheck.status === 'unsafe') {
      throw createError(409, 'unsafe_target', 'Target MP4 path is unsafe or a symlink.');
    }
    if (targetCheck.status === 'ok' && targetCheck.stat && targetCheck.stat.size > 0) {
      return Promise.resolve({
        ok: true,
        filePath: resolved.relativeImagePath,
        mp4Path: `${resolved.dateDir}/${mp4Name}`,
        alreadyExisted: true,
      });
    }

    // Pin directory, source path, source dev/ino/size, and timestamps before the first async read.
    const realRoot = resolved.rootDir;
    const realDateDir = resolved.realDateDir;
    const srcPath = resolved.imagePath;
    const targetMp4Path = path.join(realDateDir, mp4Name);
    const relativeWebm = resolved.relativeImagePath;
    const relativeMp4 = `${resolved.dateDir}/${mp4Name}`;
    const partName = `.${resolved.baseName}.desklens-mp4-${process.pid}-${randomUUID()}.part`;
    const partPath = path.join(realDateDir, partName);

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const job = {
      id: randomUUID(),
      startedAt: now(),
      realRoot,
      realDateDir,
      srcPath,
      srcDev: resolved.stat.dev,
      srcIno: resolved.stat.ino,
      srcSize: resolved.stat.size,
      srcMtime: resolved.stat.mtimeMs,
      srcCtime: resolved.stat.ctimeMs,
      relativeWebm,
      relativeMp4,
      targetMp4Path,
      partPath,
      partDev: null,
      partIno: null,
      proc: null,
      procExited: false,
      cancelled: false,
      cancelReason: '',
      timedOut: false,
      timeoutTimer: null,
      killTimer: null,
      donePromise,
      resolveDone,
    };

    // Reserve single export slot synchronously BEFORE any async boundary.
    activeExport = job;

    return runExportJob(job);
  }

  function isOwnedPart(job, st) {
    return Boolean(
      st
      && !st.isSymbolicLink()
      && st.isFile()
      && job.partDev !== null
      && job.partIno !== null
      && st.dev === job.partDev
      && st.ino === job.partIno
    );
  }

  function checkSourcePath(job) {
    checkCancellation(job);
    if (realpathSafe(store.getOutputDir()) !== job.realRoot) {
      throw createError(409, 'folder_changed', 'Save folder changed during MP4 export.');
    }
    if (realpathSafe(job.realDateDir) !== job.realDateDir) {
      throw createError(409, 'folder_changed', 'Archive date directory changed during MP4 export.');
    }
    checkSourceStat(job, lstatSafe(job.srcPath));
  }

  // Probe the container (not decoded frames), under the same exclusive export
  // lease. It is optional on installs without ffprobe, bounded, and preemptible.
  async function probeVp8ColorMatrix(job) {
    checkCancellation(job);
    const probeBinary = path.isAbsolute(ffmpegBinary)
      ? path.join(path.dirname(ffmpegBinary), 'ffprobe') : 'ffprobe';
    const proc = childProcess.spawn(probeBinary, [
      '-v', 'error', '-probesize', '1048576', '-analyzeduration', '1000000',
      '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,color_space',
      '-of', 'json', job.srcPath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    job.proc = proc;
    job.procExited = false;
    let output = '';
    let invalid = false;
    const timer = setTimeout(() => {
      invalid = true;
      terminateExportProc(job);
    }, 2500);
    try {
      const code = await new Promise(resolve => {
        let settled = false;
        const done = code => {
          if (settled) return;
          settled = true;
          job.procExited = true;
          resolve(code);
        };
        proc.stdout.on('data', chunk => {
          if (invalid) return;
          output += chunk.toString('utf8');
          if (output.length > 8192) {
            invalid = true;
            terminateExportProc(job);
          }
        });
        proc.on('error', () => {
          invalid = true;
          if (!proc.pid) done(null);
        });
        proc.on('close', done);
      });
      checkCancellation(job);
      if (invalid || code !== 0) return null;
      try {
        const stream = JSON.parse(output).streams?.[0];
        return stream?.codec_name === 'vp8' && stream.pix_fmt === 'yuv420p'
          && VP8_COLOR_MATRICES.has(stream.color_space) ? stream.color_space : null;
      } catch (_) { return null; }
    } finally {
      clearTimeout(timer);
      clearTimeout(job.killTimer);
      job.killTimer = null;
      job.proc = null;
      job.procExited = false;
    }
  }

  async function runExportJob(job) {
    let createdPart = false;
    let published = false;
    let partFd = null;

    try {
      const srcSha256 = await hashSource(job);
      checkSourcePath(job);
      const colorMatrix = await probeVp8ColorMatrix(job);
      checkSourcePath(job);
      // Keep the exclusive file descriptor alive until publication/cleanup.
      // Recording only dev/ino and immediately closing permits Linux to reuse the
      // inode for a replacement pathname after unlink, falsely proving ownership.
      partFd = fs.openSync(job.partPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      createdPart = true;
      const createdStat = fs.fstatSync(partFd);
      job.partDev = createdStat.dev;
      job.partIno = createdStat.ino;

      checkCancellation(job);

      const args = buildMp4ExportArgs({
        inputPath: job.srcPath,
        outputPartPath: job.partPath,
        colorMatrix,
      });

      const proc = spawn(ffmpegBinary, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      job.proc = proc;

      if (exportTimeoutMs > 0) {
        job.timeoutTimer = setTimeout(() => {
          job.timeoutTimer = null;
          if (job.procExited) return;
          job.timedOut = true;
          terminateExportProc(job);
        }, exportTimeoutMs);
      }

      let stderr = '';
      if (proc.stderr) {
        proc.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
          if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
      }

      const exitResult = await new Promise((resolve) => {
        let settled = false;
        const settle = (outcome) => {
          if (settled) return;
          settled = true;
          job.procExited = true;
          resolve(outcome);
        };
        let processError = null;
        proc.on('error', (error) => {
          // A failed kill can emit error while the process still owns the part.
          processError = error;
          if (!proc.pid) settle({ error, code: null, signal: null });
        });
        proc.on('close', (code, signal) => settle({ error: processError, code, signal }));
      });

      if (exitResult.error) {
        if (exitResult.error.code === 'ENOENT') {
          throw createError(503, 'ffmpeg_missing', 'FFmpeg is not installed or unavailable on this system.');
        }
        throw createError(500, 'export_failed', `FFmpeg process error: ${exitResult.error.message}`);
      }

      checkCancellation(job);

      if (job.timedOut) {
        throw createError(504, 'export_timeout', 'MP4 export timed out.');
      }

      if (exitResult.code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ') || `exit code ${exitResult.code}`;
        throw createError(500, 'export_failed', `FFmpeg MP4 export failed: ${detail.slice(0, 240)}`);
      }

      checkSourcePath(job);
      const postSha256 = await hashSource(job);
      checkSourcePath(job);
      if (postSha256 !== srcSha256) {
        throw createError(409, 'source_changed', 'Source WebM recording content changed in place during export.');
      }

      const partCheck = lstatSafe(job.partPath);
      if (!isOwnedPart(job, partCheck)) {
        throw createError(409, 'part_changed', 'Temporary MP4 output file was replaced during export.');
      }
      if (partCheck.nlink !== 1 || partCheck.size <= 0) {
        throw createError(500, 'empty_output', 'FFmpeg produced an empty or invalid MP4 output.');
      }

      // Never overwrite an already-present target MP4 (including one created concurrently).
      const targetBefore = lstatSafe(job.targetMp4Path);
      if (targetBefore) {
        if (targetBefore.isSymbolicLink() || !targetBefore.isFile()) {
          throw createError(409, 'unsafe_target', 'Target MP4 path became unsafe.');
        }
        throw createError(409, 'target_exists', 'Target MP4 already exists; refusing to overwrite.');
      }

      checkCancellation(job);

      // Atomic non-clobbering publish via hard-link when available (kernel EEXIST prevents overwriting).
      if (typeof fs.linkSync === 'function') {
        try {
          fs.linkSync(job.partPath, job.targetMp4Path);
          published = true;
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            throw createError(409, 'target_exists', 'Target MP4 was created concurrently; refusing to overwrite.');
          }
          throw err;
        }
        // Unlink only our verified temporary part path
        const partAfterLink = lstatSafe(job.partPath);
        if (isOwnedPart(job, partAfterLink)) {
          try { fs.unlinkSync(job.partPath); } catch (_) {}
        }
      } else {
        fs.renameSync(job.partPath, job.targetMp4Path);
        published = true;
      }

      return {
        ok: true,
        filePath: job.relativeWebm,
        mp4Path: job.relativeMp4,
        alreadyExisted: false,
      };
    } finally {
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = null;
      }
      if (job.killTimer) {
        clearTimeout(job.killTimer);
        job.killTimer = null;
      }
      if (createdPart && !published) {
        // Only remove the temp part if it STILL has our exact pinned (dev, ino) — never delete another file!
        const partStat = lstatSafe(job.partPath);
        if (isOwnedPart(job, partStat)) {
          try {
            fs.unlinkSync(job.partPath);
          } catch (_) {}
        }
      }
      // Release the pinned inode only after ownership checks and cleanup.
      if (partFd !== null) {
        try { fs.closeSync(partFd); } catch (_) {}
      }
      if (activeExport === job) {
        activeExport = null;
      }
      job.resolveDone();
    }
  }

  return {
    updateClientLease,
    beginNativePreviewStart,
    beginNativeCapture,
    beginRecordingStart,
    preemptExport,
    exportMp4,
    isExportingCapture,
    getBlockingReasons,
    getStatus,
    cleanupOrphanedMp4Parts,
  };
}

module.exports = {
  DEFAULT_EXPORT_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_LEASE_TTL_MS,
  ORPHAN_MP4_PART_RE,
  buildMp4ExportArgs,
  cleanupOrphanedMp4Parts,
  createLifecycleGate,
};
