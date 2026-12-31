const fs = require('node:fs');
const path = require('node:path');

const DATE_DIR_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CAPTURE_IMAGE_NAME_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-([a-z0-9-]+)-(\d{3,})\.(jpg|jpeg|png)$/i;
const RECORDING_NAME_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(recording-[a-f0-9]{32})-(\d{3})\.(webm)$/;
const CAPTURE_META_NAME_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-([a-z0-9-]+)-(\d{3,})\.json$/i;

function isInsideRoot(resolvedRoot, candidate) {
  if (candidate === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return candidate.startsWith(prefix);
}

function safeJoin(root, requestPath) {
  if (typeof requestPath !== 'string' || requestPath.length === 0) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  decoded = decoded.replace(/\\/g, '/');

  const resolvedRoot = path.resolve(root);

  if (path.isAbsolute(decoded)) {
    const absoluteCandidate = path.resolve(decoded);
    if (isInsideRoot(resolvedRoot, absoluteCandidate)) return absoluteCandidate;
  }

  const relative = decoded.replace(/^\/+/, '');
  const candidate = path.resolve(resolvedRoot, relative);
  if (!isInsideRoot(resolvedRoot, candidate)) return null;
  return candidate;
}

function toPosixRelative(root, absolutePath) {
  return path.relative(root, absolutePath).split(path.sep).join('/');
}

function isValidDateDirName(name) {
  if (typeof name !== 'string') return false;
  const match = DATE_DIR_RE.exec(name);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(year, month - 1, day);
  return (
    check.getFullYear() === year
    && check.getMonth() === month - 1
    && check.getDate() === day
  );
}

function parseCaptureImageFilename(name) {
  if (typeof name !== 'string') return null;
  return parseArchiveMatch(CAPTURE_IMAGE_NAME_RE.exec(name));
}

function parseArchiveMatch(match) {
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 || month > 12
    || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59
  ) {
    return null;
  }
  const dateObj = new Date(year, month - 1, day, hour, minute, second);
  if (
    dateObj.getFullYear() !== year
    || dateObj.getMonth() !== month - 1
    || dateObj.getDate() !== day
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    timestampKey: `${match[1]}${match[2]}${match[3]}-${match[4]}${match[5]}${match[6]}`,
    slug: match[7],
    sequence: Number(match[8]),
    extension: match[9].toLowerCase(),
    localTimeMs: dateObj.getTime(),
  };
}

function parseArchiveFilename(name) {
  if (typeof name !== 'string') return null;
  return parseArchiveMatch(CAPTURE_IMAGE_NAME_RE.exec(name) || RECORDING_NAME_RE.exec(name));
}

function isExpectedCaptureImageName(name) {
  return parseCaptureImageFilename(name) !== null;
}

function isExpectedCaptureMetaName(name) {
  if (typeof name !== 'string') return false;
  return CAPTURE_META_NAME_RE.test(name);
}

function realpathSafe(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function inspectSafeSiblingFile(realDateDir, fileName, { maxBytes = null } = {}) {
  if (typeof realDateDir !== 'string' || !realDateDir) {
    return { status: 'unsafe', reason: 'invalid_dir', path: null, stat: null };
  }
  if (
    typeof fileName !== 'string'
    || fileName.length === 0
    || fileName.includes('/')
    || fileName.includes('\\')
    || fileName.includes('\0')
    || fileName === '.'
    || fileName === '..'
  ) {
    return { status: 'unsafe', reason: 'invalid_filename', path: null, stat: null };
  }

  const candidate = path.join(realDateDir, fileName);
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', reason: 'enoent', path: candidate, stat: null };
    }
    return { status: 'unsafe', reason: err && err.code ? err.code : 'lstat_failed', path: candidate, stat: null };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: 'unsafe', reason: 'symlink_or_not_file', path: candidate, stat };
  }
  if (typeof maxBytes === 'number' && maxBytes >= 0 && stat.size > maxBytes) {
    return { status: 'unsafe', reason: 'too_large', path: candidate, stat };
  }
  const realCandidate = realpathSafe(candidate);
  if (!realCandidate || !isInsideRoot(realDateDir, realCandidate)) {
    return { status: 'unsafe', reason: 'outside_dir', path: candidate, stat };
  }
  return { status: 'ok', reason: 'ok', path: realCandidate, stat };
}

/**
 * Resolves a requested capture image path strictly inside `rootDir`:
 * - Rejects traversal, null bytes, non-date folders, unexpected filenames, and symlinks
 * - Verifies canonical realpath containment for root, date dir, image file, and optional paired JSON
 */
