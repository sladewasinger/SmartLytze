from __future__ import annotations

import asyncio
import base64
import binascii
from contextlib import asynccontextmanager
import logging
import os
import threading
import time
from typing import Any

# Set low-latency video-only RTSP options with 5s timeout before OpenCV initializes FFmpeg
os.environ.setdefault(
    "OPENCV_FFMPEG_CAPTURE_OPTIONS",
    "rtsp_transport;tcp|timeout;5000000|allowed_media_types;video|fflags;nobuffer|flags;low_delay|max_delay;200000|reorder_queue_size;0",
)

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from audio import AudioMonitorThread
from capture import CameraStream, probe_audio_level, probe_stream
from charuco import (
    BoardSpec,
    calibrate_intrinsics,
    detect_charuco_corners,
    render_board_png,
    solve_extrinsics_from_board,
    solve_extrinsics_from_points,
)
from hands import HandFingerGunDetector, draw_hand_overlay, localize_finger_gun_ray
from pose import (
    PoseEstimator,
    TemporalPoseFilter,
    draw_pose_overlay,
    evaluate_pointing_arms,
    floor_anchor_localize,
    select_pointing_arm,
    simulate_room_pose,
)
from speaker import VALID_BEEP_PRESETS, CameraSpeakerController

DATA_DIR = os.environ.get("DATA_DIR", "./data")
MODEL_DIR = os.path.join(DATA_DIR, "models")
MAX_UPLOAD_BYTES = 20 * 1024 * 1024

registry_lock = threading.Lock()
shutdown_event = threading.Event()
streams: dict[str, CameraStream] = {}
audio_monitors: dict[str, AudioMonitorThread] = {}
audio_configs: dict[str, tuple[list[int], float, str, float]] = {}
pointing_configs: dict[str, tuple[float, float, float, float]] = {}
prev_frames: dict[str, tuple[int, np.ndarray]] = {}
pose_estimator = PoseEstimator(MODEL_DIR)
hand_detector = HandFingerGunDetector(MODEL_DIR)
speaker_ctrl = CameraSpeakerController()
pose_filter = TemporalPoseFilter()


def _prewarm_pose_model() -> None:
    if shutdown_event.is_set():
        return
    log = logging.getLogger("uvicorn.error")
    ok = pose_estimator.ensure_loaded(allow_download=True)
    st = pose_estimator.status()
    if ok:
        log.info("PoseLandmarker ready (%s)", st.get("modelVariant"))
    else:
        log.error("PoseLandmarker unavailable (%s): %s", st.get("modelVariant"), st.get("error"))
    if not shutdown_event.is_set():
        h_ok = hand_detector.ensure_loaded(allow_download=True)
        if h_ok:
            log.info("HandLandmarker ready")
        else:
            log.warning("HandLandmarker unavailable: %s", hand_detector.status().get("error"))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    shutdown_event.clear()
    auto_dl = os.environ.get("POSE_AUTO_DOWNLOAD", "true").strip().lower() not in ("0", "false", "no")
    if auto_dl:
        threading.Thread(target=_prewarm_pose_model, name="pose-model-prewarm", daemon=True).start()
    try:
        yield
    finally:
        shutdown_event.set()
        with registry_lock:
            cams = list(streams.values())
            mons = list(audio_monitors.values())
            streams.clear()
            audio_monitors.clear()
            prev_frames.clear()
        for cam in cams:
            cam.stop()
        for mon in mons:
            mon.stop()
        pose_estimator.close_all()
        hand_detector.close()


app = FastAPI(title="SmartLytze Vision Worker", version="0.1.0", lifespan=lifespan)


def _decode_b64_image(image_b64: str) -> np.ndarray:
    try:
        raw = base64.b64decode(image_b64.split(",")[-1], validate=False)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 image payload") from exc
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image payload too large (max 20MB)")
    arr = np.frombuffer(raw, dtype=np.uint8)
    frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if frame is None:
        raise HTTPException(status_code=400, detail="Could not decode uploaded image")
    return frame


