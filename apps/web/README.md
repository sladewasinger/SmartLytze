# `apps/web`

Vite + React + TypeScript + Three.js frontend ("SmartLytze Studio") for 3D room/light editing, live camera viewing, ChArUco calibration, and clap/pointing control.

## Files & Folders

- [`src/components/`](./src/components/README.md) — Core UI panels, 3D viewport, camera viewer, and calibration wizard (6 components).
- [`src/App.tsx`](./src/App.tsx) — Top-level application state, room/camera/light CRUD, WebSocket `/ws/telemetry` connection with reconnect backoff, and desktop/mobile tab layout.
- [`src/main.tsx`](./src/main.tsx) — React entry point.
- [`src/styles.css`](./src/styles.css) — Application theme and responsive desktop/mobile styles.
- [`vite.config.ts`](./vite.config.ts) — Dev server (`:5173`) and `/api` + `/ws` proxy to `apps/api`.
- [`nginx.conf`](./nginx.conf) / [`Dockerfile`](./Dockerfile) — Production container serving static assets and unbuffered MJPEG + WebSocket proxy.
- [`index.html`](./index.html) / [`package.json`](./package.json) / [`tsconfig.json`](./tsconfig.json) — App entry & build config.

## Connected Modules

- Talks exclusively to [`apps/api`](../api/README.md) (`/api/*` and `/ws/telemetry`).
- Uses shared types and Room ↔ Three.js transforms from [`packages/contracts`](../../packages/contracts/README.md).
- Overview & architecture: [`docs/overview.md`](../../docs/overview.md) · [`docs/architecture.md`](../../docs/architecture.md) · [Root README](../../README.md).
