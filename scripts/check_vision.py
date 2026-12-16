"""Exercise the real call page and Worker with synthetic media and intercepted network traffic.

Install playwright>=1.48 and its Chromium, then run python scripts/check_vision.py.
Pass --channel chrome to use an installed Chrome instead. No server, keys or devices needed.
"""

import argparse
import json
import subprocess
from contextlib import contextmanager
from mimetypes import guess_type
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright
from vision_audio import compare_audio

WEB = Path(__file__).resolve().parents[1] / "jev_interaction" / "server" / "web"
ORIGIN = "http://127.0.0.1:8080"

# Synthetic microphone levels let the same test cover speech and silence without recording.
DEVICES = """
window.tracks = [];
window.jpegURLs = new Set();
window.createdJPEGs = 0;
const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = blob => {
  const url = create(blob);
  if (blob.type === 'image/jpeg') { jpegURLs.add(url); createdJPEGs++; }
  return url;
};
URL.revokeObjectURL = url => { jpegURLs.delete(url); revoke(url); };
const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async constraints => {
  let stream;
  if (constraints.video) {
    if (constraints.audio !== false) throw Error('unexpected audio request');
    stream = window.testCamera ? testCamera() : await getMedia(constraints); // canvas or Chromium fake camera
  } else {
    const ctx = new AudioContext(), dest = ctx.createMediaStreamDestination();
    window.mic = ctx.createConstantSource();
    mic.offset.value = 0;
    mic.connect(dest);
    mic.start();
    await ctx.resume();
    stream = dest.stream;
  }
  tracks.push(...stream.getTracks());
  return stream;
};
"""


def check_retention(page):
    for i in range(24):
        page.select_option("#historyStrategy", "uniform" if i % 2 else "keyframes")
        page.click("#historyShow")
        page.wait_for_function("jpegURLs.size > 0 && jpegURLs.size <= 4")
    # Let even the newest visible JPEG reach its original deadline, without closing the panel.
    page.wait_for_timeout(31500)
    assert page.evaluate("jpegURLs.size === 0 && !historyFrames.children.length")
    ring = page.workers[0].evaluate("""() => ({
        count: history.size, bytes: history.bytes, oldest: history.at(0).frameId, newest: history.at(history.size - 1).frameId
    })""")
    assert 0 < ring["count"] <= 150 and 0 < ring["bytes"] <= 12 * 1024 * 1024 and ring["oldest"] > 1, ring
    print(f"Retention - {ring}, all {page.evaluate('createdJPEGs')} JPEG URLs released")


@contextmanager
def call_page(browser, baseline=None):
    """Isolate each call and reject unexpected traffic, including unsolicited images."""
    page = browser.new_page(viewport={"width": 1440, "height": 900}, service_workers="block")
    errors, chunks, controls = [], [], []
    responses = {"/api/health": {"ready": True, "voiceprint": "off"}, "/api/profiles": [], "/api/settings": {"ready": True, "steps": []}}

    def serve(route):
        request = route.request
        path = urlsplit(request.url).path
        if request.url.startswith(ORIGIN + "/"):
            if request.method == "GET":
                if path in responses:
                    return route.fulfill(json=responses[path])
                file = WEB / (path[1:] or "index.html")
                if file.parent == WEB and urlsplit(request.url).query in ("", "lang=zh"):
                    if baseline:
                        # Resolve every asset against the same commit, without changing the working tree.
                        data = subprocess.check_output(["git", "show", f"{baseline}:./{file.name}"], cwd=WEB, timeout=10)
                        return route.fulfill(body=data, content_type=guess_type(file.name)[0])
                    if file.is_file():
                        return route.fulfill(path=file)
            if request.method == "POST" and path == "/api/call-report":
                data = request.post_data_json
                if set(data) <= {"at", "ctx", "frames", "rate", "muted"} and len(request.post_data_buffer) < 150:
                    return route.fulfill(json={})
        errors.append(f"Unexpected request {request.method} {path}")
        route.abort()

    def socket(ws):
        if ws.url != ORIGIN.replace("http:", "ws:") + "/ws":
            errors.append("Unexpected WebSocket")
        ws.on_message(lambda data: chunks.append(len(data)) if isinstance(data, bytes) else controls.append(json.loads(data)))

    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", serve)
    page.route_web_socket("**/*", socket)
    page.add_init_script(DEVICES)
    page.set_default_timeout(10000)
    try:
        page.goto(ORIGIN + "/?lang=zh")
        assert page.evaluate("tracks.length === 0")
        yield page, chunks, controls
        assert not errors, errors
        assert set(chunks) == {6400}, set(chunks)
        assert len(controls) == 1 and set(controls[0]) == {"type", "profile", "language"} and controls[0]["type"] == "start"
        assert page.evaluate("tracks.every(t => t.readyState === 'ended') && !window.cameraPreview?.srcObject && !jpegURLs.size")
        assert not page.workers
    finally:
        page.close()


