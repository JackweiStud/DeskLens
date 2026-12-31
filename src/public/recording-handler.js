// One recording owns only its canvas and explicitly requested microphone tracks.
(function exposeRecordingHandler(root) {
  const MAX_PENDING = 8 * 1024 * 1024;
  const FPS = 20;
  const SLICE_MS = 1000;
  const MAX_WAIT_MS = 15000;
  let current = null;
  let microphone = false;

  function live() {
    const camera = root.CameraHandler.state;
    return camera.connectionStatus === 'live' && camera.firstFrameReady;
  }

  function render() {
    const el = UI.elements;
    if (!el.recordButton) return;
    const phase = current?.phase || 'idle';
    const label = UI.t('record.' + phase);
    const changed = el.recordControls.dataset.phase !== phase;
    el.recordControls.dataset.phase = phase;
    el.recordButton.disabled = phase === 'saving' || (!current && !live());
    el.recordButton.title = label;
    el.recordButton.setAttribute('aria-label', label);
    el.recordLabel.textContent = label;
    el.recordOptions.hidden = Boolean(current);
    el.recordTime.hidden = phase !== 'recording';
    if (phase === 'recording') el.recordMic.removeAttribute('hidden');
    else el.recordMic.setAttribute('hidden', '');
    const micState = UI.t(microphone ? 'record.on' : 'record.off');
    el.recordMic.setAttribute('aria-label', UI.t('record.mic') + ' · ' + micState);
    el.recordMic.classList.toggle('muted', !microphone);
    el.micToggle.setAttribute('aria-checked', String(microphone));
    el.micStatus.textContent = micState;
    const active = Boolean(current);
    document.body.classList.toggle('is-recording', active);
    if (el.deviceSelect) el.deviceSelect.disabled = active;
    if (el.deviceSelectorBtn) {
      el.deviceSelectorBtn.classList?.toggle('is-locked', active);
      el.deviceSelectorBtn.setAttribute?.('aria-disabled', String(active));
    }
    if (changed) root.DeskLensApp.clampAllFloatingToolbars();
    if (phase === 'recording') {
      el.recordTime.textContent = root.DeskLensUiLogic.formatDuration(performance.now() - current.started);
    }
  }

  function init() {
    const el = UI.elements;
    el.recordButton.addEventListener('click', () => {
      root.DeskLensApp.closePopovers();
      if (current) stop();
      else start(microphone);
    });
    el.micToggle.addEventListener('click', () => {
      if (!current) microphone = !microphone;
      render();
    });
    root.addEventListener('desklens:camera-state', render);
    root.I18n.onChange(render);
    render();
  }

  async function post(route, body, binary = false) {
    const response = await fetch('/api/recordings/' + route, {
      method: 'POST', signal: AbortSignal.timeout(MAX_WAIT_MS),
      headers: { 'content-type': binary ? 'application/octet-stream' : 'application/json' },
      body: binary ? body : JSON.stringify(body),
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  }

  function release(s) {
    clearInterval(s.timer);
    for (const track of s.tracks) {
      track.onended = null;
      track.stop();
    }
    s.tracks.clear();
  }

  function fail(s, key = 'record.failed', err) {
    if (s !== current) return;
    current = null;
    microphone = false;
    clearTimeout(s.stopTimer);
    if (s.recorder) {
      s.recorder.onstop = s.recorder.onerror = s.recorder.ondataavailable = null;
      if (s.recorder.state === 'recording') {
        try { s.recorder.stop(); } catch (_) { /* Still release every owned track. */ }
      }
    }
    release(s);
    s.queue.length = 0;
    if (s.id) post(s.id + '/abort', {}).catch(() => {});
    if (key) {
      UI.log(UI.t(key) + (err ? ' ' + err.message : ''), 'error');
      UI.showToast(UI.t(key), 'error');
    }
    render();
  }

  async function drain(s) {
    if (s.writing || s !== current) return;
    s.writing = true;
    try {
      while (s.queue.length) {
        const ack = await post(s.id + '/chunk/' + s.chunks, s.queue[0], true);
        if (s !== current) return;
        if (ack.next !== s.chunks + 1) throw new Error('Invalid chunk acknowledgement');
        const size = s.queue.shift().size;
        s.pending -= size;
        s.bytes += size;
        s.chunks++;
      }
      // MediaRecorder fires its last dataavailable before stop, including when a write is pending.
      if (!s.ended) return;
      if (!s.chunks) throw new Error('No recording data');
      const result = await post(s.id + '/finish', {
        chunks: s.chunks, bytes: s.bytes, durationMs: s.durationMs,
        thumbnail: root.CameraHandler.thumbnail(s.frame.canvas),
      });
      if (s !== current) return;
      if (!result.imagePath) throw new Error('Missing recording path');
      current = null;
      microphone = false;
      render();
      if (result.currentFolder === false) {
        UI.showToast(UI.t('record.previousFolder'), 'success');
      } else {
        root.RecentHandler.addRecentCapture(result);
        UI.showToast(UI.t('record.saved') + ' · ' + root.DeskLensUiLogic.formatDuration(s.durationMs), 'success', {
          actionLabel: UI.t('record.open'),
          onAction: () => root.RecentHandler.openFileNatively(result.imagePath),
        });
      }
    } catch (err) {
      fail(s, 'record.failed', err);
    } finally {
      s.writing = false;
    }
  }

  function enqueue(s, data) {
    if (s !== current || !data.size) return;
    // The first blob stays charged until its ACK. Bound tiny delayed chunks as well as bytes.
    if (s.pending + data.size > MAX_PENDING || s.queue.length >= MAX_WAIT_MS / SLICE_MS) {
      return fail(s, 'record.overflow');
    }
    s.pending += data.size;
    s.queue.push(data);
    drain(s);
  }

  function tick(s) {
    if (s !== current || s.phase !== 'recording') return;
    const camera = root.CameraHandler.state;
    const now = performance.now();
    if (!live() || camera.sessionGeneration !== s.generation) return fail(s);
    if (camera.currentDeviceType === 'native' || camera.currentDeviceType === 'webrtc') {
      const frame = camera.currentDeviceType === 'native' ? camera.nativeFrameSeq : UI.elements.preview.currentTime;
      if (frame !== s.lastSeq) s.lastFrame = now;
      s.lastSeq = frame;
      if (now - s.lastFrame > 5000) return fail(s);
    }
    if (now - s.lastData > MAX_WAIT_MS) return fail(s, 'record.overflow');
    try {
      s.frame.draw();
      const second = Math.floor((now - s.started) / 1000);
      if (second !== s.second) {
        s.second = second;
        render();
      }
    } catch (err) {
      fail(s, 'record.failed', err);
    }
  }

  async function start(withMic = false) {
    if (current || !live()) return;
    microphone = withMic;
    const camera = root.CameraHandler.state;
    const s = {
      phase: 'starting', tracks: new Set(), generation: camera.sessionGeneration,
      queue: [], pending: 0, bytes: 0, chunks: 0,
    };
    current = s;
    render();
    try {
      const types = [withMic ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8', 'video/webm'];
      const mimeType = types.find(type => root.MediaRecorder?.isTypeSupported?.(type));
      if (!mimeType || !root.AbortSignal?.timeout
          || (root.HTMLCanvasElement && !root.HTMLCanvasElement.prototype.captureStream)) {
        return fail(s, 'record.unsupported');
      }
      let audio;
      if (withMic) {
        try {
          const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          if (s !== current) return mic.getTracks().forEach(track => track.stop());
          mic.getTracks().forEach(track => s.tracks.add(track));
          [audio] = mic.getAudioTracks();
          if (!audio || audio.readyState !== 'live') throw new Error('No microphone track');
        } catch (err) {
          return fail(s, 'record.denied', err);
        }
      }
      s.frame = root.CameraHandler.createRecordingFrame();
      const { canvas } = s.frame;
      if (!canvas.captureStream) return fail(s, 'record.unsupported');
      s.frame.draw();
      const stream = canvas.captureStream(FPS);
      stream.getTracks().forEach(track => s.tracks.add(track));
      if (audio) stream.addTrack(audio);
      for (const track of s.tracks) track.onended = () => fail(s);
      const recorderOptions = { mimeType };
      if (camera.currentDeviceType === 'display') {
        // Keep spatial detail at the existing frame rate, scaling the encoder budget
        // with the actual recording canvas, not the CSS viewport. The encoder itself
        // still controls instantaneous bitrate; preserve the bounded write queue.
        recorderOptions.videoBitsPerSecond = Math.round(Math.min(12000000,
          Math.max(1000000, canvas.width * canvas.height * FPS * 0.05)));
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack && 'contentHint' in videoTrack) videoTrack.contentHint = 'text';
      }
      const recorder = s.recorder = new root.MediaRecorder(stream, recorderOptions);
      const startPayload = {
        width: canvas.width,
        height: canvas.height,
        deviceLabel: typeof root.CameraHandler.getMetadataDeviceLabel === 'function'
          ? root.CameraHandler.getMetadataDeviceLabel()
          : camera.currentDeviceLabel,
        microphone: withMic,
      };
      if (camera.currentDeviceType === 'display') {
        startPayload.sourceType = 'display';
        startPayload.displaySurface = camera.displaySurface || 'unknown';
      }
      const { id } = await post('start', startPayload);
      if (!id) throw new Error('Missing recording session');
      if (s !== current) return post(id + '/abort', {}).catch(() => {});
      s.id = id;
      if (!live() || camera.sessionGeneration !== s.generation) return fail(s);
      recorder.ondataavailable = event => {
        if (event.data.size) s.lastData = performance.now();
        enqueue(s, event.data);
      };
      recorder.onerror = event => fail(s, 'record.failed', event.error);
      recorder.onstop = () => {
        if (s.phase !== 'saving') return fail(s);
        clearTimeout(s.stopTimer);
        s.ended = true;
        drain(s);
      };
      s.started = s.lastFrame = s.lastData = performance.now();
      recorder.start(SLICE_MS);
      s.phase = 'recording';
      s.timer = setInterval(() => tick(s), 1000 / FPS);
      tick(s);
    } catch (err) {
      fail(s, 'record.failed', err);
    }
  }

  function stop() {
    const s = current;
    if (!s || s.phase === 'saving') return;
    if (s.phase === 'starting') return fail(s, null);
    s.durationMs = Math.max(1, Math.round(performance.now() - s.started));
    s.phase = 'saving';
    try {
      s.stopTimer = setTimeout(() => fail(s), 10000);
      s.recorder.stop();
      release(s);
      render();
    } catch (err) {
      fail(s, 'record.failed', err);
    }
  }

  function interrupt() {
    if (current && current.phase !== 'saving') fail(current);
  }

  function isActive() {
    return Boolean(current);
  }

  root.RecordingHandler = { init, start, stop, interrupt, isActive };
})(window);
