// app.js - DeskLens v1.1 orchestrator: modes, popovers, draggable toolbars, safe Esc & keyboard shortcuts
(function orchestrator(root) {
  let mode = 'normal';          // 'normal' | 'fullscreen' | 'clean'
  let cleanAnnotating = false;
  let openPopoverId = null;     // 'device' | 'quality' | 'history' | 'settings' | 'colorPicker' | null
  let cleanIdleTimer = null;

  const POPOVER_MAP = {
    record: () => UI.elements.recordPopover,
    device: () => UI.elements.devicePopover,
    quality: () => UI.elements.qualityPopover,
    history: () => UI.elements.historyPopover,
    settings: () => UI.elements.settingsPopover,
    colorPicker: () => UI.elements.colorPickerPopover,
    penWidth: () => UI.elements.penWidthPopover,
  };

  window.addEventListener('DOMContentLoaded', async () => {
    UI.log(UI.t('log.init'));

    try {
      if (root.AnnotationHandler) {
        root.AnnotationHandler.init();
      }

      if (root.RecentHandler) {
        root.RecentHandler.init();
      }

      root.RecordingHandler?.init();
      bindEvents();
      setupDraggableToolbar(UI.elements.leftToolbar, UI.elements.leftToolbarDragHandle);
      setupDraggableToolbar(UI.elements.fullscreenToolbar, UI.elements.fullscreenToolbarDragHandle, {
        centeredByDefault: true,
      });

      if (root.CameraHandler) {
        const firstScan = await root.CameraHandler.detectDevices();
        let deviceChangeTimer;
        navigator.mediaDevices?.addEventListener?.('devicechange', () => {
          clearTimeout(deviceChangeTimer);
          deviceChangeTimer = setTimeout(() => root.CameraHandler.detectDevices({ silent: true }), 300);
        });

        setTimeout(async () => {
          const secondScan = await root.CameraHandler.detectDevices({ silent: true });
          const prev = new Set(firstScan.deviceValues || []);
          const added = (secondScan.deviceValues || []).filter((v) => v && !prev.has(v));
          if (added.length > 0) {
            const addedLabels = (secondScan.deviceLabels || [])
              .filter((_, i) => !prev.has(secondScan.deviceValues[i]))
              .join(', ');
            UI.log(UI.t('log.rescanned', { labels: addedLabels }));
            UI.showToast(UI.t('toast.newCamera', { labels: addedLabels }), 'success');
          }
        }, 3000);

        setInterval(root.CameraHandler.checkQualityLoop, 1500);
      }

      if ('ResizeObserver' in window && UI.elements.stageViewport) {
        new ResizeObserver(() => {
          clampAllFloatingToolbars();
          if (root.AnnotationHandler) {
            root.AnnotationHandler.resizeCanvas();
          }
        }).observe(UI.elements.stageViewport);
      }

      UI.log(UI.t('log.started'));
    } catch (err) {
      UI.setStatus(UI.t('status.initFailed', { message: err.message }), 'error');
    }
  });

  function closePopovers() {
    Object.values(POPOVER_MAP).forEach((getter) => {
      const el = getter();
      if (el) el.hidden = true;
    });
    openPopoverId = null;
    root.RecentHandler?.closeCopyPathMenu?.();
    syncPopoverExpandedAttributes();
  }

  function syncPopoverExpandedAttributes() {
    UI.elements.recordOptions?.setAttribute('aria-expanded', String(openPopoverId === 'record'));
    UI.elements.penWidthButton?.setAttribute('aria-expanded', String(openPopoverId === 'penWidth'));
    UI.elements.penWidthButton?.classList.toggle('active', openPopoverId === 'penWidth');
    if (UI.elements.deviceSelectorBtn) {
      UI.elements.deviceSelectorBtn.setAttribute('aria-expanded', String(openPopoverId === 'device'));
    }
    if (UI.elements.qualityButton) {
      UI.elements.qualityButton.setAttribute('aria-expanded', String(openPopoverId === 'quality'));
    }
    if (UI.elements.fsQualityButton) {
      UI.elements.fsQualityButton.setAttribute('aria-expanded', String(openPopoverId === 'quality'));
    }
    if (UI.elements.historyButton) {
      UI.elements.historyButton.setAttribute('aria-expanded', String(openPopoverId === 'history'));
    }
    if (UI.elements.settingsButton) {
      UI.elements.settingsButton.setAttribute('aria-expanded', String(openPopoverId === 'settings'));
    }
    if (UI.elements.customColorButton) {
      UI.elements.customColorButton.setAttribute('aria-expanded', String(openPopoverId === 'colorPicker'));
    }
  }

  function positionColorPickerPopover() {
    const pop = UI.elements.colorPickerPopover;
    const tb = UI.elements.leftToolbar;
    const stage = UI.elements.stageViewport;
    if (!pop || !tb || !stage) return;

    const stageRect = stage.getBoundingClientRect();
    const tbRect = tb.getBoundingClientRect();
    const popW = pop.offsetWidth || 212;
    const popH = pop.offsetHeight || 228;

    let left = tbRect.right - stageRect.left + 10;
    if (left + popW > stageRect.width - 12) {
      left = tbRect.left - stageRect.left - popW - 10;
    }
    const top = tbRect.bottom - stageRect.top - popH;

    const clamped = root.DeskLensUiLogic.clampToolbarPosition({
      left,
      top,
      toolbarWidth: popW,
      toolbarHeight: popH,
      viewportWidth: stageRect.width,
      viewportHeight: stageRect.height,
      margin: 12,
    });
    pop.style.left = `${clamped.left}px`;
    pop.style.top = `${clamped.top}px`;
  }

  function positionPenWidthPopover() {
    const pop = UI.elements.penWidthPopover;
    const trigger = UI.elements.penWidthButton;
    const stage = UI.elements.stageViewport;
    if (!pop || !trigger || !stage) return;
    const stageRect = stage.getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    const width = pop.offsetWidth || 212;
    const height = pop.offsetHeight || 94;
    let left = rect.right - stageRect.left + 14;
    if (left + width > stageRect.width - 12) left = rect.left - stageRect.left - width - 14;
    const pos = root.DeskLensUiLogic.clampToolbarPosition({
      left, top: rect.top - stageRect.top + (rect.height - height) / 2,
      toolbarWidth: width, toolbarHeight: height,
      viewportWidth: stageRect.width, viewportHeight: stageRect.height, margin: 12,
    });
    pop.style.left = pos.left + 'px';
    pop.style.top = pos.top + 'px';
  }

  function positionRecordingOptions() {
    const pop = UI.elements.recordPopover;
    const rect = UI.elements.recordControls.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, rect.right - pop.offsetWidth / 2)) + 'px';
    pop.style.top = Math.max(8, rect.bottom + 8 + pop.offsetHeight <= innerHeight
      ? rect.bottom + 8 : rect.top - pop.offsetHeight - 8) + 'px';
  }

  function togglePopover(id) {
    if (openPopoverId === id) {
      closePopovers();
      return;
    }
    closePopovers();
    const el = POPOVER_MAP[id] && POPOVER_MAP[id]();
    if (!el) return;
    el.hidden = false;
    openPopoverId = id;
    if (id === 'record') {
      positionRecordingOptions();
      UI.elements.micToggle.focus();
    }
    if (id === 'colorPicker') {
      positionColorPickerPopover();
    }
    if (id === 'penWidth') {
      positionPenWidthPopover();
      document.getElementById('penWidth')?.focus();
    }
    if (id === 'history') {
      root.RecentHandler?.onHistoryOpen?.();
    }
    syncPopoverExpandedAttributes();
  }

  // Mode management (preserves annotations, quality, view transform, and crop selection!)
  function applyModeClasses() {
    document.body.dataset.mode = mode;
    // Move the same controls with the active toolbar. Encoding continues independently.
    const anchor = mode === 'fullscreen' ? UI.elements.fsSelectCopyButton
      : mode === 'clean' ? UI.elements.cleanCropButton : UI.elements.selectCopyButton;
    if (UI.elements.recordControls) anchor.after(UI.elements.recordControls);
    const captureAnchor = mode === 'clean' ? UI.elements.cleanCropButton : UI.elements.fsSelectCopyButton;
    if (UI.elements.fsCaptureButton) captureAnchor?.before(UI.elements.fsCaptureButton);
    document.body.classList.toggle('fullscreen-work-mode', mode === 'fullscreen');
    document.body.classList.toggle('clean-mode', mode === 'clean');
    document.body.classList.toggle('clean-annotating', mode === 'clean' && cleanAnnotating);

    if (UI.elements.fullscreenToolbar) {
      UI.elements.fullscreenToolbar.hidden = mode !== 'fullscreen';
    }
    if (UI.elements.cleanModeBar) {
      UI.elements.cleanModeBar.hidden = mode !== 'clean';
      if (mode === 'clean') {
        showCleanModeBarTemporarily();
      } else {
        clearTimeout(cleanIdleTimer);
        UI.elements.cleanModeBar.classList.remove('is-idle-hidden');
      }
    }
    if (UI.elements.cleanAnnotateButton) {
      UI.elements.cleanAnnotateButton.classList.toggle('active', mode === 'clean' && cleanAnnotating);
    }

    // Fullscreen work & clean/presentation both use full-bleed cover; normal uses contain
    if (root.CameraHandler) {
      root.CameraHandler.setViewMode(mode);
    }

    requestAnimationFrame(() => {
      clampAllFloatingToolbars();
      if (root.AnnotationHandler) {
        root.AnnotationHandler.resizeCanvas();
      }
    });
  }

  function setCleanMode(next) {
    const enter = Boolean(next);
    closePopovers();
    if (enter) {
      mode = 'clean';
      cleanAnnotating = false;
      applyModeClasses();
      UI.showToast(UI.t('toast.cleanModeOn'), 'success');
    } else {
      cleanAnnotating = false;
      mode = document.fullscreenElement ? 'fullscreen' : 'normal';
      applyModeClasses();
    }
  }

  function enterFullscreenWorkMode() {
    closePopovers();
    mode = 'fullscreen';
    cleanAnnotating = false;
    applyModeClasses();

    const target = document.documentElement || UI.elements.previewWrap;
    if (target && typeof target.requestFullscreen === 'function' && !document.fullscreenElement) {
      target.requestFullscreen().catch((err) => {
        // Still stay in fullscreen work layout even if browser blocks native fullscreen API
        UI.log(UI.t('toast.fullscreenFailed', { message: err.message }), 'warn');
      });
    }
  }

  function exitFullscreenWorkMode() {
    closePopovers();
    mode = 'normal';
    cleanAnnotating = false;
    applyModeClasses();

    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().catch(() => {});
    }
  }

  function showCleanModeBarTemporarily() {
    const bar = UI.elements.cleanModeBar;
    if (!bar || mode !== 'clean') return;
    bar.classList.remove('is-idle-hidden');
    clearTimeout(cleanIdleTimer);
    cleanIdleTimer = setTimeout(() => {
      if (mode !== 'clean') return;
      if (openPopoverId === 'record' || bar.matches(':hover') || bar.contains(document.activeElement)) return;
      bar.classList.add('is-idle-hidden');
    }, 2400);
  }

  // Draggable floating toolbars: ONLY drag handle initiates drag; always clamped inside viewport
  function setupDraggableToolbar(toolbarEl, handleEl, { centeredByDefault = false } = {}) {
    if (!toolbarEl || !handleEl) return;
    let dragging = false;
    let startClientX = 0;
    let startClientY = 0;
    let startLeft = 0;
    let startTop = 0;

    handleEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const stage = UI.elements.stageViewport;
      if (!stage) return;

      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      if (typeof handleEl.setPointerCapture === 'function') {
        try { handleEl.setPointerCapture(e.pointerId); } catch (_) {}
      }

      const stageRect = stage.getBoundingClientRect();
      const tbRect = toolbarEl.getBoundingClientRect();
      startLeft = tbRect.left - stageRect.left;
      startTop = tbRect.top - stageRect.top;
      startClientX = e.clientX;
      startClientY = e.clientY;

      if (centeredByDefault) {
        toolbarEl.classList.add('is-dragged');
        toolbarEl.style.bottom = 'auto';
      }
      toolbarEl.style.left = `${Math.round(startLeft)}px`;
      toolbarEl.style.top = `${Math.round(startTop)}px`;
      toolbarEl.dataset.positioned = 'true';
    });

    handleEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const stage = UI.elements.stageViewport;
      if (!stage) return;

      const dx = e.clientX - startClientX;
      const dy = e.clientY - startClientY;
      const clamped = root.DeskLensUiLogic.clampToolbarPosition({
        left: startLeft + dx,
        top: startTop + dy,
        toolbarWidth: toolbarEl.offsetWidth,
        toolbarHeight: toolbarEl.offsetHeight,
        viewportWidth: stage.clientWidth,
        viewportHeight: stage.clientHeight,
        margin: 12,
      });
      toolbarEl.style.left = `${clamped.left}px`;
      toolbarEl.style.top = `${clamped.top}px`;

      if (openPopoverId === 'colorPicker' && toolbarEl === UI.elements.leftToolbar) {
        positionColorPickerPopover();
      }
      if (openPopoverId === 'penWidth' && toolbarEl === UI.elements.leftToolbar) positionPenWidthPopover();
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      if (typeof handleEl.releasePointerCapture === 'function') {
        try { handleEl.releasePointerCapture(e.pointerId); } catch (_) {}
      }
    };
    handleEl.addEventListener('pointerup', endDrag);
    handleEl.addEventListener('pointercancel', endDrag);
  }

  function clampToolbarEl(toolbarEl) {
    if (!toolbarEl || toolbarEl.hidden) return;
    if (toolbarEl.dataset.positioned !== 'true') return;
    const stage = UI.elements.stageViewport;
    if (!stage) return;

    const currentLeft = parseFloat(toolbarEl.style.left) || 12;
    const currentTop = parseFloat(toolbarEl.style.top) || 12;
    const clamped = root.DeskLensUiLogic.clampToolbarPosition({
      left: currentLeft,
      top: currentTop,
      toolbarWidth: toolbarEl.offsetWidth,
      toolbarHeight: toolbarEl.offsetHeight,
      viewportWidth: stage.clientWidth,
      viewportHeight: stage.clientHeight,
      margin: 12,
    });
    toolbarEl.style.left = `${clamped.left}px`;
    toolbarEl.style.top = `${clamped.top}px`;
  }

  function clampAllFloatingToolbars() {
    clampToolbarEl(UI.elements.leftToolbar);
    clampToolbarEl(UI.elements.fullscreenToolbar);
    if (openPopoverId === 'record') positionRecordingOptions();
    if (openPopoverId === 'penWidth') positionPenWidthPopover();
    if (openPopoverId === 'colorPicker') {
      positionColorPickerPopover();
    }
  }

  function syncCollapseButtonSemantics() {
    if (!UI.elements.leftToolbar || !UI.elements.toolbarToggleBtn) return;
    const isCollapsed = UI.elements.leftToolbar.classList.contains('collapsed');
    UI.elements.toolbarToggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
    UI.elements.toolbarToggleBtn.title = isCollapsed
      ? UI.t('toolbar.toggleExpand')
      : UI.t('toolbar.toggleCollapse');
  }

  function bindEvents() {
    // Safe camera & native session cleanup on pagehide / refresh / tab close
    const handlePageUnload = () => {
      if (root.CameraHandler && typeof root.CameraHandler.stopForUnload === 'function') {
        root.CameraHandler.stopForUnload();
      }
    };
    window.addEventListener('pagehide', handlePageUnload);
    window.addEventListener('beforeunload', handlePageUnload);

    // Camera Start / Stop / Capture
    if (UI.elements.startCameraButton) {
      UI.elements.startCameraButton.addEventListener('click', async () => {
        if (root.CameraHandler && !UI.elements.startCameraButton.disabled) await root.CameraHandler.start();
      });
    }
    if (UI.elements.stopCameraButton) {
      UI.elements.stopCameraButton.addEventListener('click', async () => {
        if (root.CameraHandler) await root.CameraHandler.stop();
      });
    }

    const handleCaptureClick = async () => {
      if (root.CameraHandler) await root.CameraHandler.capture();
    };
    if (UI.elements.captureButton) UI.elements.captureButton.addEventListener('click', handleCaptureClick);
    if (UI.elements.fsCaptureButton) UI.elements.fsCaptureButton.addEventListener('click', handleCaptureClick);

    // Refresh devices (does NOT unnecessarily stop live camera unless user explicitly clicks stop)
    const handleRefreshDevices = async () => {
      if (!root.CameraHandler) return;
      await root.CameraHandler.detectDevices();
      if (!UI.elements.deviceSelect?.value) return;
      UI.showToast(UI.t('status.refreshOk'), 'success');
    };
    if (UI.elements.refreshDevicesButton) UI.elements.refreshDevicesButton.addEventListener('click', handleRefreshDevices);
    if (UI.elements.diagnosticsRefreshBtn) UI.elements.diagnosticsRefreshBtn.addEventListener('click', handleRefreshDevices);

    // Device & Resolution selects
    if (UI.elements.deviceSelect) {
      UI.elements.deviceSelect.addEventListener('change', async () => {
        if (!root.CameraHandler) return;
        if (!root.CameraHandler.selectSource()) return;
        if (root.CameraHandler.state.currentDeviceType || root.CameraHandler.state.connectionStatus === 'connecting') {
          UI.log(UI.t('log.deviceChanged'));
          await root.CameraHandler.start();
        } else {
          const selectedOpt = UI.elements.deviceSelect.selectedOptions?.[0];
          const isDisplay = selectedOpt?.dataset?.type === 'display'
            || selectedOpt?.value === root.CameraHandler.DISPLAY_OPTION_VALUE;
          UI.setStatus(UI.t(isDisplay ? 'status.displaySelected' : 'status.deviceSelected'), 'normal');
        }
      });
    }

    if (UI.elements.resolutionMode) {
      UI.elements.resolutionMode.addEventListener('change', async () => {
        if (root.CameraHandler && root.CameraHandler.state.currentDeviceType === 'webrtc') {
          UI.log(UI.t('log.resolutionChanged'));
          await root.CameraHandler.start();
        }
      });
    }

    // Popover triggers
    if (UI.elements.deviceSelectorBtn) {
      UI.elements.deviceSelectorBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (root.CameraHandler?.isSourceSwitchLocked?.()) {
          closePopovers();
          UI.showToast(UI.t('record.lockSource'), 'error');
          return;
        }
        togglePopover('device');
        if (openPopoverId === 'device') root.CameraHandler?.detectDevices({ silent: true });
      });
    }
    if (UI.elements.qualityButton) {
      UI.elements.qualityButton.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopover('quality');
      });
    }
    if (UI.elements.fsQualityButton) {
      UI.elements.fsQualityButton.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopover('quality');
      });
    }
    if (UI.elements.historyButton) {
      UI.elements.historyButton.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopover('history');
      });
    }
    if (UI.elements.settingsButton) {
      UI.elements.settingsButton.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopover('settings');
      });
    }
    if (UI.elements.customColorButton) {
      UI.elements.customColorButton.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopover('colorPicker');
      });
    }

    UI.elements.penWidthButton?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePopover('penWidth');
    });
    UI.elements.leftToolbar?.addEventListener('scroll', () => {
      if (openPopoverId === 'penWidth') positionPenWidthPopover();
    }, true);
    UI.elements.recordOptions?.addEventListener('click', () => togglePopover('record'));

    // Quality Reset (resets ONLY quality layer)
    if (UI.elements.qualityResetButton) {
      UI.elements.qualityResetButton.addEventListener('click', () => {
        if (root.CameraHandler) root.CameraHandler.resetQuality();
      });
    }

    // Outside click closes active popover
    document.addEventListener('pointerdown', (e) => {
      if (!openPopoverId) return;
      const pop = POPOVER_MAP[openPopoverId] && POPOVER_MAP[openPopoverId]();
      if (pop && pop.contains(e.target)) return;
      if (
        e.target.closest('#recordOptions')
        || e.target.closest('#deviceSelectorBtn')
        || e.target.closest('#qualityButton')
        || e.target.closest('#fsQualityButton')
        || e.target.closest('#historyButton')
        || e.target.closest('#settingsButton')
        || e.target.closest('#customColorButton')
        || e.target.closest('#penWidthButton')
      ) {
        return;
      }
      closePopovers();
    });

    // View controls (shared between normal bottom bar & fullscreen floating pill)
    const bindViewControl = (el, fn) => {
      if (el) el.addEventListener('click', fn);
    };
    bindViewControl(UI.elements.zoomOutButton, () => root.CameraHandler?.zoomOut());
    bindViewControl(UI.elements.fsZoomOutButton, () => root.CameraHandler?.zoomOut());
    bindViewControl(UI.elements.zoomInButton, () => root.CameraHandler?.zoomIn());
    bindViewControl(UI.elements.fsZoomInButton, () => root.CameraHandler?.zoomIn());
    bindViewControl(UI.elements.rotate90Button, () => root.CameraHandler?.rotate90());
    bindViewControl(UI.elements.fsRotate90Button, () => root.CameraHandler?.rotate90());
    bindViewControl(UI.elements.resetViewButton, () => root.CameraHandler?.resetView());
    bindViewControl(UI.elements.fsResetViewButton, () => root.CameraHandler?.resetView());

    // Left toolbar collapse/expand (unified semantics)
    if (UI.elements.toolbarToggleBtn && UI.elements.leftToolbar) {
      UI.elements.toolbarToggleBtn.addEventListener('click', () => {
        const isCollapsed = UI.elements.leftToolbar.classList.toggle('collapsed');
        if (isCollapsed && (openPopoverId === 'penWidth' || openPopoverId === 'colorPicker')) closePopovers();
        syncCollapseButtonSemantics();
        clampAllFloatingToolbars();
        UI.log(isCollapsed ? UI.t('log.leftCollapsed') : UI.t('log.leftExpanded'));
      });
    }

    // Fullscreen work mode toggle
    if (UI.elements.fullscreenToggleBtn) {
      UI.elements.fullscreenToggleBtn.addEventListener('click', () => {
        if (mode === 'fullscreen') exitFullscreenWorkMode();
        else enterFullscreenWorkMode();
      });
    }
    if (UI.elements.fsExitFullscreenButton) {
      UI.elements.fsExitFullscreenButton.addEventListener('click', exitFullscreenWorkMode);
    }

    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && mode === 'fullscreen') {
        mode = 'normal';
        applyModeClasses();
      } else if (root.AnnotationHandler) {
        requestAnimationFrame(() => root.AnnotationHandler.resizeCanvas());
      }
    });

    // Presentation / clean mode controls
    if (UI.elements.cleanModeButton) {
      UI.elements.cleanModeButton.addEventListener('click', () => setCleanMode(mode !== 'clean'));
    }
    if (UI.elements.cleanExitButton) {
      UI.elements.cleanExitButton.addEventListener('click', () => setCleanMode(false));
    }
    if (UI.elements.cleanAnnotateButton) {
      UI.elements.cleanAnnotateButton.addEventListener('click', () => {
        cleanAnnotating = !cleanAnnotating;
        if (!cleanAnnotating) closePopovers();
        applyModeClasses();
        if (cleanAnnotating && root.AnnotationHandler && !root.AnnotationHandler.state.currentTool) {
          root.AnnotationHandler.selectTool('pen', { toggle: false });
        }
      });
    }
    if (UI.elements.cleanCropButton) {
      UI.elements.cleanCropButton.addEventListener('click', () => {
        showCleanModeBarTemporarily();
      });
    }

    // Clean mode transient bar reveal on bottom pointer approach or focus
    document.addEventListener('pointermove', (e) => {
      if (mode !== 'clean') return;
      if (window.innerHeight - e.clientY <= 110) {
        showCleanModeBarTemporarily();
      }
    });
    if (UI.elements.cleanModeBar) {
      UI.elements.cleanModeBar.addEventListener('focusin', showCleanModeBarTemporarily);
      UI.elements.cleanModeBar.addEventListener('pointerenter', () => clearTimeout(cleanIdleTimer));
      UI.elements.cleanModeBar.addEventListener('pointerleave', showCleanModeBarTemporarily);
    }

    // Language switcher inside Settings (does NOT stop camera or re-scan devices!)
    if (root.I18n) {
      if (UI.elements.langEnBtn) {
        UI.elements.langEnBtn.addEventListener('click', () => root.I18n.setLanguage('en'));
      }
      if (UI.elements.langZhBtn) {
        UI.elements.langZhBtn.addEventListener('click', () => root.I18n.setLanguage('zh'));
      }
      root.I18n.onChange(() => {
        syncCollapseButtonSemantics();
        if (root.CameraHandler) {
          root.CameraHandler.refreshLocalizedUi();
        }
        if (root.RecentHandler && typeof root.RecentHandler.refreshLocalizedUi === 'function') {
          root.RecentHandler.refreshLocalizedUi();
        }
      });
    }

    // Cancel active edits before leaving presentation or fullscreen.
    document.addEventListener('keydown', (e) => {
      // Recall presentation bottom bar on keyboard navigation in clean mode
      if (mode === 'clean' && (e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        showCleanModeBarTemporarily();
      }

      if (root.DeskLensUiLogic.isTypingTarget(e.target)) return;

      const keyAction = root.DeskLensUiLogic.resolveCleanModeKey(e, {
        textEditing: root.AnnotationHandler ? root.AnnotationHandler.isTextEditing() : false,
        openPopover: openPopoverId,
        hasActiveCrop: root.AnnotationHandler ? root.AnnotationHandler.hasActiveCrop() : false,
        isDrawing: root.AnnotationHandler ? root.AnnotationHandler.isGestureActive() : false,
        isPanning: root.AnnotationHandler ? Boolean(root.AnnotationHandler.state.isPanning) : false,
        cleanMode: mode === 'clean',
        fullscreenMode: mode === 'fullscreen',
      });

      if (keyAction) {
        e.preventDefault();
        if (keyAction === 'cancel-text-edit') {
          root.AnnotationHandler?.cancelTextEdit();
        } else if (keyAction === 'close-popover') {
          if (openPopoverId === 'record') UI.elements.recordOptions.focus();
          if (openPopoverId === 'penWidth') UI.elements.penWidthButton?.focus();
          closePopovers();
        } else if (keyAction === 'cancel-crop') {
          root.AnnotationHandler?.clearCropSelection();
          UI.log(UI.t('log.cropCancelled'));
        } else if (keyAction === 'cancel-gesture') {
          root.AnnotationHandler?.cancelActiveGesture();
        } else if (keyAction === 'enter-clean') {
          setCleanMode(true);
        } else if (keyAction === 'exit-clean') {
          setCleanMode(false);
        } else if (keyAction === 'exit-fullscreen') {
          exitFullscreenWorkMode();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (UI.elements.captureButton && !UI.elements.captureButton.disabled) {
          root.CameraHandler?.capture();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        root.AnnotationHandler?.undo();
      }
    });
  }

  root.DeskLensApp = {
    getMode: () => mode,
    isCleanAnnotating: () => cleanAnnotating,
    getOpenPopover: () => openPopoverId,
    setCleanMode,
    enterFullscreenWorkMode,
    exitFullscreenWorkMode,
    togglePopover,
    closePopovers,
    clampAllFloatingToolbars,
  };
})(window);
