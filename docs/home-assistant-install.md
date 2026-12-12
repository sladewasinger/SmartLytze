# Home Assistant & Raspberry Pi Installation Guide

This guide walks you through installing **SmartLytze** as a local Home Assistant App on **Home Assistant OS** (e.g., Raspberry Pi 4 / Pi 5), or as a standalone Docker container if you run Home Assistant Container/Core.

> [!NOTE]
> **Home Assistant 2026+ terminology:** Starting in Home Assistant 2026.2, **"Add-ons"** were renamed to **"Apps"** across the UI (`Settings → Apps`) and CLI (`ha apps ...` replaces `ha addons ...`). Older docs and container mount paths still sometimes mention `addons`, which this guide notes where relevant.

---

## Before You Start

1. **Supported Home Assistant setup:**
   - **Home Assistant OS** or **Home Assistant Supervised** on `aarch64` (Raspberry Pi 4 / Pi 5 64-bit) or `amd64`.
   - If you run **Home Assistant Container** or **Core** (no **Settings → Apps** menu), jump to [Alternative — Standalone Docker Container](#alternative--standalone-docker-container).
2. **Install an SSH App in Home Assistant:**
   - In Home Assistant, go to **Settings → Apps → Install app** and install **Terminal & SSH** (or **Advanced SSH & Web Terminal**).
3. **Clone or download SmartLytze** onto your computer (Windows, macOS, or Linux).

> [!TIP]
> All commands below default to **`homeassistant.local`** (which works out of the box on most Home Assistant OS installs). If your hostname differs or `.local` doesn't resolve on your network, replace `homeassistant.local` with your Home Assistant IP address (for example `192.168.1.50`).

---

## Option 1 (Recommended) — GitHub Custom Repository (Prebuilt Images, 1-Click Updates)

Instead of copying source files and compiling on your Raspberry Pi, you can install SmartLytze directly from GitHub using prebuilt multi-arch (`aarch64` + `amd64`) GHCR images built by [`.github/workflows/build-ha-app.yml`](../.github/workflows/build-ha-app.yml).

1. **First-time GHCR package visibility (repo owner):**
   - After pushing `main` and letting **Build & Publish Home Assistant App** succeed in GitHub Actions, open your GitHub profile → **Packages** and make sure **`smartlytze-aarch64`** and **`smartlytze-amd64`** have **Public** visibility so Home Assistant Supervisor can pull them without authentication.
2. **Add the repository in Home Assistant:**
   - Go to **Settings → Apps → Install app** → click **⋮** (top right) → **Repositories**.
   - Paste `https://github.com/sladewasinger/SmartLytze` and click **Add**.
3. **Install & configure:**
   - Scroll to **SmartLytze Home Assistant Apps**, click **SmartLytze**, and click **Install** (pulls the prebuilt image in seconds).
   - Configure `pose_model` (`lite` for Pi 4, `full` for Pi 5 / amd64), leave `ha_url` & `ha_token` blank, and click **Start**.
4. **Updating later:**
   - Bump `version` in [`ha-addon/config.yaml`](../ha-addon/config.yaml) and push to `main`. Once GitHub Actions finishes building, Home Assistant shows a standard **Update** button in the UI.
5. **Migrating from `local_smartlytze` (if previously installed locally):**
   - Before removing `local_smartlytze`, open **Settings → Floor Backup & Restore → Export Floor JSON** in SmartLytze to save your floorplan, then import it after starting the GHCR-based app.

---

## Option 2 (Local Development) — Local App via `npm run deploy:ha` or SSH

If you want to test uncommitted local edits on your Pi immediately without pushing to GitHub, follow Steps 1–5 below (or run `npm run deploy:ha` once SSH keys are set up).

---

## Step 1 — Set Up Passwordless SSH Keys (Recommended)

You will run several `ssh`, `scp`, or `tar` commands to copy SmartLytze to your Pi and rebuild updates later. Setting up an SSH key once means you never have to type your SSH password repeatedly.

### 1. Create (or view) your SSH public key

**Windows (PowerShell):**
```powershell
if (-not (Test-Path "$env:USERPROFILE\.ssh\id_ed25519.pub")) {
  ssh-keygen -t ed25519 -N '""' -f "$env:USERPROFILE\.ssh\id_ed25519"
}
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub"
```

**macOS / Linux:**
```bash
if [ ! -f ~/.ssh/id_ed25519.pub ]; then
  ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
fi
cat ~/.ssh/id_ed25519.pub
```

Copy the single output line starting with `ssh-ed25519 AAAA...`.

### 2. Trust the key in Home Assistant

1. In Home Assistant, open **Settings → Apps → Terminal & SSH** (or **Advanced SSH & Web Terminal**).
2. Open the **Configuration** tab.
3. Paste your `ssh-ed25519 AAAA...` line into **`authorized_keys`**.
4. Click **Save**, then **Restart** the SSH app.

### 3. Verify passwordless login

```bash
ssh root@homeassistant.local "echo SSH key works"
```

> [!TIP]
> If your SSH app uses a custom port (for example `2222` instead of `22`), add `-p 2222` to `ssh` commands and `-P 2222` (uppercase `P`) to `scp` commands.

---

## Step 2 — Copy SmartLytze to Home Assistant

In Home Assistant OS (2026+), local apps live under **`/local_apps`** inside the SSH container.

We only copy the source files needed to build the container — skipping local `node_modules/`, Python `.venv/`, `data/`, and `.git/`. Inside `/local_apps/smartlytze/`:

- `ha-addon/config.yaml` and `ha-addon/Dockerfile` must sit at the **root** of `/local_apps/smartlytze/` (replacing the root `Dockerfile`).
- `ha-addon/run.sh` stays at `/local_apps/smartlytze/ha-addon/run.sh`.

Run the commands below from the **root of the SmartLytze repo** on your computer.

### Option A — Windows PowerShell (Single-stream `tar` over `ssh`)

> [!IMPORTANT]
> Windows PowerShell 5.1 treats pipes between native commands as text instead of raw bytes, which causes `tar: invalid tar magic` errors. Wrapping the pipe in `cmd /c "..."` keeps the stream binary.

```powershell
$PI = "root@homeassistant.local"

# 1. Prepare target directory and copy root + HA app build files
ssh $PI "mkdir -p /local_apps/smartlytze/services/vision /local_apps/smartlytze/docker /local_apps/smartlytze/ha-addon"
scp package.json package-lock.json tsconfig.base.json .dockerignore ha-addon/config.yaml ha-addon/Dockerfile "${PI}:/local_apps/smartlytze/"

# 2. Stream source folders and runtime scripts in a single binary tar pipe
cmd /c "tar -cf - apps packages configs docker/entrypoint.sh ha-addon/run.sh services/vision/requirements.txt | ssh $PI tar -xf - -C /local_apps/smartlytze"
cmd /c "tar -cf - --exclude=.venv --exclude=__pycache__ services/vision | ssh $PI tar -xf - -C /local_apps/smartlytze"
```

*(Prefer plain `scp`? You can also copy folders individually:)*
```powershell
$PI = "root@homeassistant.local"
ssh $PI "mkdir -p /local_apps/smartlytze/services/vision /local_apps/smartlytze/docker /local_apps/smartlytze/ha-addon"
scp package.json package-lock.json tsconfig.base.json .dockerignore ha-addon/config.yaml ha-addon/Dockerfile "${PI}:/local_apps/smartlytze/"
scp -r apps packages configs "${PI}:/local_apps/smartlytze/"
scp docker/entrypoint.sh "${PI}:/local_apps/smartlytze/docker/"
scp ha-addon/run.sh "${PI}:/local_apps/smartlytze/ha-addon/"
scp services/vision/requirements.txt services/vision/*.py "${PI}:/local_apps/smartlytze/services/vision/"
```

### Option B — macOS / Linux

```bash
PI="root@homeassistant.local"

ssh "$PI" "mkdir -p /local_apps/smartlytze/services/vision /local_apps/smartlytze/docker /local_apps/smartlytze/ha-addon"
scp package.json package-lock.json tsconfig.base.json .dockerignore ha-addon/config.yaml ha-addon/Dockerfile "${PI}:/local_apps/smartlytze/"
tar -cf - --exclude='.venv' --exclude='__pycache__' apps packages configs docker/entrypoint.sh ha-addon/run.sh services/vision | ssh "$PI" "tar -xf - -C /local_apps/smartlytze"
```

---

## Step 3 — Reload the Store & Install SmartLytze

1. **Refresh Home Assistant's local app store:**
   - **UI:** Go to **Settings → Apps → Install app** → click **⋮** (top right) → **Check for updates**.
   - **SSH:**
     ```bash
     ha store reload
     ha store apps | grep -i smartlytze
     ```
2. **Install SmartLytze:**
   - **UI:** Scroll to **Local apps**, click **SmartLytze**, and click **Install**.
   - **SSH:**
     ```bash
     ha apps install local_smartlytze
     ```

### Watching Build Progress (First Build Takes ~5–10+ Minutes)

On a Raspberry Pi 4, the first build takes several minutes while Docker installs `ffmpeg`, compiles the TypeScript/Vite frontend, and installs OpenCV, MediaPipe, and NumPy for ARM64 (`aarch64`).

- **Navigating away does NOT cancel the build:** If you leave the install page while the button shows a spinner, Supervisor keeps building in the background (the UI just hides the spinner when you return).
- **Watch live build output in SSH:**
  ```bash
  ha supervisor logs -f
  ```
- **Or view logs in the UI:** Go to **Settings → System → Logs** and change the top-right dropdown from *Home Assistant Core* to **Supervisor**.

---

## Step 4 — Configure, Start, and Open SmartLytze

### Configuration tab (`ha-addon/config.yaml`)

1. **`pose_model`** — MediaPipe Pose Landmarker supports all three models (MediaPipe calls the middle tier `full` rather than `medium`):
   - `lite` *(default)* — Fastest / lowest CPU. **Recommended for Raspberry Pi 4.**
   - `full` — Middle tier balancing speed and accuracy. Good for **Raspberry Pi 5** or desktop.
   - `heavy` — Highest accuracy (especially cross-body pointing and B&W night vision), heaviest on CPU.
   *(You can also switch models live later in SmartLytze under **Settings → Pose Tracking Model**.)*
2. **`ha_url` & `ha_token`** — **Leave both blank** when running as a Home Assistant App. SmartLytze automatically connects to Home Assistant through the built-in Supervisor API (`SUPERVISOR_TOKEN`).
3. **`dry_run`** — Optional: set to `true` while you calibrate cameras and test clap-and-point rays without toggling physical lights, then set back to `false` when ready.

Click **Save**.

### Info tab — Security Rating & Ingress Badges

On SmartLytze's app page you'll notice two badges:

- **`7` (Security Rating, out of 8):** Home Assistant scores apps from `1` to `8` (higher is better) based on sandbox permissions. Apps start at `5`, and SmartLytze earns `+2` for using **Ingress** with no privileged host/Docker access (`8/8` only adds a custom AppArmor profile).
- **`Ingress`:** Home Assistant proxies and embeds SmartLytze's Web UI inside your Home Assistant dashboard, sidebar, and mobile app (including remote Nabu Casa `*.ui.nabu.casa` access) using your existing Home Assistant login.

Recommended toggles on the **Info** tab:
- Turn on **Show in sidebar** for one-click access.
- After confirming everything starts cleanly, turn on **Start on boot** and **Watchdog**.

Click **Start**, wait ~10–15 seconds for the Node API and Python Vision worker to come up, then click **Open Web UI** (or the sidebar icon). You can also access it directly on your LAN at `http://homeassistant.local:3001`.

---

## Step 5 — Updating & Rebuilding Local Dev Installs

### Fastest: One-Command `npm run deploy:ha`

From the repository root on your computer:
```powershell
npm run deploy:ha
# Custom host, port, or tail logs afterward:
npm run deploy:ha -- --host root@192.168.1.50 --logs
```
`scripts/deploy-ha.mjs` automatically strips the `image:` line from `ha-addon/config.yaml` (so Supervisor builds from your local `Dockerfile`), streams your updated source files over a binary `tar` pipe, runs `ha store reload`, rebuilds `local_smartlytze`, and restarts the app.

### Manual fallback (`scp` + `tar`)

1. **Copy updated files from your computer:**
   - **Windows PowerShell:**
     ```powershell
     $PI = "root@homeassistant.local"
     scp package.json package-lock.json tsconfig.base.json .dockerignore ha-addon/Dockerfile "${PI}:/local_apps/smartlytze/"
     # Note: strip `image:` from config.yaml if you want Supervisor to build locally instead of pulling GHCR
     cmd /c "tar -cf - --exclude=node_modules --exclude=.venv --exclude=__pycache__ --exclude=dist apps packages configs docker/entrypoint.sh ha-addon/run.sh services/vision | ssh $PI tar -xf - -C /local_apps/smartlytze"
     ```
   - **macOS / Linux:**
     ```bash
     PI="root@homeassistant.local"
     scp package.json package-lock.json tsconfig.base.json .dockerignore ha-addon/Dockerfile "${PI}:/local_apps/smartlytze/"
     tar -cf - --exclude='node_modules' --exclude='.venv' --exclude='__pycache__' --exclude='dist' apps packages configs docker/entrypoint.sh ha-addon/run.sh services/vision | ssh "$PI" "tar -xf - -C /local_apps/smartlytze"
     ```
2. **Rebuild & restart the app:**
   - **UI:** Open SmartLytze's **Info** tab and click **Rebuild**, then **Restart**.
   - **SSH:**
     ```bash
     ha apps rebuild local_smartlytze
     ha apps restart local_smartlytze
     ```
3. **Hard-refresh your browser** (`Ctrl + Shift + R` / `Cmd + Shift + R`) so the updated frontend assets load.

> [!TIP]
> **How fast are rebuilds?** Docker caches the slow `apt-get` (`ffmpeg`) and Python `pip install` (OpenCV/MediaPipe) layers as long as `services/vision/requirements.txt` hasn't changed. Rebuilds skip those and usually take ~1–5 minutes on a Pi 4 (mostly TypeScript/Vite compilation).

---

## Alternative — Standalone Docker Container

If you run **Home Assistant Container / Core** (without Supervisor / **Settings → Apps**), or want to run SmartLytze on a separate Raspberry Pi or Linux box:

1. Copy this repository onto your Pi or host (`git clone ...` or `scp`).
2. Start the single container (`Dockerfile` + [`docker-compose.yml`](../docker-compose.yml)):
   ```bash
   docker compose up -d --build
   ```
3. Open `http://homeassistant.local:3001` (or your host's IP on port `3001`) in your browser.
4. In Home Assistant, go to your user profile → **Security** tab → **Create token** (Long-Lived Access Token).
5. In SmartLytze, open **Settings → Home Assistant Connection**, enter your Home Assistant URL (e.g., `http://192.168.1.50:8123`) and token, and pick **Lite** (Pi 4) or **Full** (Pi 5) under **Pose Tracking Model**.

---

## Troubleshooting

- **Don't see "Add-on Store" or "Local apps":**
  - Home Assistant 2026.2+ uses **Settings → Apps → Install app** instead of *Add-on Store*.
  - Confirm `config.yaml` and `Dockerfile` are placed at `/local_apps/smartlytze/config.yaml` and `/local_apps/smartlytze/Dockerfile`, then run `ha store reload`.
  - Check `ha supervisor logs | tail -n 30` for any `config.yaml` validation errors.
- **Blank white screen when clicking the sidebar icon (Ingress):**
  - If `http://homeassistant.local:3001` loads but the HA sidebar icon shows a blank page after an update, do a hard refresh (`Ctrl + Shift + R` / `Cmd + Shift + R`) to clear any cached bundle, or rebuild and restart (`ha apps rebuild local_smartlytze`, `ha apps restart local_smartlytze`).
- **Don't see the "Rebuild" button in the UI:**
  - The **Rebuild** button only appears on the **Info** tab *after* the initial install finishes. Run `ha apps info local_smartlytze` over SSH to check state, or `ha apps install local_smartlytze` if the first install hadn't finished.
- **`tar: invalid tar magic` on Windows:**
  - PowerShell 5.1 corrupts raw binary pipes. Prefix the pipeline with `cmd /c "..."` as shown in [Step 2](#option-a--windows-powershell-single-stream-tar-over-ssh).
- **App fails to start or cameras/HA won't connect:**
  - Tail SmartLytze's runtime logs over SSH:
    ```bash
    ha apps logs local_smartlytze
    ```
