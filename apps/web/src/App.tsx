import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  Box,
  Camera,
  Copy,
  Layers,
  Lightbulb,
  Map as MapIcon,
  Pencil,
  Plus,
  RotateCcw,
  RotateCw,
  Save,
  Settings,
  Sliders,
  Trash2,
  Undo2,
  Volume2,
} from 'lucide-react';
import {
  BEEP_SOUND_PRESETS,
  DEFAULT_WALL_THICKNESS_M,
  WALL_THICKNESS_PRESETS,
  computeFloorBounds,
  detectEnclosedRooms,
  duplicateLightFixture,
  feetToMeters,
  findRoomForPoint,
  formatArea,
  formatDistance,
  formatWallThickness,
  metersToFeet,
  polygonAreaAndCentroid,
  resolveWallThicknessM,
  updateWallEndpoint,
  wallEndFromLengthAndAngle,
  wallSegmentLengthAndAngleDeg,
  type BeepSoundPreset,
  type CalibrationProfile,
  type CharucoBoardSpec,
  type DisplayUnits,
  type FloorConfig,
  type LightActionMode,
  type LightFixture,
  type TelemetryFrame,
  type Vec3,
  type WallSegment,
  type WallSegmentCalibrationRef,
} from '@smartlytze/contracts';
import { apiUrl, wsUrl } from './api';
import { RoomViewport3D } from './components/RoomViewport3D';
import { FloorplanBlueprint2D } from './components/FloorplanBlueprint2D';
import { CameraFeedPanel } from './components/CameraFeedPanel';
import { CalibrationWizard } from './components/CalibrationWizard';
import { ControlPanel } from './components/ControlPanel';
import { SettingsPanel, type HaLightOption } from './components/SettingsPanel';
import { NumberInput } from './components/NumberInput';
import { ToggleSwitch } from './components/ToggleSwitch';

type Tab = 'control' | 'room' | 'setup' | 'settings';
type MobilePane = Tab | '3d';
type SetupStep = 'cameras' | 'calibration';
type ViewportMode = '2d' | '3d';

interface FloorEntry {
  floor: FloorConfig;
  version: number;
}

