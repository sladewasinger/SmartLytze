from __future__ import annotations

import math
import os
import threading
import time
import urllib.request
from typing import Any

import cv2
import numpy as np

from capture import default_sim_intrinsics, look_at_room_to_camera

MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/pose_landmarker/"
    "pose_landmarker_lite/float16/latest/pose_landmarker_lite.task"
)

# Standard 33 MediaPipe Pose skeleton connections (subset for clean drawing)
POSE_CONNECTIONS = [
    (11, 12), (11, 13), (13, 15), (12, 14), (14, 16),
    (11, 23), (12, 24), (23, 24),
    (23, 25), (25, 27), (27, 29), (27, 31),
    (24, 26), (26, 28), (28, 30), (28, 32),
]


class PoseEstimator:
    """Thread-safe MediaPipe PoseLandmarker supporting VIDEO mode per camera + IMAGE fallback."""

    def __init__(self, model_dir: str):
        self.model_dir = model_dir
        self.model_path = os.path.join(model_dir, "pose_landmarker_lite.task")
        self._image_landmarker: Any = None
        self._video_landmarkers: dict[str, Any] = {}
        self._last_ts_ms: dict[str, int] = {}
        self._load_error: str | None = None
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, dict[str, Any] | None]] = {}

    def _create_landmarker(self, video_mode: bool) -> Any:
        import mediapipe as mp

        base_opts = mp.tasks.BaseOptions(model_asset_path=self.model_path)
        mode = (
            mp.tasks.vision.RunningMode.VIDEO
            if video_mode
            else mp.tasks.vision.RunningMode.IMAGE
        )
        opts = mp.tasks.vision.PoseLandmarkerOptions(
            base_options=base_opts,
            running_mode=mode,
            num_poses=1,
            min_pose_detection_confidence=0.60,
            min_pose_presence_confidence=0.60,
            min_tracking_confidence=0.55,
        )
        return mp.tasks.vision.PoseLandmarker.create_from_options(opts)

    def ensure_loaded(self, allow_download: bool = False) -> bool:
        with self._lock:
            if self._image_landmarker is not None:
                return True
            if not os.path.exists(self.model_path):
                if not allow_download:
                    return False
                os.makedirs(self.model_dir, exist_ok=True)
                urllib.request.urlretrieve(MODEL_URL, self.model_path)

            try:
                self._image_landmarker = self._create_landmarker(video_mode=False)
                self._load_error = None
                return True
            except Exception as exc:
                self._load_error = str(exc)
                return False

    def reset_camera(self, camera_id: str) -> None:
        with self._lock:
            lm = self._video_landmarkers.pop(camera_id, None)
            if lm is not None:
                try:
                    lm.close()
                except Exception:
                    pass
            self._last_ts_ms.pop(camera_id, None)
            self._cache.pop(camera_id, None)

    def status(self) -> dict[str, Any]:
        return {
            "modelPresent": os.path.exists(self.model_path),
            "modelPath": self.model_path,
            "loaded": self._image_landmarker is not None or len(self._video_landmarkers) > 0,
            "videoTrackers": list(self._video_landmarkers.keys()),
            "error": self._load_error,
        }

    def detect_image(self, bgr: np.ndarray, camera_id: str | None = None) -> dict[str, Any] | None:
        now = time.monotonic()
        if camera_id:
            cached = self._cache.get(camera_id)
            if cached and (now - cached[0]) < 0.08:
                return cached[1]

        if not self.ensure_loaded(allow_download=False):
            return None
        import mediapipe as mp

        h, w = bgr.shape[:2]
        if w > 640:
            scale = 640.0 / w
            resized = cv2.resize(bgr, (640, int(round(h * scale))), interpolation=cv2.INTER_AREA)
        else:
            resized = bgr

        rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)

        with self._lock:
            if camera_id:
                landmarker = self._video_landmarkers.get(camera_id)
                if landmarker is None:
                    landmarker = self._create_landmarker(video_mode=True)
                    self._video_landmarkers[camera_id] = landmarker
                prev_ts = self._last_ts_ms.get(camera_id, 0)
                ts_ms = max(prev_ts + 1, int(now * 1000))
                self._last_ts_ms[camera_id] = ts_ms
                res = landmarker.detect_for_video(mp_img, ts_ms)
            else:
                res = self._image_landmarker.detect(mp_img)

        if not res.pose_landmarks:
            if camera_id:
                self._cache[camera_id] = (now, None)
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

        if not _is_plausible_human_pose(img_lms, w, h):
            if camera_id:
                self._cache[camera_id] = (now, None)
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
            self._cache[camera_id] = (now, result)
        return result


