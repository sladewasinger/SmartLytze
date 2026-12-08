# Camera-based gesture lighting — engineering handoff

**Planned kickoff:** Saturday, December 5, 2026. **Status:** design only; no implementation or camera tests yet.

## 1. Objective and constraints

Build a local system that detects three claps, tracks a person's pointing gesture, identifies the intended light in a calibrated 3D room, and toggles it through Home Assistant. It should work for guests without enrollment or body measurements. Use a camera-agnostic RTSP interface throughout; start with one existing Wyze V2 camera for the prototype; add a second only if measured accuracy warrants it. Use the camera’s built-in microphone as the default clap trigger, with one power cord per room and no separate sound sensor. No long USB cables, dedicated depth cameras, Blender dependency, cloud inference, custom model training, or new hardware unless necessary.

Target 10–15° pointing accuracy initially; prioritize correct light selection over centimeter-perfect motion capture. Several-inch errors may be acceptable when fixtures are separated, but accuracy and one-afternoon completion are not guaranteed.

## 2. Architecture

- Existing Dell Precision 5820 Ubuntu server, Xeon W-2235 (6 cores), 32 GB RAM, no substantial discrete GPU.
- **Camera interface (brand-agnostic):** Any compatible camera with local RTSP video and microphone audio, supported codecs, and sufficient image quality can be registered by stream URL and room ID. Wyze V2 with Thingino is the initial test hardware; Reolink with native RTSP is another candidate requiring no third-party firmware if its model supports the needed streams. Do not hardcode vendor-specific URLs, credentials, firmware, or processing logic. Discover stream capabilities with ffprobe; use Wi-Fi or Ethernet/PoE as available.
- **Web application:** TypeScript, Node.js, Three.js; suggested Vite + React or Vue, with Fastify or Express API. Angular is not preferred. Framework choice is flexible. Use browser-based 3D editing instead of Blender.
- **Vision worker:** Python, OpenCV, MediaPipe Pose Landmarker pretrained model, NumPy. Python is the recommended implementation for existing CV libraries; keep application orchestration in Node/TypeScript. Communicate over internal HTTP or WebSocket.
- **Storage:** SQLite for room/device metadata and event index; JSON/JSONL for portable calibration and replay data. Persist on Docker volumes.
- **Local runtime:** Docker Compose; web/API service and Python vision service. Expose web UI on trusted LAN only; RTSP connections originate from the vision worker to cameras, not an inbound RTSP port on the server. No public port forwarding.
- **Home Assistant:** local REST API using protected credentials; dry-run by default.

Data flow: camera RTSP → Python frame capture → MediaPipe landmarks → OpenCV camera/room transform → pointing selection → Node orchestration → Home Assistant. WebSocket telemetry → Three.js live visualization/replay. Camera RTSP audio → FFmpeg audio decoding → per-camera three-clap detector → room-scoped inference trigger. Keep audio monitoring active while pose inference is idle; continuous inference is optional for debug mode.

## 3. Saturday: first working prototype

### Step 1 — Prepare one camera (Wyze-specific flashing only if needed)
1. For Wyze, identify the exact Wyze model, board revision and supported Thingino installation method. Check official project documentation before flashing; back up original firmware if supported. Do not flash an incompatible image. For a camera with native RTSP (e.g. a compatible Reolink), skip flashing and enable its native stream and microphone instead.
2. Connect the camera to Wi-Fi, enable RTSP and change default credentials. Give it a DHCP reservation.
3. Test stream using VLC or FFmpeg/ffprobe from Ubuntu. Record resolution, frame rate, video/audio codecs and observed latency. Use ffprobe to confirm an audio track and record a short local sample to verify the built-in microphone captures claps reliably. Keep camera fixed after calibration.
4. Place it high enough to see the user's feet and arms, with good coverage of likely pointing positions. Avoid severe backlight and occlusion. Test infrared night mode separately.

### Step 2 — Build minimal capture and pose worker
1. Create a repo and Docker Compose skeleton; pin dependency versions after compatibility tests. Download the MediaPipe Pose Landmarker model (start with Lite, compare Full if needed).
2. Open the RTSP stream with OpenCV/FFmpeg, reconnect on failure, and keep only recent frames to avoid latency buildup.
3. Run MediaPipe in video mode using monotonically increasing timestamps. Start with 5–10 inference FPS, then benchmark. Keep capture/decode and inference independently measurable.
4. Export all 33 image landmarks (normalized coordinates converted to pixels) and estimated hip-relative world landmarks (meters), visibility/presence where available. Draw a 2D skeleton overlay to confirm tracking before pursuing 3D.
5. Make a manual record button or CLI trigger; do not implement claps until core tracking is demonstrated.

