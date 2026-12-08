from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Any

# Minimize OpenCV/FFmpeg RTSP buffering latency, add 5s socket timeout, and request video track only
os.environ.setdefault(
    "OPENCV_FFMPEG_CAPTURE_OPTIONS",
    "rtsp_transport;tcp|timeout;5000000|allowed_media_types;video|fflags;nobuffer|flags;low_delay|max_delay;200000|reorder_queue_size;0",
)

import cv2
import numpy as np

from charuco import BoardSpec, build_charuco

_ALLOWED_STREAM_SCHEMES = ("rtsp://", "rtsps://", "http://", "https://")
_CRED_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s@]+)@")


def redact_stream_credentials(text: str) -> str:
    return _CRED_RE.sub(r"\1***@", text)


def validate_stream_url(source_type: str, stream_url: str | None) -> str | None:
    if source_type == "simulated":
        return None
    if not stream_url or not stream_url.strip():
        return "Stream URL is empty"
    url = stream_url.strip()
    if source_type == "webcam":
        if not url.isdigit():
            return "Webcam source must be a non-negative device index (e.g. 0)"
        return None
    lower = url.lower()
    if url.startswith("-") or not any(lower.startswith(s) for s in _ALLOWED_STREAM_SCHEMES):
        return "Stream URL must start with rtsp://, rtsps://, http://, or https://"
    return None


@dataclass
class SimState:
    mode: str = "room_walkthrough"  # room_walkthrough | charuco_intrinsics | charuco_extrinsics
    sample_index: int = 0
    room_dimensions: list[float] = field(default_factory=lambda: [4.8, 3.9, 2.5])
    board_spec: BoardSpec = field(default_factory=BoardSpec)
    board_top_left_room: list[float] = field(default_factory=lambda: [1.2, 3.895, 1.6])
    right_dir_room: list[float] = field(default_factory=lambda: [1.0, 0.0, 0.0])
    up_dir_room: list[float] = field(default_factory=lambda: [0.0, 0.0, 1.0])
    sim_cam_pos: list[float] = field(default_factory=lambda: [0.45, 0.35, 2.25])
    sim_cam_target: list[float] = field(default_factory=lambda: [2.4, 2.6, 1.25])


