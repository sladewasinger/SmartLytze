# System Architecture

SmartLytze is split into one shared contract package and three runtime services so computer vision stays in Python while room state, WebSockets, Home Assistant integration, and the 3D UI stay in TypeScript.

```mermaid
flowchart LR
  Cam["RTSP Camera / Webcam"] -->|"Video (OpenCV) + Audio (FFmpeg)"| Vision["services/vision<br/>FastAPI :8001"]
  Vision <-->|"HTTP JSON + MJPEG proxy"| Api["apps/api<br/>Fastify + SQLite :3001"]
  Api <-->|"REST + /ws/telemetry"| Web["apps/web<br/>React + Three.js :5173"]
  Api -->|"POST /api/services/..."| HA["Home Assistant"]
  Contracts["packages/contracts"] -.->|"Shared Zod schemas & ray math"| Api
  Contracts -.->|"Shared Zod schemas & ray math"| Web
  Api --- DB["data/smartlytze.db<br/>data/secrets.json<br/>data/calibrations/"]
  Vision --- Models["data/models/*.task"]
```

## Components

| Module | Stack | Responsibility |
| --- | --- | --- |
| [`packages/contracts`](../packages/contracts/README.md) | TypeScript, Zod | Single source of truth for room/camera/light/calibration/telemetry schemas, room Z-up ↔ Three.js Y-up transforms, wall corner geometry, and ray-to-light selection math. |
| [`services/vision`](../services/vision/README.md) | Python 3.12, FastAPI, OpenCV, MediaPipe, FFmpeg | Background RTSP/webcam/simulated frame capture, live MJPEG rendering with skeleton overlay, continuous FFmpeg PCM audio clap detection, ChArUco intrinsics/extrinsics solving, and MediaPipe PoseLandmarker inference. |
| [`apps/api`](../apps/api/README.md) | Node 22+, Fastify, `@fastify/websocket`, `node:sqlite` | Persistent room/calibration/replay store, server-side secret vault, camera stream & MJPEG proxy, serialized 10 Hz WebSocket telemetry loop, dwell/cooldown selection state machine, and Home Assistant REST client. |
| [`apps/web`](../apps/web/README.md) | React 19, Vite, Three.js, nginx | Interactive 3D room/fixture editor, live MJPEG camera panel with pointing diagnostics, 3-step ChArUco calibration wizard, clap/aim control dashboard, and pose model / HA settings. |

## Runtime Data Flows

### 1. Telemetry & Light Control Loop (`apps/api` ↔ `services/vision` ↔ `apps/web`)
1. The browser connects to `/ws/telemetry?roomId=...&cameraId=...&clapGated=...`.
2. `apps/api` runs a serialized `setTimeout` loop (~100 ms / 10 Hz) per active WebSocket connection:
   - Sends room dimensions, camera calibration, light volumes, and pointing sensitivity thresholds to `POST /telemetry/step` on `services/vision`.
   - When `clapGated=true`, `services/vision` checks the camera's `AudioMonitorThread` first. If no clap window is active, MediaPipe inference is skipped to save CPU and the frame returns `status: "awaiting_clap"`.
   - When active (clap triggered or `clapGated=false`), `services/vision` runs MediaPipe pose estimation, localizes the skeleton into room coordinates, computes the active forearm pointing ray, and returns the frame.
   - `apps/api` runs `selectLightFromRay()` (from `packages/contracts`) with dwell-frame hysteresis (`dwellFrames`, default `4` frames ≈ 0.4s) and per-entity cooldown (`3s`).
   - On a confirmed trigger: if `clapGated`, `apps/api` calls `POST /cameras/:id/audio/consume` **before** dispatching Home Assistant so one clap burst controls at most one light, then executes `toggle`/`turn_on`/`turn_off` (or logs a dry-run event).
   - Finally, `apps/api` broadcasts the `TelemetryFrame` over WebSocket to update both the 3D skeleton/ray and the Control panel diagnostics.

### 2. Live Video Proxy (`MJPEG`)
- `apps/web` loads `/api/cameras/:cameraId/stream.mjpeg` (proxied by Vite in dev or `apps/web/nginx.conf` in Docker with `proxy_buffering off`).
- `apps/api` streams straight from `services/vision` and aborts the upstream fetch on `reply.raw.on('close')` so disconnects never leak background streams.
- `CameraFeedPanel.tsx` detaches image handlers cleanly on unmount / mobile tab switches to avoid React StrictMode reconnect errors.

### 3. Calibration Artifact Persistence
- During calibration, `apps/api` stores accepted Step 2 ChArUco thumbnails (`sample-*.jpg`, `intrinsics-samples.json`) and Step 3 wall snapshots + wireframe previews (`wall-snapshot.jpg`, `extrinsics-preview.jpg`, `extrinsics-meta.json`) under `data/calibrations/<calibrationId>/`.
- Revisiting the Calibrate tab restores prior samples and previews via `/api/calibrations/:calibrationId/assets`.

## Persistence & Security Model

All runtime data lives under `DATA_DIR` (`./data` locally, `/app/data` in Docker):
- **`data/smartlytze.db`** — SQLite (WAL mode) storing rooms, last-known-good config snapshots, calibrations, replay sessions, and Home Assistant event logs.
- **`data/secrets.json`** — Namespaced server-side vault (`0o600` permissions) holding RTSP URLs/credentials and the Home Assistant token. Secrets are **never** returned to the browser.
- **`data/models/`** — Downloaded MediaPipe `.task` pose models (`lite`, `full`, `heavy`), mounted as a named Docker volume (`vision_models`) in Compose.
- **URL & ID Hardening:** `SafeIdSchema` blocks path traversal on room/camera/calibration IDs; `services/vision` validates stream schemes (`rtsp/rtsps/http/https/webcam/sim`) to prevent arbitrary file reads; changing the Home Assistant base URL in Settings clears any previously saved token unless a new token is provided.

## Related Links

- [docs/README.md](./README.md) — Documentation index.
- [docs/calibration-and-pose.md](./calibration-and-pose.md) — Math and CV pipeline details.
- [apps/api/README.md](../apps/api/README.md) — API routes and store details.
- [services/vision/README.md](../services/vision/README.md) — Vision worker endpoints and modules.
