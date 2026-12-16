// Shared by the camera worker and the offline tests. No DOM or network access.
'use strict';

function levels(gray) {
  let sum = 0, squares = 0;
  for (let i = 0; i < gray.length; i++) {
    sum += gray[i];
    squares += gray[i] * gray[i];
  }
  const brightness = sum / gray.length;
  return { brightness, contrast: Math.sqrt(Math.max(0, squares / gray.length - brightness ** 2)) };
}

// Compare structure even during auto-exposure. Limit gain in nearly flat scenes.
function normalizedChange(a, b, left = levels(a), right = levels(b)) {
  const gainA = 40 / Math.max(8, left.contrast), gainB = 40 / Math.max(8, right.contrast);
  let changed = 0;
  for (let i = 0; i < a.length; i++) {
    const delta = (a[i] - left.brightness) * gainA - (b[i] - right.brightness) * gainB;
    if (Math.abs(delta) > 28) changed++;
  }
  return changed / a.length;
}

// Four-neighbour Laplacian variance on the thumbnail. Ignore borders and row seams.
function sharpness(gray, width) {
  if (width < 3 || gray.length < 3 * width) return 0;
  let sum = 0, squares = 0, count = 0;
  for (let row = width; row + 2 * width <= gray.length; row += width) {
    for (let i = row + 1; i < row + width - 1; i++) {
      const d = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
      sum += d;
      squares += d * d;
      count++;
    }
  }
  return Math.max(0, squares / count - (sum / count) ** 2);
}

function measureGray(rgba, previous, width = 64) {
  const gray = new Uint8Array(rgba.length / 4);
  let changed = 0;
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const y = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
    gray[i] = y;
    if (previous && Math.abs(y - previous[i]) > 28) changed++;
  }
  const stats = levels(gray);
  return { gray, ...stats, sharpness: sharpness(gray, width),
    motionScore: previous ? changed / gray.length : null,
    normalizedMotionScore: previous ? normalizedChange(gray, previous, stats) : null };
}

// Sampling can skip busy ticks. Space targets by time, reserving a distinct frame for each.
function uniformFrames(frames, count) {
  if (frames.length <= count) return frames;
  const last = frames.length - 1;
  if (count === 1) return [frames[last]];
  const firstMs = frames[0].timestampMs, step = (frames[last].timestampMs - firstMs) / (count - 1);
  const result = [frames[0]];
  let i = 1;
  for (let j = 1; j < count - 1; j++) {
    const target = firstMs + step * j;
    while (i < frames.length - count + j &&
      Math.abs(frames[i + 1].timestampMs - target) < Math.abs(frames[i].timestampMs - target)) i++;
    result.push(frames[i++]);
  }
  result.push(frames[last]);
  return result;
}

const SAMPLE_MS = 200;
const MAX_GAP_MS = 3 * SAMPLE_MS;

// Measure the original matches. Selection can intentionally leave wide gaps.
function coverageOf(matches, startMs, endMs) {
  if (!matches.length) return null;
  const startGapMs = matches[0].timestampMs - startMs;
  const endGapMs = endMs - matches[matches.length - 1].timestampMs;
  let maxGapMs = 0;
  for (let i = 1; i < matches.length; i++) {
    maxGapMs = Math.max(maxGapMs, matches[i].timestampMs - matches[i - 1].timestampMs);
  }
  return { startGapMs, endGapMs, maxGapMs,
    partial: startGapMs > SAMPLE_MS || endGapMs > SAMPLE_MS || maxGapMs > MAX_GAP_MS };
}