function resolveSafeCapturePath(rootDir, requestPath, { mustExist = true } = {}) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) return null;
  if (typeof requestPath !== 'string' || requestPath.length === 0) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  decoded = decoded.replace(/\\/g, '/');

  if (decoded.split('/').includes('..')) return null;
  const resolvedRoot = path.resolve(rootDir);
  const realRoot = realpathSafe(rootDir);
  const effectiveRoot = realRoot || resolvedRoot;
  let relativePosix = null;

  if (path.isAbsolute(decoded)) {
    const absCandidate = path.resolve(decoded);
    if (realRoot && isInsideRoot(realRoot, absCandidate)) {
      relativePosix = toPosixRelative(realRoot, absCandidate);
    } else if (isInsideRoot(resolvedRoot, absCandidate)) {
      relativePosix = toPosixRelative(resolvedRoot, absCandidate);
    } else {
      return null;
    }
  } else {
    const trimmed = decoded.replace(/^\/+/, '');
    const joined = path.resolve(effectiveRoot, trimmed);
    if (!isInsideRoot(effectiveRoot, joined)) return null;
    relativePosix = toPosixRelative(effectiveRoot, joined);
  }

  const segments = relativePosix.split('/').filter(Boolean);
  if (segments.length !== 2) return null;

  const [dateDir, fileName] = segments;
  if (!isValidDateDirName(dateDir)) return null;
  if (!parseArchiveFilename(fileName)) return null;

  if (!realRoot) {
    if (mustExist) return null;
    return {
      rootDir: resolvedRoot,
      dateDir,
      fileName,
      relativeImagePath: `${dateDir}/${fileName}`,
      imagePath: path.join(resolvedRoot, dateDir, fileName),
      metaPath: null,
      stat: null,
    };
  }

  const dateDirPath = path.join(realRoot, dateDir);
  const dateLstat = lstatSafe(dateDirPath);
  if (!dateLstat) {
    if (mustExist) return null;
    return {
      rootDir: realRoot,
      dateDir,
      fileName,
      relativeImagePath: `${dateDir}/${fileName}`,
      imagePath: path.join(dateDirPath, fileName),
      metaPath: null,
      stat: null,
    };
  }
  if (dateLstat.isSymbolicLink() || !dateLstat.isDirectory()) return null;

  const realDateDir = realpathSafe(dateDirPath);
  if (!realDateDir || !isInsideRoot(realRoot, realDateDir) || realDateDir === realRoot) return null;

  const imagePath = path.join(realDateDir, fileName);
  const imageLstat = lstatSafe(imagePath);

  if (mustExist) {
    if (!imageLstat || imageLstat.isSymbolicLink() || !imageLstat.isFile()) return null;
    const realImagePath = realpathSafe(imagePath);
    if (!realImagePath || !isInsideRoot(realDateDir, realImagePath)) return null;

    const baseName = path.parse(fileName).name;
    const metaCheck = inspectSafeSiblingFile(realDateDir, `${baseName}.json`);
    const safeMetaPath = metaCheck.status === 'ok' ? metaCheck.path : null;

    return {
      rootDir: realRoot,
      realDateDir,
      dateDir,
      fileName,
      baseName,
      relativeImagePath: `${dateDir}/${fileName}`,
      imagePath: realImagePath,
      metaPath: safeMetaPath,
      metaStatus: metaCheck.status,
      stat: imageLstat,
    };
  }

  if (imageLstat && (imageLstat.isSymbolicLink() || !imageLstat.isFile())) return null;
  const baseName = path.parse(fileName).name;
  return {
    rootDir: realRoot,
    realDateDir,
    dateDir,
    fileName,
    baseName,
    relativeImagePath: `${dateDir}/${fileName}`,
    imagePath,
    metaPath: path.join(realDateDir, `${baseName}.json`),
    stat: imageLstat,
  };
}

module.exports = {
  DATE_DIR_RE,
  CAPTURE_IMAGE_NAME_RE,
  RECORDING_NAME_RE,
  CAPTURE_META_NAME_RE,
  isInsideRoot,
  safeJoin,
  toPosixRelative,
  isValidDateDirName,
  parseCaptureImageFilename,
  parseArchiveFilename,
  isExpectedCaptureImageName,
  isExpectedCaptureMetaName,
  realpathSafe,
  lstatSafe,
  inspectSafeSiblingFile,
  resolveSafeCapturePath,
};
