// A local, user-initiated view of the camera ring. No uploads or persistent storage.
window.JevVisionHistory = class {
  constructor(camera, t) {
    const $ = id => document.getElementById(id);
    const panel = $('cameraHistory'), form = $('historyForm'), show = $('historyShow');
    const items = [];
    let version = 0, oldest = 0, timer, message = '', matched = 0, partial = false;

    this.relabel = () => {
      const summary = message ? t(message).replace('{n}', matched).replace('{k}', items.length) : '';
      $('historyStatus').textContent = message === 'history_found' && partial ? summary + ' · ' + t('history_partial') : summary;
      for (const item of items) item.image.alt = t('history_frame') + ' ' + item.frameId;
    };

    function removeFirst() {
      const { image } = items.shift();
      URL.revokeObjectURL(image.src);
      image.parentElement.remove();
    }

    const clear = () => {
      version++; // invalidate a reply that arrives after the panel or settings changed
      clearTimeout(timer);
      while (items.length) removeFirst();
      message = '';
      this.relabel();
    };

    // Each object URL is a second reference to the JPEG. Mirror both TTL and early
    // evictions (count or byte limit), even when no new query is made.
    const expire = () => {
      clearTimeout(timer);
      const now = camera.now();
      while (items.length && (items[0].expiresAtMs <= now || items[0].frameId < oldest)) removeFirst();
      if (items.length) timer = setTimeout(expire, items[0].expiresAtMs - now);
      else if (message === 'history_found') message = 'history_expired';
      this.relabel();
    };

    this.update = stats => {
      if (!stats) {
        panel.open = false;
        clear();
        return;
      }
      oldest = stats.oldestFrameId ?? Infinity;
      if (items.length && items[0].frameId < oldest) expire();
    };
    panel.ontoggle = () => { if (!panel.open) clear(); };
    form.oninput = clear;
    form.onsubmit = async event => {
      event.preventDefault();
      clear();
      const startOffsetMs = Math.round($('historyFrom').valueAsNumber * 1000);
      const endOffsetMs = Math.round($('historyTo').valueAsNumber * 1000);
      if (startOffsetMs > endOffsetMs) {
        message = 'history_invalid';
        this.relabel();
        return;
      }
      const request = version;
      show.disabled = true;
      try {
        const result = await camera.query({ anchor: $('historyAnchor').value, startOffsetMs, endOffsetMs,
          count: $('historyCount').valueAsNumber, strategy: $('historyStrategy').value });
        if (version !== request || !panel.open) return;
        matched = result.matched;
        // Allow one sampling tick between the request boundary and the nearest frame.
        partial = result.oldestMs - result.startMs > 200 || result.endMs - result.newestMs > 200;
        message = matched ? 'history_found' : 'history_empty';
        for (const { frameId, jpeg, timestampMs, expiresAtMs } of result.frames) {
          if (expiresAtMs <= camera.now() || frameId < oldest) continue;
          const figure = document.createElement('figure'), image = document.createElement('img');
          const caption = document.createElement('figcaption');
          const seconds = (timestampMs - result.anchorMs) / 1000;
          caption.textContent = (seconds > 0 ? '+' : '') + seconds.toFixed(1) + ' s';
          image.src = URL.createObjectURL(jpeg);
          figure.append(image, caption);
          $('historyFrames').append(figure);
          items.push({ image, frameId, expiresAtMs });
        }
        expire();
      } catch (error) {
        if (version !== request) return;
        clear();
        message = error.message === 'no-speech' ? 'history_speech' : 'history_failed';
        this.relabel();
      } finally {
        show.disabled = false;
      }
    };
  }
};
