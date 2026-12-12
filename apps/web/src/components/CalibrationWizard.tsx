import { useEffect, useRef, useState, type ChangeEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Camera, ChevronDown, ChevronRight, Download, Plus, RefreshCw, Sparkles, Trash2, Upload } from 'lucide-react';
import type {
  CalibrationProfile,
  CharucoBoardSpec,
  FloorConfig,
  LensProfile,
  WallCornerInsets,
  WallSegment,
  WallSegmentCalibrationRef,
} from '@smartlytze/contracts';
import {
  computeFloorBounds,
  computeWallSegmentBasis,
  computeWallSegmentBoardGeometry,
  feetToMeters,
  findRoomForPoint,
  formatDistance,
  getWallSegmentCorners3d,
  metersToFeet,
} from '@smartlytze/contracts';
import { apiUrl } from '../api';
import { NumberInput } from './NumberInput';

/**
 * Given 4 normalized [0..1] image corners and a calibrated camera (K, distCoeffs),
 * undistorts the 4 corners inside the lens's monotonic domain, interpolates straight
 * lines in undistorted camera space, and re-distorts them back into pixel space so
 * the SVG wall box curves with the lens without folding back near wide-angle rims.
 */
function buildCurvedQuadSvgPoints(
  quad: Array<[number, number]>,
  cal: CalibrationProfile | null,
): string {
  if (quad.length < 4) return '';
  if (!cal || !cal.cameraMatrix || cal.distCoeffs.length < 4) {
    return quad.map(([x, y]) => `${x * 1000},${y * 1000}`).join(' ');
  }

  const w = cal.imageWidth || 1920;
  const h = cal.imageHeight || 1080;
  const fx = cal.cameraMatrix[0][0];
  const cx = cal.cameraMatrix[0][2];
  const fy = cal.cameraMatrix[1][1];
  const cy = cal.cameraMatrix[1][2];
  if (!Number.isFinite(fx) || !Number.isFinite(fy) || Math.abs(fx) < 1e-6 || Math.abs(fy) < 1e-6) {
    return quad.map(([x, y]) => `${x * 1000},${y * 1000}`).join(' ');
  }
  const k1 = cal.distCoeffs[0] ?? 0;
  const k2 = cal.distCoeffs[1] ?? 0;
  const p1 = cal.distCoeffs[2] ?? 0;
  const p2 = cal.distCoeffs[3] ?? 0;
  const k3 = cal.distCoeffs[4] ?? 0;

  let rMax = 1.25;
  for (let r = 0.05; r <= 1.35; r += 0.01) {
    const r2 = r * r;
    const radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
    const dradial = 1 + 3 * k1 * r2 + 5 * k2 * r2 * r2 + 7 * k3 * r2 * r2 * r2;
    if (radial <= 0.15 || dradial <= 0.08) {
      rMax = Math.max(0.35, r * 0.92);
      break;
    }
  }
  const r2Max = rMax * rMax;

  const distortNorm = (x: number, y: number): [number, number] => {
    const r2 = x * x + y * y;
    const radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
    const xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
    const yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
    return [(fx * xd + cx) / w, (fy * yd + cy) / h];
  };

  const undistort = (nx: number, ny: number): { pt: [number, number]; ok: boolean } => {
    const x0 = (nx * w - cx) / fx;
    const y0 = (ny * h - cy) / fy;
    let x = x0;
    let y = y0;
    for (let i = 0; i < 20; i++) {
      let r2 = x * x + y * y;
      if (r2 > r2Max) {
        const scale = rMax / Math.sqrt(r2);
        x *= scale;
        y *= scale;
        r2 = r2Max;
      }
      const radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
      if (radial < 0.25) break;
      const dx = 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
      const dy = p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
      const nxNext = (x0 - dx) / radial;
      const nyNext = (y0 - dy) / radial;
      x = 0.5 * x + 0.5 * nxNext;
      y = 0.5 * y + 0.5 * nyNext;
    }
    const [rx, ry] = distortNorm(x, y);
    const roundTripErr = Math.hypot(rx - nx, ry - ny);
    const ok =
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      x * x + y * y <= r2Max * 1.02 &&
      roundTripErr <= 0.015;
    return { pt: [x, y], ok };
  };

  const undistCorners = quad.map(([nx, ny]) => undistort(nx, ny));
  const steps = 16;
  const out: string[] = [];

  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const ca = undistCorners[i];
    const cb = undistCorners[j];
    const qa = quad[i];
    const qb = quad[j];

    if (!ca.ok || !cb.ok) {
      out.push(`${(qa[0] * 1000).toFixed(1)},${(qa[1] * 1000).toFixed(1)}`);
      continue;
    }

    const edgePts: Array<[number, number]> = [];
    let edgeValid = true;
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const x = ca.pt[0] * (1 - t) + cb.pt[0] * t;
      const y = ca.pt[1] * (1 - t) + cb.pt[1] * t;
      if (x * x + y * y > r2Max) {
        edgeValid = false;
        break;
      }
      const [u, v] = distortNorm(x, y);
      if (!Number.isFinite(u) || !Number.isFinite(v) || u < -0.25 || u > 1.25 || v < -0.25 || v > 1.25) {
        edgeValid = false;
        break;
      }
      edgePts.push([u * 1000, v * 1000]);
    }

    if (edgeValid && edgePts.length === steps) {
      for (const [sx, sy] of edgePts) {
        out.push(`${sx.toFixed(1)},${sy.toFixed(1)}`);
      }
    } else {
      out.push(`${(qa[0] * 1000).toFixed(1)},${(qa[1] * 1000).toFixed(1)}`);
      out.push(`${((qa[0] * 0.5 + qb[0] * 0.5) * 1000).toFixed(1)},${((qa[1] * 0.5 + qb[1] * 0.5) * 1000).toFixed(1)}`);
    }
  }
  return out.join(' ');
}

interface DetectedSample {
  id: string;
  cornerCount: number;
  totalCorners: number;
  corners2d: number[][];
  cornerIds: number[];
  imageWidth: number;
  imageHeight: number;
  coverageBbox: number[] | null;
  previewJpegB64?: string;
  previewUrl?: string | null;
  imageFile?: string;
}

interface Props {
  floor: FloorConfig;
  selectedCameraId: string | null;
  calibrations: CalibrationProfile[];
  boardSpec: CharucoBoardSpec;
  onChangeBoardSpec: (spec: CharucoBoardSpec) => void;
  wallRef: WallSegmentCalibrationRef | null;
  onChangeWallRef: (ref: WallSegmentCalibrationRef) => void;
  pickingLandmark2d?: boolean;
  onTogglePickingLandmark2d?: (active: boolean) => void;
  pickedLandmark2d?: {
    x: number;
    y: number;
    label: string;
    defaultHeightM: number;
    seq: number;
  } | null;
  onChangeLandmarksPreview?: (
    items: Array<{ id: string; label: string; point3d: [number, number, number] }>,
  ) => void;
  onCalibrationsUpdated: () => void;
}

const DEFAULT_WALL_QUAD: Array<[number, number]> = [
  [0.2, 0.2],
  [0.8, 0.2],
  [0.8, 0.8],
  [0.2, 0.8],
];

const DEFAULT_WALL_INSETS: WallCornerInsets = {
  leftM: 0,
  rightM: 0,
  topM: 0,
  bottomM: 0,
};

interface LandmarkItem {
  id: string;
  label: string;
  point3d: [number, number, number];
  imageNorm2d: [number, number];
}

