const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

function fixture() {
  const track = { stop() { this.stopped = true; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const video = { readyState: 4, async play() {} };
  const calls = [], ticks = new Set(), state = [];
  const mediaDevices = { getUserMedia: async () => stream };
  class Worker {
    postMessage(message) { calls.push(message); }
    terminate() { this.terminated = true; }
  }
  const env = {
    Worker, OffscreenCanvas: class {}, navigator: { mediaDevices }, performance, setTimeout, clearTimeout,
    createImageBitmap: async () => ({ close() { this.closed = true; } }),
    setInterval(fn, ms) { assert.equal(ms, 200); ticks.add(fn); return fn; },
    clearInterval(fn) { ticks.delete(fn); },
  };
  env.window = env;
  runInNewContext(readFileSync(require.resolve('../jev_interaction/server/web/camera.js'), 'utf8'), env);
  const camera = new env.JevCamera(video, s => state.push(s));
  return { camera, mediaDevices, stream, track, video, state, calls, ticks, env };
}

test('one frame in flight, mute skips sampling and unplug stops the camera', async () => {
  const { camera, track, video, calls, ticks, state } = fixture();
  await camera.start();
  const [tick] = ticks, { worker } = camera.active;
  await tick();
  assert.equal(calls.length, 1);
  worker.onmessage({ data: { done: true } });
  track.muted = true;
  await tick();
  assert.equal(calls.length, 1);
  track.muted = false;
  await tick();
  assert.equal(calls.length, 2);
  assert.ok(calls[1].timestampMs >= calls[0].timestampMs);
  track.onended();
  assert.equal(video.srcObject, null);
  assert.ok(track.stopped && worker.terminated);
  assert.equal(ticks.size, 0);
  assert.equal(state.at(-1), 'failed');
});

test('permission granted after cancellation releases the late stream', async () => {
  const { camera, track, video, state } = fixture();
  const pending = camera.start();
  camera.stop();
  await pending;
  assert.ok(track.stopped);
  assert.equal(video.srcObject, null);
  assert.equal(state.at(-1), 'off');
});

test('permission denial leaves the camera ready for retry', async () => {
  const { camera, mediaDevices, state } = fixture();
  mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); };
  await camera.start();
  assert.equal(camera.active, null);
  assert.equal(state.at(-1), 'denied');
});

test('a late bitmap is closed and never handed to a new session', async () => {
  const { camera, env, calls } = fixture();
  let finish;
  env.createImageBitmap = () => new Promise(resolve => { finish = resolve; });
  await camera.start();
  camera.stop();
  const bitmap = { close() { this.closed = true; } };
  finish(bitmap);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(bitmap.closed);
  assert.equal(calls.length, 0);
});

const request = { startOffsetMs: -10000, endOffsetMs: -3000, count: 4 };

test('a local query freezes the interval and does not unlock an in-flight sample', async () => {
  const { camera, calls, ticks, state } = fixture();
  camera.now = () => 20000;
  await camera.start();
  const { worker } = camera.active;
  const result = camera.query(request);
  const { type, id, query } = calls.at(-1);
  assert.equal(type, 'query');
  assert.deepEqual({ ...query }, { startMs: 10000, endMs: 17000, count: 4, strategy: 'keyframes' });
  camera.now = () => 22000;
  await assert.rejects(camera.query(request), /unavailable/);
  worker.onmessage({ data: { type: 'result', id, result: { frames: [] } } });
  assert.equal((await result).anchorMs, 20000);
  assert.deepEqual(state, ['starting']);
  await [...ticks][0]();
  assert.equal(calls.length, 2);
  worker.onmessage({ data: { done: true } });
  await [...ticks][0]();
  assert.equal(calls.length, 3);
  camera.stop();
});

test('timeout, stale replies, query errors and shutdown leave no pending reader', async () => {
  const { camera, env, calls } = fixture();
  let timeout;
  env.setTimeout = fn => { timeout = fn; };
  await assert.rejects(camera.query(request), /unavailable/);
  await camera.start();
  const { worker } = camera.active;
  const lost = camera.query(request), old = calls.at(-1);
  timeout();
  await assert.rejects(lost, /timeout/);
  const retry = camera.query(request);
  worker.onmessage({ data: { type: 'result', id: old.id, result: { frames: ['stale'] } } });
  worker.onmessage({ data: { type: 'result', id: calls.at(-1).id, error: 'invalid' } });
  await assert.rejects(retry, /invalid/);
  assert.ok(!worker.terminated);
  const pending = camera.query(request);
  camera.stop();
  await assert.rejects(pending, /closed/);
  assert.ok(worker.terminated);
});
