const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

function fixture() {
  const messages = [], clock = { timeOrigin: 1000, now: () => elapsed };
  let elapsed = 0, expire, closed = 0;
  class Canvas {
    constructor(width, height) { Object.assign(this, { width, height }); }
    getContext() { return this; }
    drawImage(input) { this.value = input.value; }
    clearRect() { this.value = 0; }
    getImageData() { return { data: new Uint8Array(this.width * this.height * 4).fill(this.value) }; }
    async convertToBlob({ type }) { return new Blob([String(this.value)], { type }); }
  }
  const env = vm.createContext({
    OffscreenCanvas: Canvas, performance: clock, onmessage: null, postMessage: m => messages.push(m),
    setInterval(fn) { expire = fn; },
    importScripts(file) { vm.runInContext(readFileSync(require.resolve('../jev_interaction/server/web/' + file), 'utf8'), env); },
  });
  env.importScripts('vision-worker.js');
  const send = value => env.onmessage({ data: { timestampMs: 1000 + elapsed,
    bitmap: { width: 1280, height: 720, value, close() { closed++; } } } });
  const query = (id, options) => env.onmessage({ data: { type: 'query', id, query: options } });
  return { send, query, messages, env, expire, advance(ms) { elapsed += ms; }, get closed() { return closed; } };
}

test('worker pairs JPEG and gray samples, reports stats only and expires frames while idle', async () => {
  const worker = fixture();
  const { send, messages, env, advance, expire } = worker;
  await send(0);
  assert.equal(messages[0].motionScore, null);
  advance(200);
  await send(100);
  const f = vm.runInContext('history.at(1)', env);
  assert.equal(f.width, 640);
  assert.equal(f.height, 360);
  assert.equal(f.timestampMs, 1200);
  assert.equal(f.jpeg.type, 'image/jpeg');
  assert.equal(await f.jpeg.text(), '100');
  assert.equal(f.gray.length, 3072);
  assert.equal(f.metadata.brightness, 100);
  assert.equal(f.metadata.motionScore, 1);
  assert.equal(f.metadata.normalizedMotionScore, 0);
  assert.equal(f.metadata.contrast, 0);
  assert.equal(f.metadata.sharpness, 0);
  assert.equal(worker.closed, 2);
  assert.equal(messages[1].count, 2);
  assert.equal(messages[1].oldestFrameId, 1);
  assert.equal(messages[1].normalizedMotionScore, 0);
  assert.ok(!('jpeg' in messages[1]) && !('gray' in messages[1]));
  advance(30000);
  expire();
  assert.equal(messages.at(-1).bytes, 0);
  await send(100);
  assert.equal(messages.at(-1).motionScore, null);
});

test('keyframe deduplication preserves coverage from all worker samples', async () => {
  const { send, advance, query, messages } = fixture();
  const options = { startMs: 1000, endMs: 2000, count: 4, strategy: 'keyframes' };
  for (let i = 0; i < 6; i++) {
    if (i) advance(200);
    await send(100);
  }
  await query(1, options);
  const first = messages.at(-1).result;
  assert.equal(first.frames.length, 1);
  assert.equal(first.coverage.partial, false);
  advance(1000);
  await send(100);
  await query(2, { ...options, endMs: 3000 });
  const second = messages.at(-1).result;
  assert.equal(second.coverage.partial, true);
  assert.equal(second.coverage.maxGapMs, 1000);
});

test('only requested JPEGs are returned, with deadlines and no raw gray arrays', async () => {
  const { send, query, messages, advance } = fixture();
  for (const v of [0, 100, 200]) { await send(v); advance(200); }
  const options = { startMs: 1000, endMs: 1200, count: 1, strategy: 'uniform' };
  await query(1, options);
  const { type, id, result } = messages.at(-1);
  assert.equal(type, 'result');
  assert.equal(id, 1);
  assert.equal(result.matched, 2);
  assert.equal(result.frames.length, 1);
  const [frame] = result.frames;
  assert.equal(await frame.jpeg.text(), '100');
  assert.equal(frame.expiresAtMs, 31200);
  assert.equal(frame.metadata.brightness, 100);
  assert.ok(!('gray' in frame));
  await query(2, { ...options, count: 0 });
  assert.equal(messages.at(-1).error, 'invalid');
  advance(30000);
  await query(3, options);
  assert.equal(messages.at(-2).result.frames.length, 0);
  assert.equal(messages.at(-1).count, 0);
  assert.equal(messages.at(-1).done, false);
  await send(50);
  assert.equal(messages.at(-1).count, 1);
});
