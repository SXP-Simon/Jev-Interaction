// The camera owns its video track independently of the call's microphone and audio socket.
window.JevCamera = class {
  constructor(video, update) {
    this.video = video;
    this.update = update;
    this.active = null;
  }

  async start() {
    if (this.active) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.Worker || !window.OffscreenCanvas || !window.createImageBitmap) {
      this.update('unsupported');
      return;
    }
    const run = this.active = { busy: false, requests: 0, speech: {} };
    this.update('starting');
    const fail = () => { if (this.active === run) this.stop('failed'); };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } }, audio: false,
      });
      if (this.active !== run) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      run.stream = stream;
      const track = stream.getVideoTracks()[0];
      track.onended = fail;
      this.video.srcObject = stream;
      await this.video.play();
      if (this.active !== run) return;
      const worker = run.worker = new Worker('vision-worker.js');
      worker.onerror = worker.onmessageerror = fail;
      worker.onmessage = ({ data }) => {
        if (this.active !== run) return;
        if (data.type === 'result') {
          const pending = run.pending;
          if (pending && pending.id === data.id) {
            if (data.error) pending.reject(new Error(data.error));
            else pending.resolve(data.result);
          }
          return; // a query can finish while convertToBlob is still in flight
        }
        if (data.failed) return fail();
        if (data.done) run.busy = false;
        this.update('live', data);
      };
      const sample = async () => {
        if (this.active !== run || run.busy || track.muted || this.video.readyState < 2) return;
        run.busy = true; // one in flight, including the asynchronous bitmap copy
        const timestampMs = this.now();
        let bitmap;
        try {
          bitmap = await createImageBitmap(this.video);
          if (this.active !== run) return;
          worker.postMessage({ bitmap, timestampMs }, [bitmap]);
          bitmap = null; // the worker now owns it
        } catch {
          fail();
        } finally {
          bitmap?.close();
        }
      };
      // A live track can keep showing its last image indefinitely. Reserve at
      // most one callback across ticks and recheck the run when it fires.
      const tick = () => {
        if (this.active !== run || run.busy || track.muted || run.frameCallback != null) return;
        if (this.video.requestVideoFrameCallback) {
          run.frameCallback = this.video.requestVideoFrameCallback(() => {
            run.frameCallback = null;
            return sample();
          });
          return;
        }
        // Older browsers may expose only a media clock on camera streams.
        if (this.video.readyState < 2) return;
        const quality = this.video.getVideoPlaybackQuality?.();
        if (quality?.totalVideoFrames > 0) {
          const presented = quality.totalVideoFrames - quality.droppedVideoFrames;
          if (presented === run.presented) return;
          run.presented = presented;
        } else {
          if (run.mediaTime != null && run.mediaTime === this.video.currentTime) return;
          run.mediaTime = this.video.currentTime;
        }
        return sample();
      };
      run.timer = setInterval(tick, 200);
      tick();
    } catch (error) {
      if (this.active === run) this.stop(error.name === 'NotAllowedError' ? 'denied' : 'failed');
    }
  }

  now() {
    return Math.round(performance.timeOrigin + performance.now());
  }

  resetSpeech() {
    if (this.active) this.active.speech = {};
  }

  // Reuse the call page's level meter. Only timestamps survive this callback.
  // These are local estimates, independent of transcript delivery and server clocks.
  observeAudio(level, durationMs) {
    if (!this.active?.worker) return;
    const s = this.active.speech, loud = level > 0.2;
    const end = this.now(), start = end - Math.round(durationMs);
    if (s.lastVoice != null && (loud ? start : end) - s.lastVoice >= 500) {
      s.endMs = s.lastVoice; // exclude the silence used to confirm the end
      s.lastVoice = null;
    }
    if (!loud) { s.candidate = null; return; }
    if (s.lastVoice == null) {
      // Require consecutive loud blocks so a single spike cannot replace the last turn.
      if (!s.candidate || start - s.candidate.end > 200) {
        s.candidate = { start, end };
        return;
      }
      s.startMs = s.candidate.start;
      s.endMs = s.candidate = null;
    }
    s.lastVoice = end;
  }

  async query({ anchor = 'now', startOffsetMs, endOffsetMs, count, strategy = 'keyframes' }) {
    const run = this.active;
    if (!run?.worker || run.pending) throw new Error('unavailable');
    if (![startOffsetMs, endOffsetMs].every(Number.isFinite)) throw new Error('invalid');
    let anchorMs;
    if (anchor === 'now') anchorMs = this.now();
    else if (anchor === 'user_speech_start') anchorMs = run.speech.startMs;
    else if (anchor === 'user_speech_end') anchorMs = run.speech.endMs;
    else throw new Error('invalid');
    if (anchorMs == null) throw new Error('no-speech');
    const id = ++run.requests;
    const query = { startMs: anchorMs + startOffsetMs, endMs: anchorMs + endOffsetMs, count, strategy };
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        run.pending = { id, resolve, reject, timer };
        run.worker.postMessage({ type: 'query', id, query });
      });
      return { anchorMs, ...result };
    } finally {
      clearTimeout(run.pending.timer);
      run.pending = null;
    }
  }

  stop(state = 'off') {
    const run = this.active;
    if (!run) return;
    this.active = null;
    clearInterval(run.timer);
    if (run.frameCallback != null) this.video.cancelVideoFrameCallback?.(run.frameCallback);
    run.pending?.reject(new Error('closed'));
    run.worker?.terminate(); // discard the entire ring and any in-flight encoding
    run.stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
    this.video.srcObject = null;
    this.update(state);
  }
};
