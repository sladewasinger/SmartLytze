from __future__ import annotations

import logging
import math
import os
import shutil
import threading
import urllib.request
from typing import Any

import cv2
import numpy as np

from pose import _enhance_low_contrast_ir

logger = logging.getLogger("smartlytze.vision.hands")

HAND_MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/"
    "hand_landmarker/float16/latest/hand_landmarker.task"
)

HAND_CONNECTIONS = [
    (0, 1), (1, 2), (2, 3), (3, 4),
    (0, 5), (5, 6), (6, 7), (7, 8),
    (5, 9), (9, 10), (10, 11), (11, 12),
    (9, 13), (13, 14), (14, 15), (15, 16),
    (13, 17), (0, 17), (17, 18), (18, 19), (19, 20),
]


def _dist_nd(a: list[float], b: list[float], dims: int = 3) -> float:
    return math.sqrt(sum((float(a[i]) - float(b[i])) ** 2 for i in range(dims)))


def _joint_angle_deg(a: list[float], b: list[float], c: list[float], dims: int = 3) -> float:
    v1 = np.array([float(a[i]) - float(b[i]) for i in range(dims)], dtype=np.float64)
    v2 = np.array([float(c[i]) - float(b[i]) for i in range(dims)], dtype=np.float64)
    n1 = float(np.linalg.norm(v1))
    n2 = float(np.linalg.norm(v2))
    if n1 < 1e-6 or n2 < 1e-6:
        return 0.0
    cos_val = float(np.clip(np.dot(v1 / n1, v2 / n2), -1.0, 1.0))
    return float(math.degrees(math.acos(cos_val)))


def classify_finger_gun(
    hand_img_lms: list[list[float]],
    hand_world_lms: list[list[float]] | None = None,
    handedness: str = "Unknown",
) -> dict[str, Any] | None:
    """
    Classify a 21-landmark MediaPipe hand as a finger-gun pointing gesture:
    - Index finger (5-6-7-8) extended (tip farther from wrist than PIP, PIP angle > 130 deg)
    - At least 2 of middle (9-12), ring (13-16), pinky (17-20) curled toward palm
    """
    if len(hand_img_lms) < 21:
        return None

    use_world = hand_world_lms is not None and len(hand_world_lms) >= 21
    pts = hand_world_lms if use_world else hand_img_lms
    dims = 3 if use_world else 2

    wrist = pts[0]
    idx_mcp, idx_pip, idx_tip = pts[5], pts[6], pts[8]

    d_idx_tip = _dist_nd(wrist, idx_tip, dims)
    d_idx_pip = _dist_nd(wrist, idx_pip, dims)
    if d_idx_pip < 1e-6 or d_idx_tip <= d_idx_pip * 1.18:
        return None

    idx_pip_angle = _joint_angle_deg(idx_mcp, idx_pip, idx_tip, dims)
    if idx_pip_angle <= 130.0:
        return None

    curled_count = 0
    for pip_idx, tip_idx in ((10, 12), (14, 16), (18, 20)):
        d_tip = _dist_nd(wrist, pts[tip_idx], dims)
        d_pip = _dist_nd(wrist, pts[pip_idx], dims)
        if d_pip > 1e-6 and d_tip < d_pip * 1.18:
            curled_count += 1

    if curled_count < 2:
        return None

    if use_world and hand_world_lms is not None:
        w0 = np.array(hand_world_lms[0][:3], dtype=np.float64)
        w5 = np.array(hand_world_lms[5][:3], dtype=np.float64)
        w8 = np.array(hand_world_lms[8][:3], dtype=np.float64)
        v_mcp = w8 - w5
        v_wri = w8 - w0
        n_mcp = float(np.linalg.norm(v_mcp))
        n_wri = float(np.linalg.norm(v_wri))
        if n_mcp < 1e-5 and n_wri < 1e-5:
            return None
        d_mcp = v_mcp / max(n_mcp, 1e-6)
        d_wri = v_wri / max(n_wri, 1e-6)
        dir_cam = 0.7 * d_mcp + 0.3 * d_wri
        dir_norm = float(np.linalg.norm(dir_cam))
        if dir_norm < 1e-6:
            return None
        dir_cam = dir_cam / dir_norm
    else:
        dx = float(hand_img_lms[8][0] - hand_img_lms[5][0])
        dy = float(hand_img_lms[8][1] - hand_img_lms[5][1])
        n2 = math.hypot(dx, dy)
        if n2 < 1e-4:
            return None
        dir_cam = np.array([dx / n2, dy / n2, 0.0], dtype=np.float64)

    ext_ratio = min(2.0, d_idx_tip / max(d_idx_pip, 1e-6))
    score = round(curled_count * 1.0 + ext_ratio + (idx_pip_angle / 180.0), 4)
    return {
        "isFingerGun": True,
        "handedness": handedness,
        "indexAngleDeg": round(idx_pip_angle, 1),
        "curledFingers": curled_count,
        "dirCam": [round(float(v), 5) for v in dir_cam],
        "imageLandmarks": hand_img_lms,
        "worldLandmarks": hand_world_lms,
        "score": score,
    }


