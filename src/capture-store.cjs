const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  inspectSafeSiblingFile,
  isInsideRoot,
  isValidDateDirName,
  lstatSafe,
  parseArchiveFilename,
  realpathSafe,
  resolveSafeCapturePath,
} = require('./path-utils.cjs');
const {
  VALID_STATUSES,
  assertDeletableMetadata,
  inspectMetadataStrict,
  recoverAbandonedClaim,
  reverifyLockedCapture,
  sanitizeArchiveRef,
  sanitizeFailedReason,
  sanitizePlainText,
  transitionCaptureStatusForUi,
  withCaptureLock,
} = require('./status-lock.cjs');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', '.desklens', 'settings.json');
const DEFAULT_CAPTURES_DIR = path.resolve(__dirname, '..', 'captures');
const MAX_META_BYTES = 64 * 1024;
const DEFAULT_MAX_SCAN = 2000;
const MAX_STATUS_BATCH = 50;
const ALLOWED_META_STRINGS = [
  'captured_at',
  'started_at',
  'source',
  'source_type',
  'display_surface',
  'device_label',
  'status',
  'subject',
  'difficulty',
  'notes',
  'queued_at',
  'claimed_at',
  'archived_at',
  'archive_ref',
  'failed_at',
  'failed_reason',
  'idempotency_key',
];

function pad(number, length = 2) {
  return String(number).padStart(length, '0');
}

function getLocalParts(date) {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
  };
}

