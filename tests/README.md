# `tests`

Automated verification suites covering the Python CV/audio pipeline and live end-to-end API + Vision integration. (TypeScript unit tests live alongside their workspaces in [`packages/contracts`](../packages/contracts/README.md) and [`apps/api`](../apps/api/README.md).)

## Files

- [`test_pointing_and_audio.py`](./test_pointing_and_audio.py) — Unit tests for forearm pointing geometry, cross-body & zero-elbow rules, `armDebug` diagnostics, side-profile plausibility & furniture rejection, `TemporalPoseFilter`, floor-anchor localization, `ThreeClapDetector`, and real MediaPipe model loading.
- [`test_vision_calibration.py`](./test_vision_calibration.py) — Synthetic ChArUco intrinsics/extrinsics roundtrip, 4-wall-corner `solvePnP`, non-planar points, and stream URL security validation.
- [`test_e2e_smoke.mjs`](./test_e2e_smoke.mjs) — Live end-to-end smoke test booting `services/vision` and `apps/api` against temporary data to verify health, simulated camera registration, MJPEG streaming, WebSocket telemetry, and calibration endpoints.

## Running Tests

```powershell
services\vision\.venv\Scripts\python.exe -m pytest tests -v  # Python unit tests
npm run test:ts                                              # Contracts + API store tests
npm run test:e2e                                             # Live API + vision smoke test
```

## Connected Modules

- Tests code in [`services/vision`](../services/vision/README.md), [`apps/api`](../apps/api/README.md), and [`packages/contracts`](../packages/contracts/README.md).
- Guides: [`docs/`](../docs/README.md) · [Root README](../README.md).
