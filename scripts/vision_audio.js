// Measure in the page so the Playwright transport isn't part of the send interval.
// Keep times and counters only. call_page independently checks the actual socket payloads.
(() => {
  let audio, inFlight = 0, sample;
  const probe = window.probe = { sent: 0 };
  const processor = AudioContext.prototype.createScriptProcessor;
  AudioContext.prototype.createScriptProcessor = function (...args) {
    audio = this;
    return processor.apply(this, args);
  };
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (data instanceof ArrayBuffer) {
      probe.sent++;
      if (sample) {
        sample.times.push(performance.now());
        if (new Int16Array(data).some(value => value !== 0)) sample.nonSilent++;
      }
    }
    return send.call(this, data);
  };

  const post = Worker.prototype.postMessage;
  const seen = new WeakSet();
  Worker.prototype.postMessage = function (message, ...rest) {
    if (!seen.has(this)) {
      seen.add(this);
      this.addEventListener('message', ({ data }) => {
        if (data.done) {
          inFlight--;
          if (sample) sample.frames++;
        }
        if (sample && data.type === 'result' && data.result?.frames.length) sample.reviews++;
      });
    }
    if (message.bitmap) {
      inFlight++;
      if (sample) sample.maxInFlight = Math.max(sample.maxInFlight, inFlight);
    }
    return post.call(this, message, ...rest);
  };

  // Both pages arm the same future browser time. Neither waits for a Python round trip.
  probe.arm = ({ start, duration, review }) => {
    probe.result = null;
    setTimeout(() => {
      const begin = performance.now(), audioBegin = audio.currentTime;
      sample = { times: [], nonSilent: 0, frames: 0, maxInFlight: 0, requests: 0, reviews: 0 };
      const timer = review && setInterval(() => {
        if (historyShow.disabled) return;
        historyStrategy.value = sample.requests++ % 2 ? 'keyframes' : 'uniform';
        historyShow.click();
      }, 250);
      setTimeout(() => {
        clearInterval(timer);
        const end = performance.now(), audioMs = (audio.currentTime - audioBegin) * 1000;
        const { times, ...counts } = sample;
        sample = null;
        probe.result = { ...counts, times: times.map(t => t - begin), audioMs, wallMs: end - begin,
          startMs: performance.timeOrigin + begin };
      }, duration);
    }, start - performance.timeOrigin - performance.now());
  };
})();
