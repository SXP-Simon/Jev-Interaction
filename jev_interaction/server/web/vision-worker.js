// Private to one camera activation. JPEGs leave this worker only on a local query.
'use strict';
importScripts('vision-core.js');

const history = new FrameRing();
const color = new OffscreenCanvas(1, 1);
const rgb = color.getContext('2d', { alpha: false });
const small = new OffscreenCanvas(64, 48);
const thumbnail = small.getContext('2d', { willReadFrequently: true });
const now = () => performance.timeOrigin + performance.now();
let frameId = 0;

function report(done) {
  const latest = history.at(history.size - 1);
  const oldest = history.at(0);
  postMessage({ done, count: history.size, bytes: history.bytes, frameId: latest?.frameId,
    oldestFrameId: oldest?.frameId, oldestMs: oldest?.timestampMs, timestampMs: latest?.timestampMs,
    motionScore: latest?.metadata.motionScore, normalizedMotionScore: latest?.metadata.normalizedMotionScore });
}

// Also age out stalled/muted streams. Don't keep the last thumbnail as a separate reference.
setInterval(() => {
  const count = history.size;
  history.expire(now());
  if (count !== history.size) report(false);
}, 500);

function answer({ id, query }) {
  const count = history.size;
  try {
    const { frames, ...range } = history.query(query, now());
    const selected = frames.map(({ frameId, timestampMs, width, height, jpeg, metadata }) =>
      ({ frameId, timestampMs, width, height, jpeg, metadata, expiresAtMs: timestampMs + history.maxAgeMs }));
    postMessage({ type: 'result', id, result: { ...range, frames: selected } });
  } catch {
    postMessage({ type: 'result', id, error: 'invalid' });
  }
  if (history.size !== count) report(false);
}

onmessage = async ({ data }) => {
  if (data.type === 'query') return answer(data);
  const { bitmap, timestampMs } = data;
  try {
    const scale = Math.min(1, 640 / bitmap.width, 480 / bitmap.height);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    if (color.width !== width || color.height !== height) {
      color.width = width;
      color.height = height;
    }
    rgb.drawImage(bitmap, 0, 0, width, height);
    thumbnail.drawImage(color, 0, 0, small.width, small.height);
    const pixels = thumbnail.getImageData(0, 0, small.width, small.height).data;
    history.expire(now());
    const { gray, ...metadata } = measureGray(pixels, history.at(history.size - 1)?.gray, small.width);
    const jpeg = await color.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
    if (jpeg.type !== 'image/jpeg') throw new Error('JPEG unavailable');
    history.append({ frameId: ++frameId, timestampMs, width, height, jpeg, gray, metadata }, now());
    report(true);
  } catch {
    postMessage({ failed: true });
  } finally {
    bitmap.close();
    rgb.clearRect(0, 0, color.width, color.height);
    thumbnail.clearRect(0, 0, small.width, small.height);
  }
};
