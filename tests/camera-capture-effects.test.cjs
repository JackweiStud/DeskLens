const assert = require('node:assert/strict');
const test = require('node:test');

const {
  normalizeSoftwareAdjustments,
  computeZoomCrop,
  cssFilterForAdjustments,
} = require('../src/public/capture-effects.js');

test('software zoom uses a center crop and keeps output size stable', () => {
  const crop = computeZoomCrop({
    sourceWidth: 1920,
    sourceHeight: 1080,
    zoom: 2,
  });

  assert.deepEqual(crop, {
    sx: 480,
    sy: 270,
    sWidth: 960,
    sHeight: 540,
  });
});

test('software adjustments clamp to a safe range and convert to a CSS filter', () => {
  const adjustments = normalizeSoftwareAdjustments({
    zoom: 9,
    brightness: 20,
    contrast: 999,
    saturation: -5,
  });

  assert.deepEqual(adjustments, {
    zoom: 3,
    brightness: 50,
    contrast: 180,
    saturation: 0,
  });
  assert.equal(cssFilterForAdjustments(adjustments), 'brightness(50%) contrast(180%) saturate(0%)');
});