def localize_finger_gun_ray(
    hand_det: dict[str, Any],
    K_list: list[list[float]],
    dist_list: list[float],
    R_room_to_cam: list[list[float]],
    t_room_to_cam: list[float],
    pose_room_landmarks: list[list[float]] | None = None,
    pose_image_landmarks: list[list[float]] | None = None,
) -> dict[str, Any]:
    """
    Transform a camera-space finger-gun direction into a 3D room pointing ray,
    anchoring origin to the Pose 3D wrist when nearby or monocular palm scale otherwise.
    """
    R = np.array(R_room_to_cam, dtype=np.float64)
    t_vec = np.array(t_room_to_cam, dtype=np.float64).reshape(3)
    dir_cam = np.array(hand_det["dirCam"], dtype=np.float64)
    dir_room = R.T @ dir_cam
    d_norm = float(np.linalg.norm(dir_room))
    if d_norm > 1e-6:
        dir_room = dir_room / d_norm

    hand_lms = hand_det["imageLandmarks"]
    hw_x, hw_y = float(hand_lms[0][0]), float(hand_lms[0][1])

    # 1. Anchor to Pose 3D wrist if Pose detected a nearby wrist (within 120px)
    if pose_room_landmarks and pose_image_landmarks:
        best_wrist_idx: int | None = None
        best_px_dist = 120.0
        for idx in (15, 16):
            if idx < len(pose_image_landmarks) and idx < len(pose_room_landmarks):
                px, py, vis = pose_image_landmarks[idx]
                if vis >= 0.30:
                    d = math.hypot(float(px) - hw_x, float(py) - hw_y)
                    if d <= best_px_dist:
                        best_px_dist = d
                        best_wrist_idx = idx
        if best_wrist_idx is not None:
            origin = [round(float(v), 4) for v in pose_room_landmarks[best_wrist_idx]]
            return {
                "origin": origin,
                "direction": [round(float(v), 5) for v in dir_room],
                "anchoredToPose": True,
                "localizationMethod": "pose_wrist",
            }

    # 2. Monocular palm-scale depth fallback (hand only / body hidden)
    K = np.array(K_list, dtype=np.float64)
    dist = np.array(dist_list, dtype=np.float64)
    world_lms = hand_det.get("worldLandmarks")

    palm_pairs = [
        (0, 9, 0.090),   # wrist -> middle MCP (~9.0 cm)
        (5, 17, 0.080),  # index MCP -> pinky MCP (~8.0 cm)
    ]
    z_ests: list[float] = []
    for i_idx, j_idx, prior_m in palm_pairs:
        ui, vi = float(hand_lms[i_idx][0]), float(hand_lms[i_idx][1])
        uj, vj = float(hand_lms[j_idx][0]), float(hand_lms[j_idx][1])
        und_i = cv2.undistortPoints(np.array([[[ui, vi]]], dtype=np.float64), K, dist)[0, 0]
        und_j = cv2.undistortPoints(np.array([[[uj, vj]]], dtype=np.float64), K, dist)[0, 0]
        norm_span = math.hypot(float(und_i[0] - und_j[0]), float(und_i[1] - und_j[1]))
        if norm_span < 1e-4:
            continue
        ref_len = prior_m
        if world_lms and max(i_idx, j_idx) < len(world_lms):
            xy_span = math.hypot(
                float(world_lms[i_idx][0] - world_lms[j_idx][0]),
                float(world_lms[i_idx][1] - world_lms[j_idx][1]),
            )
            if xy_span >= prior_m * 0.35:
                ref_len = xy_span
        z_cand = ref_len / norm_span
        if 0.3 <= z_cand <= 8.5:
            z_ests.append(z_cand)

    z_cam = float(np.clip(np.median(z_ests), 0.4, 6.5)) if z_ests else 2.2
    und_w = cv2.undistortPoints(np.array([[[hw_x, hw_y]]], dtype=np.float64), K, dist)[0, 0]
    cam_pt = np.array([float(und_w[0]) * z_cam, float(und_w[1]) * z_cam, z_cam], dtype=np.float64)
    room_origin = R.T @ (cam_pt - t_vec)

    return {
        "origin": [round(float(v), 4) for v in room_origin],
        "direction": [round(float(v), 5) for v in dir_room],
        "anchoredToPose": False,
        "localizationMethod": "hand_finger_gun",
    }