### Step 3 — Calibrate camera intrinsics
1. Print a large ChArUco board at known scale, mount flat, and measure actual square/marker dimensions. Keep the board definition and dictionary in config.
2. Capture diverse views: different angles, distances and locations across image, at the production resolution. Start with 15–30 good samples as a guideline, not a hard rule.
3. Detect board corners and calibrate lens using OpenCV. Store intrinsic matrix K, distortion coefficients, image dimensions, board parameters and reprojection error.
4. Review per-image residuals and reject poor views; validate on held-out board images. Changing resolution, crop, zoom or lens configuration may invalidate calibration.

### Step 4 — Establish room coordinates and camera extrinsics
1. Measure room length, width and ceiling height using laser tape. A rectangular box is adequate for most rooms; detailed furniture geometry is optional. Use meters internally.
2. Choose a physical floor corner as origin (even if obstructed by furniture). Use a consistent right-handed room frame; e.g. X along one wall, Y along the other, Z up. Convert explicitly to Three.js Y-up coordinates.
3. Mount the board flat and level on any visible wall, away from furniture. Measure horizontal distance from known corner and vertical distance above floor to a defined board corner. Specify wall, board orientation, and any offset from wall. The app computes its known 3D corner coordinates.
4. Capture a clear board image. OpenCV solvePnP estimates the board/room-to-camera transform using known 3D points, 2D image corners and intrinsics. Invert the transform to obtain camera pose in room coordinates. For planar ambiguity, check candidate solutions, positive depth, plausible camera placement and reprojection; use another known board location if necessary.
5. Automatically render the virtual camera and its frustum. Compare virtual projected landmarks or room reference points against the real image. Remove the board after successful calibration. Recalibrate if camera moves.

### Step 5 — Recover person position in the room
MediaPipe's world landmarks are estimated, hip-centered coordinates, NOT measured room-space depth. A single RGB/IR camera cannot uniquely determine arbitrary metric depth without assumptions.

Implement and compare two methods:
- **Floor anchor (preferred when feet visible and grounded):** undistort foot/heel/toe pixels, back-project through calibrated camera and intersect rays with known floor plane. Use reliable planted contacts; reject lifted feet, occlusion and near-parallel rays. Fit/align the estimated skeleton to these anchors, using the model's joint offsets and optionally estimated scale. This supplies a metric reference without asking guest height.
- **PnP fallback/alternative:** use MediaPipe's estimated 3D joints and corresponding 2D pixel locations as solvePnP inputs. Fit reliable landmarks, reject outliers, inspect reprojection residuals, and transform results from camera to room frame. Estimated body scale directly affects depth; model outputs are correlated and reprojection alone cannot prove accuracy. Avoid double rotations and verify axes with known poses.

Optionally combine both estimates, stabilize with temporal filtering, and use known floor contact to refine scale. Do not require user height or arm measurements; optional measurements are diagnostic only. Sitting or hidden feet may need PnP fallback or rejection. Test before adding another camera.

### Step 6 — Pointing and light selection
1. Detect extended arm using joint angles, confidence and temporal stability. Baseline ray origin = wrist; direction = normalize(wrist − elbow). Test shoulder-to-wrist and index-finger direction (MediaPipe Hands if needed) against baseline; forearm direction may not match intended pointing.
2. Represent each light as a sphere or box with room-space center, size, optional orientation and Home Assistant entity ID. Include fixtures on ceiling or walls, not just floor plan coordinates.
3. Use ray/sphere or ray/box intersection, or score targets by angle between pointing direction and wrist-to-target vector. Consider a 10–15° acceptance cone (half-angle, configurable), not a claim of measured accuracy. Reject targets behind the wrist.
4. Aggregate across multiple confident frames over a short gesture window; choose one stable winner. Avoid toggling on every frame. Reject ambiguous results when top targets are too close in score. Log all candidate scores and why selections were rejected.
5. At 6 ft distance, angular errors of 1°, 5°, 10° give approximately 1.3, 6.3, 12.7 inches lateral displacement respectively, before origin error. Fixture separation as seen from the person matters more than absolute separation alone.

