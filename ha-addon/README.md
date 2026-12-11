# SmartLytze on Raspberry Pi / Home Assistant

You can run SmartLytze as a **single container** alongside Home Assistant (recommended) or as a **local Home Assistant Add-on**.

## Option A — Single Docker Container (Fastest on Raspberry Pi OS / Supervised)

1. Copy this repository onto your Raspberry Pi.
2. Start SmartLytze on port `3001`:
   ```bash
   docker compose up -d --build
   ```
3. Open `http://<raspberry-pi-ip>:3001` in your browser.
4. In **Settings → Home Assistant Connection**, enter your Home Assistant URL (e.g. `http://192.168.1.50:8123`) and Long-Lived Access Token.
5. In **Settings → Pose Tracking Model**, select **Lite** on Raspberry Pi 4 or **Full** on Raspberry Pi 5.

## Option B — Local Home Assistant Add-on (HAOS)

1. Copy the repository into `/addons/smartlytze` on your Home Assistant host, and move `ha-addon/config.yaml` and `ha-addon/Dockerfile` to `/addons/smartlytze/` (or build the root `Dockerfile`).
2. In Home Assistant: **Settings → Add-ons → Add-on Store → ⋮ → Check for updates**.
3. Install **SmartLytze**, leave `ha_url` and `ha_token` empty to automatically use Home Assistant Supervisor API (`SUPERVISOR_TOKEN`), and pick `pose_model: lite` (Pi 4) or `full` (Pi 5).
4. Start the add-on and click **Open Web UI** (Ingress supported).
