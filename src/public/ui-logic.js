(function exposeUiLogic(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.DeskLensUiLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createUiLogic() {
  function isTypingTarget(target) {
    if (!target || typeof target.matches !== 'function') return false;
    return target.matches('input, select, textarea');
  }

  function resolveCleanModeKey(event, { cleanMode } = {}) {
    if (!event || isTypingTarget(event.target)) return null;
    if (event.key === 'Escape' && cleanMode) return 'exit-clean';
    if ((event.key === 'p' || event.key === 'P') && !event.metaKey && !event.ctrlKey && !event.altKey) {
      return cleanMode ? 'exit-clean' : 'enter-clean';
    }
    return null;
  }

  function nextCleanModeState(current, action) {
    if (action === 'enter-clean') return true;
    if (action === 'exit-clean') return false;
    if (action === 'toggle') return !current;
    return Boolean(current);
  }

  return {
    isTypingTarget,
    resolveCleanModeKey,
    nextCleanModeState,
  };
});
