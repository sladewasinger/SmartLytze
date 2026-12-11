# Built-In & Community Lens Profiles

SmartLytze automatically loads any `*.json` file placed in this folder on API startup (without overwriting profiles you have already saved or customized in the database).

Any loaded preset appears immediately under **Calibrate Position → Step 2 — Lens Calibration → Saved & Imported Lens Profiles (Skip ChArUco)**.

## Adding a Measured Camera Preset

After calibrating a camera (for example a **Wyze Cam v3**, **Wyze Cam v2**, or **Wyze Cam v4**) in **Calibrate Position → Step 2**:

1. Click **Save Lens Profile**, then click **Export JSON** to download the `.json` file (or export directly from **Export Active JSON**).
2. Drop that `.json` file into `configs/lens-profiles/` with a descriptive filename such as:
   - `wyze-cam-v3-1080p.json`
   - `wyze-cam-v2-1080p.json`
   - `wyze-cam-v4-2k.json`
3. Restart SmartLytze (or import the `.json` directly in the UI via **Import JSON** without restarting).

## JSON Format

You can drop either a full exported SmartLytze `LensProfile` JSON or a minimal OpenCV intrinsics object:

```json
{
  "lensProfileId": "wyze-cam-v3-1080p",
  "name": "Wyze Cam v3 (1080p)",
  "imageWidth": 1920,
  "imageHeight": 1080,
  "cameraMatrix": [
    [1050.0, 0.0, 960.0],
    [0.0, 1050.0, 540.0],
    [0.0, 0.0, 1.0]
  ],
  "distCoeffs": [-0.32, 0.11, 0.0, 0.0, -0.02],
  "distortionModel": "plumb_bob",
  "intrinsicsRmsErrorPx": 0.42,
  "intrinsicsSampleCount": 15
}
```

> **Note:** Wide-angle security cameras (Wyze v2/v3/v4) vary significantly with resolution, firmware crop, and barrel distortion, so only store **real measured matrices** here rather than guessed specs.
