# Calibration, Pose Tracking & Gesture Selection

This guide documents the coordinate math, camera calibration pipeline, MediaPipe pose tracking, clap detector, and ray-to-light selection rules shared across [`packages/contracts`](../packages/contracts/README.md) and [`services/vision`](../services/vision/README.md).

## 1. Coordinate Systems

SmartLytze uses **meters** and a right-handed **Room Z-up** frame everywhere in config, calibration, and telemetry:
- `+X` = Room Length (`0 .. L`)
- `+Y` = Room Width (`0 .. W`, `Y = 0` is the front wall, `Y = W` is the back wall)
- `+Z` = Height above floor (`0 = floor`, `H = ceiling`)

Conversions live in [`packages/contracts/src/index.ts`](../packages/contracts/src/index.ts):
- **Room Z-up ↔ Three.js Y-up:** `roomToThree([x, y, z]) → [x, z, -y]` (and `threeToRoom` inverse).
- **Room Z-up → OpenCV Camera:** `X_cam = R * X_room + t`, where OpenCV camera axes are `+X` right, `+Y` down, `+Z` forward out of the lens. Camera position in room coordinates is `C_room = -R^T * t`.

## 2. Two-Stage Camera Calibration

Implemented in [`services/vision/charuco.py`](../services/vision/charuco.py) and driven by [`CalibrationWizard.tsx`](../apps/web/src/components/CalibrationWizard.tsx):

1. **Lens Intrinsics (`K`, `dist`):**
   - Uses an OpenCV ChArUco board (`DICT_4X4_50` / `5X5_100` / `6X6_250`, configurable squares & lengths).
   - Captures multiple angled views of the board (live snapshot or uploaded photos), detects chessboard corners + ArUco IDs, and runs `cv2.calibrateCameraCharuco` to estimate focal lengths, principal point, and radial/tangential distortion along with RMS reprojection error.
2. **Room Extrinsics (`R`, `t`):**
   - **Wall-Corner Click Mode (most common):** The user selects a wall (`front`, `back`, `left`, `right`) and clicks its 4 corners in clockwise order (`Bottom-Left → Top-Left → Top-Right → Bottom-Right`) on a camera snapshot. `getWallCornersRoom()` supplies the exact 3D room coordinates and `cv2.solvePnP(..., SOLVEPNP_SQPNP)` solves `(R, t)`.
   - **Board-on-Wall Mode:** Detects the ChArUco board mounted at a known wall offset and solves `(R, t)` via `SOLVEPNP_IPPE` / `SOLVEPNP_SQPNP`.
   - After solving, SmartLytze projects the entire room wireframe back through `(K, dist, R, t)` onto the snapshot (`extrinsics-preview.jpg`) so the user can visually verify alignment against real wall edges.

## 3. Pose Estimation & Side-Profile Plausibility

Implemented in [`services/vision/pose.py`](../services/vision/pose.py):

- **Models:** Uses MediaPipe `PoseLandmarker` in `VIDEO` mode (`pose_landmarker_full.task` by default; switchable at runtime between `lite`, `full`, and `heavy` via Settings or `POST /api/pose/model`).
- **Low-Light / IR Preprocessing:** Frames are resized to max `960px` wide; monochrome/IR night-vision frames are automatically detected and enhanced with CLAHE local contrast equalization before inference.
- **Anti-False-Positive Filter (`_is_plausible_human_pose`):**
  - Rejects background furniture hallucinations (e.g., flat horizontal surfaces, upside-down blobs, tiny specks) while **preserving 90° side-profile stances**.
  - Requires at least one confident shoulder (`vis ≥ 0.50`), at least 4 confident core landmarks (`vis ≥ 0.40`), upright nose/shoulder/hip ordering, and either a valid frontal shoulder span (`4%–85%` of frame width) **or** a valid vertical torso/body height (`≥ 6%` of frame height) when shoulders overlap in side profile.
