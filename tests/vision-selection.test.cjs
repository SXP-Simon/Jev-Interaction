const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameRing, measureGray } = require('../jev_interaction/server/web/vision-core.js');

const background = x => x < 32 ? 40 : 120;
const object = (x, y) => x >= 18 && x < 46 && y >= 12 && y < 36 ? 200 : background(x);
const moving = x => 3 * x;
const lit = x => background(x) + 50;

function sequence(patterns) {
  const ring = new FrameRing();
  let previous;
  patterns.forEach((pattern, index) => {
    const rgba = new Uint8Array(64 * 48 * 4);
    for (let i = 0; i < 64 * 48; i++) rgba.fill(pattern(i % 64, Math.floor(i / 64)), 4 * i, 4 * i + 3);
    const { gray, ...metadata } = measureGray(rgba, previous);
    const timestampMs = index * 200;
    ring.append({ frameId: index, timestampMs, gray, metadata, jpeg: new Blob() }, timestampMs);
    previous = gray;
  });
  return (count, strategy = 'keyframes', startMs = 0, endMs = 200 * patterns.length) =>
    ring.query({ startMs, endMs, count, strategy }, 200 * patterns.length).frames;
}
const ids = frames => frames.map(f => f.frameId);

test('the stable display survives a blurred transition and a return to the original view', () => {
  const get = sequence([background, background, moving, object, object, object, moving, lit, lit]);
  assert.deepEqual(ids(get(2, 'uniform')), [0, 8]);
  assert.deepEqual(ids(get(2)), [1, 5]);
  assert.deepEqual(ids(get(1)), [5]);
  assert.deepEqual(ids(get(8)), [1, 5]);
  assert.deepEqual(ids(get(3, 'keyframes', 600, 1000)), [5]);
  assert.deepEqual(ids(get(3, 'keyframes', 401, 599)), []);
  assert.throws(() => get(2, 'peak'), RangeError);
});

test('keyframes collapse exposure duplicates, while uniform keeps a time baseline', () => {
  const get = sequence([background, lit, background, lit, background]);
  assert.equal(get(4).length, 1);
  assert.equal(get(4, 'uniform').length, 4);
  assert.deepEqual(ids(get(4, 'keyframes', 200, 200)), [1]);
});

const detail = (x, y) => x < 6 && y < 6 ? 160 : background(x);

test('a small change near the edge remains eligible within a stable scene', () => {
  const get = sequence([background, background, detail, detail]);
  assert.deepEqual(ids(get(4)), [1, 3]);
  assert.ok(get(4, 'uniform')[2].metadata.normalizedMotionScore < 0.02);
});

test('a sharp detail survives a window starting exactly at its only appearance', () => {
  const get = sequence([background, detail, background, background]);
  for (const start of [0, 200]) {
    assert.deepEqual(ids(get(8, 'keyframes', start, 600)), [1, 3]);
    assert.deepEqual(ids(get(1, 'keyframes', start, 600)), [1]);
  }
  assert.deepEqual(ids(get(8, 'keyframes', 201, 600)), [3]);
  // When the leading view loses on sharpness, it can still fill a spare slot.
  assert.deepEqual(ids(sequence([background, detail, detail])(8)), [0, 2]);
});

test('spare slots recover a sharp one-tick appearance without adding a blurred transition', () => {
  const flash = sequence([background, background, object, background, background]);
  assert.deepEqual(ids(flash(4)), [1, 2]);
  assert.deepEqual(ids(flash(1)), [4]); // equal sharpness, one slot favours the latest stable view
  assert.deepEqual(ids(sequence([background, background, moving, background, background])(4)), [1]);
  assert.deepEqual(ids(sequence([background, background, moving, object])(4)), [1, 3]);
  assert.deepEqual(ids(sequence([object, moving, background, background])(4)), [0, 3]);
});

test('continuous change still yields distinct, chronological candidates within bounds', () => {
  const get = sequence([background, object, moving, background, object]);
  assert.deepEqual(ids(get(5)), [0, 2, 4]);
  assert.deepEqual(ids(get(2, 'keyframes', 200, 600)), [1, 3]);
});

test('repeated patterns do not bunch distinct frames at the beginning of the window', () => {
  const patterns = Array.from({ length: 150 }, (_, i) =>
    x => background(x) + (Math.floor(x / 9) === Math.floor(i / 3) % 7 ? 100 : 0));
  const frames = sequence(patterns)(8);
  assert.equal(frames.length, 7);
  assert.ok(frames[0].timestampMs < 1000);
  assert.ok(frames.at(-1).timestampMs > 28000);
  assert.ok(frames.some(f => f.timestampMs > 12000 && f.timestampMs < 18000));
});
