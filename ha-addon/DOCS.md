# SmartLytze Home Assistant App

Clap-and-point gesture lighting control across multi-room 2D/3D floorplans using RTSP cameras (Wyze Thingino, Reolink, etc.), MediaPipe Pose Landmarker, and Home Assistant.

## Configuration Options

- **`pose_model`** (`lite` | `full` | `heavy`, default `lite`):
  - `lite`: Fastest / lowest CPU — recommended for Raspberry Pi 4.
  - `full`: Balanced accuracy & speed — recommended for Raspberry Pi 5 or x86_64 (`amd64`).
  - `heavy`: Best cross-body and IR night-vision accuracy, highest CPU usage.
  *(You can also switch models live at runtime under **Settings → Pose Tracking Model**.)*
- **`dry_run`** (`true` | `false`, default `false`):
  - When `true`, logs simulated light toggles instead of calling Home Assistant services.
- **`ha_url`** & **`ha_token`** *(optional)*:
  - Leave both blank when running inside Home Assistant OS/Supervised — SmartLytze automatically connects through the Supervisor API (`SUPERVISOR_TOKEN`).

## Accessing the UI

- Click **Open Web UI** (or enable **Show in sidebar** for Ingress access).
- Or open `http://<your-ha-host>:3001` directly on your LAN.

## Full Documentation

See the [SmartLytze GitHub Repository](https://github.com/sladewasinger/SmartLytze) for camera calibration, RTSP setup, and troubleshooting guides.