def _spec_from_dict(d: dict[str, Any] | None) -> BoardSpec:
    if not d:
        return BoardSpec()
    spec = BoardSpec(
        squares_x=int(d.get("squaresX", 7)),
        squares_y=int(d.get("squaresY", 5)),
        square_length_m=float(d.get("squareLengthM", 0.12)),
        marker_length_m=float(d.get("markerLengthM", 0.09)),
        dictionary=str(d.get("dictionary", "DICT_4X4_50")),
    )
    if spec.squares_x < 3 or spec.squares_y < 3 or spec.squares_x > 20 or spec.squares_y > 20:
        raise HTTPException(status_code=400, detail="Board squaresX and squaresY must be between 3 and 20")
    if spec.square_length_m <= 0 or spec.marker_length_m <= 0 or spec.marker_length_m >= spec.square_length_m:
        raise HTTPException(status_code=400, detail="markerLengthM must be > 0 and smaller than squareLengthM")
    return spec


class ProbeRequest(BaseModel):
    sourceType: str
    streamUrl: str | None = None


class RegisterCameraRequest(BaseModel):
    cameraId: str
    sourceType: str
    streamUrl: str | None = None
    audioTriggerEnabled: bool = True


class SimModeRequest(BaseModel):
    mode: str = "room_walkthrough"
    sampleIndex: int = 0
    roomDimensions: list[float] | None = None
    boardSpec: dict[str, Any] | None = None
    boardTopLeftRoom: list[float] | None = None
    rightDirRoom: list[float] | None = None
    upDirRoom: list[float] | None = None
    simCamPos: list[float] | None = None


class IntrinsicsDetectRequest(BaseModel):
    cameraId: str
    boardSpec: dict[str, Any]
    imageB64: str | None = None


class IntrinsicsSolveRequest(BaseModel):
    boardSpec: dict[str, Any]
    imageWidth: int
    imageHeight: int
    samples: list[dict[str, Any]]


class ExtrinsicsSolveRequest(BaseModel):
    cameraId: str
    boardSpec: dict[str, Any]
    cameraMatrix: list[list[float]]
    distCoeffs: list[float]
    boardTopLeftRoom: list[float]
    rightDirRoom: list[float]
    upDirRoom: list[float]
    roomDimensions: list[float] = Field(default_factory=lambda: [4.8, 3.9, 2.5])
    floorBounds: list[float] | None = None
    wireframeEdges: list[list[list[float]]] | None = None
    imageB64: str | None = None


class TelemetryStepRequest(BaseModel):
    cameraId: str
    roomId: str
    roomDimensions: list[float] = Field(default_factory=lambda: [4.8, 3.9, 2.5])
    floorBounds: list[float] | None = None
    lights: list[dict[str, Any]]
    calibration: dict[str, Any] | None = None
    inferenceEnabled: bool = True
    clapGated: bool = False
    triggered: bool = False
    fingerGunFallback: bool = True
    minElbowAngleDeg: float = Field(default=35.0, ge=0.0, le=170.0)
    minForearmPitchDeg: float = Field(default=-35.0, ge=-75.0, le=45.0)
    minForearmLengthM: float = Field(default=0.06, ge=0.01, le=0.30)
    minArmVisibility: float = Field(default=0.20, ge=0.05, le=0.8)


@app.get("/health")
def health() -> dict[str, Any]:
    with registry_lock:
        cam_items = list(streams.items())
    return {
        "ok": True,
        "cameras": {cid: cam.status() for cid, cam in cam_items},
        "poseModel": pose_estimator.status(),
        "handModel": hand_detector.status(),
    }


class PoseModelRequest(BaseModel):
    variant: str = "full"


@app.get("/pose/status")
def get_pose_status() -> dict[str, Any]:
    return pose_estimator.status()


@app.post("/pose/model")
def set_pose_model(req: PoseModelRequest) -> dict[str, Any]:
    try:
        ok = pose_estimator.set_model_variant(req.variant, allow_download=True)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not ok:
        raise HTTPException(
            status_code=500,
            detail=pose_estimator.status().get("error") or "Failed to load pose model",
        )
    return pose_estimator.status()


@app.post("/pose/download-model")
def download_pose_model() -> dict[str, Any]:
    ok = pose_estimator.ensure_loaded(allow_download=True)
    if not ok:
        raise HTTPException(status_code=500, detail=pose_estimator.status().get("error") or "Failed to load model")
    return pose_estimator.status()


@app.post("/probe")
def api_probe(req: ProbeRequest) -> dict[str, Any]:
    res = probe_stream(req.sourceType, req.streamUrl)
    if res.get("reachable") and res.get("hasAudio") and req.streamUrl:
        audio = probe_audio_level(req.streamUrl)
        res["audioLevelDb"] = audio.get("rmsDb")
    return res


