from __future__ import annotations

import os
import time
from typing import Any

# Set low-latency video-only RTSP options before OpenCV initializes FFmpeg
os.environ.setdefault(
    "OPENCV_FFMPEG_CAPTURE_OPTIONS",
    "rtsp_transport;tcp|allowed_media_types;video|fflags;nobuffer|flags;low_delay|max_delay;200000|reorder_queue_size;0",
)

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Response, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from audio import AudioMonitorThread
from capture import CameraStream, probe_audio_level, probe_stream
from charuco import (
    BoardSpec,
    calibrate_intrinsics,
    detect_charuco_corners,
    encode_jpeg_b64,
    render_board_png,
    solve_extrinsics_from_board,
    solve_extrinsics_from_points,
)
from pose import (
    PoseEstimator,
    TemporalPoseFilter,
    draw_pose_overlay,
    floor_anchor_localize,
    select_pointing_arm,
    simulate_room_pose,
)

app = FastAPI(title="SmartLytze Vision Worker", version="0.1.0")

DATA_DIR = os.environ.get("DATA_DIR", "./data")
MODEL_DIR = os.path.join(DATA_DIR, "models")

streams: dict[str, CameraStream] = {}
audio_monitors: dict[str, AudioMonitorThread] = {}
pose_estimator = PoseEstimator(MODEL_DIR)
pose_filter = TemporalPoseFilter()


def _spec_from_dict(d: dict[str, Any] | None) -> BoardSpec:
    if not d:
        return BoardSpec()
    return BoardSpec(
        squares_x=int(d.get("squaresX", 7)),
        squares_y=int(d.get("squaresY", 5)),
        square_length_m=float(d.get("squareLengthM", 0.12)),
        marker_length_m=float(d.get("markerLengthM", 0.09)),
        dictionary=str(d.get("dictionary", "DICT_4X4_50")),
    )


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
    roomDimensions: list[float]
    imageB64: str | None = None


class TelemetryStepRequest(BaseModel):
    cameraId: str
    roomId: str
    roomDimensions: list[float]
    lights: list[dict[str, Any]]
    calibration: dict[str, Any] | None = None
    inferenceEnabled: bool = True
    clapGated: bool = False


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "cameras": {cid: cam.status() for cid, cam in streams.items()},
        "poseModel": pose_estimator.status(),
    }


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


@app.post("/cameras/register")
def register_camera(req: RegisterCameraRequest) -> dict[str, Any]:
    existing = streams.get(req.cameraId)
    audio_existing = audio_monitors.get(req.cameraId)
    audio_enabled = req.audioTriggerEnabled and req.sourceType == "rtsp" and bool(req.streamUrl)

    if existing and existing.source_type == req.sourceType and existing.stream_url == req.streamUrl:
        if audio_existing is None or audio_existing.enabled != audio_enabled:
            if audio_existing:
                audio_existing.stop()
            audio_monitors[req.cameraId] = AudioMonitorThread(
                req.cameraId, req.streamUrl if audio_enabled else None, enabled=audio_enabled
            )
        return existing.status()

    if existing:
        existing.stop()
    if audio_existing:
        audio_existing.stop()
    pose_estimator.reset_camera(req.cameraId)

    cam = CameraStream(req.cameraId, req.sourceType, req.streamUrl)
    streams[req.cameraId] = cam
    audio_monitors[req.cameraId] = AudioMonitorThread(
        req.cameraId, req.streamUrl if audio_enabled else None, enabled=audio_enabled
    )
    return cam.status()


@app.delete("/cameras/{camera_id}")
def unregister_camera(camera_id: str) -> dict[str, Any]:
    cam = streams.pop(camera_id, None)
    if cam:
        cam.stop()
    mon = audio_monitors.pop(camera_id, None)
    if mon:
        mon.stop()
    pose_estimator.reset_camera(camera_id)
    return {"removed": camera_id}


