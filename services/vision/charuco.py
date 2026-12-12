from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

ARUCO_DICTS: dict[str, int] = {
    "DICT_4X4_50": cv2.aruco.DICT_4X4_50,
    "DICT_4X4_100": cv2.aruco.DICT_4X4_100,
    "DICT_5X5_100": cv2.aruco.DICT_5X5_100,
    "DICT_6X6_250": cv2.aruco.DICT_6X6_250,
}


@dataclass(frozen=True)
class BoardSpec:
    squares_x: int = 7
    squares_y: int = 5
    square_length_m: float = 0.12
    marker_length_m: float = 0.09
    dictionary: str = "DICT_4X4_50"


def build_charuco(spec: BoardSpec) -> tuple[cv2.aruco.CharucoBoard, cv2.aruco.CharucoDetector]:
    if spec.squares_x < 3 or spec.squares_y < 3 or spec.squares_x > 20 or spec.squares_y > 20:
        raise ValueError("Board squaresX and squaresY must be between 3 and 20")
    if spec.square_length_m <= 0 or spec.marker_length_m <= 0 or spec.marker_length_m >= spec.square_length_m:
        raise ValueError("markerLengthM must be > 0 and strictly smaller than squareLengthM")
    dict_id = ARUCO_DICTS.get(spec.dictionary, cv2.aruco.DICT_4X4_50)
    aruco_dict = cv2.aruco.getPredefinedDictionary(dict_id)
    board = cv2.aruco.CharucoBoard(
        (spec.squares_x, spec.squares_y),
        spec.square_length_m,
        spec.marker_length_m,
        aruco_dict,
    )
    det_params = cv2.aruco.DetectorParameters()
    # Allow smaller markers (e.g. laptop screen across the room on 1080p wide-angle cameras)
    det_params.minMarkerPerimeterRate = 0.012
    det_params.maxMarkerPerimeterRate = 4.0
    det_params.adaptiveThreshWinSizeMin = 3
    det_params.adaptiveThreshWinSizeMax = 53
    det_params.adaptiveThreshWinSizeStep = 6
    det_params.polygonalApproxAccuracyRate = 0.05
    det_params.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX

    charuco_params = cv2.aruco.CharucoParameters()
    charuco_params.tryRefineMarkers = True

    detector = cv2.aruco.CharucoDetector(board, charuco_params, det_params)
    return board, detector


def render_board_png(spec: BoardSpec, px_per_square: int = 160, margin_px: int = 40) -> bytes:
    board, _ = build_charuco(spec)
    w = spec.squares_x * px_per_square + margin_px * 2
    h = spec.squares_y * px_per_square + margin_px * 2
    img = board.generateImage((w, h), marginSize=margin_px, borderBits=1)
    ok, buf = cv2.imencode(".png", img)
    if not ok:
        raise RuntimeError("Failed to encode ChArUco PNG")
    return buf.tobytes()


def encode_jpeg_b64(bgr: np.ndarray, quality: int = 82) -> str:
    ok, buf = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        raise RuntimeError("Failed to encode JPEG")
    return base64.b64encode(buf.tobytes()).decode("ascii")


