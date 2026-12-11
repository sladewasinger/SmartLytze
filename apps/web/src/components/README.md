# `apps/web/src/components`

UI panels and 3D/video views rendered by [`App.tsx`](../App.tsx).

## Components

- [`RoomViewport3D.tsx`](./RoomViewport3D.tsx) — Interactive Three.js room box, draggable/resizable sphere & box light fixtures, camera frustums, live 3D skeleton, and pointing ray visualization.
- [`CameraFeedPanel.tsx`](./CameraFeedPanel.tsx) — Live MJPEG camera viewer with clean stream teardown, mobile tab pause/reconnect, and simulated-mode controls.
- [`CalibrationWizard.tsx`](./CalibrationWizard.tsx) — 3-step ChArUco lens intrinsics & 4-corner wall extrinsics wizard with saved sample/preview restoration and lightbox viewer.
- [`ControlPanel.tsx`](./ControlPanel.tsx) — Clap-Activated vs Test Aim controls, Aim Window / clap rules, live forearm sensitivity sliders (`minElbowAngleDeg`, `minForearmPitchDeg`, `minForearmLengthM`, `minArmVisibility`, `dwellFrames`), live per-arm diagnostics (`armDebug`), and Home Assistant event log.
- [`SettingsPanel.tsx`](./SettingsPanel.tsx) — Home Assistant URL/token/dry-run config, camera management, room JSON import/export, and runtime MediaPipe pose model switcher (`lite`/`full`/`heavy`).
- [`NumberInput.tsx`](./NumberInput.tsx) — Controlled numeric input helper with clamping and decimal formatting.

## Connected Modules

- Parent workspace: [`apps/web`](../../README.md) · Root shell: [`App.tsx`](../App.tsx).
- Coordinate transforms & types: [`packages/contracts`](../../../../packages/contracts/README.md).
- Calibration & pointing specs: [`docs/calibration-and-pose.md`](../../../../docs/calibration-and-pose.md).
