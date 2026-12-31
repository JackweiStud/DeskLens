const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  inspectSafeSiblingFile,
  isInsideRoot,
  lstatSafe,
  realpathSafe,
  resolveSafeCapturePath,
} = require('./path-utils.cjs');

const MAX_META_BYTES = 64 * 1024;
const VALID_STATUSES = new Set(['unprocessed', 'queued', 'processing', 'archived', 'failed']);
const DEFAULT_LOCK_TTL_MS = 10000;
const DEFAULT_LOCK_WAIT_MS = 5000;
const MAX_ARCHIVE_REF_LEN = 512;
const MAX_FAILED_REASON_LEN = 160;

function pad(number, length = 2) {
  return String(number).padStart(length, '0');
}

function formatLocalIso(date) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hour = date.getHours();
  const minute = date.getMinutes();
  const second = date.getSeconds();
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${offset}`;
}

function createError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function normalizeStatus(raw) {
  if (typeof raw === 'string' && VALID_STATUSES.has(raw)) {
    return raw;
  }
  return 'unprocessed';
}

function parseStrictStatus(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, status: 'unprocessed' };
  }
  if (typeof raw === 'string' && VALID_STATUSES.has(raw)) {
    return { ok: true, status: raw };
  }
  return { ok: false, reason: 'unknown_status', status: 'unknown' };
}

function buildIdempotencyKey(relativeImagePath) {
  return `desklens:v1:${relativeImagePath}`;
}

function sanitizePlainText(value, maxLen = 512) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

function sanitizeArchiveRef(value) {
  const cleaned = sanitizePlainText(value, MAX_ARCHIVE_REF_LEN);
  if (!cleaned) return '';
  const compact = cleaned.replace(/\s+/g, '').toLowerCase();
  if (/^(?:javascript|vbscript|data|file|blob):/.test(compact)) {
    return '';
  }
  return cleaned;
}

function sanitizeFailedReason(value) {
  return sanitizePlainText(value, MAX_FAILED_REASON_LEN);
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'invalid';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err && err.code === 'ESRCH') return 'dead';
    if (err && err.code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

function isLocalClaimantDead(data, { probePidFn = probePid, hostname = os.hostname() } = {}) {
  if (!data || typeof data !== 'object') return false;
  if (data.status !== 'processing') return false;
  if (!Number.isInteger(data.claimed_pid) || data.claimed_pid <= 0) return false;
  if (typeof data.claim_host === 'string' && data.claim_host && data.claim_host !== hostname) {
    return false;
  }
  return probePidFn(data.claimed_pid) === 'dead';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLockInfo(lockPath) {
  try {
    const st = fs.lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) {
      return { unsafe: true };
    }
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { corrupt: true, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
    }
    return { ...parsed, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return { corrupt: true };
  }
}

function verifyLockOwnership(lockPath, token) {
  if (!lockPath || !token) return true;
  const info = readLockInfo(lockPath);
  return Boolean(info && !info.unsafe && !info.corrupt && info.token === token);
}

function releaseLock(lockPath, token) {
  try {
    if (verifyLockOwnership(lockPath, token)) {
      fs.unlinkSync(lockPath);
    }
  } catch (_) {}
}

async function withCaptureLock(resolvedCapture, fn, {
  lockTtlMs = DEFAULT_LOCK_TTL_MS,
  waitTimeoutMs = DEFAULT_LOCK_WAIT_MS,
  retryBaseMs = 15,
  probePidFn = probePid,
  hostname = os.hostname(),
} = {}) {
  if (!resolvedCapture || !resolvedCapture.realDateDir || !resolvedCapture.baseName || !resolvedCapture.rootDir) {
    throw createError(400, 'invalid_capture', 'Invalid capture target.');
  }

  const pinnedRoot = realpathSafe(resolvedCapture.rootDir);
  const realDateDir = realpathSafe(resolvedCapture.realDateDir);
  if (!pinnedRoot || !realDateDir || !isInsideRoot(pinnedRoot, realDateDir) || realDateDir === pinnedRoot) {
    throw createError(400, 'invalid_dir', 'Capture date directory is invalid.');
  }

  const lockName = `.${resolvedCapture.baseName}.lock`;
  const lockPath = path.join(realDateDir, lockName);
  const token = randomUUID();
  const deadline = Date.now() + waitTimeoutMs;

  while (true) {
    const existingStat = lstatSafe(lockPath);
    if (existingStat && existingStat.isSymbolicLink()) {
      throw createError(409, 'unsafe_lock', 'Refusing to use symlink lock file.');
    }

    let fd = null;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      const nowMs = Date.now();
      const payload = JSON.stringify({
        pid: process.pid,
        host: hostname,
        token,
        acquiredAt: nowMs,
        expiresAt: nowMs + lockTtlMs,
      });
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      break;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      const info = readLockInfo(lockPath);
      if (info && info.unsafe) {
        throw createError(409, 'unsafe_lock', 'Lock file is unsafe.');
      }

      const nowMs = Date.now();
      // NEVER steal a lock from a living PID solely because TTL elapsed.
      // Only reclaim if the owning PID on this host is confirmed dead (ESRCH),
      // or the lock file is corrupt and older than lockTtlMs.
      let canReclaimDead = false;
      if (info && !info.corrupt && typeof info.pid === 'number') {
        const sameHost = !info.host || info.host === hostname;
        if (sameHost && probePidFn(info.pid) === 'dead') {
          canReclaimDead = true;
        }
      } else if (info && info.corrupt && typeof info.mtimeMs === 'number' && nowMs - info.mtimeMs > lockTtlMs) {
        canReclaimDead = true;
      }

      if (canReclaimDead) {
        try {
          const recheck = readLockInfo(lockPath);
          const stillSame = recheck && !recheck.unsafe && (
            (info.token && recheck.token === info.token)
            || (info.corrupt && recheck.corrupt && recheck.ino === info.ino && recheck.dev === info.dev)
          );
          if (stillSame) {
            fs.unlinkSync(lockPath);
          }
        } catch (_) {}
        continue;
      }

      if (nowMs >= deadline) {
        throw createError(409, 'lock_timeout', 'Capture metadata is busy; please retry.');
      }
      const jitter = Math.floor(Math.random() * retryBaseMs);
      await sleep(retryBaseMs + jitter);
    }
  }

  const lockContext = {
    pinnedRoot,
    realDateDir,
    lockPath,
    token,
    assertOwned: () => {
      if (!verifyLockOwnership(lockPath, token)) {
        throw createError(409, 'lock_lost', 'Metadata lock ownership was lost.');
      }
    },
  };

  try {
    return await fn(lockContext);
  } finally {
    releaseLock(lockPath, token);
  }
}

/**
 * Re-verifies inside a lock that the media file still exists under the SAME pinned root
 * and retains its pinned (dev, ino) identity.
 */
function reverifyLockedCapture(pinnedCapture) {
  const fresh = resolveSafeCapturePath(pinnedCapture.rootDir, pinnedCapture.relativeImagePath, { mustExist: true });
  if (!fresh) {
    return { ok: false, reason: 'not_found', resolved: null };
  }
  if (fresh.rootDir !== pinnedCapture.rootDir || fresh.realDateDir !== pinnedCapture.realDateDir) {
    return { ok: false, reason: 'folder_changed', resolved: null };
  }
  if (
    pinnedCapture.stat
    && fresh.stat
    && (fresh.stat.dev !== pinnedCapture.stat.dev || fresh.stat.ino !== pinnedCapture.stat.ino)
  ) {
    return { ok: false, reason: 'source_changed', resolved: null };
  }
  return { ok: true, reason: 'ok', resolved: fresh };
}

function readRawMetaForMutation(resolvedCapture, { allowCreateOnEnoent = true, now = () => new Date() } = {}) {
  const realDateDir = resolvedCapture.realDateDir;
  const baseName = resolvedCapture.baseName;
  const metaName = `${baseName}.json`;
  const check = inspectSafeSiblingFile(realDateDir, metaName, { maxBytes: MAX_META_BYTES });

  if (check.status === 'unsafe') {
    const code = check.reason === 'too_large' ? 'meta_too_large' : 'unsafe_meta';
    throw createError(409, code, `Metadata file is unsafe (${check.reason}); refusing to write.`);
  }

  if (check.status === 'missing') {
    if (!allowCreateOnEnoent) {
      throw createError(404, 'meta_missing', 'Metadata file does not exist.');
    }
    const isVideo = resolvedCapture.fileName.toLowerCase().endsWith('.webm');
    const capturedAt = formatLocalIso(
      resolvedCapture.stat && Number.isFinite(resolvedCapture.stat.mtimeMs)
        ? new Date(resolvedCapture.stat.mtimeMs)
        : now()
    );
    return {
      existed: false,
      metaPath: check.path,
      data: {
        captured_at: capturedAt,
        source: isVideo ? 'recording' : 'camera',
        status: 'unprocessed',
      },
    };
  }

  let parsed;
  try {
    const raw = fs.readFileSync(check.path, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw createError(409, 'invalid_json', 'Metadata JSON is malformed; refusing to overwrite.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createError(409, 'invalid_json', 'Metadata JSON must be an object; refusing to overwrite.');
  }

  const statusCheck = parseStrictStatus(parsed.status);
  if (!statusCheck.ok) {
    throw createError(409, 'unknown_status', 'Metadata has an unrecognized status; refusing to overwrite.');
  }

  // Clone top-level object while preserving all existing unknown/video/image fields.
  const cloned = { ...parsed };
  return {
    existed: true,
    metaPath: check.path,
    data: cloned,
  };
}

function writeMetaAtomic(realDateDir, baseName, metaPath, data, { lockContext = null } = {}) {
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_META_BYTES) {
    throw createError(409, 'meta_too_large', 'Updated metadata exceeds maximum allowed size (64 KB); refusing to write.');
  }

  if (lockContext) lockContext.assertOwned();

  const existing = lstatSafe(metaPath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw createError(409, 'unsafe_meta', 'Target metadata path is a symlink or non-file.');
  }
  const realDir = realpathSafe(realDateDir);
  if (!realDir) {
    throw createError(409, 'invalid_dir', 'Archive date directory no longer exists.');
  }
  const expectedTarget = path.join(realDir, `${baseName}.json`);
  const tmpName = `.${baseName}.json.tmp.${process.pid}.${randomUUID()}`;
  const tmpPath = path.join(realDir, tmpName);

  try {
    const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (lockContext) lockContext.assertOwned();
    const targetAgain = lstatSafe(expectedTarget);
    if (targetAgain && (targetAgain.isSymbolicLink() || !targetAgain.isFile())) {
      throw createError(409, 'unsafe_meta', 'Target metadata path became unsafe.');
    }
    fs.renameSync(tmpPath, expectedTarget);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

async function transitionCaptureStatusForUi(rootDir, filePath, nextStatus, {
  now = () => new Date(),
  lockOptions,
} = {}) {
  if (nextStatus !== 'queued' && nextStatus !== 'unprocessed') {
    throw createError(400, 'invalid_status', 'UI can only transition status to queued or unprocessed.');
  }

  const resolved = resolveSafeCapturePath(rootDir, filePath, { mustExist: true });
  if (!resolved) {
    return { ok: false, updated: false, filePath, reason: 'not_found' };
  }

  return withCaptureLock(resolved, (lockContext) => {
    // Re-verify media existence & identity inside the lock so deleted media never gets an orphan sidecar.
    const verified = reverifyLockedCapture(resolved);
    if (!verified.ok) {
      return {
        ok: false,
        updated: false,
        filePath: resolved.relativeImagePath,
        reason: verified.reason,
      };
    }

    let loaded;
    try {
      loaded = readRawMetaForMutation(verified.resolved, { allowCreateOnEnoent: true, now });
    } catch (err) {
      return {
        ok: false,
        updated: false,
        filePath: resolved.relativeImagePath,
        reason: err.code || 'invalid_json',
        error: err.message,
      };
    }

    const { data, metaPath } = loaded;
    const currentStatus = normalizeStatus(data.status);

    if (currentStatus === 'processing') {
      return {
        ok: false,
        updated: false,
        filePath: resolved.relativeImagePath,
        status: currentStatus,
        reason: 'in_processing',
      };
    }
    if (currentStatus === 'archived') {
      return {
        ok: false,
        updated: false,
        filePath: resolved.relativeImagePath,
        status: currentStatus,
        reason: 'already_archived',
      };
    }

    if (nextStatus === 'queued') {
      if (currentStatus === 'queued') {
        return {
          ok: true,
          updated: false,
          filePath: resolved.relativeImagePath,
          status: 'queued',
          queued_at: data.queued_at || null,
          idempotency_key: data.idempotency_key || buildIdempotencyKey(resolved.relativeImagePath),
          reason: 'already_queued',
        };
      }
      // Allowed: unprocessed -> queued, failed -> queued (manual retry preserves stable idempotency_key)
      data.status = 'queued';
      data.queued_at = formatLocalIso(now());
      if (typeof data.idempotency_key !== 'string' || !data.idempotency_key.trim()) {
        data.idempotency_key = buildIdempotencyKey(resolved.relativeImagePath);
      }
      delete data.failed_reason;
      delete data.failed_at;
      delete data.claim_id;
      delete data.claimed_at;
      delete data.claimed_by;
      delete data.claimed_pid;
      delete data.claim_host;
      try {
        writeMetaAtomic(verified.resolved.realDateDir, verified.resolved.baseName, metaPath, data, { lockContext });
      } catch (err) {
        return {
          ok: false,
          updated: false,
          filePath: resolved.relativeImagePath,
          status: currentStatus,
          reason: err.code || 'write_failed',
          error: err.message,
        };
      }
      return {
        ok: true,
        updated: true,
        filePath: resolved.relativeImagePath,
        status: 'queued',
        queued_at: data.queued_at,
        idempotency_key: data.idempotency_key,
      };
    }

    // nextStatus === 'unprocessed' (Undo): allowed ONLY from 'queued'
    if (currentStatus !== 'queued') {
      return {
        ok: false,
        updated: false,
        filePath: resolved.relativeImagePath,
        status: currentStatus,
        reason: 'not_queued',
      };
    }

    data.status = 'unprocessed';
    delete data.queued_at;
    try {
      writeMetaAtomic(verified.resolved.realDateDir, verified.resolved.baseName, metaPath, data, { lockContext });
    } catch (err) {
      return {
        ok: false,
        updated: false,
        filePath: resolved.relativeImagePath,
        status: currentStatus,
        reason: err.code || 'write_failed',
        error: err.message,
      };
    }
    return {
      ok: true,
      updated: true,
      filePath: resolved.relativeImagePath,
      status: 'unprocessed',
      queued_at: null,
    };
  }, lockOptions);
}

async function claimCaptureForProcessing(rootDir, filePath, {
  agentId = 'external-agent',
  claimId = randomUUID(),
  pid = process.pid,
  hostname = os.hostname(),
  now = () => new Date(),
  lockOptions,
} = {}) {
  const resolved = resolveSafeCapturePath(rootDir, filePath, { mustExist: true });
  if (!resolved) {
    return { claimed: false, reason: 'not_found', filePath };
  }

  return withCaptureLock(resolved, (lockContext) => {
    const verified = reverifyLockedCapture(resolved);
    if (!verified.ok) {
      return { claimed: false, reason: verified.reason, filePath: resolved.relativeImagePath };
    }

    let loaded;
    try {
      loaded = readRawMetaForMutation(verified.resolved, { allowCreateOnEnoent: false, now });
    } catch (err) {
      return { claimed: false, reason: err.code || 'invalid_json', filePath: resolved.relativeImagePath };
    }

    const { data, metaPath } = loaded;
    const currentStatus = normalizeStatus(data.status);
    if (currentStatus !== 'queued') {
      return {
        claimed: false,
        reason: `status_${currentStatus}`,
        status: currentStatus,
        filePath: resolved.relativeImagePath,
      };
    }

    if (typeof data.idempotency_key !== 'string' || !data.idempotency_key.trim()) {
      data.idempotency_key = buildIdempotencyKey(resolved.relativeImagePath);
    }
    data.status = 'processing';
    data.claim_id = sanitizePlainText(claimId, 128) || randomUUID();
    data.claimed_by = sanitizePlainText(agentId, 128) || 'external-agent';
    data.claimed_at = formatLocalIso(now());
    if (Number.isInteger(pid) && pid > 0) {
      data.claimed_pid = pid;
    }
    if (typeof hostname === 'string' && hostname.trim()) {
      data.claim_host = sanitizePlainText(hostname, 128);
    }

    try {
      writeMetaAtomic(verified.resolved.realDateDir, verified.resolved.baseName, metaPath, data, { lockContext });
    } catch (err) {
      return {
        claimed: false,
        reason: err.code || 'write_failed',
        error: err.message,
        filePath: resolved.relativeImagePath,
      };
    }

    return {
      claimed: true,
      filePath: resolved.relativeImagePath,
      claimId: data.claim_id,
      idempotencyKey: data.idempotency_key,
      meta: data,
    };
  }, lockOptions);
}

async function completeCaptureArchive(rootDir, filePath, {
  claimId,
  archiveRef = '',
  subject,
  difficulty,
  notes,
  now = () => new Date(),
  lockOptions,
} = {}) {
  const resolved = resolveSafeCapturePath(rootDir, filePath, { mustExist: true });
  if (!resolved) {
    return { completed: false, reason: 'not_found', filePath };
  }

  return withCaptureLock(resolved, (lockContext) => {
    const verified = reverifyLockedCapture(resolved);
    if (!verified.ok) {
      return { completed: false, reason: verified.reason, filePath: resolved.relativeImagePath };
    }

    let loaded;
    try {
      loaded = readRawMetaForMutation(verified.resolved, { allowCreateOnEnoent: false, now });
    } catch (err) {
      return { completed: false, reason: err.code || 'invalid_json', filePath: resolved.relativeImagePath };
    }

    const { data, metaPath } = loaded;
    const currentStatus = normalizeStatus(data.status);
    if (currentStatus !== 'processing') {
      return { completed: false, reason: `status_${currentStatus}`, filePath: resolved.relativeImagePath };
    }
    if (!claimId || data.claim_id !== claimId) {
      return { completed: false, reason: 'claim_mismatch', filePath: resolved.relativeImagePath };
    }

    data.status = 'archived';
    data.archived_at = formatLocalIso(now());
    const safeRef = sanitizeArchiveRef(archiveRef);
    if (safeRef) data.archive_ref = safeRef;
    if (typeof subject === 'string') data.subject = sanitizePlainText(subject, 128);
    if (typeof difficulty === 'string') data.difficulty = sanitizePlainText(difficulty, 64);
    if (typeof notes === 'string') data.notes = sanitizePlainText(notes, 512);
    delete data.claim_id;
    delete data.claimed_at;
    delete data.claimed_by;
    delete data.claimed_pid;
    delete data.claim_host;
    delete data.failed_reason;
    delete data.failed_at;

    try {
      writeMetaAtomic(verified.resolved.realDateDir, verified.resolved.baseName, metaPath, data, { lockContext });
    } catch (err) {
      return {
        completed: false,
        reason: err.code || 'write_failed',
        error: err.message,
        filePath: resolved.relativeImagePath,
      };
    }
    return {
      completed: true,
      filePath: resolved.relativeImagePath,
      status: 'archived',
      idempotencyKey: data.idempotency_key,
      meta: data,
    };
  }, lockOptions);
}

async function failCaptureProcessing(rootDir, filePath, {
  claimId,
  reason = 'Processing failed',
  now = () => new Date(),
  lockOptions,
} = {}) {
  const resolved = resolveSafeCapturePath(rootDir, filePath, { mustExist: true });
  if (!resolved) {
    return { failed: false, reason: 'not_found', filePath };
  }

  return withCaptureLock(resolved, (lockContext) => {
    const verified = reverifyLockedCapture(resolved);
    if (!verified.ok) {
      return { failed: false, reason: verified.reason, filePath: resolved.relativeImagePath };
    }

    let loaded;
    try {
      loaded = readRawMetaForMutation(verified.resolved, { allowCreateOnEnoent: false, now });
    } catch (err) {
      return { failed: false, reason: err.code || 'invalid_json', filePath: resolved.relativeImagePath };
    }

    const { data, metaPath } = loaded;
    const currentStatus = normalizeStatus(data.status);
    if (currentStatus !== 'processing') {
      return { failed: false, reason: `status_${currentStatus}`, filePath: resolved.relativeImagePath };
    }
    if (!claimId || data.claim_id !== claimId) {
      return { failed: false, reason: 'claim_mismatch', filePath: resolved.relativeImagePath };
    }

    data.status = 'failed';
    data.failed_at = formatLocalIso(now());
    data.failed_reason = sanitizeFailedReason(reason) || 'Processing failed';
    delete data.claim_id;
    delete data.claimed_at;
    delete data.claimed_by;
    delete data.claimed_pid;
    delete data.claim_host;

    try {
      writeMetaAtomic(verified.resolved.realDateDir, verified.resolved.baseName, metaPath, data, { lockContext });
    } catch (err) {
      return {
        failed: false,
        reason: err.code || 'write_failed',
        error: err.message,
        filePath: resolved.relativeImagePath,
      };
    }
    return {
      failed: true,
      filePath: resolved.relativeImagePath,
      status: 'failed',
      failedReason: data.failed_reason,
      idempotencyKey: data.idempotency_key,
      meta: data,
    };
  }, lockOptions);
}

/**
 * Safely recovers a stuck `processing` capture to `failed` ONLY when the claiming process
 * on this host is confirmed dead (ESRCH). Never steals from a living claimant by timeout.
 * Preserves `idempotency_key` and all existing metadata fields for manual retry.
 */
async function recoverAbandonedClaim(rootDir, filePath, {
  reason = 'Processing worker exited unexpectedly',
  now = () => new Date(),
  lockOptions,
  probePidFn = probePid,
  hostname = os.hostname(),
} = {}) {
  const resolved = resolveSafeCapturePath(rootDir, filePath, { mustExist: true });
  if (!resolved) {
    return { recovered: false, reason: 'not_found', filePath };
  }

  return withCaptureLock(resolved, (lockContext) => {
    const verified = reverifyLockedCapture(resolved);
    if (!verified.ok) {
      return { recovered: false, reason: verified.reason, filePath: resolved.relativeImagePath };
    }

    let loaded;
    try {
      loaded = readRawMetaForMutation(verified.resolved, { allowCreateOnEnoent: false, now });
    } catch (err) {
      return { recovered: false, reason: err.code || 'invalid_json', filePath: resolved.relativeImagePath };
    }

    const { data, metaPath } = loaded;
    const currentStatus = normalizeStatus(data.status);
    if (currentStatus !== 'processing') {
      return {
        recovered: false,
        reason: `status_${currentStatus}`,
        status: currentStatus,
        filePath: resolved.relativeImagePath,
      };
    }

    if (!Number.isInteger(data.claimed_pid) || data.claimed_pid <= 0) {
      return {
        recovered: false,
        reason: 'claimant_unknown',
        status: 'processing',
        filePath: resolved.relativeImagePath,
      };
    }
    if (typeof data.claim_host === 'string' && data.claim_host && data.claim_host !== hostname) {
      return {
        recovered: false,
        reason: 'claimant_remote',
        status: 'processing',
        filePath: resolved.relativeImagePath,
      };
    }

    const liveness = probePidFn(data.claimed_pid);
    if (liveness !== 'dead') {
      return {
        recovered: false,
        reason: liveness === 'alive' ? 'claimant_alive' : 'claimant_unknown',
        status: 'processing',
        filePath: resolved.relativeImagePath,
      };
    }

    if (typeof data.idempotency_key !== 'string' || !data.idempotency_key.trim()) {
      data.idempotency_key = buildIdempotencyKey(resolved.relativeImagePath);
    }
    data.status = 'failed';
    data.failed_at = formatLocalIso(now());
    data.failed_reason = sanitizeFailedReason(reason) || 'Processing worker exited unexpectedly';
    delete data.claim_id;
    delete data.claimed_at;
    delete data.claimed_by;
    delete data.claimed_pid;
    delete data.claim_host;

    try {
      writeMetaAtomic(verified.resolved.realDateDir, verified.resolved.baseName, metaPath, data, { lockContext });
    } catch (err) {
      return {
        recovered: false,
        reason: err.code || 'write_failed',
        error: err.message,
        filePath: resolved.relativeImagePath,
      };
    }

    return {
      recovered: true,
      filePath: resolved.relativeImagePath,
      status: 'failed',
      failedReason: data.failed_reason,
      idempotencyKey: data.idempotency_key,
      meta: data,
    };
  }, lockOptions);
}

/**
 * Fail-closed metadata inspection for reads and deletes:
 * - Only ENOENT defaults to `unprocessed`.
 * - Oversized, symlink, unreadable, corrupt JSON, or unknown status return `{ ok: false, status: 'unknown' }`.
 */
function inspectMetadataStrict(realDateDir, baseName, { probePidFn = probePid, hostname = os.hostname() } = {}) {
  const check = inspectSafeSiblingFile(realDateDir, `${baseName}.json`, { maxBytes: MAX_META_BYTES });
  if (check.status === 'missing') {
    return { ok: true, existed: false, status: 'unprocessed', reason: 'missing', rawMeta: null, claimantDead: false };
  }
  if (check.status === 'unsafe') {
    const reason = check.reason === 'too_large' ? 'meta_too_large' : 'unsafe_meta';
    return { ok: false, existed: true, status: 'unknown', reason, rawMeta: null, claimantDead: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(check.path, 'utf8'));
  } catch {
    return { ok: false, existed: true, status: 'unknown', reason: 'invalid_json', rawMeta: null, claimantDead: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, existed: true, status: 'unknown', reason: 'invalid_json', rawMeta: null, claimantDead: false };
  }
  const statusCheck = parseStrictStatus(parsed.status);
  if (!statusCheck.ok) {
    return { ok: false, existed: true, status: 'unknown', reason: statusCheck.reason, rawMeta: parsed, claimantDead: false };
  }
  return {
    ok: true,
    existed: true,
    status: statusCheck.status,
    reason: 'ok',
    rawMeta: parsed,
    claimantDead: isLocalClaimantDead(parsed, { probePidFn, hostname }),
  };
}

function assertDeletableMetadata(resolvedCapture) {
  const inspection = inspectMetadataStrict(resolvedCapture.realDateDir, resolvedCapture.baseName);
  // A symlink paired JSON is never trusted or followed by DeskLens; v1.1 baseline requires
  // deleting only the regular media file while leaving the symlink target untouched.
  // Any regular metadata file that is oversized, malformed, unreadable, or has unknown/processing status MUST fail closed.
  if (!inspection.ok) {
    const rawCheck = inspectSafeSiblingFile(resolvedCapture.realDateDir, `${resolvedCapture.baseName}.json`);
    if (rawCheck.status === 'unsafe' && rawCheck.reason === 'symlink_or_not_file' && rawCheck.stat && rawCheck.stat.isSymbolicLink()) {
      return { ok: true, existed: false, status: 'unprocessed', reason: 'symlink_skipped', rawMeta: null, claimantDead: false };
    }
    throw createError(
      409,
      inspection.reason,
      `Refusing to delete capture because metadata is invalid or unreadable (${inspection.reason}).`
    );
  }
  if (inspection.status === 'processing') {
    throw createError(409, 'in_processing', 'Cannot delete a capture while it is being processed.');
  }
  return inspection;
}

module.exports = {
  DEFAULT_LOCK_TTL_MS,
  DEFAULT_LOCK_WAIT_MS,
  MAX_ARCHIVE_REF_LEN,
  MAX_FAILED_REASON_LEN,
  MAX_META_BYTES,
  VALID_STATUSES,
  assertDeletableMetadata,
  buildIdempotencyKey,
  claimCaptureForProcessing,
  completeCaptureArchive,
  failCaptureProcessing,
  inspectMetadataStrict,
  isLocalClaimantDead,
  normalizeStatus,
  parseStrictStatus,
  probePid,
  readRawMetaForMutation,
  recoverAbandonedClaim,
  reverifyLockedCapture,
  sanitizeArchiveRef,
  sanitizeFailedReason,
  sanitizePlainText,
  transitionCaptureStatusForUi,
  verifyLockOwnership,
  withCaptureLock,
  writeMetaAtomic,
};
