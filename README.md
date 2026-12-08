# SmartLytze — Camera-Based Gesture Lighting

Local 3D room modeling, camera feed integration, ChArUco intrinsics/extrinsics calibration, and live skeletal pointing + Home Assistant dry-run/live control.

## Workspace Structure

- `packages/contracts/` — Shared TypeScript/Zod schemas, room Z-up ↔ Three.js Y-up transforms, ChArUco wall geometry, and pointing ray selection math.
- `apps/api/` — Node.js + Fastify + WebSocket + `node:sqlite` orchestration API (with server-side stream secrets and atomic last-known-good config snapshots).
- `apps/web/` — Vite + React + TypeScript + Three.js 3D Room, Camera, Calibration & Replay Studio.
- `services/vision/` — Python FastAPI + OpenCV + MediaPipe worker (RTSP/webcam/simulated capture, `ffprobe` probing, ChArUco calibration & `solvePnP`).
- `configs/example-room.json` — Sample room configuration.

## Running Locally (Windows / Linux)

1. **Vision worker (Python 3.12):**
   ```powershell
   services/vision/.venv/Scripts/uvicorn.exe --app-dir services/vision api:app --host 127.0.0.1 --port 8001
   ```
2. **API server (Node 22+):**
   ```powershell
   npm run dev:api
   ```
3. **Web UI (Vite):**
   ```powershell
   npm run dev:web
   ```
   Open `http://localhost:5173`.

## Running via Docker Compose

```bash
cp .env.example .env
docker compose up --build
```