def _find_motion_roi(
    bgr: np.ndarray,
    prev_bgr: np.ndarray,
    min_crop: int = 360,
) -> tuple[int, int, int, int] | None:
    if bgr.shape != prev_bgr.shape:
        return None
    h, w = bgr.shape[:2]
    small_cur = cv2.cvtColor(cv2.resize(bgr, (320, 180)), cv2.COLOR_BGR2GRAY)
    small_prev = cv2.cvtColor(cv2.resize(prev_bgr, (320, 180)), cv2.COLOR_BGR2GRAY)
    diff = cv2.absdiff(small_cur, small_prev)
    _, thresh = cv2.threshold(diff, 22, 255, cv2.THRESH_BINARY)
    thresh = cv2.dilate(thresh, np.ones((5, 5), np.uint8), iterations=2)
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    largest = max(contours, key=cv2.contourArea)
    if cv2.contourArea(largest) < 20:
        return None
    x, y, bw, bh = cv2.boundingRect(largest)
    cx = int(round((x + bw * 0.5) * (w / 320.0)))
    cy = int(round((y + bh * 0.5) * (h / 180.0)))
    side = max(min_crop, int(round(max(bw * (w / 320.0), bh * (h / 180.0)) * 1.8)))
    side = min(side, max(w, h))
    half = side // 2
    x0 = max(0, min(w - side, cx - half))
    y0 = max(0, min(h - side, cy - half))
    x1 = min(w, x0 + side)
    y1 = min(h, y0 + side)
    if (x1 - x0) < 80 or (y1 - y0) < 80:
        return None
    return (x0, y0, x1, y1)