- **Room-Space Localization (`floor_anchor_localize`):**
  1. **Floor Anchor (preferred):** Rotates MediaPipe's camera-aligned 3D skeleton into room axes via `R^T`, intersects visible foot/ankle rays with the floor plane (`Z = 0` / `Z = 0.08`), and plants the lowest visible foot on `Z = 0`.
  2. **Iterative `solvePnP` Fallback:** Used when feet are occluded (e.g., seated behind furniture) and `≥ 6` core joints are visible.
  3. **Single-Foot / Center Fallback:** Uses a single visible floor anchor if PnP fails before ever falling back to room center.
- **Temporal Smoothing:** `TemporalPoseFilter` applies exponential moving averages (`landmark_alpha = 0.55`, `ray_alpha = 0.45`) with fast reset on pose loss.

## 4. Forearm Pointing & Editable Sensitivity

`evaluate_pointing_arms()` evaluates **both** arms independently using **pure forearm direction (`elbow → wrist`)**, so casual pointing across the body works regardless of upper-arm posture. Room-level thresholds (editable live in [`ControlPanel.tsx`](../apps/web/src/components/ControlPanel.tsx)):

| Setting | Default | Range | Purpose |
| --- | --- | --- | --- |
| `minElbowAngleDeg` | `35°` | `0–170°` | Minimum shoulder–elbow–wrist interior angle (`0` disables the upper-arm bend check). |
| `minForearmPitchDeg` | `-35°` | `-75..45°` | Rejects arms hanging straight down (`-90°`), allows pointing at floor lamps. |
| `minForearmLengthM` | `0.06 m` | `0.01–0.30 m` | Minimum 3D elbow→wrist length; lowering helps when foreshortened across the body. |
| `minArmVisibility` | `0.20` | `0.05–0.80` | Minimum MediaPipe visibility for elbow and wrist. |
| `dwellFrames` | `4` | `1–12` | Consecutive frames (~0.1s each) on the same light before firing. |

Live per-arm telemetry (`armDebug`) reports elbow angle, forearm pitch, 3D forearm length, visibility, and accept/reject reason in real time.

## 5. Clap Detection (`ThreeClapDetector`)

Implemented in [`services/vision/audio.py`](../services/vision/audio.py):
- `AudioMonitorThread` streams 16 kHz mono 16-bit PCM directly from each camera's RTSP audio track via FFmpeg (`-vn`, `nobuffer`, `low_delay`, `5s` socket timeout).
- Tracks an adaptive noise floor (frozen during spikes/echo tails) and detects sharp transient attacks (`rms ≥ max(0.020, 3.2 × floor)` and `rms > 1.5 × prev_rms`).
- **Timing rules:** `0.14s` min gap (refractory/echo guard), `1.05s` max gap between claps in a burst, `0.55s` settle pause only when multiple clap counts are configured across lights (e.g., 2 vs 3 claps), `3.5s` post-trigger cooldown, and configurable **Aim Window** (`listenWindowSec`, `3–15s`, default `5s`).

## 6. Ray-to-Light Selection

Implemented in `selectLightFromRay()` in [`packages/contracts/src/index.ts`](../packages/contracts/src/index.ts):
- **Sphere fixtures:** Analytic ray-sphere intersection with configurable `toleranceMargin` (`0.22 m` default) + angular fallback scoring.
- **Box fixtures:** Exact ray-AABB slab intersection (`intersectRayAabb`) expanded by `toleranceMargin` so ceiling panels, wall sconces, and lamp shades match accurately.
- **Hysteresis:** Requires `dwellFrames` consecutive frames selecting the same entity and enforces a `3s` cooldown after each trigger.

## Related Links

- [docs/architecture.md](./architecture.md) — End-to-end service interactions.
- [packages/contracts/README.md](../packages/contracts/README.md) — Shared math & schemas.
- [services/vision/README.md](../services/vision/README.md) — Python CV/audio worker files.
- [tests/README.md](../tests/README.md) — Automated calibration, pose, audio, and geometry tests.
