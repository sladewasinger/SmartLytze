import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  DoorOpen,
  FlipHorizontal,
  Image as ImageIcon,
  Lightbulb,
  Maximize2,
  Minus,
  MousePointer,
  PenLine,
  Pencil,
  Plus,
  RotateCcw,
  RotateCw,
  Ruler,
  Scissors,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  METERS_PER_FOOT,
  clipRayToOpaqueWalls,
  computeAdaptiveBlueprintGrid,
  computeFloorBounds,
  computeWallFootprintPolygon,
  computeWallSegmentBasis,
  detectEnclosedRooms,
  feetToMeters,
  findRoomForPoint,
  formatArea,
  formatDistance,
  formatScaleBarDistance,
  formatWallThickness,
  metersToFeet,
  polygonAreaAndCentroid,
  resolveWallThicknessM,
  snapBlueprintPoint,
  type CalibrationProfile,
  type FloorConfig,
  type LightFixture,
  type SnapGuide,
  type Vec2,
  type WallSegment,
  type WallSegmentCalibrationRef,
} from '@smartlytze/contracts';
import { apiUrl } from '../api';
import { NumberInput } from './NumberInput';
import { ToggleSwitch } from './ToggleSwitch';

type BlueprintTool =
  | 'select'
  | 'draw_wall'
  | 'draw_divider'
  | 'stamp_room'
  | 'punch_opening'
  | 'add_light'
  | 'scale_backdrop';

interface Props {
  floor: FloorConfig;
  calibrations: CalibrationProfile[];
  selectedWallId: string | null;
  selectedRoomId: string | null;
  selectedLightId: string | null;
  selectedCameraId: string | null;
  calibrationMode?: boolean;
  calibrationWallRef?: WallSegmentCalibrationRef | null;
  landmarkPickMode?: boolean;
  calibrationLandmarks?: Array<{ id: string; label: string; point3d: [number, number, number] }>;
  telemetry: {
    roomSpaceLandmarks: Array<[number, number, number]> | null;
    pointingRay: { origin: [number, number, number]; direction: [number, number, number] } | null;
    selectedEntityId: string | null;
    sessionToggledEntities?: string[];
  } | null;
  onUpdateFloor: (updater: (prev: FloorConfig) => FloorConfig, options?: { recordHistory?: boolean }) => void;
  onBeginDragHistory?: () => void;
  canUndo?: boolean;
  onUndo?: () => void;
  onRotateFloor?: (direction: 'cw' | 'ccw') => void;
  rotatingFloor?: boolean;
  gridVisible?: boolean;
  onChangeGridVisible?: (visible: boolean) => void;
  gridStepM?: number | null;
  onChangeGridStepM?: (stepM: number | null) => void;
  onSelectWall: (wallId: string | null) => void;
  onSelectRoom: (roomId: string | null) => void;
  onSelectLight: (lightId: string | null) => void;
  onSelectCamera?: (cameraId: string) => void;
  onChangeCalibrationWallRef?: (ref: WallSegmentCalibrationRef) => void;
  onPickLandmark2d?: (pt: { x: number; y: number; label: string; defaultHeightM: number }) => void;
  onCancelLandmarkPick?: () => void;
  onAddLightAt: (x: number, y: number, z: number) => void;
  onEditSelectedWall?: () => void;
}