def check(page, chunks, controls, retention):
    page.click("#cameraToggle")
    page.wait_for_function("Number(cameraFrames.textContent) >= 4")
    page.focus("#cameraHistory summary")
    page.keyboard.press("Space")
    page.fill("#historyFrom", "1")
    page.click("#historyShow")
    page.wait_for_function("historyStatus.textContent.includes('起点')")
    page.fill("#historyFrom", "-30")
    page.fill("#historyTo", "-29")
    page.click("#historyShow")
    page.wait_for_function("historyStatus.textContent.includes('没有缓存') && jpegURLs.size === 0")
    page.fill("#historyTo", "0")
    page.select_option("#historyAnchor", "user_speech_end")
    page.click("#historyShow")
    page.wait_for_function("historyStatus.textContent.includes('麦克风')")
    assert not controls and not chunks
    page.click("#call")
    page.wait_for_function("window.mic && mic.context.state === 'running'")
    page.evaluate("mic.offset.value = 0.1")
    page.wait_for_timeout(900)
    page.evaluate("mic.offset.value = 0")
    page.wait_for_timeout(1200)
    before = len(chunks)
    page.select_option("#historyStrategy", "uniform")
    page.fill("#historyFrom", "-2")
    page.click("#historyShow")
    page.wait_for_function("jpegURLs.size === 4 && [...historyFrames.querySelectorAll('img')].every(i => i.naturalWidth > 0)")
    assert page.evaluate("historyFrames.querySelector('img').src.startsWith('blob:')")
    assert page.evaluate("historyFrames.querySelector('figcaption').textContent.startsWith('-')")
    page.fill("#historyFrom", "0.2")
    page.fill("#historyTo", "0.6")
    page.click("#historyShow")
    page.wait_for_function("jpegURLs.size > 0 && historyFrames.textContent.includes('+')")
    page.select_option("#historyAnchor", "now")
    page.fill("#historyFrom", "-10")
    page.fill("#historyTo", "0")
    page.select_option("#historyStrategy", "keyframes")
    page.click("#historyShow")
    page.wait_for_function("jpegURLs.size > 0 && jpegURLs.size <= 4")
    assert "部分时段" in page.inner_text("#historyStatus")
    page.click('[data-lang="en"]')
    assert "Partial range" in page.inner_text("#historyStatus")
    page.click('[data-lang="zh"]')
    page.set_viewport_size({"width": 375, "height": 812})
    assert page.evaluate("cameraPanel.scrollHeight === cameraPanel.clientHeight && cameraPanel.scrollWidth === cameraPanel.clientWidth")
    if retention:
        check_retention(page)
        page.click("#historyShow")
        page.wait_for_function("jpegURLs.size > 0")
    page.click("#cameraHistory summary")
    page.wait_for_function("jpegURLs.size === 0")
    page.wait_for_timeout(500)
    assert len(chunks) > before
    page.click("#cameraStop")
    page.wait_for_function("tracks[0].readyState === 'ended' && tracks[1].readyState === 'live'")
    after = len(chunks)
    page.wait_for_timeout(600)
    assert len(chunks) > after
    page.click("#cameraToggle")
    page.wait_for_function("Number(cameraFrames.textContent) >= 2")
    page.click("#cameraHistory summary")
    page.click("#historyShow")
    page.wait_for_function("jpegURLs.size > 0")
    page.click("#call")
    page.wait_for_function("tracks.every(t => t.readyState === 'ended') && cameraPanel.hidden && !cameraPreview.srcObject && !jpegURLs.size")
    assert not page.workers
    page.evaluate("""() => {
        navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
    }""")
    page.click("#cameraToggle")
    page.wait_for_function("cameraHint.textContent.includes('权限') && !cameraPanel.hidden")


def review_cup(page, strategy):
    page.select_option("#historyStrategy", strategy)
    page.click("#historyShow")
    page.wait_for_function("!historyShow.disabled && historyFrames.children.length > 0")
    images = page.eval_on_selector_all("#historyFrames img", """async images => {
        await Promise.all(images.map(i => i.decode()));
        return images.map(i => [parseFloat(i.nextElementSibling.textContent), scene.hasCup(i), jpegURLs.has(i.src)]);
    }""")
    times = [t for t, _, _ in images]
    assert times == sorted(times) and all(-3 <= t <= 1 and local for t, _, local in images), images
    assert not page.evaluate("scene.hasCup(cameraPreview)")
    return [visible for _, visible, _ in images]


