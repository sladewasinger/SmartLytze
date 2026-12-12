import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services" / "vision"))

from audio import ClapConfig, ThreeClapDetector  # noqa: E402
from capture import default_sim_intrinsics, look_at_room_to_camera  # noqa: E402
from pose import TemporalPoseFilter, floor_anchor_localize, select_pointing_arm  # noqa: E402


def _base_skeleton():
    pts = [[2.0, 2.0, 1.0] for _ in range(33)]
    # Left arm resting straight down by side
    pts[11] = [1.82, 2.0, 1.42]  # L shoulder
    pts[13] = [1.80, 2.0, 1.14]  # L elbow
    pts[15] = [1.79, 2.0, 0.86]  # L wrist
    # Right arm resting straight down by side
    pts[12] = [2.18, 2.0, 1.42]  # R shoulder
    pts[14] = [2.20, 2.0, 1.14]  # R elbow
    pts[16] = [2.21, 2.0, 0.86]  # R wrist
    vis = [[500.0, 400.0, 0.95] for _ in range(33)]
    return pts, vis


def test_resting_arms_do_not_trigger_pointing():
    pts, vis = _base_skeleton()
    assert select_pointing_arm(pts, vis) is None


def test_left_arm_pointing_selected_while_right_arm_rests():
    pts, vis = _base_skeleton()
    # Raise and extend left arm forward/upward
    pts[13] = [1.82, 2.25, 1.54]
    pts[15] = [1.82, 2.50, 1.66]
    res = select_pointing_arm(pts, vis)
    assert res is not None
    assert res["arm"] == "left"
    assert res["elbowAngleDeg"] >= 165.0


def test_right_arm_pointing_selected_over_bent_left_arm():
    pts, vis = _base_skeleton()
    # Left arm bent at 90 degrees
    pts[13] = [1.82, 2.25, 1.42]
    pts[15] = [1.82, 2.25, 1.68]
    # Right arm straight and raised
    pts[14] = [2.18, 2.26, 1.55]
    pts[16] = [2.18, 2.52, 1.68]
    res = select_pointing_arm(pts, vis)
    assert res is not None
    assert res["arm"] == "right"


def test_temporal_pose_filter_reduces_ray_jitter():
    pts, _ = _base_skeleton()
    filt = TemporalPoseFilter(landmark_alpha=0.45, ray_alpha=0.25)
    raw_dirs = [
        [0.0, 0.90, 0.4359],
        [0.18, 0.88, 0.44],
        [-0.16, 0.89, 0.43],
        [0.14, 0.89, 0.43],
    ]
    smoothed_x = []
    for i, d in enumerate(raw_dirs):
        n = np.linalg.norm(d)
        dn = (np.array(d) / n).tolist()
        _, sr = filt.smooth(
            "cam-1",
            pts,
            {"arm": "right", "origin": [2.2, 2.5, 1.7], "direction": dn},
            now_sec=1.0 + i * 0.1,
        )
        assert sr is not None
        smoothed_x.append(sr["direction"][0])

    # Smoothed x swings should be much smaller than raw +/- 0.18 spikes
    assert max(abs(x) for x in smoothed_x) < 0.08


def test_three_clap_detector_triggers_on_three_claps_and_ignores_steady_noise():
    cfg = ClapConfig(sample_rate=16000, chunk_samples=320, min_gap_sec=0.14, max_gap_sec=0.95)
    det = ThreeClapDetector(cfg)
    rng = np.random.default_rng(42)

    # 1. Steady background noise should NOT trigger
    t = 0.0
    for _ in range(40):
        noise = rng.normal(0.0, 0.01, size=320).astype(np.float32)
        assert det.process_pcm(noise, t) is False
        t += 0.02

    # 2. Three distinct sharp claps 0.30s apart SHOULD trigger on the 3rd clap
    triggered = False
    for clap_i in range(3):
        clap_chunk = rng.normal(0.0, 0.28, size=320).astype(np.float32)
        res = det.process_pcm(clap_chunk, t)
        if clap_i < 2:
            assert res is False
        else:
            triggered = res
        t += 0.02
        # Quiet gap between claps
        for _ in range(14):
            quiet = rng.normal(0.0, 0.008, size=320).astype(np.float32)
            assert det.process_pcm(quiet, t) is False
            t += 0.02

    assert triggered is True
    assert det.is_inference_active(t) is True
    assert det.is_inference_active(t + 5.5) is False
    det.trigger_manual_test(t + 6.0)
    assert det.is_inference_active(t + 6.1) is True
    det.consume_window()
    assert det.is_inference_active(t + 6.1) is False


