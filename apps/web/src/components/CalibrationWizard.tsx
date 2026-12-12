import { useEffect, useRef, useState, type ChangeEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Camera, Download, RefreshCw, Sparkles, Trash2, Upload } from 'lucide-react';
import type {
  CalibrationProfile,
  CharucoBoardSpec,
  FloorConfig,
  LensProfile,
  WallSegmentCalibrationRef,
} from '@smartlytze/contracts';
import {
  computeFloorBounds,
  computeWallSegmentBasis,
  computeWallSegmentBoardGeometry,
  findRoomForPoint,
  formatDistance,
} from '@smartlytze/contracts';
import { apiUrl } from '../api';
import { NumberInput } from './NumberInput';

/**
 * Given 4 normalized [0..1] image corners and a calibrated camera (K, distCoeffs),
 * undistorts the 4 corners, interpolates straight lines in undistorted camera space,
 * and re-distorts them back into pixel space so the SVG wall box curves with the lens.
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

  const undistort = (nx: number, ny: number): [number, number] => {
    const x0 = (nx * w - cx) / fx;
    const y0 = (ny * h - cy) / fy;
    let x = x0;
    let y = y0;
    for (let i = 0; i < 15; i++) {
      const r2 = Math.min(x * x + y * y, 2.5);
      const radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
      if (radial < 0.25) break;
      const dx = 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
      const dy = p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
      const nxNext = (x0 - dx) / radial;
      const nyNext = (y0 - dy) / radial;
      x = 0.5 * x + 0.5 * nxNext;
      y = 0.5 * y + 0.5 * nyNext;
    }
    return [x, y];
  };

  const distortToSvg = (x: number, y: number): [number, number] => {
    const r2 = x * x + y * y;
    const radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
    const xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
    const yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
    const u = (fx * xd + cx) / w;
    const v = (fy * yd + cy) / h;
    return [u * 1000, v * 1000];
  };

  const undistCorners = quad.map(([nx, ny]) => undistort(nx, ny));
  const steps = 16;
  const out: string[] = [];

  for (let i = 0; i < 4; i++) {
    const a = undistCorners[i];
    const b = undistCorners[(i + 1) % 4];
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const x = a[0] * (1 - t) + b[0] * t;
      const y = a[1] * (1 - t) + b[1] * t;
      const [sx, sy] = distortToSvg(x, y);
      if (Number.isFinite(sx) && Number.isFinite(sy)) {
        out.push(`${sx.toFixed(1)},${sy.toFixed(1)}`);
      }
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
  onCalibrationsUpdated: () => void;
}

const DEFAULT_WALL_QUAD: Array<[number, number]> = [
  [0.2, 0.2],
  [0.8, 0.2],
  [0.8, 0.8],
  [0.2, 0.8],
];

export function CalibrationWizard({
  floor,
  selectedCameraId,
  calibrations,
  boardSpec,
  onChangeBoardSpec,
  wallRef,
  onChangeWallRef,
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
  const [extMethod, setExtMethod] = useState<'corners' | 'board'>('corners');
  const [snapUrl, setSnapUrl] = useState<string | null>(null);
  const [snapError, setSnapError] = useState(false);
  const [snapSize, setSnapSize] = useState<{ w: number; h: number }>({ w: 1920, h: 1080 });
  // Normalized [0..1] coords for [Top-Left, Top-Right, Bottom-Right, Bottom-Left]
  const [wallQuad, setWallQuad] = useState<Array<[number, number]>>(DEFAULT_WALL_QUAD);
  const [clickStepIdx, setClickStepIdx] = useState<number | null>(null);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);
  const svgOverlayRef = useRef<SVGSVGElement | null>(null);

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
    setClickStepIdx(null);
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
        if (assets.extrinsicsMeta?.method === 'corners' || assets.extrinsicsMeta?.method === 'board') {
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

  const getNormalizedPointer = (e: ReactPointerEvent<SVGSVGElement>): [number, number] | null => {
    const svg = svgOverlayRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return [nx, ny];
  };

  const handleSvgPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    const pt = getNormalizedPointer(e);
    if (!pt) return;

    // If user is in sequential click-all-4 mode, place the next corner directly
    if (clickStepIdx !== null) {
      setWallQuad((prev) => prev.map((c, idx) => (idx === clickStepIdx ? pt : c)));
      setClickStepIdx((prev) => (prev === null || prev >= 3 ? null : prev + 1));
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
    setDraggingCorner(bestIdx);
    setWallQuad((prev) => prev.map((c, idx) => (idx === bestIdx ? pt : c)));
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };

  const handleSvgPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (draggingCorner === null) return;
    const pt = getNormalizedPointer(e);
    if (!pt) return;
    setWallQuad((prev) => prev.map((c, idx) => (idx === draggingCorner ? pt : c)));
  };

  const handleSvgPointerUp = () => {
    setDraggingCorner(null);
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
            onClick={() => setExtMethod('corners')}
          >
            Click 4 Wall Corners (Easy)
          </button>
          <button
            type="button"
            className={`seg-btn ${extMethod === 'board' ? 'active' : ''}`}
            onClick={() => setExtMethod('board')}
          >
            ChArUco Board
          </button>
        </div>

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
                const basis = computeWallSegmentBasis(
                  w,
                  floor.defaultCeilingHeightM,
                  activeWallRef.wallId === w.id ? activeWallRef.flipSide : false,
                );
                const mid: [number, number] = [
                  (w.a[0] + w.b[0]) / 2 + basis.normalIntoRoom[0] * 0.2,
                  (w.a[1] + w.b[1]) / 2 + basis.normalIntoRoom[1] * 0.2,
                ];
                const room = findRoomForPoint(mid, floor.rooms);
                return (
                  <option key={w.id} value={w.id}>
                    {w.label || `Wall ${idx + 1}`} ({formatDistance(len, floor.units)}
                    {room ? ` • facing ${room.name}` : ''})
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

        {extMethod === 'corners' ? (
          <>
            <div className="muted">
              Grab a snapshot of the room, then drag the 4 numbered corners onto that wall&apos;s{' '}
              <b>1: Top-Left</b>, <b>2: Top-Right</b>, <b>3: Bottom-Right</b>, and{' '}
              <b>4: Bottom-Left</b> corners (or click <b>Click 1→4 in Order</b>).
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
                disabled={busy || !activeCal || !snapUrl || snapError}
                onClick={() => void handleSolveFromWallCorners()}
              >
                Locate Camera from 4 Corners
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
                  borderRadius: 8,
                  overflow: 'hidden',
                  border: '1px solid var(--border)',
                  touchAction: 'none',
                }}
              >
                <img
                  src={snapUrl}
                  alt="Room wall snapshot"
                  style={{ width: '100%', display: 'block', userSelect: 'none' }}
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
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    cursor: clickStepIdx !== null ? 'crosshair' : 'grab',
                  }}
                  onPointerDown={handleSvgPointerDown}
                  onPointerMove={handleSvgPointerMove}
                  onPointerUp={handleSvgPointerUp}
                  onPointerCancel={handleSvgPointerUp}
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
                        >
                          {labels[idx]}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </>
        ) : (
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
