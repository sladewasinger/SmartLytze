# `packages/contracts`

Shared TypeScript types, Zod validation schemas, coordinate transforms, and ray-to-light selection math used across both the API and Web UI.

## Files

- [`src/index.ts`](./src/index.ts) — Schemas (`RoomConfigSchema`, `LightFixtureSchema`, `CameraConfigSchema`, `CalibrationRecordSchema`, `TelemetryFrameSchema`, `ArmDiagnosticSchema`, `SafeIdSchema`), Room Z-up ↔ Three.js Y-up transforms (`roomToThree`, `threeToRoom`), wall corner math (`getWallCornersRoom`), and ray-sphere / ray-AABB selection (`selectLightFromRay`).
- [`src/geometry.test.ts`](./src/geometry.test.ts) — Unit tests for coordinate roundtrips, wall corners, ray-sphere/ray-AABB hits, and NaN/ID guards.
- [`package.json`](./package.json) / [`tsconfig.json`](./tsconfig.json) — Workspace package build and test config (`npm run test --workspace=@smartlytze/contracts`).

## Connected Modules

- Consumed by [`apps/api`](../../apps/api/README.md) (validation, light selection, dwell hysteresis) and [`apps/web`](../../apps/web/README.md) (Three.js transforms, UI types).
- Geometry & math details: [`docs/calibration-and-pose.md`](../../docs/calibration-and-pose.md).
- Parent hub: [Root README](../../README.md).
