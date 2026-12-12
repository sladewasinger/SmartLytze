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
  Ruler,
  Scissors,
  Square,
  Trash2,
} from 'lucide-react';
import {
  METERS_PER_FOOT,
  clipRayToOpaqueWalls,
  computeFloorBounds,
  computeWallSegmentBasis,
  detectEnclosedRooms,
  feetToMeters,
  findRoomForPoint,
  formatArea,
  formatDistance,
  metersToFeet,
  polygonAreaAndCentroid,
  type CalibrationProfile,
  type FloorConfig,
  type LightFixture,
  type Vec2,
  type WallSegment,
  type WallSegmentCalibrationRef,
} from '@smartlytze/contracts';
import { apiUrl } from '../api';
import { NumberInput } from './NumberInput';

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
  telemetry: {
    roomSpaceLandmarks: Array<[number, number, number]> | null;
    pointingRay: { origin: [number, number, number]; direction: [number, number, number] } | null;
    selectedEntityId: string | null;
    sessionToggledEntities?: string[];
  } | null;
  onUpdateFloor: (updater: (prev: FloorConfig) => FloorConfig) => void;
  onSelectWall: (wallId: string | null) => void;
  onSelectRoom: (roomId: string | null) => void;
  onSelectLight: (lightId: string | null) => void;
  onSelectCamera?: (cameraId: string) => void;
  onChangeCalibrationWallRef?: (ref: WallSegmentCalibrationRef) => void;
  onAddLightAt: (x: number, y: number, z: number) => void;
  onEditSelectedWall?: () => void;
}

