# SmartLytze on Raspberry Pi / Home Assistant

> For the full step-by-step tutorial (GitHub Custom Repository 1-click updates, `npm run deploy:ha`, SSH key setup, Ingress, and troubleshooting), see the **[Home Assistant & Raspberry Pi Installation Guide](../docs/home-assistant-install.md)**.

You can run SmartLytze as a **Home Assistant App** (recommended — prebuilt multi-arch GHCR images or local `npm run deploy:ha`) or as a **standalone Docker container**.

## Option A — GitHub Custom Repository (Recommended, Prebuilt Images, 1-Click Updates)

1. In Home Assistant, go to **Settings → Apps → Install app → ⋮ → Repositories**.
2. Add `https://github.com/sladewasinger/SmartLytze` and click **Add**.
3. Install **SmartLytze**, leave `ha_url` and `ha_token` empty to automatically use Home Assistant Supervisor API (`SUPERVISOR_TOKEN`), and pick `pose_model: lite` (Pi 4) or `full` (Pi 5 / amd64).
4. Start the app and click **Open Web UI** (Ingress supported). Future updates appear automatically as a 1-click **Update** button after pushing a bumped `ha-addon/config.yaml` version to `main`.

## Option B — One-Command Local Dev Deploy (`npm run deploy:ha`)

From the repo root (requires SSH access to your Pi):
```bash
npm run deploy:ha
# Or with a custom host/IP:
npm run deploy:ha -- --host root@192.168.1.50
```
This copies your local edits to `/local_apps/smartlytze/` (stripping `image:` so Supervisor builds locally), reloads the store, rebuilds `local_smartlytze`, and restarts the app.

## Option C — Standalone Docker Container (Raspberry Pi OS / Linux)

1. Copy this repository onto your host.
2. Start SmartLytze on port `3001`:
   ```bash
   docker compose up -d --build
   ```
3. Open `http://homeassistant.local:3001` in your browser (swap `homeassistant.local` for your host's IP if needed).
4. In **Settings → Home Assistant Connection**, enter your Home Assistant URL (e.g. `http://192.168.1.50:8123`) and Long-Lived Access Token.
5. In **Settings → Pose Tracking Model**, select **Lite** on Raspberry Pi 4 or **Full** on Raspberry Pi 5.
