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

test('stalled video waits for a presentation, resumes once and cancels across restarts', async () => {
  const { camera, video, calls, ticks, track } = fixture();
  const callbacks = new Map();
  let id = 0;
  video.requestVideoFrameCallback = cb => { callbacks.set(id, cb); return id++; };
  video.cancelVideoFrameCallback = key => callbacks.delete(key);
  const present = async () => {
    assert.equal(callbacks.size, 1);
    const [[key, cb]] = callbacks;
    callbacks.delete(key);
    await cb();
  };
  await camera.start();
  const [tick] = ticks;
  const done = () => camera.active.worker.onmessage({ data: { done: true } });
  await present();
  assert.equal(calls.length, 1);
  tick(); // busy
  assert.equal(callbacks.size, 0);
  done();
  for (let i = 0; i < 10; i++) tick();
  assert.equal(calls.length, 1);
  assert.equal(id, 2); // no callback queue during the stall
  await present();
  assert.equal(calls.length, 2);
  done();
  tick();
  track.muted = true;
  await present();
  assert.equal(calls.length, 2);
  track.muted = false;
  tick();
  const [late] = callbacks.values();
  camera.stop();
  assert.equal(callbacks.size, 0);
  await camera.start();
  await late();
  assert.equal(calls.length, 2);
  await present();
  assert.equal(calls.length, 3);
  camera.stop();
});

test('without video callbacks, skip unchanged playback counters or a stalled media clock', async () => {
  for (const counters of [true, false]) {
    const { camera, video, calls, ticks } = fixture();
    video.currentTime = 1;
    const stats = { totalVideoFrames: 3, droppedVideoFrames: 0 };
    if (counters) video.getVideoPlaybackQuality = () => stats;
    await camera.start();
    const [tick] = ticks;
    camera.active.worker.onmessage({ data: { done: true } });
    if (counters) {
      video.currentTime++;
      stats.totalVideoFrames++;
      stats.droppedVideoFrames++;
    }
    await tick();
    assert.equal(calls.length, 1);
    stats.totalVideoFrames++;
    video.currentTime++;
    await tick();
    assert.equal(calls.length, 2);
    camera.stop();
  }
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

test('speech anchors use capture time, exclude hangover and ignore later transcript delays', async () => {
  const { camera, calls } = fixture();
  let time = 10000;
  camera.now = () => time;
  await camera.start();
  const block = level => { time += 100; camera.observeAudio(level, 100); };
  const ask = anchor => camera.query({ anchor, startOffsetMs: -2000, endOffsetMs: 1000, count: 2 });
  async function read(anchor) {
    const pending = ask(anchor), { query, id } = calls.at(-1);
    camera.active.worker.onmessage({ data: { type: 'result', id, result: { frames: [] } } });
    return { ...query, anchorMs: (await pending).anchorMs };
  }
  block(0.8); block(0);
  await assert.rejects(ask('user_speech_start'), /no-speech/);
  block(0.4); block(0.5); // 10.2–10.4 s
  assert.equal((await read('user_speech_start')).anchorMs, 10200);
  block(0); block(0); block(0.5); // brief pause, last voice at 10.7 s
  for (let i = 0; i < 4; i++) block(0);
  await assert.rejects(ask('user_speech_end'), /no-speech/);
  block(0);
  time += 4000;
  const result = await read('user_speech_end');
  assert.equal(result.anchorMs, 10700);
  assert.deepEqual([result.startMs, result.endMs], [8700, 11700]);
  assert.equal((await read('now')).anchorMs, 15200);
  assert.equal((await read('user_speech_start')).anchorMs, 10200);
  block(0.7); block(0.7);
  await assert.rejects(ask('user_speech_end'), /no-speech/);
  camera.resetSpeech();
  await assert.rejects(ask('user_speech_start'), /no-speech/);
  await assert.rejects(ask('asr_arrival'), /invalid/);
  camera.stop();
});

test('no microphone history crosses camera runs or a gap between isolated spikes', async () => {
  const { camera } = fixture();
  let time = 1000;
  camera.now = () => time;
  const ask = () => camera.query({ ...request, anchor: 'user_speech_start' });
  camera.observeAudio(1, 100);
  await camera.start();
  camera.observeAudio(1, 100);
  time += 1000;
  camera.observeAudio(1, 100);
  await assert.rejects(ask(), /no-speech/);
  time += 100;
  camera.observeAudio(1, 100);
  assert.equal(camera.active.speech.startMs, 1900);
  camera.stop();
  await camera.start();
  await assert.rejects(ask(), /no-speech/);
  camera.stop();
});