function makeWallId(prefix = 'w'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function snapValue(val: number, step: number): number {
  return Math.round(val / step) * step;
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

export function FloorplanBlueprint2D({
  floor,
  calibrations,
  selectedWallId,
  selectedRoomId,
  selectedLightId,
  selectedCameraId,
  calibrationMode = false,
  calibrationWallRef,
  telemetry,
  onUpdateFloor,
  onSelectWall,
  onSelectRoom,
  onSelectLight,
  onSelectCamera,
  onChangeCalibrationWallRef,
  onAddLightAt,
  onEditSelectedWall,
}: Props) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [pxPerM, setPxPerM] = useState(70);
  const [pan, setPan] = useState({ x: 140, y: 440 });
  const [tool, setTool] = useState<BlueprintTool>('select');

  // Drawing / editing states
  const [drawStart, setDrawStart] = useState<Vec2 | null>(null);
  const [cursorWorld, setCursorWorld] = useState<Vec2 | null>(null);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [stampSizeM, setStampSizeM] = useState<{ w: number; d: number }>({ w: 4.0, d: 3.5 });
  const [openingWidthM, setOpeningWidthM] = useState(1.2);
  const [keepDividerOnOpening, setKeepDividerOnOpening] = useState(true);

  // Drag states
  const [dragState, setDragState] = useState<
    | { kind: 'pan'; startX: number; startY: number; origPan: { x: number; y: number } }
    | { kind: 'light'; lightId: string }
    | { kind: 'vertex'; endpoints: Array<{ wallId: string; end: 'a' | 'b' }> }
    | null
  >(null);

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

  const snapPoint = useCallback(
    (raw: Vec2, anchor?: Vec2 | null): Vec2 => {
      if (!snapEnabled) return [Number(raw[0].toFixed(3)), Number(raw[1].toFixed(3))];

      // 1. Snap to any existing wall endpoint within 0.22m
      const endpointSnapDist = Math.min(0.24, 16 / pxPerM);
      let bestEndpoint: Vec2 | null = null;
      let bestDist = endpointSnapDist;
      for (const w of floor.walls) {
        for (const pt of [w.a, w.b]) {
          const d = Math.hypot(pt[0] - raw[0], pt[1] - raw[1]);
          if (d < bestDist) {
            bestDist = d;
            bestEndpoint = [pt[0], pt[1]];
          }
        }
      }
      if (bestEndpoint) return bestEndpoint;

      // 2. Angle snap (0/45/90 deg) from anchor if drawing
      let cand: Vec2 = [...raw];
      if (anchor) {
        const dx = raw[0] - anchor[0];
        const dy = raw[1] - anchor[1];
        const len = Math.hypot(dx, dy);
        if (len > 0.05) {
          const angle = Math.atan2(dy, dx);
          const step45 = Math.PI / 4;
          const nearest = Math.round(angle / step45) * step45;
          if (Math.abs(angle - nearest) < (8 * Math.PI) / 180) {
            cand = [anchor[0] + len * Math.cos(nearest), anchor[1] + len * Math.sin(nearest)];
          }
        }
      }

      // 3. Grid snap: 0.1m in metric, 0.5ft (0.1524m) in imperial
      const step = floor.units === 'ft' ? METERS_PER_FOOT * 0.5 : 0.1;
      return [Number(snapValue(cand[0], step).toFixed(4)), Number(snapValue(cand[1], step).toFixed(4))];
    },
    [floor.units, floor.walls, pxPerM, snapEnabled],
  );

  const commitWalls = useCallback(
    (nextWalls: WallSegment[]) => {
      onUpdateFloor((prev) => ({
        ...prev,
        walls: nextWalls,
        rooms: detectEnclosedRooms(nextWalls, prev.rooms),
      }));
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
        setDrawStart(null);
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
    commitWalls,
    floor.lights,
    floor.walls,
    onSelectLight,
    onSelectRoom,
    onSelectWall,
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
            blocking: 'pass_through',
            heightM: null,
          };
          commitWalls([...floor.walls, seg]);
          setDrawStart(snapped);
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
        { id: makeWallId('w'), a: [x0, y0], b: [x1, y0], kind: 'wall', blocking: 'pass_through', heightM: null },
        { id: makeWallId('w'), a: [x1, y0], b: [x1, y1], kind: 'wall', blocking: 'pass_through', heightM: null },
        { id: makeWallId('w'), a: [x1, y1], b: [x0, y1], kind: 'wall', blocking: 'pass_through', heightM: null },
        { id: makeWallId('w'), a: [x0, y1], b: [x0, y0], kind: 'wall', blocking: 'pass_through', heightM: null },
      ];
      commitWalls([...floor.walls, ...rectWalls]);
      setTool('select');
      return;
    }

    if (tool === 'punch_opening') {
      const hitTolM = Math.max(0.18, 14 / pxPerM);
      let bestWall: WallSegment | null = null;
      let bestT = 0.5;
      let bestD = hitTolM;
      for (const w of floor.walls) {
        if (w.kind !== 'wall') continue;
        const proj = projectPointToSegment(worldRaw, w.a, w.b);
        if (proj.dist < bestD) {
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
    // 1. Lights
    const lightHitM = Math.max(0.25, 16 / pxPerM);
    for (const light of floor.lights) {
      if (Math.hypot(light.center[0] - worldRaw[0], light.center[1] - worldRaw[1]) <= lightHitM) {
        onSelectLight(light.id);
        onSelectWall(null);
        onSelectRoom(null);
        setDragState({ kind: 'light', lightId: light.id });
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        return;
      }
    }

    // 2. Selected wall endpoint handles
    if (selectedWallId) {
      const selWall = floor.walls.find((w) => w.id === selectedWallId);
      if (selWall) {
        const vHitM = Math.max(0.18, 13 / pxPerM);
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
            setDragState({ kind: 'vertex', endpoints });
            (e.currentTarget as Element).setPointerCapture(e.pointerId);
            return;
          }
        }
      }
    }

    // 3. Wall segment hit test
    const wallHitM = Math.max(0.16, 12 / pxPerM);
    let hitWall: WallSegment | null = null;
    let bestWallD = wallHitM;
    for (const w of floor.walls) {
      if (calibrationMode && w.kind !== 'wall') continue;
      const proj = projectPointToSegment(worldRaw, w.a, w.b);
      if (proj.dist < bestWallD) {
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
    for (const cal of calibrations) {
      if (!cal.extrinsics) continue;
      const [cx, cy] = cal.extrinsics.cameraPositionRoom;
      if (Math.hypot(cx - worldRaw[0], cy - worldRaw[1]) <= 0.35 && onSelectCamera) {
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
    const worldRaw = svgToWorld(local[0], local[1]);
    setCursorWorld(snapPoint(worldRaw, drawStart));

    if (!dragState) return;
    if (dragState.kind === 'pan') {
      setPan({
        x: dragState.origPan.x + (e.clientX - dragState.startX),
        y: dragState.origPan.y + (e.clientY - dragState.startY),
      });
    } else if (dragState.kind === 'light') {
      const snapped = snapPoint(worldRaw);
      onUpdateFloor((prev) => ({
        ...prev,
        lights: prev.lights.map((l) =>
          l.id === dragState.lightId
            ? { ...l, center: [Number(snapped[0].toFixed(3)), Number(snapped[1].toFixed(3)), l.center[2]] }
            : l,
        ),
      }));
    } else if (dragState.kind === 'vertex') {
      const snapped = snapPoint(worldRaw);
      onUpdateFloor((prev) => {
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
      });
    }
  };

  const handleSvgPointerUp = () => {
    if (dragState?.kind === 'vertex') {
      // Re-run room auto-detection once vertex drag finishes
      commitWalls(floor.walls);
    }
    setDragState(null);
  };

  const handleWheel = (e: ReactWheelEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const nextPx = Math.max(20, Math.min(260, pxPerM * factor));
    const ratio = nextPx / pxPerM;
    setPxPerM(nextPx);
    setPan({
      x: sx - (sx - pan.x) * ratio,
      y: sy - (sy - pan.y) * ratio,
    });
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

  // Grid lines
  const gridLines = useMemo(() => {
    const step = floor.units === 'ft' ? METERS_PER_FOOT : 0.5;
    const majorEvery = floor.units === 'ft' ? 5 : 2;
    const minWorld = svgToWorld(0, size.h);
    const maxWorld = svgToWorld(size.w, 0);
    const startIdxX = Math.floor(minWorld[0] / step) - 1;
    const endIdxX = Math.ceil(maxWorld[0] / step) + 1;
    const startIdxY = Math.floor(minWorld[1] / step) - 1;
    const endIdxY = Math.ceil(maxWorld[1] / step) + 1;

    const lines: Array<{ x1: number; y1: number; x2: number; y2: number; major: boolean; key: string }> = [];
    if (endIdxX - startIdxX < 180) {
      for (let i = startIdxX; i <= endIdxX; i++) {
        const wx = i * step;
        const [sx] = worldToSvg([wx, 0]);
        lines.push({ x1: sx, y1: 0, x2: sx, y2: size.h, major: i % majorEvery === 0, key: `gx-${i}` });
      }
    }
    if (endIdxY - startIdxY < 180) {
      for (let j = startIdxY; j <= endIdxY; j++) {
        const wy = j * step;
        const [, sy] = worldToSvg([0, wy]);
        lines.push({ x1: 0, y1: sy, x2: size.w, y2: sy, major: j % majorEvery === 0, key: `gy-${j}` });
      }
    }
    return lines;
  }, [floor.units, size.h, size.w, svgToWorld, worldToSvg]);

  const selectedWall = floor.walls.find((w) => w.id === selectedWallId) ?? null;
  const activeCalWallId = calibrationMode ? (calibrationWallRef?.wallId ?? null) : null;
  const toggledSet = new Set(telemetry?.sessionToggledEntities ?? []);
  const [originX, originY] = worldToSvg([0, 0]);

  const scaleBarMeters = floor.units === 'ft' ? METERS_PER_FOOT * 5 : 1.0;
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
            tool === 'select'
              ? dragState?.kind === 'pan'
                ? 'grabbing'
                : 'default'
              : 'crosshair',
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
        {/* Grid */}
        <g>
          {gridLines.map((ln) => (
            <line
              key={ln.key}
              x1={ln.x1}
              y1={ln.y1}
              x2={ln.x2}
              y2={ln.y2}
              stroke={ln.major ? '#1e293b' : '#111827'}
              strokeWidth={ln.major ? 1.2 : 0.8}
            />
          ))}
          <line x1={originX - 10} y1={originY} x2={originX + 10} y2={originY} stroke="#ef4444" strokeWidth={1.5} />
          <line x1={originX} y1={originY - 10} x2={originX} y2={originY + 10} stroke="#22c55e" strokeWidth={1.5} />
        </g>

        {/* Uploaded Backdrop Reference Image */}
        {floor.backdrop && floor.backdrop.visible && (() => {
          const wM = floor.backdrop.imageWidthPx * floor.backdrop.metersPerPixel;
          const hM = floor.backdrop.imageHeightPx * floor.backdrop.metersPerPixel;
          const [tlX, tlY] = worldToSvg([floor.backdrop.originM[0], floor.backdrop.originM[1] + hM]);
          return (
            <image
              href={apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/backdrop/${encodeURIComponent(floor.backdrop.filename)}`)}
              x={tlX}
              y={tlY}
              width={wM * pxPerM}
              height={hM * pxPerM}
              opacity={floor.backdrop.opacity}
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

            const strokeColor = isCalWall
              ? '#22c55e'
              : isSel
                ? '#38bdf8'
                : w.kind === 'divider'
                  ? '#a855f7'
                  : w.blocking === 'opaque'
                    ? '#f59e0b'
                    : '#64748b';

            const strokeWidth = w.kind === 'divider' ? 2 : w.blocking === 'opaque' ? 6 : 4;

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
                <line
                  x1={ax}
                  y1={ay}
                  x2={bx}
                  y2={by}
                  stroke={strokeColor}
                  strokeWidth={strokeWidth}
                  strokeDasharray={w.kind === 'divider' ? '6 5' : undefined}
                  strokeLinecap="round"
                />
                {normalArrow}
                {(isSel || isCalWall) && (
                  <>
                    <circle cx={ax} cy={ay} r={6} fill="#0f172a" stroke={strokeColor} strokeWidth={2.5} />
                    <circle cx={bx} cy={by} r={6} fill="#0f172a" stroke={strokeColor} strokeWidth={2.5} />
                    <rect x={mx - 36} y={my - 22} width={72} height={18} rx={5} fill="rgba(11,15,23,0.9)" stroke={strokeColor} strokeWidth={1} />
                    <text x={mx} y={my - 9} textAnchor="middle" fill="#e2e8f0" fontSize={11} fontWeight={600}>
                      {formatDistance(lenM, floor.units)}
                    </text>
                  </>
                )}
              </g>
            );
          })}
        </g>

        {/* Drawing / Stamp / Scale Preview */}
        {drawStart && cursorWorld && (tool === 'draw_wall' || tool === 'draw_divider') && (() => {
          const [ax, ay] = worldToSvg(drawStart);
          const [bx, by] = worldToSvg(cursorWorld);
          const len = Math.hypot(cursorWorld[0] - drawStart[0], cursorWorld[1] - drawStart[1]);
          return (
            <g style={{ pointerEvents: 'none' }}>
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
                x={(ax + bx) / 2 - 36}
                y={(ay + by) / 2 - 22}
                width={72}
                height={18}
                rx={5}
                fill="rgba(11,15,23,0.92)"
                stroke="#38bdf8"
              />
              <text x={(ax + bx) / 2} y={(ay + by) / 2 - 9} textAnchor="middle" fill="#7dd3fc" fontSize={11} fontWeight={600}>
                {formatDistance(len, floor.units)}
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
          title="Draw Wall Chain (W)"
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
          title="Draw Invisible Room Divider (D)"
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
        <label className="pill" style={{ cursor: 'pointer', gap: 5 }}>
          <input
            type="checkbox"
            checked={snapEnabled}
            onChange={(e) => setSnapEnabled(e.target.checked)}
            style={{ width: 'auto', minHeight: 0 }}
          />
          Snap
        </label>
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
          <label className="row" style={{ gap: 5, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={keepDividerOnOpening}
              onChange={(e) => setKeepDividerOnOpening(e.target.checked)}
              style={{ width: 'auto', minHeight: 0 }}
            />
            Keep room divider
          </label>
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
                <button
                  className="btn"
                  onClick={() =>
                    onUpdateFloor((prev) =>
                      prev.backdrop
                        ? { ...prev, backdrop: { ...prev.backdrop, visible: !prev.backdrop.visible } }
                        : prev,
                    )
                  }
                >
                  {floor.backdrop.visible ? 'Hide' : 'Show'}
                </button>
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
            )
          </span>
          {onEditSelectedWall && (
            <button className="btn primary" onClick={onEditSelectedWall}>
              <Pencil size={14} /> Edit Coords
            </button>
          )}
          {selectedWall.kind === 'wall' && (
            <button
              className={`btn ${selectedWall.blocking === 'opaque' ? 'danger' : 'success'}`}
              onClick={() =>
                commitWalls(
                  floor.walls.map((w) =>
                    w.id === selectedWall.id
                      ? { ...w, blocking: w.blocking === 'opaque' ? 'pass_through' : 'opaque' }
                      : w,
                  ),
                )
              }
            >
              {selectedWall.blocking === 'opaque' ? 'Opaque (Blocks Rays)' : 'Pass-Through'}
            </button>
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
          {onEditSelectedWall && (
            <button className="btn primary" onClick={onEditSelectedWall}>
              <Pencil size={14} /> Edit Coords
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
      <div className="blueprint-bottom-controls">
        <div className="pill" style={{ gap: 8 }}>
          <span
            style={{
              display: 'inline-block',
              width: Math.max(24, Math.min(140, scaleBarPx)),
              height: 4,
              borderLeft: '2px solid #94a3b8',
              borderRight: '2px solid #94a3b8',
              borderBottom: '2px solid #94a3b8',
            }}
          />
          <span className="mono">{formatDistance(scaleBarMeters, floor.units)}</span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          <button className="btn" onClick={() => setPxPerM((p) => Math.max(20, p * 0.85))} title="Zoom Out">
            <Minus size={14} />
          </button>
          <button className="btn" onClick={fitToFloor} title="Fit Floorplan">
            <Maximize2 size={14} /> Fit
          </button>
          <button className="btn" onClick={() => setPxPerM((p) => Math.min(260, p * 1.18))} title="Zoom In">
            <Plus size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
