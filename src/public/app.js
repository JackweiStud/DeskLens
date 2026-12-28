// app.js - DeskLens orchestrator
(function orchestrator() {
  let cleanMode = false;

  window.addEventListener('DOMContentLoaded', async () => {
    UI.log(UI.t('log.init'));

    try {
      if (window.AnnotationHandler) {
        window.AnnotationHandler.init();
      }

      if (window.RecentHandler) {
        window.RecentHandler.init();
      }

      if (window.CameraHandler) {
        const firstScan = await window.CameraHandler.detectDevices();
        UI.setStatus(UI.t('status.ready'), 'normal');

        setTimeout(async () => {
          const secondScan = await window.CameraHandler.detectDevices({ silent: true });
          const prev = new Set(firstScan.deviceValues || []);
          const added = (secondScan.deviceValues || []).filter(v => !prev.has(v));
          if (added.length > 0) {
            const addedLabels = (secondScan.deviceLabels || [])
              .filter((_, i) => !prev.has(secondScan.deviceValues[i]))
              .join(', ');
            UI.log(UI.t('log.rescanned', { labels: addedLabels }));
            UI.showToast(UI.t('toast.newCamera', { labels: addedLabels }), 'success');
          }
        }, 3000);
      }

      bindEvents();

      if (window.CameraHandler) {
        setInterval(window.CameraHandler.checkQualityLoop, 1500);
      }

      UI.log(UI.t('log.started'));
    } catch (err) {
      UI.setStatus(UI.t('status.initFailed', { message: err.message }), 'error');
    }
  });

  function setCleanMode(next) {
    cleanMode = Boolean(next);
    document.body.classList.toggle('clean-mode', cleanMode);
    if (UI.elements.cleanModeBar) UI.elements.cleanModeBar.hidden = !cleanMode;
    if (window.AnnotationHandler) {
      requestAnimationFrame(() => window.AnnotationHandler.resizeCanvas());
    }
    if (cleanMode) UI.showToast(UI.t('toast.cleanModeOn'), 'success');
  }

  function bindEvents() {
    UI.elements.startCameraButton.addEventListener('click', async () => {
      if (window.CameraHandler) {
        await window.CameraHandler.start();
      }
    });

    UI.elements.stopCameraButton.addEventListener('click', async () => {
      if (window.CameraHandler) {
        await window.CameraHandler.stop();
      }
    });

    UI.elements.captureButton.addEventListener('click', async () => {
      if (window.CameraHandler) {
        await window.CameraHandler.capture();
      }
    });

    UI.elements.refreshDevicesButton.addEventListener('click', async () => {
      if (window.CameraHandler) {
        await window.CameraHandler.stop();
        await window.CameraHandler.detectDevices();
        UI.setStatus(UI.t('status.refreshOk'), 'ok');
      }
    });

    UI.elements.resolutionMode.addEventListener('change', async () => {
      if (window.CameraHandler && window.CameraHandler.state.currentDeviceType === 'webrtc') {
        UI.log(UI.t('log.resolutionChanged'));
        await window.CameraHandler.start();
      }
    });

    UI.elements.deviceSelect.addEventListener('change', async () => {
      if (!window.CameraHandler) return;

      window.CameraHandler.updateResolutionSelectState();

      if (window.CameraHandler.state.currentDeviceType) {
        UI.log(UI.t('log.deviceChanged'));
        await window.CameraHandler.start();
      } else {
        UI.setStatus(UI.t('status.deviceSelected'), 'normal');
      }
    });

    if (UI.elements.a4GuideMode && UI.elements.a4Guide) {
      UI.elements.a4GuideMode.addEventListener('change', () => {
        const mode = UI.elements.a4GuideMode.value;
        UI.elements.a4Guide.classList.remove('a4-portrait', 'a4-landscape', 'a4-off');
        if (mode === 'portrait') {
          UI.elements.a4Guide.classList.add('a4-portrait');
        } else if (mode === 'landscape') {
          UI.elements.a4Guide.classList.add('a4-landscape');
        } else if (mode === 'off') {
          UI.elements.a4Guide.classList.add('a4-off');
        }
        UI.log(UI.t('log.a4Changed', { mode }));
      });
    }

    if (UI.elements.rotate90Button) {
      UI.elements.rotate90Button.addEventListener('click', () => {
        if (window.CameraHandler) window.CameraHandler.rotate90();
      });
    }
    if (UI.elements.resetRotationButton) {
      UI.elements.resetRotationButton.addEventListener('click', () => {
        if (window.CameraHandler) window.CameraHandler.resetRotation();
      });
    }

    if (UI.elements.toolbarToggleBtn && UI.elements.leftToolbar) {
      UI.elements.toolbarToggleBtn.addEventListener('click', () => {
        const isCollapsed = UI.elements.leftToolbar.classList.toggle('collapsed');
        UI.log(isCollapsed ? UI.t('log.leftCollapsed') : UI.t('log.leftExpanded'));
      });
    }

    if (UI.elements.rightToolbarToggleBtn && UI.elements.rightToolbar) {
      UI.elements.rightToolbarToggleBtn.addEventListener('click', () => {
        const isCollapsed = UI.elements.rightToolbar.classList.toggle('collapsed');
        UI.log(isCollapsed ? UI.t('log.rightCollapsed') : UI.t('log.rightExpanded'));
      });
    }

    if (UI.elements.fullscreenToggleBtn) {
      UI.elements.fullscreenToggleBtn.addEventListener('click', () => {
        const container = UI.elements.previewWrap;
        if (!container) return;
        if (!document.fullscreenElement) {
          container.requestFullscreen().catch(err => {
            UI.log(UI.t('toast.fullscreenFailed', { message: err.message }), 'error');
            UI.showToast(UI.t('toast.fullscreenFailed', { message: err.message }), 'error');
          });
        } else {
          document.exitFullscreen();
        }
      });
    }

    document.addEventListener('fullscreenchange', () => {
      if (window.AnnotationHandler) {
        requestAnimationFrame(() => window.AnnotationHandler.resizeCanvas());
      }
    });

    if (UI.elements.cameraControlsToggle && UI.elements.cameraControls) {
      UI.elements.cameraControlsToggle.addEventListener('click', () => {
        const isCollapsed = UI.elements.cameraControls.classList.toggle('collapsed');
        UI.elements.cameraControlsToggle.classList.toggle('active', !isCollapsed);
      });
    }

    if (UI.elements.recentCapturesToggle && UI.elements.recentCapturesBody) {
      UI.elements.recentCapturesToggle.addEventListener('click', () => {
        const isCollapsed = UI.elements.recentCapturesBody.classList.toggle('collapsed');
        UI.elements.recentCapturesToggle.classList.toggle('active', !isCollapsed);
      });
    }

    if (UI.elements.langToggle && window.I18n) {
      UI.elements.langToggle.addEventListener('click', () => {
        window.I18n.toggleLanguage();
      });
      window.I18n.onChange(() => {
        if (window.CameraHandler) {
          window.CameraHandler.detectDevices({ silent: true });
          window.CameraHandler.refreshLocalizedUi();
        }
        if (window.RecentHandler && typeof window.RecentHandler.refreshLocalizedUi === 'function') {
          window.RecentHandler.refreshLocalizedUi();
        }
      });
    }

    if (UI.elements.cleanModeButton) {
      UI.elements.cleanModeButton.addEventListener('click', () => {
        setCleanMode(!cleanMode);
      });
    }
    if (UI.elements.cleanExitButton) {
      UI.elements.cleanExitButton.addEventListener('click', () => setCleanMode(false));
    }
    if (UI.elements.cleanAnnotateButton) {
      UI.elements.cleanAnnotateButton.addEventListener('click', () => {
        if (window.AnnotationHandler) window.AnnotationHandler.selectTool('pen');
      });
    }
    if (UI.elements.cleanCropButton) {
      UI.elements.cleanCropButton.addEventListener('click', () => {
        if (window.AnnotationHandler) window.AnnotationHandler.selectTool('crop');
      });
    }

    const recentPanelEl = document.querySelector('.recent-panel');
    const centerWorkspaceEl = document.querySelector('.center-workspace');
    if (centerWorkspaceEl && recentPanelEl && 'ResizeObserver' in window) {
      const syncHeight = () => {
        if (document.fullscreenElement === UI.elements.previewWrap) return;
        if (document.body.classList.contains('clean-mode')) return;
        recentPanelEl.style.height = centerWorkspaceEl.offsetHeight + 'px';
      };
      new ResizeObserver(syncHeight).observe(centerWorkspaceEl);
      syncHeight();
    }

    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, select, textarea')) return;

      const cleanAction = window.DeskLensUiLogic
        ? window.DeskLensUiLogic.resolveCleanModeKey(e, { cleanMode })
        : null;
      if (cleanAction === 'enter-clean') {
        e.preventDefault();
        setCleanMode(true);
        return;
      }
      if (cleanAction === 'exit-clean') {
        e.preventDefault();
        setCleanMode(false);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (!UI.elements.captureButton.disabled) {
          UI.elements.captureButton.click();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'z') {
        e.preventDefault();
        UI.elements.undoButton.click();
        return;
      }
      if (e.key === 'Escape') {
        UI.elements.clearAnnotationsButton.click();
      }
    });
  }
})();