def look_at_room_to_camera(cam_pos: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Build OpenCV room-to-camera (R, t) where camera +Z looks at target and +Y points down."""
    forward = target - cam_pos
    fwd_norm = float(np.linalg.norm(forward))
    if fwd_norm < 1e-6:
        forward = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    else:
        forward = forward / fwd_norm
    world_up = np.array([0.0, 0.0, 1.0])
    right = np.cross(forward, world_up)
    if np.linalg.norm(right) < 1e-6:
        right = np.array([1.0, 0.0, 0.0])
    right = right / np.linalg.norm(right)
    down = np.cross(forward, right)
    down = down / np.linalg.norm(down)
    # Rows of R are camera basis vectors expressed in room coordinates
    R = np.vstack([right, down, forward])
    t = -R @ cam_pos
    return R, t


def default_sim_intrinsics(width: int = 1280, height: int = 720) -> tuple[np.ndarray, np.ndarray]:
    fx = 920.0
    fy = 920.0
    cx = width / 2.0
    cy = height / 2.0
    K = np.array([[fx, 0.0, cx], [0.0, fy, cy], [0.0, 0.0, 1.0]], dtype=np.float64)
    dist = np.array([-0.14, 0.05, 0.0, 0.0, 0.0], dtype=np.float64)
    return K, dist


def render_synthetic_frame(sim: SimState, width: int = 1280, height: int = 720) -> np.ndarray:
    img = np.full((height, width, 3), (22, 26, 36), dtype=np.uint8)
    K, dist = default_sim_intrinsics(width, height)

    if sim.mode == "charuco_intrinsics":
        board, _ = build_charuco(sim.board_spec)
        img_w = sim.board_spec.squares_x * 100
        img_h = sim.board_spec.squares_y * 100
        board_img = board.generateImage((img_w, img_h), marginSize=0, borderBits=1)
        board_bgr = cv2.cvtColor(board_img, cv2.COLOR_GRAY2BGR)
        idx = sim.sample_index % 12
        rng = np.random.default_rng(1000 + idx)

        # Synthetic camera looking at board with varying yaw/pitch/roll/translation
        yaw = float(rng.uniform(-0.42, 0.42))
        pitch = float(rng.uniform(-0.32, 0.32))
        roll = float(rng.uniform(-0.25, 0.25))
        tx = float(rng.uniform(-0.45, 0.45))
        ty = float(rng.uniform(-0.25, 0.25))
        tz = float(rng.uniform(1.45, 2.35))

        rvec = np.array([pitch, yaw, roll], dtype=np.float64)
        tvec = np.array([tx, ty, tz], dtype=np.float64)

        bw = sim.board_spec.squares_x * sim.board_spec.square_length_m
        bh = sim.board_spec.squares_y * sim.board_spec.square_length_m
        board_corners_3d = np.array(
            [
                [-bw / 2, -bh / 2, 0.0],
                [bw / 2, -bh / 2, 0.0],
                [bw / 2, bh / 2, 0.0],
                [-bw / 2, bh / 2, 0.0],
            ],
            dtype=np.float64,
        )
        proj, _ = cv2.projectPoints(board_corners_3d, rvec, tvec, K, np.zeros(5))
        dst_pts = proj.reshape(4, 2).astype(np.float32)
        src_pts = np.array([[0, 0], [img_w, 0], [img_w, img_h], [0, img_h]], dtype=np.float32)
        M = cv2.getPerspectiveTransform(src_pts, dst_pts)
        warped = cv2.warpPerspective(board_bgr, M, (width, height), borderValue=(22, 26, 36))
        mask = cv2.warpPerspective(np.full((img_h, img_w), 255, dtype=np.uint8), M, (width, height))
        img[mask > 0] = warped[mask > 0]
        cv2.putText(
            img,
            f"SIM INTRINSICS SAMPLE #{idx + 1} (Synthetic 1280x720)",
            (20, height - 22),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.62,
            (148, 163, 184),
            2,
        )
        return img

    if sim.mode == "charuco_extrinsics":
        board, _ = build_charuco(sim.board_spec)
        img_w = sim.board_spec.squares_x * 100
        img_h = sim.board_spec.squares_y * 100
        board_img = board.generateImage((img_w, img_h), marginSize=0, borderBits=1)
        board_bgr = cv2.cvtColor(board_img, cv2.COLOR_GRAY2BGR)

        bw = sim.board_spec.squares_x * sim.board_spec.square_length_m
        bh = sim.board_spec.squares_y * sim.board_spec.square_length_m
        tl = np.array(sim.board_top_left_room, dtype=np.float64)
        right = np.array(sim.right_dir_room, dtype=np.float64)
        up = np.array(sim.up_dir_room, dtype=np.float64)

        tr = tl + bw * right
        br = tr - bh * up
        bl = tl - bh * up

        board_center = (tl + br) * 0.5
        cam_pos = np.array(sim.sim_cam_pos, dtype=np.float64)
        R, tvec = look_at_room_to_camera(cam_pos, board_center)
        rvec, _ = cv2.Rodrigues(R)

        # Draw room wireframe first
        L, W, H = sim.room_dimensions
        room_pts = np.array([
            [0, 0, 0], [L, 0, 0], [L, W, 0], [0, W, 0],
            [0, 0, H], [L, 0, H], [L, W, H], [0, W, H],
        ], dtype=np.float64)
        cam_room = (R @ room_pts.T + tvec.reshape(3, 1)).T
        proj_room, _ = cv2.projectPoints(room_pts, rvec, tvec, K, dist)
        proj_room_2d = proj_room.reshape(-1, 2)
        for a, b in [(0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4), (0, 4), (1, 5), (2, 6), (3, 7)]:
            if cam_room[a, 2] > 0.1 and cam_room[b, 2] > 0.1:
                p1 = tuple(np.round(proj_room_2d[a]).astype(int))
                p2 = tuple(np.round(proj_room_2d[b]).astype(int))
                if max(abs(p1[0]), abs(p1[1]), abs(p2[0]), abs(p2[1])) < 8000:
                    cv2.line(img, p1, p2, (55, 65, 81), 2, cv2.LINE_AA)

        corners_3d = np.array([tl, tr, br, bl], dtype=np.float64)
        proj_board, _ = cv2.projectPoints(corners_3d, rvec, tvec, K, dist)
        dst_pts = proj_board.reshape(4, 2).astype(np.float32)
        src_pts = np.array([[0, 0], [img_w, 0], [img_w, img_h], [0, img_h]], dtype=np.float32)
        M = cv2.getPerspectiveTransform(src_pts, dst_pts)
        warped = cv2.warpPerspective(board_bgr, M, (width, height), borderValue=(22, 26, 36))
        mask = cv2.warpPerspective(np.full((img_h, img_w), 255, dtype=np.uint8), M, (width, height))
        img[mask > 0] = warped[mask > 0]
        cv2.putText(
            img,
            f"SIM EXTRINSICS WALL VIEW | True Cam: ({cam_pos[0]:.2f}, {cam_pos[1]:.2f}, {cam_pos[2]:.2f})m",
            (20, height - 22),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.62,
            (148, 163, 184),
            2,
        )
        return img

    # Default room walkthrough synthetic feed
    L, W, H = sim.room_dimensions
    cam_pos = np.array(sim.sim_cam_pos, dtype=np.float64)
    target = np.array([L * 0.5, W * 0.55, 1.1], dtype=np.float64)
    R, tvec = look_at_room_to_camera(cam_pos, target)
    rvec, _ = cv2.Rodrigues(R)

    room_pts = np.array([
        [0, 0, 0], [L, 0, 0], [L, W, 0], [0, W, 0],
        [0, 0, H], [L, 0, H], [L, W, H], [0, W, H],
    ], dtype=np.float64)
    cam_room = (R @ room_pts.T + tvec.reshape(3, 1)).T
    proj_room, _ = cv2.projectPoints(room_pts, rvec, tvec, K, dist)
    proj_room_2d = proj_room.reshape(-1, 2)
    for a, b in [(0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4), (0, 4), (1, 5), (2, 6), (3, 7)]:
        if cam_room[a, 2] > 0.1 and cam_room[b, 2] > 0.1:
            p1 = tuple(np.round(proj_room_2d[a]).astype(int))
            p2 = tuple(np.round(proj_room_2d[b]).astype(int))
            if max(abs(p1[0]), abs(p1[1]), abs(p2[0]), abs(p2[1])) < 8000:
                cv2.line(img, p1, p2, (56, 78, 108), 2, cv2.LINE_AA)

    t_sec = time.monotonic()
    cv2.putText(
        img,
        f"SIMULATED CAMERA FEED | {L:.1f}x{W:.1f}x{H:.1f}m | t={t_sec:.1f}s",
        (20, height - 22),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.62,
        (148, 163, 184),
        2,
    )
    return img


class CameraStream:
    def __init__(self, camera_id: str, source_type: str, stream_url: str | None = None):
        self.camera_id = camera_id
        self.source_type = source_type
        self.stream_url = stream_url
        self.sim = SimState()
        self._lock = threading.Lock()
        self._latest_frame: np.ndarray | None = None
        self._latest_ts_ms: float = 0.0
        self._frame_seq: int = 0
        self._connected: bool = source_type == "simulated"
        self._last_error: str | None = None
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

        if source_type in ("rtsp", "webcam"):
            self._thread = threading.Thread(target=self._capture_loop, daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=1.5)

    def _capture_loop(self) -> None:
        while not self._stop_event.is_set():
            url_err = validate_stream_url(self.source_type, self.stream_url)
            if url_err:
                with self._lock:
                    self._connected = False
                    self._last_error = url_err
                self._stop_event.wait(1.0)
                continue

            src: Any = self.stream_url
            if self.source_type == "webcam":
                try:
                    src = int(self.stream_url or "0")
                except ValueError:
                    src = 0

            cap = cv2.VideoCapture(src, cv2.CAP_FFMPEG if self.source_type == "rtsp" else cv2.CAP_ANY)
            if self.source_type == "rtsp":
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)

            if not cap.isOpened():
                with self._lock:
                    self._connected = False
                    self._last_error = "Unable to open video stream"
                cap.release()
                self._stop_event.wait(2.0)
                continue

            with self._lock:
                self._connected = True
                self._last_error = None
            while not self._stop_event.is_set():
                t_read = time.monotonic()
                ok, frame = cap.read()
                if not ok or frame is None:
                    with self._lock:
                        self._connected = False
                        self._last_error = "Stream read failed; reconnecting"
                    break
                if (time.monotonic() - t_read) > 4.0:
                    # Stalled TCP buffer; reconnect to drop accumulated lag
                    with self._lock:
                        self._connected = False
                        self._last_error = "Stream stalled; reconnecting to clear lag"
                    break
                with self._lock:
                    self._latest_frame = frame
                    self._latest_ts_ms = time.monotonic() * 1000.0
                    self._frame_seq += 1
                    self._connected = True
            cap.release()
            if not self._stop_event.is_set():
                self._stop_event.wait(1.0)

    def update_sim(self, **kwargs: Any) -> dict[str, Any]:
        with self._lock:
            for k, v in kwargs.items():
                if v is not None and hasattr(self.sim, k):
                    setattr(self.sim, k, v)
            return {"ok": True, "mode": self.sim.mode, "sampleIndex": self.sim.sample_index}

    def sim_snapshot(self) -> SimState:
        with self._lock:
            return SimState(
                mode=self.sim.mode,
                sample_index=self.sim.sample_index,
                room_dimensions=list(self.sim.room_dimensions),
                board_spec=self.sim.board_spec,
                board_top_left_room=list(self.sim.board_top_left_room),
                right_dir_room=list(self.sim.right_dir_room),
                up_dir_room=list(self.sim.up_dir_room),
                sim_cam_pos=list(self.sim.sim_cam_pos),
                sim_cam_target=list(self.sim.sim_cam_target),
            )

    def get_frame(self) -> tuple[np.ndarray, float, int]:
        if self.source_type == "simulated":
            sim_snap = self.sim_snapshot()
            frame = render_synthetic_frame(sim_snap)
            now_ms = time.monotonic() * 1000.0
            with self._lock:
                self._frame_seq += 1
                seq = self._frame_seq
                self._latest_ts_ms = now_ms
            return frame, now_ms, seq

        with self._lock:
            if self._latest_frame is not None:
                return self._latest_frame.copy(), self._latest_ts_ms, self._frame_seq
            msg = self._last_error or "Connecting to camera stream..."

        # Placeholder waiting frame while RTSP connects
        blank = np.full((720, 1280, 3), (18, 22, 30), dtype=np.uint8)
        cv2.putText(blank, msg, (40, 360), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (248, 113, 113), 2)
        return blank, time.monotonic() * 1000.0, 0

    def status(self) -> dict[str, Any]:
        w, h = 1280, 720
        with self._lock:
            if self._latest_frame is not None:
                h, w = self._latest_frame.shape[:2]
            connected = self._connected
            last_error = self._last_error
            frame_seq = self._frame_seq
        return {
            "cameraId": self.camera_id,
            "sourceType": self.source_type,
            "connected": connected,
            "lastError": last_error,
            "frameSeq": frame_seq,
            "width": w,
            "height": h,
        }


def probe_stream(source_type: str, stream_url: str | None) -> dict[str, Any]:
    if source_type == "simulated":
        return {
            "reachable": True,
            "sourceType": "simulated",
            "width": 1280,
            "height": 720,
            "fps": 15.0,
            "videoCodec": "synthetic-bgr",
            "hasAudio": False,
            "audioCodec": None,
            "audioSampleRate": None,
            "latencyMs": 1.0,
            "note": "Built-in simulator ready for room, ChArUco calibration, and pointing tests.",
        }

    url_err = validate_stream_url(source_type, stream_url)
    if url_err:
        return {"reachable": False, "sourceType": source_type, "error": url_err}
    assert stream_url is not None

    t0 = time.monotonic()
    ffprobe_bin = shutil.which("ffprobe")
    video_info: dict[str, Any] = {}
    audio_info: dict[str, Any] = {}

    if ffprobe_bin and source_type == "rtsp":
        cmd = [
            ffprobe_bin,
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            "-rtsp_transport",
            "tcp",
            "-timeout",
            "5000000",
            stream_url,
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=6)
            if proc.returncode == 0 and proc.stdout:
                data = json.loads(proc.stdout)
                for s in data.get("streams", []):
                    if s.get("codec_type") == "video" and not video_info:
                        video_info = s
                    elif s.get("codec_type") == "audio" and not audio_info:
                        audio_info = s
            else:
                raw_err = (proc.stderr or "").strip().splitlines()[-1] if (proc.stderr or "").strip() else "ffprobe could not open RTSP stream"
                return {
                    "reachable": False,
                    "sourceType": source_type,
                    "error": redact_stream_credentials(raw_err),
                    "latencyMs": round((time.monotonic() - t0) * 1000.0, 1),
                }
        except subprocess.TimeoutExpired:
            return {
                "reachable": False,
                "sourceType": source_type,
                "error": "Connection timed out after 6s (check camera IP, port 554, and credentials).",
                "latencyMs": round((time.monotonic() - t0) * 1000.0, 1),
            }
        except Exception as exc:
            return {
                "reachable": False,
                "sourceType": source_type,
                "error": redact_stream_credentials(str(exc)),
                "latencyMs": round((time.monotonic() - t0) * 1000.0, 1),
            }

    if video_info:
        fps_str = str(video_info.get("r_frame_rate", "0/1"))
        fps = 0.0
        try:
            if "/" in fps_str:
                num_s, den_s = fps_str.split("/", 1)
                den = float(den_s)
                if den > 0:
                    fps = round(float(num_s) / den, 2)
            else:
                fps = round(float(fps_str), 2)
        except ValueError:
            fps = 0.0

        sample_rate: int | None = None
        if audio_info.get("sample_rate"):
            try:
                sample_rate = int(audio_info["sample_rate"])
            except ValueError:
                sample_rate = None

        return {
            "reachable": True,
            "sourceType": source_type,
            "width": int(video_info.get("width", 0) or 0),
            "height": int(video_info.get("height", 0) or 0),
            "fps": fps,
            "videoCodec": video_info.get("codec_name"),
            "hasAudio": bool(audio_info),
            "audioCodec": audio_info.get("codec_name"),
            "audioSampleRate": sample_rate,
            "latencyMs": round((time.monotonic() - t0) * 1000.0, 1),
        }

    # OpenCV fallback probe (primarily for webcams or environments without ffprobe)
    src: Any = stream_url
    if source_type == "webcam":
        try:
            src = int(stream_url)
        except ValueError:
            src = 0
    cap = cv2.VideoCapture(src, cv2.CAP_FFMPEG if source_type == "rtsp" else cv2.CAP_ANY)
    ok = cap.isOpened()
    frame_ok, frame = cap.read() if ok else (False, None)
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    cap.release()
    if ok and frame_ok and frame is not None:
        h, w = frame.shape[:2]
        return {
            "reachable": True,
            "sourceType": source_type,
            "width": int(w),
            "height": int(h),
            "fps": round(fps, 2),
            "videoCodec": "opencv-capture",
            "hasAudio": False,
            "audioCodec": None,
            "audioSampleRate": None,
            "latencyMs": round((time.monotonic() - t0) * 1000.0, 1),
        }

    return {
        "reachable": False,
        "sourceType": source_type,
        "error": "Could not open stream or read a video frame within timeout.",
        "latencyMs": round((time.monotonic() - t0) * 1000.0, 1),
    }


def probe_audio_level(stream_url: str | None) -> dict[str, Any]:
    if not stream_url or validate_stream_url("rtsp", stream_url):
        return {"hasAudio": False, "rmsDb": None}
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return {"hasAudio": False, "rmsDb": None, "error": "ffmpeg not found"}
    cmd = [
        ffmpeg_bin,
        "-loglevel",
        "error",
        "-rtsp_transport",
        "tcp",
        "-timeout",
        "5000000",
        "-allowed_media_types",
        "audio",
        "-i",
        stream_url,
        "-t",
        "0.6",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=6)
        usable_len = len(proc.stdout) & ~1
        if proc.returncode == 0 and usable_len >= 32:
            pcm = np.frombuffer(proc.stdout[:usable_len], dtype=np.int16).astype(np.float32) / 32768.0
            rms = float(np.sqrt(np.mean(pcm * pcm)))
            rms_db = round(20.0 * math.log10(max(rms, 1e-6)), 1)
            return {"hasAudio": True, "rmsDb": rms_db}
    except Exception:
        pass
    return {"hasAudio": False, "rmsDb": None}