function makeWallId(prefix = 'w'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function projectPointToSegment(
  pt: Vec2,
  a: Vec2,
  b: Vec2,
): { t: number; dist: number; proj: Vec2 } {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return { t: 0, dist: Math.hypot(pt[0] - a[0], pt[1] - a[1]), proj: a };
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  const proj: Vec2 = [a[0] + t * dx, a[1] + t * dy];
  return { t, dist: Math.hypot(pt[0] - proj[0], pt[1] - proj[1]), proj };
}

const MIN_PX_PER_M = 4;
const MAX_PX_PER_M = 1_000_000;

export function FloorplanBlueprint2D({
  floor,
  calibrations,
  selectedWallId,
  selectedRoomId,
  selectedLightId,
  selectedCameraId,
  calibrationMode = false,
  calibrationWallRef,
  landmarkPickMode = false,
  calibrationLandmarks = [],
  telemetry,
  onUpdateFloor,
  onBeginDragHistory,
  canUndo = false,
  onUndo,
  onRotateFloor,
  rotatingFloor = false,
  gridVisible = true,
  onChangeGridVisible,
  gridStepM = null,
  onChangeGridStepM,
  onSelectWall,
  onSelectRoom,
  onSelectLight,
  onSelectCamera,
  onChangeCalibrationWallRef,
  onPickLandmark2d,
  onCancelLandmarkPick,
  onAddLightAt,
  onEditSelectedWall,
}: Props) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [pxPerM, setPxPerM] = useState(70);
  const [pan, setPan] = useState({ x: 140, y: 440 });
  const viewRef = useRef({ pxPerM: 70, pan: { x: 140, y: 440 } });
  viewRef.current = { pxPerM, pan };
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ dist: number; midX: number; midY: number } | null>(null);
  const [tool, setTool] = useState<BlueprintTool>('select');

  // Drawing / editing states
  const [drawStart, setDrawStart] = useState<Vec2 | null>(null);
  const [cursorWorld, setCursorWorld] = useState<Vec2 | null>(null);
  const [gridSnapEnabled, setGridSnapEnabled] = useState(true);
  const [orthoSnapEnabled, setOrthoSnapEnabled] = useState(true);
  const [activeSnapGuides, setActiveSnapGuides] = useState<SnapGuide[]>([]);
  const [activeSnapAngleLabel, setActiveSnapAngleLabel] = useState<string | null>(null);
  const [customGridMode, setCustomGridMode] = useState(false);
  const [stampSizeM, setStampSizeM] = useState<{ w: number; d: number }>({ w: 4.0, d: 3.5 });
  const [openingWidthM, setOpeningWidthM] = useState(1.2);
  const [keepDividerOnOpening, setKeepDividerOnOpening] = useState(true);

  // Drag states
  const [dragState, setDragState] = useState<
    | { kind: 'pan'; startX: number; startY: number; origPan: { x: number; y: number } }
    | { kind: 'light'; lightId: string; historyRecorded?: boolean }
    | { kind: 'vertex'; endpoints: Array<{ wallId: string; end: 'a' | 'b' }>; historyRecorded?: boolean }
    | null
  >(null);

  const lastWallCountRef = useRef(floor.walls.length);
  useEffect(() => {
    if (floor.walls.length < lastWallCountRef.current) {
      setDrawStart(null);
    }
    lastWallCountRef.current = floor.walls.length;
  }, [floor.walls.length]);

  // Backdrop trace & 2-point scale states
  const [showBackdropPanel, setShowBackdropPanel] = useState(false);
  const [scalePts, setScalePts] = useState<Vec2[]>([]);
  const [scaleRealDistM, setScaleRealDistM] = useState(5.0);
  const [backdropBusy, setBackdropBusy] = useState(false);

  const isImperial = floor.units === 'ft';
  const toDisp = (m: number) => Number((isImperial ? metersToFeet(m) : m).toFixed(3));
  const fromDisp = (v: number) => Number((isImperial ? feetToMeters(v) : v).toFixed(6));

  const bounds = useMemo(
    () =>
      computeFloorBounds(
        floor.walls,
        floor.rooms,
        floor.lights,
        floor.defaultCeilingHeightM,
      ),
    [floor.walls, floor.rooms, floor.lights, floor.defaultCeilingHeightM],
  );

  // Observe container size
  useEffect(() => {
    const el = svgRef.current?.parentElement;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setSize({ w: el.clientWidth, h: el.clientHeight });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitToFloor = useCallback(() => {
    const pad = 90;
    const availW = Math.max(200, size.w - pad * 2);
    const availH = Math.max(200, size.h - pad * 2);
    const scale = Math.max(24, Math.min(180, Math.min(availW / bounds.widthX, availH / bounds.depthY)));
    setPxPerM(scale);
    setPan({
      x: size.w / 2 - bounds.centerX * scale,
      y: size.h / 2 + bounds.centerY * scale,
    });
  }, [bounds.centerX, bounds.centerY, bounds.depthY, bounds.widthX, size.h, size.w]);

  const didInitialFitRef = useRef<string | null>(null);
  useEffect(() => {
    if (size.w > 100 && didInitialFitRef.current !== floor.floorId) {
      didInitialFitRef.current = floor.floorId;
      fitToFloor();
    }
  }, [floor.floorId, fitToFloor, size.w]);

  const worldToSvg = useCallback(
    (pt: Vec2): [number, number] => [pt[0] * pxPerM + pan.x, -pt[1] * pxPerM + pan.y],
    [pan.x, pan.y, pxPerM],
  );

  const svgToWorld = useCallback(
    (sx: number, sy: number): Vec2 => [(sx - pan.x) / pxPerM, (pan.y - sy) / pxPerM],
    [pan.x, pan.y, pxPerM],
  );

  const zoomAt = useCallback((sx: number, sy: number, factor: number, panDx = 0, panDy = 0) => {
    const cur = viewRef.current;
    const nextPx = Math.max(MIN_PX_PER_M, Math.min(MAX_PX_PER_M, cur.pxPerM * factor));
    const ratio = nextPx / cur.pxPerM;
    const nextPan = {
      x: sx - (sx - cur.pan.x) * ratio + panDx,
      y: sy - (sy - cur.pan.y) * ratio + panDy,
    };
    viewRef.current = { pxPerM: nextPx, pan: nextPan };
    setPxPerM(nextPx);
    setPan(nextPan);
  }, []);

  const adaptiveGrid = useMemo(
    () => computeAdaptiveBlueprintGrid(pxPerM, floor.units),
    [pxPerM, floor.units],
  );

  const effectiveSnapStepM = useMemo(() => {
    if (gridStepM !== null && gridStepM > 0) return gridStepM;
    const baseStep = floor.units === 'ft' ? METERS_PER_FOOT * 0.5 : 0.1;
    return Math.min(baseStep, adaptiveGrid.stepM);
  }, [adaptiveGrid.stepM, floor.units, gridStepM]);

  const resolveSnap = useCallback(
    (
      raw: Vec2,
      options?: {
        anchor?: Vec2 | null;
        excludeEndpoints?: ReadonlyArray<{ wallId: string; end: 'a' | 'b' }>;
      },
    ) =>
      snapBlueprintPoint({
        raw,
        walls: floor.walls,
        pxPerM,
        gridSnap: gridSnapEnabled,
        orthoSnap: orthoSnapEnabled,
        gridStepM: effectiveSnapStepM,
        anchor: options?.anchor ?? null,
        excludeEndpoints: options?.excludeEndpoints,
        rawDecimals: adaptiveGrid.tickDecimals >= 4 ? 4 : 3,
      }),
    [
      adaptiveGrid.tickDecimals,
      effectiveSnapStepM,
      floor.walls,
      gridSnapEnabled,
      orthoSnapEnabled,
      pxPerM,
    ],
  );

  const snapPoint = useCallback(
    (raw: Vec2, anchor?: Vec2 | null): Vec2 => resolveSnap(raw, { anchor }).point,
    [resolveSnap],
  );

  const commitWalls = useCallback(
    (nextWalls: WallSegment[], recordHistory = true) => {
      onUpdateFloor(
        (prev) => ({
          ...prev,
          walls: nextWalls,
          rooms: detectEnclosedRooms(nextWalls, prev.rooms),
        }),
        { recordHistory },
      );
    },
    [onUpdateFloor],
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (e.key === 'Escape') {
        if (landmarkPickMode && onCancelLandmarkPick) {
          onCancelLandmarkPick();
          return;
        }
        setDrawStart(null);
        setActiveSnapGuides([]);
        setActiveSnapAngleLabel(null);
        if (tool !== 'select') setTool('select');
        else {
          onSelectWall(null);
          onSelectRoom(null);
          onSelectLight(null);
        }
      } else if (e.key === 'v' || e.key === 'V') setTool('select');
      else if (e.key === 'w' || e.key === 'W') {
        setDrawStart(null);
        setTool('draw_wall');
      } else if (e.key === 'd' || e.key === 'D') {
        setDrawStart(null);
        setTool('draw_divider');
      } else if (e.key === 'r' || e.key === 'R') {
        setDrawStart(null);
        setTool('stamp_room');
      } else if (e.key === 'o' || e.key === 'O') {
        setDrawStart(null);
        setTool('punch_opening');
      } else if (e.key === 'l' || e.key === 'L') {
        setDrawStart(null);
        setTool('add_light');
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && tool === 'select') {
        if (selectedWallId) {
          commitWalls(floor.walls.filter((w) => w.id !== selectedWallId));
          onSelectWall(null);
        } else if (selectedLightId) {
          const target = floor.lights.find((l) => l.id === selectedLightId);
          if (target && window.confirm(`Delete light "${target.name}"?`)) {
            onUpdateFloor((prev) => ({
              ...prev,
              lights: prev.lights.filter((l) => l.id !== target.id),
            }));
            onSelectLight(null);
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    canUndo,
    commitWalls,
    floor.lights,
    floor.walls,
    landmarkPickMode,
    onCancelLandmarkPick,
    onSelectLight,
    onSelectRoom,
    onSelectWall,
    onUndo,
    onUpdateFloor,
    selectedLightId,
    selectedWallId,
    tool,
  ]);

  const getLocalSvgPoint = (e: ReactPointerEvent<SVGSVGElement>): [number, number] | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };

  const punchOpeningInWall = (wall: WallSegment, tCenter: number) => {
    const len = Math.hypot(wall.b[0] - wall.a[0], wall.b[1] - wall.a[1]);
    if (len < 0.35) return;
    const openW = Math.min(openingWidthM, len * 0.85);
    const halfT = (openW * 0.5) / len;
    const t0 = Math.max(0, tCenter - halfT);
    const t1 = Math.min(1, tCenter + halfT);
    const p0: Vec2 = [
      Number((wall.a[0] + t0 * (wall.b[0] - wall.a[0])).toFixed(3)),
      Number((wall.a[1] + t0 * (wall.b[1] - wall.a[1])).toFixed(3)),
    ];
    const p1: Vec2 = [
      Number((wall.a[0] + t1 * (wall.b[0] - wall.a[0])).toFixed(3)),
      Number((wall.a[1] + t1 * (wall.b[1] - wall.a[1])).toFixed(3)),
    ];

    const replacements: WallSegment[] = [];
    if (Math.hypot(p0[0] - wall.a[0], p0[1] - wall.a[1]) >= 0.08) {
      replacements.push({ ...wall, id: makeWallId('w'), a: wall.a, b: p0 });
    }
    if (keepDividerOnOpening && Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) >= 0.08) {
      replacements.push({
        id: makeWallId('div'),
        a: p0,
        b: p1,
        kind: 'divider',
        blocking: 'pass_through',
        heightM: wall.heightM,
        thicknessM: null,
      });
    }
    if (Math.hypot(wall.b[0] - p1[0], wall.b[1] - p1[1]) >= 0.08) {
      replacements.push({ ...wall, id: makeWallId('w'), a: p1, b: wall.b });
    }

    const nextWalls = floor.walls.flatMap((w) => (w.id === wall.id ? replacements : [w]));
    commitWalls(nextWalls);
    onSelectWall(null);
  };

  const handleSvgPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    const local = getLocalSvgPoint(e);
    if (!local) return;
    const [sx, sy] = local;
    activePointersRef.current.set(e.pointerId, { x: sx, y: sy });

    if (activePointersRef.current.size === 2) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchRef.current = {
        dist: Math.max(dist, 1),
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
      };
      setDragState(null);
      return;
    }
    if (activePointersRef.current.size > 2) return;

    const worldRaw = svgToWorld(sx, sy);

    // Right-click ends wall drawing chain
    if (e.button === 2) {
      e.preventDefault();
      setDrawStart(null);
      return;
    }

    // Middle-click pans from any tool
    if (e.button === 1) {
      e.preventDefault();
      setDragState({ kind: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } });
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
      return;
    }

    if (landmarkPickMode && onPickLandmark2d) {
      const endTolM = 14 / pxPerM;
      for (const w of floor.walls) {
        if (w.kind !== 'wall') continue;
        for (const end of ['a', 'b'] as const) {
          const cornerPt = w[end];
          if (Math.hypot(cornerPt[0] - worldRaw[0], cornerPt[1] - worldRaw[1]) <= endTolM) {
            onPickLandmark2d({
              x: Number(cornerPt[0].toFixed(3)),
              y: Number(cornerPt[1].toFixed(3)),
              label: 'Wall Corner',
              defaultHeightM: w.heightM ?? floor.defaultCeilingHeightM,
            });
            return;
          }
        }
      }

      const baseSegTolM = 14 / pxPerM;
      let bestWall: WallSegment | null = null;
      let bestProj: Vec2 | null = null;
      let bestD = Infinity;
      for (const w of floor.walls) {
        if (w.kind !== 'wall') continue;
        const halfT = resolveWallThicknessM(w, floor.defaultWallThicknessM) * 0.5;
        const segTolM = Math.max(baseSegTolM, halfT + 4 / pxPerM);
        const proj = projectPointToSegment(worldRaw, w.a, w.b);
        if (proj.dist <= segTolM && proj.dist < bestD) {
          bestD = proj.dist;
          bestWall = w;
          bestProj = proj.proj;
        }
      }
      if (bestWall && bestProj) {
        onPickLandmark2d({
          x: Number(bestProj[0].toFixed(3)),
          y: Number(bestProj[1].toFixed(3)),
          label: 'Wall Point',
          defaultHeightM: bestWall.heightM ?? floor.defaultCeilingHeightM,
        });
        return;
      }

      const snapped = snapPoint(worldRaw);
      const room = findRoomForPoint(snapped, floor.rooms);
      onPickLandmark2d({
        x: Number(snapped[0].toFixed(3)),
        y: Number(snapped[1].toFixed(3)),
        label: room ? `${room.name} Point` : 'Room Point',
        defaultHeightM: room?.ceilingHeightM ?? floor.defaultCeilingHeightM,
      });
      return;
    }

    if (tool === 'scale_backdrop') {
      const next = [...scalePts, worldRaw];
      if (next.length >= 2) {
        const pxDist = Math.hypot(next[1][0] - next[0][0], next[1][1] - next[0][1]) * pxPerM;
        // Convert distance in current metersPerPixel back to real image pixels
        if (floor.backdrop && pxDist > 5) {
          const worldDistOld = Math.hypot(next[1][0] - next[0][0], next[1][1] - next[0][1]);
          const imagePxDist = worldDistOld / floor.backdrop.metersPerPixel;
          const realMeters =
            Number.isFinite(scaleRealDistM) && scaleRealDistM > 0.05 ? scaleRealDistM : 5.0;
          const nextMpp = realMeters / Math.max(imagePxDist, 1);
          onUpdateFloor((prev) =>
            prev.backdrop
              ? { ...prev, backdrop: { ...prev.backdrop, metersPerPixel: nextMpp } }
              : prev,
          );
        }
        setScalePts([]);
        setTool('select');
      } else {
        setScalePts(next);
      }
      return;
    }

    if (tool === 'draw_wall' || tool === 'draw_divider') {
      const snapped = snapPoint(worldRaw, drawStart);
      if (!drawStart) {
        setDrawStart(snapped);
      } else {
        const len = Math.hypot(snapped[0] - drawStart[0], snapped[1] - drawStart[1]);
        if (len >= 0.08) {
          const seg: WallSegment = {
            id: makeWallId(tool === 'draw_divider' ? 'div' : 'w'),
            a: drawStart,
            b: snapped,
            kind: tool === 'draw_divider' ? 'divider' : 'wall',
            blocking: tool === 'draw_divider' ? 'pass_through' : 'opaque',
            heightM: null,
          };
          commitWalls([...floor.walls, seg]);
          setDrawStart(null);
          setActiveSnapGuides([]);
          setActiveSnapAngleLabel(null);
          setTool('select');
          onSelectWall(seg.id);
          onSelectLight(null);
          onSelectRoom(null);
        }
      }
      return;
    }

    if (tool === 'stamp_room') {
      const snapped = snapPoint(worldRaw);
      const x0 = snapped[0];
      const y0 = snapped[1];
      const x1 = Number((x0 + stampSizeM.w).toFixed(3));
      const y1 = Number((y0 + stampSizeM.d).toFixed(3));
      const rectWalls: WallSegment[] = [
        { id: makeWallId('w'), a: [x0, y0], b: [x1, y0], kind: 'wall', blocking: 'opaque', heightM: null },
        { id: makeWallId('w'), a: [x1, y0], b: [x1, y1], kind: 'wall', blocking: 'opaque', heightM: null },
        { id: makeWallId('w'), a: [x1, y1], b: [x0, y1], kind: 'wall', blocking: 'opaque', heightM: null },
        { id: makeWallId('w'), a: [x0, y1], b: [x0, y0], kind: 'wall', blocking: 'opaque', heightM: null },
      ];
      commitWalls([...floor.walls, ...rectWalls]);
      setTool('select');
      return;
    }

    if (tool === 'punch_opening') {
      const baseTolM = 14 / pxPerM;
      let bestWall: WallSegment | null = null;
      let bestT = 0.5;
      let bestD = Infinity;
      for (const w of floor.walls) {
        if (w.kind !== 'wall') continue;
        const halfT = resolveWallThicknessM(w, floor.defaultWallThicknessM) * 0.5;
        const hitTolM = Math.max(baseTolM, halfT + 4 / pxPerM);
        const proj = projectPointToSegment(worldRaw, w.a, w.b);
        if (proj.dist < hitTolM && proj.dist < bestD) {
          bestD = proj.dist;
          bestWall = w;
          bestT = proj.t;
        }
      }
      if (bestWall) {
        punchOpeningInWall(bestWall, bestT);
      }
      return;
    }

    if (tool === 'add_light') {
      const snapped = snapPoint(worldRaw);
      const room = findRoomForPoint(snapped, floor.rooms);
      const ceil = room?.ceilingHeightM ?? floor.defaultCeilingHeightM;
      onAddLightAt(Number(snapped[0].toFixed(3)), Number(snapped[1].toFixed(3)), Number((ceil - 0.1).toFixed(3)));
      setTool('select');
      return;
    }

    // Select tool hit testing:
    // 1. Lights (screen-pixel consistent across all zoom levels)
    const lightHitScreenM = 20 / pxPerM;
    for (const light of floor.lights) {
      let hit = false;
      if (light.shape === 'box') {
        const sz = light.size ?? [0.4, 0.4, 0.2];
        const pad = 8 / pxPerM;
        hit =
          Math.abs(light.center[0] - worldRaw[0]) <= sz[0] * 0.5 + pad &&
          Math.abs(light.center[1] - worldRaw[1]) <= sz[1] * 0.5 + pad;
      } else {
        const visualRadiusM = Math.max(20, Math.min(28, (light.radius ?? 0.22) * pxPerM + 6)) / pxPerM;
        hit = Math.hypot(light.center[0] - worldRaw[0], light.center[1] - worldRaw[1]) <= Math.max(lightHitScreenM, visualRadiusM);
      }
      if (hit) {
        onSelectLight(light.id);
        onSelectWall(null);
        onSelectRoom(null);
        setDragState({ kind: 'light', lightId: light.id, historyRecorded: false });
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        return;
      }
    }

    // 2. Selected wall endpoint handles
    if (selectedWallId) {
      const selWall = floor.walls.find((w) => w.id === selectedWallId);
      if (selWall) {
        const vHitM = 14 / pxPerM;
        for (const end of ['a', 'b'] as const) {
          const pt = selWall[end];
          if (Math.hypot(pt[0] - worldRaw[0], pt[1] - worldRaw[1]) <= vHitM) {
            const endpoints: Array<{ wallId: string; end: 'a' | 'b' }> = [];
            if (e.altKey) {
              endpoints.push({ wallId: selWall.id, end });
            } else {
              for (const w of floor.walls) {
                if (Math.hypot(w.a[0] - pt[0], w.a[1] - pt[1]) <= 0.06) {
                  endpoints.push({ wallId: w.id, end: 'a' });
                }
                if (Math.hypot(w.b[0] - pt[0], w.b[1] - pt[1]) <= 0.06) {
                  endpoints.push({ wallId: w.id, end: 'b' });
                }
              }
            }
            setDragState({ kind: 'vertex', endpoints, historyRecorded: false });
            (e.currentTarget as Element).setPointerCapture(e.pointerId);
            return;
          }
        }
      }
    }

    // 3. Wall segment hit test (respects wall thickness)
    const baseWallHitM = 12 / pxPerM;
    let hitWall: WallSegment | null = null;
    let bestWallD = Infinity;
    for (const w of floor.walls) {
      if (calibrationMode && w.kind !== 'wall') continue;
      const halfT = resolveWallThicknessM(w, floor.defaultWallThicknessM) * 0.5;
      const wallHitM = Math.max(baseWallHitM, halfT + 4 / pxPerM);
      const proj = projectPointToSegment(worldRaw, w.a, w.b);
      if (proj.dist < wallHitM && proj.dist < bestWallD) {
        bestWallD = proj.dist;
        hitWall = w;
      }
    }
    if (hitWall) {
      onSelectWall(hitWall.id);
      onSelectLight(null);
      onSelectRoom(null);
      if (calibrationMode && hitWall.kind === 'wall' && onChangeCalibrationWallRef) {
        onChangeCalibrationWallRef({
          wallId: hitWall.id,
          flipSide:
            calibrationWallRef?.wallId === hitWall.id ? calibrationWallRef.flipSide : false,
          horizontalFromCornerM: calibrationWallRef?.horizontalFromCornerM ?? 0.5,
          heightAboveFloorM: calibrationWallRef?.heightAboveFloorM ?? 1.0,
          wallOffsetM: calibrationWallRef?.wallOffsetM ?? 0.005,
        });
      }
      return;
    }

    // 4. Camera icon hit test
    const camHitM = 14 / pxPerM;
    for (const cal of calibrations) {
      if (!cal.extrinsics) continue;
      const [cx, cy] = cal.extrinsics.cameraPositionRoom;
      if (Math.hypot(cx - worldRaw[0], cy - worldRaw[1]) <= camHitM && onSelectCamera) {
        onSelectCamera(cal.cameraId);
        return;
      }
    }

    // 5. Room polygon hit test
    const hitRoom = findRoomForPoint(worldRaw, floor.rooms);
    if (hitRoom) {
      onSelectRoom(hitRoom.id);
      onSelectWall(null);
      onSelectLight(null);
    } else {
      onSelectWall(null);
      onSelectRoom(null);
      onSelectLight(null);
    }

    // Start panning on empty background drag
    setDragState({ kind: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } });
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };

  const handleSvgPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const local = getLocalSvgPoint(e);
    if (!local) return;
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: local[0], y: local[1] });
    }
    if (activePointersRef.current.size === 2 && pinchRef.current) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      if (pinchRef.current.dist > 5 && dist > 5) {
        zoomAt(
          pinchRef.current.midX,
          pinchRef.current.midY,
          dist / pinchRef.current.dist,
          midX - pinchRef.current.midX,
          midY - pinchRef.current.midY,
        );
      }
      pinchRef.current = { dist: Math.max(dist, 1), midX, midY };
      return;
    }

    const worldRaw = svgToWorld(local[0], local[1]);
    if (tool === 'draw_wall' || tool === 'draw_divider') {
      const snapRes = resolveSnap(worldRaw, { anchor: drawStart });
      setCursorWorld(snapRes.point);
      setActiveSnapGuides(snapRes.guides);
      setActiveSnapAngleLabel(snapRes.snappedAngleLabel);
    } else {
      setCursorWorld(snapPoint(worldRaw));
      if (dragState?.kind !== 'vertex') {
        setActiveSnapGuides([]);
        setActiveSnapAngleLabel(null);
      }
    }

    if (!dragState) return;
    if (dragState.kind === 'pan') {
      setPan({
        x: dragState.origPan.x + (e.clientX - dragState.startX),
        y: dragState.origPan.y + (e.clientY - dragState.startY),
      });
    } else if (dragState.kind === 'light') {
      if (!dragState.historyRecorded) {
        onBeginDragHistory?.();
        setDragState((prev) =>
          prev && prev.kind === 'light' ? { ...prev, historyRecorded: true } : prev,
        );
      }
      const snapped = snapPoint(worldRaw);
      const dec = adaptiveGrid.stepM < 0.001 ? 4 : 3;
      onUpdateFloor(
        (prev) => ({
          ...prev,
          lights: prev.lights.map((l) =>
            l.id === dragState.lightId
              ? { ...l, center: [Number(snapped[0].toFixed(dec)), Number(snapped[1].toFixed(dec)), l.center[2]] }
              : l,
          ),
        }),
        { recordHistory: false },
      );
    } else if (dragState.kind === 'vertex') {
      if (!dragState.historyRecorded) {
        onBeginDragHistory?.();
        setDragState((prev) =>
          prev && prev.kind === 'vertex' ? { ...prev, historyRecorded: true } : prev,
        );
      }
      const firstEp = dragState.endpoints[0];
      const anchorWall = firstEp ? floor.walls.find((w) => w.id === firstEp.wallId) : null;
      const vertexAnchor = anchorWall
        ? firstEp.end === 'a'
          ? anchorWall.b
          : anchorWall.a
        : null;
      const snapRes = resolveSnap(worldRaw, {
        anchor: vertexAnchor,
        excludeEndpoints: dragState.endpoints,
      });
      const snapped = snapRes.point;
      setActiveSnapGuides(snapRes.guides);
      setActiveSnapAngleLabel(snapRes.snappedAngleLabel);
      onUpdateFloor(
        (prev) => {
          const nextWalls = prev.walls.map((w) => {
            let next = w;
            for (const ep of dragState.endpoints) {
              if (ep.wallId === w.id) {
                next = ep.end === 'a' ? { ...next, a: snapped } : { ...next, b: snapped };
              }
            }
            return next;
          });
          return { ...prev, walls: nextWalls };
        },
        { recordHistory: false },
      );
    }
  };

  const handleSvgPointerUp = (e?: ReactPointerEvent<SVGSVGElement>) => {
    if (e) {
      activePointersRef.current.delete(e.pointerId);
    } else {
      activePointersRef.current.clear();
    }
    if (activePointersRef.current.size < 2) {
      pinchRef.current = null;
    }
    if (dragState?.kind === 'vertex') {
      // Re-run room auto-detection once vertex drag finishes
      commitWalls(floor.walls, false);
      setActiveSnapGuides([]);
      setActiveSnapAngleLabel(null);
    }
    setDragState(null);
  };

  const handleWheel = (e: ReactWheelEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    zoomAt(sx, sy, factor);
  };

  const handleUploadBackdrop = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBackdropBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Failed to read image'));
        reader.readAsDataURL(file);
      });
      const dims = await new Promise<{ w: number; h: number }>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
        img.onerror = () => reject(new Error('Invalid image'));
        img.src = dataUrl;
      });
      const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/backdrop`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          imageB64: dataUrl,
          imageWidthPx: dims.w,
          imageHeightPx: dims.h,
          metersPerPixel: Number((8.0 / Math.max(dims.w, 1)).toFixed(5)),
          originM: [0, 0],
          opacity: 0.45,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        onUpdateFloor(() => data.floor);
      }
    } finally {
      setBackdropBusy(false);
      e.target.value = '';
    }
  };

  const floorBounds = useMemo(
    () =>
      computeFloorBounds(
        floor.walls,
        floor.rooms,
        floor.lights,
        floor.defaultCeilingHeightM,
      ),
    [floor.walls, floor.rooms, floor.lights, floor.defaultCeilingHeightM],
  );

  // Grid lines & coordinate ticks (adaptive or user-specified fixed size)
  const { lines: gridLines, xTicks, yTicks } = useMemo(() => {
    if (!gridVisible) {
      return { lines: [], xTicks: [], yTicks: [] };
    }
    const minWorld = svgToWorld(0, size.h);
    const maxWorld = svgToWorld(size.w, 0);

    let baseStep = adaptiveGrid.stepM;
    let majorEvery = adaptiveGrid.majorEvery;
    let tickDecimals = adaptiveGrid.tickDecimals;

    if (gridStepM !== null && gridStepM > 0) {
      baseStep = gridStepM;
      const dispStep = floor.units === 'ft' ? metersToFeet(gridStepM) : gridStepM;
      const approx = (a: number, b: number) => Math.abs(a - b) < 1e-3;
      majorEvery =
        approx(dispStep, 0.25) || approx(dispStep, 0.5) || approx(dispStep, 2) ? 4 : 5;
      tickDecimals =
        dispStep < 1 ? Math.min(6, Math.max(0, Math.ceil(-Math.log10(dispStep)))) : 0;
    }

    const rawSpanCount = Math.max(
      Math.ceil((maxWorld[0] - minWorld[0]) / baseStep),
      Math.ceil((maxWorld[1] - minWorld[1]) / baseStep),
    );
    const stride = rawSpanCount > 160 ? Math.ceil(rawSpanCount / 120) : 1;
    const step = baseStep * stride;

    const labelEvery = Math.max(1, Math.ceil(64 / (step * majorEvery * pxPerM)));
    const startIdxX = Math.floor(minWorld[0] / step) - 1;
    const endIdxX = Math.ceil(maxWorld[0] / step) + 1;
    const startIdxY = Math.floor(minWorld[1] / step) - 1;
    const endIdxY = Math.ceil(maxWorld[1] / step) + 1;

    const formatTick = (valM: number) => {
      const dispVal =
        floor.units === 'ft'
          ? Number(metersToFeet(valM).toFixed(tickDecimals))
          : Number(valM.toFixed(tickDecimals));
      const normalized = Object.is(dispVal, -0) ? 0 : dispVal;
      return `${normalized}${floor.units}`;
    };

    const lines: Array<{
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      major: boolean;
      axis: 'x' | 'y' | null;
      key: string;
    }> = [];
    const nextXTicks: Array<{ pos: number; label: string; key: string }> = [];
    const nextYTicks: Array<{ pos: number; label: string; key: string }> = [];

    if (endIdxX - startIdxX < 180) {
      for (let i = startIdxX; i <= endIdxX; i++) {
        const wx = i * step;
        const [sx] = worldToSvg([wx, 0]);
        lines.push({
          x1: sx,
          y1: 0,
          x2: sx,
          y2: size.h,
          major: i % majorEvery === 0,
          axis: i === 0 ? 'y' : null,
          key: `gx-${i}`,
        });
        if (i % (majorEvery * labelEvery) === 0) {
          nextXTicks.push({ pos: sx, label: formatTick(wx), key: `xt-${i}` });
        }
      }
    }
    if (endIdxY - startIdxY < 180) {
      for (let j = startIdxY; j <= endIdxY; j++) {
        const wy = j * step;
        const [, sy] = worldToSvg([0, wy]);
        lines.push({
          x1: 0,
          y1: sy,
          x2: size.w,
          y2: sy,
          major: j % majorEvery === 0,
          axis: j === 0 ? 'x' : null,
          key: `gy-${j}`,
        });
        if (j % (majorEvery * labelEvery) === 0) {
          nextYTicks.push({ pos: sy, label: formatTick(wy), key: `yt-${j}` });
        }
      }
    }
    return { lines, xTicks: nextXTicks, yTicks: nextYTicks };
  }, [adaptiveGrid, floor.units, gridStepM, gridVisible, pxPerM, size.h, size.w, svgToWorld, worldToSvg]);

  const selectedWall = floor.walls.find((w) => w.id === selectedWallId) ?? null;
  const activeCalWallId = calibrationMode ? (calibrationWallRef?.wallId ?? null) : null;
  const toggledSet = new Set(telemetry?.sessionToggledEntities ?? []);
  const [originX, originY] = worldToSvg([0, 0]);

  const scaleBarMeters = adaptiveGrid.majorStepM;
  const scaleBarPx = scaleBarMeters * pxPerM;

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative', background: '#070b12', overflow: 'hidden' }}>
      <svg
        ref={svgRef}
        width={size.w}
        height={size.h}
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
          cursor:
            landmarkPickMode || tool !== 'select'
              ? 'crosshair'
              : dragState?.kind === 'pan'
                ? 'grabbing'
                : 'default',
          userSelect: 'none',
          touchAction: 'none',
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setDrawStart(null);
        }}
        onPointerDown={handleSvgPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
        onPointerCancel={handleSvgPointerUp}
        onWheel={handleWheel}
      >
        <defs>
          <pattern
            id="opaque-wall-hatch"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width="8" height="8" fill="#1f2937" />
            <line x1="0" y1="0" x2="0" y2="8" stroke="#64748b" strokeWidth="2.4" />
          </pattern>
        </defs>
        {/* Grid */}
        <g style={{ pointerEvents: 'none' }}>
          {gridLines.map((ln) => (
            <line
              key={ln.key}
              x1={ln.x1}
              y1={ln.y1}
              x2={ln.x2}
              y2={ln.y2}
              stroke={
                ln.axis === 'y'
                  ? 'rgba(34, 197, 94, 0.28)'
                  : ln.axis === 'x'
                    ? 'rgba(239, 68, 68, 0.28)'
                    : ln.major
                      ? '#1e293b'
                      : '#111827'
              }
              strokeWidth={ln.axis ? 1.5 : ln.major ? 1.2 : 0.8}
            />
          ))}
          {/* Origin Axes (+X red, +Y green) */}
          <line x1={originX} y1={originY} x2={originX + 44} y2={originY} stroke="#ef4444" strokeWidth={2} />
          <polygon
            points={`${originX + 50},${originY} ${originX + 41},${originY - 4} ${originX + 41},${originY + 4}`}
            fill="#ef4444"
          />
          <text
            x={originX + 54}
            y={originY + 4}
            fill="#f87171"
            fontSize={12}
            fontWeight={700}
            style={{ paintOrder: 'stroke', stroke: '#070b12', strokeWidth: 3 }}
          >
            +X
          </text>
          <line x1={originX} y1={originY} x2={originX} y2={originY - 44} stroke="#22c55e" strokeWidth={2} />
          <polygon
            points={`${originX},${originY - 50} ${originX - 4},${originY - 41} ${originX + 4},${originY - 41}`}
            fill="#22c55e"
          />
          <text
            x={originX}
            y={originY - 54}
            textAnchor="middle"
            fill="#4ade80"
            fontSize={12}
            fontWeight={700}
            style={{ paintOrder: 'stroke', stroke: '#070b12', strokeWidth: 3 }}
          >
            +Y
          </text>
          <circle cx={originX} cy={originY} r={3.5} fill="#e2e8f0" stroke="#070b12" strokeWidth={1.5} />
          <text
            x={originX - 7}
            y={originY + 14}
            textAnchor="end"
            fill="#94a3b8"
            fontSize={10}
            fontWeight={600}
            style={{ paintOrder: 'stroke', stroke: '#070b12', strokeWidth: 3 }}
          >
            (0, 0)
          </text>
        </g>

        {/* Compass Labels Around Floorplan Bounds */}
        {(() => {
          const [nx, ny] = worldToSvg([floorBounds.centerX, floorBounds.maxY]);
          const [sx, sy] = worldToSvg([floorBounds.centerX, floorBounds.minY]);
          const [wx, wy] = worldToSvg([floorBounds.minX, floorBounds.centerY]);
          const [ex, ey] = worldToSvg([floorBounds.maxX, floorBounds.centerY]);
          const compassStyle = {
            paintOrder: 'stroke' as const,
            stroke: '#070b12',
            strokeWidth: 4,
            pointerEvents: 'none' as const,
          };
          return (
            <g style={{ pointerEvents: 'none' }}>
              <text x={nx} y={ny - 38} textAnchor="middle" fill="#94a3b8" fontSize={11} fontWeight={700} style={compassStyle}>
                NORTH (+Y)
              </text>
              <text x={sx} y={sy + 44} textAnchor="middle" fill="#94a3b8" fontSize={11} fontWeight={700} style={compassStyle}>
                SOUTH (-Y)
              </text>
              <text x={wx - 34} y={wy + 4} textAnchor="end" fill="#94a3b8" fontSize={11} fontWeight={700} style={compassStyle}>
                WEST (-X)
              </text>
              <text x={ex + 34} y={ey + 4} textAnchor="start" fill="#94a3b8" fontSize={11} fontWeight={700} style={compassStyle}>
                EAST (+X)
              </text>
            </g>
          );
        })()}

        {/* Coordinate Ruler Ticks */}
        <g style={{ pointerEvents: 'none' }}>
          {yTicks
            .filter((t) => t.pos >= 104 && t.pos <= size.h - 56)
            .map((t) => (
              <text
                key={t.key}
                x={8}
                y={t.pos - 3}
                textAnchor="start"
                fill="#64748b"
                fontSize={10}
                className="mono"
                style={{ paintOrder: 'stroke', stroke: '#070b12', strokeWidth: 3 }}
              >
                {t.label}
              </text>
            ))}
          {xTicks
            .filter((t) => (selectedWall ? t.pos >= 48 && t.pos <= size.w - 48 : t.pos >= 150 && t.pos <= size.w - 150))
            .map((t) => (
              <text
                key={t.key}
                x={t.pos}
                y={selectedWall ? size.h - 68 : size.h - 18}
                textAnchor="middle"
                fill="#64748b"
                fontSize={10}
                className="mono"
                style={{ paintOrder: 'stroke', stroke: '#070b12', strokeWidth: 3 }}
              >
                {t.label}
              </text>
            ))}
        </g>

        {/* Uploaded Backdrop Reference Image */}
        {floor.backdrop && floor.backdrop.visible && (() => {
          const wM = floor.backdrop.imageWidthPx * floor.backdrop.metersPerPixel;
          const hM = floor.backdrop.imageHeightPx * floor.backdrop.metersPerPixel;
          const [tlX, tlY] = worldToSvg([floor.backdrop.originM[0], floor.backdrop.originM[1] + hM]);
          const wPx = wM * pxPerM;
          const hPx = hM * pxPerM;
          const deg = floor.backdrop.rotationDeg ?? 0;
          const cxSvg = tlX + wPx / 2;
          const cySvg = tlY + hPx / 2;
          return (
            <image
              href={apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/backdrop/${encodeURIComponent(floor.backdrop.filename)}`)}
              x={tlX}
              y={tlY}
              width={wPx}
              height={hPx}
              opacity={floor.backdrop.opacity}
              transform={deg ? `rotate(${deg} ${cxSvg} ${cySvg})` : undefined}
              preserveAspectRatio="none"
            />
          );
        })()}

        {/* Auto-Detected Room Regions */}
        <g>
          {floor.rooms.map((room) => {
            const ptsStr = room.polygon.map((p) => worldToSvg(p).join(',')).join(' ');
            const { area, centroid } = polygonAreaAndCentroid(room.polygon);
            const [cx, cy] = worldToSvg(centroid);
            const isSel = room.id === selectedRoomId;
            return (
              <g key={room.id}>
                <polygon
                  points={ptsStr}
                  fill={room.color}
                  fillOpacity={isSel ? 0.22 : 0.1}
                  stroke={isSel ? room.color : 'none'}
                  strokeWidth={isSel ? 2 : 0}
                />
                <text
                  x={cx}
                  y={cy - 4}
                  textAnchor="middle"
                  fill="#e2e8f0"
                  fontSize={13}
                  fontWeight={700}
                  style={{ pointerEvents: 'none' }}
                >
                  {room.name}
                </text>
                <text
                  x={cx}
                  y={cy + 13}
                  textAnchor="middle"
                  fill="#94a3b8"
                  fontSize={11}
                  style={{ pointerEvents: 'none' }}
                >
                  {formatArea(area, floor.units)}
                </text>
              </g>
            );
          })}
        </g>

        {/* Wall & Divider Segments */}
        <g>
          {floor.walls.map((w) => {
            const [ax, ay] = worldToSvg(w.a);
            const [bx, by] = worldToSvg(w.b);
            const isSel = w.id === selectedWallId;
            const isCalWall = w.id === activeCalWallId;
            const lenM = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
            const mx = (ax + bx) / 2;
            const my = (ay + by) / 2;

            const isOpaque = w.kind === 'wall' && w.blocking === 'opaque';
            const strokeColor = isCalWall
              ? '#22c55e'
              : isSel
                ? '#38bdf8'
                : w.kind === 'divider'
                  ? '#a855f7'
                  : isOpaque
                    ? '#94a3b8'
                    : '#fde047';

            const strokeWidth = w.kind === 'divider' ? 2 : isOpaque ? 6 : 4;

            const thickM = resolveWallThicknessM(w, floor.defaultWallThicknessM);
            const thickPx = thickM * pxPerM;
            const footprint =
              w.kind === 'wall' && thickM > 0
                ? computeWallFootprintPolygon(w, floor.defaultWallThicknessM)
                : null;
            const footprintStr = footprint
              ? footprint.map((pt) => worldToSvg(pt).join(',')).join(' ')
              : null;

            let normalArrow: ReactNode = null;
            if (isCalWall && w.kind === 'wall' && lenM >= 0.05) {
              const basis = computeWallSegmentBasis(
                w,
                floor.defaultCeilingHeightM,
                calibrationWallRef?.flipSide ?? false,
              );
              const nEndWorld: Vec2 = [
                (w.a[0] + w.b[0]) / 2 + basis.normalIntoRoom[0] * 0.75,
                (w.a[1] + w.b[1]) / 2 + basis.normalIntoRoom[1] * 0.75,
              ];
              const [nx, ny] = worldToSvg(nEndWorld);
              normalArrow = (
                <g>
                  <line x1={mx} y1={my} x2={nx} y2={ny} stroke="#22c55e" strokeWidth={3} />
                  <circle cx={nx} cy={ny} r={5} fill="#22c55e" />
                </g>
              );
            }

            return (
              <g key={w.id}>
                {footprintStr ? (
                  <>
                    <polygon
                      points={footprintStr}
                      fill={
                        isOpaque
                          ? 'url(#opaque-wall-hatch)'
                          : isCalWall
                            ? '#22c55e'
                            : isSel
                              ? '#38bdf8'
                              : '#fde047'
                      }
                      fillOpacity={isOpaque ? 0.92 : isCalWall || isSel ? 0.26 : 0.18}
                      stroke={strokeColor}
                      strokeOpacity={isOpaque || isSel || isCalWall ? 1 : 0.72}
                      strokeWidth={isSel || isCalWall ? 1.8 : 1.2}
                      strokeLinejoin="miter"
                    />
                    {thickPx < 3 && (
                      <line
                        x1={ax}
                        y1={ay}
                        x2={bx}
                        y2={by}
                        stroke={isOpaque && !isSel && !isCalWall ? '#64748b' : strokeColor}
                        strokeOpacity={w.kind === 'wall' && !isOpaque && !isSel && !isCalWall ? 0.72 : 1}
                        strokeWidth={isOpaque ? 3 : 2}
                        strokeLinecap="round"
                      />
                    )}
                    {(isSel || isCalWall || thickPx >= 12) && (
                      <line
                        x1={ax}
                        y1={ay}
                        x2={bx}
                        y2={by}
                        stroke={strokeColor}
                        strokeOpacity={0.5}
                        strokeWidth={1}
                        strokeDasharray="4 4"
                      />
                    )}
                  </>
                ) : (
                  <line
                    x1={ax}
                    y1={ay}
                    x2={bx}
                    y2={by}
                    stroke={isOpaque && !isSel && !isCalWall ? '#64748b' : strokeColor}
                    strokeOpacity={w.kind === 'wall' && !isOpaque && !isSel && !isCalWall ? 0.72 : 1}
                    strokeWidth={strokeWidth}
                    strokeDasharray={w.kind === 'divider' ? '6 5' : undefined}
                    strokeLinecap="round"
                  />
                )}
                {normalArrow}
                {w.kind === 'wall' && lenM >= 0.05 && (() => {
                  const lenPx = Math.hypot(bx - ax, by - ay);
                  if (lenPx < 44 && !isSel && !isCalWall) return null;
                  const txW = (w.b[0] - w.a[0]) / lenM;
                  const tyW = (w.b[1] - w.a[1]) / lenM;
                  let nxW = -tyW;
                  let nyW = txW;
                  const midXW = (w.a[0] + w.b[0]) / 2;
                  const midYW = (w.a[1] + w.b[1]) / 2;
                  if ((midXW - floorBounds.centerX) * nxW + (midYW - floorBounds.centerY) * nyW < 0) {
                    nxW = -nxW;
                    nyW = -nyW;
                  }
                  const nsx = nxW;
                  const nsy = -nyW;
                  const tsx = (bx - ax) / Math.max(lenPx, 1e-6);
                  const tsy = (by - ay) / Math.max(lenPx, 1e-6);
                  const halfTPx = thickPx * 0.5;
                  const offPx = halfTPx + 18;
                  const dAx = ax + nsx * offPx;
                  const dAy = ay + nsy * offPx;
                  const dBx = bx + nsx * offPx;
                  const dBy = by + nsy * offPx;
                  const dMx = (dAx + dBx) / 2;
                  const dMy = (dAy + dBy) / 2;
                  const tickIn = halfTPx + 3;
                  const tickOut = offPx + 4;
                  const aLen = Math.min(7, lenPx * 0.2);
                  const aHalfW = 3;
                  let deg = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
                  if (deg > 90) deg -= 180;
                  if (deg <= -90) deg += 180;
                  const dimColor = isCalWall ? '#22c55e' : isSel ? '#38bdf8' : '#94a3b8';
                  const lenText = formatDistance(lenM, floor.units);
                  const pillW = Math.max(40, lenText.length * 6.8 + 12);
                  return (
                    <g style={{ pointerEvents: 'none' }} opacity={isSel || isCalWall ? 0.96 : 0.78}>
                      <line
                        x1={ax + nsx * tickIn}
                        y1={ay + nsy * tickIn}
                        x2={ax + nsx * tickOut}
                        y2={ay + nsy * tickOut}
                        stroke={dimColor}
                        strokeWidth={1}
                        strokeOpacity={0.65}
                      />
                      <line
                        x1={bx + nsx * tickIn}
                        y1={by + nsy * tickIn}
                        x2={bx + nsx * tickOut}
                        y2={by + nsy * tickOut}
                        stroke={dimColor}
                        strokeWidth={1}
                        strokeOpacity={0.65}
                      />
                      <line x1={dAx} y1={dAy} x2={dBx} y2={dBy} stroke={dimColor} strokeWidth={1.2} />
                      <polygon
                        points={`${dAx},${dAy} ${dAx + tsx * aLen + nsx * aHalfW},${dAy + tsy * aLen + nsy * aHalfW} ${dAx + tsx * aLen - nsx * aHalfW},${dAy + tsy * aLen - nsy * aHalfW}`}
                        fill={dimColor}
                      />
                      <polygon
                        points={`${dBx},${dBy} ${dBx - tsx * aLen + nsx * aHalfW},${dBy - tsy * aLen + nsy * aHalfW} ${dBx - tsx * aLen - nsx * aHalfW},${dBy - tsy * aLen - nsy * aHalfW}`}
                        fill={dimColor}
                      />
                      <g transform={`rotate(${deg} ${dMx} ${dMy})`}>
                        <rect
                          x={dMx - pillW / 2}
                          y={dMy - 8.5}
                          width={pillW}
                          height={17}
                          rx={4}
                          fill="rgba(7,11,18,0.92)"
                          stroke={dimColor}
                          strokeWidth={0.9}
                        />
                        <text
                          x={dMx}
                          y={dMy + 3.5}
                          textAnchor="middle"
                          fill={isSel ? '#7dd3fc' : '#e2e8f0'}
                          fontSize={10.5}
                          fontWeight={600}
                          className="mono"
                        >
                          {lenText}
                        </text>
                      </g>
                    </g>
                  );
                })()}
                {(isSel || isCalWall) && (
                  <>
                    <circle cx={ax} cy={ay} r={6} fill="#0f172a" stroke={strokeColor} strokeWidth={2.5} />
                    <circle cx={bx} cy={by} r={6} fill="#0f172a" stroke={strokeColor} strokeWidth={2.5} />
                  </>
                )}
              </g>
            );
          })}
        </g>

        {/* CAD Alignment & Snap Guides */}
        {activeSnapGuides.length > 0 && (
          <g style={{ pointerEvents: 'none' }}>
            {activeSnapGuides.map((guide, gIdx) => {
              const [fx, fy] = worldToSvg(guide.from);
              const [tx, ty] = worldToSvg(guide.to);
              if (guide.kind === 'endpoint') {
                return (
                  <circle
                    key={`sg-${gIdx}`}
                    cx={tx}
                    cy={ty}
                    r={8}
                    fill="none"
                    stroke="#22c55e"
                    strokeWidth={2}
                  />
                );
              }
              const isCornerAlign = guide.kind === 'align_x' || guide.kind === 'align_y';
              const stroke = isCornerAlign ? '#f59e0b' : '#22c55e';
              return (
                <g key={`sg-${gIdx}`}>
                  <line
                    x1={fx}
                    y1={fy}
                    x2={tx}
                    y2={ty}
                    stroke={stroke}
                    strokeWidth={1.5}
                    strokeDasharray="4 4"
                  />
                  {isCornerAlign && <circle cx={fx} cy={fy} r={4} fill="#f59e0b" />}
                </g>
              );
            })}
          </g>
        )}

        {/* Drawing / Stamp / Scale Preview */}
        {drawStart && cursorWorld && (tool === 'draw_wall' || tool === 'draw_divider') && (() => {
          const [ax, ay] = worldToSvg(drawStart);
          const [bx, by] = worldToSvg(cursorWorld);
          const len = Math.hypot(cursorWorld[0] - drawStart[0], cursorWorld[1] - drawStart[1]);
          const badgeText = activeSnapAngleLabel
            ? `${formatDistance(len, floor.units)} • ${activeSnapAngleLabel}`
            : formatDistance(len, floor.units);
          const badgeW = Math.max(72, badgeText.length * 7 + 16);
          const previewPoly =
            tool === 'draw_wall'
              ? computeWallFootprintPolygon(
                  { a: drawStart, b: cursorWorld, kind: 'wall', thicknessM: null },
                  floor.defaultWallThicknessM,
                )
              : null;
          return (
            <g style={{ pointerEvents: 'none' }}>
              {previewPoly && (
                <polygon
                  points={previewPoly.map((p) => worldToSvg(p).join(',')).join(' ')}
                  fill="rgba(56, 189, 248, 0.22)"
                  stroke="#38bdf8"
                  strokeWidth={1.2}
                />
              )}
              <line
                x1={ax}
                y1={ay}
                x2={bx}
                y2={by}
                stroke={tool === 'draw_divider' ? '#c084fc' : '#38bdf8'}
                strokeWidth={3}
                strokeDasharray="6 4"
              />
              <circle cx={ax} cy={ay} r={5} fill="#38bdf8" />
              <circle cx={bx} cy={by} r={5} fill="#38bdf8" />
              <rect
                x={(ax + bx) / 2 - badgeW / 2}
                y={(ay + by) / 2 - 22}
                width={badgeW}
                height={18}
                rx={5}
                fill="rgba(11,15,23,0.92)"
                stroke={activeSnapAngleLabel ? '#22c55e' : '#38bdf8'}
              />
              <text
                x={(ax + bx) / 2}
                y={(ay + by) / 2 - 9}
                textAnchor="middle"
                fill={activeSnapAngleLabel ? '#86efac' : '#7dd3fc'}
                fontSize={11}
                fontWeight={600}
              >
                {badgeText}
              </text>
            </g>
          );
        })()}

        {tool === 'stamp_room' && cursorWorld && (() => {
          const [x0, y0] = worldToSvg([cursorWorld[0], cursorWorld[1] + stampSizeM.d]);
          return (
            <rect
              x={x0}
              y={y0}
              width={stampSizeM.w * pxPerM}
              height={stampSizeM.d * pxPerM}
              fill="rgba(56, 189, 248, 0.12)"
              stroke="#38bdf8"
              strokeWidth={2}
              strokeDasharray="6 4"
              style={{ pointerEvents: 'none' }}
            />
          );
        })()}

        {tool === 'scale_backdrop' && scalePts.length === 1 && cursorWorld && (() => {
          const [ax, ay] = worldToSvg(scalePts[0]);
          const [bx, by] = worldToSvg(cursorWorld);
          return (
            <g style={{ pointerEvents: 'none' }}>
              <line x1={ax} y1={ay} x2={bx} y2={by} stroke="#22c55e" strokeWidth={2.5} strokeDasharray="5 4" />
              <circle cx={ax} cy={ay} r={6} fill="#22c55e" />
            </g>
          );
        })()}

        {/* Calibrated Cameras */}
        <g>
          {calibrations.map((cal) => {
            if (!cal.extrinsics) return null;
            const [cx, cy] = worldToSvg(cal.extrinsics.cameraPositionRoom.slice(0, 2) as Vec2);
            const fwd = cal.extrinsics.cameraForwardRoom;
            const ang = Math.atan2(-fwd[1], fwd[0]);
            const fovLen = 1.6 * pxPerM;
            const halfFov = 0.55;
            const p1: [number, number] = [cx + Math.cos(ang - halfFov) * fovLen, cy + Math.sin(ang - halfFov) * fovLen];
            const p2: [number, number] = [cx + Math.cos(ang + halfFov) * fovLen, cy + Math.sin(ang + halfFov) * fovLen];
            const isSelCam = cal.cameraId === selectedCameraId;
            return (
              <g key={cal.calibrationId}>
                <polygon
                  points={`${cx},${cy} ${p1[0]},${p1[1]} ${p2[0]},${p2[1]}`}
                  fill={cal.stale ? 'rgba(245, 158, 11, 0.12)' : 'rgba(56, 189, 248, 0.14)'}
                  stroke={cal.stale ? '#f59e0b' : '#38bdf8'}
                  strokeWidth={1}
                  strokeDasharray="4 3"
                />
                <circle
                  cx={cx}
                  cy={cy}
                  r={isSelCam ? 8 : 6}
                  fill={cal.stale ? '#f59e0b' : '#0284c7'}
                  stroke="#fff"
                  strokeWidth={2}
                />
              </g>
            );
          })}
        </g>

        {/* 3D Calibration Landmarks Preview */}
        {calibrationLandmarks.length > 0 && (
          <g style={{ pointerEvents: 'none' }}>
            {calibrationLandmarks.map((lm, idx) => {
              const [lx, ly] = worldToSvg([lm.point3d[0], lm.point3d[1]]);
              return (
                <g key={lm.id}>
                  <circle
                    cx={lx}
                    cy={ly}
                    r={9}
                    fill="#f59e0b"
                    stroke="#ffffff"
                    strokeWidth={2}
                  />
                  <text
                    x={lx}
                    y={ly - 13}
                    textAnchor="middle"
                    fill="#fef3c7"
                    fontSize={11}
                    fontWeight={700}
                    stroke="#070b12"
                    strokeWidth={3.5}
                    paintOrder="stroke"
                  >
                    #{idx + 1} {lm.label.slice(0, 14)}
                  </text>
                </g>
              );
            })}
          </g>
        )}

        {/* Lights */}
        <g>
          {floor.lights.map((l: LightFixture) => {
            const [lx, ly] = worldToSvg([l.center[0], l.center[1]]);
            const isSelected = l.id === selectedLightId;
            const isTargeted = telemetry?.selectedEntityId === l.entityId;
            const isLockedOut = toggledSet.has(l.entityId);
            const fill = isTargeted
              ? '#22c55e'
              : isSelected
                ? '#38bdf8'
                : isLockedOut
                  ? '#a855f7'
                  : '#facc15';
            return (
              <g key={l.id} opacity={l.enabled ? 1 : 0.35}>
                {isLockedOut && (
                  <circle cx={lx} cy={ly} r={14} fill="none" stroke="#a855f7" strokeWidth={2} strokeDasharray="3 3" />
                )}
                {l.shape === 'sphere' ? (
                  <circle
                    cx={lx}
                    cy={ly}
                    r={Math.max(8, Math.min(24, (l.radius ?? 0.22) * pxPerM))}
                    fill={fill}
                    fillOpacity={0.8}
                    stroke="#fff"
                    strokeWidth={isSelected ? 2.5 : 1.2}
                  />
                ) : (
                  (() => {
                    const sz = l.size ?? [0.4, 0.4, 0.2];
                    const rw = Math.max(14, sz[0] * pxPerM);
                    const rh = Math.max(14, sz[1] * pxPerM);
                    return (
                      <rect
                        x={lx - rw / 2}
                        y={ly - rh / 2}
                        width={rw}
                        height={rh}
                        rx={3}
                        fill={fill}
                        fillOpacity={0.8}
                        stroke="#fff"
                        strokeWidth={isSelected ? 2.5 : 1.2}
                      />
                    );
                  })()
                )}
                <text
                  x={lx}
                  y={ly + 20}
                  textAnchor="middle"
                  fill="#cbd5e1"
                  fontSize={11}
                  fontWeight={600}
                  style={{ pointerEvents: 'none' }}
                >
                  {l.name}
                </text>
              </g>
            );
          })}
        </g>

        {/* Live Person & Clipped Pointing Ray */}
        {telemetry?.roomSpaceLandmarks && telemetry.roomSpaceLandmarks.length > 24 && (() => {
          const lms = telemetry.roomSpaceLandmarks;
          const hip: Vec2 = [(lms[23][0] + lms[24][0]) / 2, (lms[23][1] + lms[24][1]) / 2];
          const [hx, hy] = worldToSvg(hip);
          let rayEl: ReactNode = null;
          if (telemetry.pointingRay) {
            const orig = telemetry.pointingRay.origin;
            const dir = telemetry.pointingRay.direction;
            const hitDist = clipRayToOpaqueWalls(
              orig,
              dir,
              floor.walls,
              floor.defaultCeilingHeightM,
              14.0,
            );
            const [ox, oy] = worldToSvg([orig[0], orig[1]]);
            const [ex, ey] = worldToSvg([orig[0] + dir[0] * hitDist, orig[1] + dir[1] * hitDist]);
            rayEl = (
              <line
                x1={ox}
                y1={oy}
                x2={ex}
                y2={ey}
                stroke={telemetry.selectedEntityId ? '#22c55e' : '#f59e0b'}
                strokeWidth={3}
                strokeLinecap="round"
              />
            );
          }
          return (
            <g style={{ pointerEvents: 'none' }}>
              {rayEl}
              <circle cx={hx} cy={hy} r={9} fill="#38bdf8" fillOpacity={0.45} stroke="#7dd3fc" strokeWidth={2} />
            </g>
          );
        })()}
      </svg>

      {/* Top Tool Palette */}
      <div className="blueprint-toolbar">
        <button
          className={`btn ${tool === 'select' ? 'primary' : ''}`}
          onClick={() => { setDrawStart(null); setTool('select'); }}
          title="Select & Move (V)"
        >
          <MousePointer size={14} /> Select
        </button>
        <button
          className={`btn ${tool === 'draw_wall' ? 'primary' : ''}`}
          onClick={() => { setDrawStart(null); setTool('draw_wall'); }}
          title="Draw Wall (2 clicks) (W)"
        >
          <PenLine size={14} /> Wall
        </button>
        <button
          className={`btn ${tool === 'stamp_room' ? 'primary' : ''}`}
          onClick={() => { setDrawStart(null); setTool('stamp_room'); }}
          title="Stamp Measured Room Rectangle (R)"
        >
          <Square size={14} /> Room Box
        </button>
        <button
          className={`btn ${tool === 'punch_opening' ? 'primary' : ''}`}
          onClick={() => { setDrawStart(null); setTool('punch_opening'); }}
          title="Click a wall to punch an openway (O)"
        >
          <DoorOpen size={14} /> Opening
        </button>
        <button
          className={`btn ${tool === 'draw_divider' ? 'primary' : ''}`}
          onClick={() => { setDrawStart(null); setTool('draw_divider'); }}
          title="Draw Invisible Room Divider (2 clicks) (D)"
        >
          <Scissors size={14} /> Divider
        </button>
        <button
          className={`btn ${tool === 'add_light' ? 'primary' : ''}`}
          onClick={() => { setDrawStart(null); setTool('add_light'); }}
          title="Click to place light (L)"
        >
          <Lightbulb size={14} /> + Light
        </button>
        <button
          className={`btn ${showBackdropPanel ? 'primary' : ''}`}
          onClick={() => setShowBackdropPanel((v) => !v)}
          title="Reference floorplan / robot vacuum map trace"
        >
          <ImageIcon size={14} /> Trace
        </button>
        <button
          className="btn"
          disabled={!canUndo}
          onClick={() => onUndo?.()}
          title="Undo (Ctrl+Z)"
        >
          <Undo2 size={14} /> Undo
        </button>
        {onRotateFloor && (
          <>
            <button
              className="btn"
              disabled={rotatingFloor}
              onClick={() => onRotateFloor('ccw')}
              title="Rotate entire floorplan + cameras 90° counter-clockwise"
            >
              <RotateCcw size={14} />
            </button>
            <button
              className="btn"
              disabled={rotatingFloor}
              onClick={() => onRotateFloor('cw')}
              title="Rotate entire floorplan + cameras 90° clockwise"
            >
              <RotateCw size={14} /> 90°
            </button>
          </>
        )}
        <ToggleSwitch
          compact
          checked={gridSnapEnabled}
          onChange={setGridSnapEnabled}
          label="Grid Snap"
          title="Snap coordinates and lengths to grid lines (turn off for free in-between-grid lengths)"
        />
        <ToggleSwitch
          compact
          checked={orthoSnapEnabled}
          onChange={setOrthoSnapEnabled}
          label="90° Align"
          title="Snap to wall corners, cardinal 0°/90°/45° angles, perpendiculars, and corner alignment guides"
        />
        <ToggleSwitch
          compact
          checked={gridVisible}
          onChange={(v) => onChangeGridVisible?.(v)}
          label="Grid"
          title="Show or hide the blueprint grid"
        />
        {gridVisible && (() => {
          const gridPresets = isImperial
            ? [
                { label: '5 ft', stepM: feetToMeters(5) },
                { label: '2 ft', stepM: feetToMeters(2) },
                { label: '1 ft', stepM: feetToMeters(1) },
                { label: '6 in', stepM: feetToMeters(0.5) },
                { label: '3 in', stepM: feetToMeters(0.25) },
                { label: '1 in', stepM: feetToMeters(1 / 12) },
              ]
            : [
                { label: '1 m', stepM: 1 },
                { label: '0.5 m', stepM: 0.5 },
                { label: '0.25 m', stepM: 0.25 },
                { label: '10 cm', stepM: 0.1 },
                { label: '5 cm', stepM: 0.05 },
                { label: '1 cm', stepM: 0.01 },
              ];
          const matchedPreset =
            gridStepM === null
              ? 'auto'
              : gridPresets.find((p) => Math.abs(p.stepM - gridStepM) < 1e-4)?.label ?? 'custom';
          const showCustomInput = customGridMode || matchedPreset === 'custom';
          const effectiveGridStepM = gridStepM ?? adaptiveGrid.stepM;
          return (
            <div className="row" style={{ gap: 4 }}>
              <select
                aria-label="Grid spacing"
                value={showCustomInput && matchedPreset === 'auto' ? 'custom' : matchedPreset}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'auto') {
                    setCustomGridMode(false);
                    onChangeGridStepM?.(null);
                  } else if (val === 'custom') {
                    setCustomGridMode(true);
                    if (gridStepM === null) {
                      onChangeGridStepM?.(adaptiveGrid.stepM);
                    }
                  } else {
                    const preset = gridPresets.find((p) => p.label === val);
                    if (preset) {
                      setCustomGridMode(false);
                      onChangeGridStepM?.(preset.stepM);
                    }
                  }
                }}
                title="Grid line & snap spacing"
              >
                <option value="auto">Grid: Auto</option>
                {gridPresets.map((p) => (
                  <option key={p.label} value={p.label}>
                    Grid: {p.label}
                  </option>
                ))}
                <option value="custom">Grid: Custom...</option>
              </select>
              {showCustomInput && (
                <>
                  <NumberInput
                    min={isImperial ? 0.005 : 0.001}
                    max={isImperial ? 100 : 30}
                    decimals={3}
                    style={{ width: 78 }}
                    ariaLabel="Custom grid size"
                    value={toDisp(effectiveGridStepM)}
                    onChange={(v) =>
                      onChangeGridStepM?.(Math.max(0.001, Math.min(30, fromDisp(v))))
                    }
                  />
                  <span className="pill" style={{ padding: '4px 7px', minHeight: 32 }}>
                    {floor.units}
                  </span>
                </>
              )}
            </div>
          );
        })()}
      </div>

      {/* Tool contextual options */}
      {tool === 'stamp_room' && (
        <div className="blueprint-subbar">
          <span className="muted">Room size ({floor.units}):</span>
          <NumberInput
            min={isImperial ? 1 : 0.3}
            max={isImperial ? 160 : 50}
            decimals={3}
            style={{ width: 84 }}
            ariaLabel="Room width"
            value={toDisp(stampSizeM.w)}
            onChange={(v) =>
              setStampSizeM((s) => ({
                ...s,
                w: Math.max(0.3, fromDisp(v)),
              }))
            }
          />
          <span className="muted">×</span>
          <NumberInput
            min={isImperial ? 1 : 0.3}
            max={isImperial ? 160 : 50}
            decimals={3}
            style={{ width: 84 }}
            ariaLabel="Room depth"
            value={toDisp(stampSizeM.d)}
            onChange={(v) =>
              setStampSizeM((s) => ({
                ...s,
                d: Math.max(0.3, fromDisp(v)),
              }))
            }
          />
          <span className="muted">Click blueprint to place</span>
        </div>
      )}

      {tool === 'punch_opening' && (
        <div className="blueprint-subbar">
          <span className="muted">Opening width ({floor.units}):</span>
          <NumberInput
            min={isImperial ? 0.5 : 0.15}
            max={isImperial ? 65 : 20}
            decimals={3}
            style={{ width: 84 }}
            ariaLabel="Opening width"
            value={toDisp(openingWidthM)}
            onChange={(v) => setOpeningWidthM(Math.max(0.15, fromDisp(v)))}
          />
          <ToggleSwitch
            compact
            checked={keepDividerOnOpening}
            onChange={setKeepDividerOnOpening}
            label="Keep room divider"
          />
        </div>
      )}

      {/* Backdrop Trace Panel */}
      {showBackdropPanel && (
        <div className="blueprint-backdrop-card">
          <div className="card-title">
            <span>Reference Floorplan / Vacuum Map</span>
            <button className="btn" onClick={() => setShowBackdropPanel(false)}>Done</button>
          </div>
          <div className="row">
            <label className="btn primary" style={{ cursor: 'pointer' }}>
              <ImageIcon size={14} /> {backdropBusy ? 'Uploading...' : 'Upload Image'}
              <input type="file" accept="image/*" hidden onChange={handleUploadBackdrop} />
            </label>
            {floor.backdrop && (
              <>
                <ToggleSwitch
                  compact
                  checked={floor.backdrop.visible}
                  onChange={(nextVisible) =>
                    onUpdateFloor((prev) =>
                      prev.backdrop
                        ? { ...prev, backdrop: { ...prev.backdrop, visible: nextVisible } }
                        : prev,
                    )
                  }
                  onLabel="Visible"
                  offLabel="Hidden"
                />
                <button
                  className="btn danger"
                  onClick={async () => {
                    const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/backdrop`), {
                      method: 'DELETE',
                    });
                    if (res.ok) {
                      const data = await res.json();
                      onUpdateFloor(() => data.floor);
                    }
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </>
            )}
          </div>
          {floor.backdrop && (
            <>
              <label className="field">
                Opacity ({Math.round(floor.backdrop.opacity * 100)}%)
                <input
                  type="range"
                  min={0.05}
                  max={0.95}
                  step={0.05}
                  value={floor.backdrop.opacity}
                  onChange={(e) => {
                    const op = Number(e.target.value);
                    onUpdateFloor((prev) =>
                      prev.backdrop ? { ...prev, backdrop: { ...prev.backdrop, opacity: op } } : prev,
                    );
                  }}
                />
              </label>
              <div className="row">
                <NumberInput
                  min={0.05}
                  max={500}
                  decimals={3}
                  style={{ width: 84 }}
                  value={toDisp(scaleRealDistM)}
                  onChange={(v) => setScaleRealDistM(Math.max(0.05, fromDisp(v)))}
                  title={`Known wall length (${floor.units})`}
                />
                <button
                  className={`btn ${tool === 'scale_backdrop' ? 'primary' : ''}`}
                  onClick={() => {
                    setScalePts([]);
                    setTool(tool === 'scale_backdrop' ? 'select' : 'scale_backdrop');
                  }}
                >
                  <Ruler size={14} />
                  {tool === 'scale_backdrop'
                    ? `Click point ${scalePts.length + 1}/2`
                    : `Set Scale (${floor.units})`}
                </button>
              </div>
              <div className="grid-2">
                <label className="field">
                  Offset X ({floor.units})
                  <NumberInput
                    decimals={3}
                    value={toDisp(floor.backdrop.originM[0])}
                    onChange={(v) => {
                      const x = fromDisp(v);
                      onUpdateFloor((prev) =>
                        prev.backdrop
                          ? { ...prev, backdrop: { ...prev.backdrop, originM: [x, prev.backdrop.originM[1]] } }
                          : prev,
                      );
                    }}
                  />
                </label>
                <label className="field">
                  Offset Y ({floor.units})
                  <NumberInput
                    decimals={3}
                    value={toDisp(floor.backdrop.originM[1])}
                    onChange={(v) => {
                      const y = fromDisp(v);
                      onUpdateFloor((prev) =>
                        prev.backdrop
                          ? { ...prev, backdrop: { ...prev.backdrop, originM: [prev.backdrop.originM[0], y] } }
                          : prev,
                      );
                    }}
                  />
                </label>
              </div>
            </>
          )}
        </div>
      )}

      {/* Selected Wall Floating Bar */}
      {selectedWall && (
        <div className="viewport-gizmo-bar">
          <span style={{ fontWeight: 600, fontSize: 12 }}>
            {selectedWall.kind === 'divider' ? 'Room Divider' : 'Wall'} (
            {formatDistance(
              Math.hypot(selectedWall.b[0] - selectedWall.a[0], selectedWall.b[1] - selectedWall.a[1]),
              floor.units,
            )}
            {selectedWall.kind === 'wall' &&
              resolveWallThicknessM(selectedWall, floor.defaultWallThicknessM) > 0 &&
              ` × ${formatWallThickness(
                resolveWallThicknessM(selectedWall, floor.defaultWallThicknessM),
                floor.units,
              )}`}
            )
          </span>
          {onEditSelectedWall && (
            <button className="btn primary" onClick={onEditSelectedWall}>
              <Pencil size={14} /> Edit Coords
            </button>
          )}
          {selectedWall.kind === 'wall' && (
            <ToggleSwitch
              compact
              offTone="passthrough"
              tone="opaque"
              checked={selectedWall.blocking === 'opaque'}
              onChange={(opaque) =>
                commitWalls(
                  floor.walls.map((w) =>
                    w.id === selectedWall.id
                      ? { ...w, blocking: opaque ? 'opaque' : 'pass_through' }
                      : w,
                  ),
                )
              }
              offLabel="Pass-Through"
              onLabel="Opaque"
              title="Toggle whether this wall lets pointing rays pass through or blocks them"
            />
          )}
          {calibrationMode && selectedWall.kind === 'wall' && onChangeCalibrationWallRef && (
            <button
              className="btn primary"
              onClick={() =>
                onChangeCalibrationWallRef({
                  wallId: selectedWall.id,
                  flipSide: !(calibrationWallRef?.wallId === selectedWall.id && calibrationWallRef.flipSide),
                  horizontalFromCornerM: calibrationWallRef?.horizontalFromCornerM ?? 0.5,
                  heightAboveFloorM: calibrationWallRef?.heightAboveFloorM ?? 1.0,
                  wallOffsetM: calibrationWallRef?.wallOffsetM ?? 0.005,
                })
              }
            >
              <FlipHorizontal size={14} /> Flip Cal Side
            </button>
          )}
          {selectedWall.kind === 'wall' && (
            <button className="btn" onClick={() => punchOpeningInWall(selectedWall, 0.5)}>
              <DoorOpen size={14} /> Punch Opening
            </button>
          )}
          <button
            className="btn danger"
            onClick={() => {
              commitWalls(floor.walls.filter((w) => w.id !== selectedWall.id));
              onSelectWall(null);
            }}
          >
            <Trash2 size={14} />
          </button>
        </div>
      )}

      {/* Bottom Zoom Controls & Scale Bar */}
      {landmarkPickMode && (
        <div
          style={{
            position: 'absolute',
            top: 56,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 25,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '7px 12px',
            borderRadius: 8,
            background: 'rgba(120, 53, 15, 0.92)',
            border: '1px solid rgba(251, 191, 36, 0.6)',
            color: '#fef3c7',
            fontSize: 12,
            fontWeight: 600,
            boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
            maxWidth: '90%',
          }}
        >
          <span>
            Click any wall corner, wall edge, or spot on the 2D Blueprint to add a 3D Landmark
          </span>
          {onCancelLandmarkPick && (
            <button
              type="button"
              className="btn"
              style={{ padding: '3px 8px', fontSize: 11 }}
              onClick={onCancelLandmarkPick}
            >
              Cancel
            </button>
          )}
        </div>
      )}

      <div className="blueprint-bottom-controls">
        <div className="pill" style={{ gap: 8 }}>
          <span
            style={{
              display: 'inline-block',
              width: Math.max(24, Math.min(220, scaleBarPx)),
              height: 4,
              borderLeft: '2px solid #94a3b8',
              borderRight: '2px solid #94a3b8',
              borderBottom: '2px solid #94a3b8',
            }}
          />
          <span className="mono">{formatScaleBarDistance(adaptiveGrid.majorDisp, floor.units)}</span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          <button
            className="btn"
            onClick={() => zoomAt(size.w / 2, size.h / 2, 1 / 1.35)}
            title="Zoom Out"
          >
            <Minus size={14} />
          </button>
          <button className="btn" onClick={fitToFloor} title="Fit Floorplan">
            <Maximize2 size={14} /> Fit
          </button>
          <button
            className="btn"
            onClick={() => zoomAt(size.w / 2, size.h / 2, 1.35)}
            title="Zoom In"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