def _is_plausible_human_pose(
    img_lms: list[list[float]],
    img_w: int,
    img_h: int,
) -> bool:
    """Reject obvious furniture/background false positives (upside-down, tiny, or low-confidence torsos)."""
    if len(img_lms) < 25:
        return False

    nose = img_lms[0]
    l_sh, r_sh = img_lms[11], img_lms[12]
    l_hip, r_hip = img_lms[23], img_lms[24]

    # Require confident shoulders
    if l_sh[2] < 0.50 or r_sh[2] < 0.50:
        return False

    # Plausible shoulder width in image space
    sh_span = math.hypot(l_sh[0] - r_sh[0], l_sh[1] - r_sh[1])
    if sh_span < img_w * 0.04 or sh_span > img_w * 0.85:
        return False

    mid_sh_y = (l_sh[1] + r_sh[1]) * 0.5

    # Upright check: if nose is visible, it must be above shoulders (smaller pixel Y)
    if nose[2] >= 0.45 and nose[1] > mid_sh_y + img_h * 0.05:
        return False

    # Upright check: if hips are visible, shoulders must be above hips
    if l_hip[2] >= 0.45 and r_hip[2] >= 0.45:
        mid_hip_y = (l_hip[1] + r_hip[1]) * 0.5
        if mid_sh_y >= mid_hip_y - img_h * 0.03:
            return False

    return True


def select_pointing_arm(
    room_landmarks: list[list[float]],
    image_landmarks: list[list[float]] | None = None,
    min_elbow_angle_deg: float = 128.0,
    min_visibility: float = 0.35,
) -> dict[str, Any] | None:
    """
    Evaluate both left (11,13,15) and right (12,14,16) arms and select only the most
    obviously extended, raised pointing arm. Resting arms hanging at the user's side are rejected.
    """
    arms = [
        ("left", 11, 13, 15),
        ("right", 12, 14, 16),
    ]
    best: dict[str, Any] | None = None

    for arm_name, sh_idx, el_idx, wr_idx in arms:
        if max(sh_idx, el_idx, wr_idx) >= len(room_landmarks):
            continue

        avg_vis = 1.0
        if image_landmarks is not None and max(sh_idx, el_idx, wr_idx) < len(image_landmarks):
            vis_sh = float(image_landmarks[sh_idx][2])
            vis_el = float(image_landmarks[el_idx][2])
            vis_wr = float(image_landmarks[wr_idx][2])
            if min(vis_sh, vis_el, vis_wr) < min_visibility:
                continue
            avg_vis = (vis_sh + vis_el + vis_wr) / 3.0

        sh = np.array(room_landmarks[sh_idx], dtype=np.float64)
        el = np.array(room_landmarks[el_idx], dtype=np.float64)
        wr = np.array(room_landmarks[wr_idx], dtype=np.float64)

        upper = sh - el
        forearm = wr - el
        sh_to_wr = wr - sh

        len_upper = float(np.linalg.norm(upper))
        len_forearm = float(np.linalg.norm(forearm))
        len_reach = float(np.linalg.norm(sh_to_wr))

        if len_upper < 0.12 or len_forearm < 0.12 or len_reach < 0.30:
            continue

        # Elbow interior angle: 180 deg = straight arm, < 90 deg = sharply bent
        cos_elbow = float(np.clip(np.dot(upper / len_upper, forearm / len_forearm), -1.0, 1.0))
        elbow_angle_deg = float(np.degrees(np.arccos(cos_elbow)))
        if elbow_angle_deg < min_elbow_angle_deg:
            continue

        forearm_dir = forearm / len_forearm
        reach_dir = sh_to_wr / len_reach

        # Reject arms hanging downward / resting by the side
        if forearm_dir[2] < -0.45 or reach_dir[2] < -0.52:
            continue

        # Higher score for straighter arm, higher elevation, and higher visibility
        extension_score = (elbow_angle_deg - min_elbow_angle_deg) / (180.0 - min_elbow_angle_deg)
        elevation_score = max(0.0, float(reach_dir[2]) + 0.52)
        score = extension_score * 1.4 + elevation_score * 1.3 + avg_vis * 0.5

        candidate = {
            "arm": arm_name,
            "origin": [round(float(v), 4) for v in wr],
            "direction": [round(float(v), 5) for v in forearm_dir],
            "elbowAngleDeg": round(elbow_angle_deg, 1),
            "score": round(score, 4),
        }
        if best is None or candidate["score"] > best["score"]:
            best = candidate

    return best


class TemporalPoseFilter:
    """Per-camera EMA smoother for 3D landmarks and pointing ray to suppress jitter."""

    def __init__(self, landmark_alpha: float = 0.45, ray_alpha: float = 0.30, reset_gap_sec: float = 0.65):
        self.landmark_alpha = landmark_alpha
        self.ray_alpha = ray_alpha
        self.reset_gap_sec = reset_gap_sec
        self._state: dict[str, dict[str, Any]] = {}

    def smooth(
        self,
        camera_id: str,
        room_landmarks: list[list[float]],
        pointing: dict[str, Any] | None,
        now_sec: float,
    ) -> tuple[list[list[float]], dict[str, Any] | None]:
        st = self._state.get(camera_id)
        lms_arr = np.array(room_landmarks, dtype=np.float64)

        if st is None or (now_sec - st["ts"]) > self.reset_gap_sec:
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
) -> dict[str, Any]:
    """Generate a physically plausible 33-landmark standing person pointing at room lights."""
    L, W, H = room_dims
    px = L * 0.48 + 0.35 * math.sin(t_sec * 0.4)
    py = W * 0.45 + 0.25 * math.cos(t_sec * 0.3)

    enabled_lights = [lt for lt in lights if lt.get("enabled", True)]
    if enabled_lights:
        target_idx = int(t_sec / 4.0) % len(enabled_lights)
        target = np.array(enabled_lights[target_idx]["center"], dtype=np.float64)
    else:
        target = np.array([L * 0.5, W * 0.5, H - 0.1], dtype=np.float64)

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
    proj, _ = cv2.projectPoints(pts, rvec, t_vec, K, dist)
    proj_2d = proj.reshape(-1, 2)
    img_lms = [[round(float(x), 1), round(float(y), 1), 0.96] for x, y in proj_2d]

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


