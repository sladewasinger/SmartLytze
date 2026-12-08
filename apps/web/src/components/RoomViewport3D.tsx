import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import {
  computeWallBoardGeometry,
  roomToThreeJs,
  threeJsToRoom,
  type BoardWallPlacement,
  type CalibrationProfile,
  type CharucoBoardSpec,
  type LightFixture,
  type RoomConfig,
  type TelemetryFrame,
  type Vec3,
} from '@smartlytze/contracts';

const POSE_CONNECTIONS: Array<[number, number]> = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [27, 29], [27, 31],
  [24, 26], [26, 28], [28, 30], [28, 32],
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function makeTextSprite(text: string, color: string, bg = 'rgba(11,15,23,0.82)', scaleW = 1.0): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.strokeStyle = color;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.roundRect(8, 16, 496, 96, 20);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.font = 'bold 44px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 66);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleW, scaleW * 0.25, 1);
  return sprite;
}

function disposeObject3D(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    const geom = (child as { geometry?: THREE.BufferGeometry }).geometry;
    if (geom && typeof geom.dispose === 'function') {
      geom.dispose();
    }
    const mat = (child as { material?: THREE.Material | THREE.Material[] }).material;
    if (mat) {
      const mats = Array.isArray(mat) ? mat : [mat];
      for (const m of mats) {
        const tex = (m as { map?: THREE.Texture | null }).map;
        if (tex && typeof tex.dispose === 'function') {
          tex.dispose();
        }
        if (typeof m.dispose === 'function') {
          m.dispose();
        }
      }
    }
  });
}

function disposeGroup(group: THREE.Group): void {
  for (const child of [...group.children]) {
    disposeObject3D(child);
    group.remove(child);
  }
}

interface Props {
  room: RoomConfig;
  selectedLightId: string | null;
  selectedCameraId?: string | null;
  onSelectLight: (id: string | null) => void;
  onMoveLight: (id: string, newCenter: Vec3) => void;
  onResizeLight: (id: string, patch: { radius?: number; size?: Vec3 }) => void;
  calibrations: CalibrationProfile[];
  boardSpec?: CharucoBoardSpec;
  wallPlacement?: BoardWallPlacement;
  showBoardPreview?: boolean;
  telemetry: TelemetryFrame | null;
}

