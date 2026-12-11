# `services/vision`

Python 3.12 FastAPI worker handling RTSP/webcam/simulated video capture, continuous FFmpeg audio clap detection, ChArUco camera calibration, and MediaPipe 3D pose estimation.

## Files

- [`api.py`](./api.py) — FastAPI app (`:8001`) exposing `/health`, `/pose/*`, `/probe`, `/cameras/*`, `/charuco/board.png`, `/calibration/*`, and `/telemetry/step`.
- [`pose.py`](./pose.py) — MediaPipe `PoseLandmarker` (`lite`/`full`/`heavy`), IR CLAHE preprocessing, side-profile plausibility filter, floor-anchor & PnP room localization, `TemporalPoseFilter`, forearm pointing evaluation + `armDebug` diagnostics, and skeleton overlay drawing.
- [`audio.py`](./audio.py) — `ThreeClapDetector` (adaptive noise floor, sharp-attack detection, multi-clap settle logic, Aim Window timer) and `AudioMonitorThread` (FFmpeg RTSP PCM reader).
- [`capture.py`](./capture.py) — Threaded `CameraStreamManager` for RTSP/HTTP/webcam/simulated video capture, `ffprobe` stream inspection, and stream URL scheme validation.
- [`charuco.py`](./charuco.py) — ChArUco board PNG generation, corner detection, lens intrinsics solving (`calibrateCameraCharuco`), wall/board extrinsics (`solvePnP`), and room wireframe projection previews.
- [`requirements.txt`](./requirements.txt) / [`Dockerfile`](./Dockerfile) / [`.dockerignore`](./.dockerignore) — Python dependencies and container build.

## Connected Modules

- Called by [`apps/api`](../../apps/api/README.md) over HTTP (`VISION_SERVICE_URL`).
- Tested by [`tests/`](../../tests/README.md) (`pytest tests -v`).
- Math & algorithm reference: [`docs/calibration-and-pose.md`](../../docs/calibration-and-pose.md) · [`docs/architecture.md`](../../docs/architecture.md) · [Root README](../../README.md).
