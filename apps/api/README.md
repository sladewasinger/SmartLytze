# `apps/api`

Node.js 22+ Fastify orchestration server managing rooms, SQLite state, server-side stream/Home Assistant secrets, MJPEG proxying, calibration artifact storage, and the 10 Hz WebSocket telemetry + light-toggle loop.

## Files

- [`src/server.ts`](./src/server.ts) — HTTP routes (`/api/rooms`, `/api/cameras`, `/api/calibration/*`, `/api/pose/*`, `/api/ha/*`, `/api/replays`) and `/ws/telemetry` WebSocket loop with dwell/cooldown light selection.
- [`src/store.ts`](./src/store.ts) — `node:sqlite` (WAL) persistence for rooms, atomic last-known-good snapshots, calibrations, replays, HA logs, calibration files under `data/calibrations/`, and `0o600` server-side `data/secrets.json`.
- [`src/store.test.ts`](./src/store.test.ts) — Unit tests for SQLite CRUD, secrets isolation, and snapshot recovery (`npm run test --workspace=@smartlytze/api`).
- [`Dockerfile`](./Dockerfile) / [`package.json`](./package.json) / [`tsconfig.json`](./tsconfig.json) — Container image and workspace build config.

## Connected Modules

- Uses schemas & ray selection from [`packages/contracts`](../../packages/contracts/README.md).
- Calls [`services/vision`](../../services/vision/README.md) (`VISION_SERVICE_URL`, default `:8001`) for pose inference, audio clap state, ChArUco solving, and MJPEG frames.
- Serves [`apps/web`](../web/README.md) over REST + `/ws/telemetry`.
- Architecture & security details: [`docs/architecture.md`](../../docs/architecture.md) · Tests: [`tests/`](../../tests/README.md) · [Root README](../../README.md).
