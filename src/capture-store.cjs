const fs = require('node:fs');
const path = require('node:path');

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

function sourceSlug(deviceLabel) {
  if (/usb\s*camera/i.test(deviceLabel || '')) return 'usb-camera';
  if (/iphone/i.test(deviceLabel || '')) return 'iphone-camera';
  return 'camera';
}

function extensionFromMime(mimeType) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpg';
  if (mimeType === 'image/png') return 'png';
  throw new Error(`Unsupported image mime type: ${mimeType}`);
}

function nextSequence(dir, timestamp, slug, extension) {
  if (!fs.existsSync(dir)) return 1;
  const names = fs.readdirSync(dir);
  const matcher = new RegExp(`^${timestamp}-${slug}-(\\d{3})\\.${extension}$`);
  let max = 0;
  for (const name of names) {
    const match = matcher.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function resolveOutputDir(env = process.env, fallbackDir = path.resolve(__dirname, '..', 'captures')) {
  return env.DESKLENS_OUTPUT_DIR || env.CAMERA_CAPTURE_OUTPUT_DIR || fallbackDir;
}

function createCaptureStore({ outputDir = resolveOutputDir(), now = () => new Date() } = {}) {
  async function saveCapture({ imageBuffer, mimeType, deviceLabel = 'Unknown Camera', width, height, quality = {}, subject = 'math', difficulty = 'none', notes = '' }) {
    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
      throw new Error('imageBuffer must be a non-empty Buffer');
    }
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new Error('width and height must be positive integers');
    }

    const capturedAt = now();
    const dateDir = formatDateDir(capturedAt);
    const timestamp = formatTimestamp(capturedAt);
    const slug = sourceSlug(deviceLabel);
    const extension = extensionFromMime(mimeType);
    const targetDir = path.join(outputDir, dateDir);
    fs.mkdirSync(targetDir, { recursive: true });

    const sequence = nextSequence(targetDir, timestamp, slug, extension);
    const baseName = `${timestamp}-${slug}-${pad(sequence, 3)}`;
    const imagePath = path.join(targetDir, `${baseName}.${extension}`);
    const metaPath = path.join(targetDir, `${baseName}.json`);

    fs.writeFileSync(imagePath, imageBuffer);
    const meta = {
      captured_at: formatLocalIso(capturedAt),
      source: slug,
      device_label: deviceLabel,
      width,
      height,
      stage: 'raw_scan',
      status: 'unprocessed',
      quality,
      subject,
      difficulty,
      notes,
    };
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

    return {
      imagePath,
      metaPath,
      relativeImagePath: path.relative(outputDir, imagePath).split(path.sep).join('/'),
      relativeMetaPath: path.relative(outputDir, metaPath).split(path.sep).join('/'),
      meta,
    };
  }

  return {
    outputDir,
    saveCapture,
  };
}

module.exports = {
  createCaptureStore,
  formatDateDir,
  formatLocalIso,
  formatTimestamp,
  resolveOutputDir,
};
