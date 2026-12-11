# SmartLytze Overview

**SmartLytze** is a fully local, camera-based gesture lighting system. It uses a single wall-mounted camera per room (such as a Wyze Cam v3 running Thingino RTSP firmware), calibrated to a 3D model of your room, to let you **clap to wake tracking and point at a light fixture** to toggle or control it via Home Assistant.

Everything runs on your local network—no cloud video upload or external inference APIs.

## How It Works (User Flow)

1. **Model the Room (`Room & Lights` tab)**
   - Enter room dimensions (`Length × Width × Height` in meters) and place light fixtures (`sphere` or `box` hit volumes) in the interactive 3D viewport.
   - Link each light to a Home Assistant `entity_id` (e.g., `light.floor_lamp`) and optionally configure per-light clap counts or actions (`toggle`, `turn_on`, `turn_off`).
   - Add one or more RTSP/webcam/simulated cameras (stream credentials are stored server-side only).
2. **Calibrate the Camera (`Calibrate` tab)**
   - **Step 1 (Board Setup):** Configure and download/print a ChArUco calibration board.
   - **Step 2 (Lens Intrinsics):** Capture ~10–15 angled samples of the printed board to compute the camera's intrinsic matrix `K` and lens distortion coefficients `dist`.
   - **Step 3 (Room Extrinsics):** Click the 4 corners of a known room wall on a live snapshot (or use a wall-mounted ChArUco board) to solve the camera's exact 3D position and orientation (`R`, `t`) inside the room.
3. **Control Lights (`Control` tab)**
   - **Clap-Activated mode (default):** Audio runs continuously on the camera's RTSP mic track. When you clap `N` times (default `3`), pose tracking wakes for the **Aim Window** (default `5s`), locks onto whichever light your forearm points at, triggers Home Assistant once, and goes back to sleep.
   - **Test Aim (Always On) mode:** Continuously tracks your pointing ray without clapping—useful when tuning fixture positions or forearm sensitivity.
   - **Safe Test Mode (Dry Run):** Enabled per room when testing so light selections are logged without sending live Home Assistant commands.

## Hardware & Software Prerequisites

- **Camera:** Any RTSP IP camera with audio (tested with Wyze Cam v3 + Thingino firmware, 1080p RTSP + mono audio), local USB webcam, or built-in simulated camera mode for development.
- **Smart Home:** Home Assistant instance with a Long-Lived Access Token (optional when running in Safe Test Mode).
- **Local Dev:** Node.js `>= 22.13` (for `node:sqlite`), Python `3.12` (venv in `services/vision/.venv`), and `ffmpeg` / `ffprobe` on `PATH`.
- **Containerized:** Docker + Docker Compose (`docker-compose.yml`).

## Quickstart

### Local Development (3 terminals)

```powershell
# 1. Python vision & audio worker (port 8001)
npm run dev:vision

# 2. Node.js orchestration API (port 3001)
npm run dev:api

# 3. Vite React + Three.js web UI (port 5173)
npm run dev:web
```

Open `http://localhost:5173`. Copy [`.env.example`](../.env.example) to `.env` if you want to pre-configure Home Assistant or custom ports.

### Docker Compose

```bash
cp .env.example .env
docker compose up --build
```

The web UI is served via nginx on `http://localhost:5173`, proxying `/api` and `/ws` to the API container.

## Next Reading

- [architecture.md](./architecture.md) — How the 4 modules communicate, stream video, and persist state.
- [calibration-and-pose.md](./calibration-and-pose.md) — The geometry, MediaPipe pose pipeline, forearm pointing rules, and clap detector.
- [Root README](../README.md) — Quick folder index.
