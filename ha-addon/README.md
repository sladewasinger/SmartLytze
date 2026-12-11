# SmartLytze on Raspberry Pi / Home Assistant

> For the full step-by-step tutorial (SSH key setup, live build logs, Ingress, updates, and troubleshooting), see the **[Home Assistant & Raspberry Pi Installation Guide](../docs/home-assistant-install.md)**.

You can run SmartLytze as a **single container** alongside Home Assistant (recommended) or as a **local Home Assistant App**.

## Option A — Single Docker Container (Fastest on Raspberry Pi OS / Supervised)

1. Copy this repository onto your Raspberry Pi.
2. Start SmartLytze on port `3001`:
   ```bash
   docker compose up -d --build
   ```
3. Open `http://homeassistant.local:3001` in your browser (swap `homeassistant.local` for your Pi's IP if needed).
4. In **Settings → Home Assistant Connection**, enter your Home Assistant URL (e.g. `http://192.168.1.50:8123`) and Long-Lived Access Token.
5. In **Settings → Pose Tracking Model**, select **Lite** on Raspberry Pi 4 or **Full** on Raspberry Pi 5.

## Option B — Local Home Assistant App (HAOS 2026+)

1. Copy the repository into `/local_apps/smartlytze` (inside the HA SSH app) with `ha-addon/config.yaml` and `ha-addon/Dockerfile` at the root of `/local_apps/smartlytze/`.
2. In Home Assistant: **Settings → Apps → Install app → ⋮ → Check for updates** (or run `ha store reload` over SSH).
3. Scroll to **Local apps**, install **SmartLytze**, leave `ha_url` and `ha_token` empty to automatically use Home Assistant Supervisor API (`SUPERVISOR_TOKEN`), and pick `pose_model: lite` (Pi 4) or `full` (Pi 5).
4. Start the app and click **Open Web UI** (Ingress supported).