@app.get("/cameras/{camera_id}/audio/status")
def get_audio_status(camera_id: str) -> dict[str, Any]:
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
    validClapCounts: list[int] = [3]
    listenWindowSec: float = 5.0


class TestClapRequest(BaseModel):
    clapCount: int | None = None


@app.post("/cameras/{camera_id}/audio/config")
def configure_audio(camera_id: str, req: AudioConfigRequest) -> dict[str, Any]:
    mon = audio_monitors.get(camera_id)
    if not mon:
        mon = AudioMonitorThread(camera_id, None, enabled=False)
        audio_monitors[camera_id] = mon
    return mon.configure(req.validClapCounts, req.listenWindowSec)


@app.post("/cameras/{camera_id}/audio/test-clap")
def test_clap_trigger(camera_id: str, req: TestClapRequest | None = None) -> dict[str, Any]:
    mon = audio_monitors.get(camera_id)
    if not mon:
        mon = AudioMonitorThread(camera_id, None, enabled=False)
        audio_monitors[camera_id] = mon
    return mon.trigger_test(clap_count=req.clapCount if req else None)


@app.post("/cameras/{camera_id}/audio/consume")
def consume_clap_window(camera_id: str) -> dict[str, Any]:
    mon = audio_monitors.get(camera_id)
    if not mon:
        return {"ok": True}
    return mon.consume_window()


@app.post("/cameras/{camera_id}/sim-mode")
def set_sim_mode(camera_id: str, req: SimModeRequest) -> dict[str, Any]:
    cam = streams.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered in vision worker")
    cam.sim.mode = req.mode
    cam.sim.sample_index = req.sampleIndex
    if req.roomDimensions:
        cam.sim.room_dimensions = req.roomDimensions
    if req.boardSpec:
        cam.sim.board_spec = _spec_from_dict(req.boardSpec)
    if req.boardTopLeftRoom:
        cam.sim.board_top_left_room = req.boardTopLeftRoom
    if req.rightDirRoom:
        cam.sim.right_dir_room = req.rightDirRoom
    if req.upDirRoom:
        cam.sim.up_dir_room = req.upDirRoom
    if req.simCamPos:
        cam.sim.sim_cam_pos = req.simCamPos
    return {"ok": True, "mode": cam.sim.mode, "sampleIndex": cam.sim.sample_index}


@app.get("/cameras/{camera_id}/frame.jpg")
def get_frame_jpeg(
    camera_id: str,
    overlay: str = "none",
    squaresX: int = 7,
    squaresY: int = 5,
    squareLengthM: float = 0.12,
    markerLengthM: float = 0.09,
    dictionary: str = "DICT_4X4_50",
) -> Response:
    cam = streams.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")
    frame, _, _ = cam.get_frame()
    if overlay == "charuco":
        spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)
        det = detect_charuco_corners(frame, spec, draw_overlay=True)
        import base64

        jpg = base64.b64decode(det["previewJpegB64"])
        return Response(content=jpg, media_type="image/jpeg")
    if overlay == "pose":
        if cam.source_type == "simulated":
            sim_pose = simulate_room_pose(cam.sim.room_dimensions, [], time.monotonic())
            frame = draw_pose_overlay(frame, sim_pose["imageLandmarks"], "POSE: SIMULATED")
        else:
            det_pose = pose_estimator.detect_image(frame, camera_id=cam.camera_id)
            if det_pose:
                frame = draw_pose_overlay(
                    frame,
                    det_pose["imageLandmarks"],
                    f"POSE: LOCKED (conf {det_pose['poseConfidence']})",
                )
            else:
                st = pose_estimator.status()
                msg = f"POSE ERROR: {st['error']}" if st.get("error") else "POSE: READY (no person detected)"
                frame = draw_pose_overlay(frame, None, msg)

    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
    if not ok:
        raise HTTPException(status_code=500, detail="JPEG encode failed")
    return Response(content=buf.tobytes(), media_type="image/jpeg")


