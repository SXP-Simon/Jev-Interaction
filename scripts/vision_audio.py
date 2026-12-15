"""Paired browser-only audio regression check. No device, server or audio recordings."""

import json
from itertools import pairwise
from math import ceil
from pathlib import Path

WINDOW_MS = 16_000
PHASES = ("voice", "preview", "review", "slow-encode", "recovery")


def summarize(*, times, **sample):
    wall = sample["wallMs"]
    intervals = sorted(b - a for a, b in pairwise(times))
    # Include the two edges in the stall check. A stopped sender can have a good p95.
    gaps = [*intervals, times[0], wall - times[-1]] if times else [wall]
    return {
        **sample,
        "blocks": len(times),
        "blocksPerSec": round(1000 * len(times) / wall, 3),
        "p95Ms": round(intervals[ceil(0.95 * len(intervals)) - 1], 1) if intervals else None,
        "maxGapMs": round(max(gaps), 1),
    }


def regressions(phase, control, candidate):
    """Allow callback jitter, but fail on stalled clocks, lost PCM or a candidate-only slowdown."""
    if abs(control["startMs"] - candidate["startMs"]) > 250:
        yield "measurement windows started too far apart"
    for label, result in (("control", control), ("candidate", candidate)):
        wall, audio = result["wallMs"], result["audioMs"]
        if abs(wall - WINDOW_MS) > 1000 or audio < wall * 0.5:
            yield f"{label} clock stalled"
        if not result["blocks"] or result["maxGapMs"] > 1000:
            yield f"{label} PCM stalled"
        if result["nonSilent"] < 0.9 * result["blocks"]:
            yield f"{label} lost the synthetic input signal"
        # 3200 samples per block at 16 kHz. Allow for a partial block at either boundary.
        if abs(result["blocks"] - audio / 200) > max(2, audio / 200 * 0.05):
            yield f"{label} PCM count out of step with audio clock"
        active = label == "candidate" and phase in ("preview", "review", "slow-encode")
        reviewing = active and phase != "preview"
        if active:
            if result["frames"] < wall / 700 or result["maxInFlight"] != 1:
                yield "sampling stopped or frames queued"
        elif result["frames"] or result["maxInFlight"]:
            yield f"{label} unexpected capture"
        if reviewing:
            if result["reviews"] < wall / 350 or result["reviews"] < result["requests"] - 1:
                yield "insufficient completed reviews"
        elif result["requests"] or result["reviews"]:
            yield f"{label} unsolicited reviews"
    if candidate["blocksPerSec"] < control["blocksPerSec"] * 0.9:
        yield "candidate throughput more than 10% below control"
    if candidate["p95Ms"] is not None and control["p95Ms"] is not None and candidate["p95Ms"] > control["p95Ms"] + 120:
        yield "candidate p95 more than 120 ms above control"


def slow_clocks(phases):
    return [f"{phase}/{side}" for phase, pair in phases.items() for side, m in pair.items() if m["audioMs"] < 0.9 * m["wallMs"]]


def measure(control, candidate, phase):
    if phase == "preview":
        candidate.click("#cameraToggle")
        candidate.wait_for_function("Number(cameraFrames.textContent) >= 5")
    elif phase == "review":
        candidate.click("#cameraHistory summary")
    elif phase == "slow-encode":
        candidate.workers[0].evaluate("""() => {
            const encode = OffscreenCanvas.prototype.convertToBlob;
            OffscreenCanvas.prototype.convertToBlob = async function (...args) {
                await new Promise(resolve => setTimeout(resolve, 350));
                return encode.apply(this, args);
            };
        }""")
    elif phase == "recovery":
        candidate.click("#cameraStop")
        candidate.wait_for_function("!cameraPreview.srcObject && !jpegURLs.size && tracks[0].readyState === 'live'")

    start = control.evaluate("performance.timeOrigin + performance.now() + 500")
    for page in (control, candidate):
        review = page is candidate and phase in ("review", "slow-encode")
        page.evaluate("options => probe.arm(options)", {"start": start, "duration": WINDOW_MS, "review": review})
    results = []
    for page in (control, candidate):
        page.wait_for_function("probe.result !== null", timeout=WINDOW_MS + 5000)
        results.append(summarize(**page.evaluate("probe.result")))
    return results


def compare_audio(control, candidate, baseline, report):
    script = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
    for page in (control, candidate):
        page.evaluate(script)
        page.click("#call")
        page.wait_for_function("window.mic && probe.sent >= 5")
        page.evaluate("mic.offset.value = 0.1")
    print(f"\nPCM control / candidate, {WINDOW_MS / 1000:g} s per phase, control = {baseline or 'same checkout, camera off'}\n")
    print("| Phase | Blocks | Audio clock (s) | p95 (ms) | Longest gap (ms) | Frames | Reviews |")
    print("| --- | --- | --- | --- | --- | --- | --- |")
    phases, failures = {}, []
    for phase in PHASES:
        ref, test = measure(control, candidate, phase)
        phases[phase] = {"control": ref, "candidate": test}
        failures.extend(f"{phase} - {error}" for error in regressions(phase, ref, test))
        print(
            f"| {phase} | {ref['blocks']} / {test['blocks']} | {ref['audioMs'] / 1000:.2f} / {test['audioMs'] / 1000:.2f} "
            f"| {ref['p95Ms']} / {test['p95Ms']} | {ref['maxGapMs']} / {test['maxGapMs']} | {test['frames']} | {test['reviews']} |",
            flush=True,
        )
    if phases["slow-encode"]["candidate"]["frames"] >= 0.8 * phases["preview"]["candidate"]["frames"]:
        failures.append("slow encoder did not reduce camera sampling")
    for page in (control, candidate):
        page.click("#call")
        page.wait_for_function("tracks.every(t => t.readyState === 'ended')")
    slow = slow_clocks(phases)
    if slow:
        print("\nAudio clock below 90% of elapsed time in " + ", ".join(slow) + ". Treat these as relative measurements only.")
    if report:
        data = {"baseline": baseline, "phases": phases, "slowClocks": slow, "failures": failures}
        report.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    if failures:
        raise AssertionError("\n".join(failures))
    print("\nPASS - paired audio, review traffic and camera backpressure")