export function RoomViewport3D({
  room,
  selectedLightId,
  selectedCameraId,
  onSelectLight,
  onMoveLight,
  onResizeLight,
  calibrations,
  boardSpec,
  wallPlacement,
  showBoardPreview,
  telemetry,
}: Props) {
  const [gizmoMode, setGizmoMode] = useState<'translate' | 'scale'>('translate');
  const [bakeTick, setBakeTick] = useState(0);

  const mountRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const transformRef = useRef<TransformControls | null>(null);

  const roomGroupRef = useRef<THREE.Group>(new THREE.Group());
  const lightsGroupRef = useRef<THREE.Group>(new THREE.Group());
  const camerasGroupRef = useRef<THREE.Group>(new THREE.Group());
  const boardGroupRef = useRef<THREE.Group>(new THREE.Group());
  const telemetryGroupRef = useRef<THREE.Group>(new THREE.Group());
  const lightMeshesRef = useRef<Map<string, THREE.Mesh>>(new Map());
  const isDraggingRef = useRef(false);

  const onSelectLightRef = useRef(onSelectLight);
  onSelectLightRef.current = onSelectLight;
  const onMoveLightRef = useRef(onMoveLight);
  onMoveLightRef.current = onMoveLight;
  const onResizeLightRef = useRef(onResizeLight);
  onResizeLightRef.current = onResizeLight;

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#080c13');
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      52,
      container.clientWidth / Math.max(container.clientHeight, 1),
      0.05,
      100,
    );
    camera.position.set(6.5, 4.6, 2.2);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.appendChild(renderer.domElement);

    const orbit = new OrbitControls(camera, renderer.domElement);
    orbit.enableDamping = true;
    orbit.target.set(room.dimensions[0] / 2, room.dimensions[2] * 0.4, -room.dimensions[1] / 2);
    controlsRef.current = orbit;

    const transform = new TransformControls(camera, renderer.domElement);
    transform.setSize(0.8);
    transform.addEventListener('dragging-changed', (evt) => {
      const dragging = Boolean(evt.value);
      isDraggingRef.current = dragging;
      orbit.enabled = !dragging;
      if (!dragging) {
        // Bake any live scale transform back into geometry cleanly
        const obj = transform.object as THREE.Mesh | undefined;
        if (obj) {
          obj.scale.set(1, 1, 1);
        }
        setBakeTick((t) => t + 1);
      }
    });
    transform.addEventListener('objectChange', () => {
      if (!isDraggingRef.current) return;
      const obj = transform.object as THREE.Mesh | undefined;
      if (!obj || !obj.userData.lightId) return;
      const lightId = obj.userData.lightId as string;

      if (transform.mode === 'translate') {
        const roomPt = threeJsToRoom([obj.position.x, obj.position.y, obj.position.z]);
        onMoveLightRef.current(lightId, [
          round2(roomPt[0]),
          round2(roomPt[1]),
          round2(roomPt[2]),
        ]);
      } else if (transform.mode === 'scale') {
        const shape = obj.userData.shape as 'sphere' | 'box';
        if (shape === 'sphere') {
          const baseR = (obj.userData.baseRadius as number) ?? 0.2;
          const axis = transform.axis;
          const activeScale = axis?.includes('X')
            ? Math.abs(obj.scale.x)
            : axis?.includes('Y')
              ? Math.abs(obj.scale.y)
              : axis?.includes('Z')
                ? Math.abs(obj.scale.z)
                : Math.max(Math.abs(obj.scale.x), Math.abs(obj.scale.y), Math.abs(obj.scale.z));
          const uniformScale = clamp(activeScale, 0.2, 8.0);
          obj.scale.set(uniformScale, uniformScale, uniformScale);
          onResizeLightRef.current(lightId, {
            radius: round2(clamp(baseR * uniformScale, 0.05, 3.0)),
          });
        } else {
          const baseSize = (obj.userData.baseSize as Vec3) ?? [0.45, 0.35, 0.2];
          // Three.js box axes: X = room width (size[0]), Y = room height (size[2]), Z = room depth (size[1])
          const nextW = round2(clamp(baseSize[0] * Math.abs(obj.scale.x), 0.05, 10.0));
          const nextD = round2(clamp(baseSize[1] * Math.abs(obj.scale.z), 0.05, 10.0));
          const nextH = round2(clamp(baseSize[2] * Math.abs(obj.scale.y), 0.05, 6.0));
          onResizeLightRef.current(lightId, { size: [nextW, nextD, nextH] });
        }
      }
    });
    transformRef.current = transform;
    scene.add(transform.getHelper());

    scene.add(new THREE.AmbientLight('#cbd5e1', 0.85));
    const dirLight = new THREE.DirectionalLight('#ffffff', 0.9);
    dirLight.position.set(4, 9, 4);
    scene.add(dirLight);

    scene.add(roomGroupRef.current);
    scene.add(lightsGroupRef.current);
    scene.add(camerasGroupRef.current);
    scene.add(boardGroupRef.current);
    scene.add(telemetryGroupRef.current);

    // Click picking on light meshes (click empty space or press Esc to deselect)
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downPos = { x: 0, y: 0 };
    let startedOnGizmo = false;

    const onPointerDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
      startedOnGizmo = transform.axis !== null || isDraggingRef.current;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (startedOnGizmo || isDraggingRef.current || transform.axis !== null) {
        startedOnGizmo = false;
        return;
      }
      if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 5) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const meshes = Array.from(lightMeshesRef.current.values());
      const hits = raycaster.intersectObjects(meshes, false);
      if (hits.length > 0) {
        onSelectLightRef.current(hits[0].object.userData.lightId as string);
      } else {
        onSelectLightRef.current(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === 'Escape') {
        onSelectLightRef.current(null);
      } else if (e.key === 'm' || e.key === 'M' || e.key === 'g' || e.key === 'G') {
        setGizmoMode('translate');
      } else if (e.key === 'r' || e.key === 'R' || e.key === 's' || e.key === 'S') {
        setGizmoMode('scale');
      }
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    window.addEventListener('keydown', onKeyDown);

    const onResize = () => {
      if (!container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w <= 0 || h <= 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(container);

    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      // Skip GPU render work while hidden (e.g. mobile tabs when 3D pane is display:none)
      if (container.clientWidth <= 0 || container.clientHeight <= 0) return;
      orbit.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      transform.detach();
      disposeGroup(roomGroupRef.current);
      disposeGroup(lightsGroupRef.current);
      disposeGroup(camerasGroupRef.current);
      disposeGroup(boardGroupRef.current);
      disposeGroup(telemetryGroupRef.current);
      lightMeshesRef.current.clear();
      transform.dispose();
      orbit.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  // Sync TransformControls mode (Move vs Resize)
  useEffect(() => {
    if (transformRef.current) {
      transformRef.current.setMode(gizmoMode);
    }
  }, [gizmoMode]);

  // Update Room Box & Floor Grid
  useEffect(() => {
    const grp = roomGroupRef.current;
    disposeGroup(grp);

    const [L, W, H] = room.dimensions;
    const boxGeom = new THREE.BoxGeometry(L, H, W);
    const edges = new THREE.EdgesGeometry(boxGeom);
    boxGeom.dispose();
    const wire = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.75 }),
    );
    wire.position.set(L / 2, H / 2, -W / 2);
    grp.add(wire);

    const floorGeom = new THREE.PlaneGeometry(L, W);
    const floorMat = new THREE.MeshBasicMaterial({
      color: '#111827',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.85,
    });
    const floor = new THREE.Mesh(floorGeom, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(L / 2, 0, -W / 2);
    grp.add(floor);

    const grid = new THREE.GridHelper(Math.max(L, W) * 1.2, 12, '#334155', '#1e293b');
    grid.position.set(L / 2, 0.002, -W / 2);
    grp.add(grid);

    const mkAxis = (dir: THREE.Vector3, color: string, len = 0.85) =>
      new THREE.ArrowHelper(dir, new THREE.Vector3(0, 0.01, 0), len, color, 0.14, 0.07);
    grp.add(mkAxis(new THREE.Vector3(1, 0, 0), '#ef4444'));
    grp.add(mkAxis(new THREE.Vector3(0, 0, -1), '#22c55e'));
    grp.add(mkAxis(new THREE.Vector3(0, 1, 0), '#3b82f6'));

    // Color-coded axis & dimension labels right in the 3D scene
    const xLabel = makeTextSprite(`X • Length (${L}m)`, '#f87171', 'rgba(11,15,23,0.88)', 1.25);
    xLabel.position.set(L / 2, 0.16, 0.28);
    grp.add(xLabel);

    const yLabel = makeTextSprite(`Y • Width (${W}m)`, '#4ade80', 'rgba(11,15,23,0.88)', 1.25);
    yLabel.position.set(-0.32, 0.16, -W / 2);
    grp.add(yLabel);

    const zLabel = makeTextSprite(`Z • Height (${H}m)`, '#60a5fa', 'rgba(11,15,23,0.88)', 1.25);
    zLabel.position.set(-0.2, H * 0.62, 0.18);
    grp.add(zLabel);

    // Subtle North / South / West / East wall compass labels on floor edges
    const northLbl = makeTextSprite('NORTH (Y max)', '#94a3b8', 'rgba(11,15,23,0.72)', 1.05);
    northLbl.position.set(L / 2, 0.08, -W - 0.28);
    grp.add(northLbl);

    const southLbl = makeTextSprite('SOUTH (Y=0)', '#94a3b8', 'rgba(11,15,23,0.72)', 0.95);
    southLbl.position.set(L / 2, 0.08, 0.62);
    grp.add(southLbl);

    const westLbl = makeTextSprite('WEST (X=0)', '#94a3b8', 'rgba(11,15,23,0.72)', 0.9);
    westLbl.position.set(-0.62, 0.08, -W / 2);
    grp.add(westLbl);

    const eastLbl = makeTextSprite('EAST (X max)', '#94a3b8', 'rgba(11,15,23,0.72)', 0.95);
    eastLbl.position.set(L + 0.35, 0.08, -W / 2);
    grp.add(eastLbl);
  }, [room.dimensions]);

  // Update Light Fixtures & TransformControls attachment
  useEffect(() => {
    const grp = lightsGroupRef.current;
    const transform = transformRef.current;
    const activeEntity = telemetry?.selectedEntityId ?? null;
    const nextIds = new Set(room.lights.map((l) => l.id));

    for (const [id, mesh] of Array.from(lightMeshesRef.current.entries())) {
      if (!nextIds.has(id)) {
        if (transform?.object === mesh) transform.detach();
        grp.remove(mesh);
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
        lightMeshesRef.current.delete(id);
      }
    }

    let selectedMesh: THREE.Mesh | null = null;

    for (const light of room.lights) {
      const isSelected = light.id === selectedLightId;
      const isTargeted = activeEntity !== null && activeEntity === light.entityId;
      const radius = light.radius ?? 0.22;
      const size: Vec3 = light.size ?? [0.4, 0.4, 0.2];
      const geomKey =
        light.shape === 'sphere'
          ? `sphere:${radius}`
          : `box:${size[0]},${size[1]},${size[2]}`;

      const color = isTargeted ? '#22c55e' : isSelected ? '#38bdf8' : '#facc15';
      const emissiveIntensity = isTargeted ? 0.9 : isSelected ? 0.55 : 0.25;
      const opacity = light.enabled ? 0.92 : 0.3;

      let mesh = lightMeshesRef.current.get(light.id);
      const isBeingDragged = Boolean(isDraggingRef.current && transform?.object === mesh);

      if (!mesh) {
        const geom =
          light.shape === 'sphere'
            ? new THREE.SphereGeometry(radius, 20, 16)
            : new THREE.BoxGeometry(size[0], size[2], size[1]);
        const mat = new THREE.MeshStandardMaterial({
          color,
          emissive: color,
          emissiveIntensity,
          transparent: true,
          opacity,
        });
        mesh = new THREE.Mesh(geom, mat);
        mesh.userData.lightId = light.id;
        mesh.userData.shape = light.shape;
        mesh.userData.geomKey = geomKey;
        mesh.userData.baseRadius = radius;
        mesh.userData.baseSize = size;
        grp.add(mesh);
        lightMeshesRef.current.set(light.id, mesh);
      } else {
        if (!isBeingDragged && mesh.userData.geomKey !== geomKey) {
          mesh.geometry.dispose();
          mesh.geometry =
            light.shape === 'sphere'
              ? new THREE.SphereGeometry(radius, 20, 16)
              : new THREE.BoxGeometry(size[0], size[2], size[1]);
          mesh.scale.set(1, 1, 1);
          mesh.userData.shape = light.shape;
          mesh.userData.geomKey = geomKey;
          mesh.userData.baseRadius = radius;
          mesh.userData.baseSize = size;
        }
        const mat = mesh.material as THREE.MeshStandardMaterial;
        mat.color.set(color);
        mat.emissive.set(color);
        mat.emissiveIntensity = emissiveIntensity;
        mat.opacity = opacity;
      }

      if (!isBeingDragged) {
        const pos = roomToThreeJs(light.center);
        mesh.position.set(pos[0], pos[1], pos[2]);
      }

      if (isSelected) {
        selectedMesh = mesh;
      }
    }

    if (transform) {
      if (selectedMesh) {
        if (transform.object !== selectedMesh) {
          transform.attach(selectedMesh);
        }
      } else if (transform.object) {
        transform.detach();
      }
    }
  }, [room.lights, selectedLightId, telemetry?.selectedEntityId, bakeTick]);

  // Render calibrated cameras + frustums
  useEffect(() => {
    const grp = camerasGroupRef.current;
    disposeGroup(grp);

    for (const cal of calibrations) {
      if (!cal.extrinsics) continue;
      const { cameraPositionRoom, cameraForwardRoom, cameraUpRoom } = cal.extrinsics;
      const camPos = new THREE.Vector3(...roomToThreeJs(cameraPositionRoom));
      const forward = new THREE.Vector3(...roomToThreeJs(cameraForwardRoom)).normalize();
      const up = new THREE.Vector3(...roomToThreeJs(cameraUpRoom)).normalize();
      const right = new THREE.Vector3().crossVectors(forward, up).normalize();

      const body = new THREE.Mesh(
        new THREE.BoxGeometry(0.14, 0.1, 0.1),
        new THREE.MeshStandardMaterial({ color: cal.stale ? '#f59e0b' : '#38bdf8' }),
      );
      body.position.copy(camPos);
      body.lookAt(camPos.clone().add(forward));
      grp.add(body);

      const depth = 1.6;
      const halfW = 0.85;
      const halfH = 0.48;
      const centerFar = camPos.clone().add(forward.clone().multiplyScalar(depth));
      const c1 = centerFar.clone().add(right.clone().multiplyScalar(-halfW)).add(up.clone().multiplyScalar(halfH));
      const c2 = centerFar.clone().add(right.clone().multiplyScalar(halfW)).add(up.clone().multiplyScalar(halfH));
      const c3 = centerFar.clone().add(right.clone().multiplyScalar(halfW)).add(up.clone().multiplyScalar(-halfH));
      const c4 = centerFar.clone().add(right.clone().multiplyScalar(-halfW)).add(up.clone().multiplyScalar(-halfH));

      const pts = [
        camPos, c1, camPos, c2, camPos, c3, camPos, c4,
        c1, c2, c2, c3, c3, c4, c4, c1,
      ];
      grp.add(
        new THREE.LineSegments(
          new THREE.BufferGeometry().setFromPoints(pts),
          new THREE.LineBasicMaterial({ color: cal.stale ? '#f59e0b' : '#38bdf8', transparent: true, opacity: 0.7 }),
        ),
      );
    }
  }, [calibrations]);

  // Render ChArUco wall board preview
  useEffect(() => {
    const grp = boardGroupRef.current;
    disposeGroup(grp);
    if (!showBoardPreview || !boardSpec || !wallPlacement) return;

    const geom = computeWallBoardGeometry(room.dimensions, wallPlacement, boardSpec);
    const bl = new THREE.Vector3(...roomToThreeJs(geom.bottomLeft));
    const br = new THREE.Vector3(...roomToThreeJs(geom.bottomRight));
    const tr = new THREE.Vector3(...roomToThreeJs(geom.topRight));
    const tl = new THREE.Vector3(...roomToThreeJs(geom.topLeft));
    const center = new THREE.Vector3(...roomToThreeJs(geom.center));

    const outline = new THREE.BufferGeometry().setFromPoints([bl, br, tr, tl, bl]);
    grp.add(new THREE.Line(outline, new THREE.LineBasicMaterial({ color: '#f43f5e' })));

    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(geom.widthM, geom.heightM),
      new THREE.MeshBasicMaterial({
        color: '#f43f5e',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.28,
      }),
    );
    plane.position.copy(center);
    const normal = new THREE.Vector3(...roomToThreeJs(geom.normalIntoRoom)).normalize();
    plane.lookAt(center.clone().add(normal));
    grp.add(plane);
  }, [room.dimensions, boardSpec, wallPlacement, showBoardPreview]);

  // Render live/replay skeleton & pointing ray
  useEffect(() => {
    const grp = telemetryGroupRef.current;
    disposeGroup(grp);
    if (!telemetry?.roomSpaceLandmarks) return;

    const lms = telemetry.roomSpaceLandmarks;
    const pts = lms.map((p) => new THREE.Vector3(...roomToThreeJs(p)));

    const jointMat = new THREE.MeshBasicMaterial({ color: '#e2e8f0' });
    const wristMat = new THREE.MeshBasicMaterial({ color: '#22c55e' });
    const jointGeom = new THREE.SphereGeometry(0.028, 8, 8);
    pts.forEach((p, idx) => {
      const m = new THREE.Mesh(jointGeom, idx === 16 || idx === 15 ? wristMat : jointMat);
      m.position.copy(p);
      grp.add(m);
    });

    const bonePts: THREE.Vector3[] = [];
    for (const [a, b] of POSE_CONNECTIONS) {
      if (pts[a] && pts[b]) {
        bonePts.push(pts[a], pts[b]);
      }
    }
    grp.add(
      new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints(bonePts),
        new THREE.LineBasicMaterial({ color: '#38bdf8' }),
      ),
    );

    if (telemetry.pointingRay) {
      const orig = new THREE.Vector3(...roomToThreeJs(telemetry.pointingRay.origin));
      const dir = new THREE.Vector3(...roomToThreeJs(telemetry.pointingRay.direction)).normalize();
      const end = orig.clone().add(dir.clone().multiplyScalar(4.0));
      grp.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([orig, end]),
          new THREE.LineBasicMaterial({
            color: telemetry.selectedEntityId ? '#22c55e' : '#f59e0b',
          }),
        ),
      );

      const coneLen = 3.2;
      const halfAngleRad = (room.acceptanceHalfAngleDeg * Math.PI) / 180;
      const radius = Math.tan(halfAngleRad) * coneLen;
      const coneGeom = new THREE.ConeGeometry(radius, coneLen, 20, 1, true);
      coneGeom.translate(0, -coneLen / 2, 0);
      coneGeom.rotateX(-Math.PI / 2);
      const cone = new THREE.Mesh(
        coneGeom,
        new THREE.MeshBasicMaterial({
          color: telemetry.selectedEntityId ? '#22c55e' : '#38bdf8',
          wireframe: true,
          transparent: true,
          opacity: 0.22,
        }),
      );
      cone.position.copy(orig);
      cone.lookAt(orig.clone().add(dir));
      grp.add(cone);
    }
  }, [telemetry, room.acceptanceHalfAngleDeg]);

  const setViewPreset = (preset: 'orbit' | 'top' | 'camera') => {
    const cam = cameraRef.current;
    const orbit = controlsRef.current;
    if (!cam || !orbit) return;
    const [L, W, H] = room.dimensions;
    const center = new THREE.Vector3(L / 2, H * 0.4, -W / 2);

    if (preset === 'orbit') {
      cam.position.set(L + 2.0, H + 2.2, 1.8);
      orbit.target.copy(center);
    } else if (preset === 'top') {
      cam.position.set(L / 2, Math.max(L, W) * 1.45, -W / 2 + 0.01);
      orbit.target.set(L / 2, 0, -W / 2);
    } else {
      const cal =
        (selectedCameraId
          ? calibrations.find((c) => c.cameraId === selectedCameraId && c.extrinsics)
          : null) ?? calibrations.find((c) => c.extrinsics);
      if (cal?.extrinsics) {
        const p = roomToThreeJs(cal.extrinsics.cameraPositionRoom);
        const f = roomToThreeJs(cal.extrinsics.cameraForwardRoom);
        cam.position.set(p[0], p[1], p[2]);
        orbit.target.set(p[0] + f[0] * 2, p[1] + f[1] * 2, p[2] + f[2] * 2);
      }
    }
    orbit.update();
  };

  const selectedLight: LightFixture | null =
    room.lights.find((l) => l.id === selectedLightId) ?? null;

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative' }}>
      <div ref={mountRef} style={{ width: '100%', height: '100%' }} />
      <div className="viewport-overlay">
        <div className="row">
          <span className="pill">
            Room: {room.dimensions[0]}m × {room.dimensions[1]}m × {room.dimensions[2]}m
          </span>
          {telemetry?.selectedEntityId && (
            <span className="pill ok">Aiming at: {telemetry.selectedEntityId}</span>
          )}
        </div>
        <div className="row">
          <button className="btn" onClick={() => setViewPreset('orbit')}>Orbit</button>
          <button className="btn" onClick={() => setViewPreset('top')}>Top Plan</button>
          <button
            className="btn"
            disabled={!calibrations.some((c) => c.extrinsics)}
            onClick={() => setViewPreset('camera')}
          >
            Camera View
          </button>
        </div>
      </div>

      {selectedLight && (
        <div className="viewport-gizmo-bar">
          <span style={{ fontWeight: 600, fontSize: 13 }}>{selectedLight.name}</span>
          <span className="muted mono">
            {selectedLight.shape === 'sphere'
              ? `r = ${(selectedLight.radius ?? 0.22).toFixed(2)}m`
              : `${(selectedLight.size ?? [0.4, 0.4, 0.2]).map((v) => v.toFixed(2)).join('×')}m`}
          </span>
          <div className="row">
            <button
              className={`btn ${gizmoMode === 'translate' ? 'primary' : ''}`}
              onClick={() => setGizmoMode('translate')}
              title="Move light (M)"
            >
              Move
            </button>
            <button
              className={`btn ${gizmoMode === 'scale' ? 'primary' : ''}`}
              onClick={() => setGizmoMode('scale')}
              title={
                selectedLight.shape === 'sphere'
                  ? 'Scale sphere radius (R)'
                  : 'Stretch box X/Y/Z independently (R)'
              }
            >
              Resize
            </button>
            <button className="btn" onClick={() => onSelectLight(null)} title="Deselect (Esc)">
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
