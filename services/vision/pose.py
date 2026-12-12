from __future__ import annotations

import logging
import math
import os
import shutil
import threading
import time
import urllib.request
from typing import Any

import cv2
import numpy as np

from capture import default_sim_intrinsics, look_at_room_to_camera

logger = logging.getLogger("smartlytze.vision.pose")

POSE_MODEL_URLS: dict[str, str] = {
    "lite": (
        "https://storage.googleapis.com/mediapipe-models/pose_landmarker/"
        "pose_landmarker_lite/float16/latest/pose_landmarker_lite.task"
    ),
    "full": (
        "https://storage.googleapis.com/mediapipe-models/pose_landmarker/"
        "pose_landmarker_full/float16/latest/pose_landmarker_full.task"
    ),
    "heavy": (
        "https://storage.googleapis.com/mediapipe-models/pose_landmarker/"
        "pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task"
    ),
}
MODEL_URL = POSE_MODEL_URLS["full"]


def _enhance_low_contrast_ir(bgr: np.ndarray) -> np.ndarray:
    """Apply gentle CLAHE contrast boost on monochrome/IR frames so arms crossing the torso stand out."""
    if bgr.ndim != 3 or bgr.shape[2] != 3:
        return bgr
    # Subsample to cheaply check if frame is grayscale / IR night vision
    sample = bgr[::16, ::16]
    diff_rg = float(np.mean(np.abs(sample[:, :, 2].astype(np.int16) - sample[:, :, 1].astype(np.int16))))
    diff_gb = float(np.mean(np.abs(sample[:, :, 1].astype(np.int16) - sample[:, :, 0].astype(np.int16))))
    if (diff_rg + diff_gb) < 8.0:
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        enhanced = clahe.apply(gray)
        return cv2.cvtColor(enhanced, cv2.COLOR_GRAY2BGR)
    return bgr

# Standard 33 MediaPipe Pose skeleton connections (subset for clean drawing)
POSE_CONNECTIONS = [
    (11, 12), (11, 13), (13, 15), (12, 14), (14, 16),
    (11, 23), (12, 24), (23, 24),
    (23, 25), (25, 27), (27, 29), (27, 31),
    (24, 26), (26, 28), (28, 30), (28, 32),
]


