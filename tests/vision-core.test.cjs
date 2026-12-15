const test = require('node:test');
const assert = require('node:assert/strict');
const { measureGray, FrameRing } = require('../jev_interaction/server/web/vision-core.js');

test('luma weights, mean, first frame and strict change threshold', () => {
  const a = measureGray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]);
  assert.deepEqual([...a.gray], [76, 150, 29]);
  assert.equal(a.brightness, 85);
  assert.equal(a.motionScore, null);
  assert.equal(a.normalizedMotionScore, null);
  const b = measureGray([104, 104, 104, 255, 121, 121, 121, 255, 29, 29, 29, 255], a.gray);
  assert.equal(b.motionScore, 1 / 3);
  assert.equal(measureGray([0, 0, 0, 255], [0]).motionScore, 0);
});

const rgba = values => values.flatMap(v => [v, v, v, 255]);

test('exposure and contrast changes stay visible in the raw score but not the normalized score', () => {
  const a = [50, 60, 70, 80];
  for (const pixels of [a.map(y => y + 50), a.map(y => y * 2)]) {
    const b = measureGray(rgba(pixels), a);
    assert.equal(b.motionScore, 1);
    assert.equal(b.normalizedMotionScore, 0);
  }
  assert.equal(measureGray(rgba([52, 49, 50, 50]), [50, 50, 50, 50]).normalizedMotionScore, 0);
  assert.equal(measureGray(rgba([80, 60, 70, 50]), a).normalizedMotionScore, 0.5);
});

test('thumbnail Laplacian favours a crisp edge over a ramp and ignores row boundaries', () => {
  const stripe = row => measureGray(rgba(Array(4).fill(row).flat()), null, row.length);
  const edge = stripe([0, 0, 0, 200, 200, 200]);
  assert.equal(edge.contrast, 100);
  assert.equal(edge.sharpness, 20000);
  assert.equal(stripe([0, 40, 80, 120, 160, 200]).sharpness, 0);
  assert.equal(stripe([9, 9, 9]).contrast, 0);
});

const frame = (timestampMs, size = 3) => ({ timestampMs, jpeg: new Blob([new Uint8Array(size)]), gray: new Uint8Array(2) });

test('wraps in time order, expires at the boundary even without another append', () => {
  const ring = new FrameRing();
  for (let i = 0; i < 500; i++) ring.append(frame(i * 100), i * 100);
  assert.equal(ring.size, 150);
  assert.equal(ring.at(0).timestampMs, 35000);
  assert.equal(ring.at(149).timestampMs, 49900);
  assert.equal(ring.at(150), undefined);
  ring.expire(65000);
  assert.equal(ring.size, 149);
  ring.expire(79900);
  assert.equal(ring.bytes, 0);
  assert.ok(ring.slots.every(f => !f));
  assert.equal(ring.append(frame(49900), 79900), false);
});

test('payload cap evicts oldest first, oversized frames cannot evict good data, clear releases all slots', () => {
  const ring = new FrameRing({ maxBytes: 10 });
  for (let i = 0; i < 3; i++) ring.append(frame(i), i);
  assert.equal(ring.bytes, 10);
  assert.equal(ring.append(frame(3, 11), 3), false);
  assert.equal(ring.at(0).timestampMs, 1);
  ring.clear();
  assert.equal(ring.size, 0);
  assert.equal(ring.bytes, 0);
  assert.ok(ring.slots.every(f => !f));
});