### Step 7 — Visualize and validate
Create a minimal Three.js view of the room, lights, camera/frustum, 33 landmarks and skeletal connections, pointing ray/cone, and selected target. Display raw and filtered positions, visibility and timestamps. Allow orbit, pan, camera view, pause and frame stepping. Draw floor intersection and ceiling hit when available.

Measure test points on floor and known targets on ceiling/wall. Record pointing from several locations, directions, both arms, different lighting and users. Compare inferred floor position, angular error (against known target), target hit rate, false activations, rejection rate and latency. Log median and 95th-percentile errors. Separate anatomical pointing error from tracking error where possible. Proposed initial acceptance: at least 90% correct selections on a representative set, no wrong-light toggles during dry-run review; refine with more trials and guests. This is a proposed benchmark, not an agreed guarantee.

## 4. Full reusable TypeScript web app

Build the setup harness after (or alongside a minimal version of) the vision proof of concept. No manual scripts required for subsequent rooms.

### Room editor
- Create house, add rooms independently, name them, enter length/width/height; optionally support arbitrary polygon floor plans later.
- Store room-local coordinates and optional house-level room transforms. Use explicit meters and axes.
- Add/edit light boxes or spheres with numeric placement controls and drag handles; associate Home Assistant entity IDs (optionally fetch available lights from API).
- Add camera with name and RTSP URL, test connection, show live preview, audio-track status, microphone level and clap-trigger test; secrets stored server-side, never sent back to browser. Browser uses proxied JPEG/MJPEG or WebRTC preview, not direct RTSP.
- Export/import versioned room JSON, validate, and activate individual rooms on the local server. Config reload must be atomic; keep last-known-good config. Support multiple cameras per room in schema from day one.

### Camera calibration wizard
- Select room and camera; show connection status and video preview.
- Select/print board template, enter measured board dimensions.
- Intrinsics capture mode with feedback for corner coverage, sample quality and errors.
- Extrinsics mode: select wall, enter board offsets/height/orientation, capture image, calculate room-space camera position automatically. Show virtual camera/frustum and real-vs-projected verification. Save calibration only after review.
- Mark calibration stale if camera resolution or mount changes; provide recalibration button. No manual camera coordinates or scripting needed.

### Live and replay tools
- Live WebSocket skeletal telemetry and optional 2D video overlay, selected room and camera, inference toggle.
- Record a gesture for a few seconds; replay timeline with original timestamps, play/pause, scrub, step, playback speed, target highlighting and confidence overlays.
- Store skeleton telemetry without raw footage by default; optional short diagnostic capture with explicit enablement and retention limit. Room configuration and calibration version must accompany recording to ensure reproducibility.
- Provide dry-run toggle, target-selection logs, latency and resource metrics. Support configuration snapshots, deletion and export.

## 5. Built-in camera audio trigger and live home-lab integration

After manual gesture testing works, test the following live on the same home server; there is no separate production release or deployment phase:
1. **Default and preferred audio source: the registered camera’s built-in microphone via RTSP (Thingino for the initial Wyze test).** No separate sound sensor or ESP32 is planned. Verify an actual usable audio track with ffprobe, then use FFmpeg to decode it to mono PCM (e.g. 16 kHz). Continuously monitor short audio windows for sharp transients using adaptive noise-floor/energy thresholds, optional spectral features, minimum separation and a configurable three-clap timing pattern. Emit one timestamped trigger per valid sequence and apply a cooldown. Test TV/music, speech and distant claps for false positives. If the exact camera/firmware cannot provide usable audio, investigate configuration or another existing camera first; an external microphone is a fallback only.
2. Keep audio detection running continuously for each camera, with the pose model loaded but idle. Maintain a warm video stream or a short bounded timestamped buffer to avoid RTSP startup delays; trigger approximately 3 seconds of pose inference after three claps, then return to idle. Tune timing and measure audio/video skew using stream timestamps where available. Each camera belongs to a room ID, so the audio trigger selects that room’s video and light candidates. If adjacent rooms hear the same clap sequence, deduplicate across rooms and compare normalized audio strength and visible pointing evidence; reject ambiguity rather than toggling multiple rooms. No dedicated room-location sensor required.
3. Identify one confident target and send one Home Assistant `light.toggle` call (or appropriate configured action) per event. Require enabled room, confidence threshold, debounce, cooldown, no ambiguous target. Handle network failures without blindly retrying toggle (could reverse the intended state).
4. Use LAN-only API and least-privilege Home Assistant credentials where practical. Protect RTSP credentials and HA token; redact logs. Disable cloud access if appropriate; camera VLAN and firewall rules are recommended. Respect guest privacy and disclose camera use.
5. Benchmark CPU with one and several cameras. Streaming still incurs decode/network cost even if inference is gated. Prefer low-resolution substreams if accuracy remains adequate; limit workers and drop stale frames. No GPU required to begin, but capacity is unverified.

