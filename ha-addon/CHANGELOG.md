# Changelog

## 0.2.1

- Added `libegl1` and `libgles2` system libraries required by MediaPipe Pose Landmarker in Linux containers (fixes `libEGL.so.1` error when loading pose models).
- Added automatic background pose model pre-warming on startup and clearer UI/video overlay status indicators.
- Added manual wall coordinate/length/angle entry & precision editing (3 decimals), light duplication (`Duplicate` button and `Ctrl+C` / `Ctrl+V`), and clear-to-empty numeric inputs across the blueprint and panels.
- Added GitHub Actions multi-arch GHCR builds (`aarch64` / `amd64`) for 1-click Home Assistant updates.

## 0.2.0

- Initial Home Assistant App release with Ingress support, multi-room 2D/3D floorplan editor, ChArUco camera calibration, and clap-and-point light control.
