# Call Vision & Idle Character Actions

Optional opt-in camera vision for full-duplex voice calls. Voice-only calls remain untouched when `VISION_MODEL` is not configured or while the caller's camera is off.

## Data Flow

1. **Opt-in browser camera (`server/web/camera.js`)**: Shown only when the server reports `camera_available: true`. Declining or closing the camera never affects microphone audio. Frames are captured at ~5 FPS (<= 640 px, <= 96 KB JPEG) and sent over the existing `/ws` connection as `camera_frame` messages.
2. **Bounded RAM frame buffer (`vision/buffer.py`)**: Keeps ~5 FPS (190 ms minimum interval) and at most 8 s / 42 JPEG frames in memory for one camera epoch. Clears immediately on camera off, >1.5 s stream stall, or hangup. An 80x45 grayscale pre-filter detects scene changes and increments `revision` even during the 8 s active observation cooldown so stale observations cannot be reused after the scene changes.
3. **Stateless vision observer (`adapters/vision.py`)**:
   - Validates frame count (1..9), strictly decreasing `age_ms` within `[0, 8500)`, rotation (`0/90/180/270`), byte size, and mutual exclusion of `question` vs `focus_context`.
   - Applies exposure-compensated 160x90 local frame-difference filtering (plus optional MediaPipe Pose Lite upper-body landmarks when `VISION_POSE_MODEL` is set) before querying the VLM on routine glimpses.
   - Supports CPU-only `presence_only` checks (`present` / `unknown`) without calling the VLM.
   - Calls any OpenAI-compatible multimodal endpoint (`VISION_BASE_URL` / `VISION_API_KEY` / `VISION_MODEL`, falling back to `LLM_BASE_URL` / `LLM_API_KEY`) with reasoning disabled where supported and structured JSON output (`{observation, significant, needs_detail}`).
4. **60 s text timeline & Jev attention (`vision/timeline.py`, `vision/attention.py`)**:
   - Retains at most 60 s and 12 text-only observations per camera epoch (never stores images, wiped on camera off/stall/hangup).
   - **Spoken turns (`decisions/turn.py`)**: Jev classifies `vision` (`inspect` / `relate` / `talk`) and optional `evidence` (`enough` / `focus` / `skip`). Fresh observations (<4 s, same epoch, unchanged scene `revision`) are reused without a new VLM call; otherwise up to 9 frames are sampled for a focused look (with an English/Chinese `explicit_look` short-phrase fallback and graceful `unclear` fallback on timeout/error).
   - **Proactive glimpses (`session.py`)**: Motion-triggered glimpses (up to 6 frames, 8 s cooldown) are judged by Jev (`attention` + `visual-strategy`, plus optional `focus` when `needs_detail` is true) into `ignore`, `hold`, `blend`, or `speak`, or a single bounded 3-frame closer look (20 s cooldown, no third pass). Proactive speech waits for a natural gap and consults `visual-floor` so it never interrupts the caller.
   - **Camera-opened greeting & quiet presence (`decisions/quiet.py`)**: Opening the camera offers a warm acknowledgment (`camera-invitation`). Quiet check-ins run a single-frame `presence_only` check so a visible caller is never mistaken for an unanswered hang-up.
5. **Ephemeral responder context**: When the camera is live, `prompts/vision/camera.md` is appended to the outbound system prompt and the single-turn JSON camera record is injected into the outbound user message only — never persisted into `Ledger.turns` or call history.

## Idle Character Actions (`vision/actions.py`)

Opt-in via `Config(vision_idle_actions=True)` (disabled by default so support, tutor, interviewer, and coding-agent profiles stay neutral). During natural video-call lulls (>= `check_min_quiet_s`, normal pace, no active speech, safe-hold, quiet mode, or fresh visual event), Jev may select `idle=whistle` or `idle=space`:
- `whistle` synthesizes a 710 ms breathy whistle locally as PCM16 WAV and plays it over the `listen` channel (`/tts/{id}`) with zero external TTS requests.
- Client playback receipts (`action_playback`: `playing` / `interrupted` / `completed`) are matched by internal receipt ID. Speaking over an active action immediately emits `stop_action` and marks `user_started_during: true`.
- Finished actions remain visible to Jev (`action-turn`) and the responder (`after-whistle` / `action-live`) for at most 15 s and are consumed once used.

## Environment Settings

- `VISION_MODEL`: Enables call vision when set (e.g. `grok-4.3`).
- `VISION_BASE_URL` / `VISION_API_KEY`: Vision endpoint and key (fall back to `LLM_BASE_URL` / `LLM_API_KEY`).
- `VISION_TIMEOUT_S`: VLM request timeout in seconds (default `3.2`).
- `VISION_POSE_MODEL`: Optional path to a MediaPipe Pose Lite `.task` model for CPU pose presence/motion checks.
- `JEV_VISION`: Optional adapter override (`openai-compatible` by default; `off` disables vision).
- `JEV_CALL_VISION_TOKEN`: Enables the stateless Bearer-authenticated `POST /api/call/vision` route when non-empty.

## Privacy & Offline Sample Builder

- Camera frames live only in RAM for <= 8 s and are cleared on camera off, >1.5 s stall, or hangup.
- Images are never written to `Ledger.turns`, call logs, or disk; vision logs record only mode, frame count, status, and token usage.
- Enabling a camera during a call never grants training consent. For separate, explicitly consented test clips, `tools/call_vision_sample.py` builds 8-frame 160x90 grayscale + `int16` delta `.npz` windows offline without calling any model:

```bash
python tools/call_vision_sample.py --training-consent --label body --output /path/to/clip.npz frame-{1..8}.jpg
```