class HandFingerGunDetector:
    """Thread-safe MediaPipe HandLandmarker wrapper with wrist/motion ROI cropping and IR boost."""

    def __init__(self, model_dir: str):
        self.model_dir = model_dir
        self.model_path = os.path.join(model_dir, "hand_landmarker.task")
        self._landmarker: Any = None
        self._load_error: str | None = None
        self._downloading: bool = False
        self._lock = threading.Lock()
        self._download_lock = threading.Lock()

    def _create_landmarker(self) -> Any:
        import mediapipe as mp

        delegate_enum = getattr(mp.tasks.BaseOptions, "Delegate", None)
        base_kwargs: dict[str, Any] = {"model_asset_path": self.model_path}
        if delegate_enum is not None and hasattr(delegate_enum, "CPU"):
            base_kwargs["delegate"] = delegate_enum.CPU
        base_opts = mp.tasks.BaseOptions(**base_kwargs)
        opts = mp.tasks.vision.HandLandmarkerOptions(
            base_options=base_opts,
            running_mode=mp.tasks.vision.RunningMode.IMAGE,
            num_hands=2,
            min_hand_detection_confidence=0.42,
            min_hand_presence_confidence=0.40,
            min_tracking_confidence=0.40,
        )
        return mp.tasks.vision.HandLandmarker.create_from_options(opts)

    def _download_model_atomic(self) -> None:
        os.makedirs(self.model_dir, exist_ok=True)
        tmp_path = f"{self.model_path}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with urllib.request.urlopen(HAND_MODEL_URL, timeout=120) as resp, open(tmp_path, "wb") as out:
                shutil.copyfileobj(resp, out)
            os.replace(tmp_path, self.model_path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    def ensure_loaded(self, allow_download: bool = False) -> bool:
        with self._lock:
            if self._landmarker is not None:
                return True

        downloaded_now = False
        if not os.path.exists(self.model_path):
            if not allow_download:
                return False
            with self._download_lock:
                if not os.path.exists(self.model_path):
                    with self._lock:
                        self._downloading = True
                        self._load_error = None
                    try:
                        self._download_model_atomic()
                        downloaded_now = True
                    except Exception as exc:
                        with self._lock:
                            self._load_error = f"Hand model download failed: {exc}"
                        return False
                    finally:
                        with self._lock:
                            self._downloading = False

        with self._lock:
            if self._landmarker is not None:
                return True
            try:
                self._landmarker = self._create_landmarker()
                self._load_error = None
                return True
            except Exception as exc:
                self._load_error = str(exc)
                logger.error("Failed to initialize MediaPipe HandLandmarker: %s", exc)
                if downloaded_now and not isinstance(exc, (ImportError, OSError)) and os.path.exists(self.model_path):
                    try:
                        os.remove(self.model_path)
                    except OSError:
                        pass
                return False

    def close(self) -> None:
        with self._lock:
            lm = self._landmarker
            self._landmarker = None
        if lm is not None:
            try:
                lm.close()
            except Exception:
                pass

    def status(self) -> dict[str, Any]:
        with self._lock:
            loaded = self._landmarker is not None
            err = self._load_error
            downloading = self._downloading
        return {
            "modelPresent": os.path.exists(self.model_path),
            "modelPath": self.model_path,
            "loaded": loaded,
            "downloading": downloading,
            "error": err,
        }

    def _run_on_roi(
        self,
        bgr: np.ndarray,
        roi: tuple[int, int, int, int],
        max_dim: int = 640,
    ) -> list[dict[str, Any]]:
        import mediapipe as mp

        x0, y0, x1, y1 = roi
        crop = bgr[y0:y1, x0:x1]
        if crop.size == 0:
            return []
        ch, cw = crop.shape[:2]
        if max(cw, ch) > max_dim:
            scale = float(max_dim) / max(cw, ch)
            resized = cv2.resize(
                crop,
                (max(1, int(round(cw * scale))), max(1, int(round(ch * scale)))),
                interpolation=cv2.INTER_AREA,
            )
        else:
            resized = crop

        enhanced = _enhance_low_contrast_ir(resized)
        rgb = cv2.cvtColor(enhanced, cv2.COLOR_BGR2RGB)
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)

        with self._lock:
            if self._landmarker is None:
                return []
            try:
                res = self._landmarker.detect(mp_img)
            except Exception as exc:
                logger.debug("HandLandmarker detect failed: %s", exc)
                return []

        if not res.hand_landmarks:
            return []

        out: list[dict[str, Any]] = []
        for idx, lms in enumerate(res.hand_landmarks):
            img_pts = [[float(x0 + p.x * cw), float(y0 + p.y * ch), 1.0] for p in lms]
            world_pts = None
            if res.hand_world_landmarks and idx < len(res.hand_world_landmarks):
                world_pts = [
                    [float(p.x), float(p.y), float(p.z)] for p in res.hand_world_landmarks[idx]
                ]
            handed = "Unknown"
            if res.handedness and idx < len(res.handedness) and res.handedness[idx]:
                handed = str(res.handedness[idx][0].category_name or "Unknown")
            det = classify_finger_gun(img_pts, world_pts, handedness=handed)
            if det is not None:
                out.append(det)
        return out

    def detect_finger_gun(
        self,
        bgr: np.ndarray,
        prev_bgr: np.ndarray | None = None,
        wrist_hints: list[tuple[float, float]] | None = None,
    ) -> dict[str, Any] | None:
        if not self.ensure_loaded(allow_download=False):
            return None

        h, w = bgr.shape[:2]
        rois: list[tuple[int, int, int, int]] = []

        if wrist_hints:
            side = min(400, max(w, h))
            half = side // 2
            for wx, wy in wrist_hints:
                cx, cy = int(round(wx)), int(round(wy))
                x0 = max(0, min(w - side, cx - half))
                y0 = max(0, min(h - side, cy - half))
                rois.append((x0, y0, min(w, x0 + side), min(h, y0 + side)))
        elif prev_bgr is not None:
            m_roi = _find_motion_roi(bgr, prev_bgr, min_crop=360)
            if m_roi is not None:
                rois.append(m_roi)

        rois.append((0, 0, w, h))

        best: dict[str, Any] | None = None
        for idx, roi in enumerate(rois):
            max_dim = 960 if idx == len(rois) - 1 and roi == (0, 0, w, h) else 640
            cands = self._run_on_roi(bgr, roi, max_dim=max_dim)
            for c in cands:
                if best is None or c["score"] > best["score"]:
                    best = c
            if best is not None:
                break
        return best


def draw_hand_overlay(
    bgr: np.ndarray,
    hand_img_lms: list[list[float]] | None,
    status_text: str | None = None,
) -> np.ndarray:
    vis = bgr.copy()
    if hand_img_lms:
        for a, b in HAND_CONNECTIONS:
            if a < len(hand_img_lms) and b < len(hand_img_lms):
                xa, ya = hand_img_lms[a][0], hand_img_lms[a][1]
                xb, yb = hand_img_lms[b][0], hand_img_lms[b][1]
                cv2.line(
                    vis,
                    (int(round(xa)), int(round(ya))),
                    (int(round(xb)), int(round(yb))),
                    (34, 197, 94),
                    2,
                    cv2.LINE_AA,
                )
        for idx, pt in enumerate(hand_img_lms):
            color = (34, 197, 94) if idx == 8 else (248, 250, 252)
            cv2.circle(
                vis,
                (int(round(pt[0])), int(round(pt[1]))),
                6 if idx == 8 else 3,
                color,
                -1,
            )

    if status_text:
        h = vis.shape[0]
        cv2.putText(
            vis,
            status_text,
            (18, max(34, h - 22)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.7,
            (34, 197, 94),
            2,
            cv2.LINE_AA,
        )
    return vis