def test_multi_clap_override_counts_distinguish_two_and_three_claps():
    det = ThreeClapDetector(ClapConfig(sample_rate=16000, chunk_samples=320))
    det.configure([2, 3], 6.0)
    rng = np.random.default_rng(7)

    # Warm up noise floor
    t = 0.0
    for _ in range(25):
        det.process_pcm(rng.normal(0.0, 0.008, size=320).astype(np.float32), t)
        t += 0.02

    # 2 claps followed by silence >= 0.55s should fire with active_clap_count == 2
    for _ in range(2):
        det.process_pcm(rng.normal(0.0, 0.25, size=320).astype(np.float32), t)
        t += 0.02
        for _ in range(10):
            det.process_pcm(rng.normal(0.0, 0.008, size=320).astype(np.float32), t)
            t += 0.02

    fired_two = False
    for _ in range(30):
        if det.process_pcm(rng.normal(0.0, 0.008, size=320).astype(np.float32), t):
            fired_two = True
            break
        t += 0.02

    assert fired_two is True
    assert det.active_clap_count(t) == 2
    assert det.status(t)["listenWindowSec"] == 6.0


def test_calibrated_floor_anchor_preserves_facing_toward_camera():
    # Camera on South wall (y=0.2) looking North (+Y) into the room
    cam_pos = np.array([2.4, 0.2, 2.0])
    target = np.array([2.4, 3.0, 1.0])
    R, t_vec = look_at_room_to_camera(cam_pos, target)
    K, dist = default_sim_intrinsics(1280, 720)

    # Person standing at (2.4, 2.5) facing the camera (nose closer to camera => z_cam < 0)
    cam_rel = np.zeros((33, 3), dtype=np.float64)
    cam_rel[0] = [0.0, -0.70, -0.18]   # nose forward toward camera (z < 0)
    cam_rel[11] = [0.18, -0.45, 0.0]   # left shoulder (right in image)
    cam_rel[12] = [-0.18, -0.45, 0.0]  # right shoulder (left in image)
    cam_rel[14] = [-0.20, -0.45, -0.25]  # right elbow reaching toward camera
    cam_rel[16] = [-0.20, -0.45, -0.50]  # right wrist reaching toward camera
    cam_rel[27] = [0.14, 0.90, 0.0]    # left ankle
    cam_rel[28] = [-0.14, 0.90, 0.0]   # right ankle
    cam_rel[29] = [0.14, 0.96, 0.05]   # left heel
    cam_rel[30] = [-0.14, 0.96, 0.05]  # right heel
    cam_rel[31] = [0.14, 0.98, -0.14]  # left toe pointing toward camera
    cam_rel[32] = [-0.14, 0.98, -0.14] # right toe pointing toward camera

    # Project feet placed at room (2.4, 2.5, 0.0) into camera pixels
    import cv2
    rvec, _ = cv2.Rodrigues(R)
    true_room_pts = (R.T @ cam_rel.T).T + np.array([2.4, 2.5, 0.98])
    proj, _ = cv2.projectPoints(true_room_pts, rvec, t_vec, K, dist)
    img_lms = [[float(x), float(y), 0.95] for x, y in proj.reshape(-1, 2)]

    room_lms, method = floor_anchor_localize(
        img_lms,
        cam_rel.tolist(),
        K.tolist(),
        dist.tolist(),
        R.tolist(),
        t_vec.tolist(),
        room_dimensions=[4.8, 3.9, 2.5],
    )
    assert method == "floor_anchor"
    # Nose and extended right wrist MUST be closer to the South camera (smaller Y) than shoulders!
    assert room_lms[0][1] < room_lms[12][1]
    assert room_lms[16][1] < room_lms[14][1] < room_lms[12][1]
    # Head MUST be above ankles (+Z up)
    assert room_lms[0][2] > room_lms[27][2] + 1.0


