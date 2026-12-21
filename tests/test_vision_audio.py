"""Deterministic negative controls for the browser audio benchmark. No Playwright needed."""

import pytest

from scripts.vision_audio import WINDOW_MS, regressions, slow_clocks, summarize


def sample(interval=200, missing_tail_ms=0):
    times = list(range(100, WINDOW_MS - missing_tail_ms, interval))
    return summarize(
        times=times,
        startMs=0,
        wallMs=WINDOW_MS,
        audioMs=len(times) * 200 + missing_tail_ms,
        nonSilent=len(times),
        frames=0,
        maxInFlight=0,
        requests=0,
        reviews=0,
    )


def test_shared_slowdown_is_reported_but_candidate_only_slowdown_fails():
    slower = sample(300)
    assert slower["p95Ms"] == 300 and slower["blocksPerSec"] < 4
    assert slow_clocks({"voice": {"control": slower, "candidate": slower}}) == ["voice/control", "voice/candidate"]
    assert not list(regressions("voice", slower, slower))
    assert any("throughput" in error for error in regressions("voice", sample(), slower))


def test_missing_tail_fails_even_with_a_normal_p95():
    ref = sample()
    cutoff = sample(missing_tail_ms=2000)
    assert cutoff["p95Ms"] == 200 and cutoff["maxGapMs"] > 2000
    assert "candidate PCM stalled" in regressions("voice", ref, cutoff)


@pytest.mark.parametrize(
    ("fault", "expected"),
    [
        ({"nonSilent": 0}, "input signal"),
        ({"audioMs": 1000}, "clock stalled"),
        ({"audioMs": WINDOW_MS - 2000}, "count out of step"),
        ({"startMs": 500}, "windows"),
        ({"p95Ms": 400}, "p95"),
        ({"maxInFlight": 2}, "queued"),
        ({"frames": 0}, "sampling stopped"),
        ({"reviews": 0}, "completed reviews"),
    ],
)
def test_busy_camera_must_apply_load_without_interrupting_audio(fault, expected):
    ref = sample()
    busy = {**ref, "frames": WINDOW_MS // 400, "maxInFlight": 1, "requests": WINDOW_MS // 250, "reviews": WINDOW_MS // 250 - 1}
    assert not list(regressions("slow-encode", ref, busy))
    assert any(expected in error for error in regressions("slow-encode", ref, {**busy, **fault}))
