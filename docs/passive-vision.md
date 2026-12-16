[Back to README](../README.md) · [中文](passive-vision.zh-CN.md)

# Review recent camera frames on this device

A caller holds up a cup, speaks, then puts the cup away. The live preview now shows an empty desk. Local history lets the caller inspect the earlier view. The voice model receives no images and cannot answer questions about the scene.

## Try it

1. Run `jev-interaction serve` from an installation of this branch. Open the [call page](http://localhost:8080) in a browser with Worker and OffscreenCanvas support. Remote pages require HTTPS.
2. Select **Camera** and grant permission. Show an object for a couple of seconds and remove it. Preview and time-based review work without starting a call or configuring providers.
3. Expand **Local history**. Choose **Now**, enter `-10` and `0` seconds, set **Max frames** to `4`, choose **Keyframes** and select **Review**. The captions show capture offsets relative to your reference.
4. Try **Uniform** to see frames spaced out in time. Each request using **Now** has a new reference. To compare strategies over the same interval, use the same speech reference and stay quiet between requests.
5. Collapse the panel to discard the displayed results. Turning off the camera, hanging up or leaving the page also stops capture and discards the ring. The microphone can stay on when the camera is turned off.

### Review an interval around speech

Start a [configured call](setup.md) with the camera enabled. Speak and pause for at least half a second. Choose **Speech end (est.)** and enter `-3` and `1`. To include one second after speech, wait for that second to pass before reviewing. A query only reads available frames.

The camera and microphone meter use the same browser clock. Two consecutive blocks above 0.2 on the existing level meter establish the estimated start of the first block. After 500 ms of quiet, the last loud block's end becomes the end reference. A query made at 15.2 s for offsets −2 s to +1 s around an end at 10.7 s still searches 8.7–11.7 s. Both boundaries are inclusive. The vision code keeps only timing information from the meter. Noise, echoes and callback delays affect these estimates. They do not identify a speaker or precisely match server VAD boundaries.

## What happens on the device

| Component | Responsibility |
| --- | --- |
| [Camera](../jev_interaction/server/web/camera.js) | Requests video separately. Every 200 ms, waits for a new video presentation unless already waiting, copying or encoding. A query response cannot release the sampling lock. Browsers without frame callbacks fall back to playback counters or media time. These signals cannot detect a device resending frozen content as new frames. |
| [Worker](../jev_interaction/server/web/vision-worker.js) | Pairs a JPEG fitting within 640 × 480 with a 64 × 48 grayscale thumbnail, frame ID, capture time, dimensions and metrics. Regular preview updates carry only statistics. |
| [Frame ring](../jev_interaction/server/web/vision-core.js) | Keeps at most 150 frames, 30 seconds and 12 MiB of JPEG and grayscale payloads. At 100 KiB per JPEG plus 3 KiB per thumbnail, only 119 fit. At exactly 5 Hz the first and last are 23.6 seconds apart. Browser overhead is additional. |
| [History panel](../jev_interaction/server/web/vision-history.js) | Displays selected JPEGs via temporary Blob URLs. Revokes them on expiry, eviction, form changes, collapse or shutdown. The app neither persists nor uploads pictures. |

Queries expire old entries before matching the requested interval. An empty range stays empty. Choose a limit of 1–8 frames.

“Partial range” means the first or last matching sample is more than 200 ms from its requested boundary, or two consecutive samples are more than 600 ms apart. The Worker checks all matches before selection. Seeing only one keyframe from a continuous, static view is normal. Shorter gaps can still hide an event.

- **Uniform** spaces targets by capture time and permits similar views. A single result is the latest matching frame.
- **Keyframes** prioritizes clear views from settled stretches. Two samples are considered settled when at most 600 ms apart with at most 2% adjusted change. Thumbnail Laplacian variance ranks local detail. Spare slots can capture short, sharp appearances. Continuous motion allows candidates from the whole interval.
- Raw change counts pixels whose grayscale difference exceeds 28. Adjusted change uses the same threshold after subtracting each image's mean and multiplying by `40 / max(8, standard deviation)`. The keyframe selector skips views with under 0.5% adjusted difference from a chosen frame and favors uncovered time gaps. It returns chronological results and can return fewer than requested. These are heuristics. Similar grayscale values, small objects and events between samples can hide relevant changes.

## Verify

Run `node --test tests/*.test.cjs` with Node 22 or later. For unattended browser checks, run the following from the repository root with Python 3.12. Synthetic media and intercepted HTTP and WebSocket traffic let the tests run without devices, a server, credentials or manual input.

```bash
python -m pip install playwright==1.66.0
python -m playwright install --only-shell chromium
python scripts/check_vision.py --retention --audio --baseline-ref dev --report vision-audio.json
```

Use a locally available revision such as `origin/dev` if you have no local `dev`. Omit `--baseline-ref` to use this checkout with the camera off. Omit `--report` for console output only. With Chrome installed, skip Chromium installation and add `--channel chrome` to the check. Linux hosts missing system libraries can add `--with-deps` to the browser installation command.

| Command or option | What it verifies |
| --- | --- |
| `python scripts/check_vision.py` | A canvas camera shows a desk, a red cup during simulated speech, then the desk. After 3.5 seconds without the cup, the test checks for zero automatic queries. It reviews −3 to +1 seconds around estimated speech end and reads the cup region in the live preview and decoded JPEGs. The preview is empty, keyframes retain desk and cup, and uniform review shows a cup between two empty views. It also checks permission denial, cleanup and traffic. |
| Add `--retention` | Alternate strategies over 24 reviews, wait a full cache lifetime and check eviction, expiry and JPEG URL release. |
| Add `--audio` | Run two simultaneous calls. The control stays voice-only. The candidate spends 16 seconds each on voice alone, preview, reviews every 250 ms, the same reviews with 350 ms added to each encode, then recovery with the camera off. |

The default check also stops the canvas camera without muting its track. The cached frame ID and timestamp must stay fixed for two seconds. Repainting the same desk must resume sampling, and a review spanning the pause must show “Partial range”.

### Reading the audio comparison

Pairs are control / candidate. Frames and completed reviews refer to the candidate. The p95 column is the 95th percentile of intervals between PCM sends. The longest gap includes the edges of the measurement window. The test also checks 6,400-byte PCM blocks, non-silent input, actual review load, one frame in flight and reduced sampling during slow encoding.

Initial failure criteria include candidate throughput over 10% below control, p95 over 120 ms above control, or a gap over one second on either page. An audio clock advancing less than 90% of elapsed time is flagged, and less than 50% fails the check. Both pages can slow down together and still pass the relative comparison. This measures browser send cadence. Real devices, networks, servers and end-to-end call latency need separate measurement.

The [`vision-browser` job](../.github/workflows/tests.yml) runs all checks on PRs including drafts, and on pushes to `dev` and `main`. Its control loads the exact PR base commit or the pushed commit with the camera off. The run summary shows the table. The `vision-audio` artifact contains only aggregate JSON for seven days, with no pictures, audio or video. The job times out after ten minutes.
