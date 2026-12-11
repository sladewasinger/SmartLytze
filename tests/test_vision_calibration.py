import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services" / "vision"))

from capture import SimState, default_sim_intrinsics, look_at_room_to_camera, render_synthetic_frame  # noqa: E402
from charuco import (  # noqa: E402
    BoardSpec,
    calibrate_intrinsics,
    detect_charuco_corners,
    solve_extrinsics_from_board,
    solve_extrinsics_from_points,
)


def test_synthetic_intrinsics_and_extrinsics_roundtrip():
    spec = BoardSpec(squares_x=7, squares_y=5, square_length_m=0.12, marker_length_m=0.09, dictionary="DICT_4X4_50")
    sim = SimState(mode="charuco_intrinsics", room_dimensions=[4.8, 3.9, 2.5], board_spec=spec)

    samples = []
    for idx in range(6):
        sim.sample_index = idx
        frame = render_synthetic_frame(sim, 1280, 720)
        det = detect_charuco_corners(frame, spec, draw_overlay=True)
        assert det["detected"], f"Sample {idx} failed ChArUco detection"
        assert det["previewJpegB64"]
        samples.append(det)

    intr = calibrate_intrinsics(samples, spec, 1280, 720)
    assert intr["rmsErrorPx"] < 2.0
    assert len(intr["cameraMatrix"]) == 3

    # Now render extrinsics view with board on North wall (Y = 3.9 - 0.005)
    sim.mode = "charuco_extrinsics"
    sim.board_top_left_room = [1.2, 3.895, 1.6]
    sim.right_dir_room = [1.0, 0.0, 0.0]
    sim.up_dir_room = [0.0, 0.0, 1.0]
    sim.sim_cam_pos = [0.45, 0.35, 2.25]

    K, dist = default_sim_intrinsics(1280, 720)
    ext_frame = render_synthetic_frame(sim, 1280, 720)
    ext = solve_extrinsics_from_board(
        ext_frame,
        spec,
        K.tolist(),
        dist.tolist(),
        sim.board_top_left_room,
        sim.right_dir_room,
        sim.up_dir_room,
        sim.room_dimensions,
    )

    assert ext["reprojectionErrorPx"] < 2.0
    pos_err = np.linalg.norm(np.array(ext["cameraPositionRoom"]) - np.array(sim.sim_cam_pos))
    assert pos_err < 0.08, f"Recovered camera position error too large: {pos_err}m"


def test_solve_extrinsics_from_four_wall_corners():
    import cv2

    room_dims = [4.8, 3.9, 2.5]
    L, W, H = room_dims
    true_cam = np.array([2.2, 0.25, 2.1], dtype=np.float64)
    R, t_vec = look_at_room_to_camera(true_cam, np.array([2.4, W, 1.2]))
    K, dist = default_sim_intrinsics(1280, 720)

    # Four corners of the North wall: [TL, TR, BR, BL]
    wall_pts_3d = np.array([[0, W, H], [L, W, H], [L, W, 0], [0, W, 0]], dtype=np.float64)
    rvec, _ = cv2.Rodrigues(R)
    proj, _ = cv2.projectPoints(wall_pts_3d, rvec, t_vec, K, dist)
    pts_2d = proj.reshape(-1, 2).tolist()

    blank = np.zeros((720, 1280, 3), dtype=np.uint8)
    res = solve_extrinsics_from_points(
        blank,
        pts_2d,
        wall_pts_3d.tolist(),
        K.tolist(),
        dist.tolist(),
        room_dims,
    )
    assert res["reprojectionErrorPx"] < 1.0
    pos_err = np.linalg.norm(np.array(res["cameraPositionRoom"]) - true_cam)
    assert pos_err < 0.03, f"4-corner camera position error too large: {pos_err}m"
    assert res["rawSnapshotJpegB64"]


def test_solve_extrinsics_from_four_nonplanar_points_and_url_security():
    import cv2
    from capture import redact_stream_credentials, validate_stream_url

    room_dims = [4.8, 3.9, 2.5]
    true_cam = np.array([2.2, 0.25, 2.1], dtype=np.float64)
    R, t_vec = look_at_room_to_camera(true_cam, np.array([2.4, 3.9, 1.2]))
    K, dist = default_sim_intrinsics(1280, 720)

    # 4 non-planar points (3 on North wall + 1 on East wall) — previously crashed OpenCV DLT
    pts_3d = np.array([[0.0, 3.9, 2.5], [4.8, 3.9, 2.5], [4.8, 3.9, 0.0], [4.8, 2.0, 0.0]], dtype=np.float64)
    rvec, _ = cv2.Rodrigues(R)
    proj, _ = cv2.projectPoints(pts_3d, rvec, t_vec, K, dist)
    blank = np.zeros((720, 1280, 3), dtype=np.uint8)
    res = solve_extrinsics_from_points(blank, proj.reshape(-1, 2).tolist(), pts_3d.tolist(), K.tolist(), dist.tolist(), room_dims)
    assert res["reprojectionErrorPx"] < 2.0

    assert validate_stream_url("rtsp", "rtsp://admin:pass@192.168.1.5:554/ch0") is None
    assert validate_stream_url("rtsp", "/etc/passwd") is not None
    assert validate_stream_url("rtsp", "-f lavfi") is not None
    assert "pass" not in redact_stream_credentials("rtsp://admin:pass@192.168.1.5:554/ch0")


def test_solve_extrinsics_from_angled_floorplan_wall_and_wireframe():
    import cv2

    true_cam = np.array([1.2, 0.5, 2.1], dtype=np.float64)
    # Angled wall segment from (3.0, 4.5) -> (6.5, 3.0)
    wall_pts_3d = np.array(
        [[3.0, 4.5, 2.5], [6.5, 3.0, 2.5], [6.5, 3.0, 0.0], [3.0, 4.5, 0.0]],
        dtype=np.float64,
    )
    wall_center = np.mean(wall_pts_3d, axis=0).tolist()
    wall_normal = [-1.5 / 3.8079, -3.5 / 3.8079, 0.0]
    R, t_vec = look_at_room_to_camera(true_cam, np.array(wall_center))
    K, dist = default_sim_intrinsics(1280, 720)

    rvec, _ = cv2.Rodrigues(R)
    proj, _ = cv2.projectPoints(wall_pts_3d, rvec, t_vec, K, dist)
    blank = np.zeros((720, 1280, 3), dtype=np.uint8)
    edges = [
        [[3.0, 4.5, 0.0], [6.5, 3.0, 0.0]],
        [[3.0, 4.5, 2.5], [6.5, 3.0, 2.5]],
        [[3.0, 4.5, 0.0], [3.0, 4.5, 2.5]],
        [[6.5, 3.0, 0.0], [6.5, 3.0, 2.5]],
    ]
    res = solve_extrinsics_from_points(
        blank,
        proj.reshape(-1, 2).tolist(),
        wall_pts_3d.tolist(),
        K.tolist(),
        dist.tolist(),
        [8.0, 5.0, 2.5],
        floor_bounds=[0.0, 0.0, 8.0, 5.0, 2.5],
        wireframe_edges=edges,
        wall_center=wall_center,
        wall_normal=wall_normal,
    )
    assert res["reprojectionErrorPx"] < 1.0
    pos_err = np.linalg.norm(np.array(res["cameraPositionRoom"]) - true_cam)
    assert pos_err < 0.05