## 6. Proposed repository layout

```text
gesture-lighting/
  apps/web/              # TypeScript + Three.js UI
  apps/api/              # Node/TypeScript API, storage, HA integration
  services/vision/       # Python worker
    capture.py
    pose.py
    calibration.py
    localization.py
    pointing.py
    audio.py             # FFmpeg RTSP audio + three-clap detector
    api.py
  packages/contracts/    # Shared TS schemas, JSON Schema for Python interop
  configs/              # Example room/camera config (no secrets)
  tests/                # Geometry, calibration, replay and integration tests
  docker-compose.yml
  .env.example
  README.md
```

Example room contract (illustrative, not actual room dimensions):

```json
{
  "schemaVersion": 1,
  "roomId": "living-room",
  "units": "m",
  "axes": "right-handed-z-up",
  "dimensions": [4.5, 3.8, 2.4],
  "cameras": [{"id": "cam-1", "streamSecretRef": "living-room-rtsp", "calibrationId": "cal-1", "audioTriggerEnabled": true}],
  "lights": [{"id": "ceiling-1", "entityId": "light.living_room", "shape": "sphere", "center": [2.0, 1.8, 2.3], "radius": 0.20}]
}
```

Calibration contract: camera ID, version, image width/height, K (3×3), distortion array and model, explicit room-to-camera rotation/translation, board metadata, reprojection metrics, timestamp. Keep units and transform conventions explicit (OpenCV camera axes X right, Y down, Z forward).

Telemetry contract: session ID, room/camera IDs, config/calibration versions; frame capture timestamp (monotonic relative time plus session UTC start), frame sequence, optional source timestamp, image landmarks, hip-relative landmarks, room-space landmarks, confidence, localization method, raw/filtered ray, candidate scores, selected entity and trigger status. Missing estimates must be null, not zero. Record actual sampling intervals, not assumed FPS.

## 7. Handoff instructions for implementation agent

- Start by creating the minimal repo, Docker setup, simulated telemetry and geometric unit tests. Implement real stream capture when camera details are supplied.
- Prioritize a one-camera manual-trigger end-to-end dry-run over polishing the full UI. Then add reusable room editor/calibration wizard, replay, claps, HA control and multi-room support.
- Ask for camera model/firmware revision (Wyze flashing details only if applicable), RTSP URL through secure config, room measurements and light entities when needed. Do not invent these values. Do not assume access to server or Home Assistant.
- Verify axis transforms, planar pose ambiguity, reprojection and absolute position independently. Include tests with synthetic cameras and known 3D points, ray intersections, ambiguous targets and replay determinism.
- If single-camera accuracy is inadequate, first improve placement, calibration, lighting, floor anchors, model and filtering. Then consider two synchronized calibrated Wi-Fi cameras with triangulation; synchronization and network latency become additional work. No need for second camera unless evidence supports it.
- Deliver runnable code, setup instructions, test results, measured performance, and known limitations. Report actual live home-lab test results; do not claim hardware compatibility or accuracy until measured.

## 8. Reference starting points

- Thingino: https://github.com/themactep/thingino-firmware and https://thingino.com/
- MediaPipe Pose Landmarker: https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker
- OpenCV calibration/PnP: https://docs.opencv.org/4.x/d9/d0c/group__calib3d.html
- Three.js: https://threejs.org/docs/
- Home Assistant REST API: https://developers.home-assistant.io/docs/api/rest/

References are starting points; exact firmware compatibility, API versions and hardware performance have not been verified in this handoff.
