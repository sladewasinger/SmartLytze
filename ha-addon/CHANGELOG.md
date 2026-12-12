# Changelog

## 0.2.2

- Pinned Linux container builds to Python 3.11 + `mediapipe==0.10.18` (baseline ARMv8.0 Cortex-A72 compatible) to fix the Raspberry Pi 4 `compiled with aes enabled` (`SIGILL`) crash.
- Added high-frequency finger snap detection + rolling burst triggering with configurable mode and sensitivity.
- Added direct Wyze Cam (Thingino) speaker chimes over ONVIF/RTSP backchannel (`wake`, `confirm`, `timeout`) with automatic mic self-trigger blanking.
- Added relaxed horizontal/reclined couch pose support with upper-body PnP and monocular scale depth fallback.
- Added `HandLandmarker` finger-gun fallback (with wrist/motion ROI cropping and IR contrast boost) when forearm pointing is not detected.

## 0.2.1

- Added `libegl1` and `libgles2` system libraries required by MediaPipe Pose Landmarker in Linux containers (fixes `libEGL.so.1` error when loading pose models).
- Added automatic background pose model pre-warming on startup and clearer UI/video overlay status indicators.
- Added manual wall coordinate/length/angle entry & precision editing (3 decimals), light duplication (`Duplicate` button and `Ctrl+C` / `Ctrl+V`), and clear-to-empty numeric inputs across the blueprint and panels.
- Added GitHub Actions multi-arch GHCR builds (`aarch64` / `amd64`) for 1-click Home Assistant updates.

## 0.2.0

- Initial Home Assistant App release with Ingress support, multi-room 2D/3D floorplan editor, ChArUco camera calibration, and clap-and-point light control.
