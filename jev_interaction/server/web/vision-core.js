// Shared by the camera worker and the offline tests. No DOM or network access.
'use strict';

function measureGray(rgba, previous) {
  const gray = new Uint8Array(rgba.length / 4);
  let sum = 0, changed = 0;
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const y = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
    gray[i] = y;
    sum += y;
    if (previous && Math.abs(y - previous[i]) > 28) changed++;
  }
  return { gray, brightness: sum / gray.length, motionScore: previous ? changed / gray.length : null };
}

// Oldest first. Byte budget covers both image payloads, excluding object overhead.
class FrameRing {
  constructor({ capacity = 150, maxAgeMs = 30000, maxBytes = 12 * 1024 * 1024 } = {}) {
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
    const bytes = frame.jpeg.size + frame.gray.byteLength;
    if (bytes > this.maxBytes || nowMs - frame.timestampMs >= this.maxAgeMs) return false;
    while (this.size === this.slots.length || this.bytes + bytes > this.maxBytes) this.dropOldest();
    this.slots[(this.head + this.size) % this.slots.length] = frame;
    this.size++;
    this.bytes += bytes;
    return true;
  }
}

if (typeof module !== 'undefined') module.exports = { measureGray, FrameRing };
