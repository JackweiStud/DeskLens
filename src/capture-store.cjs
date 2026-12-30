const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  isInsideRoot,
  isValidDateDirName,
  lstatSafe,
  parseArchiveFilename,
  realpathSafe,
  resolveSafeCapturePath,
} = require('./path-utils.cjs');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', '.desklens', 'settings.json');
const DEFAULT_CAPTURES_DIR = path.resolve(__dirname, '..', 'captures');
const MAX_META_BYTES = 64 * 1024;
const ALLOWED_META_STRINGS = ['captured_at', 'source', 'source_type', 'display_surface', 'device_label', 'stage', 'status', 'subject', 'difficulty', 'notes'];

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
    if (typeof rawObj[key] === 'string') {
      clean[key] = rawObj[key].slice(0, 512);
    }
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

function readSafeCaptureMeta(metaPath, realDateDir) {
  if (!metaPath) return {};
  const lstat = lstatSafe(metaPath);
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_META_BYTES) {
    return {};
  }
  const realMeta = realpathSafe(metaPath);
  if (!realMeta || !isInsideRoot(realDateDir, realMeta)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(realMeta, 'utf8'));
    return sanitizeUntrustedMeta(parsed);
  } catch {
    return {};
  }
}

/**
 * Chronologically lists verified DeskLens captures across all valid local date folders
 * under `rootDir` with bounded pagination (stops scanning older date folders once page + 1 found).
 */
function listCaptures(rootDir, { limit = 20, offset = 0 } = {}) {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
  const safeOffset = Math.max(0, Math.min(10000, Math.floor(Number(offset) || 0)));

  const realRoot = realpathSafe(rootDir);
  if (!realRoot) {
    return { items: [], limit: safeLimit, offset: safeOffset, hasMore: false, nextOffset: null };
  }

  let rootEntries;
  try {
    rootEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return { items: [], limit: safeLimit, offset: safeOffset, hasMore: false, nextOffset: null };
  }

  const dateDirs = [];
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!isValidDateDirName(entry.name)) continue;
    const fullDateDir = path.join(realRoot, entry.name);
    const dirReal = realpathSafe(fullDateDir);
    if (!dirReal || !isInsideRoot(realRoot, dirReal) || dirReal === realRoot) continue;
    dateDirs.push({ name: entry.name, dirPath: dirReal });
  }

  // Newest date folder first
  dateDirs.sort((a, b) => b.name.localeCompare(a.name));

  const targetCount = safeOffset + safeLimit + 1; // +1 to know hasMore without scanning remaining folders
  const matchedEntries = [];

  for (const dir of dateDirs) {
    if (matchedEntries.length >= targetCount) break;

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

      const fullImagePath = path.join(dir.dirPath, entry.name);
      const imageLstat = lstatSafe(fullImagePath);
      if (!imageLstat || imageLstat.isSymbolicLink() || !imageLstat.isFile()) continue;
      const realImage = realpathSafe(fullImagePath);
      if (!realImage || !isInsideRoot(dir.dirPath, realImage)) continue;

      dayItems.push({
        dateDir: dir.name,
        realDateDir: dir.dirPath,
        fileName: entry.name,
        imagePath: realImage,
        parsedName,
        stat: imageLstat,
      });
    }

    // Within a date folder: newest capture timestamp first, then sequence descending, then filename descending
    dayItems.sort((a, b) => {
      if (a.parsedName.timestampKey !== b.parsedName.timestampKey) {
        return b.parsedName.timestampKey.localeCompare(a.parsedName.timestampKey);
      }
      if (a.parsedName.extension === 'webm' || b.parsedName.extension === 'webm') {
        return Math.trunc(b.stat.mtimeMs) - Math.trunc(a.stat.mtimeMs)
          || b.fileName.localeCompare(a.fileName);
      }
      if (a.parsedName.sequence !== b.parsedName.sequence) {
        return b.parsedName.sequence - a.parsedName.sequence;
      }
      return b.fileName.localeCompare(a.fileName);
    });

    for (const item of dayItems) {
      matchedEntries.push(item);
      if (matchedEntries.length >= targetCount) break;
    }
  }

  const hasMore = matchedEntries.length > safeOffset + safeLimit;
  const pageSlice = matchedEntries.slice(safeOffset, safeOffset + safeLimit);

  const items = pageSlice.map((entry) => {
    const baseName = path.parse(entry.fileName).name;
    const metaCandidate = path.join(entry.realDateDir, `${baseName}.json`);
    const meta = readSafeCaptureMeta(metaCandidate, entry.realDateDir);
    const relativeImagePath = `${entry.dateDir}/${entry.fileName}`;

    // Prefer valid captured_at timestamp if present, else local filename timestamp, else stat mtime
    const metaTime = typeof meta.captured_at === 'string' ? Date.parse(meta.captured_at) : NaN;
    const mtime = Number.isFinite(metaTime)
      ? metaTime
      : Number.isFinite(entry.parsedName.localTimeMs)
        ? entry.parsedName.localTimeMs
        : entry.stat.mtimeMs;

    return {
      kind: entry.parsedName.extension === 'webm' ? 'video' : 'image',
      imagePath: relativeImagePath,
      relativeImagePath,
      url: `/captures/${relativeImagePath}`,
      dateDir: entry.dateDir,
      capturedAt: typeof meta.captured_at === 'string' ? meta.captured_at : formatLocalIso(new Date(mtime)),
      meta,
      mtime,
    };
  });

  return {
    items,
    limit: safeLimit,
    offset: safeOffset,
    hasMore,
    nextOffset: hasMore ? safeOffset + items.length : null,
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

  async function saveCapture({ imageBuffer, mimeType, thumbnail, deviceLabel = 'Unknown Camera', width, height, quality = {}, subject = 'math', difficulty = 'none', notes = '' }) {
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
      stage: 'raw_scan',
      status: 'unprocessed',
      quality,
      subject,
      difficulty,
      notes,
    };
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

  function deleteCapture(requestPath) {
    const resolved = resolveSafeCapturePath(currentOutputDir, requestPath, { mustExist: true });
    if (!resolved) return null;

    let deletedCount = 0;
    if (fs.existsSync(resolved.imagePath)) {
      fs.unlinkSync(resolved.imagePath);
      deletedCount += 1;
    }
    if (resolved.metaPath && fs.existsSync(resolved.metaPath)) {
      fs.unlinkSync(resolved.metaPath);
      deletedCount += 1;
    }

    return {
      deleted: resolved.imagePath,
      relativeImagePath: resolved.relativeImagePath,
      deletedCount,
    };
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
    deleteCapture,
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
