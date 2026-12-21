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

const times = result => result.frames.map(f => f.timestampMs);

test('uniform query uses capture times across wrap and skipped ticks, with inclusive bounds', () => {
  const ring = new FrameRing({ capacity: 6 });
  for (const t of [0, 100, 200, 400, 600, 2150, 3600, 4000]) ring.append(frame(t), t);
  const query = (startMs, endMs, count) => ring.query({ startMs, endMs, count }, 4100);
  const result = query(0, 4000, 3);
  assert.deepEqual(times(result), [200, 2150, 4000]);
  assert.equal(result.matched, 6);
  assert.equal(result.oldestMs, 200);
  assert.equal(result.newestMs, 4000);
  assert.deepEqual(times(query(400, 2150, 8)), [400, 600, 2150]);
  assert.deepEqual(times(query(400, 2150, 1)), [2150]);
  assert.deepEqual(times(query(600, 600, 3)), [600]);
  assert.deepEqual(times(query(601, 2149, 3)), []);
  assert.deepEqual(times(query(0, 199, 3)), []);
  assert.deepEqual(times(query(4001, 6000, 3)), []);
  assert.deepEqual(times(query(200, 4000, 5)), [200, 600, 2150, 3600, 4000]);
});

test('coverage uses hits inside the requested interval, including both edges and gaps', () => {
  function coverage(times, count = 4) {
    const ring = new FrameRing();
    for (const t of times) ring.append(frame(t), t);
    return ring.query({ startMs: 5000, endMs: 9000, count }, 9200).coverage;
  }
  assert.deepEqual(coverage([4800, 8400, 8600, 8800, 9000]), {
    startGapMs: 3400, endGapMs: 0, maxGapMs: 200, partial: true,
  });
  assert.deepEqual(coverage([5000, 5200, 8800, 9000]), {
    startGapMs: 0, endGapMs: 0, maxGapMs: 3600, partial: true,
  });
  assert.deepEqual(coverage([5000, 9200]), {
    startGapMs: 0, endGapMs: 4000, maxGapMs: 0, partial: true,
  });
  assert.equal(coverage([4800, 9200]), null);
  const dense = Array.from({ length: 21 }, (_, i) => 5000 + i * 200);
  assert.equal(coverage(dense, 1).partial, false);
  const sparse = [5200, 5800, 6400, 7000, 7600, 8200, 8800];
  assert.equal(coverage(sparse).partial, false);
  assert.equal(coverage([5201, ...sparse.slice(1)]).partial, true);
  assert.equal(coverage([...sparse.slice(0, -1), 8799]).partial, true);
  assert.equal(coverage([5200, 5801, ...sparse.slice(2)]).partial, true);
});

test('query rechecks age before reading, even when the expiry timer has not fired', () => {
  const ring = new FrameRing();
  for (const t of [0, 200]) ring.append(frame(t), t);
  const window = { startMs: 0, endMs: 200, count: 4 };
  assert.deepEqual(times(ring.query(window, 30000)), [200]);
  assert.deepEqual(times(ring.query(window, 30200)), []);
  assert.equal(ring.bytes, 0);
});

test('the byte limit can shorten a requested 30 s window at 5 Hz', () => {
  const ring = new FrameRing();
  const jpeg = new Blob([new Uint8Array(100 * 1024)]);
  for (let t = 0; t < 30000; t += 200) ring.append({ timestampMs: t, jpeg, gray: new Uint8Array(3072) }, t);
  const result = ring.query({ startMs: 0, endMs: 30000, count: 2 }, 30000);
  assert.equal(result.matched, 119);
  assert.deepEqual(times(result), [6200, 29800]);
  assert.equal(ring.bytes, 119 * 103 * 1024);
});

test('invalid limits, out-of-order frames and malformed requests cannot corrupt the timeline', () => {
  assert.throws(() => new FrameRing({ capacity: 0 }), RangeError);
  const ring = new FrameRing();
  ring.append(frame(20), 20);
  assert.equal(ring.append(frame(10), 30), false);
  assert.equal(ring.append(frame(NaN), 30), false);
  for (const invalid of [{ count: 0 }, { count: 9 }, { count: 1.5 }, { endMs: -1 }, { startMs: NaN }, { endMs: Infinity }]) {
    assert.throws(() => ring.query({ startMs: 0, endMs: 30, count: 2, ...invalid }, 30), RangeError);
  }
  assert.equal(ring.size, 1);
});