// A change peak often catches a moving hand. Prefer a clear view once it settles.
function keyFrames(frames, count) {
  const settled = [], scenes = [], extras = [];
  const sharper = (a, b) => a.metadata.sharpness > b.metadata.sharpness ? a : b;
  // A long gap cannot establish stability, even if both endpoints look alike.
  const still = frames.map((f, i) => i > 0 && f.metadata.normalizedMotionScore != null &&
    f.metadata.normalizedMotionScore <= 0.02 && f.timestampMs - frames[i - 1].timestampMs <= MAX_GAP_MS);
  let inScene = false;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!still[i]) {
      inScene = false;
      // A one-tick appearance has no settled neighbour. Spend a spare slot only
      // on a local sharpness peak, never on every frame of the transition.
      const detail = f.metadata.sharpness;
      if (!still[i + 1] && detail > 0 && detail >= (frames[i - 1]?.metadata.sharpness ?? 0) &&
          detail >= (frames[i + 1]?.metadata.sharpness ?? 0)) extras.push(f);
      continue;
    }
    settled.push(f);
    if (inScene) scenes[scenes.length - 1] = sharper(scenes[scenes.length - 1], f);
    else {
      // still[i] describes a pair. Its left endpoint can be the only clear view
      // in the query. Keep it eligible even if a later frame wins this scene.
      const first = frames[i - 1];
      scenes.push(sharper(first, f));
      extras.push(first);
    }
    inScene = true;
  }

  const selected = [];
  const distinct = (a, b) => a !== b && normalizedChange(a.gray, b.gray, a.metadata, b.metadata) >= 0.005;
  // Cover separate scenes first, then small changes within a scene. For continuous
  // movement use the whole window. Compare against at most eight chosen thumbnails.
  for (const pool of settled.length ? [scenes, settled, extras] : [frames]) {
    if (selected.length === count) break;
    let remaining = pool.filter(f => selected.every(s => distinct(f, s)));
    while (remaining.length && selected.length < count) {
      // Fill the largest uncovered time gap, even when periodic motion repeats.
      let next = count === 1 ? remaining.reduce(sharper) : remaining[0];
      let widest = -1;
      if (selected.length) {
        for (const f of remaining) {
          const gap = Math.min(...selected.map(s => Math.abs(s.timestampMs - f.timestampMs)));
          if (gap > widest) { widest = gap; next = f; }
        }
      }
      selected.push(next);
      if (selected.length < count) remaining = remaining.filter(f => distinct(f, next));
    }
  }
  return selected.sort((a, b) => a.timestampMs - b.timestampMs);
}

// Oldest first. Byte budget covers both image payloads, excluding object overhead.
class FrameRing {
  constructor({ capacity = 150, maxAgeMs = 30000, maxBytes = 12 * 1024 * 1024 } = {}) {
    if (![capacity, maxAgeMs, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('Invalid frame history limits');
    }
    this.slots = new Array(capacity);
    this.maxAgeMs = maxAgeMs;
    this.maxBytes = maxBytes;
    this.clear();
  }

  clear() {
    this.slots.fill(undefined);
    this.head = this.size = this.bytes = 0;
  }

  at(index) {
    if (index >= 0 && index < this.size) return this.slots[(this.head + index) % this.slots.length];
  }

  dropOldest() {
    const { jpeg, gray } = this.slots[this.head];
    this.bytes -= jpeg.size + gray.byteLength;
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.slots.length;
    this.size--;
  }

  expire(nowMs) {
    while (this.size && nowMs - this.at(0).timestampMs >= this.maxAgeMs) this.dropOldest();
  }

  append(frame, nowMs) {
    this.expire(nowMs);
    if (!Number.isFinite(frame.timestampMs) || frame.timestampMs < this.at(this.size - 1)?.timestampMs) return false;
    const bytes = frame.jpeg.size + frame.gray.byteLength;
    if (bytes > this.maxBytes || nowMs - frame.timestampMs >= this.maxAgeMs) return false;
    while (this.size === this.slots.length || this.bytes + bytes > this.maxBytes) this.dropOldest();
    this.slots[(this.head + this.size) % this.slots.length] = frame;
    this.size++;
    this.bytes += bytes;
    return true;
  }

  // Closed interval. Never substitute a newer frame for missing history.
  query({ startMs, endMs, count, strategy = 'uniform' }, nowMs) {
    if (![startMs, endMs, nowMs].every(Number.isFinite) || startMs > endMs ||
        !Number.isInteger(count) || count < 1 || count > 8 || !['uniform', 'keyframes'].includes(strategy)) {
      throw new RangeError('Invalid frame query');
    }
    this.expire(nowMs); // a suspended timer must not extend access to stale images
    const matches = [];
    for (let i = 0; i < this.size; i++) {
      const frame = this.at(i);
      if (frame.timestampMs > endMs) break;
      if (frame.timestampMs >= startMs) matches.push(frame);
    }
    const coverage = coverageOf(matches, startMs, endMs);
    const frames = strategy === 'keyframes' ? keyFrames(matches, count) : uniformFrames(matches, count);
    return { startMs, endMs, oldestMs: this.at(0)?.timestampMs, newestMs: this.at(this.size - 1)?.timestampMs,
      matched: matches.length, coverage, frames };
  }
}

if (typeof module !== 'undefined') module.exports = { measureGray, FrameRing };