def _create_audio_monitor(camera_id: str, stream_url: str | None, enabled: bool) -> AudioMonitorThread:
    mon = AudioMonitorThread(camera_id, stream_url if enabled else None, enabled=enabled)
    cfg = audio_configs.get(camera_id)
    if cfg:
        mon.configure(cfg[0], cfg[1], trigger_mode=cfg[2], sensitivity=cfg[3])
    return mon


@app.post("/cameras/register")
def register_camera(req: RegisterCameraRequest) -> dict[str, Any]:
    audio_enabled = req.audioTriggerEnabled and req.sourceType == "rtsp" and bool(req.streamUrl)
    old_cam: CameraStream | None = None
    old_audio: AudioMonitorThread | None = None

    with registry_lock:
        existing = streams.get(req.cameraId)
        audio_existing = audio_monitors.get(req.cameraId)

        if existing and existing.source_type == req.sourceType and existing.stream_url == req.streamUrl:
            if audio_existing is None or audio_existing.enabled != audio_enabled:
                old_audio = audio_existing
                audio_monitors[req.cameraId] = _create_audio_monitor(
                    req.cameraId, req.streamUrl, audio_enabled
                )
            status = existing.status()
            if old_audio:
                old_audio.stop()
            return status

        old_cam = existing
        old_audio = audio_existing
        cam = CameraStream(req.cameraId, req.sourceType, req.streamUrl)
        streams[req.cameraId] = cam
        audio_monitors[req.cameraId] = _create_audio_monitor(
            req.cameraId, req.streamUrl, audio_enabled
        )

    if old_cam:
        old_cam.stop()
    if old_audio:
        old_audio.stop()
    pose_estimator.reset_camera(req.cameraId)
    pose_filter.reset_camera(req.cameraId)
    return cam.status()


@app.delete("/cameras/{camera_id}")
def unregister_camera(camera_id: str) -> dict[str, Any]:
    with registry_lock:
        cam = streams.pop(camera_id, None)
        mon = audio_monitors.pop(camera_id, None)
        audio_configs.pop(camera_id, None)
        prev_frames.pop(camera_id, None)
    if cam:
        cam.stop()
    if mon:
        mon.stop()
    pose_estimator.reset_camera(camera_id)
    pose_filter.reset_camera(camera_id)
    return {"removed": camera_id}


@app.get("/cameras/{camera_id}/audio/status")
def get_audio_status(camera_id: str) -> dict[str, Any]:
    with registry_lock:
        mon = audio_monitors.get(camera_id)
    if not mon:
        return {
            "cameraId": camera_id,
            "enabled": False,
            "running": False,
            "connected": False,
            "rmsDb": -90.0,
            "noiseFloorDb": -90.0,
            "pendingClaps": 0,
            "triggerCount": 0,
            "inferenceActive": False,
            "activeRemainingSec": 0.0,
        }
    return mon.status()


class AudioConfigRequest(BaseModel):
    validClapCounts: list[int] = Field(default_factory=lambda: [3])
    listenWindowSec: float = Field(default=5.0, ge=2.0, le=15.0)
    triggerMode: str = "snaps_and_claps"
    sensitivity: float = Field(default=0.65, ge=0.1, le=1.0)


class SpeakerBeepRequest(BaseModel):
    cue: str = "wake"
    preset: str = "classic"
    asyncPlay: bool = True


class TestClapRequest(BaseModel):
    clapCount: int | None = Field(default=None, ge=2, le=5)
    snr: float | None = Field(default=None, ge=0.1, le=200.0)


class ExtendAudioRequest(BaseModel):
    extraSec: float = Field(default=3.5, ge=1.0, le=15.0)


@app.get("/audio/states")
def get_all_audio_states() -> dict[str, Any]:
    with registry_lock:
        items = list(audio_monitors.items())
    return {"cameras": {cid: mon.status() for cid, mon in items}}


@app.post("/cameras/{camera_id}/audio/config")
def configure_audio(camera_id: str, req: AudioConfigRequest) -> dict[str, Any]:
    mode = req.triggerMode if req.triggerMode in ("snaps_and_claps", "claps") else "snaps_and_claps"
    with registry_lock:
        audio_configs[camera_id] = (
            list(req.validClapCounts),
            float(req.listenWindowSec),
            mode,
            float(req.sensitivity),
        )
        mon = audio_monitors.get(camera_id)
        if not mon:
            mon = AudioMonitorThread(camera_id, None, enabled=False)
            audio_monitors[camera_id] = mon
    return mon.configure(
        req.validClapCounts,
        req.listenWindowSec,
        trigger_mode=mode,
        sensitivity=req.sensitivity,
    )