@app.get("/cameras/{camera_id}/stream.mjpeg")
def stream_mjpeg(
    camera_id: str,
    overlay: str = "none",
    squaresX: int = 7,
    squaresY: int = 5,
    squareLengthM: float = 0.12,
    markerLengthM: float = 0.09,
    dictionary: str = "DICT_4X4_50",
) -> StreamingResponse:
    cam = streams.get(camera_id)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")

    def gen():
        import base64

        spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)
        while camera_id in streams:
            frame, _, _ = cam.get_frame()
            if overlay == "charuco":
                det = detect_charuco_corners(frame, spec, draw_overlay=True)
                jpg_bytes = base64.b64decode(det["previewJpegB64"])
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n\r\n" + jpg_bytes + b"\r\n"
                )
                time.sleep(0.12)
                continue

            if overlay == "pose":
                if cam.source_type == "simulated":
                    sim_pose = simulate_room_pose(cam.sim.room_dimensions, [], time.monotonic())
                    frame = draw_pose_overlay(frame, sim_pose["imageLandmarks"], "POSE: SIMULATED", "right")
                else:
                    det_pose = pose_estimator.detect_image(frame, camera_id=cam.camera_id)
                    if det_pose:
                        pt = select_pointing_arm(det_pose["hipRelativeLandmarks"], det_pose["imageLandmarks"])
                        arm_label = f" | POINTING: {pt['arm'].upper()} ({pt['elbowAngleDeg']}°)" if pt else " | ARMS RESTING"
                        frame = draw_pose_overlay(
                            frame,
                            det_pose["imageLandmarks"],
                            f"POSE: LOCKED ({det_pose['poseConfidence']}){arm_label}",
                            pt["arm"] if pt else None,
                        )
                    else:
                        st = pose_estimator.status()
                        msg = (
                            f"POSE ERROR: {st['error']}"
                            if st.get("error")
                            else "POSE: READY (no person detected)"
                        )
                        frame = draw_pose_overlay(frame, None, msg)
            h_f, w_f = frame.shape[:2]
            if w_f > 720:
                frame = cv2.resize(frame, (720, int(round(h_f * 720.0 / w_f))), interpolation=cv2.INTER_AREA)
            ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 62])
            if ok:
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n\r\n" + buf.tobytes() + b"\r\n"
                )
            time.sleep(0.12)

    return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame")


@app.get("/charuco/board.png")
def charuco_board_png(
    squaresX: int = 7,
    squaresY: int = 5,
    squareLengthM: float = 0.12,
    markerLengthM: float = 0.09,
    dictionary: str = "DICT_4X4_50",
) -> Response:
    spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)
    png_bytes = render_board_png(spec)
    return Response(content=png_bytes, media_type="image/png")


@app.post("/calibration/intrinsics/detect")
def api_intrinsics_detect(req: IntrinsicsDetectRequest) -> dict[str, Any]:
    spec = _spec_from_dict(req.boardSpec)
    if req.imageB64:
        import base64

        raw = base64.b64decode(req.imageB64.split(",")[-1])
        arr = np.frombuffer(raw, dtype=np.uint8)
        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame is None:
            raise HTTPException(status_code=400, detail="Could not decode uploaded image")
    else:
        cam = streams.get(req.cameraId)
        if not cam:
            raise HTTPException(status_code=404, detail="Camera not registered")
        frame, _, _ = cam.get_frame()
    return detect_charuco_corners(frame, spec, draw_overlay=True)


@app.post("/calibration/intrinsics/detect-upload")
async def api_intrinsics_detect_upload(
    file: UploadFile = File(...),
    squaresX: int = 7,
    squaresY: int = 5,
    squareLengthM: float = 0.12,
    markerLengthM: float = 0.09,
    dictionary: str = "DICT_4X4_50",
) -> dict[str, Any]:
    data = await file.read()
    arr = np.frombuffer(data, dtype=np.uint8)
    frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if frame is None:
        raise HTTPException(status_code=400, detail="Invalid image file")
    spec = BoardSpec(squaresX, squaresY, squareLengthM, markerLengthM, dictionary)
    return detect_charuco_corners(frame, spec, draw_overlay=True)


