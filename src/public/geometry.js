// geometry.js - Single source <-> viewport <-> export transform for DeskLens v1.1
(function exposeGeometry(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.DeskLensGeometry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createGeometry() {
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 4;

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizeRotation(deg) {
    const raw = Number(deg) || 0;
    const snapped = Math.round(raw / 90) * 90;
    const mod = ((snapped % 360) + 360) % 360;
    return mod;
  }

  function normalizeZoom(zoom) {
    const raw = Number(zoom);
    if (!Number.isFinite(raw)) return MIN_ZOOM;
    return Math.round(clamp(raw, MIN_ZOOM, MAX_ZOOM) * 100) / 100;
  }

  function getRotatedDimensions(sourceWidth, sourceHeight, rotationDeg) {
    const rot = normalizeRotation(rotationDeg);
    if (rot === 90 || rot === 270) {
      return { width: sourceHeight, height: sourceWidth };
    }
    return { width: sourceWidth, height: sourceHeight };
  }

  // Source pixel (sx, sy) -> Rotated-source pixel (rx, ry)
  function sourceToRotated(sx, sy, sourceWidth, sourceHeight, rotationDeg) {
    const rot = normalizeRotation(rotationDeg);
    if (rot === 90) return { x: sourceHeight - sy, y: sx };
    if (rot === 180) return { x: sourceWidth - sx, y: sourceHeight - sy };
    if (rot === 270) return { x: sy, y: sourceWidth - sx };
    return { x: sx, y: sy };
  }

  // Rotated-source pixel (rx, ry) -> Source pixel (sx, sy)
  function rotatedToSource(rx, ry, sourceWidth, sourceHeight, rotationDeg) {
    const rot = normalizeRotation(rotationDeg);
    if (rot === 90) return { x: ry, y: sourceHeight - rx };
    if (rot === 180) return { x: sourceWidth - rx, y: sourceHeight - ry };
    if (rot === 270) return { x: sourceWidth - ry, y: rx };
    return { x: rx, y: ry };
  }

  function computeTransform({
    sourceWidth,
    sourceHeight,
    viewportWidth,
    viewportHeight,
    fitMode = 'contain',
    rotationDeg = 0,
    zoom = 1,
    panX = 0,
    panY = 0,
  }) {
    const sw = Math.max(1, Number(sourceWidth) || 1);
    const sh = Math.max(1, Number(sourceHeight) || 1);
    const vw = Math.max(1, Number(viewportWidth) || 1);
    const vh = Math.max(1, Number(viewportHeight) || 1);
    const rot = normalizeRotation(rotationDeg);
    const z = normalizeZoom(zoom);
    const mode = fitMode === 'cover' ? 'cover' : 'contain';

    const rotDims = getRotatedDimensions(sw, sh, rot);
    const rw = rotDims.width;
    const rh = rotDims.height;

    const baseScale = mode === 'cover'
      ? Math.max(vw / rw, vh / rh)
      : Math.min(vw / rw, vh / rh);

    const scale = baseScale * z;
    const displayWidth = rw * scale;
    const displayHeight = rh * scale;

    const maxPanX = Math.max(0, (displayWidth - vw) / 2);
    const maxPanY = Math.max(0, (displayHeight - vh) / 2);

    const clampedPanX = clamp(Number(panX) || 0, -maxPanX, maxPanX);
    const clampedPanY = clamp(Number(panY) || 0, -maxPanY, maxPanY);

    const centerX = vw / 2 + clampedPanX;
    const centerY = vh / 2 + clampedPanY;

    return {
      sourceWidth: sw,
      sourceHeight: sh,
      rotatedWidth: rw,
      rotatedHeight: rh,
      viewportWidth: vw,
      viewportHeight: vh,
      fitMode: mode,
      rotationDeg: rot,
      zoom: z,
      baseScale,
      scale,
      displayWidth,
      displayHeight,
      maxPanX,
      maxPanY,
      panX: clampedPanX,
      panY: clampedPanY,
      centerX,
      centerY,
    };
  }

  function clampPan(params) {
    const t = computeTransform(params);
    return { panX: t.panX, panY: t.panY, maxPanX: t.maxPanX, maxPanY: t.maxPanY };
  }

  // Source pixel (sx, sy) -> Viewport CSS px (vx, vy)
  function sourceToViewport(sx, sy, transform) {
    const r = sourceToRotated(sx, sy, transform.sourceWidth, transform.sourceHeight, transform.rotationDeg);
    return {
      x: transform.centerX + (r.x - transform.rotatedWidth / 2) * transform.scale,
      y: transform.centerY + (r.y - transform.rotatedHeight / 2) * transform.scale,
    };
  }

  // Normalized source [0, 1] -> Viewport CSS px
  function sourceNormToViewport(u, v, transform) {
    return sourceToViewport(u * transform.sourceWidth, v * transform.sourceHeight, transform);
  }

  // Viewport CSS px (vx, vy) -> Source pixel (sx, sy)
  function viewportToSource(vx, vy, transform, { clampToSource = false } = {}) {
    const rx = transform.rotatedWidth / 2 + (vx - transform.centerX) / transform.scale;
    const ry = transform.rotatedHeight / 2 + (vy - transform.centerY) / transform.scale;
    const s = rotatedToSource(rx, ry, transform.sourceWidth, transform.sourceHeight, transform.rotationDeg);
    if (!clampToSource) return s;
    return {
      x: clamp(s.x, 0, transform.sourceWidth),
      y: clamp(s.y, 0, transform.sourceHeight),
    };
  }

  // Viewport CSS px -> Normalized source [0, 1]
  function viewportToSourceNorm(vx, vy, transform, { clampToSource = false } = {}) {
    const s = viewportToSource(vx, vy, transform, { clampToSource });
    return {
      x: s.x / transform.sourceWidth,
      y: s.y / transform.sourceHeight,
    };
  }

  // Rotated-source rect visible inside viewport [0, vw] x [0, vh]
  function getVisibleRotatedRect(transform) {
    const rx1 = clamp(transform.rotatedWidth / 2 + (0 - transform.centerX) / transform.scale, 0, transform.rotatedWidth);
    const ry1 = clamp(transform.rotatedHeight / 2 + (0 - transform.centerY) / transform.scale, 0, transform.rotatedHeight);
    const rx2 = clamp(transform.rotatedWidth / 2 + (transform.viewportWidth - transform.centerX) / transform.scale, 0, transform.rotatedWidth);
    const ry2 = clamp(transform.rotatedHeight / 2 + (transform.viewportHeight - transform.centerY) / transform.scale, 0, transform.rotatedHeight);

    return {
      x: rx1,
      y: ry1,
      width: Math.max(0, rx2 - rx1),
      height: Math.max(0, ry2 - ry1),
    };
  }

  // Source-space rect visible inside viewport (exact axis-aligned rect for 0/90/180/270)
  function getVisibleSourceRect(transform) {
    const visRot = getVisibleRotatedRect(transform);
    const c1 = rotatedToSource(visRot.x, visRot.y, transform.sourceWidth, transform.sourceHeight, transform.rotationDeg);
    const c2 = rotatedToSource(visRot.x + visRot.width, visRot.y + visRot.height, transform.sourceWidth, transform.sourceHeight, transform.rotationDeg);

    const x1 = clamp(Math.min(c1.x, c2.x), 0, transform.sourceWidth);
    const y1 = clamp(Math.min(c1.y, c2.y), 0, transform.sourceHeight);
    const x2 = clamp(Math.max(c1.x, c2.x), 0, transform.sourceWidth);
    const y2 = clamp(Math.max(c1.y, c2.y), 0, transform.sourceHeight);

    return {
      x: x1,
      y: y1,
      width: Math.max(0, x2 - x1),
      height: Math.max(0, y2 - y1),
    };
  }

  // Map a normalized source box ({start:{x,y}, end:{x,y}}) to viewport axis-aligned rect
  function sourceNormBoxToViewportRect(box, transform) {
    const x1 = Math.min(box.start.x, box.end.x);
    const y1 = Math.min(box.start.y, box.end.y);
    const x2 = Math.max(box.start.x, box.end.x);
    const y2 = Math.max(box.start.y, box.end.y);

    const corners = [
      sourceNormToViewport(x1, y1, transform),
      sourceNormToViewport(x2, y1, transform),
      sourceNormToViewport(x1, y2, transform),
      sourceNormToViewport(x2, y2, transform),
    ];

    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    const right = Math.max(...xs);
    const bottom = Math.max(...ys);

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
    };
  }

  // Compute CSS positioning/transform for <video> or <img> so its pixels match sourceToViewport identically
  function computeMediaCss(transform) {
    return {
      width: `${transform.sourceWidth}px`,
      height: `${transform.sourceHeight}px`,
      left: '50%',
      top: '50%',
      transformOrigin: '0 0',
      transform: `translate(${transform.panX}px, ${transform.panY}px) scale(${transform.scale}) rotate(${transform.rotationDeg}deg) translate(-50%, -50%)`,
    };
  }

  // Compute exact export plan for full-visible capture or manual region crop.
  // Output image is always upright in the user's current viewing orientation (rotationDeg applied)
  // and excludes all UI overlays and any letterbox black bars.
  function computeExportPlan(transform, { cropBox = null } = {}) {
    let sx;
    let sy;
    let sWidth;
    let sHeight;
    let isCropped = false;

    if (cropBox && cropBox.start && cropBox.end) {
      isCropped = true;
      const nx1 = clamp(Math.min(cropBox.start.x, cropBox.end.x), 0, 1);
      const ny1 = clamp(Math.min(cropBox.start.y, cropBox.end.y), 0, 1);
      const nx2 = clamp(Math.max(cropBox.start.x, cropBox.end.x), 0, 1);
      const ny2 = clamp(Math.max(cropBox.start.y, cropBox.end.y), 0, 1);

      const px1 = Math.round(nx1 * transform.sourceWidth);
      const py1 = Math.round(ny1 * transform.sourceHeight);
      const px2 = Math.round(nx2 * transform.sourceWidth);
      const py2 = Math.round(ny2 * transform.sourceHeight);

      sx = clamp(px1, 0, Math.max(0, transform.sourceWidth - 1));
      sy = clamp(py1, 0, Math.max(0, transform.sourceHeight - 1));
      sWidth = Math.max(1, clamp(px2 - sx, 1, transform.sourceWidth - sx));
      sHeight = Math.max(1, clamp(py2 - sy, 1, transform.sourceHeight - sy));
    } else {
      const vis = getVisibleSourceRect(transform);
      const px1 = Math.round(vis.x);
      const py1 = Math.round(vis.y);
      const px2 = Math.round(vis.x + vis.width);
      const py2 = Math.round(vis.y + vis.height);

      sx = clamp(px1, 0, Math.max(0, transform.sourceWidth - 1));
      sy = clamp(py1, 0, Math.max(0, transform.sourceHeight - 1));
      sWidth = Math.max(1, clamp(px2 - sx, 1, transform.sourceWidth - sx));
      sHeight = Math.max(1, clamp(py2 - sy, 1, transform.sourceHeight - sy));
    }

    const isSwapped = transform.rotationDeg === 90 || transform.rotationDeg === 270;
    const outputWidth = isSwapped ? sHeight : sWidth;
    const outputHeight = isSwapped ? sWidth : sHeight;

    const isFullSource = sx === 0 && sy === 0 && sWidth === transform.sourceWidth && sHeight === transform.sourceHeight;

    return {
      sourceRect: { sx, sy, sWidth, sHeight },
      outputWidth,
      outputHeight,
      rotationDeg: transform.rotationDeg,
      fitMode: transform.fitMode,
      zoom: transform.zoom,
      panX: transform.panX,
      panY: transform.panY,
      isCropped,
      isFullSource,
      isCoverCropped: !isCropped && transform.fitMode === 'cover' && !isFullSource,
    };
  }

  // Map a source pixel (sx, sy) into the exported upright output pixel coordinate (ex, ey)
  // Useful for deterministic geometry verification (source <-> viewport <-> export).
  function sourceToExportPixel(sx, sy, exportPlan) {
    const localX = sx - exportPlan.sourceRect.sx;
    const localY = sy - exportPlan.sourceRect.sy;
    return sourceToRotated(
      localX,
      localY,
      exportPlan.sourceRect.sWidth,
      exportPlan.sourceRect.sHeight,
      exportPlan.rotationDeg
    );
  }

  return {
    MIN_ZOOM,
    MAX_ZOOM,
    clamp,
    normalizeRotation,
    normalizeZoom,
    getRotatedDimensions,
    sourceToRotated,
    rotatedToSource,
    computeTransform,
    clampPan,
    sourceToViewport,
    sourceNormToViewport,
    viewportToSource,
    viewportToSourceNorm,
    getVisibleRotatedRect,
    getVisibleSourceRect,
    sourceNormBoxToViewportRect,
    computeMediaCss,
    computeExportPlan,
    sourceToExportPixel,
  };
});
