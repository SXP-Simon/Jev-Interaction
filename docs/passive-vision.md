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
| [Camera](../jev_interaction/server/web/camera.js) | Requests video separately. Tries every 200 ms and skips while a bitmap is being copied or encoded. A query response cannot release the sampling lock. |
| [Worker](../jev_interaction/server/web/vision-worker.js) | Pairs a JPEG fitting within 640 × 480 with a 64 × 48 grayscale thumbnail, frame ID, capture time, dimensions and metrics. Regular preview updates carry only statistics. |
| [Frame ring](../jev_interaction/server/web/vision-core.js) | Keeps at most 150 frames, 30 seconds and 12 MiB of JPEG and grayscale payloads. At 100 KiB per JPEG plus 3 KiB per thumbnail, only 119 fit. At exactly 5 Hz the first and last are 23.6 seconds apart. Browser overhead is additional. |
| [History panel](../jev_interaction/server/web/vision-history.js) | Displays selected JPEGs via temporary Blob URLs. Revokes them on expiry, eviction, form changes, collapse or shutdown. The app neither persists nor uploads pictures. |

Queries expire old entries before matching the requested interval. An empty range stays empty. Choose a limit of 1–8 frames.

- **Uniform** spaces targets by capture time and permits similar views. A single result is the latest matching frame.
- **Keyframes** prioritizes clear views from settled stretches. Two samples are considered settled when at most 600 ms apart with at most 2% adjusted change. Thumbnail Laplacian variance ranks local detail. Spare slots can capture short, sharp appearances. Continuous motion allows candidates from the whole interval.
- Raw change counts pixels whose grayscale difference exceeds 28. Adjusted change uses the same threshold after subtracting each image's mean and multiplying by `40 / max(8, standard deviation)`. The keyframe selector skips views with under 0.5% adjusted difference from a chosen frame and favors uncovered time gaps. It returns chronological results and can return fewer than requested. These are heuristics. Similar grayscale values, small objects and events between samples can hide relevant changes.

## Verify

Run `node --test tests/*.test.cjs` with Node 22 or later. For a browser check with intercepted network requests, synthetic microphone activity and a simulated camera, run the following from the repository root.

```bash
python -m pip install "playwright>=1.48"
python -m playwright install chromium
python scripts/check_vision.py --retention
```

With Chrome installed, skip the Chromium installation and run `python scripts/check_vision.py --channel chrome --retention`. Omit `--retention` for a shorter check that skips 24 repeated queries and the expiration wait. Real-device call latency, power usage and long-session memory still require separate measurement.
