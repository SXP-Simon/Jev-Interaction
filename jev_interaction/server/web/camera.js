// Opt-in browser camera capture for video calls (~5 FPS JPEG frames, <= 96 KB, RAM-only).
// Audio remains completely independent: declining or turning off the camera never affects the microphone.
(function () {
  'use strict';

  const INTERVAL_MS = 200;
  const MAX_EDGE = 640;
  const MAX_BYTES = 96000;

  let stream = null;
  let timer = null;
  let canvas = null;

  function capture(video, onFrame) {
    if (!video || !video.videoWidth || video.readyState < 2) return;
    if (!canvas) canvas = document.createElement('canvas');
    const scale = Math.min(1, MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.max(16, Math.round(video.videoWidth * scale));
    const h = Math.max(16, Math.round(video.videoHeight * scale));
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0, w, h);
    let dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    let b64 = dataUrl.split(',')[1] || '';
    if (b64.length * 0.75 > MAX_BYTES) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.52);
      b64 = dataUrl.split(',')[1] || '';
    }
    if (!b64 || b64.length * 0.75 > MAX_BYTES) return;
    onFrame({ jpeg: b64, rotation: 0 });
  }

  async function start(videoEl, onFrame) {
    stop(videoEl);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('camera_unavailable');
    }
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: MAX_EDGE }, height: { ideal: 360 }, facingMode: 'user' },
      audio: false,
    });
    videoEl.srcObject = stream;
    try { await videoEl.play(); } catch (e) { /* autoplay handled by playsinline muted */ }
    timer = setInterval(() => capture(videoEl, onFrame), INTERVAL_MS);
    return true;
  }

  function stop(videoEl) {
    if (timer) { clearInterval(timer); timer = null; }
    if (stream) {
      stream.getTracks().forEach((tr) => tr.stop());
      stream = null;
    }
    if (videoEl) { videoEl.srcObject = null; }
  }

  function active() {
    return !!(stream && stream.getVideoTracks().some((tr) => tr.readyState === 'live'));
  }

  window.JevCamera = { start, stop, active };
})();
