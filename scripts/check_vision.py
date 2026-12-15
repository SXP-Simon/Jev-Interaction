"""Exercise the real call page and Worker with synthetic media and intercepted network traffic.

Install playwright>=1.48 and its Chromium, then run python scripts/check_vision.py.
Pass --channel chrome to use an installed Chrome instead. No server, keys or devices needed.
"""

import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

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
    stream = await getMedia(constraints); // Chromium fake camera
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


def check(page, retention):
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
                if file.parent == WEB and file.is_file() and urlsplit(request.url).query in ("", "lang=zh"):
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
    page.set_default_timeout(6000)
    page.goto(ORIGIN + "/?lang=zh")
    assert page.evaluate("tracks.length === 0")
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
    assert set(chunks) == {6400}
    assert len(controls) == 1 and set(controls[0]) == {"type", "profile", "language"} and controls[0]["type"] == "start"
    assert not errors, errors
    print(f"PASS - {len(chunks)} PCM blocks, only the start control, no image uploads, URLs and tracks released")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel")
    parser.add_argument("--retention", action="store_true", help="repeat 24 queries and wait a full cache lifetime")
    args = parser.parse_args()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=args.channel,
                                     args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
        try:
            check(browser.new_page(viewport={"width": 1440, "height": 900}), args.retention)
        finally:
            browser.close()