def floor_anchor_localize(
    image_landmarks: list[list[float]],
    hip_relative_cam_landmarks: list[list[float]],
    K_list: list[list[float]],
    dist_list: list[float],
    R_room_to_cam: list[list[float]],
    t_room_to_cam: list[float],
    room_dimensions: list[float] | None = None,
) -> tuple[list[list[float]], str]:
    """
    Transform MediaPipe camera-aligned hip-relative landmarks ([+X right, +Y down, +Z away])
    into calibrated room coordinates (right-handed Z-up):
    1. Prefer floor-plane ray intersection when >= 2 foot/ankle landmarks are visible,
       rotating the skeleton from camera axes into room axes via R_room_to_cam.T.
    2. Otherwise run solvePnP on visible body joints (sitting/occluded feet) and transform
       camera-space joints into room space.
    """
    K = np.array(K_list, dtype=np.float64)
    dist = np.array(dist_list, dtype=np.float64)
    R = np.array(R_room_to_cam, dtype=np.float64)
    t_vec = np.array(t_room_to_cam, dtype=np.float64).reshape(3)

    cam_rel = np.array(hip_relative_cam_landmarks, dtype=np.float64)
    # Rotate skeleton from camera axes into room axes
    rel_room = (R.T @ cam_rel.T).T

    cam_pos = -R.T @ t_vec
    foot_indices = [29, 30, 31, 32, 27, 28]
    anchors_room: list[np.ndarray] = []
    anchors_rel_room: list[np.ndarray] = []

    for idx in foot_indices:
        u, v, vis = image_landmarks[idx]
        if vis < 0.45:
            continue
        undist = cv2.undistortPoints(np.array([[[u, v]]], dtype=np.float64), K, dist)
        ray_cam = np.array([undist[0, 0, 0], undist[0, 0, 1], 1.0], dtype=np.float64)
        ray_room = R.T @ ray_cam
        if abs(ray_room[2]) < 1e-4:
            continue
        s = -cam_pos[2] / ray_room[2]
        if s <= 0.1 or s > 15.0:
            continue
        hit_floor = cam_pos + s * ray_room
        anchors_room.append(hit_floor)
        anchors_rel_room.append(rel_room[idx])

    if len(anchors_room) >= 2:
        mean_room = np.mean(anchors_room, axis=0)
        mean_rel = np.mean(anchors_rel_room, axis=0)
        offset = mean_room - mean_rel
        # Plant lowest visible foot on floor plane Z = 0
        min_foot_z = min(float(p[2]) for p in anchors_rel_room)
        offset[2] = -min_foot_z
        room_pts = (rel_room + offset).tolist()
        return [[round(v, 4) for v in row] for row in room_pts], "floor_anchor"

    # Real solvePnP fallback using reliable visible joints in camera-aligned frame
    obj_pts = []
    img_pts = []
    for idx in range(min(len(image_landmarks), len(hip_relative_cam_landmarks))):
        u, v, vis = image_landmarks[idx]
        if vis >= 0.45:
            obj_pts.append(hip_relative_cam_landmarks[idx])
            img_pts.append([u, v])

    if len(obj_pts) >= 6:
        obj_arr = np.array(obj_pts, dtype=np.float64)
        img_arr = np.array(img_pts, dtype=np.float64).reshape(-1, 1, 2)
        try:
            ok, rvec_b, tvec_b = cv2.solvePnP(obj_arr, img_arr, K, dist, flags=cv2.SOLVEPNP_EPNP)
            if ok and float(tvec_b[2, 0]) > 0.25 and float(tvec_b[2, 0]) < 15.0:
                R_b, _ = cv2.Rodrigues(rvec_b)
                cam_pts = (R_b @ cam_rel.T + tvec_b.reshape(3, 1)).T
                room_pts = (R.T @ (cam_pts.T - t_vec.reshape(3, 1))).T
                return [[round(v, 4) for v in row] for row in room_pts.tolist()], "pnp_fallback"
        except cv2.error:
            pass

    L, W, _ = room_dimensions or [4.8, 3.9, 2.5]
    room_pts = (rel_room + np.array([L * 0.5, W * 0.5, 1.0])).tolist()
    return [[round(v, 4) for v in row] for row in room_pts], "pnp_fallback"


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
                if va > 0.35 and vb > 0.35:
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
            if v > 0.35:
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
