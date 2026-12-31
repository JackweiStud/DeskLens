const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createCaptureStore, formatDateDir, formatLocalIso, formatTimestamp } = require('../src/capture-store.cjs');
const {
  buildAvfoundationCaptureArgs,
  buildAvfoundationPreviewArgs,
  extractJpegFrames,
  parseAvfoundationVideoDevices,
  parseFfprobeDimensions,
} = require('../src/server.cjs');

function pad(number, length = 2) {
  return String(number).padStart(length, '0');
}

test('saves a USB camera capture as a dated JPG plus matching JSON metadata', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklens-camera-'));
  const fixedDate = new Date('2026-06-24T13:05:01.000Z');
  const store = createCaptureStore({
    outputDir: rootDir,
    now: () => fixedDate,
  });

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0xff, 0xd9]);
  const result = await store.saveCapture({
    imageBuffer: jpegBytes,
    mimeType: 'image/jpeg',
    deviceLabel: 'USB Camera',
    width: 1920,
    height: 1080,
    quality: {
      exposure: 'ok',
      brightness: 132,
    },
    subject: 'english',
    difficulty: 'hard',
    notes: 'Unit test preset note',
  });

  const dateDir = formatDateDir(fixedDate);
  const timestamp = formatTimestamp(fixedDate);
  assert.equal(result.relativeImagePath, `${dateDir}/${timestamp}-usb-camera-001.jpg`);
  assert.equal(result.relativeMetaPath, `${dateDir}/${timestamp}-usb-camera-001.json`);
  assert.equal(fs.readFileSync(result.imagePath).toString('hex'), jpegBytes.toString('hex'));

  const meta = JSON.parse(fs.readFileSync(result.metaPath, 'utf8'));
  assert.equal(meta.captured_at, formatLocalIso(fixedDate));
  assert.equal(meta.source, 'usb-camera');
  assert.equal(meta.device_label, 'USB Camera');
  assert.equal(meta.width, 1920);
  assert.equal(meta.height, 1080);
  assert.equal('stage' in meta, false);
  assert.equal(meta.status, 'unprocessed');
  assert.equal(meta.subject, 'english');
  assert.equal(meta.difficulty, 'hard');
  assert.equal(meta.notes, 'Unit test preset note');
  assert.deepEqual(meta.quality, { exposure: 'ok', brightness: 132 });
  assert.match(meta.captured_at, /[+-]\d{2}:\d{2}$/);
  assert.equal(dateDir, `${fixedDate.getFullYear()}-${pad(fixedDate.getMonth() + 1)}-${pad(fixedDate.getDate())}`);

  const defaultResult = await store.saveCapture({
    imageBuffer: jpegBytes,
    mimeType: 'image/jpeg',
    deviceLabel: 'USB Camera',
    width: 1920,
    height: 1080,
    subject: 'none',
    difficulty: 'none',
    notes: '',
  });
  const defaultMeta = JSON.parse(fs.readFileSync(defaultResult.metaPath, 'utf8'));
  assert.equal('stage' in defaultMeta, false);
  assert.equal('subject' in defaultMeta, false);
  assert.equal('difficulty' in defaultMeta, false);
  assert.equal('notes' in defaultMeta, false);
  assert.equal('quality' in defaultMeta, false);
  assert.equal(defaultMeta.status, 'unprocessed');
});

test('parses ffmpeg/AVFoundation video device lists', () => {
  const stderr = `
[AVFoundation indev @ 0x15110f2e0] AVFoundation video devices:
[AVFoundation indev @ 0x15110f2e0] [0] USB Camera
[AVFoundation indev @ 0x15110f2e0] [1] Desk iPhone Camera
[AVFoundation indev @ 0x15110f2e0] [2] Desk iPhone Desk View Camera
[AVFoundation indev @ 0x15110f2e0] [3] Capture screen 0
[AVFoundation indev @ 0x15110f2e0] AVFoundation audio devices:
`;

  assert.deepEqual(parseAvfoundationVideoDevices(stderr), [
    { index: 0, label: 'USB Camera' },
    { index: 1, label: 'Desk iPhone Camera' },
    { index: 2, label: 'Desk iPhone Desk View Camera' },
  ]);
});

test('builds native AVFoundation still-capture args and parses output size', () => {
  assert.deepEqual(buildAvfoundationCaptureArgs({ deviceIndex: 1, outputPath: '/tmp/iphone.jpg' }), [
    '-hide_banner',
    '-y',
    '-f',
    'avfoundation',
    '-framerate',
    '30',
    '-i',
    '1:none',
    '-frames:v',
    '1',
    '/tmp/iphone.jpg',
  ]);

  assert.deepEqual(buildAvfoundationCaptureArgs({
    deviceIndex: 0,
    outputPath: '/tmp/openaicam.jpg',
    deviceLabel: 'OPENAICAM',
  }), [
    '-hide_banner',
    '-y',
    '-f',
    'avfoundation',
    '-framerate',
    '30',
    '-video_size',
    '3840x3032',
    '-i',
    '0:none',
    '-frames:v',
    '1',
    '/tmp/openaicam.jpg',
  ]);

  assert.deepEqual(parseFfprobeDimensions('{"streams":[{"width":1920,"height":1440}]}'), {
    width: 1920,
    height: 1440,
  });
});

test('builds native AVFoundation MJPEG preview args', () => {
  assert.deepEqual(buildAvfoundationPreviewArgs({ deviceIndex: 2 }), [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-f',
    'avfoundation',
    '-framerate',
    '30',
    '-i',
    '2:none',
    '-an',
    '-vf',
    'fps=20,scale=1280:-2',
    '-q:v',
    '7',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  ]);

  assert.deepEqual(buildAvfoundationPreviewArgs({
    deviceIndex: 0,
    deviceLabel: 'OPENAICAM',
  }), [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-f',
    'avfoundation',
    '-framerate',
    '30',
    '-video_size',
    '3840x3032',
    '-i',
    '0:none',
    '-an',
    '-vf',
    'fps=20,scale=1280:-2',
    '-q:v',
    '7',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    'pipe:1',
  ]);
});

test('extracts complete JPEG frames from a concatenated byte stream', () => {
  const frameA = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const frameB = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0xff, 0xd9]);
  const partial = Buffer.from([0xff, 0xd8, 0x05]);

  const result = extractJpegFrames(Buffer.concat([frameA, frameB, partial]));

  assert.deepEqual(result.frames, [frameA, frameB]);
  assert.deepEqual(result.remainder, partial);
});
