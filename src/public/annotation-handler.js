// annotation-handler.js - Unified-geometry annotations, 3-color actual-use MRU, crop, text & hand pan
(function exposeAnnotationHandler(root) {
  const PRESET_SWATCHES = [
    '#111111', '#6B7280', '#D1D5DB', '#FFFFFF',
    '#E11D48', '#F97316', '#EAB308', '#15803D',
    '#0066FF', '#0EA5E9', '#8B5CF6', '#EC4899',
    '#92400E', '#D97706', '#14B8A6', '#6366F1',
  ];

  const state = {
    currentTool: 'crop',       // 'pen' | 'rect' | 'circle' | 'eraser' | 'text' | 'crop' | 'pan' | null
    penWidth: null,           // Source pixels. Until adjusted, follow the original resolution-based width.
    currentColor: '#111111',  // Initial black
    mruColors: root.DeskLensUiLogic
      ? root.DeskLensUiLogic.DEFAULT_MRU_COLORS.slice()
      : ['#111111', '#E11D48', '#15803D'],
    currentFont: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    currentFontSize: 24,
    shapes: [],               // All shapes stored in normalized source coordinates [0, 1]
    undoHistory: [],
    activeShape: null,
    cropBox: null,            // { start: {x, y}, end: {x, y} } in normalized source coords [0, 1]
    eraserWidth: 0.03,
    dragHandle: null,
    dragStartPoint: null,
    dragStartBox: null,
    isDrawingCrop: false,
    isPanning: false,
    panLastClient: null,
  };

  let activePointer = null;
  let widthInput;
  let widthValue;

  function defaultPenWidth(w, h) {
    return Math.max(3, Math.round(Math.max(w, h) * 0.0035));
  }

  function renderWidthPreview() {
    const preview = document.getElementById('penWidthPreview');
    if (!preview || !widthInput) return;
    preview.style.height = Math.min(22, Math.max(1, Number(widthInput.value))) + 'px';
    preview.style.backgroundColor = state.currentColor;
  }

  function syncPenWidth(transform) {
    if (!widthInput) return;
    const width = defaultPenWidth(transform.sourceWidth, transform.sourceHeight);
    if (widthInput.value === String(width) && widthValue?.value === String(width)) return;
    widthInput.max = String(Math.max(12, width));
    widthInput.value = String(width);
    if (widthValue) widthValue.value = String(width);
    renderWidthPreview();
  }

  function getTransform() {
    if (root.CameraHandler && typeof root.CameraHandler.getViewTransform === 'function') {
      return root.CameraHandler.getViewTransform();
    }
    const canvas = UI.elements.annotationCanvas;
    const vw = canvas ? Math.max(1, canvas.clientWidth || canvas.offsetWidth || 1) : 1;
    const vh = canvas ? Math.max(1, canvas.clientHeight || canvas.offsetHeight || 1) : 1;
    return root.DeskLensGeometry.computeTransform({
      sourceWidth: vw,
      sourceHeight: vh,
      viewportWidth: vw,
      viewportHeight: vh,
      fitMode: 'contain',
    });
  }

  function getViewportPoint(event) {
    const canvas = UI.elements.annotationCanvas;
    const rect = canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  }

  function getNormalizedPoint(event, { clampToSource = true } = {}) {
    const vp = getViewportPoint(event);
    const t = getTransform();
    return root.DeskLensGeometry.viewportToSourceNorm(vp.x, vp.y, t, { clampToSource });
  }

  // Render 3 actual-use MRU color dots and active ring state
  function renderColorControls() {
    const container = UI.elements.colorPicker;
    if (!container) return;

    const currentNorm = root.DeskLensUiLogic.normalizeHexColor(state.currentColor) || '#111111';
    const existingDots = container.querySelectorAll('button[data-mru-slot]');
    existingDots.forEach((el) => el.remove());

    const customBtn = UI.elements.customColorButton;
    const inMru = state.mruColors.includes(currentNorm);

    state.mruColors.forEach((hex, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'color-dot';
      btn.dataset.color = hex;
      btn.dataset.mruSlot = String(index);
      btn.style.setProperty('--color-value', hex);
      btn.setAttribute('aria-label', `${UI.t('color.recentSlot')} ${hex}`);
      btn.title = hex;
      const isActive = hex === currentNorm;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));

      if (customBtn && customBtn.parentNode === container) {
        container.insertBefore(btn, customBtn);
      } else {
        container.appendChild(btn);
      }
    });

    if (customBtn) {
      customBtn.classList.toggle('active', !inMru);
      customBtn.style.setProperty('--active-custom-color', currentNorm);
    }

    const customInput = document.getElementById('customColorInput');
    if (customInput && customInput.value.toUpperCase() !== currentNorm) {
      customInput.value = currentNorm.toLowerCase();
    }
    const hexInput = document.getElementById('customColorHexInput');
    if (hexInput && document.activeElement !== hexInput) {
      hexInput.value = currentNorm;
    }

    const swatches = document.querySelectorAll('#colorSwatchGrid button[data-swatch]');
    swatches.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.swatch.toUpperCase() === currentNorm);
    });
  }

  function setCurrentColor(hex) {
    const normalized = root.DeskLensUiLogic.normalizeHexColor(hex);
    if (!normalized) return;
    state.currentColor = normalized;
    renderWidthPreview();
    renderColorControls();
    UI.log(UI.t('log.colorChanged', { color: normalized }));
  }

  // Called ONLY when a stroke/shape/text is actually committed
  function recordUsedColor(hex) {
    state.mruColors = root.DeskLensUiLogic.recordColorUsage(state.mruColors, hex, 3);
    renderColorControls();
  }

  function renderColorSwatchGrid() {
    const grid = document.getElementById('colorSwatchGrid');
    if (!grid) return;
    grid.innerHTML = '';
    PRESET_SWATCHES.forEach((hex) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch-item';
      btn.dataset.swatch = hex;
      btn.style.backgroundColor = hex;
      if (hex === '#FFFFFF') btn.classList.add('swatch-light');
      btn.title = hex;
      btn.setAttribute('aria-label', hex);
      btn.addEventListener('click', () => {
        setCurrentColor(hex);
      });
      grid.appendChild(btn);
    });
    renderColorControls();
  }

  function syncToolButtons() {
    const allToolBtns = document.querySelectorAll('[data-tool]');
    allToolBtns.forEach((btn) => {
      const active = state.currentTool !== null && btn.dataset.tool === state.currentTool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const canvas = UI.elements.annotationCanvas;
    if (canvas) {
      canvas.dataset.activeTool = state.currentTool || '';
      if (state.currentTool === 'pan') {
        canvas.style.cursor = state.isPanning ? 'grabbing' : 'grab';
      } else if (state.currentTool === 'text') {
        canvas.style.cursor = 'text';
      } else if (state.currentTool === 'crop') {
        canvas.style.cursor = 'crosshair';
      } else if (state.currentTool) {
        canvas.style.cursor = 'crosshair';
      } else {
        canvas.style.cursor = 'default';
      }
    }

    const textBar = document.getElementById('textOptionsBar');
    if (textBar) {
      textBar.hidden = state.currentTool !== 'text';
    }
  }

  function selectTool(requestedTool, { toggle = true } = {}) {
    const nextTool = root.DeskLensUiLogic.selectActiveTool(state.currentTool, requestedTool, { toggle });
    state.currentTool = nextTool;

    if (state.currentTool !== 'crop') {
      clearCropSelection();
    }
    if (state.currentTool !== 'text') {
      cancelTextEdit();
    }

    syncToolButtons();
    UI.log(state.currentTool ? UI.t('log.toolChanged', { tool: state.currentTool }) : UI.t('log.toolCleared'));
    return state.currentTool;
  }

  function showCropToolbar() {
    if (!state.cropBox || !UI.elements.cropActionToolbar) return;
    const wrap = UI.elements.stageViewport || UI.elements.previewWrap;
    if (!wrap) return;

    const t = getTransform();
    const boxRect = root.DeskLensGeometry.sourceNormBoxToViewportRect(state.cropBox, t);

    const toolbarWidth = UI.elements.cropActionToolbar.offsetWidth || 184;
    const toolbarHeight = UI.elements.cropActionToolbar.offsetHeight || 40;
    const vw = wrap.clientWidth || t.viewportWidth;
    const vh = wrap.clientHeight || t.viewportHeight;

    let top = boxRect.bottom + 10;
    if (top + toolbarHeight > vh - 12) {
      top = boxRect.top - toolbarHeight - 10;
    }
    top = Math.max(12, Math.min(vh - toolbarHeight - 12, top));

    let left = boxRect.left + boxRect.width / 2 - toolbarWidth / 2;
    left = Math.max(12, Math.min(vw - toolbarWidth - 12, left));

    UI.elements.cropActionToolbar.style.left = `${Math.round(left)}px`;
    UI.elements.cropActionToolbar.style.top = `${Math.round(top)}px`;
    UI.elements.cropActionToolbar.hidden = false;
  }

  function hideCropToolbar() {
    if (UI.elements.cropActionToolbar) {
      UI.elements.cropActionToolbar.hidden = true;
    }
  }

  function resetCrop() {
    state.cropBox = null;
    state.isDrawingCrop = false;
    state.dragHandle = null;
    state.dragStartPoint = null;
    state.dragStartBox = null;
    hideCropToolbar();
  }

  function clearCropSelection() {
    resetCrop();
    render();
  }

  function isTextEditing() {
    const container = document.getElementById('textEditorContainer');
    return Boolean(container && !container.hidden);
  }

  function hasActiveCrop() {
    return Boolean(state.cropBox || state.isDrawingCrop || state.dragHandle);
  }

  function isGestureActive() {
    return Boolean(state.activeShape || state.isPanning || state.isDrawingCrop || state.dragHandle);
  }

  function cancelTextEdit() {
    const container = document.getElementById('textEditorContainer');
    if (container) container.hidden = true;
  }

  function releasePointer() {
    if (activePointer === null) return;
    const canvas = UI.elements.annotationCanvas;
    const id = activePointer;
    activePointer = null;
    if (canvas?.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
  }

  function cancelActiveGesture() {
    releasePointer();
    state.activeShape = null;
    state.isPanning = false;
    state.panLastClient = null;
    state.isDrawingCrop = false;
    state.dragHandle = null;
    syncToolButtons();
    render();
  }

  // Unlike the undoable Clear button, pixels and pending edits belong to one view only.
  function resetForSource() {
    state.shapes = [];
    state.undoHistory = [];
    resetCrop();
    cancelTextEdit();
    const input = document.getElementById('textEditorInput');
    if (input) input.value = '';
    cancelActiveGesture();
  }

  function commitText() {
    const container = document.getElementById('textEditorContainer');
    const input = document.getElementById('textEditorInput');
    if (!container || container.hidden || !input || !input.value.trim()) {
      cancelTextEdit();
      return;
    }

    const normX = parseFloat(container.dataset.normX);
    const normY = parseFloat(container.dataset.normY);
    const t = getTransform();
    const fontSizeInSourcePx = state.currentFontSize / Math.max(0.01, t.scale);
    const fontSizeNorm = fontSizeInSourcePx / Math.max(1, t.sourceHeight);

    state.undoHistory.push([...state.shapes]);
    if (state.undoHistory.length > 20) state.undoHistory.shift();

    state.shapes.push({
      type: 'text',
      text: input.value,
      color: state.currentColor,
      font: state.currentFont,
      fontSizeNorm,
      rotationDeg: t.rotationDeg,
      x: normX,
      y: normY,
    });

    recordUsedColor(state.currentColor);
    cancelTextEdit();
    render();
    UI.log(UI.t('log.textInserted', {
      text: `${input.value.substring(0, 20)}${input.value.length > 20 ? '…' : ''}`,
    }));
  }

  function undo() {
    if (state.undoHistory.length > 0) {
      state.shapes = state.undoHistory.pop();
      render();
      UI.log(UI.t('log.undone', { count: state.undoHistory.length }));
    } else if (state.cropBox) {
      clearCropSelection();
      UI.log(UI.t('log.cropCleared'));
    } else {
      UI.log(UI.t('log.nothingToUndo'));
    }
  }

  function clearAll() {
    if (!state.shapes.length && !state.activeShape) return;
    if (state.shapes.length) {
      state.undoHistory.push([...state.shapes]);
      if (state.undoHistory.length > 20) state.undoHistory.shift();
    }
    state.shapes = [];
    state.activeShape = null;
    render();
    UI.log(UI.t('log.cleared'));
  }

  function init() {
    const canvas = UI.elements.annotationCanvas;
    if (!canvas) return;

    widthInput = document.getElementById('penWidth');
    widthValue = document.getElementById('penWidthValue');
    widthInput?.addEventListener('input', () => {
      state.penWidth = Number(widthInput.value);
      if (widthValue) widthValue.value = widthInput.value;
      renderWidthPreview();
    });
    renderWidthPreview();

    // Bind all [data-tool] buttons in left toolbar & shared controls
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tool]');
      if (!btn) return;
      const tool = btn.dataset.tool;
      const isPrimarySelectCopy = btn.dataset.toolForce === 'true';
      selectTool(tool, { toggle: !isPrimarySelectCopy });
    });

    // MRU color dots click
    if (UI.elements.colorPicker) {
      UI.elements.colorPicker.addEventListener('click', (e) => {
        const dot = e.target.closest('button[data-color]');
        if (!dot) return;
        setCurrentColor(dot.dataset.color);
      });
    }

    // Custom color picker inputs (hue slider, native color input, hex input, eyedropper)
    const customColorInput = document.getElementById('customColorInput');
    if (customColorInput) {
      customColorInput.addEventListener('input', () => {
        setCurrentColor(customColorInput.value);
      });
    }

    const hueSlider = document.getElementById('colorHueSlider');
    if (hueSlider) {
      hueSlider.addEventListener('input', () => {
        const hue = Number(hueSlider.value) || 0;
        const hex = hslToHex(hue, 92, 48);
        setCurrentColor(hex);
      });
    }

    const hexInput = document.getElementById('customColorHexInput');
    if (hexInput) {
      hexInput.addEventListener('input', () => {
        const norm = root.DeskLensUiLogic.normalizeHexColor(hexInput.value);
        if (norm) setCurrentColor(norm);
      });
      hexInput.addEventListener('blur', () => {
        hexInput.value = state.currentColor;
      });
    }

    const eyeDropperBtn = document.getElementById('colorEyedropperBtn');
    if (eyeDropperBtn) {
      if (typeof root.EyeDropper === 'function') {
        eyeDropperBtn.addEventListener('click', async () => {
          try {
            const dropper = new root.EyeDropper();
            const result = await dropper.open();
            if (result && result.sRGBHex) setCurrentColor(result.sRGBHex);
          } catch (_) {
            // User cancelled eyedropper
          }
        });
      } else {
        eyeDropperBtn.addEventListener('click', () => {
          if (customColorInput) customColorInput.click();
        });
      }
    }

    renderColorSwatchGrid();

    if (UI.elements.undoButton) {
      UI.elements.undoButton.addEventListener('click', undo);
    }

    if (UI.elements.clearAnnotationsButton) {
      UI.elements.clearAnnotationsButton.addEventListener('click', clearAll);
    }

    if (UI.elements.cropConfirmButton) {
      UI.elements.cropConfirmButton.addEventListener('click', () => {
        hideCropToolbar();
        if (root.CameraHandler) {
          root.CameraHandler.capture();
        }
      });
    }
    if (UI.elements.cropCancelButton) {
      UI.elements.cropCancelButton.addEventListener('click', () => {
        clearCropSelection();
        UI.log(UI.t('log.cropCancelled'));
      });
    }

    const textFontSelect = document.getElementById('textFontSelect');
    if (textFontSelect) {
      textFontSelect.addEventListener('change', () => {
        state.currentFont = textFontSelect.value;
      });
    }
    const textSizeSelect = document.getElementById('textSizeSelect');
    if (textSizeSelect) {
      textSizeSelect.addEventListener('change', () => {
        state.currentFontSize = parseInt(textSizeSelect.value, 10) || 24;
      });
    }

    const textConfirmBtn = document.getElementById('textConfirmBtn');
    if (textConfirmBtn) textConfirmBtn.addEventListener('click', commitText);
    const textCancelBtn = document.getElementById('textCancelBtn');
    if (textCancelBtn) textCancelBtn.addEventListener('click', cancelTextEdit);

    const textEditorInput = document.getElementById('textEditorInput');
    if (textEditorInput) {
      textEditorInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          commitText();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancelTextEdit();
        }
      });
      textEditorInput.addEventListener('input', () => {
        textEditorInput.style.height = 'auto';
        textEditorInput.style.height = `${textEditorInput.scrollHeight}px`;
      });
    }

    canvas.addEventListener('pointerdown', handlePointerDown);
    canvas.addEventListener('pointermove', updatePointerGesture);
    canvas.addEventListener('pointerup', handlePointerUp);
    canvas.addEventListener('pointercancel', handlePointerCancel);
    canvas.addEventListener('lostpointercapture', handlePointerCancel);

    window.addEventListener('resize', resizeCanvas);
    syncToolButtons();
    resizeCanvas();
  }

  function hslToHex(h, s, l) {
    const sat = s / 100;
    const lig = l / 100;
    const k = (n) => (n + h / 30) % 12;
    const a = sat * Math.min(lig, 1 - lig);
    const f = (n) => {
      const color = lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
      return Math.round(255 * color).toString(16).padStart(2, '0');
    };
    return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
  }

  function resizeCanvas() {
    const canvas = UI.elements.annotationCanvas;
    if (!canvas) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    if (root.CameraHandler && typeof root.CameraHandler.applyViewTransform === 'function') {
      root.CameraHandler.applyViewTransform();
    } else {
      render();
    }
  }

  function handlePointerDown(e) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const canvas = UI.elements.annotationCanvas;
    if (!state.currentTool || (activePointer !== null && activePointer !== e.pointerId)) return;
    activePointer = e.pointerId;

    if (typeof canvas.setPointerCapture === 'function') {
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    }

    if (state.currentTool === 'pan') {
      state.isPanning = true;
      state.panLastClient = { x: e.clientX, y: e.clientY };
      syncToolButtons();
      return;
    }

    const pt = getNormalizedPoint(e, { clampToSource: true });
    const vp = getViewportPoint(e);

    if (state.currentTool === 'text') {
      const wrap = UI.elements.stageViewport || UI.elements.previewWrap;
      const vw = wrap ? wrap.clientWidth : canvas.clientWidth;
      const vh = wrap ? wrap.clientHeight : canvas.clientHeight;
      const container = document.getElementById('textEditorContainer');
      const input = document.getElementById('textEditorInput');
      if (!container || !input) return;

      container.dataset.normX = String(pt.x);
      container.dataset.normY = String(pt.y);

      const estimatedW = Math.min(240, Math.max(120, vw - vp.x - 16));
      const left = Math.max(10, Math.min(vw - estimatedW - 10, vp.x));
      const top = Math.max(10, Math.min(vh - 80, vp.y));
      container.style.left = `${Math.round(left)}px`;
      container.style.top = `${Math.round(top)}px`;
      container.style.maxWidth = `${estimatedW}px`;

      input.value = '';
      input.style.height = 'auto';
      input.style.color = state.currentColor;
      input.style.fontFamily = state.currentFont;
      input.style.fontSize = `${state.currentFontSize}px`;
      input.style.minWidth = `${Math.min(140, estimatedW)}px`;

      container.hidden = false;
      setTimeout(() => { if (!container.hidden) input.focus(); }, 20);
      return;
    }

    if (state.currentTool === 'crop') {
      if (state.cropBox) {
        const t = getTransform();
        const boxRect = root.DeskLensGeometry.sourceNormBoxToViewportRect(state.cropBox, t);
        const xc = boxRect.left + boxRect.width / 2;
        const yc = boxRect.top + boxRect.height / 2;
        const handles = {
          TL: { x: boxRect.left, y: boxRect.top },
          TC: { x: xc, y: boxRect.top },
          TR: { x: boxRect.right, y: boxRect.top },
          ML: { x: boxRect.left, y: yc },
          MR: { x: boxRect.right, y: yc },
          BL: { x: boxRect.left, y: boxRect.bottom },
          BC: { x: xc, y: boxRect.bottom },
          BR: { x: boxRect.right, y: boxRect.bottom },
        };

        let hitHandle = null;
        for (const [name, pos] of Object.entries(handles)) {
          if (Math.hypot(vp.x - pos.x, vp.y - pos.y) <= 13) {
            hitHandle = name;
            break;
          }
        }

        if (hitHandle) {
          state.dragHandle = hitHandle;
          state.dragStartPoint = vp;
          state.dragStartBox = { ...boxRect };
          hideCropToolbar();
          return;
        }

        if (vp.x >= boxRect.left && vp.x <= boxRect.right && vp.y >= boxRect.top && vp.y <= boxRect.bottom) {
          state.dragHandle = 'MOVE';
          state.dragStartPoint = vp;
          state.dragStartBox = { ...boxRect };
          hideCropToolbar();
          return;
        }
      }

      hideCropToolbar();
      state.isDrawingCrop = true;
      state.cropBox = { start: pt, end: pt };
      render();
      return;
    }

    if (state.currentTool === 'eraser') {
      state.activeShape = { type: 'eraser', points: [pt] };
    } else {
      const t = getTransform();
      const width = state.penWidth ?? defaultPenWidth(t.sourceWidth, t.sourceHeight);
      const stroke = { type: state.currentTool, color: state.currentColor, width };
      state.activeShape = state.currentTool === 'pen'
        ? { ...stroke, points: [pt] }
        : { ...stroke, start: pt, end: pt };
    }
    render();
  }

  // Both pointermove and pointerup carry a position; the last event is authoritative.
  function updatePointerGesture(e) {
    if (e.pointerId !== activePointer || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    if (state.isPanning && state.panLastClient) {
      const dx = e.clientX - state.panLastClient.x;
      const dy = e.clientY - state.panLastClient.y;
      state.panLastClient = { x: e.clientX, y: e.clientY };
      if (root.CameraHandler && (dx || dy)) {
        root.CameraHandler.panBy(dx, dy);
      }
      return;
    }

    if (state.currentTool === 'crop') {
      if (state.dragHandle && state.dragStartBox) {
        const vp = getViewportPoint(e);
        const dx = vp.x - state.dragStartPoint.x;
        const dy = vp.y - state.dragStartPoint.y;
        const t = getTransform();
        const minPx = 12;

        let left = state.dragStartBox.left;
        let top = state.dragStartBox.top;
        let right = state.dragStartBox.right;
        let bottom = state.dragStartBox.bottom;

        if (state.dragHandle === 'TL') {
          left = Math.min(right - minPx, left + dx);
          top = Math.min(bottom - minPx, top + dy);
        } else if (state.dragHandle === 'TC') {
          top = Math.min(bottom - minPx, top + dy);
        } else if (state.dragHandle === 'TR') {
          right = Math.max(left + minPx, right + dx);
          top = Math.min(bottom - minPx, top + dy);
        } else if (state.dragHandle === 'ML') {
          left = Math.min(right - minPx, left + dx);
        } else if (state.dragHandle === 'MR') {
          right = Math.max(left + minPx, right + dx);
        } else if (state.dragHandle === 'BL') {
          left = Math.min(right - minPx, left + dx);
          bottom = Math.max(top + minPx, bottom + dy);
        } else if (state.dragHandle === 'BC') {
          bottom = Math.max(top + minPx, bottom + dy);
        } else if (state.dragHandle === 'BR') {
          right = Math.max(left + minPx, right + dx);
          bottom = Math.max(top + minPx, bottom + dy);
        } else if (state.dragHandle === 'MOVE') {
          const w = right - left;
          const h = bottom - top;
          left = root.DeskLensGeometry.clamp(left + dx, 0, Math.max(0, t.viewportWidth - w));
          top = root.DeskLensGeometry.clamp(top + dy, 0, Math.max(0, t.viewportHeight - h));
          right = left + w;
          bottom = top + h;
        }

        const p1 = root.DeskLensGeometry.viewportToSourceNorm(left, top, t, { clampToSource: true });
        const p2 = root.DeskLensGeometry.viewportToSourceNorm(right, bottom, t, { clampToSource: true });
        state.cropBox = {
          start: { x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y) },
          end: { x: Math.max(p1.x, p2.x), y: Math.max(p1.y, p2.y) },
        };
        render();
      } else if (state.isDrawingCrop && state.cropBox) {
        state.cropBox.end = getNormalizedPoint(e, { clampToSource: true });
        render();
      }
      return;
    }

    if (!state.activeShape) return;
    const pt = getNormalizedPoint(e, { clampToSource: true });
    if (state.activeShape.type === 'pen' || state.activeShape.type === 'eraser') {
      const last = state.activeShape.points.at(-1);
      if (last && last.x === pt.x && last.y === pt.y) return;
      state.activeShape.points.push(pt);
    } else {
      const end = state.activeShape.end;
      if (end && end.x === pt.x && end.y === pt.y) return;
      state.activeShape.end = pt;
    }
    render();
  }

  function handlePointerUp(e) {
    if (e.pointerId !== activePointer) return;
    // A fast drag may deliver no intermediate pointermove or an outdated last move.
    updatePointerGesture(e);
    releasePointer();

    if (state.isPanning) {
      state.isPanning = false;
      state.panLastClient = null;
      syncToolButtons();
      return;
    }

    if (state.currentTool === 'crop') {
      if (state.dragHandle) {
        state.dragHandle = null;
        state.dragStartPoint = null;
        state.dragStartBox = null;
        showCropToolbar();
        return;
      }

      if (state.isDrawingCrop) {
        state.isDrawingCrop = false;
        if (state.cropBox) {
          const dx = Math.abs(state.cropBox.end.x - state.cropBox.start.x);
          const dy = Math.abs(state.cropBox.end.y - state.cropBox.start.y);
          if (dx < 0.008 || dy < 0.008) {
            state.cropBox = null;
            UI.log(UI.t('log.cropTooSmall'));
            hideCropToolbar();
          } else {
            render();
            showCropToolbar();
          }
        }
      }
      render();
      return;
    }

    if (!state.activeShape) return;
    const shape = state.activeShape;
    if ((shape.type === 'rect' || shape.type === 'circle') &&
        (shape.start.x === shape.end.x || shape.start.y === shape.end.y)) {
      state.activeShape = null;
      render();
      return;
    }
    state.undoHistory.push([...state.shapes]);
    if (state.undoHistory.length > 20) state.undoHistory.shift();
    state.shapes.push(state.activeShape);
    if (state.activeShape.color) {
      recordUsedColor(state.activeShape.color);
    }
    state.activeShape = null;
    render();
  }

  function handlePointerCancel(e) {
    if (e.pointerId !== activePointer) return;
    cancelActiveGesture();
  }

  // Draw shape in source pixel space (w = sourceWidth, h = sourceHeight)
  function drawShapeInSourceSpace(ctx, shape, w, h) {
    ctx.save();

    if (shape.type === 'eraser') {
      ctx.strokeStyle = 'rgba(0,0,0,1)';
      ctx.lineWidth = Math.max(12, Math.round(w * state.eraserWidth));
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalCompositeOperation = 'destination-out';
      if (shape.points.length > 1) {
        ctx.beginPath();
        ctx.moveTo(shape.points[0].x * w, shape.points[0].y * h);
        for (const pt of shape.points.slice(1)) {
          ctx.lineTo(pt.x * w, pt.y * h);
        }
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    if (shape.type === 'text') {
      const px = Math.max(12, Math.round(shape.fontSizeNorm * h));
      const tx = shape.x * w;
      const ty = shape.y * h;
      ctx.translate(tx, ty);
      if (shape.rotationDeg) {
        ctx.rotate((-shape.rotationDeg * Math.PI) / 180);
      }
      ctx.font = `bold ${px}px ${shape.font}`;
      ctx.fillStyle = shape.color || '#111111';
      ctx.textBaseline = 'top';
      ctx.shadowColor = 'rgba(0,0,0,0.55)';
      ctx.shadowBlur = 3;
      ctx.shadowOffsetX = 1;
      ctx.shadowOffsetY = 1;
      const lineH = px * 1.3;
      shape.text.split('\n').forEach((line, i) => {
        ctx.fillText(line, 0, i * lineH);
      });
      ctx.restore();
      return;
    }

    ctx.strokeStyle = shape.color || '#111111';
    ctx.lineWidth = shape.width ?? defaultPenWidth(w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (shape.type === 'rect' || shape.type === 'circle') {
      const x1 = shape.start.x * w;
      const y1 = shape.start.y * h;
      const x2 = shape.end.x * w;
      const y2 = shape.end.y * h;
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const width = Math.abs(x2 - x1);
      const height = Math.abs(y2 - y1);

      if (shape.type === 'rect') {
        ctx.strokeRect(left, top, width, height);
      } else {
        ctx.beginPath();
        ctx.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (shape.type === 'pen') {
      if (shape.points.length === 1) {
        ctx.fillStyle = shape.color || '#111111';
        ctx.beginPath();
        ctx.arc(shape.points[0].x * w, shape.points[0].y * h, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else if (shape.points.length > 1) {
        ctx.beginPath();
        ctx.moveTo(shape.points[0].x * w, shape.points[0].y * h);
        for (const pt of shape.points.slice(1)) {
          ctx.lineTo(pt.x * w, pt.y * h);
        }
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  function render() {
    const canvas = UI.elements.annotationCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const dpr = window.devicePixelRatio || 1;
    const t = getTransform();

    if (state.penWidth === null) syncPenWidth(t);
    ctx.clearRect(0, 0, w, h);

    // 1. Draw annotations via exact source -> viewport transform
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.translate(t.centerX, t.centerY);
    ctx.scale(t.scale, t.scale);
    ctx.rotate((t.rotationDeg * Math.PI) / 180);
    ctx.translate(-t.sourceWidth / 2, -t.sourceHeight / 2);

    for (const shape of state.shapes) {
      drawShapeInSourceSpace(ctx, shape, t.sourceWidth, t.sourceHeight);
    }
    if (state.activeShape) {
      drawShapeInSourceSpace(ctx, state.activeShape, t.sourceWidth, t.sourceHeight);
    }
    ctx.restore();

    // 2. Draw crop overlay & handles in viewport pixel coordinates (always crisp regardless of zoom/rotation)
    if (state.cropBox) {
      const boxRect = root.DeskLensGeometry.sourceNormBoxToViewportRect(state.cropBox, t);
      const left = boxRect.left * dpr;
      const top = boxRect.top * dpr;
      const bw = boxRect.width * dpr;
      const bh = boxRect.height * dpr;

      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
      ctx.fillRect(0, 0, w, top);
      ctx.fillRect(0, top + bh, w, h - (top + bh));
      ctx.fillRect(0, top, left, bh);
      ctx.fillRect(left + bw, top, w - (left + bw), bh);

      ctx.strokeStyle = '#1A6BFF';
      ctx.lineWidth = 2 * dpr;
      ctx.setLineDash([6 * dpr, 4 * dpr]);
      ctx.strokeRect(left, top, bw, bh);

      const handleRadius = 5.5 * dpr;
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = '#1A6BFF';
      ctx.lineWidth = 2 * dpr;
      ctx.setLineDash([]);

      const xc = left + bw / 2;
      const yc = top + bh / 2;
      const handlePoints = [
        { x: left, y: top },
        { x: xc, y: top },
        { x: left + bw, y: top },
        { x: left, y: yc },
        { x: left + bw, y: yc },
        { x: left, y: top + bh },
        { x: xc, y: top + bh },
        { x: left + bw, y: top + bh },
      ];

      for (const pt of handlePoints) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, handleRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // Composite annotations onto an export canvas covering sourceRect { sx, sy, sWidth, sHeight }
  function drawOnCapture(targetCtx, opts) {
    const liveShape = opts?.layer && state.activeShape;
    if (state.shapes.length === 0 && !liveShape) return;

    // Support both new unified opts object and legacy (targetCtx, w, h) signature
    let sw;
    let sh;
    let sx = 0;
    let sy = 0;
    let sWidth;
    let sHeight;

    if (typeof opts === 'object' && opts !== null) {
      sw = opts.sourceWidth;
      sh = opts.sourceHeight;
      sx = opts.sourceRect ? opts.sourceRect.sx : 0;
      sy = opts.sourceRect ? opts.sourceRect.sy : 0;
      sWidth = opts.sourceRect ? opts.sourceRect.sWidth : sw;
      sHeight = opts.sourceRect ? opts.sourceRect.sHeight : sh;
    } else {
      sw = arguments[1];
      sh = arguments[2];
      sWidth = sw;
      sHeight = sh;
    }

    // Keep erasing isolated from camera pixels. The video path reuses one transparent layer.
    const offscreen = opts?.layer || document.createElement('canvas');
    if (offscreen.width !== sWidth) offscreen.width = sWidth;
    if (offscreen.height !== sHeight) offscreen.height = sHeight;
    const offCtx = offscreen.getContext('2d');
    offCtx.clearRect(0, 0, sWidth, sHeight);

    offCtx.save();
    offCtx.translate(-sx, -sy);
    for (const shape of state.shapes) {
      drawShapeInSourceSpace(offCtx, shape, sw, sh);
    }
    if (liveShape) drawShapeInSourceSpace(offCtx, liveShape, sw, sh);
    offCtx.restore();

    targetCtx.drawImage(offscreen, 0, 0);
  }

  root.AnnotationHandler = {
    init,
    state,
    render,
    resizeCanvas,
    drawOnCapture,
    showCropToolbar,
    hideCropToolbar,
    clearCropSelection,
    selectTool,
    setCurrentColor,
    recordUsedColor,
    undo,
    clearAll,
    resetForSource,
    isTextEditing,
    hasActiveCrop,
    isGestureActive,
    cancelTextEdit,
    cancelActiveGesture,
  };
})(window);