def test_steady_loud_sound_does_not_false_trigger_claps():
    det = ThreeClapDetector(ClapConfig(sample_rate=16000, chunk_samples=320))
    rng = np.random.default_rng(123)
    t = 0.0
    # Warm up quiet noise floor
    for _ in range(25):
        det.process_pcm(rng.normal(0.0, 0.008, size=320).astype(np.float32), t)
        t += 0.02
    # Sustained loud steady sound (e.g. TV/vacuum at RMS ~0.20) for 2 seconds:
    # At most the initial onset could count as 1 transient, never 3 claps.
    triggered = False
    for _ in range(100):
        loud = rng.normal(0.0, 0.20, size=320).astype(np.float32)
        if det.process_pcm(loud, t):
            triggered = True
        t += 0.02
    assert triggered is False
    assert det.is_inference_active(t) is False


def test_pose_estimator_has_landmarker_factory_and_runs_when_model_present():
    from pose import PoseEstimator

    model_dir = Path(__file__).resolve().parents[1] / "data" / "models"
    pe = PoseEstimator(str(model_dir))
    assert hasattr(pe, "_create_landmarker")
    if any((model_dir / f"pose_landmarker_{v}.task").exists() for v in ("lite", "full", "heavy")):
        assert pe.ensure_loaded(allow_download=False) is True
        blank = np.zeros((360, 640, 3), dtype=np.uint8)
        assert pe.detect_image(blank, camera_id="test-cam", frame_seq=1) is None
        pe.close_all()


def test_cross_body_pointing_arm_is_accepted_while_bent_resting_arm_is_rejected():
    pts, vis = _base_skeleton()
    # Right arm reaching across chest toward the left side with ~118 deg elbow bend & lower wrist visibility
    pts[12] = [2.18, 2.00, 1.42]  # R shoulder
    pts[14] = [2.10, 2.22, 1.38]  # R elbow slightly forward & inward
    pts[16] = [1.86, 2.34, 1.46]  # R wrist crossing in front of chest pointing left/up
    vis[14][2] = 0.30
    vis[16][2] = 0.27
    res = select_pointing_arm(pts, vis)
    assert res is not None
    assert res["arm"] == "right"
    assert 110.0 <= res["elbowAngleDeg"] <= 135.0
    # Aim direction should point strongly left (-X)
    assert res["direction"][0] < -0.6


def test_casual_forearm_point_with_relaxed_upper_arm_works():
    pts, vis = _base_skeleton()
    # Upper arm hangs straight down by ribs, elbow bent ~90 deg, forearm points horizontally forward (+Y)
    pts[12] = [2.18, 2.00, 1.42]  # R shoulder
    pts[14] = [2.18, 2.00, 1.14]  # R elbow straight below shoulder
    pts[16] = [2.18, 2.26, 1.16]  # R wrist pointing forward (+Y), slightly above horizontal
    res = select_pointing_arm(pts, vis)
    assert res is not None
    assert res["arm"] == "right"
    assert res["direction"][1] > 0.95
    assert abs(res["elbowAngleDeg"] - 85.6) < 2.0


def test_zero_elbow_threshold_and_short_forearm_cross_body_with_diagnostics():
    from pose import evaluate_pointing_arms

    pts, vis = _base_skeleton()
    # Sharp fold across chest (~25 deg elbow, foreshortened 0.07m forearm)
    pts[12] = [2.18, 2.00, 1.42]
    pts[14] = [2.18, 2.24, 1.38]
    pts[16] = [2.14, 2.18, 1.39]
    best, diag = evaluate_pointing_arms(
        pts,
        vis,
        min_elbow_angle_deg=0.0,
        min_forearm_pitch_deg=-35.0,
        min_visibility=0.20,
        min_forearm_length_m=0.05,
    )
    assert best is not None
    assert best["arm"] == "right"
    assert len(diag) == 2
    right_diag = next(d for d in diag if d["arm"] == "right")
    assert right_diag["accepted"] is True
    assert right_diag["forearmLengthM"] >= 0.05