class PoseEstimator:
    """Thread-safe MediaPipe PoseLandmarker supporting VIDEO mode per camera + IMAGE fallback."""

    def __init__(self, model_dir: str, variant: str | None = None):
        self.model_dir = model_dir
        requested = (variant or os.environ.get("POSE_MODEL", "full")).strip().lower()
        self.model_variant = requested if requested in POSE_MODEL_URLS else "full"
        self.model_path = self._path_for_variant(self.model_variant)
        self._image_landmarker: Any = None
        self._video_landmarkers: dict[str, Any] = {}
        self._camera_locks: dict[str, threading.Lock] = {}
        self._last_ts_ms: dict[str, int] = {}
        self._load_error: str | None = None
        self._downloading: bool = False
        self._lock = threading.Lock()
        self._download_lock = threading.Lock()
        self._cache: dict[str, tuple[float, int | None, bool, dict[str, Any] | None]] = {}

    def _path_for_variant(self, variant: str) -> str:
        return os.path.join(self.model_dir, f"pose_landmarker_{variant}.task")

    def _create_landmarker(self, video_mode: bool) -> Any:
        import mediapipe as mp

        delegate_enum = getattr(mp.tasks.BaseOptions, "Delegate", None)
        base_kwargs: dict[str, Any] = {"model_asset_path": self.model_path}
        if delegate_enum is not None and hasattr(delegate_enum, "CPU"):
            base_kwargs["delegate"] = delegate_enum.CPU
        base_opts = mp.tasks.BaseOptions(**base_kwargs)
        mode = (
            mp.tasks.vision.RunningMode.VIDEO
            if video_mode
            else mp.tasks.vision.RunningMode.IMAGE
        )
        opts = mp.tasks.vision.PoseLandmarkerOptions(
            base_options=base_opts,
            running_mode=mode,
            num_poses=1,
            min_pose_detection_confidence=0.50,
            min_pose_presence_confidence=0.45,
            min_tracking_confidence=0.40,
        )
        return mp.tasks.vision.PoseLandmarker.create_from_options(opts)

    def _download_model_atomic(self, variant: str, target_path: str) -> None:
        os.makedirs(self.model_dir, exist_ok=True)
        url = POSE_MODEL_URLS[variant]
        tmp_path = f"{target_path}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with urllib.request.urlopen(url, timeout=120) as resp, open(tmp_path, "wb") as out:
                shutil.copyfileobj(resp, out)
            os.replace(tmp_path, target_path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    def set_model_variant(self, variant: str, allow_download: bool = True) -> bool:
        cleaned = variant.strip().lower()
        if cleaned not in POSE_MODEL_URLS:
            raise ValueError(f"Unsupported pose model variant '{variant}'. Choose lite, full, or heavy.")
        target_path = self._path_for_variant(cleaned)
        if not os.path.exists(target_path):
            if not allow_download:
                return False
            with self._download_lock:
                if not os.path.exists(target_path):
                    with self._lock:
                        self._downloading = True
                        self._load_error = None
                    try:
                        self._download_model_atomic(cleaned, target_path)
                    except Exception as exc:
                        with self._lock:
                            self._load_error = f"Model download failed ({cleaned}): {exc}"
                        return False
                    finally:
                        with self._lock:
                            self._downloading = False
        self.close_all()
        with self._lock:
            self.model_variant = cleaned
            self.model_path = target_path
            self._load_error = None
        return self.ensure_loaded(allow_download=False)

    def ensure_loaded(self, allow_download: bool = False) -> bool:
        with self._lock:
            if self._image_landmarker is not None:
                return True
            variant = self.model_variant
            target_path = self.model_path

        downloaded_now = False
        if not os.path.exists(target_path):
            if allow_download:
                with self._download_lock:
                    if not os.path.exists(target_path):
                        with self._lock:
                            self._downloading = True
                            self._load_error = None
                        try:
                            self._download_model_atomic(variant, target_path)
                            downloaded_now = True
                        except Exception as exc:
                            with self._lock:
                                self._load_error = f"Model download failed: {exc}"
                            return False
                        finally:
                            with self._lock:
                                self._downloading = False
            else:
                # Gracefully fall back to any already-downloaded model variant on disk
                fallback_found: tuple[str, str] | None = None
                for cand in ("full", "heavy", "lite"):
                    cand_path = self._path_for_variant(cand)
                    if os.path.exists(cand_path):
                        fallback_found = (cand, cand_path)
                        break
                if fallback_found is None:
                    return False
                with self._lock:
                    self.model_variant, self.model_path = fallback_found
                    variant, target_path = fallback_found

        with self._lock:
            if self._image_landmarker is not None:
                return True
            try:
                self._image_landmarker = self._create_landmarker(video_mode=False)
                self._load_error = None
                return True
            except Exception as exc:
                self._load_error = str(exc)
                logger.error("Failed to initialize MediaPipe PoseLandmarker (%s): %s", variant, exc)
                if downloaded_now and not isinstance(exc, (ImportError, OSError)) and os.path.exists(target_path):
                    # Remove potentially corrupt/truncated model file so next download retries cleanly
                    try:
                        os.remove(target_path)
                    except OSError:
                        pass
                return False

    def _get_camera_lock(self, camera_id: str) -> threading.Lock:
        with self._lock:
            lock = self._camera_locks.get(camera_id)
            if lock is None:
                lock = threading.Lock()
                self._camera_locks[camera_id] = lock
            return lock

    def reset_camera(self, camera_id: str) -> None:
        cam_lock = self._get_camera_lock(camera_id)
        with cam_lock:
            with self._lock:
                lm = self._video_landmarkers.pop(camera_id, None)
                self._last_ts_ms.pop(camera_id, None)
                self._cache.pop(camera_id, None)
            if lm is not None:
                try:
                    lm.close()
                except Exception:
                    pass

    def close_all(self) -> None:
        with self._lock:
            lms = list(self._video_landmarkers.values())
            self._video_landmarkers.clear()
            self._last_ts_ms.clear()
            self._cache.clear()
            img_lm = self._image_landmarker
            self._image_landmarker = None
        for lm in lms:
            try:
                lm.close()
            except Exception:
                pass
        if img_lm is not None:
            try:
                img_lm.close()
            except Exception:
                pass

    def status(self) -> dict[str, Any]:
        with self._lock:
            loaded = self._image_landmarker is not None or len(self._video_landmarkers) > 0
            trackers = list(self._video_landmarkers.keys())
            err = self._load_error
            downloading = self._downloading
            variant = self.model_variant
            model_path = self.model_path
        downloaded = [v for v in POSE_MODEL_URLS if os.path.exists(self._path_for_variant(v))]
        return {
            "modelVariant": variant,
            "availableVariants": list(POSE_MODEL_URLS.keys()),
            "downloadedVariants": downloaded,
            "modelPresent": os.path.exists(model_path),
            "modelPath": model_path,
            "loaded": loaded,
            "downloading": downloading,
            "videoTrackers": trackers,
            "error": err,
        }

    def detect_image(
        self,
        bgr: np.ndarray,
        camera_id: str | None = None,
        frame_seq: int | None = None,
        relaxed: bool = False,
    ) -> dict[str, Any] | None:
        now = time.monotonic()
        if camera_id:
            with self._lock:
                cached = self._cache.get(camera_id)
            if cached and cached[2] == relaxed and (
                (frame_seq is not None and cached[1] == frame_seq) or (now - cached[0]) < 0.08
            ):
                return cached[3]

        if not self.ensure_loaded(allow_download=False):
            return None
        import mediapipe as mp

        h, w = bgr.shape[:2]
        if w > 960:
            scale = 960.0 / w
            resized = cv2.resize(bgr, (960, int(round(h * scale))), interpolation=cv2.INTER_AREA)
        else:
            resized = bgr

        enhanced = _enhance_low_contrast_ir(resized)
        rgb = cv2.cvtColor(enhanced, cv2.COLOR_BGR2RGB)
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)

        if camera_id:
            cam_lock = self._get_camera_lock(camera_id)
            with cam_lock:
                now = time.monotonic()
                with self._lock:
                    cached = self._cache.get(camera_id)
                if cached and cached[2] == relaxed and (
                    (frame_seq is not None and cached[1] == frame_seq) or (now - cached[0]) < 0.08
                ):
                    return cached[3]
                try:
                    with self._lock:
                        landmarker = self._video_landmarkers.get(camera_id)
                        if landmarker is None:
                            landmarker = self._create_landmarker(video_mode=True)
                            self._video_landmarkers[camera_id] = landmarker
                        prev_ts = self._last_ts_ms.get(camera_id, 0)
                        ts_ms = max(prev_ts + 1, int(now * 1000))
                    res = landmarker.detect_for_video(mp_img, ts_ms)
                    with self._lock:
                        self._last_ts_ms[camera_id] = ts_ms
                except Exception as exc:
                    logger.warning("MediaPipe VIDEO detection failed for %s: %s", camera_id, exc)
                    with self._lock:
                        bad = self._video_landmarkers.pop(camera_id, None)
                        self._last_ts_ms.pop(camera_id, None)
                    if bad is not None:
                        try:
                            bad.close()
                        except Exception:
                            pass
                    return None
        else:
            with self._lock:
                if self._image_landmarker is None:
                    return None
                try:
                    res = self._image_landmarker.detect(mp_img)
                except Exception as exc:
                    logger.warning("MediaPipe IMAGE detection failed: %s", exc)
                    return None

        if not res.pose_landmarks:
            if camera_id:
                with self._lock:
                    self._cache[camera_id] = (now, frame_seq, relaxed, None)
            return None

        lm = res.pose_landmarks[0]
        img_lms = [
            [
                float(p.x * w),
                float(p.y * h),
                float(p.visibility if getattr(p, "visibility", None) is not None else 1.0),
            ]
            for p in lm
        ]

        if not _is_plausible_human_pose(img_lms, w, h, relaxed=relaxed):
            if camera_id:
                with self._lock:
                    self._cache[camera_id] = (now, frame_seq, relaxed, None)
            return None

        # MediaPipe pose_world_landmarks is in OpenCV camera-aligned axes:
        # +X right in image, +Y down in image, +Z away from camera (closer = negative Z).
        cam_world_lms: list[list[float]] = []
        room_zup_lms: list[list[float]] = []
        if res.pose_world_landmarks:
            for p in res.pose_world_landmarks[0]:
                cam_world_lms.append([float(p.x), float(p.y), float(p.z)])
                # Uncalibrated Z-up fallback assuming camera on South wall looking +Y (North):
                # +X_cam -> +X_room, +Z_cam (away) -> +Y_room, -Y_cam (up) -> +Z_room
                room_zup_lms.append([float(p.x), float(p.z), float(-p.y)])
        else:
            cam_world_lms = [[0.0, 0.0, 0.0] for _ in range(33)]
            room_zup_lms = [[0.0, 0.0, 0.0] for _ in range(33)]

        vis_vals = [float(p.visibility if getattr(p, "visibility", None) is not None else 1.0) for p in lm]
        result = {
            "imageLandmarks": img_lms,
            "hipRelativeCamLandmarks": cam_world_lms,
            "hipRelativeLandmarks": room_zup_lms,
            "poseConfidence": round(float(np.mean(vis_vals)), 3),
        }
        if camera_id:
            with self._lock:
                self._cache[camera_id] = (now, frame_seq, relaxed, result)
        return result