@app.post("/cameras/{camera_id}/speaker/beep")
def play_camera_beep(camera_id: str, req: SpeakerBeepRequest | None = None) -> dict[str, Any]:
    body = req or SpeakerBeepRequest()
    if body.cue not in ("wake", "confirm", "timeout"):
        raise HTTPException(status_code=400, detail="cue must be wake, confirm, or timeout")
    if body.preset not in VALID_BEEP_PRESETS:
        raise HTTPException(status_code=400, detail=f"preset must be one of: {', '.join(VALID_BEEP_PRESETS)}")
    with registry_lock:
        cam = streams.get(camera_id)
        mon = audio_monitors.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")
    if cam.source_type != "rtsp" or not cam.stream_url:
        return {"ok": False, "cue": body.cue, "preset": body.preset, "error": "Camera is not an RTSP camera with a stream URL"}

    def _mute_mic() -> None:
        if mon:
            mon.mute_for(1.35)

    if body.asyncPlay:
        speaker_ctrl.play_async(
            camera_id,
            cam.stream_url,
            cue=body.cue,
            before_play_cb=_mute_mic,
            preset=body.preset,
        )
        return {"ok": True, "queued": True, "cue": body.cue, "preset": body.preset}
    return speaker_ctrl.play_sync(
        camera_id,
        cam.stream_url,
        cue=body.cue,
        before_play_cb=_mute_mic,
        preset=body.preset,
    )


@app.post("/cameras/{camera_id}/audio/test-clap")
def test_clap_trigger(camera_id: str, req: TestClapRequest | None = None) -> dict[str, Any]:
    with registry_lock:
        mon = audio_monitors.get(camera_id)
        if not mon:
            mon = _create_audio_monitor(camera_id, None, False)
            audio_monitors[camera_id] = mon
    return mon.trigger_test(
        clap_count=req.clapCount if req else None,
        snr=req.snr if (req and req.snr is not None) else 10.0,
    )


@app.post("/cameras/{camera_id}/audio/extend")
def extend_clap_window(camera_id: str, req: ExtendAudioRequest | None = None) -> dict[str, Any]:
    with registry_lock:
        mon = audio_monitors.get(camera_id)
    if not mon:
        return {"ok": False}
    return mon.extend_window(req.extraSec if req else 3.5)


@app.post("/cameras/{camera_id}/audio/consume")
def consume_clap_window(camera_id: str) -> dict[str, Any]:
    with registry_lock:
        mon = audio_monitors.get(camera_id)
    if not mon:
        return {"ok": True}
    return mon.consume_window()


@app.post("/cameras/{camera_id}/sim-mode")
def set_sim_mode(camera_id: str, req: SimModeRequest) -> dict[str, Any]:
    with registry_lock:
        cam = streams.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered in vision worker")
    return cam.update_sim(
        mode=req.mode,
        sample_index=req.sampleIndex,
        room_dimensions=req.roomDimensions,
        board_spec=_spec_from_dict(req.boardSpec) if req.boardSpec else None,
        board_top_left_room=req.boardTopLeftRoom,
        right_dir_room=req.rightDirRoom,
        up_dir_room=req.upDirRoom,
        sim_cam_pos=req.simCamPos,
    )


def _pose_unavailable_message(st: dict[str, Any]) -> str:
    if st.get("error"):
        return f"POSE ERROR: {st['error']}"
    if st.get("downloading"):
        return f"POSE: DOWNLOADING {str(st.get('modelVariant', '')).upper()} MODEL..."
    if not st.get("loaded"):
        if not st.get("modelPresent"):
            return f"POSE: MODEL NOT DOWNLOADED ({st.get('modelVariant')})"
        return f"POSE: LOADING {str(st.get('modelVariant', '')).upper()} MODEL..."
    return "POSE: READY (no person detected)"


