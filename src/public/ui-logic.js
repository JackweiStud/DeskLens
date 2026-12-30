// ui-logic.js - Pure UI state, safe Esc precedence, MRU colors, tool exclusivity, and toolbar bounds
(function exposeUiLogic(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.DeskLensUiLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createUiLogic() {
  const DEFAULT_MRU_COLORS = ['#111111', '#E11D48', '#15803D'];
  const VALID_TOOLS = ['pen', 'rect', 'circle', 'eraser', 'text', 'crop', 'pan'];

  function isTypingTarget(target) {
    // The pen slider owns its arrow keys, but presentation and capture shortcuts still apply.
    if (!target || target.id === 'penWidth' || typeof target.matches !== 'function') return false;
    return target.matches('input, select, textarea, [contenteditable="true"]');
  }

  function normalizeHexColor(color) {
    if (typeof color !== 'string') return null;
    const trimmed = color.trim();
    const shortMatch = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
    if (shortMatch) {
      const [r, g, b] = shortMatch[1].split('');
      return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
    }
    const fullMatch = /^#([0-9a-fA-F]{6})$/.exec(trimmed);
    if (fullMatch) {
      return `#${fullMatch[1].toUpperCase()}`;
    }
    return null;
  }

  // Record actual annotation usage of a color: deduplicate & move to front, keep 3
  function recordColorUsage(mruList, usedColor, maxCount = 3) {
    const normalized = normalizeHexColor(usedColor);
    const base = Array.isArray(mruList) && mruList.length > 0
      ? mruList.map(normalizeHexColor).filter(Boolean)
      : DEFAULT_MRU_COLORS.slice();
    if (!normalized) return base.slice(0, maxCount);

    const next = [normalized, ...base.filter((c) => c !== normalized)];
    return next.slice(0, maxCount);
  }

  // Mutually exclusive tool selection; clicking active tool again deselects it (unless forceSelect)
  function selectActiveTool(currentTool, requestedTool, { toggle = true } = {}) {
    if (requestedTool === null) return null;
    if (!VALID_TOOLS.includes(requestedTool)) return currentTool ?? null;
    if (toggle && currentTool === requestedTool) return null;
    return requestedTool;
  }

  // Escape cancels the active operation before leaving a mode.
  function resolveEscapeAction({
    textEditing = false,
    openPopover = null,
    hasActiveCrop = false,
    isDrawing = false,
    isPanning = false,
    cleanMode = false,
    fullscreenMode = false,
  } = {}) {
    if (textEditing) return 'cancel-text-edit';
    if (openPopover) return 'close-popover';
    if (hasActiveCrop) return 'cancel-crop';
    if (isDrawing || isPanning) return 'cancel-gesture';
    if (cleanMode) return 'exit-clean';
    if (fullscreenMode) return 'exit-fullscreen';
    return 'none';
  }

  function resolveCleanModeKey(event, state = {}) {
    if (!event || isTypingTarget(event.target)) return null;
    if (event.key === 'Escape') {
      const escAction = resolveEscapeAction(state);
      return escAction === 'none' ? null : escAction;
    }
    if ((event.key === 'p' || event.key === 'P') && !event.metaKey && !event.ctrlKey && !event.altKey) {
      return state.cleanMode ? 'exit-clean' : 'enter-clean';
    }
    return null;
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms)) return '--:--';
    const seconds = Math.floor(ms / 1000);
    const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
    if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
    return parts.map(n => String(n).padStart(2, '0')).join(':');
  }

  function nextCleanModeState(current, action) {
    if (action === 'enter-clean') return true;
    if (action === 'exit-clean') return false;
    if (action === 'toggle') return !current;
    return Boolean(current);
  }

  // Clamp a floating toolbar rectangle into the visible safe area of its container
  function clampToolbarPosition({
    left,
    top,
    toolbarWidth,
    toolbarHeight,
    viewportWidth,
    viewportHeight,
    margin = 12,
  }) {
    const safeMargin = Math.max(0, Number(margin) || 0);
    const maxLeft = Math.max(safeMargin, viewportWidth - toolbarWidth - safeMargin);
    const maxTop = Math.max(safeMargin, viewportHeight - toolbarHeight - safeMargin);
    return {
      left: Math.min(maxLeft, Math.max(safeMargin, Math.round(left))),
      top: Math.min(maxTop, Math.max(safeMargin, Math.round(top))),
    };
  }

  // Compute which software quality keys should be active without duplicating hardware capabilities.
  // Software view zoom is independent from quality adjustments.
  function computeQualityControlSplit(hardwareCapabilities = null) {
    const hwNumericKeys = ['zoom', 'brightness', 'contrast', 'saturation', 'sharpness', 'exposureCompensation', 'focusDistance', 'colorTemperature'];
    const hwEnumKeys = ['focusMode', 'exposureMode', 'whiteBalanceMode'];
    const swQualityKeys = ['brightness', 'contrast', 'saturation'];

    const supportedHardwareNumeric = [];
    const supportedHardwareEnum = [];

    if (hardwareCapabilities && typeof hardwareCapabilities === 'object') {
      for (const key of hwNumericKeys) {
        const cap = hardwareCapabilities[key];
        if (cap && typeof cap.min === 'number' && typeof cap.max === 'number' && cap.min !== cap.max) {
          supportedHardwareNumeric.push(key);
        }
      }
      for (const key of hwEnumKeys) {
        const opts = hardwareCapabilities[key];
        if (Array.isArray(opts) && opts.length > 0) {
          supportedHardwareEnum.push(key);
        }
      }
    }

    const hwSet = new Set(supportedHardwareNumeric);
    const softwareQualityKeys = swQualityKeys.filter((k) => !hwSet.has(k));

    return {
      hardwareNumericKeys: supportedHardwareNumeric,
      hardwareEnumKeys: supportedHardwareEnum,
      softwareQualityKeys,
    };
  }

  return {
    DEFAULT_MRU_COLORS,
    VALID_TOOLS,
    isTypingTarget,
    normalizeHexColor,
    recordColorUsage,
    selectActiveTool,
    resolveEscapeAction,
    resolveCleanModeKey,
    formatDuration,
    nextCleanModeState,
    clampToolbarPosition,
    computeQualityControlSplit,
  };
});