def _is_plausible_human_pose(
    img_lms: list[list[float]],
    img_w: int,
    img_h: int,
    relaxed: bool = False,
) -> bool:
    """
    Reject obvious furniture/background false positives (upside-down, tiny, or low-confidence torsos)
    while accepting side-profile stances. When relaxed=True (active audio-triggered aim window),
    allows horizontal/reclined couch poses where torso and head are nearly level or legs are hidden.
    """
    if len(img_lms) < 25:
        return False

    nose = img_lms[0]
    l_sh, r_sh = img_lms[11], img_lms[12]
    l_hip, r_hip = img_lms[23], img_lms[24]

    if relaxed:
        has_shoulder = max(l_sh[2], r_sh[2]) >= 0.35
        has_head_and_arm = nose[2] >= 0.40 and max(
            img_lms[i][2] for i in (13, 14, 15, 16)
        ) >= 0.35
        if not (has_shoulder or has_head_and_arm):
            return False

        upper_indices = [0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24]
        vis_upper = [img_lms[i] for i in upper_indices if i < len(img_lms) and img_lms[i][2] >= 0.30]
        if len(vis_upper) < 3:
            return False

        xs = [p[0] for p in vis_upper]
        ys = [p[1] for p in vis_upper]
        dx = max(xs) - min(xs)
        dy = max(ys) - min(ys)
        if max(dx / max(img_w, 1), dy / max(img_h, 1)) < 0.04:
            return False
        if dx > img_w * 0.96 or dy > img_h * 0.96:
            return False
        return True

    # Require at least one confident shoulder (in 90-deg side profile the far shoulder is occluded)
    vis_shoulders = [p for p in (l_sh, r_sh) if p[2] >= 0.45]
    if not vis_shoulders or max(l_sh[2], r_sh[2]) < 0.50:
        return False

    # Require enough confident core body landmarks to suppress 2-3 point background noise
    core_indices = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]
    vis_core = [img_lms[i] for i in core_indices if i < len(img_lms) and img_lms[i][2] >= 0.40]
    if len(vis_core) < 4:
        return False

    sh_x = sum(p[0] for p in vis_shoulders) / len(vis_shoulders)
    sh_y = sum(p[1] for p in vis_shoulders) / len(vis_shoulders)

    # Upright check: if nose is visible, it must be above (or near) shoulder height
    if nose[2] >= 0.45 and nose[1] > sh_y + img_h * 0.06:
        return False

    # Upright check using whichever hip(s) are visible (in side profile one hip may be occluded)
    vis_hips = [p for p in (l_hip, r_hip) if p[2] >= 0.40]
    torso_h: float | None = None
    if vis_hips:
        hip_x = sum(p[0] for p in vis_hips) / len(vis_hips)
        hip_y = sum(p[1] for p in vis_hips) / len(vis_hips)
        torso_h = hip_y - sh_y
        if torso_h < img_h * 0.03 or torso_h > img_h * 0.85:
            return False
        if abs(hip_x - sh_x) > torso_h * 2.5:
            return False

    # Scale plausibility: accept either a plausible frontal shoulder span OR a plausible
    # vertical torso/body span for side-profile poses where left & right shoulders overlap in 2D.
    sh_span = math.hypot(l_sh[0] - r_sh[0], l_sh[1] - r_sh[1])
    if len(vis_shoulders) == 2 and sh_span > img_w * 0.85:
        return False

    ys = [p[1] for p in vis_core]
    body_h = max(ys) - min(ys)

    front_scale_ok = len(vis_shoulders) == 2 and (img_w * 0.04 <= sh_span <= img_w * 0.85)
    profile_scale_ok = (
        (torso_h is not None and img_h * 0.06 <= torso_h <= img_h * 0.85)
        or (torso_h is None and body_h >= img_h * 0.14)
    )
    if not (front_scale_ok or profile_scale_ok):
        return False

    return True


