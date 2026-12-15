const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

test('worker pairs JPEG and gray samples, reports stats only and expires frames while idle', async () => {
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
  await send(0);
  assert.equal(messages[0].motionScore, null);
  elapsed = 200;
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
  assert.equal(closed, 2);
  assert.equal(messages[1].count, 2);
  assert.ok(!('jpeg' in messages[1]) && !('gray' in messages[1]));
  elapsed += 30000;
  expire();
  assert.equal(messages.at(-1).bytes, 0);
  await send(100);
  assert.equal(messages.at(-1).motionScore, null);
});