def detect_charuco_corners(
    bgr: np.ndarray,
    spec: BoardSpec,
    draw_overlay: bool = True,
    include_preview: bool = True,
) -> dict[str, Any]:
    board, detector = build_charuco(spec)
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY) if bgr.ndim == 3 else bgr

    # Multi-pass detection: raw grayscale, then CLAHE + gamma-darkened passes for bright screens/glare
    passes: list[np.ndarray] = [gray]
    clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))

    charuco_corners, charuco_ids, marker_corners, marker_ids = detector.detectBoard(gray)
    best_count = 0 if charuco_corners is None else int(len(charuco_corners))

    if best_count < 6:
        gamma_dark = np.clip(((gray.astype(np.float32) / 255.0) ** 1.9) * 255.0, 0, 255).astype(np.uint8)
        passes.extend([clahe.apply(gray), gamma_dark, clahe.apply(gamma_dark)])
        for alt in passes[1:]:
            cc, ci, mc, mi = detector.detectBoard(alt)
            cnt = 0 if cc is None else int(len(cc))
            if cnt > best_count:
                charuco_corners, charuco_ids, marker_corners, marker_ids = cc, ci, mc, mi
                best_count = cnt
                if best_count >= 12:
                    break

    vis = bgr.copy()
    corner_count = best_count
    marker_count = 0 if marker_corners is None else int(len(marker_corners))
    total_possible = (spec.squares_x - 1) * (spec.squares_y - 1)

    corners_list: list[list[float]] = []
    ids_list: list[int] = []
    coverage_bbox: list[float] | None = None

    if draw_overlay and marker_corners is not None and len(marker_corners) > 0:
        for idx_m, mc in enumerate(marker_corners):
            poly = np.round(np.asarray(mc).reshape(-1, 2)).astype(np.int32)
            if len(poly) >= 4:
                cv2.polylines(vis, [poly], True, (56, 189, 248), 2, cv2.LINE_AA)
                if marker_ids is not None and idx_m < len(marker_ids):
                    mid_val = int(np.asarray(marker_ids).reshape(-1)[idx_m])
                    cv2.putText(
                        vis,
                        str(mid_val),
                        tuple(poly[0]),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        0.45,
                        (56, 189, 248),
                        1,
                        cv2.LINE_AA,
                    )

    if charuco_corners is not None and charuco_ids is not None and corner_count > 0:
        pts = np.asarray(charuco_corners, dtype=np.float32).reshape(-1, 2)
        ids = np.asarray(charuco_ids).reshape(-1)
        corners_list = [[float(x), float(y)] for x, y in pts]
        ids_list = [int(i) for i in ids]
        h_img, w_img = gray.shape[:2]
        min_x, min_y = float(np.min(pts[:, 0]) / w_img), float(np.min(pts[:, 1]) / h_img)
        max_x, max_y = float(np.max(pts[:, 0]) / w_img), float(np.max(pts[:, 1]) / h_img)
        coverage_bbox = [round(min_x, 3), round(min_y, 3), round(max_x, 3), round(max_y, 3)]

        if draw_overlay:
            for (x, y), cid in zip(pts, ids):
                pt_i = (int(round(x)), int(round(y)))
                cv2.circle(vis, pt_i, 5, (34, 197, 94), -1, cv2.LINE_AA)
                cv2.putText(
                    vis,
                    str(int(cid)),
                    (pt_i[0] + 5, pt_i[1] - 4),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.4,
                    (34, 197, 94),
                    1,
                    cv2.LINE_AA,
                )

    if draw_overlay:
        h_v, w_v = vis.shape[:2]
        scale = max(0.75, w_v / 1150.0)
        thick = max(2, int(round(scale * 2)))
        label = f"ChArUco: {corner_count}/{total_possible} corners | {marker_count} markers"
        (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, scale, thick)
        cv2.rectangle(vis, (12, h_v - th - 26), (28 + tw, h_v - 8), (11, 15, 23), -1)
        cv2.putText(
            vis,
            label,
            (20, h_v - 16),
            cv2.FONT_HERSHEY_SIMPLEX,
            scale,
            (34, 197, 94) if corner_count >= 6 else (56, 189, 248),
            thick,
            cv2.LINE_AA,
        )

    preview_b64: str | None = None
    if include_preview:
        preview_img = vis
        if vis.shape[1] > 960:
            h_v, w_v = vis.shape[:2]
            preview_img = cv2.resize(vis, (960, int(round(h_v * 960.0 / w_v))), interpolation=cv2.INTER_AREA)
        preview_b64 = encode_jpeg_b64(preview_img)

    return {
        "detected": corner_count >= 6,
        "cornerCount": corner_count,
        "totalCorners": total_possible,
        "markerCount": marker_count,
        "corners2d": corners_list,
        "cornerIds": ids_list,
        "imageWidth": int(gray.shape[1]),
        "imageHeight": int(gray.shape[0]),
        "coverageBbox": coverage_bbox,
        "previewJpegB64": preview_b64,
    }