def evaluate_pointing_arms(
    room_landmarks: list[list[float]],
    image_landmarks: list[list[float]] | None = None,
    min_elbow_angle_deg: float = 35.0,
    min_forearm_pitch_deg: float = -35.0,
    min_visibility: float = 0.20,
    min_forearm_length_m: float = 0.06,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    """
    Evaluate both left (11,13,15) and right (12,14,16) arms using the forearm's own
    pointing direction (elbow -> wrist), independent of upper-arm posture.
    Setting min_elbow_angle_deg = 0 disables the upper-arm/elbow angle check completely.
    Returns (best_candidate_or_None, per_arm_diagnostics).
    """
    arms = [
        ("left", 11, 13, 15),
        ("right", 12, 14, 16),
    ]
    best: dict[str, Any] | None = None
    diagnostics: list[dict[str, Any]] = []

    for arm_name, sh_idx, el_idx, wr_idx in arms:
        if max(sh_idx, el_idx, wr_idx) >= len(room_landmarks):
            continue

        avg_vis = 1.0
        min_arm_vis = 1.0
        vis_ok = True
        vis_reason = ""
        if image_landmarks is not None and max(sh_idx, el_idx, wr_idx) < len(image_landmarks):
            vis_sh = float(image_landmarks[sh_idx][2])
            vis_el = float(image_landmarks[el_idx][2])
            vis_wr = float(image_landmarks[wr_idx][2])
            min_arm_vis = min(vis_el, vis_wr)
            avg_vis = (vis_sh + vis_el + vis_wr) / 3.0
            sh_thresh = min(0.30, min_visibility)
            if min_arm_vis < min_visibility:
                vis_ok = False
                vis_reason = f"vis {min_arm_vis:.2f} < {min_visibility:.2f}"
            elif min_elbow_angle_deg > 0 and vis_sh < sh_thresh:
                vis_ok = False
                vis_reason = f"sh vis {vis_sh:.2f} < {sh_thresh:.2f}"

        sh = np.array(room_landmarks[sh_idx], dtype=np.float64)
        el = np.array(room_landmarks[el_idx], dtype=np.float64)
        wr = np.array(room_landmarks[wr_idx], dtype=np.float64)

        upper = sh - el
        forearm = wr - el

        len_upper = float(np.linalg.norm(upper))
        len_forearm = float(np.linalg.norm(forearm))

        if len_upper > 1e-4 and len_forearm > 1e-4:
            cos_elbow = float(np.clip(np.dot(upper / len_upper, forearm / len_forearm), -1.0, 1.0))
            elbow_angle_deg = float(np.degrees(np.arccos(cos_elbow)))
        else:
            elbow_angle_deg = 0.0

        if len_forearm > 1e-4:
            forearm_dir = forearm / len_forearm
            forearm_pitch_deg = float(math.degrees(math.asin(float(np.clip(forearm_dir[2], -1.0, 1.0)))))
        else:
            forearm_dir = np.array([0.0, 0.0, -1.0], dtype=np.float64)
            forearm_pitch_deg = -90.0

        reason = "ok"
        if not vis_ok:
            reason = vis_reason or f"vis {min_arm_vis:.2f} < {min_visibility:.2f}"
        elif len_forearm < min_forearm_length_m:
            reason = f"len {len_forearm:.2f}m < {min_forearm_length_m:.2f}m"
        elif min_elbow_angle_deg > 0 and len_upper < 0.05:
            reason = "upper arm too short"
        elif min_elbow_angle_deg > 0 and elbow_angle_deg < min_elbow_angle_deg:
            reason = f"elbow {elbow_angle_deg:.0f} deg < {min_elbow_angle_deg:.0f} deg"
        elif forearm_pitch_deg < min_forearm_pitch_deg:
            reason = f"pitch {forearm_pitch_deg:.0f} deg < {min_forearm_pitch_deg:.0f} deg"

        accepted = reason == "ok"
        diagnostics.append({
            "arm": arm_name,
            "elbowAngleDeg": round(elbow_angle_deg, 1),
            "forearmPitchDeg": round(forearm_pitch_deg, 1),
            "forearmLengthM": round(len_forearm, 3),
            "visibility": round(min_arm_vis, 2),
            "accepted": accepted,
            "reason": reason,
        })

        if not accepted:
            continue

        # Score prefers straighter/more-deliberate arm when both arms happen to be raised
        denom = max(180.0 - min_elbow_angle_deg, 1.0)
        extension_score = (elbow_angle_deg - min_elbow_angle_deg) / denom if min_elbow_angle_deg > 0 else (elbow_angle_deg / 180.0)
        elevation_score = max(
            0.0,
            (forearm_pitch_deg - min_forearm_pitch_deg) / max(90.0 - min_forearm_pitch_deg, 1.0),
        )
        score = extension_score * 1.4 + elevation_score * 1.2 + avg_vis * 0.5

        candidate = {
            "arm": arm_name,
            "origin": [round(float(v), 4) for v in wr],
            "direction": [round(float(v), 5) for v in forearm_dir],
            "elbowAngleDeg": round(elbow_angle_deg, 1),
            "forearmPitchDeg": round(forearm_pitch_deg, 1),
            "forearmLengthM": round(len_forearm, 3),
            "score": round(score, 4),
        }
        if best is None or candidate["score"] > best["score"]:
            best = candidate

    return best, diagnostics


def select_pointing_arm(
    room_landmarks: list[list[float]],
    image_landmarks: list[list[float]] | None = None,
    min_elbow_angle_deg: float = 35.0,
    min_forearm_pitch_deg: float = -35.0,
    min_visibility: float = 0.20,
    min_forearm_length_m: float = 0.06,
) -> dict[str, Any] | None:
    best, _ = evaluate_pointing_arms(
        room_landmarks,
        image_landmarks=image_landmarks,
        min_elbow_angle_deg=min_elbow_angle_deg,
        min_forearm_pitch_deg=min_forearm_pitch_deg,
        min_visibility=min_visibility,
        min_forearm_length_m=min_forearm_length_m,
    )
    return best


class TemporalPoseFilter:
    """Thread-safe per-camera EMA smoother for 3D landmarks and pointing ray to suppress jitter."""

    def __init__(self, landmark_alpha: float = 0.55, ray_alpha: float = 0.45, reset_gap_sec: float = 0.65):
        self.landmark_alpha = landmark_alpha
        self.ray_alpha = ray_alpha
        self.reset_gap_sec = reset_gap_sec
        self._lock = threading.Lock()
        self._state: dict[str, dict[str, Any]] = {}

    def reset_camera(self, camera_id: str) -> None:
        with self._lock:
            self._state.pop(camera_id, None)

    def smooth(
        self,
        camera_id: str,
        room_landmarks: list[list[float]],
        pointing: dict[str, Any] | None,
        now_sec: float,
    ) -> tuple[list[list[float]], dict[str, Any] | None]:
        lms_arr = np.array(room_landmarks, dtype=np.float64)
        with self._lock:
            st = self._state.get(camera_id)

            if st is None or (now_sec - st["ts"]) > self.reset_gap_sec or now_sec < st["ts"]:
                smoothed_lms = lms_arr
                smoothed_ray = pointing
            else:
                a = self.landmark_alpha
                smoothed_lms = a * lms_arr + (1.0 - a) * st["lms"]

                if pointing is None:
                    smoothed_ray = None
                elif st["ray"] is None or st["ray"].get("arm") != pointing.get("arm"):
                    smoothed_ray = pointing
                else:
                    ra = self.ray_alpha
                    prev_o = np.array(st["ray"]["origin"], dtype=np.float64)
                    prev_d = np.array(st["ray"]["direction"], dtype=np.float64)
                    cur_o = np.array(pointing["origin"], dtype=np.float64)
                    cur_d = np.array(pointing["direction"], dtype=np.float64)

                    o_filt = ra * cur_o + (1.0 - ra) * prev_o
                    d_filt = ra * cur_d + (1.0 - ra) * prev_d
                    d_norm = float(np.linalg.norm(d_filt))
                    if d_norm > 1e-6:
                        d_filt = d_filt / d_norm
                    smoothed_ray = {
                        **pointing,
                        "origin": [round(float(v), 4) for v in o_filt],
                        "direction": [round(float(v), 5) for v in d_filt],
                    }

            self._state[camera_id] = {
                "ts": now_sec,
                "lms": smoothed_lms,
                "ray": smoothed_ray,
            }
            return [[round(float(v), 4) for v in row] for row in smoothed_lms.tolist()], smoothed_ray


def simulate_room_pose(
    room_dims: list[float],
    lights: list[dict[str, Any]],
    t_sec: float,
    cam_pos_room: list[float] | None = None,
    R_room_to_cam: list[list[float]] | None = None,
    t_room_to_cam: list[float] | None = None,
    K_list: list[list[float]] | None = None,
    dist_list: list[float] | None = None,
    floor_bounds: list[float] | None = None,
) -> dict[str, Any]:
    """Generate a physically plausible 33-landmark standing person pointing at room/floor lights."""
    L, W, H = room_dims
    if floor_bounds and len(floor_bounds) >= 5:
        min_x, min_y, max_x, max_y, max_h = [float(v) for v in floor_bounds[:5]]
        cx = (min_x + max_x) * 0.5
        cy = (min_y + max_y) * 0.5
        span_x = max(0.5, max_x - min_x)
        span_y = max(0.5, max_y - min_y)
    else:
        cx, cy, max_h = L * 0.5, W * 0.5, H
        span_x, span_y = L, W

    px = cx + min(0.5, span_x * 0.1) * math.sin(t_sec * 0.4)
    py = cy + min(0.35, span_y * 0.08) * math.cos(t_sec * 0.3)

    enabled_lights = [lt for lt in lights if lt.get("enabled", True)]
    if enabled_lights:
        target_idx = int(t_sec / 4.0) % len(enabled_lights)
        target = np.array(enabled_lights[target_idx]["center"], dtype=np.float64)
    else:
        target = np.array([cx, cy, max_h - 0.1], dtype=np.float64)

    r_shoulder = np.array([px + 0.18, py, 1.42], dtype=np.float64)
    aim = target - r_shoulder
    aim_norm = aim / max(np.linalg.norm(aim), 1e-6)
    r_elbow = r_shoulder + aim_norm * 0.28
    r_wrist = r_elbow + aim_norm * 0.26

    pts = np.zeros((33, 3), dtype=np.float64)
    pts[0] = [px, py, 1.66]
    pts[7] = [px - 0.08, py, 1.66]
    pts[8] = [px + 0.08, py, 1.66]
    pts[11] = [px - 0.18, py, 1.42]
    pts[12] = r_shoulder
    pts[13] = [px - 0.22, py, 1.14]
    pts[14] = r_elbow
    pts[15] = [px - 0.23, py + 0.02, 0.88]
    pts[16] = r_wrist
    pts[23] = [px - 0.12, py, 0.95]
    pts[24] = [px + 0.12, py, 0.95]
    pts[25] = [px - 0.13, py, 0.50]
    pts[26] = [px + 0.13, py, 0.50]
    pts[27] = [px - 0.14, py, 0.08]
    pts[28] = [px + 0.14, py, 0.08]
    pts[29] = [px - 0.14, py - 0.05, 0.02]
    pts[30] = [px + 0.14, py - 0.05, 0.02]
    pts[31] = [px - 0.14, py + 0.14, 0.01]
    pts[32] = [px + 0.14, py + 0.14, 0.01]
    for i in range(1, 7):
        pts[i] = pts[0] + [0.02 * (i - 3), 0.02, 0.02]
    for i in range(9, 11):
        pts[i] = pts[0] + [0.02 * (i - 9.5), 0.02, -0.04]
    for i in (17, 19, 21):
        pts[i] = pts[15] + [0.0, 0.03, -0.04]
    for i in (18, 20, 22):
        pts[i] = pts[16] + aim_norm * 0.07

    hip_center = (pts[23] + pts[24]) * 0.5
    hip_rel = (pts - hip_center).tolist()

    if R_room_to_cam is not None and t_room_to_cam is not None:
        R = np.array(R_room_to_cam, dtype=np.float64)
        t_vec = np.array(t_room_to_cam, dtype=np.float64)
    else:
        cpos = np.array(cam_pos_room or [0.45, 0.35, 2.25], dtype=np.float64)
        R, t_vec = look_at_room_to_camera(cpos, np.array([L * 0.5, W * 0.55, 1.1]))

    if K_list is not None and dist_list is not None:
        K = np.array(K_list, dtype=np.float64)
        dist = np.array(dist_list, dtype=np.float64)
    else:
        K, dist = default_sim_intrinsics(1280, 720)

    rvec, _ = cv2.Rodrigues(R)
    cam_pts_sim = (R @ pts.T + t_vec.reshape(3, 1)).T
    proj, _ = cv2.projectPoints(pts, rvec, t_vec, K, dist)
    proj_2d = proj.reshape(-1, 2)
    img_lms = [
        [round(float(x), 1), round(float(y), 1), 0.96 if float(cam_pts_sim[i, 2]) > 0.1 else 0.0]
        for i, (x, y) in enumerate(proj_2d)
    ]

    return {
        "imageLandmarks": img_lms,
        "hipRelativeLandmarks": [[round(v, 4) for v in row] for row in hip_rel],
        "roomSpaceLandmarks": [[round(v, 4) for v in row] for row in pts.tolist()],
        "poseConfidence": 0.96,
        "localizationMethod": "simulated",
        "pointingRay": {
            "origin": [round(float(v), 4) for v in r_wrist],
            "direction": [round(float(v), 5) for v in aim_norm],
        },
    }


def _is_pose_horizontal_or_reclined(
    image_landmarks: list[list[float]],
    rel_room: np.ndarray,
) -> bool:
    """Detect whether the visible person is lying down / heavily reclined (skip Z=0 floor anchor)."""
    sh_pts = [rel_room[i] for i in (11, 12) if i < len(image_landmarks) and image_landmarks[i][2] >= 0.35]
    hip_pts = [rel_room[i] for i in (23, 24) if i < len(image_landmarks) and image_landmarks[i][2] >= 0.35]
    ankle_pts = [rel_room[i] for i in (27, 28) if i < len(image_landmarks) and image_landmarks[i][2] >= 0.35]

    lower_pts = hip_pts if hip_pts else ankle_pts
    if sh_pts and lower_pts:
        sh_c = np.mean(sh_pts, axis=0)
        low_c = np.mean(lower_pts, axis=0)
        vec = sh_c - low_c
        dist = float(np.linalg.norm(vec))
        if dist > 0.15 and abs(float(vec[2])) < 0.55 * dist:
            return True

    # 2D fallback: shoulders and hips nearly horizontal in image
    sh_2d = [image_landmarks[i] for i in (11, 12) if i < len(image_landmarks) and image_landmarks[i][2] >= 0.35]
    hip_2d = [image_landmarks[i] for i in (23, 24) if i < len(image_landmarks) and image_landmarks[i][2] >= 0.35]
    if sh_2d and hip_2d:
        sx = sum(p[0] for p in sh_2d) / len(sh_2d)
        sy = sum(p[1] for p in sh_2d) / len(sh_2d)
        hx = sum(p[0] for p in hip_2d) / len(hip_2d)
        hy = sum(p[1] for p in hip_2d) / len(hip_2d)
        if abs(sy - hy) < abs(sx - hx) * 0.75:
            return True

    return False


def floor_anchor_localize(
    image_landmarks: list[list[float]],
    hip_relative_cam_landmarks: list[list[float]],
    K_list: list[list[float]],
    dist_list: list[float],
    R_room_to_cam: list[list[float]],
    t_room_to_cam: list[float],
    room_dimensions: list[float] | None = None,
    floor_bounds: list[float] | None = None,
) -> tuple[list[list[float]], str]:
    """
    Transform MediaPipe camera-aligned hip-relative landmarks ([+X right, +Y down, +Z away])
    into calibrated room/floor coordinates (right-handed Z-up):
    1. Prefer floor-plane ray intersection when standing and >= 2 foot/ankle landmarks are visible.
    2. Otherwise run solvePnP on visible head/torso/limb joints (couch/sitting/reclined).
    3. Otherwise estimate depth from monocular upper-body segment scale (upper_body_scale).
    4. Fall back to room center if calibration/visibility is insufficient.
    """
    K = np.array(K_list, dtype=np.float64)
    dist = np.array(dist_list, dtype=np.float64)
    R = np.array(R_room_to_cam, dtype=np.float64)
    t_vec = np.array(t_room_to_cam, dtype=np.float64).reshape(3)

    cam_rel = np.array(hip_relative_cam_landmarks, dtype=np.float64)
    # Rotate skeleton from camera axes into room axes
    rel_room = (R.T @ cam_rel.T).T

    cam_pos = -R.T @ t_vec
    L, W, _ = room_dimensions or [4.8, 3.9, 2.5]
    if floor_bounds and len(floor_bounds) >= 4:
        min_x, min_y, max_x, max_y = [float(v) for v in floor_bounds[:4]]
    else:
        min_x, min_y, max_x, max_y = 0.0, 0.0, float(L), float(W)
    center_x = (min_x + max_x) * 0.5
    center_y = (min_y + max_y) * 0.5
    anchors_room: list[np.ndarray] = []
    anchors_rel_room: list[np.ndarray] = []

    is_horizontal = _is_pose_horizontal_or_reclined(image_landmarks, rel_room)

    def _collect_plane_anchors(indices: list[int], plane_z: float) -> None:
        for idx in indices:
            if idx >= len(image_landmarks) or idx >= len(rel_room):
                continue
            u, v, vis = image_landmarks[idx]
            if vis < 0.45:
                continue
            undist = cv2.undistortPoints(np.array([[[u, v]]], dtype=np.float64), K, dist)
            ray_cam = np.array([undist[0, 0, 0], undist[0, 0, 1], 1.0], dtype=np.float64)
            ray_room = R.T @ ray_cam
            if abs(ray_room[2]) < 1e-4:
                continue
            s = (plane_z - cam_pos[2]) / ray_room[2]
            if s <= 0.1 or s > 20.0:
                continue
            hit = cam_pos + s * ray_room
            # Reject horizon outliers landing far outside the floorplan footprint
            if hit[0] < min_x - 0.75 or hit[0] > max_x + 0.75 or hit[1] < min_y - 0.75 or hit[1] > max_y + 0.75:
                continue
            anchors_room.append(hit)
            anchors_rel_room.append(rel_room[idx])

    if not is_horizontal:
        # Prefer heels/toes on Z=0; fall back to ankles on Z=0.08 only if fewer than 2 foot points are visible
        _collect_plane_anchors([29, 30, 31, 32], plane_z=0.0)
        if len(anchors_room) < 2:
            _collect_plane_anchors([27, 28], plane_z=0.08)

    if len(anchors_room) >= 2:
        med_room = np.median(anchors_room, axis=0)
        med_rel = np.median(anchors_rel_room, axis=0)
        offset = med_room - med_rel
        # Plant lowest visible foot on floor plane Z = 0
        min_foot_z = min(float(p[2]) for p in anchors_rel_room)
        offset[2] = -min_foot_z
        room_pts = (rel_room + offset).tolist()
        return [[round(v, 4) for v in row] for row in room_pts], "floor_anchor"

    # Real solvePnP fallback using head + upper-body + limb joints in camera-aligned frame
    core_joint_indices = [0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]
    obj_pts = []
    img_pts = []
    for idx in core_joint_indices:
        if idx >= len(image_landmarks) or idx >= len(hip_relative_cam_landmarks):
            continue
        u, v, vis = image_landmarks[idx]
        if vis >= 0.35:
            obj_pts.append(hip_relative_cam_landmarks[idx])
            img_pts.append([u, v])

    if len(obj_pts) >= 6:
        obj_arr = np.array(obj_pts, dtype=np.float64)
        img_arr = np.array(img_pts, dtype=np.float64).reshape(-1, 1, 2)
        try:
            # Since hip_relative_cam_landmarks is already camera-aligned (R_b ~ I),
            # initialize iterative PnP near identity rotation to avoid 180-deg flip ambiguities.
            rvec_init = np.zeros((3, 1), dtype=np.float64)
            tvec_init = np.array([[0.0], [0.0], [2.5]], dtype=np.float64)
            ok, rvec_b, tvec_b = cv2.solvePnP(
                obj_arr,
                img_arr,
                K,
                dist,
                rvec=rvec_init,
                tvec=tvec_init,
                useExtrinsicGuess=True,
                flags=cv2.SOLVEPNP_ITERATIVE,
            )
            if ok and 0.25 < float(tvec_b[2, 0]) < 15.0:
                proj_check, _ = cv2.projectPoints(obj_arr, rvec_b, tvec_b, K, dist)
                reproj_err = float(cv2.norm(img_arr, proj_check, cv2.NORM_L2) / np.sqrt(len(obj_arr)))
                R_b, _ = cv2.Rodrigues(rvec_b)
                # Ensure rotation stays reasonably close to camera alignment (trace(R_b) > 1.0 => angle < ~90 deg)
                if reproj_err < 60.0 and float(np.trace(R_b)) > 1.0:
                    cam_pts = (R_b @ cam_rel.T + tvec_b.reshape(3, 1)).T
                    room_pts = (R.T @ (cam_pts.T - t_vec.reshape(3, 1))).T
                    return [[round(v, 4) for v in row] for row in room_pts.tolist()], "pnp_fallback"
        except cv2.error:
            pass

    if len(anchors_room) == 1:
        offset = anchors_room[0] - anchors_rel_room[0]
        offset[2] = -float(anchors_rel_room[0][2])
        room_pts = (rel_room + offset).tolist()
        return [[round(v, 4) for v in row] for row in room_pts], "floor_anchor"

    # Monocular upper-body scale depth fallback (e.g. reclined on couch with < 6 visible PnP joints)
    segment_priors = [
        (11, 12, 0.38),
        (11, 13, 0.29),
        (12, 14, 0.29),
        (13, 15, 0.25),
        (14, 16, 0.25),
        (0, 11, 0.30),
        (0, 12, 0.30),
        (7, 8, 0.15),
    ]
    z_ests: list[float] = []
    for i_idx, j_idx, prior_m in segment_priors:
        if max(i_idx, j_idx) >= len(image_landmarks) or max(i_idx, j_idx) >= len(cam_rel):
            continue
        ui, vi, vis_i = image_landmarks[i_idx]
        uj, vj, vis_j = image_landmarks[j_idx]
        if vis_i < 0.35 or vis_j < 0.35:
            continue
        und_i = cv2.undistortPoints(np.array([[[ui, vi]]], dtype=np.float64), K, dist)[0, 0]
        und_j = cv2.undistortPoints(np.array([[[uj, vj]]], dtype=np.float64), K, dist)[0, 0]
        norm_span = math.hypot(float(und_i[0] - und_j[0]), float(und_i[1] - und_j[1]))
        if norm_span < 1e-3:
            continue
        # Prefer cam_rel XY span to account for foreshortening; fall back to anthropometric prior
        xy_span = math.hypot(
            float(cam_rel[i_idx, 0] - cam_rel[j_idx, 0]),
            float(cam_rel[i_idx, 1] - cam_rel[j_idx, 1]),
        )
        ref_len = xy_span if xy_span >= prior_m * 0.35 else prior_m
        z_cand = ref_len / norm_span
        if 0.35 <= z_cand <= 10.0:
            z_ests.append(z_cand)

    if z_ests:
        z_cam = float(np.clip(np.median(z_ests), 0.45, 7.5))
        best_anchor = max(
            (idx for idx in (11, 12, 0, 13, 14, 15, 16) if idx < len(image_landmarks)),
            key=lambda idx: image_landmarks[idx][2],
            default=None,
        )
        if best_anchor is not None and image_landmarks[best_anchor][2] >= 0.35:
            ua, va, _ = image_landmarks[best_anchor]
            und_a = cv2.undistortPoints(np.array([[[ua, va]]], dtype=np.float64), K, dist)[0, 0]
            cam_anchor = np.array([float(und_a[0]) * z_cam, float(und_a[1]) * z_cam, z_cam], dtype=np.float64)
            room_anchor = R.T @ (cam_anchor - t_vec)
            offset = room_anchor - rel_room[best_anchor]
            room_pts = (rel_room + offset).tolist()
            return [[round(v, 4) for v in row] for row in room_pts], "upper_body_scale"

    room_pts = (rel_room + np.array([center_x, center_y, 1.0])).tolist()
    return [[round(v, 4) for v in row] for row in room_pts], "center_fallback"


def draw_pose_overlay(
    bgr: np.ndarray,
    image_landmarks: list[list[float]] | None,
    status_text: str | None = None,
    active_arm: str | None = None,
) -> np.ndarray:
    vis = bgr.copy()
    active_edges = (
        {(11, 13), (13, 15)}
        if active_arm == "left"
        else {(12, 14), (14, 16)}
        if active_arm == "right"
        else set()
    )
    active_joints = (
        {13, 15}
        if active_arm == "left"
        else {14, 16}
        if active_arm == "right"
        else set()
    )

    if image_landmarks:
        for a, b in POSE_CONNECTIONS:
            if a < len(image_landmarks) and b < len(image_landmarks):
                xa, ya, va = image_landmarks[a]
                xb, yb, vb = image_landmarks[b]
                if va > 0.25 and vb > 0.25:
                    is_active = (a, b) in active_edges
                    cv2.line(
                        vis,
                        (int(round(xa)), int(round(ya))),
                        (int(round(xb)), int(round(yb))),
                        (34, 197, 94) if is_active else (56, 189, 248),
                        4 if is_active else 2,
                        cv2.LINE_AA,
                    )
        for idx, (x, y, v) in enumerate(image_landmarks):
            if v > 0.25:
                color = (34, 197, 94) if idx in active_joints else (248, 250, 252)
                cv2.circle(vis, (int(round(x)), int(round(y))), 6 if idx in active_joints else 4, color, -1)

    if status_text:
        h = vis.shape[0]
        cv2.putText(
            vis,
            status_text,
            (18, max(34, h - 22)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.7,
            (34, 197, 94) if image_landmarks else (250, 204, 21),
            2,
            cv2.LINE_AA,
        )
    return vis
