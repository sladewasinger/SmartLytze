# SmartLytze Documentation

Index of project guides. Start with [Overview](./overview.md) if you are new to SmartLytze, or jump to the technical references below.

## Guides

- [overview.md](./overview.md) — What SmartLytze is, hardware setup, core workflows, and local/Docker quickstart.
- [home-assistant-install.md](./home-assistant-install.md) — Step-by-step Home Assistant OS (2026+) local app & Raspberry Pi installation guide, SSH keys, Ingress, updates, and troubleshooting.
- [architecture.md](./architecture.md) — Services, data flow, WebSocket telemetry loop, MJPEG streaming, persistence, and security model.
- [calibration-and-pose.md](./calibration-and-pose.md) — Coordinate frames, ChArUco intrinsics/extrinsics calibration, MediaPipe pose tracking, forearm pointing math, clap detection, and light ray selection.

## Related Code Hubs

- [Root README](../README.md) — Top-level repo map and dev commands.
- [packages/contracts](../packages/contracts/README.md) — Shared Zod schemas, coordinate transforms, and ray-light math.
- [apps/api](../apps/api/README.md) — Node.js Fastify orchestration API, SQLite store, and Home Assistant bridge.
- [apps/web](../apps/web/README.md) — React + Three.js 3D Studio UI.
- [services/vision](../services/vision/README.md) — Python FastAPI + OpenCV + MediaPipe + FFmpeg audio worker.
- [tests](../tests/README.md) — Unit and live end-to-end test suites.