@app.post("/calibration/intrinsics/solve")
def api_intrinsics_solve(req: IntrinsicsSolveRequest) -> dict[str, Any]:
    spec = _spec_from_dict(req.boardSpec)
    try:
        return calibrate_intrinsics(req.samples, spec, req.imageWidth, req.imageHeight)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/calibration/extrinsics/solve")
def api_extrinsics_solve(req: ExtrinsicsSolveRequest) -> dict[str, Any]:
    spec = _spec_from_dict(req.boardSpec)
    if req.imageB64:
        import base64

        raw = base64.b64decode(req.imageB64.split(",")[-1])
        arr = np.frombuffer(raw, dtype=np.uint8)
        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame is None:
            raise HTTPException(status_code=400, detail="Invalid uploaded image")
    else:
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
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class ExtrinsicsPointsSolveRequest(BaseModel):
    cameraId: str
    cameraMatrix: list[list[float]]
    distCoeffs: list[float]
    imagePoints2d: list[list[float]]
    objectPoints3d: list[list[float]]
    roomDimensions: list[float]


@app.post("/calibration/extrinsics/solve-points")
def api_extrinsics_solve_points(req: ExtrinsicsPointsSolveRequest) -> dict[str, Any]:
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
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/telemetry/step")
def api_telemetry_step(req: TelemetryStepRequest) -> dict[str, Any]:
    cam = streams.get(req.cameraId)
    if not cam:
        raise HTTPException(status_code=404, detail="Camera not registered")

    mon = audio_monitors.get(req.cameraId)
    audio_active = mon.is_inference_active() if mon else False
    active_clap_count = mon.active_clap_count() if mon else None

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
        pose = simulate_room_pose(
            req.roomDimensions,
            req.lights,
            time.monotonic(),
            cam_pos_room=cam.sim.sim_cam_pos,
            R_room_to_cam=ext.get("roomToCameraR") if ext else None,
            t_room_to_cam=ext.get("roomToCameraT") if ext else None,
            K_list=(req.calibration or {}).get("cameraMatrix"),
            dist_list=(req.calibration or {}).get("distCoeffs"),
        )
        return {
            **pose,
            "frameSeq": cam.status()["frameSeq"],
            "timestampMonotonicMs": time.monotonic() * 1000.0,
        }

    frame, ts_ms, seq = cam.get_frame()
    det = pose_estimator.detect_image(frame, camera_id=cam.camera_id)
    if not det:
        return {
            "imageLandmarks": None,
            "hipRelativeLandmarks": None,
            "roomSpaceLandmarks": None,
            "poseConfidence": None,
            "localizationMethod": "none",
            "pointingRay": None,
            "frameSeq": seq,
            "timestampMonotonicMs": ts_ms,
        }

    cal = req.calibration
    if cal and cal.get("extrinsics"):
        ext = cal["extrinsics"]
        room_lms, method = floor_anchor_localize(
            det["imageLandmarks"],
            det["hipRelativeCamLandmarks"],
            cal["cameraMatrix"],
            cal["distCoeffs"],
            ext["roomToCameraR"],
            ext["roomToCameraT"],
            room_dimensions=req.roomDimensions,
        )
    else:
        L, W, _ = req.roomDimensions
        offset = np.array([L * 0.5, W * 0.5, 1.0], dtype=np.float64)
        room_lms = (np.array(det["hipRelativeLandmarks"], dtype=np.float64) + offset).tolist()
        method = "pnp_fallback"

    pointing = select_pointing_arm(room_lms, det["imageLandmarks"])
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
        "activeClapCount": active_clap_count,
        "frameSeq": seq,
        "timestampMonotonicMs": ts_ms,
    }