def test_side_profile_perpendicular_pose_is_plausible():
    from pose import _is_plausible_human_pose

    # 1920x1080 frame, person turned 90 deg perpendicular to camera:
    # shoulders overlap in 2D (span ~10px << 4% of 1920) and far shoulder/hip are occluded.
    lms = [[0.0, 0.0, 0.05] for _ in range(33)]
    lms[0] = [940.0, 260.0, 0.85]   # nose
    lms[11] = [955.0, 350.0, 0.92]  # near (left) shoulder
    lms[12] = [964.0, 354.0, 0.18]  # far (right) shoulder occluded
    lms[13] = [950.0, 480.0, 0.88]  # near elbow
    lms[15] = [880.0, 465.0, 0.84]  # near wrist pointing forward in profile
    lms[23] = [958.0, 560.0, 0.86]  # near hip (torso_h = 210px)
    lms[24] = [966.0, 562.0, 0.22]  # far hip occluded
    lms[25] = [955.0, 740.0, 0.82]  # near knee
    lms[27] = [955.0, 910.0, 0.78]  # near ankle

    assert _is_plausible_human_pose(lms, 1920, 1080) is True

    # Seated side profile (hips cropped/occluded, only head + near arm visible)
    seated = [[0.0, 0.0, 0.05] for _ in range(33)]
    seated[0] = [940.0, 260.0, 0.88]
    seated[11] = [955.0, 350.0, 0.91]
    seated[12] = [960.0, 352.0, 0.20]
    seated[13] = [952.0, 470.0, 0.85]
    seated[15] = [870.0, 455.0, 0.80]
    assert _is_plausible_human_pose(seated, 1920, 1080) is True


def test_furniture_and_upside_down_false_positives_are_rejected():
    from pose import _is_plausible_human_pose

    # Flat horizontal ironing-board-like hallucination (shoulders & hips at same Y)
    flat = [[0.0, 0.0, 0.05] for _ in range(33)]
    flat[11] = [700.0, 620.0, 0.72]
    flat[12] = [860.0, 622.0, 0.70]
    flat[23] = [720.0, 630.0, 0.65]
    flat[24] = [850.0, 628.0, 0.62]
    assert _is_plausible_human_pose(flat, 1920, 1080) is False

    # Upside-down hallucination (hips above shoulders)
    inverted = [[0.0, 0.0, 0.05] for _ in range(33)]
    inverted[11] = [900.0, 600.0, 0.85]
    inverted[12] = [1020.0, 600.0, 0.85]
    inverted[23] = [910.0, 420.0, 0.80]
    inverted[24] = [1010.0, 420.0, 0.80]
    assert _is_plausible_human_pose(inverted, 1920, 1080) is False

    # Tiny background speck
    tiny = [[0.0, 0.0, 0.05] for _ in range(33)]
    tiny[0] = [500.0, 400.0, 0.80]
    tiny[11] = [495.0, 410.0, 0.80]
    tiny[12] = [505.0, 410.0, 0.80]
    tiny[23] = [496.0, 430.0, 0.80]
    tiny[24] = [504.0, 430.0, 0.80]
    assert _is_plausible_human_pose(tiny, 1920, 1080) is False