def _render_overlay_frame(
    cam: CameraStream,
    frame: np.ndarray,
    seq: int,
    overlay: str,
    spec: BoardSpec,
    max_width: int | None,
    quality: int,
) -> bytes | None:
    if overlay == "charuco":
        det = detect_charuco_corners(frame, spec, draw_overlay=True, include_preview=True)
        return base64.b64decode(det["previewJpegB64"]) if det.get("previewJpegB64") else None

    if overlay == "pose":
        if cam.source_type == "simulated":
            sim_snap = cam.sim_snapshot()
            sim_pose = simulate_room_pose(
                sim_snap.room_dimensions,
                [],
                time.monotonic(),
                cam_pos_room=sim_snap.sim_cam_pos,
            )
            frame = draw_pose_overlay(frame, sim_pose["imageLandmarks"], "POSE: SIMULATED", "right")
        elif seq > 0:
            det_pose = pose_estimator.detect_image(
                frame, camera_id=cam.camera_id, frame_seq=seq, relaxed=True
            )
            if det_pose:
                with registry_lock:
                    min_el, min_pitch, min_vis, min_len = pointing_configs.get(
                        cam.camera_id, (35.0, -35.0, 0.20, 0.06)
                    )
                pt = select_pointing_arm(
                    det_pose["hipRelativeLandmarks"],
                    det_pose["imageLandmarks"],
                    min_elbow_angle_deg=min_el,
                    min_forearm_pitch_deg=min_pitch,
                    min_visibility=min_vis,
                    min_forearm_length_m=min_len,
                )
                fg_det = None
                if not pt:
                    hints = [
                        (det_pose["imageLandmarks"][i][0], det_pose["imageLandmarks"][i][1])
                        for i in (15, 16)
                        if i < len(det_pose["imageLandmarks"]) and det_pose["imageLandmarks"][i][2] >= 0.25
                    ]
                    fg_det = hand_detector.detect_finger_gun(frame, wrist_hints=hints or None)
                arm_label = (
                    f" | POINTING: {pt['arm'].upper()} ({pt['elbowAngleDeg']} deg)"
                    if pt
                    else f" | FINGER-GUN ({fg_det['handedness']})"
                    if fg_det
                    else " | ARMS RESTING"
                )
                frame = draw_pose_overlay(
                    frame,
                    det_pose["imageLandmarks"],
                    f"POSE: LOCKED ({det_pose['poseConfidence']}){arm_label}",
                    pt["arm"] if pt else None,
                )
                if fg_det:
                    frame = draw_hand_overlay(frame, fg_det["imageLandmarks"])
            else:
                fg_det = hand_detector.detect_finger_gun(frame)
                if fg_det:
                    frame = draw_hand_overlay(
                        frame,
                        fg_det["imageLandmarks"],
                        f"HAND: FINGER-GUN ({fg_det['handedness']})",
                    )
                else:
                    msg = _pose_unavailable_message(pose_estimator.status())
                    frame = draw_pose_overlay(frame, None, msg)

    if max_width is not None:
        h_f, w_f = frame.shape[:2]
        if w_f > max_width:
            frame = cv2.resize(
                frame, (max_width, int(round(h_f * float(max_width) / w_f))), interpolation=cv2.INTER_AREA
            )
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    return buf.tobytes() if ok else None


@app.get("/cameras/{camera_id}/frame.jpg")
def get_frame_jpeg(
    camera_id: str,
    overlay: str = "none",
    squaresX: int = Query(default=7, ge=3, le=20),
    squaresY: int = Query(default=5, ge=3, le=20),
    squareLengthM: float = Query(default=0.12, gt=0.0, le=1.0),
    markerLengthM: float = Query(default=0.09, gt=0.0, le=0.9),
    dictionary: str = "DICT_4X4_50",
    maxWidth: int | None = Query(default=None, ge=160, le=3840),
    quality: int = Query(default=80, ge=20, le=95),
) -> Response:
    with registry_lock:
        cam = streams.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")
    spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)
    frame, _, seq = cam.get_frame()
    jpg = _render_overlay_frame(cam, frame, seq, overlay, spec, max_width=maxWidth, quality=quality)
    if not jpg:
        raise HTTPException(status_code=500, detail="JPEG encode failed")
    return Response(content=jpg, media_type="image/jpeg")