function formatDateDir(date) {
  const parts = getLocalParts(date);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function formatTimestamp(date) {
  const parts = getLocalParts(date);
  return `${parts.year}${pad(parts.month)}${pad(parts.day)}-${pad(parts.hour)}${pad(parts.minute)}${pad(parts.second)}`;
}

function formatLocalIso(date) {
  const parts = getLocalParts(date);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}${offset}`;
}

function sourceSlug(deviceLabel, quality = null) {
  if (quality && quality.capture_mode === 'display-media') {
    if (quality.display_surface === 'monitor') return 'screen';
    if (quality.display_surface === 'window') return 'window';
    if (quality.display_surface === 'browser') return 'browser-tab';
    return 'screen-window';
  }
  if (/usb\s*camera/i.test(deviceLabel || '')) return 'usb-camera';
  if (/iphone/i.test(deviceLabel || '')) return 'iphone-camera';
  return 'camera';
}

function extensionFromMime(mimeType) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  throw new Error(`Unsupported image mime type: ${mimeType}`);
}

function nextSequence(dir, timestamp, slug) {
  if (!fs.existsSync(dir)) return 1;
  const names = fs.readdirSync(dir);
  const matcher = new RegExp(`^${timestamp}-${slug}-(\\d{3,})\\.(?:jpg|jpeg|png|json)$`);
  let max = 0;
  for (const name of names) {
    const match = matcher.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function getEnvOutputDirOverride(env = process.env) {
  if (env && typeof env.DESKLENS_OUTPUT_DIR === 'string' && env.DESKLENS_OUTPUT_DIR.trim()) {
    return { envVar: 'DESKLENS_OUTPUT_DIR', value: env.DESKLENS_OUTPUT_DIR.trim() };
  }
  if (env && typeof env.CAMERA_CAPTURE_OUTPUT_DIR === 'string' && env.CAMERA_CAPTURE_OUTPUT_DIR.trim()) {
    return { envVar: 'CAMERA_CAPTURE_OUTPUT_DIR', value: env.CAMERA_CAPTURE_OUTPUT_DIR.trim() };
  }
  return null;
}

function resolveConfigPath(env = process.env, fallbackPath = DEFAULT_CONFIG_PATH) {
  if (env && typeof env.DESKLENS_CONFIG_PATH === 'string' && env.DESKLENS_CONFIG_PATH.trim()) {
    return path.resolve(env.DESKLENS_CONFIG_PATH.trim());
  }
  return path.resolve(fallbackPath);
}

/**
 * Validates that `rawPath` is an absolute path pointing to an existing, writable directory.
 * Returns { ok: true, canonicalPath } or { ok: false, error, code }.
 */
function validateWritableDirectory(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, code: 'empty_path', error: 'Save folder path must be a non-empty absolute path.' };
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) {
    return { ok: false, code: 'invalid_path', error: 'Save folder path contains invalid characters.' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, code: 'not_absolute', error: 'Save folder path must be an absolute path.' };
  }

  let stat;
  try {
    stat = fs.statSync(trimmed);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, code: 'not_found', error: 'Directory does not exist. Choose an existing local folder.' };
    }
    return { ok: false, code: 'stat_failed', error: `Cannot access directory: ${err.message}` };
  }

  if (!stat.isDirectory()) {
    return { ok: false, code: 'not_directory', error: 'Selected path is not a directory.' };
  }

  const canonicalPath = realpathSafe(trimmed);
  if (!canonicalPath) {
    return { ok: false, code: 'realpath_failed', error: 'Cannot resolve directory real path.' };
  }

  try {
    fs.accessSync(canonicalPath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return { ok: false, code: 'not_writable', error: 'Directory is not readable and writable.' };
  }

  // Probe actual write+unlink permission without leaving files behind
  const probePath = path.join(canonicalPath, `.desklens-probe-${process.pid}-${randomUUID()}.tmp`);
  let createdProbe = false;
  try {
    const fd = fs.openSync(probePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    createdProbe = true;
    fs.closeSync(fd);
  } catch {
    return { ok: false, code: 'not_writable', error: 'Directory is not writable.' };
  } finally {
    if (createdProbe) {
      try { fs.unlinkSync(probePath); } catch (_) {}
    }
  }

  return { ok: true, canonicalPath };
}

function readLocalSettings(configPath = DEFAULT_CONFIG_PATH) {
  try {
    if (!fs.existsSync(configPath)) return {};
    const stat = fs.lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_META_BYTES) {
      return {};
    }
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result = {};
    if (typeof parsed.outputDir === 'string' && parsed.outputDir.trim()) {
      result.outputDir = parsed.outputDir.trim();
    }
    return result;
  } catch {
    return {};
  }
}

function writeLocalSettingsAtomic(configPath, settingsObj) {
  const resolvedConfig = path.resolve(configPath);
  const parentDir = path.dirname(resolvedConfig);
  fs.mkdirSync(parentDir, { recursive: true });

  const payload = `${JSON.stringify(settingsObj, null, 2)}\n`;
  const tempPath = path.join(parentDir, `.${path.basename(resolvedConfig)}.tmp.${process.pid}.${randomUUID()}`);

  try {
    const fd = fs.openSync(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, resolvedConfig);
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    throw err;
  }
}

function resolveOutputDir(env = process.env, fallbackDir = DEFAULT_CAPTURES_DIR, options = {}) {
  const envOverride = getEnvOutputDirOverride(env);
  if (envOverride) return envOverride.value;

  if (options && options.configPath) {
    const saved = readLocalSettings(options.configPath);
    if (saved.outputDir) {
      const check = validateWritableDirectory(saved.outputDir);
      if (check.ok) return check.canonicalPath;
    }
  }

  return fallbackDir;
}

// Small JPEG previews live in the existing bounded JSON sidecar, never as archive entries.
function safeThumbnail(value) {
  return typeof value === 'string' && value.length <= 24576
    && /^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

/**
 * Sanitizes paired JSON metadata read from disk so untrusted JSON cannot inject paths,
 * huge strings, prototype keys, or arbitrary types.
 */
function sanitizeUntrustedMeta(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return {};
  const clean = {};

  for (const key of ALLOWED_META_STRINGS) {
    if (typeof rawObj[key] !== 'string') continue;
    if (key === 'status') {
      if (VALID_STATUSES.has(rawObj[key])) clean[key] = rawObj[key];
      continue;
    }
    if (key === 'archive_ref') {
      const safeRef = sanitizeArchiveRef(rawObj[key]);
      if (safeRef) clean[key] = safeRef;
      continue;
    }
    if (key === 'failed_reason') {
      const safeReason = sanitizeFailedReason(rawObj[key]);
      if (safeReason) clean[key] = safeReason;
      continue;
    }
    clean[key] = sanitizePlainText(rawObj[key], 512);
  }

  if (Number.isInteger(rawObj.width) && rawObj.width > 0 && rawObj.width <= 32768) {
    clean.width = rawObj.width;
  }
  if (Number.isInteger(rawObj.height) && rawObj.height > 0 && rawObj.height <= 32768) {
    clean.height = rawObj.height;
  }

  const thumbnail = safeThumbnail(rawObj.thumbnail);
  if (thumbnail) clean.thumbnail = thumbnail;
  if (Number.isSafeInteger(rawObj.durationMs) && rawObj.durationMs > 0) clean.durationMs = rawObj.durationMs;
  if (typeof rawObj.microphone === 'boolean') clean.microphone = rawObj.microphone;

  if (rawObj.quality && typeof rawObj.quality === 'object' && !Array.isArray(rawObj.quality)) {
    const q = {};
    if (typeof rawObj.quality.exposure === 'string') q.exposure = rawObj.quality.exposure.slice(0, 32);
    if (typeof rawObj.quality.brightness === 'number' && Number.isFinite(rawObj.quality.brightness)) {
      q.brightness = rawObj.quality.brightness;
    }
    if (typeof rawObj.quality.capture_mode === 'string') {
      q.capture_mode = rawObj.quality.capture_mode.slice(0, 64);
    }
    if (typeof rawObj.quality.display_surface === 'string') {
      q.display_surface = rawObj.quality.display_surface.slice(0, 32);
    }
    if (typeof rawObj.quality.is_cropped === 'boolean') {
      q.is_cropped = rawObj.quality.is_cropped;
    }
    if (Number.isInteger(rawObj.quality.annotation_count) && rawObj.quality.annotation_count >= 0) {
      q.annotation_count = rawObj.quality.annotation_count;
    }
    if (Object.keys(q).length > 0) clean.quality = q;
  }

  return clean;
}

function readCaptureMetaStrict(realDateDir, baseName) {
  const inspection = inspectMetadataStrict(realDateDir, baseName);
  if (!inspection.ok) {
    return {
      meta: {},
      status: 'unknown',
      metaError: inspection.reason,
      claimantDead: false,
    };
  }
  return {
    meta: inspection.rawMeta ? sanitizeUntrustedMeta(inspection.rawMeta) : {},
    status: inspection.status,
    metaError: null,
    claimantDead: Boolean(inspection.claimantDead),
  };
}

function compareEntriesDesc(a, b) {
  if (a.dateDir !== b.dateDir) {
    return b.dateDir.localeCompare(a.dateDir);
  }
  if (a.parsedName.timestampKey !== b.parsedName.timestampKey) {
    return b.parsedName.timestampKey.localeCompare(a.parsedName.timestampKey);
  }
  if (a.parsedName.sequence !== b.parsedName.sequence) {
    return b.parsedName.sequence - a.parsedName.sequence;
  }
  return b.fileName.localeCompare(a.fileName);
}

function parseListCursor(rawCursor) {
  if (typeof rawCursor !== 'string' || !rawCursor.trim()) return null;
  const parts = rawCursor.trim().split('/');
  if (parts.length !== 2) return null;
  const [dateDir, fileName] = parts;
  if (!isValidDateDirName(dateDir)) return null;
  const parsedName = parseArchiveFilename(fileName);
  if (!parsedName) return null;
  return { dateDir, fileName, parsedName };
}

function matchesSearchQuery(entry, meta, needle) {
  if (!needle) return true;
  const haystacks = [
    entry.dateDir,
    entry.fileName,
    meta.subject,
    meta.notes,
    meta.device_label,
    meta.failed_reason,
    meta.archive_ref,
  ];
  for (const field of haystacks) {
    if (typeof field === 'string' && field.toLowerCase().includes(needle)) {
      return true;
    }
  }
  return false;
}

/**
 * Chronologically lists verified DeskLens captures across all valid local date folders
 * under `rootDir` with unified deterministic ordering, filtering, and scan-bounded pagination.
 */
function listCaptures(rootDir, {
  limit = 20,
  offset = 0,
  kind = 'all',
  status = 'all',
  q = '',
  cursor = '',
  maxScan = DEFAULT_MAX_SCAN,
} = {}) {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
  const parsedCursor = parseListCursor(cursor);
  const safeOffset = parsedCursor ? 0 : Math.max(0, Math.min(10000, Math.floor(Number(offset) || 0)));
  const safeKind = kind === 'image' || kind === 'video' ? kind : 'all';
  const safeStatus = VALID_STATUSES.has(status) ? status : 'all';
  const safeQuery = typeof q === 'string' ? q.trim().slice(0, 100).toLowerCase() : '';
  const safeMaxScan = Math.max(1, Math.min(50000, Math.floor(Number(maxScan) || DEFAULT_MAX_SCAN)));

  const emptyResult = {
    items: [],
    limit: safeLimit,
    offset: safeOffset,
    hasMore: false,
    nextOffset: null,
    nextCursor: null,
    scanTruncated: false,
    scannedCount: 0,
  };

  const realRoot = realpathSafe(rootDir);
  if (!realRoot) return emptyResult;

  let rootEntries;
  try {
    rootEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return emptyResult;
  }

  const dateDirs = [];
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!isValidDateDirName(entry.name)) continue;
    if (parsedCursor && entry.name.localeCompare(parsedCursor.dateDir) > 0) continue;
    const fullDateDir = path.join(realRoot, entry.name);
    const dirReal = realpathSafe(fullDateDir);
    if (!dirReal || !isInsideRoot(realRoot, dirReal) || dirReal === realRoot) continue;
    dateDirs.push({ name: entry.name, dirPath: dirReal });
  }

  // Newest date folder first
  dateDirs.sort((a, b) => b.name.localeCompare(a.name));

  const needMetaForFilter = safeStatus !== 'all' || safeQuery.length > 0;
  const targetMatches = safeOffset + safeLimit + 1;
  const matchedEntries = [];
  let scannedCount = 0;
  let lastScannedEntry = null;
  let reachedScanBudget = false;
  let hasUnscannedEntries = false;

  for (let dirIdx = 0; dirIdx < dateDirs.length; dirIdx++) {
    if (matchedEntries.length >= targetMatches) break;
    if (reachedScanBudget) {
      hasUnscannedEntries = true;
      break;
    }

    const dir = dateDirs[dirIdx];
    let fileEntries;
    try {
      fileEntries = fs.readdirSync(dir.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const dayItems = [];
    for (const entry of fileEntries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const parsedName = parseArchiveFilename(entry.name);
      if (!parsedName) continue;

      const entryKind = parsedName.extension === 'webm' ? 'video' : 'image';
      if (safeKind !== 'all' && entryKind !== safeKind) continue;

      const candidate = {
        dateDir: dir.name,
        realDateDir: dir.dirPath,
        fileName: entry.name,
        kind: entryKind,
        parsedName,
      };
      if (parsedCursor && compareEntriesDesc(candidate, parsedCursor) <= 0) {
        continue;
      }
      dayItems.push(candidate);
    }

    dayItems.sort(compareEntriesDesc);

    for (let i = 0; i < dayItems.length; i++) {
      if (matchedEntries.length >= targetMatches) {
        hasUnscannedEntries = true;
        break;
      }
      if (scannedCount >= safeMaxScan) {
        reachedScanBudget = true;
        hasUnscannedEntries = true;
        break;
      }

      const item = dayItems[i];
      const fullImagePath = path.join(dir.dirPath, item.fileName);
      const imageLstat = lstatSafe(fullImagePath);
      if (!imageLstat || imageLstat.isSymbolicLink() || !imageLstat.isFile()) continue;
      const realImage = realpathSafe(fullImagePath);
      if (!realImage || !isInsideRoot(dir.dirPath, realImage)) continue;

      scannedCount += 1;
      item.imagePath = realImage;
      item.stat = imageLstat;
      item.baseName = path.parse(item.fileName).name;
      item.relativeImagePath = `${item.dateDir}/${item.fileName}`;
      lastScannedEntry = item;

      if (needMetaForFilter) {
        const read = readCaptureMetaStrict(item.realDateDir, item.baseName);
        if (safeStatus !== 'all' && read.status !== safeStatus) continue;
        if (safeQuery && !matchesSearchQuery(item, read.meta, safeQuery)) continue;
        item.meta = read.meta;
        item.status = read.status;
        item.metaError = read.metaError;
        item.claimantDead = read.claimantDead;
      }

      matchedEntries.push(item);
    }
  }

  const hasExtraMatch = matchedEntries.length > safeOffset + safeLimit;
  const pageSlice = matchedEntries.slice(safeOffset, safeOffset + safeLimit);
  const scanTruncated = !hasExtraMatch && reachedScanBudget && hasUnscannedEntries;
  const hasMore = hasExtraMatch || scanTruncated;

  const items = pageSlice.map((entry) => {
    const read = entry.meta !== undefined
      ? { meta: entry.meta, status: entry.status, metaError: entry.metaError || null, claimantDead: Boolean(entry.claimantDead) }
      : readCaptureMetaStrict(entry.realDateDir, entry.baseName);
    const meta = read.meta;
    const statusValue = read.status;
    const relativeImagePath = entry.relativeImagePath;

    // Prefer valid captured_at timestamp if present, else local filename timestamp, else stat mtime
    const metaTime = typeof meta.captured_at === 'string' ? Date.parse(meta.captured_at) : NaN;
    const mtime = Number.isFinite(metaTime)
      ? metaTime
      : Number.isFinite(entry.parsedName.localTimeMs)
        ? entry.parsedName.localTimeMs
        : entry.stat.mtimeMs;

    let hasMp4 = false;
    let mp4Path = null;
    if (entry.kind === 'video') {
      const mp4Check = inspectSafeSiblingFile(entry.realDateDir, `${entry.baseName}.mp4`);
      if (mp4Check.status === 'ok' && mp4Check.stat.size > 0) {
        hasMp4 = true;
        mp4Path = `${entry.dateDir}/${entry.baseName}.mp4`;
      }
    }

    return {
      kind: entry.kind,
      status: statusValue,
      ...(read.metaError ? { metaError: read.metaError } : {}),
      ...(read.claimantDead ? { claimantDead: true } : {}),
      hasMp4,
      mp4Path,
      imagePath: relativeImagePath,
      relativeImagePath,
      url: `/captures/${relativeImagePath}`,
      dateDir: entry.dateDir,
      capturedAt: typeof meta.captured_at === 'string' ? meta.captured_at : formatLocalIso(new Date(mtime)),
      meta,
      mtime,
    };
  });

  let nextCursor = null;
  if (hasExtraMatch && items.length > 0) {
    nextCursor = items[items.length - 1].relativeImagePath;
  } else if (scanTruncated && lastScannedEntry) {
    nextCursor = lastScannedEntry.relativeImagePath;
  }

  return {
    items,
    limit: safeLimit,
    offset: safeOffset,
    hasMore,
    nextOffset: hasExtraMatch ? safeOffset + items.length : null,
    nextCursor,
    scanTruncated,
    scannedCount,
  };
}

function createSettingsManager({
  env = process.env,
  configPath = resolveConfigPath(env),
  defaultOutputDir = DEFAULT_CAPTURES_DIR,
} = {}) {
  const envOverride = getEnvOutputDirOverride(env);
  const resolvedDefaultDir = path.resolve(defaultOutputDir);

  let configuredOutputDir = null;
  let activeOutputDir = resolvedDefaultDir;
  let source = 'default';
  let startupWarning = '';

  if (envOverride) {
    activeOutputDir = path.resolve(envOverride.value);
    source = 'env';
  } else {
    const saved = readLocalSettings(configPath);
    if (saved.outputDir) {
      const check = validateWritableDirectory(saved.outputDir);
      if (check.ok) {
        configuredOutputDir = check.canonicalPath;
        activeOutputDir = check.canonicalPath;
        source = 'config';
      } else {
        startupWarning = `Saved folder is unavailable (${check.error}); using default folder.`;
      }
    }
  }

  function getSettings() {
    return {
      outputDir: activeOutputDir,
      defaultOutputDir: resolvedDefaultDir,
      source,
      envOverride: Boolean(envOverride),
      envVar: envOverride ? envOverride.envVar : null,
      configuredOutputDir,
      warning: startupWarning || undefined,
    };
  }

  function setOutputDir(nextPath) {
    if (envOverride) {
      const error = new Error(
        `Save folder is controlled by environment variable ${envOverride.envVar}. Unset it to change the folder in Settings.`
      );
      error.statusCode = 409;
      error.code = 'env_override';
      throw error;
    }

    const validation = validateWritableDirectory(nextPath);
    if (!validation.ok) {
      const error = new Error(validation.error);
      error.statusCode = 400;
      error.code = validation.code;
      throw error;
    }

    const nextSettings = { outputDir: validation.canonicalPath };
    writeLocalSettingsAtomic(configPath, nextSettings);

    configuredOutputDir = validation.canonicalPath;
    activeOutputDir = validation.canonicalPath;
    source = 'config';
    startupWarning = '';
    return getSettings();
  }

  function resetOutputDir() {
    if (envOverride) {
      const error = new Error(
        `Save folder is controlled by environment variable ${envOverride.envVar}. Unset it to change the folder in Settings.`
      );
      error.statusCode = 409;
      error.code = 'env_override';
      throw error;
    }

    writeLocalSettingsAtomic(configPath, {});
    configuredOutputDir = null;
    activeOutputDir = resolvedDefaultDir;
    source = 'default';
    startupWarning = '';
    return getSettings();
  }

  return {
    configPath: path.resolve(configPath),
    getOutputDir: () => activeOutputDir,
    getSettings,
    setOutputDir,
    resetOutputDir,
  };
}

function createCaptureStore({ outputDir = resolveOutputDir(), now = () => new Date() } = {}) {
  let currentOutputDir = outputDir;

  function getOutputDir() {
    return currentOutputDir;
  }

  function setOutputDir(nextDir) {
    currentOutputDir = nextDir;
    return currentOutputDir;
  }

  async function saveCapture({ imageBuffer, mimeType, thumbnail, deviceLabel = 'Unknown Camera', width, height, quality = {}, subject, difficulty, notes }) {
    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
      throw new Error('imageBuffer must be a non-empty Buffer');
    }
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new Error('width and height must be positive integers');
    }

    const rootDir = currentOutputDir;
    const capturedAt = now();
    const dateDir = formatDateDir(capturedAt);
    const timestamp = formatTimestamp(capturedAt);
    const slug = sourceSlug(deviceLabel, quality);
    const extension = extensionFromMime(mimeType);
    fs.mkdirSync(rootDir, { recursive: true });
    const targetDir = path.join(rootDir, dateDir);
    const existingDate = lstatSafe(targetDir);
    if (existingDate && (existingDate.isSymbolicLink() || !existingDate.isDirectory())) {
      throw new Error('Invalid archive date directory (symlink or non-directory).');
    }
    fs.mkdirSync(targetDir, { recursive: true });

    const sequence = nextSequence(targetDir, timestamp, slug);
    const baseName = `${timestamp}-${slug}-${pad(sequence, 3)}`;
    const resolved = resolveSafeCapturePath(rootDir, `${dateDir}/${baseName}.${extension}`, { mustExist: false });
    if (!resolved || !resolved.metaPath || resolved.stat || lstatSafe(resolved.metaPath)) {
      throw new Error('Invalid or occupied archive path.');
    }
    const { imagePath, metaPath } = resolved;

    fs.writeFileSync(imagePath, imageBuffer, { flag: 'wx' });
    const meta = {
      captured_at: formatLocalIso(capturedAt),
      source: slug,
      device_label: deviceLabel,
      width,
      height,
      thumbnail: safeThumbnail(thumbnail),
      status: 'unprocessed',
    };
    if (quality && typeof quality === 'object' && !Array.isArray(quality) && Object.keys(quality).length > 0) {
      meta.quality = quality;
    }
    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    if (cleanSubject && cleanSubject.toLowerCase() !== 'none') {
      meta.subject = cleanSubject;
    }
    const cleanDifficulty = typeof difficulty === 'string' ? difficulty.trim() : '';
    if (cleanDifficulty && cleanDifficulty.toLowerCase() !== 'none') {
      meta.difficulty = cleanDifficulty;
    }
    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    if (cleanNotes) {
      meta.notes = cleanNotes;
    }
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });

    return {
      imagePath,
      metaPath,
      relativeImagePath: resolved.relativeImagePath,
      relativeMetaPath: `${dateDir}/${baseName}.json`,
      meta,
    };
  }

  function list(options = {}) {
    return listCaptures(currentOutputDir, options);
  }

  function resolveCapture(requestPath, options = {}) {
    return resolveSafeCapturePath(currentOutputDir, requestPath, options);
  }

  function resolveCaptureVariant(requestPath, variant = 'primary') {
    const resolved = resolveSafeCapturePath(currentOutputDir, requestPath, { mustExist: true });
    if (!resolved) return null;
    const isVideo = resolved.fileName.toLowerCase().endsWith('.webm');
    const normalizedVariant = typeof variant === 'string' && variant.trim()
      ? variant.trim().toLowerCase()
      : 'primary';

    if (normalizedVariant === 'primary') {
      return {
        resolved,
        kind: isVideo ? 'video' : 'image',
        variant: isVideo ? 'webm' : 'image',
        path: resolved.imagePath,
        relativePath: resolved.relativeImagePath,
      };
    }

    if (normalizedVariant === 'webm') {
      if (!isVideo) return null;
      return {
        resolved,
        kind: 'video',
        variant: 'webm',
        path: resolved.imagePath,
        relativePath: resolved.relativeImagePath,
      };
    }

    if (normalizedVariant === 'mp4') {
      if (!isVideo) return null;
      const mp4Check = inspectSafeSiblingFile(resolved.realDateDir, `${resolved.baseName}.mp4`);
      if (mp4Check.status !== 'ok' || !mp4Check.stat || mp4Check.stat.size <= 0) {
        return null;
      }
      return {
        resolved,
        kind: 'video',
        variant: 'mp4',
        path: mp4Check.path,
        relativePath: `${resolved.dateDir}/${resolved.baseName}.mp4`,
      };
    }

    return null;
  }

  function unlinkResolvedCapture(resolved) {
    assertDeletableMetadata(resolved);

    let deletedCount = 0;
    let deletedMp4 = false;

    if (fs.existsSync(resolved.imagePath)) {
      fs.unlinkSync(resolved.imagePath);
      deletedCount += 1;
    }
    if (resolved.metaPath && fs.existsSync(resolved.metaPath)) {
      const metaCheck = inspectSafeSiblingFile(resolved.realDateDir, `${resolved.baseName}.json`);
      if (metaCheck.status === 'ok') {
        fs.unlinkSync(metaCheck.path);
        deletedCount += 1;
      }
    }
    if (resolved.fileName.toLowerCase().endsWith('.webm')) {
      const mp4Check = inspectSafeSiblingFile(resolved.realDateDir, `${resolved.baseName}.mp4`);
      if (mp4Check.status === 'ok') {
        fs.unlinkSync(mp4Check.path);
        deletedCount += 1;
        deletedMp4 = true;
      }
    }

    return {
      deleted: resolved.imagePath,
      relativeImagePath: resolved.relativeImagePath,
      deletedCount,
      deletedMp4,
    };
  }

  function deleteCapture(requestPath) {
    const resolved = resolveSafeCapturePath(currentOutputDir, requestPath, { mustExist: true });
    if (!resolved) return null;
    return unlinkResolvedCapture(resolved);
  }

  async function deleteCaptureLocked(requestPath, { beforeDelete } = {}) {
    const pinnedRoot = realpathSafe(currentOutputDir);
    if (!pinnedRoot) return null;
    const resolved = resolveSafeCapturePath(pinnedRoot, requestPath, { mustExist: true });
    if (!resolved) return null;

    return withCaptureLock(resolved, async (lockContext) => {
      // Never cross into a different save folder if settings changed while waiting for the lock.
      if (realpathSafe(currentOutputDir) !== pinnedRoot) {
        const err = new Error('Save folder changed while waiting to delete capture.');
        err.statusCode = 409;
        err.code = 'folder_changed';
        throw err;
      }
      const verified = reverifyLockedCapture(resolved);
      if (!verified.ok) {
        if (verified.reason === 'not_found') return null;
        const err = new Error('Capture file changed while waiting to delete.');
        err.statusCode = 409;
        err.code = verified.reason;
        throw err;
      }
      lockContext.assertOwned();
      if (typeof beforeDelete === 'function') {
        await beforeDelete(verified.resolved);
      }
      lockContext.assertOwned();
      return unlinkResolvedCapture(verified.resolved);
    });
  }

  async function updateCaptureStatus(filePaths, nextStatus) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      const err = new Error('filePaths must be a non-empty array.');
      err.statusCode = 400;
      err.code = 'invalid_file_paths';
      throw err;
    }
    if (nextStatus !== 'queued' && nextStatus !== 'unprocessed') {
      const err = new Error('status must be queued or unprocessed.');
      err.statusCode = 400;
      err.code = 'invalid_status';
      throw err;
    }

    const uniquePaths = [];
    const seen = new Set();
    for (const item of filePaths) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const trimmed = item.trim();
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      uniquePaths.push(trimmed);
    }

    if (uniquePaths.length === 0) {
      const err = new Error('filePaths must contain at least one valid relative path.');
      err.statusCode = 400;
      err.code = 'invalid_file_paths';
      throw err;
    }
    if (uniquePaths.length > MAX_STATUS_BATCH) {
      const err = new Error(`At most ${MAX_STATUS_BATCH} captures can be updated per request.`);
      err.statusCode = 400;
      err.code = 'batch_too_large';
      throw err;
    }

    const pinnedRoot = realpathSafe(currentOutputDir);
    if (!pinnedRoot) {
      return {
        updated: [],
        skipped: uniquePaths.map((filePath) => ({ filePath, reason: 'not_found' })),
      };
    }

    const updated = [];
    const skipped = [];
    for (const filePath of uniquePaths) {
      if (realpathSafe(currentOutputDir) !== pinnedRoot) {
        skipped.push({ filePath, reason: 'folder_changed' });
        continue;
      }
      const candidate = resolveSafeCapturePath(pinnedRoot, filePath, { mustExist: false });
      if (!candidate) {
        skipped.push({ filePath, reason: 'invalid_path' });
        continue;
      }
      const result = await transitionCaptureStatusForUi(pinnedRoot, filePath, nextStatus, { now });
      if (result.updated) {
        updated.push({
          filePath: result.filePath,
          status: result.status,
          queued_at: result.queued_at ?? null,
          idempotency_key: result.idempotency_key,
        });
      } else {
        skipped.push({
          filePath: result.filePath || filePath,
          reason: result.reason || 'skipped',
          status: result.status,
        });
      }
    }

    return { updated, skipped };
  }

  async function recoverAbandonedCaptures(filePaths, { reason } = {}) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      const err = new Error('filePaths must be a non-empty array.');
      err.statusCode = 400;
      err.code = 'invalid_file_paths';
      throw err;
    }
    const uniquePaths = Array.from(new Set(
      filePaths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
    ));
    if (uniquePaths.length === 0 || uniquePaths.length > MAX_STATUS_BATCH) {
      const err = new Error(`filePaths must contain 1..${MAX_STATUS_BATCH} valid paths.`);
      err.statusCode = 400;
      err.code = 'invalid_file_paths';
      throw err;
    }
    const pinnedRoot = realpathSafe(currentOutputDir);
    if (!pinnedRoot) {
      return { recovered: [], skipped: uniquePaths.map((filePath) => ({ filePath, reason: 'not_found' })) };
    }
    const recovered = [];
    const skipped = [];
    for (const filePath of uniquePaths) {
      if (realpathSafe(currentOutputDir) !== pinnedRoot) {
        skipped.push({ filePath, reason: 'folder_changed' });
        continue;
      }
      const candidate = resolveSafeCapturePath(pinnedRoot, filePath, { mustExist: false });
      if (!candidate) {
        skipped.push({ filePath, reason: 'invalid_path' });
        continue;
      }
      const res = await recoverAbandonedClaim(pinnedRoot, filePath, { reason, now });
      if (res.recovered) {
        recovered.push({
          filePath: res.filePath,
          status: res.status,
          failed_reason: res.failedReason,
          idempotency_key: res.idempotencyKey,
        });
      } else {
        skipped.push({ filePath: res.filePath || filePath, reason: res.reason || 'skipped', status: res.status });
      }
    }
    return { recovered, skipped };
  }

  return {
    get outputDir() {
      return currentOutputDir;
    },
    set outputDir(nextDir) {
      currentOutputDir = nextDir;
    },
    getOutputDir,
    setOutputDir,
    saveCapture,
    listCaptures: list,
    resolveCapture,
    resolveCaptureVariant,
    deleteCapture,
    deleteCaptureLocked,
    updateCaptureStatus,
    recoverAbandonedCaptures,
  };
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  DEFAULT_CAPTURES_DIR,
  createCaptureStore,
  createSettingsManager,
  formatDateDir,
  formatLocalIso,
  formatTimestamp,
  getEnvOutputDirOverride,
  listCaptures,
  readLocalSettings,
  resolveConfigPath,
  resolveOutputDir,
  safeThumbnail,
  sanitizeUntrustedMeta,
  validateWritableDirectory,
  writeLocalSettingsAtomic,
};