def test_clap_snr_and_extend_window_and_floor_bounds():
    det = ThreeClapDetector(ClapConfig(sample_rate=16000, chunk_samples=320))
    rng = np.random.default_rng(99)
    t = 0.0
    for _ in range(25):
        det.process_pcm(rng.normal(0.0, 0.008, size=320).astype(np.float32), t)
        t += 0.02

    for _ in range(3):
        det.process_pcm(rng.normal(0.0, 0.30, size=320).astype(np.float32), t)
        t += 0.02
        for _ in range(12):
            det.process_pcm(rng.normal(0.0, 0.008, size=320).astype(np.float32), t)
            t += 0.02

    st = det.status(t)
    assert st["inferenceActive"] is True
    assert st["lastTriggerSnr"] > 10.0

    # Extend window for rolling multi-point mode
    assert det.extend_window(6.0, t + 2.0) is True
    assert det.is_inference_active(t + 7.5) is True

    # floor_anchor_localize accepts adjacent-room coords (e.g., x=7.0, y=2.0 inside floor_bounds [0, 0, 9.0, 4.0, 2.5])
    import cv2

    cam_pos = np.array([4.5, 0.2, 2.1])
    target = np.array([7.0, 2.0, 1.0])
    R, t_vec = look_at_room_to_camera(cam_pos, target)
    K, dist = default_sim_intrinsics(1280, 720)
    cam_rel = np.zeros((33, 3), dtype=np.float64)
    cam_rel[0] = [0.0, -0.70, -0.15]
    cam_rel[11] = [0.18, -0.45, 0.0]
    cam_rel[12] = [-0.18, -0.45, 0.0]
    cam_rel[27] = [0.14, 0.90, 0.0]
    cam_rel[28] = [-0.14, 0.90, 0.0]
    cam_rel[29] = [0.14, 0.96, 0.05]
    cam_rel[30] = [-0.14, 0.96, 0.05]
    cam_rel[31] = [0.14, 0.98, -0.14]
    cam_rel[32] = [-0.14, 0.98, -0.14]

    rvec, _ = cv2.Rodrigues(R)
    true_room_pts = (R.T @ cam_rel.T).T + np.array([7.0, 2.0, 0.98])
    proj, _ = cv2.projectPoints(true_room_pts, rvec, t_vec, K, dist)
    img_lms = [[float(x), float(y), 0.95] for x, y in proj.reshape(-1, 2)]

    room_lms, method = floor_anchor_localize(
        img_lms,
        cam_rel.tolist(),
        K.tolist(),
        dist.tolist(),
        R.tolist(),
        t_vec.tolist(),
        floor_bounds=[0.0, 0.0, 9.0, 4.0, 2.5],
    )
    assert method == "floor_anchor"
    assert 6.3 <= room_lms[0][0] <= 7.7


def test_pose_estimator_empty_dir_status(tmp_path):
    from pose import PoseEstimator

    pe = PoseEstimator(str(tmp_path), variant="full")
    st = pe.status()
    assert st["modelVariant"] == "full"
    assert st["loaded"] is False
    assert st["modelPresent"] is False
    assert st["downloading"] is False
    assert st["error"] is None
    assert pe.ensure_loaded(allow_download=False) is False


def test_pose_estimator_preserves_model_on_shared_lib_oserror(tmp_path, monkeypatch):
    from pose import PoseEstimator

    model_file = tmp_path / "pose_landmarker_lite.task"
    model_file.write_bytes(b"valid-model-placeholder")

    pe = PoseEstimator(str(tmp_path), variant="lite")

    def _fail_missing_egl(video_mode: bool = False):
        raise OSError("libEGL.so.1: cannot open shared object file: No such file or directory")

    monkeypatch.setattr(pe, "_create_landmarker", _fail_missing_egl)
    assert pe.ensure_loaded(allow_download=True) is False
    st = pe.status()
    assert st["loaded"] is False
    assert "libEGL.so.1" in (st["error"] or "")
    assert model_file.exists()


def test_pose_unavailable_message_variants():
    from api import _pose_unavailable_message

    assert (
        _pose_unavailable_message({"error": "libEGL.so.1 missing", "modelVariant": "full"})
        == "POSE ERROR: libEGL.so.1 missing"
    )
    assert (
        _pose_unavailable_message({"error": None, "downloading": True, "modelVariant": "full"})
        == "POSE: DOWNLOADING FULL MODEL..."
    )
    assert (
        _pose_unavailable_message(
            {"error": None, "downloading": False, "loaded": False, "modelPresent": False, "modelVariant": "lite"}
        )
        == "POSE: MODEL NOT DOWNLOADED (lite)"
    )
    assert (
        _pose_unavailable_message(
            {"error": None, "downloading": False, "loaded": False, "modelPresent": True, "modelVariant": "heavy"}
        )
        == "POSE: LOADING HEAVY MODEL..."
    )
    assert (
        _pose_unavailable_message(
            {"error": None, "downloading": False, "loaded": True, "modelPresent": True, "modelVariant": "full"}
        )
        == "POSE: READY (no person detected)"
    )