@app.get("/cameras/{camera_id}/stream.mjpeg")
async def stream_mjpeg(
    request: Request,
    camera_id: str,
    overlay: str = "none",
    squaresX: int = Query(default=7, ge=3, le=20),
    squaresY: int = Query(default=5, ge=3, le=20),
    squareLengthM: float = Query(default=0.12, gt=0.0, le=1.0),
    markerLengthM: float = Query(default=0.09, gt=0.0, le=0.9),
    dictionary: str = "DICT_4X4_50",
) -> StreamingResponse:
    with registry_lock:
        cam = streams.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")
    spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)

    async def gen():
        last_seq = -1
        last_jpg: bytes | None = None
        while not shutdown_event.is_set():
            if await request.is_disconnected():
                break
            with registry_lock:
                if streams.get(camera_id) is not cam:
                    break

            frame, _, seq = await run_in_threadpool(cam.get_frame)
            if cam.source_type != "simulated" and seq == last_seq and last_jpg is not None:
                jpg_bytes = last_jpg
            else:
                jpg_bytes = await run_in_threadpool(
                    _render_overlay_frame, cam, frame, seq, overlay, spec, 720, 62
                )
                if jpg_bytes:
                    last_seq = seq
                    last_jpg = jpg_bytes
            if jpg_bytes:
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    b"Content-Length: " + str(len(jpg_bytes)).encode("ascii") + b"\r\n\r\n"
                    + jpg_bytes
                    + b"\r\n"
                )
            await asyncio.sleep(0.12)

    return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame")


@app.get("/charuco/board.png")
def charuco_board_png(
    squaresX: int = Query(default=7, ge=3, le=20),
    squaresY: int = Query(default=5, ge=3, le=20),
    squareLengthM: float = Query(default=0.12, gt=0.0, le=1.0),
    markerLengthM: float = Query(default=0.09, gt=0.0, le=0.9),
    dictionary: str = "DICT_4X4_50",
) -> Response:
    if markerLengthM >= squareLengthM:
        raise HTTPException(status_code=400, detail="markerLengthM must be smaller than squareLengthM")
    spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)
    try:
        png_bytes = render_board_png(spec)
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Response(content=png_bytes, media_type="image/png")


@app.post("/calibration/intrinsics/detect")
def api_intrinsics_detect(req: IntrinsicsDetectRequest) -> dict[str, Any]:
    spec = _spec_from_dict(req.boardSpec)
    if req.imageB64:
        frame = _decode_b64_image(req.imageB64)
    else:
        with registry_lock:
            cam = streams.get(req.cameraId)
        if not cam:
            raise HTTPException(status_code=404, detail="Camera not registered")
        frame, _, _ = cam.get_frame()
    try:
        return detect_charuco_corners(frame, spec, draw_overlay=True)
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/calibration/intrinsics/detect-upload")
async def api_intrinsics_detect_upload(
    file: UploadFile = File(...),
    squaresX: int = Query(default=7, ge=3, le=20),
    squaresY: int = Query(default=5, ge=3, le=20),
    squareLengthM: float = Query(default=0.12, gt=0.0, le=1.0),
    markerLengthM: float = Query(default=0.09, gt=0.0, le=0.9),
    dictionary: str = "DICT_4X4_50",
) -> dict[str, Any]:
    if markerLengthM >= squareLengthM:
        raise HTTPException(status_code=400, detail="markerLengthM must be smaller than squareLengthM")
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Uploaded image exceeds 20MB limit")
    spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)

    def _run() -> dict[str, Any]:
        arr = np.frombuffer(data, dtype=np.uint8)
        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame is None:
            raise HTTPException(status_code=400, detail="Invalid image file")
        return detect_charuco_corners(frame, spec, draw_overlay=True)

    try:
        return await run_in_threadpool(_run)
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/calibration/intrinsics/solve")
def api_intrinsics_solve(req: IntrinsicsSolveRequest) -> dict[str, Any]:
    spec = _spec_from_dict(req.boardSpec)
    try:
        return calibrate_intrinsics(req.samples, spec, req.imageWidth, req.imageHeight)
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/calibration/extrinsics/solve")
def api_extrinsics_solve(req: ExtrinsicsSolveRequest) -> dict[str, Any]:
    spec = _spec_from_dict(req.boardSpec)
    if req.imageB64:
        frame = _decode_b64_image(req.imageB64)
    else:
        with registry_lock:
            cam = streams.get(req.cameraId)
        if not cam:
            raise HTTPException(status_code=404, detail="Camera not registered")
        frame, _, _ = cam.get_frame()

    try:
        return solve_extrinsics_from_board(
            frame,
            spec,
            req.cameraMatrix,
            req.distCoeffs,
            req.boardTopLeftRoom,
            req.rightDirRoom,
            req.upDirRoom,
            req.roomDimensions,
            floor_bounds=req.floorBounds,
            wireframe_edges=req.wireframeEdges,
        )
    except (ValueError, RuntimeError, cv2.error) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class ExtrinsicsPointsSolveRequest(BaseModel):
    cameraId: str
    cameraMatrix: list[list[float]]
    distCoeffs: list[float]
    imagePoints2d: list[list[float]]
    objectPoints3d: list[list[float]]
    roomDimensions: list[float] = Field(default_factory=lambda: [4.8, 3.9, 2.5])
    floorBounds: list[float] | None = None
    wireframeEdges: list[list[list[float]]] | None = None
    wallCenter: list[float] | None = None
    wallNormal: list[float] | None = None