function makeShortId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix}-${rand}`;
}

export function App() {
  const [floors, setFloors] = useState<FloorEntry[]>([]);
  const [activeFloor, setActiveFloor] = useState<FloorConfig | null>(null);
  const [floorVersion, setFloorVersion] = useState(1);
  const [tab, setTab] = useState<Tab>('control');
  const [mobilePane, setMobilePane] = useState<MobilePane>('control');
  const [setupStep, setSetupStep] = useState<SetupStep>('cameras');
  const [viewportMode, setViewportMode] = useState<ViewportMode>('2d');

  const [selectedLightId, setSelectedLightId] = useState<string | null>(null);
  const [selectedWallId, setSelectedWallId] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(null);
  const [calibrations, setCalibrations] = useState<CalibrationProfile[]>([]);
  const [haLights, setHaLights] = useState<HaLightOption[]>([]);
  const [manualEntityMode, setManualEntityMode] = useState<Record<string, boolean>>({});
  const [saveStatus, setSaveStatus] = useState<{ text: string; isError: boolean } | null>(null);
  const [apiOnline, setApiOnline] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const [boardSpec, setBoardSpec] = useState<CharucoBoardSpec>(() => {
    try {
      const raw = window.localStorage.getItem('smartlytze:boardSpec');
      if (raw) return JSON.parse(raw) as CharucoBoardSpec;
    } catch {
      // Ignore storage errors
    }
    return {
      squaresX: 7,
      squaresY: 5,
      squareLengthM: 0.12,
      markerLengthM: 0.09,
      dictionary: 'DICT_4X4_50',
    };
  });
  const [calibrationWallRef, setCalibrationWallRef] = useState<WallSegmentCalibrationRef | null>(null);
  const [pickingLandmark2d, setPickingLandmark2d] = useState(false);
  const [pickedLandmark2d, setPickedLandmark2d] = useState<{
    x: number;
    y: number;
    label: string;
    defaultHeightM: number;
    seq: number;
  } | null>(null);
  const [calibrationLandmarksPreview, setCalibrationLandmarksPreview] = useState<
    Array<{ id: string; label: string; point3d: [number, number, number] }>
  >([]);

  useEffect(() => {
    if (tab !== 'setup' || setupStep !== 'calibration' || viewportMode !== '2d') {
      setPickingLandmark2d(false);
    }
  }, [tab, setupStep, viewportMode]);
  const [gridVisible, setGridVisible] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem('smartlytze:gridVisible');
      if (raw !== null) return JSON.parse(raw) !== false;
    } catch {
      // Ignore storage errors
    }
    return true;
  });
  const [gridStepM, setGridStepM] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem('smartlytze:gridStepM');
      if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    } catch {
      // Ignore storage errors
    }
    return null;
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('smartlytze:boardSpec', JSON.stringify(boardSpec));
    } catch {
      // Ignore storage errors
    }
  }, [boardSpec]);

  useEffect(() => {
    try {
      window.localStorage.setItem('smartlytze:gridVisible', JSON.stringify(gridVisible));
      if (gridStepM === null) {
        window.localStorage.removeItem('smartlytze:gridStepM');
      } else {
        window.localStorage.setItem('smartlytze:gridStepM', String(gridStepM));
      }
    } catch {
      // Ignore storage errors
    }
  }, [gridVisible, gridStepM]);

  const [inferenceEnabled, setInferenceEnabled] = useState(true);
  const [clapGated, setClapGated] = useState(true);
  const [liveTelemetry, setLiveTelemetry] = useState<TelemetryFrame | null>(null);
  const [replayFrame, setReplayFrame] = useState<TelemetryFrame | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const saveSeqRef = useRef(0);
  const activeFloorRef = useRef<FloorConfig | null>(null);
  activeFloorRef.current = activeFloor;
  const wsRef = useRef<WebSocket | null>(null);
  const inferenceRef = useRef(inferenceEnabled);
  inferenceRef.current = inferenceEnabled;
  const clapGatedRef = useRef(clapGated);
  clapGatedRef.current = clapGated;
  const copiedLightRef = useRef<LightFixture | null>(null);
  const pasteCountRef = useRef(0);
  const selectedLightIdRef = useRef<string | null>(null);
  selectedLightIdRef.current = selectedLightId;
  type HistoryOp =
    | { kind: 'floor'; snapshot: FloorConfig }
    | { kind: 'rotate'; direction: 'cw' | 'ccw' };
  const undoStackRef = useRef<HistoryOp[]>([]);
  const redoStackRef = useRef<HistoryOp[]>([]);
  const [undoCount, setUndoCount] = useState(0);
  const [rotatingFloor, setRotatingFloor] = useState(false);

  const [showAddWallForm, setShowAddWallForm] = useState(false);
  const [addWallMode, setAddWallMode] = useState<'length_angle' | 'coords'>('length_angle');
  const [newWallStartM, setNewWallStartM] = useState<[number, number]>([0, 0]);
  const [newWallEndM, setNewWallEndM] = useState<[number, number]>([3, 0]);
  const [newWallLengthM, setNewWallLengthM] = useState(3);
  const [newWallAngleDeg, setNewWallAngleDeg] = useState(0);
  const [newWallKind, setNewWallKind] = useState<'wall' | 'divider'>('wall');
  const [newWallBlocking, setNewWallBlocking] = useState<'pass_through' | 'opaque'>('opaque');
  const [newWallThicknessM, setNewWallThicknessM] = useState<number | null>(null);
  const [newWallLabel, setNewWallLabel] = useState('');
  const [keepCornersConnected, setKeepCornersConnected] = useState(true);

  const upsertFloorEntry = (entry: FloorEntry) => {
    setFloors((prev) => {
      const idx = prev.findIndex((r) => r.floor.floorId === entry.floor.floorId);
      if (idx === -1) return [...prev, entry];
      return prev.map((r, i) => (i === idx ? entry : r));
    });
  };

  const cancelPendingAutoSave = () => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  };

  useEffect(() => () => cancelPendingAutoSave(), []);

  const scheduleAutoSave = (nextFloor: FloorConfig) => {
    cancelPendingAutoSave();
    const seq = ++saveSeqRef.current;
    const targetFloorId = nextFloor.floorId;
    autoSaveTimerRef.current = window.setTimeout(async () => {
      autoSaveTimerRef.current = null;
      try {
        const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(targetFloorId)}`), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(nextFloor),
        });
        const data = await res.json();
        if (seq !== saveSeqRef.current) return;
        if (!res.ok) {
          setSaveStatus({
            text: `Auto-save validation error: ${JSON.stringify(data.error ?? data)}`,
            isError: true,
          });
          return;
        }
        upsertFloorEntry({ floor: data.floor, version: data.version });
        if (activeFloorRef.current?.floorId === targetFloorId) {
          setFloorVersion(data.version);
          setSaveStatus({ text: `Saved v${data.version}`, isError: false });
        }
      } catch (err) {
        if (seq === saveSeqRef.current) {
          setSaveStatus({ text: `Auto-save failed: ${String(err)}`, isError: true });
        }
      }
    }, 300);
  };

  const refreshHaLights = async () => {
    try {
      const res = await fetch(apiUrl('/api/ha/lights'));
      if (res.ok) {
        const data = await res.json();
        setHaLights((data.lights as HaLightOption[]) ?? []);
      }
    } catch {
      // HA not connected yet — manual input remains available
    }
  };

  const loadFloors = async (syncActiveFloor = false) => {
    setBootError(null);
    try {
      const rRes = await fetch(apiUrl('/api/floors'));
      if (rRes.ok) {
        setApiOnline(true);
        const data = await rRes.json();
        const loaded = (data.floors as FloorEntry[]) ?? [];
        setFloors(loaded);
        if (loaded.length > 0 && !activeFloorRef.current) {
          const first = loaded[0];
          const preferredCam =
            first.floor.cameras.find((c) => c.sourceType !== 'simulated') ?? first.floor.cameras[0];
          setActiveFloor(first.floor);
          setFloorVersion(first.version);
          setSelectedCameraId(preferredCam?.id ?? null);
          setSelectedLightId(null);
          setSelectedWallId(null);
          setSelectedRoomId(null);
        } else if (syncActiveFloor && activeFloorRef.current) {
          const updated = loaded.find((x) => x.floor.floorId === activeFloorRef.current?.floorId);
          if (updated) {
            setActiveFloor(updated.floor);
            setFloorVersion(updated.version);
          }
        }
      } else {
        setApiOnline(false);
        setBootError(`API returned HTTP ${rRes.status}`);
      }
    } catch (err) {
      setApiOnline(false);
      setBootError(`Cannot reach SmartLytze API (${String(err)})`);
    }
  };

  const loadCalibrations = async (floorId: string) => {
    try {
      const res = await fetch(apiUrl(`/api/calibrations?roomId=${encodeURIComponent(floorId)}`));
      if (res.ok) {
        const data = await res.json();
        setCalibrations(data.calibrations ?? []);
      }
    } catch {
      // Ignore transient error
    }
  };

  useEffect(() => {
    void loadFloors();
    void refreshHaLights();
  }, []);

  useEffect(() => {
    if (activeFloor) {
      void loadCalibrations(activeFloor.floorId);
      const firstWall = activeFloor.walls.find((w) => w.kind === 'wall');
      if (firstWall && (!calibrationWallRef || !activeFloor.walls.some((w) => w.id === calibrationWallRef.wallId))) {
        setCalibrationWallRef({
          wallId: firstWall.id,
          flipSide: false,
          horizontalFromCornerM: 0.5,
          heightAboveFloorM: 1.0,
          wallOffsetM: 0.005,
        });
      }
    }
  }, [activeFloor?.floorId]);

  // Persistent telemetry WebSocket
  const activeFloorId = activeFloor?.floorId ?? null;
  const fallbackCamId = activeFloor?.cameras[0]?.id ?? null;
  const effectiveCamId = selectedCameraId ?? fallbackCamId ?? 'cam-sim-1';

  useEffect(() => {
    if (!activeFloorId) return;
    setLiveTelemetry(null);
    let closed = false;
    let retryMs = 1000;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      const ws = new WebSocket(
        wsUrl(`/ws/telemetry?floorId=${encodeURIComponent(activeFloorId)}&cameraId=${encodeURIComponent(effectiveCamId)}&inference=${inferenceRef.current ? '1' : '0'}&clapGated=${clapGatedRef.current ? '1' : '0'}`),
      );
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed) {
          ws.close(1000);
          return;
        }
        retryMs = 1000;
        setApiOnline(true);
        ws.send(
          JSON.stringify({
            inferenceEnabled: inferenceRef.current,
            clapGated: clapGatedRef.current,
          }),
        );
      };
      ws.onmessage = (evt) => {
        try {
          setLiveTelemetry(JSON.parse(evt.data) as TelemetryFrame);
        } catch {
          // Ignore malformed frame
        }
      };
      ws.onerror = () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, retryMs);
          retryMs = Math.min(retryMs * 2, 10000);
        }
      };
    };

    reconnectTimer = window.setTimeout(connect, 0);

    const onPageHide = () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.close(1000);
      }
    };
    window.addEventListener('pagehide', onPageHide);

    return () => {
      closed = true;
      window.removeEventListener('pagehide', onPageHide);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1000);
        } else if (ws.readyState === WebSocket.CONNECTING) {
          ws.onopen = () => ws.close(1000);
        }
      }
    };
  }, [activeFloorId, effectiveCamId]);

  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ inferenceEnabled, clapGated }));
    }
  }, [inferenceEnabled, clapGated]);

  const cloneFloorSnapshot = (floor: FloorConfig): FloorConfig =>
    JSON.parse(JSON.stringify(floor)) as FloorConfig;

  const clearHistory = () => {
    undoStackRef.current = [];
    redoStackRef.current = [];
    setUndoCount(0);
  };

  const pushUndoSnapshot = (snapshot?: FloorConfig) => {
    const src = snapshot ?? activeFloorRef.current;
    if (!src) return;
    const snap = cloneFloorSnapshot(src);
    const prevTop = undoStackRef.current[undoStackRef.current.length - 1];
    if (prevTop?.kind === 'floor' && JSON.stringify(prevTop.snapshot) === JSON.stringify(snap)) {
      return;
    }
    undoStackRef.current.push({ kind: 'floor', snapshot: snap });
    if (undoStackRef.current.length > 60) {
      undoStackRef.current.shift();
    }
    redoStackRef.current = [];
    setUndoCount(undoStackRef.current.length);
  };

  const rotateActiveFloor = async (
    direction: 'cw' | 'ccw',
    historyMode: 'record' | 'undo' | 'redo' = 'record',
  ) => {
    const cur = activeFloorRef.current;
    if (!cur || rotatingFloor) return;
    setRotatingFloor(true);
    try {
      if (autoSaveTimerRef.current !== null) {
        const flushed = await saveFloorNow(cur);
        if (!flushed) return;
      }
      const res = await fetch(
        apiUrl(`/api/floors/${encodeURIComponent(cur.floorId)}/rotate`),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ direction }),
        },
      );
      const data = await res.json();
      if (!res.ok) {
        setSaveStatus({
          text: `Rotate failed: ${JSON.stringify(data.error ?? data)}`,
          isError: true,
        });
        return;
      }
      const rotated = data.floor as FloorConfig;
      activeFloorRef.current = rotated;
      setActiveFloor(rotated);
      setFloorVersion(data.version);
      upsertFloorEntry({ floor: rotated, version: data.version });
      if (Array.isArray(data.calibrations)) {
        setCalibrations(data.calibrations as CalibrationProfile[]);
      }

      if (historyMode === 'record') {
        undoStackRef.current.push({ kind: 'rotate', direction });
        if (undoStackRef.current.length > 60) undoStackRef.current.shift();
        redoStackRef.current = [];
      } else if (historyMode === 'undo') {
        redoStackRef.current.push({
          kind: 'rotate',
          direction: direction === 'cw' ? 'ccw' : 'cw',
        });
      } else if (historyMode === 'redo') {
        undoStackRef.current.push({ kind: 'rotate', direction });
        if (undoStackRef.current.length > 60) undoStackRef.current.shift();
      }
      setUndoCount(undoStackRef.current.length);
      setSaveStatus({
        text: `Rotated floor 90° ${direction.toUpperCase()} (cameras synced)`,
        isError: false,
      });
    } catch (err) {
      setSaveStatus({ text: `Rotate failed: ${String(err)}`, isError: true });
    } finally {
      setRotatingFloor(false);
    }
  };

  const handleUndo = () => {
    const cur = activeFloorRef.current;
    const op = undoStackRef.current.pop();
    if (!cur || !op) return;
    if (op.kind === 'rotate') {
      void rotateActiveFloor(op.direction === 'cw' ? 'ccw' : 'cw', 'undo');
      return;
    }
    const prev = op.snapshot;
    redoStackRef.current.push({ kind: 'floor', snapshot: cloneFloorSnapshot(cur) });
    activeFloorRef.current = prev;
    setActiveFloor(prev);
    setSelectedWallId((id) => (id && prev.walls.some((w) => w.id === id) ? id : null));
    setSelectedLightId((id) => (id && prev.lights.some((l) => l.id === id) ? id : null));
    setSelectedRoomId((id) => (id && prev.rooms.some((r) => r.id === id) ? id : null));
    setUndoCount(undoStackRef.current.length);
    scheduleAutoSave(prev);
    setSaveStatus({ text: 'Undid last change', isError: false });
  };

  const handleRedo = () => {
    const cur = activeFloorRef.current;
    const op = redoStackRef.current.pop();
    if (!cur || !op) return;
    if (op.kind === 'rotate') {
      void rotateActiveFloor(op.direction, 'redo');
      return;
    }
    const next = op.snapshot;
    undoStackRef.current.push({ kind: 'floor', snapshot: cloneFloorSnapshot(cur) });
    if (undoStackRef.current.length > 60) {
      undoStackRef.current.shift();
    }
    activeFloorRef.current = next;
    setActiveFloor(next);
    setSelectedWallId((id) => (id && next.walls.some((w) => w.id === id) ? id : null));
    setSelectedLightId((id) => (id && next.lights.some((l) => l.id === id) ? id : null));
    setSelectedRoomId((id) => (id && next.rooms.some((r) => r.id === id) ? id : null));
    setUndoCount(undoStackRef.current.length);
    scheduleAutoSave(next);
    setSaveStatus({ text: 'Redid change', isError: false });
  };

  const undoFnRef = useRef(handleUndo);
  undoFnRef.current = handleUndo;
  const redoFnRef = useRef(handleRedo);
  redoFnRef.current = handleRedo;

  const mutateActiveFloor = (
    updater: (prev: FloorConfig) => FloorConfig,
    options?: { recordHistory?: boolean },
  ) => {
    const current = activeFloorRef.current;
    if (!current) return;
    const nextFloor = updater(current);
    if (nextFloor === current) return;
    if (options?.recordHistory !== false) {
      pushUndoSnapshot(current);
    }
    activeFloorRef.current = nextFloor;
    setActiveFloor(nextFloor);
    scheduleAutoSave(nextFloor);
  };

  const updateFloor = (patch: Partial<FloorConfig>) => {
    mutateActiveFloor((prev) => ({ ...prev, ...patch }));
  };

  const saveFloorNow = async (floorToSave: FloorConfig): Promise<boolean> => {
    cancelPendingAutoSave();
    const seq = ++saveSeqRef.current;
    setSaveStatus(null);
    try {
      const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floorToSave.floorId)}`), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(floorToSave),
      });
      const data = await res.json();
      if (seq !== saveSeqRef.current) return false;
      if (!res.ok) {
        setSaveStatus({
          text: `Validation error: ${JSON.stringify(data.error ?? data)}`,
          isError: true,
        });
        return false;
      }
      setActiveFloor(data.floor);
      setFloorVersion(data.version);
      upsertFloorEntry({ floor: data.floor, version: data.version });
      setSaveStatus({ text: `Saved v${data.version}`, isError: false });
      return true;
    } catch (err) {
      setSaveStatus({ text: `Save failed: ${String(err)}`, isError: true });
      return false;
    }
  };

  const addNewFloor = async () => {
    const nameInput = window.prompt('Name for new floor (e.g. Basement, 2nd Floor):', `Floor ${floors.length + 1}`);
    if (!nameInput || !nameInput.trim()) return;
    const id = makeShortId('floor');
    const walls: WallSegment[] = [
      { id: 'w-1', a: [0, 0], b: [5.0, 0], kind: 'wall', blocking: 'opaque', heightM: null },
      { id: 'w-2', a: [5.0, 0], b: [5.0, 4.0], kind: 'wall', blocking: 'opaque', heightM: null },
      { id: 'w-3', a: [5.0, 4.0], b: [0, 4.0], kind: 'wall', blocking: 'opaque', heightM: null },
      { id: 'w-4', a: [0, 4.0], b: [0, 0], kind: 'wall', blocking: 'opaque', heightM: null },
    ];
    const newFloor: FloorConfig = {
      schemaVersion: 2,
      floorId: id,
      name: nameInput.trim(),
      units: activeFloor?.units ?? 'm',
      axes: 'right-handed-z-up',
      defaultCeilingHeightM: 2.5,
      defaultWallThicknessM: DEFAULT_WALL_THICKNESS_M,
      walls,
      rooms: detectEnclosedRooms(walls, []),
      backdrop: null,
      cameras: [
        {
          id: `cam-${id}`,
          name: 'Simulated Camera',
          sourceType: 'simulated',
          streamSecretRef: `${id}:cam-${id}`,
          hasSecret: true,
          calibrationId: null,
          audioTriggerEnabled: false,
          speakerBeepEnabled: true,
          enabled: true,
        },
      ],
      lights: [],
      acceptanceHalfAngleDeg: 12,
      clapCount: 3,
      listenWindowSec: 5,
      clapAction: 'toggle',
      audioTriggerMode: 'snaps_and_claps',
      audioSensitivity: 0.65,
      fingerGunFallback: true,
      speakerBeepPreset: 'classic',
      multiPointMode: false,
      multiPointExtendSec: 3.5,
      minElbowAngleDeg: 35,
      minForearmPitchDeg: -35,
      minForearmLengthM: 0.06,
      minArmVisibility: 0.2,
      dwellFrames: 4,
      dryRun: true,
    };
    const ok = await saveFloorNow(newFloor);
    if (ok) {
      clearHistory();
      setSelectedCameraId(newFloor.cameras[0].id);
      setSelectedLightId(null);
      setSelectedWallId(null);
      setSelectedRoomId(null);
    }
  };

  const deleteActiveFloor = async () => {
    if (!activeFloor || floors.length <= 1) return;
    if (!window.confirm(`Delete floor "${activeFloor.name}" and all its cameras/calibrations?`)) return;
    const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(activeFloor.floorId)}`), {
      method: 'DELETE',
    });
    if (res.ok) {
      const remaining = floors.filter((f) => f.floor.floorId !== activeFloor.floorId);
      setFloors(remaining);
      if (remaining[0]) {
        clearHistory();
        setActiveFloor(remaining[0].floor);
        setFloorVersion(remaining[0].version);
        setSelectedCameraId(remaining[0].floor.cameras[0]?.id ?? null);
        setSelectedLightId(null);
        setSelectedWallId(null);
      }
    }
  };

  const addLightAt = (x?: number, y?: number, z?: number) => {
    const current = activeFloorRef.current;
    if (!current) return;
    const bounds = computeFloorBounds(current.walls, current.rooms, current.lights, current.defaultCeilingHeightM);
    const lx = x ?? Number(bounds.centerX.toFixed(3));
    const ly = y ?? Number(bounds.centerY.toFixed(3));
    const lz = z ?? Number((current.defaultCeilingHeightM - 0.1).toFixed(3));

    const id = makeShortId('light');
    const defaultEntity =
      haLights[0]?.entityId ??
      `light.${current.floorId.replace(/-/g, '_')}_${current.lights.length + 1}`;
    const nextLight: LightFixture = {
      id,
      name: `Light ${current.lights.length + 1}`,
      entityId: defaultEntity,
      shape: 'sphere',
      center: [lx, ly, lz],
      radius: 0.22,
      size: [0.45, 0.35, 0.2],
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
      beepPresetOverride: null,
    };
    mutateActiveFloor((prev) => ({ ...prev, lights: [...prev.lights, nextLight] }));
    setSelectedLightId(id);
  };

  const updateLight = (id: string, patchOrFn: Partial<LightFixture> | ((prev: LightFixture) => LightFixture)) => {
    mutateActiveFloor((prev) => ({
      ...prev,
      lights: prev.lights.map((l) =>
        l.id === id
          ? typeof patchOrFn === 'function'
            ? patchOrFn(l)
            : { ...l, ...patchOrFn }
          : l,
      ),
    }));
  };

  const deleteLight = (light: LightFixture) => {
    if (!window.confirm(`Delete light "${light.name}" (${light.entityId})?`)) return;
    mutateActiveFloor((prev) => ({
      ...prev,
      lights: prev.lights.filter((l) => l.id !== light.id),
    }));
    setSelectedLightId((prev) => (prev === light.id ? null : prev));
  };

  const duplicateLight = (source: LightFixture, offsetStep = 1): LightFixture | null => {
    const current = activeFloorRef.current;
    if (!current) return null;
    const copy = duplicateLightFixture(source, current.lights, makeShortId('light'), offsetStep);
    mutateActiveFloor((prev) => ({
      ...prev,
      lights: [...prev.lights, copy],
    }));
    setSelectedLightId(copy.id);
    setSaveStatus({ text: `Duplicated "${copy.name}"`, isError: false });
    return copy;
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      const inputType = tag === 'INPUT' ? (targetEl as HTMLInputElement).type.toLowerCase() : '';
      const isTextEditable =
        tag === 'TEXTAREA' ||
        Boolean(targetEl?.isContentEditable) ||
        (tag === 'INPUT' &&
          !['checkbox', 'radio', 'range', 'color', 'button', 'submit'].includes(inputType));

      const key = e.key.toLowerCase();
      if ((key === 'z' || key === 'y') && isTextEditable) {
        return;
      }
      if ((key === 'c' || key === 'v') && (isTextEditable || tag === 'SELECT')) {
        return;
      }
      if (window.getSelection()?.toString()) return;
      if (key === 'c') {
        const curLightId = selectedLightIdRef.current;
        const found = activeFloorRef.current?.lights.find((l) => l.id === curLightId);
        if (!found) return;
        e.preventDefault();
        copiedLightRef.current = {
          ...found,
          center: [found.center[0], found.center[1], found.center[2]],
          ...(found.size ? { size: [found.size[0], found.size[1], found.size[2]] as Vec3 } : {}),
        };
        pasteCountRef.current = 0;
        setSaveStatus({ text: `Copied "${found.name}" — press Ctrl+V to paste`, isError: false });
      } else if (key === 'v') {
        if (!copiedLightRef.current) return;
        e.preventDefault();
        pasteCountRef.current += 1;
        duplicateLight(copiedLightRef.current, pasteCountRef.current);
      } else if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undoFnRef.current();
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        e.preventDefault();
        redoFnRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openAddWallForm = () => {
    const current = activeFloorRef.current;
    const refWall =
      current?.walls.find((w) => w.id === selectedWallId) ??
      current?.walls[current.walls.length - 1];
    const start: [number, number] = refWall ? [refWall.b[0], refWall.b[1]] : [0, 0];
    setNewWallStartM(start);
    setNewWallEndM(wallEndFromLengthAndAngle(start, newWallLengthM, newWallAngleDeg));
    setShowAddWallForm((prev) => !prev);
  };

  const handleAddManualWall = () => {
    const a: [number, number] = [newWallStartM[0], newWallStartM[1]];
    const b: [number, number] =
      addWallMode === 'length_angle'
        ? wallEndFromLengthAndAngle(a, newWallLengthM, newWallAngleDeg)
        : [newWallEndM[0], newWallEndM[1]];

    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.05) {
      setSaveStatus({ text: 'Wall length must be at least 0.05m.', isError: true });
      return;
    }

    const newWall: WallSegment = {
      id: makeShortId(newWallKind === 'divider' ? 'div' : 'w'),
      a,
      b,
      kind: newWallKind,
      blocking: newWallKind === 'divider' ? 'pass_through' : newWallBlocking,
      heightM: null,
      thicknessM: newWallKind === 'wall' ? newWallThicknessM : null,
      ...(newWallLabel.trim() ? { label: newWallLabel.trim() } : {}),
    };

    mutateActiveFloor((prev) => {
      const nextWalls = [...prev.walls, newWall];
      return {
        ...prev,
        walls: nextWalls,
        rooms: detectEnclosedRooms(nextWalls, prev.rooms),
      };
    });
    setSelectedWallId(newWall.id);
    setNewWallStartM(b);
    setNewWallEndM(wallEndFromLengthAndAngle(b, newWallLengthM, newWallAngleDeg));
    setNewWallLabel('');
  };

  const handleMoveLight = (id: string, newCenter: Vec3) => {
    updateLight(id, { center: newCenter });
  };

  const handleResizeLight = (id: string, patch: { radius?: number; size?: Vec3 }) => {
    updateLight(id, patch);
  };

  const exportFloorJson = () => {
    if (!activeFloor) return;
    const blob = new Blob([JSON.stringify(activeFloor, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeFloor.floorId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const importFloorJson = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      JSON.parse(text);
      const res = await fetch(apiUrl('/api/floors/import'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: text,
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveStatus({
          text: `Import failed: ${JSON.stringify(data.error ?? data)}`,
          isError: true,
        });
        return;
      }
      cancelPendingAutoSave();
      clearHistory();
      const imported = data.floor as FloorConfig;
      const prefCam =
        imported.cameras.find((c) => c.sourceType !== 'simulated') ?? imported.cameras[0];
      setActiveFloor(imported);
      setFloorVersion(data.version);
      setSelectedCameraId(prefCam?.id ?? null);
      setSelectedLightId(null);
      setSelectedWallId(null);
      upsertFloorEntry({ floor: imported, version: data.version });
      setSaveStatus({ text: `Imported "${imported.name}" (v${data.version})`, isError: false });
    } catch (err) {
      setSaveStatus({ text: `Invalid floor JSON: ${String(err)}`, isError: true });
    } finally {
      e.target.value = '';
    }
  };

  if (!activeFloor) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center', padding: 20 }}>
        <div className="card" style={{ maxWidth: 420, width: '100%' }}>
          <div className="card-title">
            <span>{bootError ? 'Unable to Connect to SmartLytze API' : 'Connecting to SmartLytze API...'}</span>
          </div>
          {bootError && (
            <>
              <div className="pill err">{bootError}</div>
              <div className="muted">
                Ensure <code>npm run dev:api</code> is running, then click Retry.
              </div>
              <button className="btn primary" onClick={() => void loadFloors()}>
                Retry Connection
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const selectedLight = activeFloor.lights.find((l) => l.id === selectedLightId) ?? null;
  const selectedWall = activeFloor.walls.find((w) => w.id === selectedWallId) ?? null;
  const isImperial = activeFloor.units === 'ft';

  const toDisp = (meters: number) => Number((isImperial ? metersToFeet(meters) : meters).toFixed(3));
  const fromDisp = (val: number) => Number((isImperial ? feetToMeters(val) : val).toFixed(6));
  const unitSuffix = isImperial ? 'ft' : 'm';

  const entityCounts = new Map<string, number>();
  for (const l of activeFloor.lights) {
    entityCounts.set(l.entityId, (entityCounts.get(l.entityId) ?? 0) + 1);
  }

  // Group lights by containing auto-detected room
  const lightsByRoom = new Map<string, LightFixture[]>();
  const unassignedLights: LightFixture[] = [];
  for (const l of activeFloor.lights) {
    const r = findRoomForPoint([l.center[0], l.center[1]], activeFloor.rooms);
    if (r) {
      if (!lightsByRoom.has(r.id)) lightsByRoom.set(r.id, []);
      lightsByRoom.get(r.id)!.push(l);
    } else {
      unassignedLights.push(l);
    }
  }

  const selectTab = (next: Tab) => {
    setTab(next);
    setMobilePane(next);
  };

  const renderLightItem = (light: LightFixture) => {
    const sharedCount = entityCounts.get(light.entityId) ?? 1;
    return (
      <div
        key={light.id}
        className={`list-item ${selectedLightId === light.id ? 'selected' : ''}`}
        style={light.enabled ? undefined : { opacity: 0.6 }}
        onClick={() => setSelectedLightId((prev) => (prev === light.id ? null : light.id))}
      >
        <div className="row" style={{ minWidth: 0, flex: 1 }}>
          <Lightbulb size={15} color={light.enabled ? '#facc15' : '#64748b'} style={{ flexShrink: 0 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              {light.name} {!light.enabled && <span className="muted">(disabled)</span>}
            </div>
            <div className="muted mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {light.entityId}
              {sharedCount > 1 ? ` (shared ×${sharedCount})` : ''}
              {light.clapCountOverride ? ` • ${light.clapCountOverride} claps` : ''}
              {light.actionOverride ? ` • ${light.actionOverride}` : ''}
              {light.beepPresetOverride
                ? ` • ${BEEP_SOUND_PRESETS.find((p) => p.value === light.beepPresetOverride)?.label ?? light.beepPresetOverride}`
                : ''}
            </div>
          </div>
        </div>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          <button
            className="btn"
            style={{ flexShrink: 0 }}
            title={`Duplicate ${light.name}`}
            aria-label={`Duplicate ${light.name}`}
            onClick={(e) => {
              e.stopPropagation();
              duplicateLight(light);
            }}
          >
            <Copy size={14} />
          </button>
          <button
            className="btn danger"
            style={{ flexShrink: 0 }}
            title={`Delete ${light.name}`}
            onClick={(e) => {
              e.stopPropagation();
              deleteLight(light);
            }}
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className={`app-shell mobile-pane-${mobilePane}`}>
      <header className="topbar">
        <div className="brand">
          <span className={`brand-dot ${apiOnline ? '' : 'offline'}`} />
          <span className="brand-title">SmartLytze</span>
          <span className={`pill ${apiOnline ? 'ok' : 'err'} api-pill`}>
            {apiOnline ? `Ready • v${floorVersion}` : 'Offline'}
          </span>
        </div>

        <div className="row room-switcher">
          <select
            className="room-select"
            value={activeFloor.floorId}
            onChange={(e) => {
              const found = floors.find((r) => r.floor.floorId === e.target.value);
              if (found) {
                cancelPendingAutoSave();
                clearHistory();
                const prefCam =
                  found.floor.cameras.find((c) => c.sourceType !== 'simulated') ??
                  found.floor.cameras[0];
                setActiveFloor(found.floor);
                setFloorVersion(found.version);
                setSelectedCameraId(prefCam?.id ?? null);
                setSelectedLightId(null);
                setSelectedWallId(null);
                setSelectedRoomId(null);
                setSaveStatus(null);
              }
            }}
          >
            {floors.map(({ floor: fl }) => (
              <option key={fl.floorId} value={fl.floorId}>
                {fl.name} ({fl.rooms.length} rooms • {fl.lights.length} lights)
              </option>
            ))}
          </select>
          <button className="btn new-room-btn" onClick={() => void addNewFloor()} title="New Floor">
            <Plus size={15} /> <span className="hide-mobile">New Floor</span>
          </button>
          <div className="segmented" style={{ display: 'inline-grid', padding: 2 }}>
            {(['m', 'ft'] as DisplayUnits[]).map((u) => (
              <button
                key={u}
                type="button"
                className={`seg-btn ${activeFloor.units === u ? 'active' : ''}`}
                style={{ padding: '4px 8px', fontSize: 12 }}
                onClick={() => updateFloor({ units: u })}
              >
                {u}
              </button>
            ))}
          </div>
        </div>

        <nav className="tabs desktop-tabs">
          <button
            className={`tab-btn ${tab === 'control' ? 'active' : ''}`}
            onClick={() => selectTab('control')}
          >
            <Sliders size={15} /> Control
          </button>
          <button
            className={`tab-btn ${tab === 'room' ? 'active' : ''}`}
            onClick={() => selectTab('room')}
          >
            <Layers size={15} /> Floor &amp; Lights
          </button>
          <button
            className={`tab-btn ${tab === 'setup' ? 'active' : ''}`}
            onClick={() => selectTab('setup')}
          >
            <Camera size={15} /> Setup
          </button>
          <button
            className={`tab-btn ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => selectTab('settings')}
          >
            <Settings size={15} /> Settings
          </button>
        </nav>
      </header>

      <main className="main-grid">
        <section className="viewport-pane">
          <div className="viewport-mode-bar">
            <button
              type="button"
              className={`seg-btn ${viewportMode === '2d' ? 'active' : ''}`}
              style={{ padding: '5px 12px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}
              onClick={() => setViewportMode('2d')}
            >
              <MapIcon size={13} /> 2D Blueprint
            </button>
            <button
              type="button"
              className={`seg-btn ${viewportMode === '3d' ? 'active' : ''}`}
              style={{ padding: '5px 12px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}
              onClick={() => setViewportMode('3d')}
            >
              <Box size={13} /> 3D View
            </button>
          </div>

          {viewportMode === '2d' ? (
            <FloorplanBlueprint2D
              floor={activeFloor}
              calibrations={calibrations}
              selectedWallId={selectedWallId}
              selectedRoomId={selectedRoomId}
              selectedLightId={selectedLightId}
              selectedCameraId={selectedCameraId}
              calibrationMode={tab === 'setup' && setupStep === 'calibration'}
              calibrationWallRef={calibrationWallRef}
              landmarkPickMode={tab === 'setup' && setupStep === 'calibration' && pickingLandmark2d}
              calibrationLandmarks={
                tab === 'setup' && setupStep === 'calibration' ? calibrationLandmarksPreview : []
              }
              telemetry={replayFrame ?? liveTelemetry}
              gridVisible={gridVisible}
              onChangeGridVisible={setGridVisible}
              gridStepM={gridStepM}
              onChangeGridStepM={setGridStepM}
              onUpdateFloor={mutateActiveFloor}
              onBeginDragHistory={() => pushUndoSnapshot()}
              canUndo={undoCount > 0}
              onUndo={handleUndo}
              onRotateFloor={(dir) => void rotateActiveFloor(dir)}
              rotatingFloor={rotatingFloor}
              onSelectWall={setSelectedWallId}
              onSelectRoom={setSelectedRoomId}
              onSelectLight={setSelectedLightId}
              onSelectCamera={setSelectedCameraId}
              onChangeCalibrationWallRef={setCalibrationWallRef}
              onPickLandmark2d={(pt) => {
                setPickedLandmark2d({ ...pt, seq: Date.now() });
                setPickingLandmark2d(false);
                if (mobilePane === '3d') setMobilePane('setup');
              }}
              onCancelLandmarkPick={() => setPickingLandmark2d(false)}
              onAddLightAt={(x, y, z) => addLightAt(x, y, z)}
              onEditSelectedWall={() => {
                setTab('room');
                setMobilePane('room');
              }}
            />
          ) : (
            <RoomViewport3D
              floor={activeFloor}
              selectedLightId={selectedLightId}
              selectedWallId={selectedWallId}
              selectedCameraId={selectedCameraId}
              onSelectLight={setSelectedLightId}
              onMoveLight={handleMoveLight}
              onResizeLight={handleResizeLight}
              calibrations={calibrations}
              boardSpec={boardSpec}
              wallRef={calibrationWallRef}
              showBoardPreview={tab === 'setup' && setupStep === 'calibration'}
              telemetry={replayFrame ?? liveTelemetry}
              gridVisible={gridVisible}
              onChangeGridVisible={setGridVisible}
              gridStepM={gridStepM}
            />
          )}
        </section>

        <aside className="sidebar-pane">
          {tab === 'control' && (
            <ControlPanel
              floor={activeFloor}
              selectedCameraId={selectedCameraId}
              liveTelemetry={liveTelemetry}
              inferenceEnabled={inferenceEnabled}
              onToggleInference={setInferenceEnabled}
              clapGated={clapGated}
              onToggleClapGated={setClapGated}
              onUpdateFloor={updateFloor}
            />
          )}

          {tab === 'room' && (
            <>
              {/* Floor Settings */}
              <div className="card">
                <div className="card-title">
                  <span>Floor Settings</span>
                  <div className="row">
                    <button
                      className="btn"
                      disabled={rotatingFloor}
                      onClick={() => void rotateActiveFloor('ccw')}
                      title="Rotate entire floorplan + cameras 90° counter-clockwise"
                    >
                      <RotateCcw size={14} />
                    </button>
                    <button
                      className="btn"
                      disabled={rotatingFloor}
                      onClick={() => void rotateActiveFloor('cw')}
                      title="Rotate entire floorplan + cameras 90° clockwise"
                    >
                      <RotateCw size={14} /> 90°
                    </button>
                    <button
                      className="btn"
                      disabled={undoCount === 0}
                      onClick={handleUndo}
                      title="Undo last floor/light change (Ctrl+Z)"
                    >
                      <Undo2 size={14} /> Undo
                    </button>
                    {floors.length > 1 && (
                      <button className="btn danger" onClick={() => void deleteActiveFloor()}>
                        <Trash2 size={14} /> Delete Floor
                      </button>
                    )}
                    <button className="btn primary" onClick={() => void saveFloorNow(activeFloor)}>
                      <Save size={14} /> Save
                    </button>
                  </div>
                </div>

                <div className="grid-3">
                  <label className="field">
                    Floor Name
                    <input
                      value={activeFloor.name}
                      onChange={(e) => updateFloor({ name: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    Ceiling Height ({unitSuffix})
                    <NumberInput
                      min={isImperial ? 3.6 : 1.1}
                      max={isImperial ? 32 : 10}
                      decimals={3}
                      value={toDisp(activeFloor.defaultCeilingHeightM)}
                      onChange={(val) =>
                        updateFloor({ defaultCeilingHeightM: Math.max(1.1, fromDisp(val)) })
                      }
                    />
                  </label>
                  <label className="field">
                    Aim Cone Width (°)
                    <NumberInput
                      min={3}
                      max={45}
                      decimals={1}
                      value={activeFloor.acceptanceHalfAngleDeg}
                      onChange={(val) => updateFloor({ acceptanceHalfAngleDeg: val })}
                    />
                  </label>
                </div>

                {(() => {
                  const floorThickM = activeFloor.defaultWallThicknessM ?? DEFAULT_WALL_THICKNESS_M;
                  const matched = WALL_THICKNESS_PRESETS.find(
                    (p) => Math.abs(p.thicknessM - floorThickM) < 0.0005,
                  );
                  const inches = Number((floorThickM / 0.0254).toFixed(2));
                  return (
                    <div className="field">
                      <span>Default Wall Thickness ({inches}&quot;)</span>
                      <div className="row">
                        <select
                          value={matched ? String(matched.thicknessM) : 'custom'}
                          onChange={(e) => {
                            if (e.target.value !== 'custom') {
                              updateFloor({ defaultWallThicknessM: Number(e.target.value) });
                            }
                          }}
                          style={{ flex: 1, minWidth: 160 }}
                        >
                          {WALL_THICKNESS_PRESETS.map((p) => (
                            <option key={p.label} value={String(p.thicknessM)}>
                              {p.label}
                            </option>
                          ))}
                          {!matched && (
                            <option value="custom">Custom ({formatWallThickness(floorThickM, activeFloor.units)})</option>
                          )}
                        </select>
                        <NumberInput
                          min={0}
                          max={isImperial ? 6.5 : 2}
                          decimals={3}
                          style={{ width: 96 }}
                          ariaLabel="Default wall thickness"
                          value={toDisp(floorThickM)}
                          onChange={(val) =>
                            updateFloor({ defaultWallThicknessM: Math.max(0, Math.min(2, fromDisp(val))) })
                          }
                        />
                        <span className="muted">{unitSuffix}</span>
                      </div>
                    </div>
                  );
                })()}

                {saveStatus && (
                  <div className={`pill ${saveStatus.isError ? 'err' : 'ok'}`}>
                    {saveStatus.text}
                  </div>
                )}
              </div>

              {/* Lights Grouped by Room */}
              <div className="card">
                <div className="card-title">
                  <span>Lights on {activeFloor.name} ({activeFloor.lights.length})</span>
                  <button className="btn primary" onClick={() => addLightAt()}>
                    <Plus size={14} /> Add Light
                  </button>
                </div>
                <div className="muted">
                  Drag lights in <b>2D Blueprint</b> or <b>3D View</b>, or use <code>+ Light</code> tool to place directly inside any room.
                </div>

                {activeFloor.lights.length === 0 && (
                  <div className="muted">No lights on this floor yet.</div>
                )}

                {activeFloor.rooms.map((rm) => {
                  const rmLights = lightsByRoom.get(rm.id) ?? [];
                  if (rmLights.length === 0) return null;
                  return (
                    <div key={rm.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div className="muted" style={{ fontWeight: 700, color: rm.color }}>
                        {rm.name} ({rmLights.length})
                      </div>
                      {rmLights.map(renderLightItem)}
                    </div>
                  );
                })}

                {unassignedLights.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {activeFloor.rooms.length > 0 && (
                      <div className="muted" style={{ fontWeight: 700 }}>
                        Unassigned / Open Area ({unassignedLights.length})
                      </div>
                    )}
                    {unassignedLights.map(renderLightItem)}
                  </div>
                )}

                {selectedLight && (() => {
                  const inHaList = haLights.some((h) => h.entityId === selectedLight.entityId);
                  const isManual = Boolean(manualEntityMode[selectedLight.id]) || haLights.length === 0 || !inHaList;
                  const boxSize: Vec3 = selectedLight.size ?? [0.45, 0.35, 0.2];

                  return (
                    <div className="card" style={{ background: 'var(--panel-alt)' }}>
                      <div className="card-title">
                        <span>Editing: {selectedLight.name}</span>
                        <div className="row">
                          <button
                            className="btn"
                            onClick={() => duplicateLight(selectedLight)}
                            title="Duplicate this light (or Ctrl+C / Ctrl+V)"
                          >
                            <Copy size={14} /> Duplicate
                          </button>
                          <ToggleSwitch
                            compact
                            tone="success"
                            checked={selectedLight.enabled}
                            onChange={(enabled) => updateLight(selectedLight.id, { enabled })}
                            onLabel="Enabled"
                            offLabel="Disabled"
                          />
                          <button className="btn" onClick={() => setSelectedLightId(null)}>
                            Done
                          </button>
                        </div>
                      </div>

                      <label className="field">
                        Friendly Name
                        <input
                          value={selectedLight.name}
                          onChange={(e) => updateLight(selectedLight.id, { name: e.target.value })}
                        />
                      </label>

                      <label className="field">
                        Home Assistant Light / Switch
                        {haLights.length > 0 && !isManual ? (
                          <select
                            value={selectedLight.entityId}
                            onChange={(e) => {
                              if (e.target.value === '__manual__') {
                                setManualEntityMode((m) => ({ ...m, [selectedLight.id]: true }));
                              } else {
                                updateLight(selectedLight.id, { entityId: e.target.value });
                              }
                            }}
                          >
                            {haLights.map((h) => (
                              <option key={h.entityId} value={h.entityId}>
                                {h.name} ({h.entityId})
                              </option>
                            ))}
                            <option value="__manual__">Enter entity ID manually...</option>
                          </select>
                        ) : (
                          <div className="row" style={{ flexWrap: 'nowrap', width: '100%' }}>
                            <input
                              value={selectedLight.entityId}
                              onChange={(e) =>
                                updateLight(selectedLight.id, { entityId: e.target.value })
                              }
                              style={{ flex: 1, minWidth: 0, width: 'auto' }}
                            />
                            {haLights.length > 0 && (
                              <button
                                type="button"
                                className="btn"
                                style={{ flexShrink: 0 }}
                                onClick={() => {
                                  setManualEntityMode((m) => ({ ...m, [selectedLight.id]: false }));
                                  if (!inHaList && haLights[0]) {
                                    updateLight(selectedLight.id, { entityId: haLights[0].entityId });
                                  }
                                }}
                              >
                                Pick List
                              </button>
                            )}
                          </div>
                        )}
                      </label>

                      <div className="grid-2">
                        <label className="field">
                          Shape
                          <select
                            value={selectedLight.shape}
                            onChange={(e) =>
                              updateLight(selectedLight.id, {
                                shape: e.target.value as 'sphere' | 'box',
                                radius: selectedLight.radius ?? 0.22,
                                size: selectedLight.size ?? [0.45, 0.35, 0.2],
                              })
                            }
                          >
                            <option value="sphere">Sphere (Bulb / Can)</option>
                            <option value="box">Rectangular Box (Bar / Panel)</option>
                          </select>
                        </label>

                        {selectedLight.shape === 'sphere' && (
                          <label className="field">
                            Radius (m)
                            <NumberInput
                              min={0.05}
                              max={3}
                              decimals={3}
                              value={selectedLight.radius ?? 0.22}
                              onChange={(val) => updateLight(selectedLight.id, { radius: val })}
                            />
                          </label>
                        )}
                      </div>

                      {selectedLight.shape === 'box' && (
                        <div className="grid-3">
                          <label className="field">
                            <span style={{ color: '#f87171' }}>Width X ({unitSuffix})</span>
                            <NumberInput
                              min={0.1}
                              max={35}
                              decimals={3}
                              accentColor="#ef4444"
                              value={toDisp(boxSize[0])}
                              onChange={(val) =>
                                updateLight(selectedLight.id, (prev) => {
                                  const sz = prev.size ?? [0.45, 0.35, 0.2];
                                  return { ...prev, size: [Math.max(0.05, fromDisp(val)), sz[1], sz[2]] };
                                })
                              }
                            />
                          </label>
                          <label className="field">
                            <span style={{ color: '#4ade80' }}>Depth Y ({unitSuffix})</span>
                            <NumberInput
                              min={0.1}
                              max={35}
                              decimals={3}
                              accentColor="#22c55e"
                              value={toDisp(boxSize[1])}
                              onChange={(val) =>
                                updateLight(selectedLight.id, (prev) => {
                                  const sz = prev.size ?? [0.45, 0.35, 0.2];
                                  return { ...prev, size: [sz[0], Math.max(0.05, fromDisp(val)), sz[2]] };
                                })
                              }
                            />
                          </label>
                          <label className="field">
                            <span style={{ color: '#60a5fa' }}>Height Z ({unitSuffix})</span>
                            <NumberInput
                              min={0.1}
                              max={20}
                              decimals={3}
                              accentColor="#3b82f6"
                              value={toDisp(boxSize[2])}
                              onChange={(val) =>
                                updateLight(selectedLight.id, (prev) => {
                                  const sz = prev.size ?? [0.45, 0.35, 0.2];
                                  return { ...prev, size: [sz[0], sz[1], Math.max(0.05, fromDisp(val))] };
                                })
                              }
                            />
                          </label>
                        </div>
                      )}

                      <div className="grid-3">
                        <label className="field">
                          <span style={{ color: '#f87171' }}>Pos X ({unitSuffix})</span>
                          <NumberInput
                            decimals={3}
                            accentColor="#ef4444"
                            value={toDisp(selectedLight.center[0])}
                            onChange={(val) =>
                              updateLight(selectedLight.id, (prev) => ({
                                ...prev,
                                center: [fromDisp(val), prev.center[1], prev.center[2]],
                              }))
                            }
                          />
                        </label>
                        <label className="field">
                          <span style={{ color: '#4ade80' }}>Pos Y ({unitSuffix})</span>
                          <NumberInput
                            decimals={3}
                            accentColor="#22c55e"
                            value={toDisp(selectedLight.center[1])}
                            onChange={(val) =>
                              updateLight(selectedLight.id, (prev) => ({
                                ...prev,
                                center: [prev.center[0], fromDisp(val), prev.center[2]],
                              }))
                            }
                          />
                        </label>
                        <label className="field">
                          <span style={{ color: '#60a5fa' }}>Height Z ({unitSuffix})</span>
                          <NumberInput
                            decimals={3}
                            accentColor="#3b82f6"
                            value={toDisp(selectedLight.center[2])}
                            onChange={(val) =>
                              updateLight(selectedLight.id, (prev) => ({
                                ...prev,
                                center: [prev.center[0], prev.center[1], fromDisp(val)],
                              }))
                            }
                          />
                        </label>
                      </div>

                      <div className="grid-2">
                        <label className="field">
                          Clap Action Override
                          <select
                            value={selectedLight.actionOverride ?? 'default'}
                            onChange={(e) =>
                              updateLight(selectedLight.id, {
                                actionOverride:
                                  e.target.value === 'default'
                                    ? null
                                    : (e.target.value as LightActionMode),
                              })
                            }
                          >
                            <option value="default">
                              Use Floor Default ({activeFloor.clapAction})
                            </option>
                            <option value="toggle">Toggle On/Off</option>
                            <option value="turn_on">Turn On Only</option>
                            <option value="turn_off">Turn Off Only</option>
                          </select>
                        </label>
                        <label className="field">
                          Clap Count Override
                          <select
                            value={
                              selectedLight.clapCountOverride === null ||
                              selectedLight.clapCountOverride === undefined
                                ? 'default'
                                : String(selectedLight.clapCountOverride)
                            }
                            onChange={(e) =>
                              updateLight(selectedLight.id, {
                                clapCountOverride:
                                  e.target.value === 'default' ? null : Number(e.target.value),
                              })
                            }
                          >
                            <option value="default">
                              Use Floor Default ({activeFloor.clapCount} claps)
                            </option>
                            <option value="2">2 claps</option>
                            <option value="3">3 claps</option>
                            <option value="4">4 claps</option>
                            <option value="5">5 claps</option>
                          </select>
                        </label>
                      </div>

                      {(() => {
                        const floorPreset: BeepSoundPreset = activeFloor.speakerBeepPreset ?? 'classic';
                        const floorPresetLabel =
                          BEEP_SOUND_PRESETS.find((p) => p.value === floorPreset)?.label ?? floorPreset;
                        const effectivePreset: BeepSoundPreset =
                          selectedLight.beepPresetOverride ?? floorPreset;
                        const selCam =
                          activeFloor.cameras.find((c) => c.id === selectedCameraId) ?? null;
                        const rtspCam =
                          (selCam?.sourceType === 'rtsp'
                            ? selCam
                            : activeFloor.cameras.find((c) => c.sourceType === 'rtsp')) ?? null;
                        return (
                          <label className="field">
                            Confirm Beep Override
                            <div className="row">
                              <select
                                value={selectedLight.beepPresetOverride ?? 'default'}
                                onChange={(e) =>
                                  updateLight(selectedLight.id, {
                                    beepPresetOverride:
                                      e.target.value === 'default'
                                        ? null
                                        : (e.target.value as BeepSoundPreset),
                                  })
                                }
                                style={{ flex: 1, minWidth: 0 }}
                              >
                                <option value="default">
                                  Use Floor Default ({floorPresetLabel})
                                </option>
                                {BEEP_SOUND_PRESETS.map((p) => (
                                  <option key={p.value} value={p.value}>
                                    {p.label}
                                  </option>
                                ))}
                              </select>
                              {rtspCam && (
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={effectivePreset === 'silent'}
                                  onClick={() => {
                                    void fetch(
                                      apiUrl(`/api/cameras/${encodeURIComponent(rtspCam.id)}/speaker/beep`),
                                      {
                                        method: 'POST',
                                        headers: { 'content-type': 'application/json' },
                                        body: JSON.stringify({
                                          cue: 'confirm',
                                          preset: effectivePreset,
                                          asyncPlay: false,
                                        }),
                                      },
                                    ).catch(() => {});
                                  }}
                                  title={`Preview confirm beep on ${rtspCam.name}`}
                                >
                                  <Volume2 size={14} /> Test
                                </button>
                              )}
                            </div>
                          </label>
                        );
                      })()}
                    </div>
                  );
                })()}
              </div>

              {/* Auto-Detected Rooms */}
              <div className="card">
                <div className="card-title">
                  <span>Detected Rooms ({activeFloor.rooms.length})</span>
                  <button
                    className="btn"
                    style={{ padding: '4px 9px', fontSize: 12 }}
                    onClick={() =>
                      mutateActiveFloor((prev) => ({
                        ...prev,
                        rooms: detectEnclosedRooms(prev.walls, prev.rooms),
                      }))
                    }
                  >
                    Re-detect
                  </button>
                </div>
                {activeFloor.rooms.length === 0 ? (
                  <div className="muted">
                    Draw closed walls (or use <b>Room Box</b> / <b>Divider</b> in the 2D Blueprint) to
                    auto-detect named rooms.
                  </div>
                ) : (
                  activeFloor.rooms.map((r) => {
                    const { area } = polygonAreaAndCentroid(r.polygon);
                    const count = lightsByRoom.get(r.id)?.length ?? 0;
                    return (
                      <div
                        key={r.id}
                        className={`list-item ${selectedRoomId === r.id ? 'selected' : ''}`}
                        onClick={() => setSelectedRoomId((prev) => (prev === r.id ? null : r.id))}
                      >
                        <div className="row" style={{ flex: 1, minWidth: 0, flexWrap: 'nowrap' }}>
                          <input
                            type="color"
                            value={r.color}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              mutateActiveFloor((prev) => ({
                                ...prev,
                                rooms: prev.rooms.map((rm) =>
                                  rm.id === r.id ? { ...rm, color: e.target.value } : rm,
                                ),
                              }))
                            }
                            style={{ width: 26, height: 26, padding: 1, minHeight: 26, flexShrink: 0 }}
                          />
                          <input
                            value={r.name}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              mutateActiveFloor((prev) => ({
                                ...prev,
                                rooms: prev.rooms.map((rm) =>
                                  rm.id === r.id ? { ...rm, name: e.target.value } : rm,
                                ),
                              }))
                            }
                            style={{ flex: 1, minWidth: 0, padding: '4px 7px' }}
                          />
                        </div>
                        <span className="muted mono" style={{ flexShrink: 0 }}>
                          {formatArea(area, activeFloor.units)} • {count}L
                        </span>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Walls & Dividers Manual Entry */}
              <div className="card">
                <div className="card-title">
                  <span>Walls &amp; Dividers ({activeFloor.walls.length})</span>
                  <button className="btn primary" onClick={openAddWallForm}>
                    <Plus size={14} /> Add Wall
                  </button>
                </div>

                {showAddWallForm && (
                  <div
                    className="card"
                    style={{ background: 'var(--panel-alt)', borderColor: 'var(--accent)' }}
                  >
                    <div className="segmented">
                      <button
                        type="button"
                        className={`seg-btn ${addWallMode === 'length_angle' ? 'active' : ''}`}
                        onClick={() => setAddWallMode('length_angle')}
                      >
                        Start + Length &amp; Angle
                      </button>
                      <button
                        type="button"
                        className={`seg-btn ${addWallMode === 'coords' ? 'active' : ''}`}
                        onClick={() => setAddWallMode('coords')}
                      >
                        Start &amp; End Coords
                      </button>
                    </div>

                    <div className="grid-2">
                      <label className="field">
                        Start X ({unitSuffix})
                        <NumberInput
                          decimals={3}
                          value={toDisp(newWallStartM[0])}
                          onChange={(v) => setNewWallStartM((prev) => [fromDisp(v), prev[1]])}
                        />
                      </label>
                      <label className="field">
                        Start Y ({unitSuffix})
                        <NumberInput
                          decimals={3}
                          value={toDisp(newWallStartM[1])}
                          onChange={(v) => setNewWallStartM((prev) => [prev[0], fromDisp(v)])}
                        />
                      </label>
                    </div>

                    {addWallMode === 'length_angle' ? (
                      <>
                        <div className="grid-2">
                          <label className="field">
                            Length ({unitSuffix})
                            <NumberInput
                              min={isImperial ? 0.2 : 0.05}
                              max={isImperial ? 300 : 100}
                              decimals={3}
                              value={toDisp(newWallLengthM)}
                              onChange={(v) => setNewWallLengthM(Math.max(0.05, fromDisp(v)))}
                            />
                          </label>
                          <label className="field">
                            Angle (°)
                            <NumberInput
                              min={0}
                              max={360}
                              decimals={2}
                              value={newWallAngleDeg}
                              onChange={(v) => setNewWallAngleDeg(((v % 360) + 360) % 360)}
                            />
                          </label>
                        </div>
                        <div className="row" style={{ gap: 6 }}>
                          {[
                            { deg: 0, label: '0° E' },
                            { deg: 90, label: '90° N' },
                            { deg: 180, label: '180° W' },
                            { deg: 270, label: '270° S' },
                          ].map((dir) => (
                            <button
                              key={dir.deg}
                              type="button"
                              className={`btn ${Math.abs(newWallAngleDeg - dir.deg) < 0.5 ? 'primary' : ''}`}
                              style={{ padding: '4px 8px', fontSize: 12 }}
                              onClick={() => setNewWallAngleDeg(dir.deg)}
                            >
                              {dir.label}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div className="grid-2">
                        <label className="field">
                          End X ({unitSuffix})
                          <NumberInput
                            decimals={3}
                            value={toDisp(newWallEndM[0])}
                            onChange={(v) => setNewWallEndM((prev) => [fromDisp(v), prev[1]])}
                          />
                        </label>
                        <label className="field">
                          End Y ({unitSuffix})
                          <NumberInput
                            decimals={3}
                            value={toDisp(newWallEndM[1])}
                            onChange={(v) => setNewWallEndM((prev) => [prev[0], fromDisp(v)])}
                          />
                        </label>
                      </div>
                    )}

                    <div className="grid-2">
                      <label className="field">
                        Type
                        <select
                          value={newWallKind}
                          onChange={(e) => setNewWallKind(e.target.value as 'wall' | 'divider')}
                        >
                          <option value="wall">Physical Wall</option>
                          <option value="divider">Invisible Room Divider</option>
                        </select>
                      </label>
                      {newWallKind === 'wall' && (
                        <div className="field">
                          <span>Pointing Behavior</span>
                          <ToggleSwitch
                            offTone="passthrough"
                            tone="opaque"
                            checked={newWallBlocking === 'opaque'}
                            onChange={(opaque) =>
                              setNewWallBlocking(opaque ? 'opaque' : 'pass_through')
                            }
                            offLabel="Pass-Through"
                            onLabel="Opaque"
                          />
                        </div>
                      )}
                    </div>

                    {newWallKind === 'wall' && (() => {
                      const floorThickM = activeFloor.defaultWallThicknessM ?? DEFAULT_WALL_THICKNESS_M;
                      const effectiveM = newWallThicknessM ?? floorThickM;
                      const matched =
                        newWallThicknessM === null
                          ? 'default'
                          : WALL_THICKNESS_PRESETS.find(
                              (p) => Math.abs(p.thicknessM - newWallThicknessM) < 0.0005,
                            )
                            ? String(
                                WALL_THICKNESS_PRESETS.find(
                                  (p) => Math.abs(p.thicknessM - newWallThicknessM) < 0.0005,
                                )!.thicknessM,
                              )
                            : 'custom';
                      return (
                        <div className="field">
                          <span>Wall Thickness ({Number((effectiveM / 0.0254).toFixed(2))}&quot;)</span>
                          <div className="row">
                            <select
                              value={matched}
                              onChange={(e) => {
                                if (e.target.value === 'default') setNewWallThicknessM(null);
                                else if (e.target.value !== 'custom') setNewWallThicknessM(Number(e.target.value));
                              }}
                              style={{ flex: 1, minWidth: 140 }}
                            >
                              <option value="default">
                                Floor Default ({formatWallThickness(floorThickM, activeFloor.units)})
                              </option>
                              {WALL_THICKNESS_PRESETS.map((p) => (
                                <option key={p.label} value={String(p.thicknessM)}>
                                  {p.label}
                                </option>
                              ))}
                              {matched === 'custom' && <option value="custom">Custom</option>}
                            </select>
                            <NumberInput
                              min={0}
                              max={isImperial ? 6.5 : 2}
                              decimals={3}
                              style={{ width: 92 }}
                              ariaLabel="New wall thickness"
                              value={toDisp(effectiveM)}
                              onChange={(val) =>
                                setNewWallThicknessM(Math.max(0, Math.min(2, fromDisp(val))))
                              }
                            />
                            <span className="muted">{unitSuffix}</span>
                          </div>
                        </div>
                      );
                    })()}

                    <label className="field">
                      Wall Label (optional)
                      <input
                        placeholder="e.g. North Living Wall"
                        value={newWallLabel}
                        onChange={(e) => setNewWallLabel(e.target.value)}
                      />
                    </label>

                    <div className="row">
                      <button type="button" className="btn primary" onClick={handleAddManualWall}>
                        <Plus size={14} /> Add Wall
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setShowAddWallForm(false)}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                )}

                {activeFloor.walls.length === 0 ? (
                  <div className="muted">No walls on this floor yet. Add one manually or draw in 2D Blueprint.</div>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      maxHeight: 220,
                      overflowY: 'auto',
                    }}
                  >
                    {activeFloor.walls.map((w, idx) => {
                      const lenM = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
                      const thickM = resolveWallThicknessM(
                        w,
                        activeFloor.defaultWallThicknessM ?? DEFAULT_WALL_THICKNESS_M,
                      );
                      return (
                        <div
                          key={w.id}
                          className={`list-item ${selectedWallId === w.id ? 'selected' : ''}`}
                          onClick={() => setSelectedWallId((prev) => (prev === w.id ? null : w.id))}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: 13 }}>
                              {w.label?.trim() ? w.label : `${w.kind === 'divider' ? 'Divider' : 'Wall'} #${idx + 1}`}{' '}
                              <span className="muted mono">
                                • {formatDistance(lenM, activeFloor.units)}
                                {w.kind === 'wall' && thickM > 0
                                  ? ` × ${formatWallThickness(thickM, activeFloor.units)}`
                                  : ''}
                              </span>
                            </div>
                            <div className="muted mono">
                              ({toDisp(w.a[0])}, {toDisp(w.a[1])}) → ({toDisp(w.b[0])}, {toDisp(w.b[1])}) {unitSuffix}
                            </div>
                          </div>
                          <button
                            className="btn danger"
                            style={{ flexShrink: 0 }}
                            title="Delete wall"
                            onClick={(e) => {
                              e.stopPropagation();
                              mutateActiveFloor((prev) => {
                                const nextWalls = prev.walls.filter((item) => item.id !== w.id);
                                return {
                                  ...prev,
                                  walls: nextWalls,
                                  rooms: detectEnclosedRooms(nextWalls, prev.rooms),
                                };
                              });
                              setSelectedWallId((prev) => (prev === w.id ? null : prev));
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Selected Wall Inspector */}
              {selectedWall && (() => {
                const { lengthM, angleDeg } = wallSegmentLengthAndAngleDeg(selectedWall);
                const applyEndpoint = (end: 'a' | 'b', nextPt: [number, number]) => {
                  mutateActiveFloor((prev) => {
                    const nextWalls = updateWallEndpoint(
                      prev.walls,
                      selectedWall.id,
                      end,
                      nextPt,
                      keepCornersConnected,
                    );
                    return {
                      ...prev,
                      walls: nextWalls,
                      rooms: detectEnclosedRooms(nextWalls, prev.rooms),
                    };
                  });
                };
                return (
                  <div className="card" style={{ borderColor: 'var(--accent)' }}>
                    <div className="card-title">
                      <span>
                        <Pencil size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                        Selected {selectedWall.kind === 'divider' ? 'Divider' : 'Wall'} (
                        {formatDistance(lengthM, activeFloor.units)})
                      </span>
                      <button className="btn" onClick={() => setSelectedWallId(null)}>Done</button>
                    </div>

                    <div className="grid-2">
                      <label className="field">
                        Start X ({unitSuffix})
                        <NumberInput
                          key={`${selectedWall.id}-ax-${activeFloor.units}`}
                          decimals={3}
                          value={toDisp(selectedWall.a[0])}
                          onChange={(v) => applyEndpoint('a', [fromDisp(v), selectedWall.a[1]])}
                        />
                      </label>
                      <label className="field">
                        Start Y ({unitSuffix})
                        <NumberInput
                          key={`${selectedWall.id}-ay-${activeFloor.units}`}
                          decimals={3}
                          value={toDisp(selectedWall.a[1])}
                          onChange={(v) => applyEndpoint('a', [selectedWall.a[0], fromDisp(v)])}
                        />
                      </label>
                    </div>

                    <div className="grid-2">
                      <label className="field">
                        End X ({unitSuffix})
                        <NumberInput
                          key={`${selectedWall.id}-bx-${activeFloor.units}`}
                          decimals={3}
                          value={toDisp(selectedWall.b[0])}
                          onChange={(v) => applyEndpoint('b', [fromDisp(v), selectedWall.b[1]])}
                        />
                      </label>
                      <label className="field">
                        End Y ({unitSuffix})
                        <NumberInput
                          key={`${selectedWall.id}-by-${activeFloor.units}`}
                          decimals={3}
                          value={toDisp(selectedWall.b[1])}
                          onChange={(v) => applyEndpoint('b', [selectedWall.b[0], fromDisp(v)])}
                        />
                      </label>
                    </div>

                    <div className="grid-2">
                      <label className="field">
                        Length ({unitSuffix})
                        <NumberInput
                          key={`${selectedWall.id}-len-${activeFloor.units}`}
                          min={isImperial ? 0.2 : 0.05}
                          max={isImperial ? 300 : 100}
                          decimals={3}
                          value={toDisp(lengthM)}
                          onChange={(v) => {
                            const nextLenM = Math.max(0.05, fromDisp(v));
                            applyEndpoint(
                              'b',
                              wallEndFromLengthAndAngle(selectedWall.a, nextLenM, angleDeg),
                            );
                          }}
                        />
                      </label>
                      <label className="field">
                        Angle (°)
                        <NumberInput
                          key={`${selectedWall.id}-ang`}
                          min={0}
                          max={360}
                          decimals={2}
                          value={Number(angleDeg.toFixed(2))}
                          onChange={(v) =>
                            applyEndpoint(
                              'b',
                              wallEndFromLengthAndAngle(selectedWall.a, lengthM, v),
                            )
                          }
                        />
                      </label>
                    </div>

                    <div className="row" style={{ gap: 6 }}>
                      {[
                        { deg: 0, label: '0°' },
                        { deg: 90, label: '90°' },
                        { deg: 180, label: '180°' },
                        { deg: 270, label: '270°' },
                      ].map((dir) => (
                        <button
                          key={dir.deg}
                          type="button"
                          className={`btn ${Math.abs(angleDeg - dir.deg) < 0.5 ? 'primary' : ''}`}
                          style={{ padding: '4px 8px', fontSize: 12 }}
                          onClick={() =>
                            applyEndpoint(
                              'b',
                              wallEndFromLengthAndAngle(selectedWall.a, lengthM, dir.deg),
                            )
                          }
                        >
                          {dir.label}
                        </button>
                      ))}
                      <div style={{ marginLeft: 'auto' }}>
                        <ToggleSwitch
                          compact
                          checked={keepCornersConnected}
                          onChange={setKeepCornersConnected}
                          label="Keep connected corners joined"
                        />
                      </div>
                    </div>

                    <div className="grid-2">
                      <label className="field">
                        Type
                        <select
                          value={selectedWall.kind}
                          onChange={(e) => {
                            const nextKind = e.target.value as 'wall' | 'divider';
                            mutateActiveFloor((prev) => ({
                              ...prev,
                              walls: prev.walls.map((w) =>
                                w.id === selectedWall.id
                                  ? {
                                      ...w,
                                      kind: nextKind,
                                      ...(nextKind === 'divider' ? { thicknessM: null } : {}),
                                    }
                                  : w,
                              ),
                            }));
                          }}
                        >
                          <option value="wall">Physical Wall</option>
                          <option value="divider">Invisible Room Divider</option>
                        </select>
                      </label>
                      {selectedWall.kind === 'wall' && (
                        <div className="field">
                          <span>Pointing Behavior</span>
                          <ToggleSwitch
                            offTone="passthrough"
                            tone="opaque"
                            checked={selectedWall.blocking === 'opaque'}
                            onChange={(opaque) =>
                              mutateActiveFloor((prev) => ({
                                ...prev,
                                walls: prev.walls.map((w) =>
                                  w.id === selectedWall.id
                                    ? { ...w, blocking: opaque ? 'opaque' : 'pass_through' }
                                    : w,
                                ),
                              }))
                            }
                            offLabel="Pass-Through"
                            onLabel="Opaque"
                          />
                        </div>
                      )}
                    </div>

                    {selectedWall.kind === 'wall' && (() => {
                      const floorThickM = activeFloor.defaultWallThicknessM ?? DEFAULT_WALL_THICKNESS_M;
                      const wallThickM = selectedWall.thicknessM ?? floorThickM;
                      const matchedPreset =
                        selectedWall.thicknessM === null || selectedWall.thicknessM === undefined
                          ? 'default'
                          : WALL_THICKNESS_PRESETS.find(
                              (p) => Math.abs(p.thicknessM - selectedWall.thicknessM!) < 0.0005,
                            )
                            ? String(
                                WALL_THICKNESS_PRESETS.find(
                                  (p) => Math.abs(p.thicknessM - selectedWall.thicknessM!) < 0.0005,
                                )!.thicknessM,
                              )
                            : 'custom';
                      const updateThickness = (thicknessM: number | null) =>
                        mutateActiveFloor((prev) => ({
                          ...prev,
                          walls: prev.walls.map((w) =>
                            w.id === selectedWall.id ? { ...w, thicknessM } : w,
                          ),
                        }));
                      return (
                        <div className="field">
                          <span>
                            Wall Thickness ({Number((wallThickM / 0.0254).toFixed(2))}&quot;)
                          </span>
                          <div className="row">
                            <select
                              value={matchedPreset}
                              onChange={(e) => {
                                if (e.target.value === 'default') updateThickness(null);
                                else if (e.target.value !== 'custom') updateThickness(Number(e.target.value));
                              }}
                              style={{ flex: 1, minWidth: 140 }}
                            >
                              <option value="default">
                                Floor Default ({formatWallThickness(floorThickM, activeFloor.units)})
                              </option>
                              {WALL_THICKNESS_PRESETS.map((p) => (
                                <option key={p.label} value={String(p.thicknessM)}>
                                  {p.label}
                                </option>
                              ))}
                              {matchedPreset === 'custom' && <option value="custom">Custom</option>}
                            </select>
                            <NumberInput
                              key={`${selectedWall.id}-thick-${activeFloor.units}`}
                              min={0}
                              max={isImperial ? 6.5 : 2}
                              decimals={3}
                              style={{ width: 92 }}
                              ariaLabel="Selected wall thickness"
                              value={toDisp(wallThickM)}
                              onChange={(val) =>
                                updateThickness(Math.max(0, Math.min(2, fromDisp(val))))
                              }
                            />
                            <span className="muted">{unitSuffix}</span>
                          </div>
                        </div>
                      );
                    })()}
                    <div className="row">
                      <label className="field" style={{ flex: 1 }}>
                        Wall Label (optional)
                        <input
                          placeholder="e.g. North Kitchen Wall"
                          value={selectedWall.label ?? ''}
                          onChange={(e) =>
                            mutateActiveFloor((prev) => ({
                              ...prev,
                              walls: prev.walls.map((w) =>
                                w.id === selectedWall.id ? { ...w, label: e.target.value } : w,
                              ),
                            }))
                          }
                        />
                      </label>
                      <button
                        className="btn danger"
                        style={{ alignSelf: 'flex-end' }}
                        onClick={() => {
                          mutateActiveFloor((prev) => {
                            const nextWalls = prev.walls.filter((w) => w.id !== selectedWall.id);
                            return {
                              ...prev,
                              walls: nextWalls,
                              rooms: detectEnclosedRooms(nextWalls, prev.rooms),
                            };
                          });
                          setSelectedWallId(null);
                        }}
                      >
                        <Trash2 size={14} /> Delete
                      </button>
                    </div>
                  </div>
                );
              })()}
            </>
          )}

          {tab === 'setup' && (
            <>
              <div className="segmented">
                <button
                  type="button"
                  className={`seg-btn ${setupStep === 'cameras' ? 'active' : ''}`}
                  onClick={() => setSetupStep('cameras')}
                >
                  1. Camera &amp; Feed
                </button>
                <button
                  type="button"
                  className={`seg-btn ${setupStep === 'calibration' ? 'active' : ''}`}
                  onClick={() => setSetupStep('calibration')}
                >
                  2. Calibrate Position
                </button>
              </div>

              {setupStep === 'cameras' ? (
                <CameraFeedPanel
                  floor={activeFloor}
                  selectedCameraId={selectedCameraId}
                  streamActive={mobilePane !== '3d'}
                  onSelectCamera={setSelectedCameraId}
                  onFloorUpdated={(updated) => {
                    setActiveFloor(updated);
                    upsertFloorEntry({ floor: updated, version: floorVersion + 1 });
                    setFloorVersion((v) => v + 1);
                    if (
                      selectedCameraId &&
                      !updated.cameras.some((c) => c.id === selectedCameraId)
                    ) {
                      setSelectedCameraId(updated.cameras[0]?.id ?? null);
                    }
                  }}
                />
              ) : (
                <CalibrationWizard
                  floor={activeFloor}
                  selectedCameraId={selectedCameraId}
                  calibrations={calibrations}
                  boardSpec={boardSpec}
                  onChangeBoardSpec={setBoardSpec}
                  wallRef={calibrationWallRef}
                  onChangeWallRef={setCalibrationWallRef}
                  pickingLandmark2d={pickingLandmark2d}
                  onTogglePickingLandmark2d={(active) => {
                    if (active) {
                      setViewportMode('2d');
                      setMobilePane('3d');
                    }
                    setPickingLandmark2d(active);
                  }}
                  pickedLandmark2d={pickedLandmark2d}
                  onChangeLandmarksPreview={setCalibrationLandmarksPreview}
                  onCalibrationsUpdated={() => {
                    void loadCalibrations(activeFloor.floorId);
                    void loadFloors(true);
                  }}
                />
              )}
            </>
          )}

          {tab === 'settings' && (
            <SettingsPanel
              floor={activeFloor}
              selectedCameraId={selectedCameraId}
              liveTelemetry={liveTelemetry}
              haLights={haLights}
              onRefreshHaLights={refreshHaLights}
              onUpdateFloor={updateFloor}
              onExportFloor={exportFloorJson}
              onImportFloor={importFloorJson}
              onReplayFrame={setReplayFrame}
            />
          )}
        </aside>
      </main>

      <nav className="mobile-nav" aria-label="Mobile navigation">
        <button
          className={`mobile-nav-btn ${mobilePane === '3d' ? 'active' : ''}`}
          onClick={() => setMobilePane('3d')}
        >
          <MapIcon size={18} />
          <span>Blueprint</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'control' ? 'active' : ''}`}
          onClick={() => selectTab('control')}
        >
          <Sliders size={18} />
          <span>Control</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'room' ? 'active' : ''}`}
          onClick={() => selectTab('room')}
        >
          <Layers size={18} />
          <span>Floor</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'setup' ? 'active' : ''}`}
          onClick={() => selectTab('setup')}
        >
          <Camera size={18} />
          <span>Setup</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'settings' ? 'active' : ''}`}
          onClick={() => selectTab('settings')}
        >
          <Settings size={18} />
          <span>Settings</span>
        </button>
      </nav>
    </div>
  );
}