def _has_non_collinear_corners(corner_ids: list[int], squares_x: int) -> bool:
    cols_per_row = max(1, squares_x - 1)
    rows = {int(cid) // cols_per_row for cid in corner_ids}
    cols = {int(cid) % cols_per_row for cid in corner_ids}
    return len(rows) >= 2 and len(cols) >= 2


def calibrate_intrinsics(
    samples: list[dict[str, Any]],
    spec: BoardSpec,
    image_width: int,
    image_height: int,
) -> dict[str, Any]:
    if len(samples) < 3:
        raise ValueError("Need at least 3 valid ChArUco samples (15-30 recommended for production)")

    board, _ = build_charuco(spec)
    all_chessboard_corners = board.getChessboardCorners()
    max_cid = len(all_chessboard_corners)

    obj_points: list[np.ndarray] = []
    img_points: list[np.ndarray] = []
    sample_indices: list[int] = []

    for idx, sample in enumerate(samples):
        corners2d = sample.get("corners2d") or []
        corner_ids = sample.get("cornerIds") or []
        if len(corners2d) < 6 or len(corners2d) != len(corner_ids):
            continue
        if any(int(cid) < 0 or int(cid) >= max_cid for cid in corner_ids):
            continue
        if not _has_non_collinear_corners(corner_ids, spec.squares_x):
            continue
        obj = np.array([all_chessboard_corners[int(cid)] for cid in corner_ids], dtype=np.float32)
        img = np.array(corners2d, dtype=np.float32).reshape(-1, 1, 2)
        obj_points.append(obj)
        img_points.append(img)
        sample_indices.append(idx)

    if len(obj_points) < 3:
        raise ValueError("Fewer than 3 samples had >= 6 non-collinear ChArUco corners matching this board")

    try:
        rms, camera_matrix, dist_coeffs, rvecs, tvecs = cv2.calibrateCamera(
            obj_points,
            img_points,
            (image_width, image_height),
            None,
            None,
            flags=cv2.CALIB_FIX_K3,
        )
    except cv2.error as exc:
        raise ValueError(f"OpenCV camera calibration failed: {exc}") from exc

    per_sample_errors: list[dict[str, Any]] = []
    for i, orig_idx in enumerate(sample_indices):
        projected, _ = cv2.projectPoints(obj_points[i], rvecs[i], tvecs[i], camera_matrix, dist_coeffs)
        err = float(cv2.norm(img_points[i], projected, cv2.NORM_L2) / np.sqrt(len(obj_points[i])))
        per_sample_errors.append({
            "sampleIndex": orig_idx,
            "cornerCount": int(len(obj_points[i])),
            "rmsErrorPx": round(err, 4),
        })

    return {
        "rmsErrorPx": round(float(rms), 4),
        "sampleCount": len(obj_points),
        "imageWidth": int(image_width),
        "imageHeight": int(image_height),
        "cameraMatrix": [[float(v) for v in row] for row in camera_matrix],
        "distCoeffs": [float(v) for v in dist_coeffs.reshape(-1)],
        "perSampleErrors": per_sample_errors,
    }


def _monotonic_radial_limit(dist_coeffs: np.ndarray) -> float:
    """Return max normalized radius r=hypot(x,y)/z where radial distortion remains strictly monotonic."""
    d = np.asarray(dist_coeffs, dtype=np.float64).ravel()
    k1 = float(d[0]) if len(d) > 0 else 0.0
    k2 = float(d[1]) if len(d) > 1 else 0.0
    k3 = float(d[4]) if len(d) > 4 else 0.0

    rs = np.linspace(0.05, 1.4, 270)
    r2 = rs * rs
    r4 = r2 * r2
    r6 = r4 * r2
    radial = 1.0 + k1 * r2 + k2 * r4 + k3 * r6
    dradial_dr = 1.0 + 3.0 * k1 * r2 + 5.0 * k2 * r4 + 7.0 * k3 * r6
    bad = np.where((radial <= 0.15) | (dradial_dr <= 0.08))[0]
    if len(bad) == 0:
        return 1.25
    r_crit = float(rs[int(bad[0])])
    return float(max(0.35, min(1.25, r_crit * 0.92)))


def _solve_pnp_room_pose(
    bgr: np.ndarray,
    obj_pts: np.ndarray,
    img_pts: np.ndarray,
    camera_matrix: list[list[float]],
    dist_coeffs: list[float],
    room_dimensions: list[float],
    board_center: np.ndarray | None = None,
    board_normal: np.ndarray | None = None,
    floor_bounds: list[float] | None = None,
    wireframe_edges: list[list[list[float]]] | None = None,
) -> dict[str, Any]:
    K = np.array(camera_matrix, dtype=np.float64)
    dist = np.array(dist_coeffs, dtype=np.float64)
    max_valid_r = _monotonic_radial_limit(dist)

    candidates: list[tuple[np.ndarray, np.ndarray]] = []
    for flag in (cv2.SOLVEPNP_IPPE, cv2.SOLVEPNP_SQPNP, cv2.SOLVEPNP_EPNP):
        try:
            retval, rvecs, tvecs, _ = cv2.solvePnPGeneric(
                obj_pts, img_pts, K, dist, flags=flag
            )
            if retval:
                for rv, tv in zip(rvecs, tvecs):
                    try:
                        ok_ref, rv_ref, tv_ref = cv2.solvePnP(
                            obj_pts,
                            img_pts,
                            K,
                            dist,
                            rvec=rv.copy(),
                            tvec=tv.copy(),
                            useExtrinsicGuess=True,
                            flags=cv2.SOLVEPNP_ITERATIVE,
                        )
                        candidates.append((rv_ref, tv_ref) if ok_ref else (rv, tv))
                    except cv2.error:
                        candidates.append((rv, tv))
        except cv2.error:
            pass

    if len(obj_pts) >= 6:
        try:
            ok, rvec_iter, tvec_iter = cv2.solvePnP(
                obj_pts, img_pts, K, dist, flags=cv2.SOLVEPNP_ITERATIVE
            )
            if ok:
                candidates.append((rvec_iter, tvec_iter))
        except cv2.error:
            pass

    if not candidates:
        raise RuntimeError("solvePnP failed to find a valid camera pose")

    scored: list[tuple[float, np.ndarray, np.ndarray, float, np.ndarray]] = []
    L, W, H = room_dimensions
    if floor_bounds and len(floor_bounds) >= 5:
        min_x, min_y, max_x, max_y, max_h = [float(v) for v in floor_bounds[:5]]
    else:
        min_x, min_y, max_x, max_y, max_h = 0.0, 0.0, float(L), float(W), float(H)

    for rv, tv in candidates:
        R, _ = cv2.Rodrigues(rv)
        cam_pts = (R @ obj_pts.T + tv.reshape(3, 1)).T
        if np.any(cam_pts[:, 2] <= 0.05):
            continue

        cam_pos = (-R.T @ tv.reshape(3, 1)).reshape(3)
        projected, _ = cv2.projectPoints(obj_pts, rv, tv, K, dist)
        reproj = float(cv2.norm(img_pts, projected, cv2.NORM_L2) / np.sqrt(len(obj_pts)))

        outside_penalty = 0.0
        if cam_pos[2] < -0.2 or cam_pos[2] > max_h + 1.5:
            outside_penalty += 50.0
        if cam_pos[0] < min_x - 1.5 or cam_pos[0] > max_x + 1.5:
            outside_penalty += 25.0
        if cam_pos[1] < min_y - 1.5 or cam_pos[1] > max_y + 1.5:
            outside_penalty += 25.0
        # Penalize behind-the-wall mirror poses when board/wall normal is known
        if board_center is not None and board_normal is not None:
            if float(np.dot(cam_pos - board_center, board_normal)) <= 0.0:
                outside_penalty += 200.0

        scored.append((reproj + outside_penalty, R, tv.reshape(3), reproj, cam_pos))

    if not scored:
        raise RuntimeError("No solvePnP candidate satisfied positive depth in front of camera")

    scored.sort(key=lambda item: item[0])
    _, R, t_vec, reproj_err, cam_pos = scored[0]

    cam_forward_room = (R.T @ np.array([0.0, 0.0, 1.0])).reshape(3)
    cam_up_room = (R.T @ np.array([0.0, -1.0, 0.0])).reshape(3)

    vis = bgr.copy()
    rvec_best, _ = cv2.Rodrigues(R)

    edges_3d: list[tuple[np.ndarray, np.ndarray]] = []
    if wireframe_edges:
        for edge in wireframe_edges:
            if len(edge) == 2:
                edges_3d.append((np.array(edge[0], dtype=np.float64), np.array(edge[1], dtype=np.float64)))
    else:
        room_corners = np.array([
            [0, 0, 0], [L, 0, 0], [L, W, 0], [0, W, 0],
            [0, 0, H], [L, 0, H], [L, W, H], [0, W, H],
        ], dtype=np.float64)
        box_edges = [
            (0, 1), (1, 2), (2, 3), (3, 0),
            (4, 5), (5, 6), (6, 7), (7, 4),
            (0, 4), (1, 5), (2, 6), (3, 7),
        ]
        for a, b in box_edges:
            edges_3d.append((room_corners[a], room_corners[b]))

    ts = np.linspace(0.0, 1.0, 24)
    for pa, pb in edges_3d:
        seg_3d = np.array([(1.0 - t) * pa + t * pb for t in ts], dtype=np.float64)
        cam_seg = (R @ seg_3d.T + t_vec.reshape(3, 1)).T
        z_c = cam_seg[:, 2]
        # Only project points inside the valid forward FOV cone so radial distortion never folds back
        r_norm = np.hypot(cam_seg[:, 0], cam_seg[:, 1]) / np.maximum(z_c, 1e-6)
        valid_mask = (z_c > 0.35) & (r_norm < max_valid_r)
        if np.count_nonzero(valid_mask) < 2:
            continue
        valid_3d = seg_3d[valid_mask]
        proj_seg, _ = cv2.projectPoints(valid_3d, rvec_best, t_vec.reshape(3, 1), K, dist)
        pts_2d = proj_seg.reshape(-1, 2)
        h_v, w_v = vis.shape[:2]
        in_bounds = (
            (pts_2d[:, 0] > -w_v * 0.5)
            & (pts_2d[:, 0] < w_v * 1.5)
            & (pts_2d[:, 1] > -h_v * 0.5)
            & (pts_2d[:, 1] < h_v * 1.5)
        )
        # Draw each contiguous in-bounds run separately so edges never draw chords across the frame
        run: list[np.ndarray] = []
        for pt_xy, ok_pt in zip(pts_2d, in_bounds):
            if ok_pt:
                run.append(pt_xy)
            else:
                if len(run) >= 2:
                    poly = np.round(np.array(run)).astype(np.int32).reshape(-1, 1, 2)
                    cv2.polylines(vis, [poly], False, (56, 189, 248), 3, cv2.LINE_AA)
                run = []
        if len(run) >= 2:
            poly = np.round(np.array(run)).astype(np.int32).reshape(-1, 1, 2)
            cv2.polylines(vis, [poly], False, (56, 189, 248), 3, cv2.LINE_AA)

    projected_pts, _ = cv2.projectPoints(obj_pts, rvec_best, t_vec.reshape(3, 1), K, dist)
    for pt in projected_pts.reshape(-1, 2):
        cv2.circle(vis, (int(round(pt[0])), int(round(pt[1]))), 6, (34, 197, 94), -1)

    h_v, w_v = vis.shape[:2]
    scale = max(0.7, w_v / 1200.0)
    cv2.putText(
        vis,
        f"PnP err: {reproj_err:.2f}px | Cam: ({cam_pos[0]:.2f}, {cam_pos[1]:.2f}, {cam_pos[2]:.2f})m",
        (18, h_v - 18),
        cv2.FONT_HERSHEY_SIMPLEX,
        scale,
        (34, 197, 94),
        2,
        cv2.LINE_AA,
    )

    preview_img = vis
    raw_img = bgr
    if w_v > 960:
        new_h = int(round(h_v * 960.0 / w_v))
        preview_img = cv2.resize(vis, (960, new_h), interpolation=cv2.INTER_AREA)
        raw_img = cv2.resize(bgr, (960, new_h), interpolation=cv2.INTER_AREA)

    return {
        "roomToCameraR": [[float(v) for v in row] for row in R],
        "roomToCameraT": [float(v) for v in t_vec],
        "cameraPositionRoom": [round(float(v), 4) for v in cam_pos],
        "cameraForwardRoom": [round(float(v), 5) for v in cam_forward_room],
        "cameraUpRoom": [round(float(v), 5) for v in cam_up_room],
        "reprojectionErrorPx": round(reproj_err, 4),
        "cornerCount": int(len(obj_pts)),
        "previewJpegB64": encode_jpeg_b64(preview_img),
        "rawSnapshotJpegB64": encode_jpeg_b64(raw_img),
    }


def solve_extrinsics_from_points(
    bgr: np.ndarray,
    image_points_2d: list[list[float]],
    object_points_3d: list[list[float]],
    camera_matrix: list[list[float]],
    dist_coeffs: list[float],
    room_dimensions: list[float],
    floor_bounds: list[float] | None = None,
    wireframe_edges: list[list[list[float]]] | None = None,
    wall_center: list[float] | None = None,
    wall_normal: list[float] | None = None,
) -> dict[str, Any]:
    if len(image_points_2d) < 4 or len(image_points_2d) != len(object_points_3d):
        raise ValueError("Need at least 4 matching 2D image points and 3D room points")
    obj_pts = np.array(object_points_3d, dtype=np.float64)
    img_pts = np.array(image_points_2d, dtype=np.float64).reshape(-1, 1, 2)
    bc = np.array(wall_center, dtype=np.float64) if wall_center and len(wall_center) == 3 else None
    bn = np.array(wall_normal, dtype=np.float64) if wall_normal and len(wall_normal) == 3 else None
    return _solve_pnp_room_pose(
        bgr,
        obj_pts,
        img_pts,
        camera_matrix,
        dist_coeffs,
        room_dimensions,
        board_center=bc,
        board_normal=bn,
        floor_bounds=floor_bounds,
        wireframe_edges=wireframe_edges,
    )


def solve_extrinsics_from_board(
    bgr: np.ndarray,
    spec: BoardSpec,
    camera_matrix: list[list[float]],
    dist_coeffs: list[float],
    board_top_left_room: list[float],
    right_dir_room: list[float],
    up_dir_room: list[float],
    room_dimensions: list[float],
    floor_bounds: list[float] | None = None,
    wireframe_edges: list[list[list[float]]] | None = None,
) -> dict[str, Any]:
    det = detect_charuco_corners(bgr, spec, draw_overlay=False, include_preview=False)
    if det["cornerCount"] < 6 or not _has_non_collinear_corners(det["cornerIds"], spec.squares_x):
        raise ValueError(
            f"Only {det['cornerCount']} usable ChArUco corners detected; need at least 6 non-collinear corners"
        )

    board, _ = build_charuco(spec)
    chess_corners = board.getChessboardCorners()

    top_left = np.array(board_top_left_room, dtype=np.float64)
    right_raw = np.array(right_dir_room, dtype=np.float64)
    up_raw = np.array(up_dir_room, dtype=np.float64)
    r_norm = float(np.linalg.norm(right_raw))
    u_norm = float(np.linalg.norm(up_raw))
    if r_norm < 1e-6 or u_norm < 1e-6:
        raise ValueError("Board rightDirRoom and upDirRoom must be non-zero vectors")
    right_dir = right_raw / r_norm
    up_dir = up_raw / u_norm
    if abs(float(np.dot(right_dir, up_dir))) > 0.05:
        raise ValueError("Board rightDirRoom and upDirRoom must be orthogonal")

    obj_pts_room: list[np.ndarray] = []
    for cid in det["cornerIds"]:
        bx, by, _ = chess_corners[int(cid)]
        p_room = top_left + float(bx) * right_dir - float(by) * up_dir
        obj_pts_room.append(p_room)

    obj_pts = np.array(obj_pts_room, dtype=np.float64)
    img_pts = np.array(det["corners2d"], dtype=np.float64).reshape(-1, 1, 2)
    # Board normal pointing into room (facing viewer looking at right_dir x up_dir)
    board_normal = np.cross(right_dir, up_dir)
    board_center = np.mean(obj_pts, axis=0)
    return _solve_pnp_room_pose(
        bgr,
        obj_pts,
        img_pts,
        camera_matrix,
        dist_coeffs,
        room_dimensions,
        board_center=board_center,
        board_normal=board_normal,
        floor_bounds=floor_bounds,
        wireframe_edges=wireframe_edges,
    )