@app.post("/calibration/extrinsics/solve-points")
def api_extrinsics_solve_points(req: ExtrinsicsPointsSolveRequest) -> dict[str, Any]:
    with registry_lock:
        cam = streams.get(req.cameraId)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")
    frame, _, _ = cam.get_frame()
    try:
        return solve_extrinsics_from_points(
            frame,
            req.imagePoints2d,
            req.objectPoints3d,
            req.cameraMatrix,
            req.distCoeffs,
            req.roomDimensions,
            floor_bounds=req.floorBounds,
            wireframe_edges=req.wireframeEdges,
            wall_center=req.wallCenter,
            wall_normal=req.wallNormal,
        )
    except (ValueError, RuntimeError, cv2.error) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/telemetry/step")
def api_telemetry_step(req: TelemetryStepRequest) -> dict[str, Any]:
    if len(req.roomDimensions) != 3:
        raise HTTPException(status_code=400, detail="roomDimensions must have 3 elements [L, W, H]")
    with registry_lock:
        cam = streams.get(req.cameraId)
        mon = audio_monitors.get(req.cameraId)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")

    audio_active, active_clap_count = mon.inference_state() if mon else (False, None)

    if not req.inferenceEnabled or (req.clapGated and not audio_active):
        return {
            "imageLandmarks": None,
            "hipRelativeLandmarks": None,
            "roomSpaceLandmarks": None,
            "poseConfidence": None,
            "localizationMethod": "none",
            "pointingRay": None,
            "activeClapCount": active_clap_count,
            "frameSeq": cam.status()["frameSeq"],
            "timestampMonotonicMs": time.monotonic() * 1000.0,
        }

    if cam.source_type == "simulated":
        ext = (req.calibration or {}).get("extrinsics")
        sim_snap = cam.sim_snapshot()
        pose = simulate_room_pose(
            req.roomDimensions,
            req.lights,
            time.monotonic(),
            cam_pos_room=sim_snap.sim_cam_pos,
            R_room_to_cam=ext.get("roomToCameraR") if ext else None,
            t_room_to_cam=ext.get("roomToCameraT") if ext else None,
            K_list=(req.calibration or {}).get("cameraMatrix"),
            dist_list=(req.calibration or {}).get("distCoeffs"),
            floor_bounds=req.floorBounds,
        )
        return {
            **pose,
            "activeClapCount": active_clap_count,
            "frameSeq": cam.status()["frameSeq"],
            "timestampMonotonicMs": time.monotonic() * 1000.0,
        }

    frame, ts_ms, seq = cam.get_frame()
    if seq == 0:
        return {
            "imageLandmarks": None,
            "hipRelativeLandmarks": None,
            "roomSpaceLandmarks": None,
            "poseConfidence": None,
            "localizationMethod": "none",
            "pointingRay": None,
            "activeClapCount": active_clap_count,
            "frameSeq": 0,
            "timestampMonotonicMs": ts_ms,
        }

    with registry_lock:
        prev_entry = prev_frames.get(cam.camera_id)
        prev_bgr = prev_entry[1] if prev_entry and prev_entry[0] != seq else None
        if prev_entry is None or prev_entry[0] != seq:
            prev_frames[cam.camera_id] = (seq, frame)

    cal = req.calibration
    has_cal = bool(
        cal and cal.get("extrinsics") and cal.get("cameraMatrix") and cal.get("distCoeffs") is not None
    )

    det = pose_estimator.detect_image(
        frame, camera_id=cam.camera_id, frame_seq=seq, relaxed=True
    )
    if not det:
        fg_ray = None
        if req.fingerGunFallback and has_cal and cal is not None:
            fg = hand_detector.detect_finger_gun(frame, prev_bgr=prev_bgr)
            if fg:
                ext = cal["extrinsics"]
                fg_loc = localize_finger_gun_ray(
                    fg,
                    cal["cameraMatrix"],
                    cal["distCoeffs"],
                    ext["roomToCameraR"],
                    ext["roomToCameraT"],
                )
                fg_ray = {
                    "origin": fg_loc["origin"],
                    "direction": fg_loc["direction"],
                }
        return {
            "imageLandmarks": None,
            "hipRelativeLandmarks": None,
            "roomSpaceLandmarks": None,
            "poseConfidence": None,
            "localizationMethod": "hand_finger_gun" if fg_ray else "none",
            "pointingRay": fg_ray,
            "activeClapCount": active_clap_count,
            "frameSeq": seq,
            "timestampMonotonicMs": ts_ms,
        }

    if has_cal and cal is not None:
        ext = cal["extrinsics"]
        room_lms, method = floor_anchor_localize(
            det["imageLandmarks"],
            det["hipRelativeCamLandmarks"],
            cal["cameraMatrix"],
            cal["distCoeffs"],
            ext["roomToCameraR"],
            ext["roomToCameraT"],
            room_dimensions=req.roomDimensions,
            floor_bounds=req.floorBounds,
        )
    else:
        if req.floorBounds and len(req.floorBounds) >= 4:
            cx = (float(req.floorBounds[0]) + float(req.floorBounds[2])) * 0.5
            cy = (float(req.floorBounds[1]) + float(req.floorBounds[3])) * 0.5
        else:
            L, W, _ = req.roomDimensions
            cx, cy = L * 0.5, W * 0.5
        offset = np.array([cx, cy, 1.0], dtype=np.float64)
        room_lms = (np.array(det["hipRelativeLandmarks"], dtype=np.float64) + offset).tolist()
        method = "center_fallback"

    with registry_lock:
        pointing_configs[cam.camera_id] = (
            req.minElbowAngleDeg,
            req.minForearmPitchDeg,
            req.minArmVisibility,
            req.minForearmLengthM,
        )

    pointing, arm_debug = evaluate_pointing_arms(
        room_lms,
        det["imageLandmarks"],
        min_elbow_angle_deg=req.minElbowAngleDeg,
        min_forearm_pitch_deg=req.minForearmPitchDeg,
        min_visibility=req.minArmVisibility,
        min_forearm_length_m=req.minForearmLengthM,
    )

    if pointing is None and req.fingerGunFallback and has_cal and cal is not None:
        wrist_hints = [
            (det["imageLandmarks"][i][0], det["imageLandmarks"][i][1])
            for i in (15, 16)
            if i < len(det["imageLandmarks"]) and det["imageLandmarks"][i][2] >= 0.25
        ]
        fg = hand_detector.detect_finger_gun(
            frame, prev_bgr=prev_bgr, wrist_hints=wrist_hints or None
        )
        if fg:
            ext = cal["extrinsics"]
            fg_loc = localize_finger_gun_ray(
                fg,
                cal["cameraMatrix"],
                cal["distCoeffs"],
                ext["roomToCameraR"],
                ext["roomToCameraT"],
                pose_room_landmarks=room_lms,
                pose_image_landmarks=det["imageLandmarks"],
            )
            pointing = {
                "arm": "finger_gun",
                "origin": fg_loc["origin"],
                "direction": fg_loc["direction"],
            }
            if not fg_loc.get("anchoredToPose"):
                method = "hand_finger_gun"

    smoothed_lms, smoothed_pointing = pose_filter.smooth(
        cam.camera_id, room_lms, pointing, time.monotonic()
    )
    ray = (
        {
            "origin": smoothed_pointing["origin"],
            "direction": smoothed_pointing["direction"],
        }
        if smoothed_pointing
        else None
    )

    return {
        "imageLandmarks": det["imageLandmarks"],
        "hipRelativeLandmarks": det["hipRelativeLandmarks"],
        "roomSpaceLandmarks": smoothed_lms,
        "poseConfidence": det["poseConfidence"],
        "localizationMethod": method,
        "pointingRay": ray,
        "armDebug": arm_debug,
        "activeClapCount": active_clap_count,
        "frameSeq": seq,
        "timestampMonotonicMs": ts_ms,
    }