export function CalibrationWizard({
  floor,
  selectedCameraId,
  calibrations,
  boardSpec,
  onChangeBoardSpec,
  wallRef,
  onChangeWallRef,
  pickingLandmark2d = false,
  onTogglePickingLandmark2d,
  pickedLandmark2d = null,
  onChangeLandmarksPreview,
  onCalibrationsUpdated,
}: Props) {
  const activeCam = floor.cameras.find((c) => c.id === selectedCameraId) ?? floor.cameras[0];
  const activeCal = calibrations.find((c) => c.cameraId === activeCam?.id) ?? null;
  const effectiveCalId = activeCal?.calibrationId ?? (activeCam ? `cal-${activeCam.id}` : null);
  const physicalWalls = floor.walls.filter((w) => w.kind === 'wall');
  const activeWallRef: WallSegmentCalibrationRef = wallRef &&
    physicalWalls.some((w) => w.id === wallRef.wallId)
    ? wallRef
    : {
        wallId: physicalWalls[0]?.id ?? 'w-1',
        flipSide: false,
        horizontalFromCornerM: 0.5,
        heightAboveFloorM: 1.0,
        wallOffsetM: 0.005,
      };
  const selectedWall = physicalWalls.find((w) => w.id === activeWallRef.wallId) ?? null;

  const [samples, setSamples] = useState<DetectedSample[]>([]);
  const [sampleErrors, setSampleErrors] = useState<Record<number, number>>({});
  const [lensProfiles, setLensProfiles] = useState<LensProfile[]>([]);
  const [selectedLensProfileId, setSelectedLensProfileId] = useState<string>('');
  const [newLensName, setNewLensName] = useState('Wyze Cam v3 1080p');
  const [extMethod, setExtMethod] = useState<'corners' | 'landmarks' | 'board'>('corners');
  const [snapUrl, setSnapUrl] = useState<string | null>(null);
  const [snapError, setSnapError] = useState(false);
  const [snapSize, setSnapSize] = useState<{ w: number; h: number }>({ w: 1920, h: 1080 });
  // Normalized [0..1] coords for [Top-Left, Top-Right, Bottom-Right, Bottom-Left]
  const [wallQuad, setWallQuad] = useState<Array<[number, number]>>(DEFAULT_WALL_QUAD);
  const [wallInsetsM, setWallInsetsM] = useState<WallCornerInsets>(DEFAULT_WALL_INSETS);
  const [showInsetsPanel, setShowInsetsPanel] = useState(false);
  const [clickStepIdx, setClickStepIdx] = useState<number | null>(null);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);
  const [landmarks, setLandmarks] = useState<LandmarkItem[]>([]);
  const [clickLandmarkIdx, setClickLandmarkIdx] = useState<number | null>(null);
  const [draggingLandmarkIdx, setDraggingLandmarkIdx] = useState<number | null>(null);
  const [quickAddPresetKey, setQuickAddPresetKey] = useState<string>('');
  const [loupe, setLoupe] = useState<{
    nx: number;
    ny: number;
    boxW: number;
    boxH: number;
    label: string;
    accent: string;
  } | null>(null);
  const advanceOnPointerUpRef = useRef<'corner' | 'landmark' | null>(null);
  const lastHandledPickSeqRef = useRef<number | null>(null);
  const svgOverlayRef = useRef<SVGSVGElement | null>(null);

  const describeWall = (wall: WallSegment, idx: number, flipSide = false): string => {
    if (wall.label && wall.label.trim()) return wall.label.trim();
    const basis = computeWallSegmentBasis(wall, floor.defaultCeilingHeightM, flipSide);
    const [nx, ny] = basis.normalIntoRoom;
    let cardinal: string;
    if (Math.abs(nx) > 0.35 && Math.abs(ny) > 0.35) {
      cardinal = 'Angled Wall';
    } else if (Math.abs(ny) >= Math.abs(nx)) {
      cardinal = ny < 0 ? 'North Wall' : 'South Wall';
    } else {
      cardinal = nx < 0 ? 'East Wall' : 'West Wall';
    }
    const mx = (wall.a[0] + wall.b[0]) / 2;
    const my = (wall.a[1] + wall.b[1]) / 2;
    const room =
      findRoomForPoint([mx + nx * 0.2, my + ny * 0.2], floor.rooms) ??
      findRoomForPoint([mx - nx * 0.2, my - ny * 0.2], floor.rooms);
    return room ? `${cardinal} of ${room.name}` : `${cardinal} #${idx + 1}`;
  };

  useEffect(() => {
    if (!pickedLandmark2d || pickedLandmark2d.seq === lastHandledPickSeqRef.current) return;
    lastHandledPickSeqRef.current = pickedLandmark2d.seq;
    setExtMethod('landmarks');
    setLandmarks((prev) => {
      const count = prev.length;
      const col = count % 4;
      const row = Math.floor(count / 4);
      const nx = Math.min(0.85, 0.2 + col * 0.2);
      const ny = Math.min(0.85, 0.25 + row * 0.2);
      return [
        ...prev,
        {
          id: `lm-${pickedLandmark2d.seq}`,
          label: pickedLandmark2d.label,
          point3d: [
            pickedLandmark2d.x,
            pickedLandmark2d.y,
            Number(pickedLandmark2d.defaultHeightM.toFixed(3)),
          ],
          imageNorm2d: [nx, ny],
        },
      ];
    });
  }, [pickedLandmark2d]);

  useEffect(() => {
    onChangeLandmarksPreview?.(
      extMethod === 'landmarks'
        ? landmarks.map(({ id, label, point3d }) => ({ id, label, point3d }))
        : [],
    );
  }, [extMethod, landmarks, onChangeLandmarksPreview]);

  useEffect(() => {
    return () => {
      onChangeLandmarksPreview?.([]);
    };
  }, [onChangeLandmarksPreview]);

  const [extPreviewB64, setExtPreviewB64] = useState<string | null>(null);
  const [extPreviewUrl, setExtPreviewUrl] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; title: string } | null>(null);
  const [lastAttemptB64, setLastAttemptB64] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const wallRefState = useRef(activeWallRef);
  wallRefState.current = activeWallRef;
  const onChangeWallRefCurrent = useRef(onChangeWallRef);
  onChangeWallRefCurrent.current = onChangeWallRef;

  const loadLensProfiles = async () => {
    try {
      const res = await fetch(apiUrl('/api/lens-profiles'));
      if (res.ok) {
        const data = await res.json();
        const profiles = (data.profiles as LensProfile[]) ?? [];
        setLensProfiles(profiles);
        if (profiles.length > 0 && !profiles.some((p) => p.lensProfileId === selectedLensProfileId)) {
          setSelectedLensProfileId(profiles[0].lensProfileId);
        }
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadLensProfiles();
  }, []);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setLightboxImage(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [lightboxImage]);

  useEffect(() => {
    // Reset all per-camera calibration state cleanly on camera switch
    setSamples([]);
    setSampleErrors({});
    setSnapUrl(null);
    setSnapError(false);
    setWallQuad(DEFAULT_WALL_QUAD);
    setWallInsetsM(DEFAULT_WALL_INSETS);
    setShowInsetsPanel(false);
    setClickStepIdx(null);
    setLandmarks([]);
    setClickLandmarkIdx(null);
    setDraggingLandmarkIdx(null);
    setExtPreviewB64(null);
    setExtPreviewUrl(null);
    setLastAttemptB64(null);
    setLightboxImage(null);
    setMessage(null);
    setError(null);

    if (!effectiveCalId) return;
    let cancelled = false;

    fetch(apiUrl(`/api/calibrations/${encodeURIComponent(effectiveCalId)}/assets`))
      .then((res) => (res.ok ? res.json() : null))
      .then((assets) => {
        if (cancelled || !assets) return;
        const loadedSamples: DetectedSample[] = Array.isArray(assets.samples) ? assets.samples : [];
        setSamples(loadedSamples);

        const errMap: Record<number, number> = {};
        loadedSamples.forEach((s: DetectedSample & { rmsErrorPx?: number | null }, idx: number) => {
          if (typeof s.rmsErrorPx === 'number' && Number.isFinite(s.rmsErrorPx)) {
            errMap[idx] = s.rmsErrorPx;
          }
        });
        setSampleErrors(errMap);

        setExtPreviewUrl(assets.extrinsicsPreviewUrl ? apiUrl(assets.extrinsicsPreviewUrl) : null);
        setSnapUrl(assets.wallSnapshotUrl ? apiUrl(assets.wallSnapshotUrl) : null);
        setSnapError(false);

        if (
          Array.isArray(assets.extrinsicsMeta?.wallQuad) &&
          assets.extrinsicsMeta.wallQuad.length === 4
        ) {
          setWallQuad(assets.extrinsicsMeta.wallQuad);
        }
        if (assets.extrinsicsMeta?.wallInsets) {
          const ins = assets.extrinsicsMeta.wallInsets;
          const safeDim = (val: unknown): number =>
            typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
          const nextInsets: WallCornerInsets = {
            leftM: safeDim(ins.leftM),
            rightM: safeDim(ins.rightM),
            topM: safeDim(ins.topM),
            bottomM: safeDim(ins.bottomM),
          };
          setWallInsetsM(nextInsets);
          if (
            nextInsets.leftM > 0 ||
            nextInsets.rightM > 0 ||
            nextInsets.topM > 0 ||
            nextInsets.bottomM > 0
          ) {
            setShowInsetsPanel(true);
          }
        }
        if (Array.isArray(assets.extrinsicsMeta?.landmarks)) {
          setLandmarks(assets.extrinsicsMeta.landmarks as LandmarkItem[]);
        }
        if (
          assets.extrinsicsMeta?.wallId &&
          assets.extrinsicsMeta.wallId !== wallRefState.current.wallId
        ) {
          onChangeWallRefCurrent.current({
            ...wallRefState.current,
            wallId: assets.extrinsicsMeta.wallId,
            flipSide: Boolean(assets.extrinsicsMeta.flipSide),
          });
        }
        if (
          assets.extrinsicsMeta?.method === 'corners' ||
          assets.extrinsicsMeta?.method === 'landmarks' ||
          assets.extrinsicsMeta?.method === 'board'
        ) {
          setExtMethod(assets.extrinsicsMeta.method);
        }
      })
      .catch(() => {
        // ignore asset fetch errors
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveCalId]);

  const boardPngUrl = apiUrl(`/api/charuco/board.png?squaresX=${boardSpec.squaresX}&squaresY=${boardSpec.squaresY}&squareLengthM=${boardSpec.squareLengthM}&markerLengthM=${boardSpec.markerLengthM}&dictionary=${boardSpec.dictionary}`);

  const captureIntrinsicsSample = async () => {
    if (!activeCam) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const bounds = computeFloorBounds(
        floor.walls,
        floor.rooms,
        floor.lights,
        floor.defaultCeilingHeightM,
      );
      if (activeCam.sourceType === 'simulated') {
        await fetch(apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/sim-mode`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'charuco_intrinsics',
            sampleIndex: samples.length,
            roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
            boardSpec,
          }),
        });
      }

      const res = await fetch(apiUrl('/api/calibration/intrinsics/detect'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cameraId: activeCam.id,
          calibrationId: effectiveCalId ?? undefined,
          boardSpec,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? 'Detection failed');
      if (!data.detected) {
        setLastAttemptB64(data.previewJpegB64 ?? null);
        setError(
          `Found ${data.markerCount ?? 0} markers and ${data.cornerCount} corners (need >= 6). Lower laptop screen brightness to reduce bloom/glare, or move the screen slightly closer.`,
        );
        return;
      }
      setLastAttemptB64(null);
      setSamples((prev) => [
        ...prev,
        {
          id: data.sampleId ?? `${Date.now()}-${prev.length}`,
          cornerCount: data.cornerCount,
          totalCorners: data.totalCorners,
          corners2d: data.corners2d,
          cornerIds: data.cornerIds,
          imageWidth: data.imageWidth,
          imageHeight: data.imageHeight,
          coverageBbox: data.coverageBbox,
          previewJpegB64: data.previewJpegB64,
          previewUrl: data.previewUrl ? apiUrl(data.previewUrl) : null,
          imageFile: data.imageFile,
        },
      ]);
      setMessage(`Captured sample with ${data.cornerCount}/${data.totalCorners} ChArUco corners.`);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUploadIntrinsics = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || !activeCam || busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    let detectedCount = 0;
    const totalCount = files.length;
    try {
      for (const file of Array.from(files)) {
        const b64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
          reader.readAsDataURL(file);
        });
        const res = await fetch(apiUrl('/api/calibration/intrinsics/detect'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cameraId: activeCam.id,
            calibrationId: effectiveCalId ?? undefined,
            boardSpec,
            imageB64: b64,
          }),
        });
        const data = await res.json();
        if (res.ok && data.detected) {
          detectedCount += 1;
          setSamples((prev) => [
            ...prev,
            {
              id: data.sampleId ?? `${Date.now()}-${Math.random()}`,
              cornerCount: data.cornerCount,
              totalCorners: data.totalCorners,
              corners2d: data.corners2d,
              cornerIds: data.cornerIds,
              imageWidth: data.imageWidth,
              imageHeight: data.imageHeight,
              coverageBbox: data.coverageBbox,
              previewJpegB64: data.previewJpegB64,
              previewUrl: data.previewUrl ? apiUrl(data.previewUrl) : null,
              imageFile: data.imageFile,
            },
          ]);
        }
      }
      if (detectedCount === 0) {
        setError(`None of the ${totalCount} uploaded photo(s) had >= 6 detectable ChArUco corners.`);
      } else if (detectedCount < totalCount) {
        setMessage(`Added ${detectedCount} of ${totalCount} uploaded photo(s) (others had < 6 corners).`);
      } else {
        setMessage(`Added all ${detectedCount} uploaded photo(s).`);
      }
    } catch (err) {
      setError(`Upload failed: ${String(err)}`);
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleSolveIntrinsics = async () => {
    if (!activeCam || samples.length < 3) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(apiUrl('/api/calibration/intrinsics/solve'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          floorId: floor.floorId,
          cameraId: activeCam.id,
          boardSpec,
          imageWidth: samples[0].imageWidth,
          imageHeight: samples[0].imageHeight,
          samples: samples.map((s) => ({
            id: s.id,
            cornerCount: s.cornerCount,
            totalCorners: s.totalCorners,
            corners2d: s.corners2d,
            cornerIds: s.cornerIds,
            imageWidth: s.imageWidth,
            imageHeight: s.imageHeight,
            coverageBbox: s.coverageBbox,
            imageFile: s.imageFile,
            previewJpegB64: s.imageFile ? undefined : s.previewJpegB64,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? JSON.stringify(data.error ?? data));
      const errMap: Record<number, number> = {};
      for (const item of data.perSampleErrors ?? []) {
        errMap[item.sampleIndex] = item.rmsErrorPx;
      }
      setSampleErrors(errMap);
      onCalibrationsUpdated();
      setMessage(
        `Intrinsics solved! RMS error = ${data.profile.intrinsicsRmsErrorPx} px across ${data.profile.intrinsicsSampleCount} samples.`,
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyLensProfile = async () => {
    if (!activeCam || !selectedLensProfileId) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(apiUrl('/api/calibration/intrinsics/apply-lens-profile'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          floorId: floor.floorId,
          cameraId: activeCam.id,
          lensProfileId: selectedLensProfileId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? data.error ?? 'Failed to apply lens profile');
      onCalibrationsUpdated();
      setMessage('Applied saved lens profile! Now run Step 3 (Locate Camera) on this floor.');
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAsLensProfile = async () => {
    if (!activeCal || !newLensName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(apiUrl('/api/lens-profiles'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: newLensName.trim(),
          calibrationId: activeCal.calibrationId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? data.error ?? 'Failed to save lens profile');
      await loadLensProfiles();
      setSelectedLensProfileId(data.profile.lensProfileId);
      setMessage(`Saved reusable lens profile "${data.profile.name}".`);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const downloadLensProfileJson = (payload: Record<string, unknown>, baseName: string) => {
    const slug = baseName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'lens-profile';
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.lens-profile.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExportSelectedLensProfile = () => {
    const profile = lensProfiles.find((p) => p.lensProfileId === selectedLensProfileId);
    if (!profile) return;
    downloadLensProfileJson(profile as unknown as Record<string, unknown>, profile.name);
    setMessage(`Exported "${profile.name}". Drop it into configs/lens-profiles/ to pre-load on fresh installs.`);
  };

  const handleExportActiveCalLens = () => {
    if (!activeCal) return;
    const now = new Date().toISOString();
    const name = newLensName.trim() || `${activeCam?.name ?? 'Camera'} Lens`;
    downloadLensProfileJson(
      {
        name,
        imageWidth: activeCal.imageWidth,
        imageHeight: activeCal.imageHeight,
        cameraMatrix: activeCal.cameraMatrix,
        distCoeffs: activeCal.distCoeffs,
        distortionModel: activeCal.distortionModel,
        intrinsicsRmsErrorPx: activeCal.intrinsicsRmsErrorPx,
        intrinsicsSampleCount: activeCal.intrinsicsSampleCount,
        boardSpec: activeCal.boardSpec,
        createdAt: activeCal.createdAt ?? now,
        updatedAt: now,
      },
      name,
    );
    setMessage(`Exported active lens calibration "${name}".`);
  };

  const handleImportLensProfile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const text = await file.text();
      const raw = JSON.parse(text) as Record<string, unknown>;
      if (!raw.name || typeof raw.name !== 'string') {
        raw.name = file.name.replace(/(\.lens-profile)?\.json$/i, '') || 'Imported Lens Profile';
      }
      const res = await fetch(apiUrl('/api/lens-profiles/import'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(raw),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? data.error ?? 'Failed to import lens profile');
      await loadLensProfiles();
      setSelectedLensProfileId(data.profile.lensProfileId);
      setMessage(`Imported lens profile "${data.profile.name}". Click "Apply to Camera" to use it.`);
    } catch (err) {
      setError(`Lens profile import failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteLensProfile = async () => {
    const profile = lensProfiles.find((p) => p.lensProfileId === selectedLensProfileId);
    if (!profile) return;
    if (!window.confirm(`Delete saved lens profile "${profile.name}"?`)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(apiUrl(`/api/lens-profiles/${encodeURIComponent(profile.lensProfileId)}`), {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const nextList = lensProfiles.filter((p) => p.lensProfileId !== profile.lensProfileId);
      setLensProfiles(nextList);
      setSelectedLensProfileId(nextList[0]?.lensProfileId ?? '');
      setMessage(`Deleted lens profile "${profile.name}".`);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSolveExtrinsics = async (uploadedB64?: string) => {
    if (!activeCam || !activeCal || !selectedWall) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const bounds = computeFloorBounds(
        floor.walls,
        floor.rooms,
        floor.lights,
        floor.defaultCeilingHeightM,
      );
      const geom = computeWallSegmentBoardGeometry(
        selectedWall,
        floor.defaultCeilingHeightM,
        activeWallRef,
        boardSpec,
      );
      if (activeCam.sourceType === 'simulated' && !uploadedB64) {
        await fetch(apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/sim-mode`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'charuco_extrinsics',
            roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
            boardSpec,
            boardTopLeftRoom: geom.topLeft,
            rightDirRoom: geom.rightDir,
            upDirRoom: geom.upDir,
            simCamPos: [
              bounds.minX + 0.45,
              bounds.minY + 0.35,
              Math.min(floor.defaultCeilingHeightM - 0.25, 2.25),
            ],
          }),
        });
      }

      const res = await fetch(apiUrl('/api/calibration/extrinsics/solve-wall-board'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          floorId: floor.floorId,
          cameraId: activeCam.id,
          calibrationId: activeCal.calibrationId,
          wallRef: activeWallRef,
          boardSpec,
          imageB64: uploadedB64,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? JSON.stringify(data.error ?? data));
      setExtPreviewB64(data.previewJpegB64);
      onCalibrationsUpdated();
      setMessage(
        `Extrinsics solved! Camera at (${data.profile.extrinsics.cameraPositionRoom.join(', ')})m, PnP error ${data.profile.extrinsics.reprojectionErrorPx} px.`,
      );
      if (activeCam.sourceType === 'simulated') {
        await fetch(apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/sim-mode`), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'room_walkthrough',
            roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
          }),
        });
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleGrabWallSnapshot = () => {
    if (!activeCam) return;
    setError(null);
    setSnapError(false);
    setSnapUrl(apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/frame.jpg?overlay=none&t=${Date.now()}`));
  };

  const getPointerWithBox = (
    e: ReactPointerEvent<SVGSVGElement>,
  ): { nx: number; ny: number; boxW: number; boxH: number } | null => {
    const svg = svgOverlayRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { nx, ny, boxW: rect.width, boxH: rect.height };
  };

  const handleSvgPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    e.preventDefault();
    const p = getPointerWithBox(e);
    if (!p) return;
    const pt: [number, number] = [p.nx, p.ny];

    if (extMethod === 'landmarks') {
      if (clickLandmarkIdx !== null && landmarks[clickLandmarkIdx]) {
        const targetIdx = clickLandmarkIdx;
        setLandmarks((prev) =>
          prev.map((lm, idx) => (idx === targetIdx ? { ...lm, imageNorm2d: pt } : lm)),
        );
        setDraggingLandmarkIdx(targetIdx);
        advanceOnPointerUpRef.current = 'landmark';
        setLoupe({
          ...p,
          label: `#${targetIdx + 1} ${landmarks[targetIdx].label.slice(0, 14)}`,
          accent: '#f59e0b',
        });
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        return;
      }

      let bestIdx = -1;
      let bestDist = Infinity;
      landmarks.forEach((lm, idx) => {
        const d = Math.hypot(lm.imageNorm2d[0] - pt[0], lm.imageNorm2d[1] - pt[1]);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      });
      if (bestIdx < 0 || bestDist > 0.1) return;
      advanceOnPointerUpRef.current = null;
      setDraggingLandmarkIdx(bestIdx);
      setLandmarks((prev) =>
        prev.map((lm, idx) => (idx === bestIdx ? { ...lm, imageNorm2d: pt } : lm)),
      );
      setLoupe({
        ...p,
        label: `#${bestIdx + 1} ${landmarks[bestIdx].label.slice(0, 14)}`,
        accent: '#f59e0b',
      });
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
      return;
    }

    const cornerLabels = ['1 TL', '2 TR', '3 BR', '4 BL'];

    // If user is in sequential click-all-4 mode, place and allow fine-nudging under loupe until release
    if (clickStepIdx !== null) {
      const targetIdx = clickStepIdx;
      setWallQuad((prev) => prev.map((c, idx) => (idx === targetIdx ? pt : c)));
      setDraggingCorner(targetIdx);
      advanceOnPointerUpRef.current = 'corner';
      setLoupe({
        ...p,
        label: cornerLabels[targetIdx] ?? `#${targetIdx + 1}`,
        accent: '#38bdf8',
      });
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
      return;
    }

    // Otherwise grab the nearest handle within proximity radius so accidental taps don't teleport corners
    let bestIdx = 0;
    let bestDist = Infinity;
    wallQuad.forEach(([cx, cy], idx) => {
      const d = Math.hypot(cx - pt[0], cy - pt[1]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });
    if (bestDist > 0.12) return;
    advanceOnPointerUpRef.current = null;
    setDraggingCorner(bestIdx);
    setWallQuad((prev) => prev.map((c, idx) => (idx === bestIdx ? pt : c)));
    setLoupe({
      ...p,
      label: cornerLabels[bestIdx] ?? `#${bestIdx + 1}`,
      accent: '#38bdf8',
    });
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };

  const handleSvgPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const p = getPointerWithBox(e);
    if (!p) return;
    const pt: [number, number] = [p.nx, p.ny];

    if (extMethod === 'landmarks') {
      if (draggingLandmarkIdx !== null) {
        setLandmarks((prev) =>
          prev.map((lm, idx) => (idx === draggingLandmarkIdx ? { ...lm, imageNorm2d: pt } : lm)),
        );
        const lm = landmarks[draggingLandmarkIdx];
        setLoupe({
          ...p,
          label: lm ? `#${draggingLandmarkIdx + 1} ${lm.label.slice(0, 14)}` : `#${draggingLandmarkIdx + 1}`,
          accent: '#f59e0b',
        });
        return;
      }
      if (e.pointerType === 'mouse' && clickLandmarkIdx !== null && landmarks[clickLandmarkIdx]) {
        setLoupe({
          ...p,
          label: `#${clickLandmarkIdx + 1} ${landmarks[clickLandmarkIdx].label.slice(0, 14)}`,
          accent: '#f59e0b',
        });
      }
      return;
    }

    const cornerLabels = ['1 TL', '2 TR', '3 BR', '4 BL'];
    if (draggingCorner !== null) {
      setWallQuad((prev) => prev.map((c, idx) => (idx === draggingCorner ? pt : c)));
      setLoupe({
        ...p,
        label: cornerLabels[draggingCorner] ?? `#${draggingCorner + 1}`,
        accent: '#38bdf8',
      });
      return;
    }
    if (e.pointerType === 'mouse' && clickStepIdx !== null) {
      setLoupe({
        ...p,
        label: cornerLabels[clickStepIdx] ?? `#${clickStepIdx + 1}`,
        accent: '#38bdf8',
      });
    }
  };

  const handleSvgPointerUp = () => {
    setDraggingCorner(null);
    setDraggingLandmarkIdx(null);
    setLoupe(null);
    if (advanceOnPointerUpRef.current === 'corner') {
      setClickStepIdx((prev) => (prev === null || prev >= 3 ? null : prev + 1));
    } else if (advanceOnPointerUpRef.current === 'landmark') {
      setClickLandmarkIdx((prev) =>
        prev === null || prev + 1 >= landmarks.length ? null : prev + 1,
      );
    }
    advanceOnPointerUpRef.current = null;
  };

  const handleSvgPointerLeave = () => {
    if (draggingCorner === null && draggingLandmarkIdx === null) {
      setLoupe(null);
    }
  };

  const renderSnapshotLoupe = () => {
    if (!loupe || !snapUrl) return null;
    const L = 136;
    const Z = 3.5;
    const imgW = loupe.boxW * Z;
    const imgH = loupe.boxH * Z;
    const preferredTop = loupe.ny * loupe.boxH - L - 48;
    const nearTop = preferredTop < -24;
    const left = nearTop
      ? loupe.nx > 0.5
        ? 10
        : Math.max(10, loupe.boxW - L - 10)
      : Math.max(6, Math.min(loupe.boxW - L - 6, loupe.nx * loupe.boxW - L / 2));
    const top = nearTop ? 10 : preferredTop;

    return (
      <div
        style={{
          position: 'absolute',
          left,
          top,
          width: L,
          height: L,
          borderRadius: '50%',
          overflow: 'hidden',
          pointerEvents: 'none',
          zIndex: 30,
          background: '#070b12',
          border: `3px solid ${loupe.accent}`,
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(15, 23, 42, 0.9)',
        }}
      >
        <img
          src={snapUrl}
          alt=""
          draggable={false}
          style={{
            position: 'absolute',
            width: imgW,
            height: imgH,
            maxWidth: 'none',
            left: L / 2 - loupe.nx * imgW,
            top: L / 2 - loupe.ny * imgH,
            userSelect: 'none',
          }}
        />
        <svg
          width={L}
          height={L}
          viewBox={`0 0 ${L} ${L}`}
          style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
        >
          <line x1={0} y1={L / 2} x2={L / 2 - 8} y2={L / 2} stroke="#070b12" strokeWidth={3} />
          <line x1={L / 2 + 8} y1={L / 2} x2={L} y2={L / 2} stroke="#070b12" strokeWidth={3} />
          <line x1={L / 2} y1={0} x2={L / 2} y2={L / 2 - 8} stroke="#070b12" strokeWidth={3} />
          <line x1={L / 2} y1={L / 2 + 8} x2={L / 2} y2={L} stroke="#070b12" strokeWidth={3} />
          <line x1={0} y1={L / 2} x2={L / 2 - 8} y2={L / 2} stroke="#ffffff" strokeWidth={1.5} />
          <line x1={L / 2 + 8} y1={L / 2} x2={L} y2={L / 2} stroke="#ffffff" strokeWidth={1.5} />
          <line x1={L / 2} y1={0} x2={L / 2} y2={L / 2 - 8} stroke="#ffffff" strokeWidth={1.5} />
          <line x1={L / 2} y1={L / 2 + 8} x2={L / 2} y2={L} stroke="#ffffff" strokeWidth={1.5} />
          <circle cx={L / 2} cy={L / 2} r={8} fill="none" stroke={loupe.accent} strokeWidth={2} />
        </svg>
        <div
          style={{
            position: 'absolute',
            bottom: 6,
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '2px 7px',
            borderRadius: 999,
            background: 'rgba(7, 11, 18, 0.86)',
            color: '#f8fafc',
            fontSize: 10,
            fontWeight: 700,
            whiteSpace: 'nowrap',
          }}
        >
          {loupe.label} • 3.5×
        </div>
      </div>
    );
  };

  const handleSolveFromWallCorners = async () => {
    if (!activeCam || !activeCal || !selectedWall) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const fullW = activeCal.imageWidth || snapSize.w;
      const fullH = activeCal.imageHeight || snapSize.h;
      const imagePoints2d = wallQuad.map(([nx, ny]) => [
        Number((nx * fullW).toFixed(2)),
        Number((ny * fullH).toFixed(2)),
      ]);
      const res = await fetch(apiUrl('/api/calibration/extrinsics/solve-wall-points'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          floorId: floor.floorId,
          cameraId: activeCam.id,
          calibrationId: activeCal.calibrationId,
          wallId: activeWallRef.wallId,
          flipSide: activeWallRef.flipSide,
          imagePoints2d,
          insets: wallInsetsM,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? JSON.stringify(data.error ?? data));
      setExtPreviewB64(data.previewJpegB64);
      onCalibrationsUpdated();
      setMessage(
        `Camera located at (${data.profile.extrinsics.cameraPositionRoom.join(', ')})m (fit error ${data.profile.extrinsics.reprojectionErrorPx} px).`,
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSolveFromLandmarks = async () => {
    if (!activeCam || !activeCal || landmarks.length < 4) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const fullW = activeCal.imageWidth || snapSize.w;
      const fullH = activeCal.imageHeight || snapSize.h;
      const correspondences = landmarks.map((lm) => ({
        id: lm.id,
        label: lm.label.trim() || 'Landmark',
        point3d: lm.point3d,
        imagePoint2d: [
          Number((lm.imageNorm2d[0] * fullW).toFixed(2)),
          Number((lm.imageNorm2d[1] * fullH).toFixed(2)),
        ] as [number, number],
      }));
      const res = await fetch(apiUrl('/api/calibration/extrinsics/solve-custom-points'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          floorId: floor.floorId,
          cameraId: activeCam.id,
          calibrationId: activeCal.calibrationId,
          correspondences,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? JSON.stringify(data.error ?? data));
      setExtPreviewB64(data.previewJpegB64);
      onCalibrationsUpdated();
      setMessage(
        `Camera located from ${landmarks.length} landmarks at (${data.profile.extrinsics.cameraPositionRoom.join(', ')})m (fit error ${data.profile.extrinsics.reprojectionErrorPx} px).`,
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMarkStale = async () => {
    if (!activeCal) return;
    if (!window.confirm('Mark this camera calibration as needing recalibration?')) return;
    try {
      const res = await fetch(apiUrl(`/api/calibrations/${encodeURIComponent(activeCal.calibrationId)}/mark-stale`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Camera moved or resolution changed' }),
      });
      if (res.ok) {
        onCalibrationsUpdated();
        setMessage('Calibration marked as needing recalibration.');
      } else {
        setError(`Failed to mark calibration stale (HTTP ${res.status}).`);
      }
    } catch (err) {
      setError(`Request failed: ${String(err)}`);
    }
  };

  if (!activeCam) {
    return (
      <div className="card">
        <div className="muted">Add or select a camera first in the Cameras & Feed tab.</div>
      </div>
    );
  }

  return (
    <>
      <div className="card">
        <div className="card-title">
          <span>Step 1 — Print or Display Pattern ({activeCam.name})</span>
          <a className="btn" href={boardPngUrl} download="charuco-board.png">
            <Download size={14} /> Download PNG
          </a>
        </div>
        <div className="muted">
          Print flat on cardboard or display fullscreen on a tablet/laptop, then measure one black
          square with a ruler and enter its exact size below.
        </div>
        <div className="grid-2">
          <label className="field">
            Measured Square Width (mm)
            <NumberInput
              min={5}
              max={1000}
              decimals={3}
              value={Number((boardSpec.squareLengthM * 1000).toFixed(3))}
              onChange={(sqMm) => {
                const mkMm = Number((sqMm * 0.75).toFixed(3));
                onChangeBoardSpec({
                  ...boardSpec,
                  squareLengthM: Number((sqMm / 1000).toFixed(6)),
                  markerLengthM: Number((mkMm / 1000).toFixed(6)),
                });
              }}
            />
          </label>
          <label className="field">
            Inner Marker Width (mm)
            <NumberInput
              min={3}
              max={Math.max(4, Number((boardSpec.squareLengthM * 1000 - 1).toFixed(3)))}
              decimals={3}
              value={Number((boardSpec.markerLengthM * 1000).toFixed(3))}
              onChange={(mkMm) => {
                const maxMk = boardSpec.squareLengthM * 1000 - 0.5;
                if (mkMm >= maxMk) return;
                onChangeBoardSpec({
                  ...boardSpec,
                  markerLengthM: Number((mkMm / 1000).toFixed(6)),
                });
              }}
            />
          </label>
        </div>
        <details>
          <summary className="details-summary">Pattern Grid &amp; Dictionary (Advanced)</summary>
          <div className="grid-3" style={{ marginTop: 8 }}>
            <label className="field">
              Columns
              <NumberInput
                integer
                min={3}
                max={15}
                value={boardSpec.squaresX}
                onChange={(val) => onChangeBoardSpec({ ...boardSpec, squaresX: val })}
              />
            </label>
            <label className="field">
              Rows
              <NumberInput
                integer
                min={3}
                max={15}
                value={boardSpec.squaresY}
                onChange={(val) => onChangeBoardSpec({ ...boardSpec, squaresY: val })}
              />
            </label>
            <label className="field">
              Dictionary
              <select
                value={boardSpec.dictionary}
                onChange={(e) =>
                  onChangeBoardSpec({
                    ...boardSpec,
                    dictionary: e.target.value as CharucoBoardSpec['dictionary'],
                  })
                }
              >
                <option value="DICT_4X4_50">DICT_4X4_50</option>
                <option value="DICT_4X4_100">DICT_4X4_100</option>
                <option value="DICT_5X5_100">DICT_5X5_100</option>
                <option value="DICT_6X6_250">DICT_6X6_250</option>
              </select>
            </label>
          </div>
        </details>
        <img
          src={boardPngUrl}
          alt="Printable ChArUco Board"
          className="preview-img"
          style={{ maxHeight: 160, objectFit: 'contain', background: '#fff' }}
        />
      </div>

      <div className="card">
        <div className="card-title">
          <span>
            Step 2 — Lens Calibration
            {samples.length > 0
              ? ` (${samples.length} saved snapshots)`
              : activeCal
                ? ` (saved from ${activeCal.intrinsicsSampleCount} snapshots)`
                : ' (0 snapshots)'}
          </span>
          {activeCal && (
            <span className={`pill ${activeCal.stale ? 'warn' : 'ok'}`}>
              {activeCal.stale ? 'Needs Recalibration' : 'Lens Ready'}
            </span>
          )}
        </div>
        <div className="muted">
          Reuse a saved lens profile from an identical camera (e.g. another Wyze Cam v3), or
          capture 15+ ChArUco snapshots (minimum 3) and click Solve Lens.
        </div>

        <div className="card" style={{ background: 'var(--panel-alt)', padding: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontWeight: 600, fontSize: 12 }}>
              Saved &amp; Imported Lens Profiles (Skip ChArUco)
            </div>
            <label className={`btn ${busy ? 'disabled' : ''}`} style={{ cursor: busy ? 'not-allowed' : 'pointer', padding: '4px 9px', fontSize: 12 }}>
              <Upload size={13} /> Import JSON
              <input
                type="file"
                accept=".json,application/json"
                hidden
                disabled={busy}
                onChange={(e) => void handleImportLensProfile(e)}
              />
            </label>
          </div>
          {lensProfiles.length > 0 ? (
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <select
                value={selectedLensProfileId}
                onChange={(e) => setSelectedLensProfileId(e.target.value)}
                style={{ flex: 1, minWidth: 160 }}
              >
                {lensProfiles.map((lp) => (
                  <option key={lp.lensProfileId} value={lp.lensProfileId}>
                    {lp.name} ({lp.imageWidth}×{lp.imageHeight} • {lp.intrinsicsRmsErrorPx}px)
                  </option>
                ))}
              </select>
              <button
                className="btn primary"
                style={{ flexShrink: 0 }}
                disabled={busy || !selectedLensProfileId}
                onClick={() => void handleApplyLensProfile()}
              >
                Apply to Camera
              </button>
              <button
                className="btn"
                style={{ flexShrink: 0 }}
                title="Download lens profile JSON"
                disabled={busy || !selectedLensProfileId}
                onClick={handleExportSelectedLensProfile}
              >
                <Download size={13} /> Export JSON
              </button>
              <button
                className="btn danger"
                style={{ flexShrink: 0 }}
                title="Delete selected lens profile"
                disabled={busy || !selectedLensProfileId}
                onClick={() => void handleDeleteLensProfile()}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ) : (
            <div className="muted" style={{ fontSize: 12 }}>
              No saved lens profiles yet. Import a `.lens-profile.json` file or calibrate one camera below and save it.
            </div>
          )}
        </div>

        <div className="row">
          <button className="btn primary" disabled={busy} onClick={() => void captureIntrinsicsSample()}>
            <Sparkles size={14} /> Capture Snapshot
          </button>
          <label className={`btn ${busy ? 'disabled' : ''}`} style={{ cursor: busy ? 'not-allowed' : 'pointer' }}>
            <Upload size={14} /> Upload Photos
            <input type="file" accept="image/*" multiple hidden disabled={busy} onChange={handleUploadIntrinsics} />
          </label>
          <button
            className="btn success"
            disabled={busy || samples.length < 3}
            onClick={() => void handleSolveIntrinsics()}
          >
            Solve Lens ({samples.length}/3+ min)
          </button>
        </div>

        {lastAttemptB64 && (
          <div>
            <div className="muted" style={{ marginBottom: 4 }}>
              Last snapshot seen by detector:
            </div>
            <img
              className="preview-img"
              src={`data:image/jpeg;base64,${lastAttemptB64}`}
              alt="Last ChArUco detection attempt"
            />
          </div>
        )}

        {samples.length > 0 && (
          <div className="sample-strip">
            {samples.map((s, idx) => {
              const imgSrc = s.previewJpegB64
                ? `data:image/jpeg;base64,${s.previewJpegB64}`
                : (s.previewUrl ?? '');
              const title = `Sample #${idx + 1} (${s.cornerCount}/${s.totalCorners} corners${sampleErrors[idx] !== undefined ? ` • ${sampleErrors[idx]}px` : ''})`;
              return (
                <div key={s.id} className="sample-card">
                  {imgSrc ? (
                    <img
                      src={imgSrc}
                      alt={`Sample ${idx + 1}`}
                      title="Click to inspect full-size"
                      style={{ cursor: 'zoom-in' }}
                      onClick={() => setLightboxImage({ src: imgSrc, title })}
                    />
                  ) : (
                    <div
                      className="muted"
                      style={{ height: 74, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    >
                      No preview
                    </div>
                  )}
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span>#{idx + 1}: {s.cornerCount}c</span>
                    {sampleErrors[idx] !== undefined && <span>{sampleErrors[idx]}px</span>}
                  </div>
                  <button
                    className="btn danger"
                    style={{ padding: '2px 6px', fontSize: 11, minHeight: 26 }}
                    onClick={() => {
                      if (!window.confirm(`Remove lens snapshot #${idx + 1}?`)) return;
                      setSamples((prev) => prev.filter((item) => item.id !== s.id));
                      setSampleErrors({});
                      if (effectiveCalId) {
                        void fetch(
                          apiUrl(`/api/calibrations/${encodeURIComponent(effectiveCalId)}/samples/${encodeURIComponent(s.id)}`),
                          { method: 'DELETE' },
                        );
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {activeCal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <input
                value={newLensName}
                onChange={(e) => setNewLensName(e.target.value)}
                placeholder="Lens profile name (e.g. Wyze Cam v3)"
                style={{ flex: 1, minWidth: 160 }}
              />
              <button
                className="btn"
                style={{ flexShrink: 0 }}
                disabled={busy || !newLensName.trim()}
                onClick={() => void handleSaveAsLensProfile()}
              >
                Save Lens Profile
              </button>
              <button
                className="btn"
                style={{ flexShrink: 0 }}
                disabled={busy}
                onClick={handleExportActiveCalLens}
              >
                <Download size={13} /> Export JSON
              </button>
            </div>
            <details>
              <summary className="details-summary">Technical Lens Details (RMS {activeCal.intrinsicsRmsErrorPx}px)</summary>
              <div className="mono muted" style={{ marginTop: 6, wordBreak: 'break-all' }}>
                K = [{activeCal.cameraMatrix.map((r) => `[${r.map((v) => v.toFixed(1)).join(', ')}]`).join(', ')}]
              </div>
            </details>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <span>Step 3 — Locate Camera in Room</span>
          {activeCal && (
            <button className="btn" onClick={() => void handleMarkStale()}>
              <RefreshCw size={13} /> Reset
            </button>
          )}
        </div>

        <div className="segmented">
          <button
            type="button"
            className={`seg-btn ${extMethod === 'corners' ? 'active' : ''}`}
            onClick={() => {
              setClickLandmarkIdx(null);
              setExtMethod('corners');
            }}
          >
            Wall Rectangle (4 Corners)
          </button>
          <button
            type="button"
            className={`seg-btn ${extMethod === 'landmarks' ? 'active' : ''}`}
            onClick={() => {
              setClickStepIdx(null);
              setExtMethod('landmarks');
            }}
          >
            3D Landmarks (4+)
          </button>
          <button
            type="button"
            className={`seg-btn ${extMethod === 'board' ? 'active' : ''}`}
            onClick={() => {
              setClickStepIdx(null);
              setClickLandmarkIdx(null);
              setExtMethod('board');
            }}
          >
            ChArUco Board
          </button>
        </div>

        {extMethod !== 'landmarks' && (
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <label className="field" style={{ flex: 1, minWidth: 180 }}>
              Calibration Wall (or click any wall in the 2D Blueprint)
              <select
                value={activeWallRef.wallId}
                onChange={(e) =>
                  onChangeWallRef({
                    ...activeWallRef,
                    wallId: e.target.value,
                  })
                }
              >
                {physicalWalls.length === 0 && <option value="">No walls on floorplan yet</option>}
                {physicalWalls.map((w, idx) => {
                  const len = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
                  const flip = activeWallRef.wallId === w.id ? activeWallRef.flipSide : false;
                  const wallLabel = describeWall(w, idx, flip);
                  return (
                    <option key={w.id} value={w.id}>
                      {wallLabel} ({formatDistance(len, floor.units)})
                    </option>
                  );
                })}
              </select>
            </label>
            <button
              type="button"
              className="btn"
              style={{ flexShrink: 0 }}
              disabled={!selectedWall}
              onClick={() =>
                onChangeWallRef({
                  ...activeWallRef,
                  flipSide: !activeWallRef.flipSide,
                })
              }
              title="Flip which side of the wall faces the camera (green arrow on 2D Blueprint)"
            >
              Flip Side {activeWallRef.flipSide ? '(B→A)' : '(A→B)'}
            </button>
          </div>
        )}

        {extMethod === 'corners' ? (() => {
          const toDispLen = (m: number): number => (floor.units === 'ft' ? metersToFeet(m) : m);
          const fromDispLen = (v: number): number => (floor.units === 'ft' ? feetToMeters(v) : v);
          const hasAnyInset =
            wallInsetsM.leftM > 0 ||
            wallInsetsM.rightM > 0 ||
            wallInsetsM.topM > 0 ||
            wallInsetsM.bottomM > 0;
          const hasNearEdgeCorner = wallQuad.some(
            ([nx, ny]) => nx < 0.05 || nx > 0.95 || ny < 0.05 || ny > 0.95,
          );
          const wallLenM = selectedWall
            ? Math.hypot(selectedWall.b[0] - selectedWall.a[0], selectedWall.b[1] - selectedWall.a[1])
            : 0;
          const wallHeightM = selectedWall?.heightM ?? floor.defaultCeilingHeightM;
          const targetW = Math.max(0, wallLenM - wallInsetsM.leftM - wallInsetsM.rightM);
          const targetH = Math.max(0, wallHeightM - wallInsetsM.topM - wallInsetsM.bottomM);
          const insetValid =
            !selectedWall ||
            (wallInsetsM.leftM + wallInsetsM.rightM < wallLenM - 1e-3 &&
              wallInsetsM.topM + wallInsetsM.bottomM < wallHeightM - 1e-3);

          return (
            <>
              <div className="muted">
                Click a wall directly on the <b>2D Blueprint</b> (or pick it above), grab a snapshot,
                then drag dots <b>1–4</b> onto that wall&apos;s {hasAnyInset ? 'inset ' : ''}
                <b>1: Top-Left</b>, <b>2: Top-Right</b>, <b>3: Bottom-Right</b>, and{' '}
                <b>4: Bottom-Left</b> corners (a zoomed magnifying loupe pops up as you drag).
              </div>

              <div className="row">
                <button className="btn" onClick={handleGrabWallSnapshot}>
                  <Camera size={14} /> {snapUrl ? 'Refresh Snapshot' : 'Grab Snapshot'}
                </button>
                <button
                  className={`btn ${clickStepIdx !== null ? 'primary' : ''}`}
                  disabled={!snapUrl}
                  onClick={() => setClickStepIdx(clickStepIdx !== null ? null : 0)}
                >
                  {clickStepIdx !== null
                    ? `Click corner #${clickStepIdx + 1} (${['Top-Left', 'Top-Right', 'Bottom-Right', 'Bottom-Left'][clickStepIdx]})`
                    : 'Click 1→4 in Order'}
                </button>
                <button
                  className="btn primary"
                  disabled={busy || !activeCal || !snapUrl || snapError || !insetValid}
                  onClick={() => void handleSolveFromWallCorners()}
                >
                  Locate Camera from 4 Corners
                </button>
              </div>

              <div
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '8px 10px',
                  background: 'rgba(15, 23, 42, 0.35)',
                }}
              >
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => setShowInsetsPanel((v) => !v)}
                  >
                    {showInsetsPanel ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    Wall Margin Insets (Window / Partial Wall / Blocked Corner)
                    {hasAnyInset && (
                      <span
                        className="pill ok"
                        style={{ marginLeft: 6, padding: '1px 6px', fontSize: 11 }}
                      >
                        Active
                      </span>
                    )}
                  </button>
                  {hasAnyInset && (
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: '4px 8px', fontSize: 12 }}
                      onClick={() => setWallInsetsM(DEFAULT_WALL_INSETS)}
                    >
                      Reset to Full Wall
                    </button>
                  )}
                </div>

                {showInsetsPanel && (
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="muted" style={{ fontSize: 12, lineHeight: 1.45 }}>
                      <b>Window / Blocked Corner Trick:</b> Don&apos;t guess corners hidden behind
                      furniture or cut off by the camera edge. Measure how far a clearly visible
                      rectangle on that wall (such as a <b>window frame</b>, doorway, or visible wall
                      section) sits from each true wall edge — <b>Left</b>, <b>Right</b>,{' '}
                      <b>Top (ceiling)</b>, and <b>Bottom (floor)</b> — enter those offsets below,
                      then place dots <b>1–4</b> on the 4 corners of that window or partial wall.
                    </div>
                    <div className="grid-4" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
                      <label className="field">
                        Left Inset ({floor.units})
                        <NumberInput
                          min={0}
                          max={30}
                          decimals={3}
                          value={toDispLen(wallInsetsM.leftM)}
                          onChange={(v) =>
                            setWallInsetsM((prev) => ({
                              ...prev,
                              leftM: Math.max(0, fromDispLen(v)),
                            }))
                          }
                        />
                      </label>
                      <label className="field">
                        Right Inset ({floor.units})
                        <NumberInput
                          min={0}
                          max={30}
                          decimals={3}
                          value={toDispLen(wallInsetsM.rightM)}
                          onChange={(v) =>
                            setWallInsetsM((prev) => ({
                              ...prev,
                              rightM: Math.max(0, fromDispLen(v)),
                            }))
                          }
                        />
                      </label>
                      <label className="field">
                        Top Inset ({floor.units})
                        <NumberInput
                          min={0}
                          max={15}
                          decimals={3}
                          value={toDispLen(wallInsetsM.topM)}
                          onChange={(v) =>
                            setWallInsetsM((prev) => ({
                              ...prev,
                              topM: Math.max(0, fromDispLen(v)),
                            }))
                          }
                        />
                      </label>
                      <label className="field">
                        Bottom Inset ({floor.units})
                        <NumberInput
                          min={0}
                          max={15}
                          decimals={3}
                          value={toDispLen(wallInsetsM.bottomM)}
                          onChange={(v) =>
                            setWallInsetsM((prev) => ({
                              ...prev,
                              bottomM: Math.max(0, fromDispLen(v)),
                            }))
                          }
                        />
                      </label>
                    </div>
                    {selectedWall && (
                      <div className="mono" style={{ fontSize: 12 }}>
                        {insetValid
                          ? `Target rectangle: ${formatDistance(targetW, floor.units)} wide × ${formatDistance(targetH, floor.units)} high`
                          : 'Insets exceed wall dimensions — reduce insets so width and height remain positive.'}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {snapError && (
                <div className="pill err">Could not load camera snapshot — check that the camera stream is online and click Refresh Snapshot.</div>
              )}

              {snapUrl && !snapError && (
                <div
                  style={{
                    position: 'relative',
                    width: '100%',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                  }}
                >
                  <div
                    onDragStart={(e) => e.preventDefault()}
                    style={{
                      position: 'relative',
                      width: '100%',
                      borderRadius: 8,
                      overflow: 'hidden',
                      border: '1px solid var(--border)',
                      touchAction: 'none',
                      userSelect: 'none',
                      WebkitUserSelect: 'none',
                    }}
                  >
                    <img
                      src={snapUrl}
                      alt="Room wall snapshot"
                      onDragStart={(e) => e.preventDefault()}
                      style={{
                        width: '100%',
                        display: 'block',
                        userSelect: 'none',
                        WebkitUserSelect: 'none',
                        pointerEvents: 'none',
                      }}
                      draggable={false}
                      onError={() => setSnapError(true)}
                      onLoad={(e) => {
                        setSnapError(false);
                        const img = e.currentTarget;
                        if (img.naturalWidth > 0) {
                          setSnapSize({ w: img.naturalWidth, h: img.naturalHeight });
                        }
                      }}
                    />
                    <svg
                      ref={svgOverlayRef}
                      viewBox="0 0 1000 1000"
                      preserveAspectRatio="none"
                      onDragStart={(e) => e.preventDefault()}
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                        cursor: clickStepIdx !== null ? 'crosshair' : 'grab',
                        userSelect: 'none',
                        WebkitUserSelect: 'none',
                      }}
                      onPointerDown={handleSvgPointerDown}
                      onPointerMove={handleSvgPointerMove}
                      onPointerUp={handleSvgPointerUp}
                      onPointerCancel={handleSvgPointerUp}
                      onPointerLeave={handleSvgPointerLeave}
                    >
                      <polygon
                        points={buildCurvedQuadSvgPoints(wallQuad, activeCal)}
                        fill="rgba(56, 189, 248, 0.16)"
                        stroke="#38bdf8"
                        strokeWidth="4"
                      />
                      {wallQuad.map(([x, y], idx) => {
                        const labels = ['1 TL', '2 TR', '3 BR', '4 BL'];
                        const isNext = clickStepIdx === idx;
                        return (
                          <g key={idx}>
                            <circle
                              cx={x * 1000}
                              cy={y * 1000}
                              r={isNext ? 22 : 17}
                              fill={isNext ? '#22c55e' : '#0284c7'}
                              stroke="#ffffff"
                              strokeWidth="3"
                            />
                            <text
                              x={x * 1000}
                              y={y * 1000 - 24}
                              textAnchor="middle"
                              fill="#ffffff"
                              fontSize="26"
                              fontWeight="700"
                              stroke="#0b0f17"
                              strokeWidth="6"
                              paintOrder="stroke"
                              style={{ pointerEvents: 'none', userSelect: 'none', WebkitUserSelect: 'none' }}
                            >
                              {labels[idx]}
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  </div>
                  {renderSnapshotLoupe()}
                </div>
              )}

              {hasNearEdgeCorner && (
                <div
                  style={{
                    display: 'block',
                    borderRadius: 8,
                    padding: '8px 12px',
                    fontSize: 12,
                    lineHeight: 1.45,
                    background: 'rgba(245, 158, 11, 0.16)',
                    border: '1px solid rgba(245, 158, 11, 0.45)',
                    color: '#fcd34d',
                  }}
                >
                  One or more corners are very close to the camera edge where lens distortion is
                  strongest or cropped. For better accuracy, add Wall Margin Insets above or switch
                  to the <b>3D Landmarks (4+)</b> tab.
                </div>
              )}
            </>
          );
        })() : extMethod === 'landmarks' ? (() => {
          const toDispLen = (m: number): number => (floor.units === 'ft' ? metersToFeet(m) : m);
          const fromDispLen = (v: number): number => (floor.units === 'ft' ? feetToMeters(v) : v);
          const presetOptions: Array<{ key: string; label: string; point3d: [number, number, number] }> = [];
          floor.lights.forEach((light) => {
            presetOptions.push({
              key: `light:${light.id}`,
              label: `Light: ${light.name} (${formatDistance(light.center[0], floor.units)}, ${formatDistance(light.center[1], floor.units)}, ${formatDistance(light.center[2], floor.units)})`,
              point3d: [
                Number(light.center[0].toFixed(3)),
                Number(light.center[1].toFixed(3)),
                Number(light.center[2].toFixed(3)),
              ],
            });
          });
          physicalWalls.forEach((wall, idx) => {
            const wallName = describeWall(wall, idx, false);
            const [tl, tr, br, bl] = getWallSegmentCorners3d(wall, floor.defaultCeilingHeightM, false);
            presetOptions.push(
              { key: `wall:${wall.id}:tl`, label: `${wallName} • A Top`, point3d: tl },
              { key: `wall:${wall.id}:tr`, label: `${wallName} • B Top`, point3d: tr },
              { key: `wall:${wall.id}:bl`, label: `${wallName} • A Floor`, point3d: bl },
              { key: `wall:${wall.id}:br`, label: `${wallName} • B Floor`, point3d: br },
            );
          });

          const addLandmark = (label: string, point3d: [number, number, number]) => {
            const count = landmarks.length;
            const col = count % 4;
            const row = Math.floor(count / 4);
            const nx = Math.min(0.85, 0.2 + col * 0.2);
            const ny = Math.min(0.85, 0.25 + row * 0.2);
            const id = `lm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            setLandmarks((prev) => [
              ...prev,
              { id, label, point3d, imageNorm2d: [nx, ny] },
            ]);
          };

          return (
            <>
              <div className="muted">
                You don&apos;t need lights or full wall corners in view — any <b>4 or more</b>{' '}
                visible rigid spots whose 3D location you know (wall corner, doorway top, window
                frame corner, wall outlet, or furniture corner at varied heights) work great. Pick
                points on the <b>2D Blueprint</b> or list below, then drag each numbered pin onto
                the snapshot under the magnifying loupe.
              </div>

              <div className="row" style={{ flexWrap: 'wrap' }}>
                <button className="btn" onClick={handleGrabWallSnapshot}>
                  <Camera size={14} /> {snapUrl ? 'Refresh Snapshot' : 'Grab Snapshot'}
                </button>
                <button
                  type="button"
                  className={`btn ${clickLandmarkIdx !== null ? 'primary' : ''}`}
                  disabled={!snapUrl || landmarks.length === 0}
                  onClick={() =>
                    setClickLandmarkIdx(clickLandmarkIdx !== null ? null : 0)
                  }
                >
                  {clickLandmarkIdx !== null && landmarks[clickLandmarkIdx]
                    ? `Click #${clickLandmarkIdx + 1}: ${landmarks[clickLandmarkIdx].label}`
                    : `Click 1→${landmarks.length || 'N'} in Order`}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy || !activeCal || !snapUrl || snapError || landmarks.length < 4}
                  onClick={() => void handleSolveFromLandmarks()}
                >
                  Locate Camera from {landmarks.length} Landmarks
                </button>
              </div>

              <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn ${pickingLandmark2d ? 'primary' : ''}`}
                  onClick={() => onTogglePickingLandmark2d?.(!pickingLandmark2d)}
                >
                  {pickingLandmark2d
                    ? 'Click on 2D Blueprint... (Cancel)'
                    : 'Pick Point on 2D Blueprint'}
                </button>
                <select
                  value={quickAddPresetKey}
                  onChange={(e) => setQuickAddPresetKey(e.target.value)}
                  style={{ flex: 1, minWidth: 180 }}
                >
                  <option value="">Quick-pick floorplan point (Light or Wall Corner)...</option>
                  {presetOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn"
                  disabled={!quickAddPresetKey}
                  onClick={() => {
                    const picked = presetOptions.find((o) => o.key === quickAddPresetKey);
                    if (!picked) return;
                    addLandmark(picked.label.split(' (')[0], picked.point3d);
                  }}
                >
                  <Plus size={14} /> Add Picked
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    addLandmark(`Point ${landmarks.length + 1}`, [
                      1.0,
                      1.0,
                      Number((floor.defaultCeilingHeightM * 0.5).toFixed(3)),
                    ])
                  }
                >
                  <Plus size={14} /> Custom 3D Point
                </button>
              </div>

              {snapError && (
                <div className="pill err">Could not load camera snapshot — check that the camera stream is online and click Refresh Snapshot.</div>
              )}

              {snapUrl && !snapError && (
                <div
                  style={{
                    position: 'relative',
                    width: '100%',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                  }}
                >
                  <div
                    onDragStart={(e) => e.preventDefault()}
                    style={{
                      position: 'relative',
                      width: '100%',
                      borderRadius: 8,
                      overflow: 'hidden',
                      border: '1px solid var(--border)',
                      touchAction: 'none',
                      userSelect: 'none',
                      WebkitUserSelect: 'none',
                    }}
                  >
                    <img
                      src={snapUrl}
                      alt="Room landmark snapshot"
                      onDragStart={(e) => e.preventDefault()}
                      style={{
                        width: '100%',
                        display: 'block',
                        userSelect: 'none',
                        WebkitUserSelect: 'none',
                        pointerEvents: 'none',
                      }}
                      draggable={false}
                      onError={() => setSnapError(true)}
                      onLoad={(e) => {
                        setSnapError(false);
                        const img = e.currentTarget;
                        if (img.naturalWidth > 0) {
                          setSnapSize({ w: img.naturalWidth, h: img.naturalHeight });
                        }
                      }}
                    />
                    <svg
                      ref={svgOverlayRef}
                      viewBox="0 0 1000 1000"
                      preserveAspectRatio="none"
                      onDragStart={(e) => e.preventDefault()}
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                        cursor: clickLandmarkIdx !== null ? 'crosshair' : 'grab',
                        userSelect: 'none',
                        WebkitUserSelect: 'none',
                      }}
                      onPointerDown={handleSvgPointerDown}
                      onPointerMove={handleSvgPointerMove}
                      onPointerUp={handleSvgPointerUp}
                      onPointerCancel={handleSvgPointerUp}
                      onPointerLeave={handleSvgPointerLeave}
                    >
                      {landmarks.map((lm, idx) => {
                        const isNext = clickLandmarkIdx === idx;
                        return (
                          <g key={lm.id}>
                            <circle
                              cx={lm.imageNorm2d[0] * 1000}
                              cy={lm.imageNorm2d[1] * 1000}
                              r={isNext ? 22 : 17}
                              fill={isNext ? '#22c55e' : '#f59e0b'}
                              stroke="#ffffff"
                              strokeWidth="3"
                            />
                            <text
                              x={lm.imageNorm2d[0] * 1000}
                              y={lm.imageNorm2d[1] * 1000 - 22}
                              textAnchor="middle"
                              fill="#ffffff"
                              fontSize="24"
                              fontWeight="700"
                              stroke="#0b0f17"
                              strokeWidth="6"
                              paintOrder="stroke"
                              style={{ pointerEvents: 'none', userSelect: 'none', WebkitUserSelect: 'none' }}
                            >
                              {idx + 1}: {lm.label.slice(0, 18)}
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  </div>
                  {renderSnapshotLoupe()}
                </div>
              )}

              {landmarks.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {landmarks.map((lm, idx) => (
                    <div
                      key={lm.id}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '6px 8px',
                        borderRadius: 8,
                        border: '1px solid var(--border)',
                        background: 'rgba(15, 23, 42, 0.35)',
                      }}
                    >
                      <div className="row" style={{ alignItems: 'center', gap: 6 }}>
                        <span className="mono" style={{ fontWeight: 700, color: '#fbbf24' }}>
                          #{idx + 1}
                        </span>
                        <input
                          type="text"
                          value={lm.label}
                          style={{ flex: 1 }}
                          onChange={(e) =>
                            setLandmarks((prev) =>
                              prev.map((item, j) =>
                                j === idx ? { ...item, label: e.target.value } : item,
                              ),
                            )
                          }
                          aria-label={`Landmark ${idx + 1} label`}
                        />
                        <button
                          type="button"
                          className="btn"
                          style={{ padding: '4px 6px' }}
                          title="Remove landmark"
                          onClick={() => {
                            setClickLandmarkIdx(null);
                            setLandmarks((prev) => prev.filter((_, j) => j !== idx));
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr)) auto',
                          gap: 6,
                          alignItems: 'end',
                        }}
                      >
                        {(['X', 'Y', 'Z'] as const).map((axis, axisIdx) => (
                          <label key={axis} className="field" style={{ gap: 2, fontSize: 11 }}>
                            <span>
                              {axis} ({floor.units})
                            </span>
                            <NumberInput
                              min={-50}
                              max={50}
                              decimals={3}
                              value={toDispLen(lm.point3d[axisIdx])}
                              onChange={(v) =>
                                setLandmarks((prev) =>
                                  prev.map((item, j) => {
                                    if (j !== idx) return item;
                                    const nextPt: [number, number, number] = [...item.point3d];
                                    nextPt[axisIdx] = Number(fromDispLen(v).toFixed(4));
                                    return { ...item, point3d: nextPt };
                                  }),
                                )
                              }
                            />
                          </label>
                        ))}
                        <div className="row" style={{ gap: 4 }}>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '4px 7px', fontSize: 11 }}
                            title="Set height Z to floor (0)"
                            onClick={() =>
                              setLandmarks((prev) =>
                                prev.map((item, j) =>
                                  j === idx
                                    ? {
                                        ...item,
                                        point3d: [item.point3d[0], item.point3d[1], 0],
                                      }
                                    : item,
                                ),
                              )
                            }
                          >
                            Floor
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '4px 7px', fontSize: 11 }}
                            title="Set height Z to ceiling height"
                            onClick={() =>
                              setLandmarks((prev) =>
                                prev.map((item, j) =>
                                  j === idx
                                    ? {
                                        ...item,
                                        point3d: [
                                          item.point3d[0],
                                          item.point3d[1],
                                          Number(floor.defaultCeilingHeightM.toFixed(3)),
                                        ],
                                      }
                                    : item,
                                ),
                              )
                            }
                          >
                            Ceil
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          );
        })() : (
          <>
            <div className="muted">
              Place the pattern flat against a wall—or closer to the camera on a table/stand parallel
              to that wall—enter its distances from the wall, left corner, and floor (shown as a red
              box in 3D), then click Locate Camera.
            </div>

            <div className="grid-3">
              <label className="field">
                Horizontal from Left Corner (m)
                <NumberInput
                  min={0}
                  max={20}
                  decimals={3}
                  value={activeWallRef.horizontalFromCornerM}
                  onChange={(val) =>
                    onChangeWallRef({ ...activeWallRef, horizontalFromCornerM: val })
                  }
                />
              </label>
              <label className="field">
                Height Above Floor (m)
                <NumberInput
                  min={0}
                  max={10}
                  decimals={3}
                  value={activeWallRef.heightAboveFloorM}
                  onChange={(val) =>
                    onChangeWallRef({ ...activeWallRef, heightAboveFloorM: val })
                  }
                />
              </label>
              <label className="field">
                Distance Out From Wall (m)
                <NumberInput
                  min={0}
                  max={20}
                  decimals={4}
                  value={activeWallRef.wallOffsetM}
                  onChange={(m) =>
                    onChangeWallRef({
                      ...activeWallRef,
                      wallOffsetM: Number(m.toFixed(4)),
                    })
                  }
                />
              </label>
            </div>

            <div className="row">
              <button
                className="btn primary"
                disabled={busy || !activeCal}
                onClick={() => void handleSolveExtrinsics()}
              >
                Locate Camera from Feed
              </button>
              <label
                className={`btn ${!activeCal || busy ? 'disabled' : ''}`}
                style={{ cursor: activeCal && !busy ? 'pointer' : 'not-allowed' }}
              >
                <Upload size={14} /> Upload Wall Snapshot
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  disabled={!activeCal || busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => void handleSolveExtrinsics(String(reader.result));
                    reader.onerror = () => setError(`Failed to read ${file.name}`);
                    reader.readAsDataURL(file);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          </>
        )}

        {(extPreviewB64 || extPreviewUrl) && (
          <div>
            <div className="muted" style={{ marginBottom: 4 }}>
              Saved Room Wireframe Verification (click to enlarge):
            </div>
            <img
              className="preview-img"
              style={{ cursor: 'zoom-in' }}
              src={extPreviewB64 ? `data:image/jpeg;base64,${extPreviewB64}` : (extPreviewUrl ?? '')}
              alt="Extrinsics room projection verification"
              onClick={() =>
                setLightboxImage({
                  src: extPreviewB64
                    ? `data:image/jpeg;base64,${extPreviewB64}`
                    : (extPreviewUrl ?? ''),
                  title: 'Room Wireframe Verification',
                })
              }
            />
          </div>
        )}

        {activeCal?.extrinsics && (
          <div className="mono" style={{ fontSize: 12 }}>
            Camera Pose: ({activeCal.extrinsics.cameraPositionRoom.join(', ')}) m • Error:{' '}
            {activeCal.extrinsics.reprojectionErrorPx} px
          </div>
        )}
      </div>

      {message && <div className="pill ok">{message}</div>}
      {error && <div className="pill err">{error}</div>}

      {lightboxImage && (
        <div
          onClick={() => setLightboxImage(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 100,
            background: 'rgba(5, 8, 15, 0.86)',
            backdropFilter: 'blur(4px)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
            gap: 10,
            cursor: 'zoom-out',
          }}
        >
          <div style={{ color: '#e5e7eb', fontSize: 14, fontWeight: 600 }}>
            {lightboxImage.title} — click anywhere to close
          </div>
          <img
            src={lightboxImage.src}
            alt={lightboxImage.title}
            style={{
              maxWidth: '94vw',
              maxHeight: '84vh',
              borderRadius: 10,
              border: '1px solid var(--border)',
              boxShadow: '0 20px 50px rgba(0, 0, 0, 0.6)',
            }}
          />
        </div>
      )}
    </>
  );
}
