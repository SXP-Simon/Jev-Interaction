// Private to one camera activation. Only preview stats return to the page.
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
  postMessage({ done, count: history.size, bytes: history.bytes, frameId: latest?.frameId,
    timestampMs: latest?.timestampMs, motionScore: latest?.metadata.motionScore });
}

// Also age out stalled/muted streams. Don't keep the last thumbnail as a separate reference.
setInterval(() => {
  const count = history.size;
  history.expire(now());
  if (count !== history.size) report(false);
}, 500);

onmessage = async ({ data: { bitmap, timestampMs } }) => {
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
    const { gray, brightness, motionScore } = measureGray(pixels, history.at(history.size - 1)?.gray);
    const jpeg = await color.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
    if (jpeg.type !== 'image/jpeg') throw new Error('JPEG unavailable');
    history.append({ frameId: ++frameId, timestampMs, width, height, jpeg, gray,
      metadata: { brightness, motionScore } }, now());
    report(true);
  } catch {
    postMessage({ failed: true });
  } finally {
    bitmap.close();
    rgb.clearRect(0, 0, color.width, color.height);
    thumbnail.clearRect(0, 0, small.width, small.height);
  }
};