def check_stall(page):
    # Stop painting without muting the track. Allow the last presentation and JPEG to finish.
    page.evaluate("scene.paused = true")
    page.wait_for_timeout(500)
    worker = page.workers[0]
    latest = """() => {
        const f = history.at(history.size - 1);
        return [f.frameId, f.timestampMs];
    }"""
    before = worker.evaluate(latest)
    page.wait_for_timeout(2000)
    after = worker.evaluate(latest)
    assert page.evaluate("cameraPreview.readyState >= 2 && !cameraPreview.srcObject.getVideoTracks()[0].muted")
    assert before == after, (before, after)

    # Repaint the same empty desk. Fresh presentations must count even with identical pixels.
    count = page.evaluate("Number(cameraFrames.textContent)")
    page.evaluate("scene.paused = false")
    page.wait_for_function(f"Number(cameraFrames.textContent) >= {count + 4}")
    page.select_option("#historyAnchor", "now")
    page.fill("#historyFrom", "-6")
    page.fill("#historyTo", "0")
    page.select_option("#historyStrategy", "keyframes")
    page.click("#historyShow")
    page.wait_for_function("!historyShow.disabled && historyStatus.textContent.includes('部分时段')")
    # Verify the gap is internal to the query, not a missing left or right edge.
    start, end = page.evaluate("() => { const q = scene.queries.at(-1); return [q.startMs, q.endMs]; }")
    assert start < before[1] and after[1] + 2000 < end, (start, before, end)
    print(f"Stall - frame {before[0]} unchanged for 2 s, sampling resumed, partial history reported")


def check_cup(page, chunks, controls):
    page.evaluate(Path(__file__).with_name("vision_cup.js").read_text(encoding="utf-8"))
    page.click("#call")
    page.wait_for_function("window.mic && mic.context.state === 'running'")
    page.click("#cameraToggle")
    page.wait_for_function("Number(cameraFrames.textContent) >= 12 && !scene.hasCup(cameraPreview)")
    page.evaluate("scene.visible = true")
    page.wait_for_function("scene.hasCup(cameraPreview)")
    page.wait_for_timeout(450)
    page.evaluate("mic.offset.value = 0.1")
    page.wait_for_timeout(900)
    stop = page.evaluate("() => { mic.offset.value = 0; return performance.timeOrigin + performance.now(); }")
    page.wait_for_timeout(450)
    page.evaluate("scene.visible = false")
    page.wait_for_function("!scene.hasCup(cameraPreview)")
    # Wait until a query anchored at 'now' would miss the cup completely.
    page.wait_for_timeout(3500)
    changes = page.workers[0].evaluate("""() => Array.from({ length: history.size }, (_, i) =>
        history.at(i).metadata.motionScore).filter(x => x > 0.02).length""")
    assert changes >= 2 and len(controls) == 1 and chunks, changes
    page.click("#cameraHistory summary")
    page.select_option("#historyAnchor", "user_speech_end")
    page.fill("#historyFrom", "-3")
    page.fill("#historyTo", "1")
    page.fill("#historyCount", "4")
    assert page.evaluate("!scene.queries.length && !createdJPEGs && !historyFrames.children.length")
    keys = review_cup(page, "keyframes")
    assert keys == [False, True], keys
    uniform = review_cup(page, "uniform")
    assert len(uniform) == 4 and not uniform[0] and any(uniform[1:3]) and not uniform[-1], uniform
    first, second = page.evaluate("scene.queries")
    assert first["strategy"] == "keyframes" and second == {**first, "strategy": "uniform"}, (first, second)
    assert first["endMs"] - first["startMs"] == 4000 and abs(first["endMs"] - 1000 - stop) < 500, first
    check_stall(page)
    page.click("#call")
    page.wait_for_function("tracks.every(t => t.readyState === 'ended') && !jpegURLs.size")
    print(f"Cup - {changes} changes, 0 automatic queries, live empty, keyframes={keys}, uniform={uniform}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel")
    parser.add_argument("--retention", action="store_true", help="repeat 24 queries and wait a full cache lifetime")
    parser.add_argument("--audio", action="store_true", help="compare PCM delivery in two simultaneous calls")
    parser.add_argument("--baseline-ref", help="local Git revision for the audio-only control (default: this checkout, camera off)")
    parser.add_argument("--report", type=Path, help="write audio comparison metrics to JSON, without media")
    args = parser.parse_args()
    if not args.audio and (args.baseline_ref or args.report):
        parser.error("--baseline-ref and --report require --audio")
    baseline = None
    if args.baseline_ref:
        baseline = subprocess.check_output(
            ["git", "rev-parse", "--verify", "--end-of-options", args.baseline_ref + "^{commit}"], cwd=WEB, text=True, timeout=10
        ).strip()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=args.channel,
                                     args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
        try:
            with call_page(browser) as (page, chunks, controls):
                check_cup(page, chunks, controls)
            with call_page(browser) as (page, chunks, controls):
                check(page, chunks, controls, args.retention)
            print(f"PASS - {len(chunks)} PCM blocks in the lifecycle test, only start controls, no uploads, URLs and tracks released")
            if args.audio:
                with call_page(browser, baseline) as (control, _, _), call_page(browser) as (candidate, _, _):
                    compare_audio(control, candidate, baseline, args.report)
        finally:
            browser.close()
