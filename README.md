# SmartLytze — Camera-Based Gesture Lighting

Local 3D room modeling, ChArUco camera calibration, clap-activated MediaPipe pose tracking, and forearm pointing control for Home Assistant lights.

Start with the full guides in [`docs/`](./docs/README.md):
- [Home Assistant & Raspberry Pi installation guide](./docs/home-assistant-install.md)
- [What SmartLytze is & how to set it up](./docs/overview.md)
- [System architecture & data flow](./docs/architecture.md)
- [Calibration, pose tracking & pointing math](./docs/calibration-and-pose.md)

## Repository Map

| Folder / File | Purpose |
| --- | --- |
| [`docs/`](./docs/README.md) | Project overview, architecture, and CV/calibration documentation. |
| [`packages/contracts/`](./packages/contracts/README.md) | Shared TypeScript/Zod schemas, Z-up ↔ Three.js transforms, wall geometry, and ray-light selection math. |
| [`apps/api/`](./apps/api/README.md) | Node 22+ Fastify API, WebSocket telemetry loop, SQLite persistence, secret vault, and Home Assistant bridge. |
| [`apps/web/`](./apps/web/README.md) | Vite + React + Three.js 3D Room, Camera, Calibration & Control UI. |
| [`services/vision/`](./services/vision/README.md) | Python 3.12 FastAPI + OpenCV + MediaPipe + FFmpeg vision & clap-audio worker. |
| [`tests/`](./tests/README.md) | Python CV/audio unit tests and live API + vision E2E smoke test. |
| [`ha-addon/`](./ha-addon/README.md) | Home Assistant OS local app manifest (`config.yaml`, `Dockerfile`, `run.sh`) — see the [HA Install Guide](./docs/home-assistant-install.md). |
| [`configs/example-room.json`](./configs/example-room.json) | Sample room, camera, and light configuration. |
| [`docker-compose.yml`](./docker-compose.yml) / [`.env.example`](./.env.example) | Single-container Docker deployment and environment template. |

## Quickstart

### Local Development (3 terminals)
```powershell
npm run dev:vision   # Python FastAPI vision & audio worker (:8001)
npm run dev:api      # Node.js Fastify + SQLite + WS API (:3001)
npm run dev:web      # Vite React + Three.js frontend (:5173)
```
Open `http://localhost:5173`.

### Tests & Build
```powershell
npm run build                                            # Build contracts, api, web
npm run test:ts                                          # TypeScript unit tests
services\vision\.venv\Scripts\python.exe -m pytest tests # Python vision/audio tests
npm run test:e2e                                         # Live API + vision smoke test
```

### Docker Compose
```bash
cp .env.example .env
docker compose up --build
```
