import { z } from 'zod';

export const SafeIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'ID must be 1–64 alphanumeric, dash, or underscore characters');

export const Vec3Schema = z.tuple([z.number(), z.number(), z.number()]);
export type Vec3 = z.infer<typeof Vec3Schema>;

export const Vec2Schema = z.tuple([z.number(), z.number()]);
export type Vec2 = z.infer<typeof Vec2Schema>;

export const DisplayUnitsSchema = z.enum(['m', 'ft']);
export type DisplayUnits = z.infer<typeof DisplayUnitsSchema>;

export const PositiveVec3Schema = z.tuple([
  z.number().positive(),
  z.number().positive(),
  z.number().positive(),
]);

export const LightShapeSchema = z.enum(['sphere', 'box']);
export type LightShape = z.infer<typeof LightShapeSchema>;

export const LightActionModeSchema = z.enum(['toggle', 'turn_on', 'turn_off']);
export type LightActionMode = z.infer<typeof LightActionModeSchema>;

export const AudioTriggerModeSchema = z.enum(['snaps_and_claps', 'claps']);
export type AudioTriggerMode = z.infer<typeof AudioTriggerModeSchema>;

export const BeepSoundPresetSchema = z.enum([
  'classic',
  'soft_bell',
  'retro_arcade',
  'sci_fi',
  'marimba',
  'short_click',
  'silent',
]);
export type BeepSoundPreset = z.infer<typeof BeepSoundPresetSchema>;

export const BEEP_SOUND_PRESETS: ReadonlyArray<{ value: BeepSoundPreset; label: string }> = [
  { value: 'classic', label: 'Classic Chime' },
  { value: 'soft_bell', label: 'Soft Bell' },
  { value: 'retro_arcade', label: 'Retro Arcade' },
  { value: 'sci_fi', label: 'Sci-Fi Chirp' },
  { value: 'marimba', label: 'Wood Marimba' },
  { value: 'short_click', label: 'Subtle Tick' },
  { value: 'silent', label: 'Silent (Off)' },
];

export const LightFixtureSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1).default('Light'),
  entityId: z.string().min(1),
  shape: LightShapeSchema.default('sphere'),
  center: Vec3Schema,
  radius: z.number().positive().optional(),
  size: PositiveVec3Schema.optional(),
  enabled: z.boolean().default(true),
  actionOverride: LightActionModeSchema.nullable().default(null),
  clapCountOverride: z.number().int().min(2).max(5).nullable().default(null),
  beepPresetOverride: BeepSoundPresetSchema.nullable().default(null),
});
export type LightFixture = z.infer<typeof LightFixtureSchema>;

export const WallKindSchema = z.enum(['wall', 'divider']);
export type WallKind = z.infer<typeof WallKindSchema>;

export const WallBlockingSchema = z.enum(['pass_through', 'opaque']);
export type WallBlocking = z.infer<typeof WallBlockingSchema>;

export const DEFAULT_WALL_THICKNESS_M = 0.12065; // 4.75" (2x4 framing + 5/8" drywall both sides)

export const WALL_THICKNESS_PRESETS: ReadonlyArray<{ label: string; thicknessM: number }> = [
  { label: '2×4 + 5/8" drywall (4.75" / 121 mm)', thicknessM: 0.12065 },
  { label: '2×4 + 1/2" drywall (4.5" / 114 mm)', thicknessM: 0.1143 },
  { label: '2×6 + 1/2" drywall (6.5" / 165 mm)', thicknessM: 0.1651 },
  { label: '2×6 + 5/8" drywall (6.75" / 171 mm)', thicknessM: 0.17145 },
  { label: '8" Concrete / Block (8" / 203 mm)', thicknessM: 0.2032 },
  { label: 'Thin Line (0)', thicknessM: 0 },
];

export const WallSegmentSchema = z.object({
  id: SafeIdSchema,
  a: Vec2Schema,
  b: Vec2Schema,
  kind: WallKindSchema.default('wall'),
  blocking: WallBlockingSchema.default('opaque'),
  heightM: z.number().min(0.5).max(10).nullable().default(null),
  thicknessM: z.number().min(0).max(2.0).nullable().optional(),
  label: z.string().max(64).optional(),
});
export type WallSegment = z.infer<typeof WallSegmentSchema>;

export const RoomRegionSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1),
  polygon: z.array(Vec2Schema).min(3),
  color: z.string().default('#38bdf8'),
  ceilingHeightM: z.number().min(1.0).max(10).nullable().default(null),
  autoDetected: z.boolean().default(true),
});
export type RoomRegion = z.infer<typeof RoomRegionSchema>;

export const BlueprintBackdropSchema = z.object({
  filename: z.string().min(1),
  imageWidthPx: z.number().int().positive(),
  imageHeightPx: z.number().int().positive(),
  metersPerPixel: z.number().positive(),
  originM: Vec2Schema.default([0, 0]),
  rotationDeg: z.number().default(0),
  opacity: z.number().min(0).max(1).default(0.45),
  visible: z.boolean().default(true),
});
export type BlueprintBackdrop = z.infer<typeof BlueprintBackdropSchema>;

export const CameraSourceTypeSchema = z.enum(['rtsp', 'simulated', 'webcam']);
export type CameraSourceType = z.infer<typeof CameraSourceTypeSchema>;

export const CameraConfigSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1),
  sourceType: CameraSourceTypeSchema.default('rtsp'),
  streamSecretRef: z.string().min(1),
  hasSecret: z.boolean().default(false),
  calibrationId: SafeIdSchema.nullable().default(null),
  audioTriggerEnabled: z.boolean().default(true),
  speakerBeepEnabled: z.boolean().default(true),
  enabled: z.boolean().default(true),
});
export type CameraConfig = z.infer<typeof CameraConfigSchema>;

export const RoomConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  roomId: SafeIdSchema,
  name: z.string().min(1),
  units: z.literal('m').default('m'),
  axes: z.literal('right-handed-z-up').default('right-handed-z-up'),
  dimensions: Vec3Schema.refine(
    ([x, y, z]) => x > 0.5 && y > 0.5 && z > 1.0,
    'Room dimensions must be at least [0.5, 0.5, 1.0] meters',
  ),
  cameras: z.array(CameraConfigSchema).default([]),
  lights: z.array(LightFixtureSchema).default([]),
  acceptanceHalfAngleDeg: z.number().min(2).max(45).default(12),
  clapCount: z.number().int().min(2).max(5).default(3),
  listenWindowSec: z.number().min(2).max(15).default(5),
  clapAction: LightActionModeSchema.default('toggle'),
  audioTriggerMode: AudioTriggerModeSchema.default('snaps_and_claps'),
  audioSensitivity: z.number().min(0.1).max(1.0).default(0.65),
  fingerGunFallback: z.boolean().default(true),
  speakerBeepPreset: BeepSoundPresetSchema.default('classic'),
  minElbowAngleDeg: z.number().min(0).max(170).default(35),
  minForearmPitchDeg: z.number().min(-75).max(45).default(-35),
  minForearmLengthM: z.number().min(0.01).max(0.3).default(0.06),
  minArmVisibility: z.number().min(0.05).max(0.8).default(0.2),
  dwellFrames: z.number().int().min(1).max(12).default(4),
  dryRun: z.boolean().default(true),
});
export type RoomConfig = z.infer<typeof RoomConfigSchema>;

export const FloorConfigSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  floorId: SafeIdSchema,
  name: z.string().min(1),
  units: DisplayUnitsSchema.default('m'),
  axes: z.literal('right-handed-z-up').default('right-handed-z-up'),
  defaultCeilingHeightM: z.number().min(1.1).max(10).default(2.5),
  defaultWallThicknessM: z.number().min(0).max(2.0).default(DEFAULT_WALL_THICKNESS_M),
  walls: z.array(WallSegmentSchema).default([]),
  rooms: z.array(RoomRegionSchema).default([]),
  backdrop: BlueprintBackdropSchema.nullable().default(null),
  cameras: z.array(CameraConfigSchema).default([]),
  lights: z.array(LightFixtureSchema).default([]),
  acceptanceHalfAngleDeg: z.number().min(2).max(45).default(12),
  clapCount: z.number().int().min(2).max(5).default(3),
  listenWindowSec: z.number().min(2).max(15).default(5),
  clapAction: LightActionModeSchema.default('toggle'),
  audioTriggerMode: AudioTriggerModeSchema.default('snaps_and_claps'),
  audioSensitivity: z.number().min(0.1).max(1.0).default(0.65),
  fingerGunFallback: z.boolean().default(true),
  speakerBeepPreset: BeepSoundPresetSchema.default('classic'),
  multiPointMode: z.boolean().default(false),
  multiPointExtendSec: z.number().min(1).max(10).default(3.5),
  minElbowAngleDeg: z.number().min(0).max(170).default(35),
  minForearmPitchDeg: z.number().min(-75).max(45).default(-35),
  minForearmLengthM: z.number().min(0.01).max(0.3).default(0.06),
  minArmVisibility: z.number().min(0.05).max(0.8).default(0.2),
  dwellFrames: z.number().int().min(1).max(12).default(4),
  dryRun: z.boolean().default(true),
});
export type FloorConfig = z.infer<typeof FloorConfigSchema>;

export const ArucoDictionarySchema = z.enum([
  'DICT_4X4_50',
  'DICT_4X4_100',
  'DICT_5X5_100',
  'DICT_6X6_250',
]);
export type ArucoDictionary = z.infer<typeof ArucoDictionarySchema>;

export const CharucoBoardSpecSchema = z
  .object({
    squaresX: z.number().int().min(3).max(20).default(7),
    squaresY: z.number().int().min(3).max(20).default(5),
    squareLengthM: z.number().positive().max(1.0).default(0.12),
    markerLengthM: z.number().positive().max(0.9).default(0.09),
    dictionary: ArucoDictionarySchema.default('DICT_4X4_50'),
  })
  .refine((b) => b.markerLengthM < b.squareLengthM, {
    message: 'markerLengthM must be strictly smaller than squareLengthM',
    path: ['markerLengthM'],
  });
export type CharucoBoardSpec = z.infer<typeof CharucoBoardSpecSchema>;

export const LensProfileSchema = z.object({
  lensProfileId: SafeIdSchema,
  name: z.string().min(1),
  imageWidth: z.number().int().positive(),
  imageHeight: z.number().int().positive(),
  cameraMatrix: z.array(z.array(z.number()).length(3)).length(3),
  distCoeffs: z.array(z.number()),
  distortionModel: z.string().default('plumb_bob'),
  intrinsicsRmsErrorPx: z.number().nonnegative(),
  intrinsicsSampleCount: z.number().int().nonnegative(),
  boardSpec: CharucoBoardSpecSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LensProfile = z.infer<typeof LensProfileSchema>;

export const WallIdSchema = z.enum([
  'south_y0',
  'north_ymax',
  'west_x0',
  'east_xmax',
]);
export type WallId = z.infer<typeof WallIdSchema>;

export const BoardWallPlacementSchema = z.object({
  wall: WallIdSchema.default('north_ymax'),
  /** Horizontal distance in meters from the wall's left corner (facing the wall from inside the room) to the board's left edge. */
  horizontalFromCornerM: z.number().min(0).default(1.2),
  /** Vertical distance in meters from the floor (Z=0) to the bottom edge of the board. */
  heightAboveFloorM: z.number().min(0).default(1.0),
  /** Offset from the wall surface into the room in meters (0 = flat on wall, or distance out into room on a table/stand). */
  wallOffsetM: z.number().min(0).max(20).default(0.005),
});
export type BoardWallPlacement = z.infer<typeof BoardWallPlacementSchema>;

export const WallSegmentCalibrationRefSchema = z.object({
  wallId: SafeIdSchema,
  flipSide: z.boolean().default(false),
  horizontalFromCornerM: z.number().min(0).default(0.5),
  heightAboveFloorM: z.number().min(0).default(1.0),
  wallOffsetM: z.number().min(0).max(20).default(0.005),
});
export type WallSegmentCalibrationRef = z.infer<typeof WallSegmentCalibrationRefSchema>;

export const CalibrationProfileSchema = z.object({
  calibrationId: SafeIdSchema,
  cameraId: SafeIdSchema,
  roomId: SafeIdSchema,
  lensProfileId: SafeIdSchema.nullable().default(null),
  version: z.number().int().min(1).default(1),
  imageWidth: z.number().int().positive(),
  imageHeight: z.number().int().positive(),
  cameraMatrix: z.array(z.array(z.number()).length(3)).length(3),
  distCoeffs: z.array(z.number()),
  distortionModel: z.string().default('plumb_bob'),
  intrinsicsRmsErrorPx: z.number().nonnegative(),
  intrinsicsSampleCount: z.number().int().nonnegative(),
  boardSpec: CharucoBoardSpecSchema,
  extrinsics: z
    .object({
      wallPlacement: BoardWallPlacementSchema.optional(),
      wallRef: WallSegmentCalibrationRefSchema.optional(),
      /** 3x3 rotation matrix transforming room/floor coordinates into OpenCV camera coordinates (X right, Y down, Z forward). */
      roomToCameraR: z.array(z.array(z.number()).length(3)).length(3),
      /** 3-vector translation transforming room/floor coordinates into OpenCV camera coordinates. */
      roomToCameraT: Vec3Schema,
      /** Camera optical center in floor coordinates (meters, Z-up). */
      cameraPositionRoom: Vec3Schema,
      /** Unit forward view direction in floor coordinates. */
      cameraForwardRoom: Vec3Schema,
      /** Unit up direction of camera sensor in floor coordinates. */
      cameraUpRoom: Vec3Schema,
      reprojectionErrorPx: z.number().nonnegative(),
      verifiedAt: z.string(),
    })
    .nullable()
    .default(null),
  stale: z.boolean().default(false),
  staleReason: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CalibrationProfile = z.infer<typeof CalibrationProfileSchema>;

export const PointingCandidateScoreSchema = z.object({
  lightId: z.string(),
  entityId: z.string(),
  angleDeg: z.number(),
  distanceM: z.number(),
  rayHit: z.boolean(),
  withinCone: z.boolean(),
  score: z.number(),
  occludedByWall: z.boolean().optional(),
});
export type PointingCandidateScore = z.infer<typeof PointingCandidateScoreSchema>;

export const ArmDiagnosticSchema = z.object({
  arm: z.enum(['left', 'right']),
  elbowAngleDeg: z.number(),
  forearmPitchDeg: z.number(),
  forearmLengthM: z.number(),
  visibility: z.number(),
  accepted: z.boolean(),
  reason: z.string(),
});
export type ArmDiagnostic = z.infer<typeof ArmDiagnosticSchema>;

export const TelemetryFrameSchema = z.object({
  sessionId: z.string(),
  roomId: z.string(),
  floorId: z.string().optional(),
  cameraId: z.string(),
  activeCameraId: z.string().optional(),
  configVersion: z.number().int(),
  calibrationVersion: z.number().int().nullable(),
  timestampMonotonicMs: z.number(),
  sessionStartUtc: z.string(),
  frameSeq: z.number().int().nonnegative(),
  sourceTimestampMs: z.number().nullable(),
  samplingIntervalMs: z.number().nullable(),
  imageLandmarks: z.array(z.tuple([z.number(), z.number(), z.number()])).nullable(),
  hipRelativeLandmarks: z.array(Vec3Schema).nullable(),
  roomSpaceLandmarks: z.array(Vec3Schema).nullable(),
  poseConfidence: z.number().nullable(),
  localizationMethod: z.enum([
    'floor_anchor',
    'pnp_fallback',
    'upper_body_scale',
    'hand_finger_gun',
    'center_fallback',
    'simulated',
    'none',
  ]),
  pointingRay: z
    .object({
      origin: Vec3Schema,
      direction: Vec3Schema,
    })
    .nullable(),
  candidateScores: z.array(PointingCandidateScoreSchema),
  armDebug: z.array(ArmDiagnosticSchema).optional(),
  selectedEntityId: z.string().nullable(),
  triggerStatus: z.enum([
    'idle',
    'tracking',
    'selected',
    'ambiguous',
    'no_target',
    'dry_run_toggled',
    'ha_toggled',
    'ha_error',
  ]),
  multiPointActive: z.boolean().optional(),
  sessionToggledEntities: z.array(z.string()).optional(),
  listenRemainingSec: z.number().optional(),
  arbitrationStatus: z.string().nullable().optional(),
});
export type TelemetryFrame = z.infer<typeof TelemetryFrameSchema>;

/**
 * Convert room-space coordinates (right-handed Z-up: X east, Y north, Z up)
 * to Three.js world coordinates (right-handed Y-up: X east, Y up, Z south = -Y_room).
 */
export function roomToThreeJs(p: Vec3): Vec3 {
  return [p[0], p[2], -p[1]];
}

/**
 * Inverse of roomToThreeJs: Three.js Y-up back to room Z-up.
 */
export function threeJsToRoom(p: Vec3): Vec3 {
  return [p[0], -p[2], p[1]];
}

export interface BoardGeometryRoom {
  bottomLeft: Vec3;
  bottomRight: Vec3;
  topRight: Vec3;
  topLeft: Vec3;
  center: Vec3;
  rightDir: Vec3;
  upDir: Vec3;
  normalIntoRoom: Vec3;
  widthM: number;
  heightM: number;
}

/**
 * Computes exact 3D coordinates of a wall-mounted ChArUco board in room coordinates (Z-up).
 * Looking at each wall from inside the room:
 * - north_ymax (y = W): left is x = 0, right is x = L, normal points -Y
 * - south_y0   (y = 0): left is x = L, right is x = 0, normal points +Y
 * - west_x0    (x = 0): left is y = 0, right is y = W, normal points +X
 * - east_xmax  (x = L): left is y = W, right is y = 0, normal points -X
 */
export function computeWallBoardGeometry(
  roomDims: Vec3,
  placement: BoardWallPlacement,
  board: CharucoBoardSpec,
): BoardGeometryRoom {
  const [L, W] = roomDims;
  const widthM = board.squaresX * board.squareLengthM;
  const heightM = board.squaresY * board.squareLengthM;
  const h = placement.horizontalFromCornerM;
  const z0 = placement.heightAboveFloorM;
  const d = placement.wallOffsetM;

  let bottomLeft: Vec3;
  let rightDir: Vec3;
  let normalIntoRoom: Vec3;

  switch (placement.wall) {
    case 'north_ymax':
      bottomLeft = [h, W - d, z0];
      rightDir = [1, 0, 0];
      normalIntoRoom = [0, -1, 0];
      break;
    case 'south_y0':
      bottomLeft = [L - h, d, z0];
      rightDir = [-1, 0, 0];
      normalIntoRoom = [0, 1, 0];
      break;
    case 'west_x0':
      bottomLeft = [d, h, z0];
      rightDir = [0, 1, 0];
      normalIntoRoom = [1, 0, 0];
      break;
    case 'east_xmax':
      bottomLeft = [L - d, W - h, z0];
      rightDir = [0, -1, 0];
      normalIntoRoom = [-1, 0, 0];
      break;
  }

  const upDir: Vec3 = [0, 0, 1];
  const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
  const roundedBottomLeft: Vec3 = [r6(bottomLeft[0]), r6(bottomLeft[1]), r6(bottomLeft[2])];
  const bottomRight: Vec3 = [
    r6(roundedBottomLeft[0] + rightDir[0] * widthM),
    r6(roundedBottomLeft[1] + rightDir[1] * widthM),
    r6(roundedBottomLeft[2]),
  ];
  const topLeft: Vec3 = [
    r6(roundedBottomLeft[0]),
    r6(roundedBottomLeft[1]),
    r6(roundedBottomLeft[2] + heightM),
  ];
  const topRight: Vec3 = [
    r6(bottomRight[0]),
    r6(bottomRight[1]),
    r6(bottomRight[2] + heightM),
  ];
  const center: Vec3 = [
    r6((roundedBottomLeft[0] + topRight[0]) / 2),
    r6((roundedBottomLeft[1] + topRight[1]) / 2),
    r6((roundedBottomLeft[2] + topRight[2]) / 2),
  ];

  return {
    bottomLeft: roundedBottomLeft,
    bottomRight,
    topRight,
    topLeft,
    center,
    rightDir,
    upDir,
    normalIntoRoom,
    widthM,
    heightM,
  };
}

/**
 * Returns the four 3D corners of the given wall as viewed from inside the room:
 * [Top-Left, Top-Right, Bottom-Right, Bottom-Left].
 */
export function getWallCornersRoom(roomDims: Vec3, wall: WallId): [Vec3, Vec3, Vec3, Vec3] {
  const [L, W, H] = roomDims;
  switch (wall) {
    case 'north_ymax':
      return [
        [0, W, H],
        [L, W, H],
        [L, W, 0],
        [0, W, 0],
      ];
    case 'south_y0':
      return [
        [L, 0, H],
        [0, 0, H],
        [0, 0, 0],
        [L, 0, 0],
      ];
    case 'west_x0':
      return [
        [0, 0, H],
        [0, W, H],
        [0, W, 0],
        [0, 0, 0],
      ];
    case 'east_xmax':
      return [
        [L, W, H],
        [L, 0, H],
        [L, 0, 0],
        [L, W, 0],
      ];
  }
}

function isFiniteVec3(v: Vec3): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function rayIntersectsAabb(origin: Vec3, dir: Vec3, center: Vec3, size: Vec3): boolean {
  let tMin = 0;
  let tMax = Infinity;
  for (let axis = 0; axis < 3; axis++) {
    const half = Math.max(size[axis], 1e-4) * 0.5;
    const minB = center[axis] - half;
    const maxB = center[axis] + half;
    const d = dir[axis];
    const o = origin[axis];
    if (Math.abs(d) < 1e-9) {
      if (o < minB || o > maxB) return false;
    } else {
      let t1 = (minB - o) / d;
      let t2 = (maxB - o) / d;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax) return false;
    }
  }
  return tMax >= 0;
}

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-9) return [0, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export interface PointingSelectionResult {
  selectedLightId: string | null;
  selectedEntityId: string | null;
  status: 'selected' | 'ambiguous' | 'no_target';
  candidates: PointingCandidateScore[];
}

/**
 * Evaluates a pointing ray against all enabled room/floor light fixtures.
 * Rejects fixtures behind the wrist (dot <= 0), outside the acceptance half-angle,
 * or blocked by an opaque wall segment when floor walls are provided.
 */
export function selectPointingTarget(
  origin: Vec3,
  directionRaw: Vec3,
  lights: LightFixture[],
  acceptanceHalfAngleDeg = 12,
  ambiguityMarginDeg = 3.0,
  walls?: WallSegment[],
  defaultCeilingHeightM = 2.5,
): PointingSelectionResult {
  if (!isFiniteVec3(origin) || !isFiniteVec3(directionRaw)) {
    return { selectedLightId: null, selectedEntityId: null, status: 'no_target', candidates: [] };
  }
  const dir = normalize(directionRaw);
  if (dir[0] === 0 && dir[1] === 0 && dir[2] === 0) {
    return { selectedLightId: null, selectedEntityId: null, status: 'no_target', candidates: [] };
  }
  const candidates: PointingCandidateScore[] = [];

  for (const light of lights) {
    if (!light.enabled || !isFiniteVec3(light.center)) continue;
    const toLight: Vec3 = [
      light.center[0] - origin[0],
      light.center[1] - origin[1],
      light.center[2] - origin[2],
    ];
    const dist = Math.hypot(toLight[0], toLight[1], toLight[2]);
    if (dist < 1e-4) continue;

    const toLightNorm: Vec3 = [
      toLight[0] / dist,
      toLight[1] / dist,
      toLight[2] / dist,
    ];
    const cosAngle = Math.max(-1, Math.min(1, dot(dir, toLightNorm)));
    if (cosAngle <= 0) continue; // Reject targets behind the wrist

    const angleDeg = (Math.acos(cosAngle) * 180) / Math.PI;
    const occludedByWall =
      walls && walls.length > 0
        ? segmentIntersectsOpaqueWall(origin, light.center, walls, defaultCeilingHeightM)
        : false;

    let rayHit = false;
    let angularRadiusDeg = 0;

    if (light.shape === 'sphere') {
      const effectiveRadius = Math.max(light.radius ?? 0.2, 0.01);
      const proj = dot(toLight, dir);
      const closest: Vec3 = [
        origin[0] + dir[0] * proj,
        origin[1] + dir[1] * proj,
        origin[2] + dir[2] * proj,
      ];
      const perpDist = Math.hypot(
        light.center[0] - closest[0],
        light.center[1] - closest[1],
        light.center[2] - closest[2],
      );
      rayHit = !occludedByWall && perpDist <= effectiveRadius;
      angularRadiusDeg = (Math.atan2(effectiveRadius, dist) * 180) / Math.PI;
    } else {
      const boxSize: Vec3 = light.size ?? [0.4, 0.4, 0.2];
      rayHit = !occludedByWall && rayIntersectsAabb(origin, dir, light.center, boxSize);
      // Approximate projected half-extent perpendicular to the viewing direction
      const projHalfExtent =
        0.5 *
        Math.hypot(
          boxSize[0] * (1 - Math.abs(toLightNorm[0])),
          boxSize[1] * (1 - Math.abs(toLightNorm[1])),
          boxSize[2] * (1 - Math.abs(toLightNorm[2])),
        );
      angularRadiusDeg = (Math.atan2(Math.max(projHalfExtent, 0.02), dist) * 180) / Math.PI;
    }

    const withinCone = !occludedByWall && (angleDeg <= acceptanceHalfAngleDeg + angularRadiusDeg || rayHit);
    const effectiveConeDeg = Math.max(acceptanceHalfAngleDeg + angularRadiusDeg, 1);
    const score = withinCone ? Math.max(0, 1 - angleDeg / effectiveConeDeg) : 0;

    candidates.push({
      lightId: light.id,
      entityId: light.entityId,
      angleDeg: Number(angleDeg.toFixed(2)),
      distanceM: Number(dist.toFixed(3)),
      rayHit,
      withinCone,
      score: Number(score.toFixed(4)),
      ...(occludedByWall ? { occludedByWall: true } : {}),
    });
  }

  // Prioritize direct ray intersections, then smallest angle to fixture center
  candidates.sort((a, b) => {
    if (a.rayHit !== b.rayHit) return a.rayHit ? -1 : 1;
    return a.angleDeg - b.angleDeg;
  });
  const eligible = candidates.filter((c) => c.withinCone);

  if (eligible.length === 0) {
    return { selectedLightId: null, selectedEntityId: null, status: 'no_target', candidates };
  }

  // Deduplicate by entityId so multiple 3D fixtures mapped to the same HA entity never conflict
  const uniqueEligible: PointingCandidateScore[] = [];
  const seenEntities = new Set<string>();
  for (const c of eligible) {
    if (!seenEntities.has(c.entityId)) {
      seenEntities.add(c.entityId);
      uniqueEligible.push(c);
    }
  }

  const first = uniqueEligible[0];
  const second = uniqueEligible[1];
  if (second) {
    const bothDirectHits = first.rayHit && second.rayHit;
    const neitherDirectHit = !first.rayHit && !second.rayHit;
    if (
      (bothDirectHits || neitherDirectHit) &&
      Math.abs(second.angleDeg - first.angleDeg) < ambiguityMarginDeg
    ) {
      return { selectedLightId: null, selectedEntityId: null, status: 'ambiguous', candidates };
    }
  }

  return {
    selectedLightId: first.lightId,
    selectedEntityId: first.entityId,
    status: 'selected',
    candidates,
  };
}

// ============================================================================
// Floorplan Wall-Segment Geometry, Occlusion, Auto-Room Detection & Units
// ============================================================================

export interface WallSegmentBasis {
  left2d: Vec2;
  right2d: Vec2;
  lengthM: number;
  heightM: number;
  rightDir: Vec3;
  upDir: Vec3;
  normalIntoRoom: Vec3;
}

/**
 * Computes orthonormal basis for an arbitrary 2D floorplan wall segment.
 * Uses right-hand rule matching charuco.py (boardNormal = rightDir × upDir):
 * - flipSide=false: a -> b is left -> right; normal points to the right of a->b.
 * - flipSide=true:  b -> a is left -> right; normal points to the opposite side.
 */
export function computeWallSegmentBasis(
  wall: Pick<WallSegment, 'a' | 'b' | 'heightM'>,
  defaultHeightM: number,
  flipSide = false,
): WallSegmentBasis {
  const dx = wall.b[0] - wall.a[0];
  const dy = wall.b[1] - wall.a[1];
  const lengthM = Math.hypot(dx, dy);
  if (lengthM < 1e-4) {
    throw new Error('Wall segment is too short (< 0.1mm)');
  }
  const tx = dx / lengthM;
  const ty = dy / lengthM;
  const heightM = wall.heightM ?? defaultHeightM;
  const upDir: Vec3 = [0, 0, 1];

  if (!flipSide) {
    return {
      left2d: [wall.a[0], wall.a[1]],
      right2d: [wall.b[0], wall.b[1]],
      lengthM,
      heightM,
      rightDir: [tx, ty, 0],
      upDir,
      normalIntoRoom: [ty, -tx, 0],
    };
  }
  return {
    left2d: [wall.b[0], wall.b[1]],
    right2d: [wall.a[0], wall.a[1]],
    lengthM,
    heightM,
    rightDir: [-tx, -ty, 0],
    upDir,
    normalIntoRoom: [-ty, tx, 0],
  };
}

export const WallCornerInsetsSchema = z.object({
  leftM: z.number().min(0).default(0),
  rightM: z.number().min(0).default(0),
  topM: z.number().min(0).default(0),
  bottomM: z.number().min(0).default(0),
});
export type WallCornerInsets = z.infer<typeof WallCornerInsetsSchema>;

/**
 * Returns the 4 3D corners of any floorplan wall segment as viewed from the active side:
 * [Top-Left, Top-Right, Bottom-Right, Bottom-Left].
 * Optional insets shift the rectangle inward along the wall plane (e.g. a window or known sub-rectangle).
 */
export function getWallSegmentCorners3d(
  wall: Pick<WallSegment, 'a' | 'b' | 'heightM'>,
  defaultHeightM: number,
  flipSide = false,
  insets?: Partial<WallCornerInsets>,
): [Vec3, Vec3, Vec3, Vec3] {
  const { left2d, rightDir, lengthM, heightM } = computeWallSegmentBasis(
    wall,
    defaultHeightM,
    flipSide,
  );
  const leftInset = Math.max(0, insets?.leftM ?? 0);
  const rightInset = Math.max(0, insets?.rightM ?? 0);
  const topInset = Math.max(0, insets?.topM ?? 0);
  const bottomInset = Math.max(0, insets?.bottomM ?? 0);

  if (leftInset + rightInset >= lengthM - 1e-3) {
    throw new Error('Wall horizontal insets exceed wall length');
  }
  if (topInset + bottomInset >= heightM - 1e-3) {
    throw new Error('Wall vertical insets exceed wall height');
  }

  const uLeft = leftInset;
  const uRight = lengthM - rightInset;
  const zTop = heightM - topInset;
  const zBottom = bottomInset;

  const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
  const pLeftX = left2d[0] + rightDir[0] * uLeft;
  const pLeftY = left2d[1] + rightDir[1] * uLeft;
  const pRightX = left2d[0] + rightDir[0] * uRight;
  const pRightY = left2d[1] + rightDir[1] * uRight;

  return [
    [r6(pLeftX), r6(pLeftY), r6(zTop)],
    [r6(pRightX), r6(pRightY), r6(zTop)],
    [r6(pRightX), r6(pRightY), r6(zBottom)],
    [r6(pLeftX), r6(pLeftY), r6(zBottom)],
  ];
}

/**
 * Computes exact 3D ChArUco board coordinates mounted on an arbitrary floorplan wall segment.
 */
export function computeWallSegmentBoardGeometry(
  wall: Pick<WallSegment, 'a' | 'b' | 'heightM'>,
  defaultHeightM: number,
  ref: WallSegmentCalibrationRef,
  board: CharucoBoardSpec,
): BoardGeometryRoom {
  const { left2d, rightDir, upDir, normalIntoRoom } = computeWallSegmentBasis(
    wall,
    defaultHeightM,
    ref.flipSide,
  );
  const widthM = board.squaresX * board.squareLengthM;
  const heightM = board.squaresY * board.squareLengthM;
  const h = ref.horizontalFromCornerM;
  const z0 = ref.heightAboveFloorM;
  const d = ref.wallOffsetM;

  const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
  const bottomLeft: Vec3 = [
    r6(left2d[0] + rightDir[0] * h + normalIntoRoom[0] * d),
    r6(left2d[1] + rightDir[1] * h + normalIntoRoom[1] * d),
    r6(z0),
  ];
  const bottomRight: Vec3 = [
    r6(bottomLeft[0] + rightDir[0] * widthM),
    r6(bottomLeft[1] + rightDir[1] * widthM),
    r6(bottomLeft[2]),
  ];
  const topLeft: Vec3 = [bottomLeft[0], bottomLeft[1], r6(bottomLeft[2] + heightM)];
  const topRight: Vec3 = [bottomRight[0], bottomRight[1], r6(bottomRight[2] + heightM)];
  const center: Vec3 = [
    r6((bottomLeft[0] + topRight[0]) / 2),
    r6((bottomLeft[1] + topRight[1]) / 2),
    r6((bottomLeft[2] + topRight[2]) / 2),
  ];

  return {
    bottomLeft,
    bottomRight,
    topRight,
    topLeft,
    center,
    rightDir: [r6(rightDir[0]), r6(rightDir[1]), r6(rightDir[2])],
    upDir,
    normalIntoRoom: [r6(normalIntoRoom[0]), r6(normalIntoRoom[1]), r6(normalIntoRoom[2])],
    widthM,
    heightM,
  };
}

export interface FloorBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  maxH: number;
  widthX: number;
  depthY: number;
  centerX: number;
  centerY: number;
}

export function computeFloorBounds(
  walls: WallSegment[],
  rooms: RoomRegion[],
  lights: LightFixture[],
  defaultCeilingHeightM = 2.5,
): FloorBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxH = defaultCeilingHeightM;

  const pushPt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const w of walls) {
    pushPt(w.a[0], w.a[1]);
    pushPt(w.b[0], w.b[1]);
    if (w.heightM && w.heightM > maxH) maxH = w.heightM;
  }
  for (const r of rooms) {
    for (const pt of r.polygon) pushPt(pt[0], pt[1]);
    if (r.ceilingHeightM && r.ceilingHeightM > maxH) maxH = r.ceilingHeightM;
  }
  for (const l of lights) {
    pushPt(l.center[0], l.center[1]);
    if (l.center[2] + 0.2 > maxH) maxH = l.center[2] + 0.2;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return {
      minX: 0,
      minY: 0,
      maxX: 4.8,
      maxY: 3.9,
      maxH: defaultCeilingHeightM,
      widthX: 4.8,
      depthY: 3.9,
      centerX: 2.4,
      centerY: 1.95,
    };
  }

  const widthX = Math.max(0.5, maxX - minX);
  const depthY = Math.max(0.5, maxY - minY);
  return {
    minX,
    minY,
    maxX: minX + widthX,
    maxY: minY + depthY,
    maxH,
    widthX,
    depthY,
    centerX: minX + widthX / 2,
    centerY: minY + depthY / 2,
  };
}

export function computeFloorWireframeEdges(
  walls: WallSegment[],
  defaultCeilingHeightM = 2.5,
): Array<[Vec3, Vec3]> {
  const edges: Array<[Vec3, Vec3]> = [];
  for (const w of walls) {
    if (w.kind !== 'wall') continue;
    const h = w.heightM ?? defaultCeilingHeightM;
    const a0: Vec3 = [w.a[0], w.a[1], 0];
    const b0: Vec3 = [w.b[0], w.b[1], 0];
    const a1: Vec3 = [w.a[0], w.a[1], h];
    const b1: Vec3 = [w.b[0], w.b[1], h];
    edges.push([a0, b0], [a1, b1], [a0, a1], [b0, b1]);
  }
  return edges;
}

/**
 * Checks if the 3D line segment origin -> target intersects any opaque wall quad (0 <= z <= wallHeight).
 */
export function segmentIntersectsOpaqueWall(
  origin: Vec3,
  target: Vec3,
  walls: WallSegment[],
  defaultCeilingHeightM = 2.5,
): boolean {
  const rdx = target[0] - origin[0];
  const rdy = target[1] - origin[1];
  const rdz = target[2] - origin[2];

  for (const w of walls) {
    if (w.kind !== 'wall' || w.blocking !== 'opaque') continue;
    const wdx = w.b[0] - w.a[0];
    const wdy = w.b[1] - w.a[1];
    const denom = rdx * wdy - rdy * wdx;
    if (Math.abs(denom) < 1e-9) continue;

    const qpx = w.a[0] - origin[0];
    const qpy = w.a[1] - origin[1];
    const t = (qpx * wdy - qpy * wdx) / denom;
    const u = (qpx * rdy - qpy * rdx) / denom;

    if (t > 1e-4 && t < 1 - 1e-4 && u >= -1e-4 && u <= 1 + 1e-4) {
      const zHit = origin[2] + t * rdz;
      const wallH = w.heightM ?? defaultCeilingHeightM;
      if (zHit >= -0.05 && zHit <= wallH + 0.05) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Clips a 3D ray (origin + dir * maxDist) against the nearest opaque wall, returning the hit distance
 * or maxDist if unobstructed. Useful for rendering pointing rays in 2D and 3D views.
 */
export function clipRayToOpaqueWalls(
  origin: Vec3,
  directionRaw: Vec3,
  walls: WallSegment[],
  defaultCeilingHeightM = 2.5,
  maxDist = 12.0,
): number {
  const dir = normalize(directionRaw);
  if (dir[0] === 0 && dir[1] === 0 && dir[2] === 0) return maxDist;
  let bestT = maxDist;

  for (const w of walls) {
    if (w.kind !== 'wall' || w.blocking !== 'opaque') continue;
    const wdx = w.b[0] - w.a[0];
    const wdy = w.b[1] - w.a[1];
    const denom = dir[0] * wdy - dir[1] * wdx;
    if (Math.abs(denom) < 1e-9) continue;

    const qpx = w.a[0] - origin[0];
    const qpy = w.a[1] - origin[1];
    const t = (qpx * wdy - qpy * wdx) / denom;
    const u = (qpx * dir[1] - qpy * dir[0]) / denom;

    if (t > 0.05 && t < bestT && u >= -1e-4 && u <= 1 + 1e-4) {
      const zHit = origin[2] + t * dir[2];
      const wallH = w.heightM ?? defaultCeilingHeightM;
      if (zHit >= -0.05 && zHit <= wallH + 0.05) {
        bestT = t;
      }
    }
  }
  return bestT;
}

export function pointInPolygon2d(pt: Vec2, polygon: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersect =
      yi > pt[1] !== yj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function polygonAreaAndCentroid(polygon: Vec2[]): {
  signedArea: number;
  area: number;
  centroid: Vec2;
} {
  let a2 = 0;
  let cx = 0;
  let cy = 0;
  const n = polygon.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = polygon[i];
    const [x1, y1] = polygon[(i + 1) % n];
    const cross = x0 * y1 - x1 * y0;
    a2 += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  const signedArea = a2 * 0.5;
  if (Math.abs(signedArea) < 1e-7) {
    const avgX = polygon.reduce((s, p) => s + p[0], 0) / Math.max(1, n);
    const avgY = polygon.reduce((s, p) => s + p[1], 0) / Math.max(1, n);
    return { signedArea: 0, area: 0, centroid: [avgX, avgY] };
  }
  return {
    signedArea,
    area: Math.abs(signedArea),
    centroid: [cx / (6 * signedArea), cy / (6 * signedArea)],
  };
}

export function findRoomForPoint(pt: Vec2, rooms: RoomRegion[]): RoomRegion | null {
  let best: RoomRegion | null = null;
  let bestArea = Infinity;
  for (const r of rooms) {
    if (pointInPolygon2d(pt, r.polygon)) {
      const { area } = polygonAreaAndCentroid(r.polygon);
      if (area < bestArea) {
        bestArea = area;
        best = r;
      }
    }
  }
  return best;
}

const ROOM_PALETTE = [
  '#38bdf8',
  '#22c55e',
  '#a855f7',
  '#f59e0b',
  '#ec4899',
  '#14b8a6',
  '#6366f1',
  '#f97316',
];

/**
 * Automatically detects enclosed room polygons from wall + divider segments using planar half-edge
 * face extraction. Snaps close endpoints, splits T-junctions & crossings, prunes dangling spurs,
 * and preserves names/colors/ceiling overrides of matching existing rooms.
 */
export function detectEnclosedRooms(
  walls: WallSegment[],
  existingRooms: RoomRegion[] = [],
): RoomRegion[] {
  const validSegs = walls.filter((w) => Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) >= 0.05);
  if (validSegs.length < 3) {
    return existingRooms.filter((r) => !r.autoDetected);
  }

  // 1. Cluster/snap vertices within 0.06m
  const vertices: Vec2[] = [];
  const snapDist = 0.06;
  const getOrAddVertex = (pt: Vec2): number => {
    for (let i = 0; i < vertices.length; i++) {
      if (Math.hypot(vertices[i][0] - pt[0], vertices[i][1] - pt[1]) <= snapDist) {
        return i;
      }
    }
    vertices.push([Number(pt[0].toFixed(4)), Number(pt[1].toFixed(4))]);
    return vertices.length - 1;
  };

  interface RawSeg {
    aIdx: number;
    bIdx: number;
    a: Vec2;
    b: Vec2;
    tSplits: number[];
  }

  const segs: RawSeg[] = validSegs.map((w) => {
    const aIdx = getOrAddVertex(w.a);
    const bIdx = getOrAddVertex(w.b);
    return {
      aIdx,
      bIdx,
      a: vertices[aIdx],
      b: vertices[bIdx],
      tSplits: [0, 1],
    };
  });

  // 2. Split at T-junctions (existing vertex lying on segment interior) & segment-segment crossings
  const epsOnSeg = 0.035;
  for (let sIdx = 0; sIdx < segs.length; sIdx++) {
    const seg = segs[sIdx];
    if (seg.aIdx === seg.bIdx) continue;
    const dx = seg.b[0] - seg.a[0];
    const dy = seg.b[1] - seg.a[1];
    const lenSq = dx * dx + dy * dy;
    const len = Math.sqrt(lenSq);
    if (len < 0.05) continue;

    for (let vIdx = 0; vIdx < vertices.length; vIdx++) {
      if (vIdx === seg.aIdx || vIdx === seg.bIdx) continue;
      const v = vertices[vIdx];
      const t = ((v[0] - seg.a[0]) * dx + (v[1] - seg.a[1]) * dy) / lenSq;
      if (t <= epsOnSeg / len || t >= 1 - epsOnSeg / len) continue;
      const px = seg.a[0] + t * dx;
      const py = seg.a[1] + t * dy;
      if (Math.hypot(v[0] - px, v[1] - py) <= epsOnSeg) {
        seg.tSplits.push(t);
      }
    }
  }

  for (let i = 0; i < segs.length; i++) {
    const s1 = segs[i];
    if (s1.aIdx === s1.bIdx) continue;
    const dx1 = s1.b[0] - s1.a[0];
    const dy1 = s1.b[1] - s1.a[1];
    const len1 = Math.hypot(dx1, dy1);
    if (len1 < 0.05) continue;

    for (let j = i + 1; j < segs.length; j++) {
      const s2 = segs[j];
      if (s2.aIdx === s2.bIdx) continue;
      const dx2 = s2.b[0] - s2.a[0];
      const dy2 = s2.b[1] - s2.a[1];
      const len2 = Math.hypot(dx2, dy2);
      if (len2 < 0.05) continue;

      const denom = dx1 * dy2 - dy1 * dx2;
      if (Math.abs(denom) < 1e-7) continue;

      const qpx = s2.a[0] - s1.a[0];
      const qpy = s2.a[1] - s1.a[1];
      const t1 = (qpx * dy2 - qpy * dx2) / denom;
      const t2 = (qpx * dy1 - qpy * dx1) / denom;

      const margin1 = epsOnSeg / len1;
      const margin2 = epsOnSeg / len2;
      if (t1 > margin1 && t1 < 1 - margin1 && t2 > margin2 && t2 < 1 - margin2) {
        const ix = s1.a[0] + t1 * dx1;
        const iy = s1.a[1] + t1 * dy1;
        getOrAddVertex([ix, iy]);
        s1.tSplits.push(t1);
        s2.tSplits.push(t2);
      }
    }
  }

  // 3. Build unique undirected edge set
  const adj = new Map<number, Set<number>>();
  const addEdge = (u: number, v: number) => {
    if (u === v) return;
    if (!adj.has(u)) adj.set(u, new Set());
    if (!adj.has(v)) adj.set(v, new Set());
    adj.get(u)!.add(v);
    adj.get(v)!.add(u);
  };

  for (const seg of segs) {
    if (seg.aIdx === seg.bIdx) continue;
    const sortedT = [...seg.tSplits].sort((a, b) => a - b);
    const chain: number[] = [];
    for (const t of sortedT) {
      const pt: Vec2 = [
        seg.a[0] + t * (seg.b[0] - seg.a[0]),
        seg.a[1] + t * (seg.b[1] - seg.a[1]),
      ];
      const vid = t === 0 ? seg.aIdx : t === 1 ? seg.bIdx : getOrAddVertex(pt);
      if (chain.length === 0 || chain[chain.length - 1] !== vid) {
        chain.push(vid);
      }
    }
    for (let k = 0; k < chain.length - 1; k++) {
      addEdge(chain[k], chain[k + 1]);
    }
  }

  // 4. Prune degree <= 1 dangling spurs iteratively
  let changed = true;
  while (changed) {
    changed = false;
    for (const [v, nbrs] of Array.from(adj.entries())) {
      if (nbrs.size <= 1) {
        for (const n of nbrs) {
          adj.get(n)?.delete(v);
        }
        adj.delete(v);
        changed = true;
      }
    }
  }

  // 5. Build CCW-sorted half-edges per vertex & walk minimal faces
  const outgoing = new Map<number, number[]>();
  for (const [u, nbrs] of adj.entries()) {
    const sorted = Array.from(nbrs).sort((a, b) => {
      const angA = Math.atan2(vertices[a][1] - vertices[u][1], vertices[a][0] - vertices[u][0]);
      const angB = Math.atan2(vertices[b][1] - vertices[u][1], vertices[b][0] - vertices[u][0]);
      return angA - angB;
    });
    outgoing.set(u, sorted);
  }

  const visitedHalfEdges = new Set<string>();
  const detectedPolys: Vec2[][] = [];

  for (const [u0, nbrs] of outgoing.entries()) {
    for (const v0 of nbrs) {
      const startKey = `${u0}->${v0}`;
      if (visitedHalfEdges.has(startKey)) continue;

      const cycleVerts: number[] = [];
      let u = u0;
      let v = v0;
      let steps = 0;
      let closed = false;

      while (steps < 500) {
        steps += 1;
        const key = `${u}->${v}`;
        if (visitedHalfEdges.has(key)) {
          closed = u === u0 && v === v0;
          break;
        }
        visitedHalfEdges.add(key);
        cycleVerts.push(u);

        const vNbrs = outgoing.get(v);
        if (!vNbrs || vNbrs.length === 0) break;
        const revIdx = vNbrs.indexOf(u);
        if (revIdx === -1) break;
        // Sharpest clockwise turn from v->u traces the minimal CCW interior face
        const nextIdx = (revIdx - 1 + vNbrs.length) % vNbrs.length;
        const nextV = vNbrs[nextIdx];
        u = v;
        v = nextV;
        if (u === u0 && v === v0) {
          closed = true;
          break;
        }
      }

      if (closed && cycleVerts.length >= 3) {
        const poly = cycleVerts.map((idx) => [
          Number(vertices[idx][0].toFixed(3)),
          Number(vertices[idx][1].toFixed(3)),
        ] as Vec2);
        const { signedArea } = polygonAreaAndCentroid(poly);
        if (signedArea > 0.25) {
          detectedPolys.push(poly);
        }
      }
    }
  }

  // 6. Match against existing rooms so names, colors & ceiling overrides persist across wall edits
  const manualRooms = existingRooms.filter((r) => !r.autoDetected);
  const autoExisting = existingRooms.filter((r) => r.autoDetected);
  const usedExisting = new Set<string>();
  const existingStats = autoExisting.map((r) => ({
    room: r,
    ...polygonAreaAndCentroid(r.polygon),
  }));

  const matched: RoomRegion[] = detectedPolys.map((poly, idx) => {
    const { centroid } = polygonAreaAndCentroid(poly);
    let match = existingStats.find(
      (ex) => !usedExisting.has(ex.room.id) && pointInPolygon2d(ex.centroid, poly),
    );
    if (!match) {
      let bestDist = 1.25;
      for (const ex of existingStats) {
        if (usedExisting.has(ex.room.id)) continue;
        const d = Math.hypot(ex.centroid[0] - centroid[0], ex.centroid[1] - centroid[1]);
        if (d < bestDist) {
          bestDist = d;
          match = ex;
        }
      }
    }
    if (match) {
      usedExisting.add(match.room.id);
      return {
        id: match.room.id,
        name: match.room.name,
        polygon: poly,
        color: match.room.color,
        ceilingHeightM: match.room.ceilingHeightM,
        autoDetected: true,
      };
    }
    return {
      id: `room-auto-${idx + 1}`,
      name: `Room ${idx + 1}`,
      polygon: poly,
      color: ROOM_PALETTE[idx % ROOM_PALETTE.length],
      ceilingHeightM: null,
      autoDetected: true,
    };
  });

  // Deduplicate room IDs cleanly if an index collides with a preserved room ID
  const seenIds = new Set<string>(manualRooms.map((r) => r.id));
  for (let i = 0; i < matched.length; i++) {
    let cid = matched[i].id;
    let suffix = 1;
    while (seenIds.has(cid)) {
      cid = `room-auto-${i + 1}-${suffix++}`;
    }
    seenIds.add(cid);
    matched[i] = { ...matched[i], id: cid };
  }

  return [...matched, ...manualRooms];
}

// ============================================================================
// Units Formatting & Sample Open-Concept Floor
// ============================================================================

export const METERS_PER_FOOT = 0.3048;

export function metersToFeet(meters: number): number {
  return meters / METERS_PER_FOOT;
}

export function feetToMeters(feet: number): number {
  return feet * METERS_PER_FOOT;
}

export function formatDistance(meters: number, units: DisplayUnits): string {
  if (!Number.isFinite(meters)) return '0';
  if (units === 'm') {
    return `${Number(meters.toFixed(3))}m`;
  }
  const totalInches = Math.round((meters / METERS_PER_FOOT) * 12);
  const sign = totalInches < 0 ? '-' : '';
  const absIn = Math.abs(totalInches);
  const ft = Math.floor(absIn / 12);
  const inches = absIn % 12;
  return inches === 0 ? `${sign}${ft}'` : `${sign}${ft}' ${inches}"`;
}

export function formatArea(sqMeters: number, units: DisplayUnits): string {
  if (units === 'm') {
    return `${sqMeters.toFixed(1)} m²`;
  }
  const sqFt = sqMeters / (METERS_PER_FOOT * METERS_PER_FOOT);
  return `${sqFt.toFixed(0)} sq ft`;
}

export function createSampleMainFloor(): FloorConfig {
  const walls: WallSegment[] = [
    // Living Room (0..4.8 x 0..3.9) + Kitchen (4.8..8.2 x 0..3.9) with 2.4m openway
    { id: 'w-south-main', a: [0, 0], b: [8.2, 0], kind: 'wall', blocking: 'opaque', heightM: null },
    { id: 'w-east-kitchen', a: [8.2, 0], b: [8.2, 3.9], kind: 'wall', blocking: 'opaque', heightM: null },
    { id: 'w-north-main', a: [8.2, 3.9], b: [0, 3.9], kind: 'wall', blocking: 'opaque', heightM: null },
    { id: 'w-west-living', a: [0, 3.9], b: [0, 0], kind: 'wall', blocking: 'opaque', heightM: null },
    // Short stub wall + invisible room divider across the 2.4m wide openway at x=4.8
    { id: 'w-stub-south', a: [4.8, 0], b: [4.8, 0.75], kind: 'wall', blocking: 'opaque', heightM: null },
    { id: 'w-open-divider', a: [4.8, 0.75], b: [4.8, 3.15], kind: 'divider', blocking: 'pass_through', heightM: null },
    { id: 'w-stub-north', a: [4.8, 3.15], b: [4.8, 3.9], kind: 'wall', blocking: 'opaque', heightM: null },
  ];

  const detected = detectEnclosedRooms(walls, [
    {
      id: 'room-living',
      name: 'Living Room',
      polygon: [
        [0, 0],
        [4.8, 0],
        [4.8, 3.9],
        [0, 3.9],
      ],
      color: '#38bdf8',
      ceilingHeightM: null,
      autoDetected: true,
    },
    {
      id: 'room-kitchen',
      name: 'Kitchen',
      polygon: [
        [4.8, 0],
        [8.2, 0],
        [8.2, 3.9],
        [4.8, 3.9],
      ],
      color: '#22c55e',
      ceilingHeightM: null,
      autoDetected: true,
    },
  ]);

  return FloorConfigSchema.parse({
    schemaVersion: 2,
    floorId: 'main-floor',
    name: 'Main Floor',
    units: 'm',
    axes: 'right-handed-z-up',
    defaultCeilingHeightM: 2.5,
    walls,
    rooms: detected,
    cameras: [
      {
        id: 'cam-sim-1',
        name: 'Simulated Test Camera',
        sourceType: 'simulated',
        streamSecretRef: 'main-floor:cam-sim-1',
        hasSecret: true,
        calibrationId: null,
        audioTriggerEnabled: false,
        enabled: true,
      },
    ],
    lights: [
      {
        id: 'ceiling-living',
        name: 'Living Room Ceiling',
        entityId: 'light.living_room_main',
        shape: 'sphere',
        center: [2.4, 1.95, 2.42],
        radius: 0.25,
        enabled: true,
      },
      {
        id: 'floor-lamp',
        name: 'Corner Floor Lamp',
        entityId: 'light.living_room_corner_lamp',
        shape: 'box',
        center: [0.45, 3.45, 1.45],
        size: [0.35, 0.35, 0.45],
        enabled: true,
      },
      {
        id: 'kitchen-island',
        name: 'Kitchen Island Pendant',
        entityId: 'light.kitchen_island',
        shape: 'sphere',
        center: [6.5, 1.95, 2.25],
        radius: 0.24,
        enabled: true,
      },
    ],
  });
}

// ============================================================================
// Numeric Input, Precision Wall Geometry & Light Duplication Helpers
// ============================================================================

const INT_INPUT_RE = /^-?\d+$/;
const DEC_INPUT_RE = /^-?(?:\d+\.?\d*|\.\d+)$/;

export function parseNumericInput(raw: string, integer = false): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (integer) {
    if (!INT_INPUT_RE.test(trimmed)) return null;
    const n = Number.parseInt(trimmed, 10);
    return Number.isFinite(n) ? n : null;
  }
  if (!DEC_INPUT_RE.test(trimmed)) return null;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function formatNumericInput(value: number, decimals = 3, integer = false): string {
  if (!Number.isFinite(value)) return '';
  if (integer) return String(Math.round(value));
  return String(Number(value.toFixed(decimals)));
}

export function shouldSyncNumericInputValue(
  value: number,
  prevValue: number,
  lastEmitted: number,
  focused: boolean,
  decimals = 3,
): boolean {
  if (!focused) return true;
  if (value === prevValue) return false;
  const tol = Math.max(1e-4, Math.pow(10, -decimals) * 1.5);
  return Math.abs(value - lastEmitted) > tol;
}

export function wallSegmentLengthAndAngleDeg(
  wall: Pick<WallSegment, 'a' | 'b'>,
): { lengthM: number; angleDeg: number } {
  const dx = wall.b[0] - wall.a[0];
  const dy = wall.b[1] - wall.a[1];
  const lengthM = Math.hypot(dx, dy);
  const rawDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const angleDeg = ((rawDeg % 360) + 360) % 360;
  return { lengthM, angleDeg };
}

export function wallEndFromLengthAndAngle(
  start: Vec2,
  lengthM: number,
  angleDeg: number,
): Vec2 {
  const rad = (angleDeg * Math.PI) / 180;
  return [
    Number((start[0] + lengthM * Math.cos(rad)).toFixed(6)),
    Number((start[1] + lengthM * Math.sin(rad)).toFixed(6)),
  ];
}

export function updateWallEndpoint(
  walls: WallSegment[],
  wallId: string,
  end: 'a' | 'b',
  nextPt: Vec2,
  moveConnected = true,
  connectToleranceM = 0.002,
): WallSegment[] {
  const target = walls.find((w) => w.id === wallId);
  if (!target) return walls;

  const rounded: Vec2 = [Number(nextPt[0].toFixed(6)), Number(nextPt[1].toFixed(6))];
  const other = end === 'a' ? target.b : target.a;
  if (Math.hypot(rounded[0] - other[0], rounded[1] - other[1]) < 0.05) {
    return walls;
  }

  const oldPt = target[end];
  return walls.map((w) => {
    if (w.id === wallId) {
      return end === 'a' ? { ...w, a: rounded } : { ...w, b: rounded };
    }
    if (!moveConnected) return w;

    let next = w;
    if (Math.hypot(w.a[0] - oldPt[0], w.a[1] - oldPt[1]) <= connectToleranceM) {
      if (Math.hypot(w.b[0] - rounded[0], w.b[1] - rounded[1]) >= 0.05) {
        next = { ...next, a: rounded };
      }
    }
    if (Math.hypot(w.b[0] - oldPt[0], w.b[1] - oldPt[1]) <= connectToleranceM) {
      if (Math.hypot(rounded[0] - next.a[0], rounded[1] - next.a[1]) >= 0.05) {
        next = { ...next, b: rounded };
      }
    }
    return next;
  });
}

export function duplicateLightFixture(
  source: LightFixture,
  existingLights: LightFixture[],
  newId: string,
  offsetStep = 1,
): LightFixture {
  const base = source.name.replace(/\s+\(Copy(?:\s+\d+)?\)$/, '');
  const usedNames = new Set(existingLights.map((l) => l.name));
  let name = `${base} (Copy)`;
  let idx = 2;
  while (usedNames.has(name)) {
    name = `${base} (Copy ${idx})`;
    idx += 1;
  }

  return {
    ...source,
    id: newId,
    name,
    center: [
      Number((source.center[0] + 0.3 * offsetStep).toFixed(3)),
      Number(source.center[1].toFixed(3)),
      Number(source.center[2].toFixed(3)),
    ],
    ...(source.size ? { size: [source.size[0], source.size[1], source.size[2]] as Vec3 } : {}),
  };
}

export interface AdaptiveBlueprintGrid {
  stepM: number;
  majorStepM: number;
  majorEvery: number;
  majorDisp: number;
  minorDisp: number;
  tickDecimals: number;
}

/**
 * Compute adaptive major/minor grid spacings so major grid lines stay ~100px
 * apart across any zoom level from room-scale overview down to sub-millimeter detail.
 */
export function computeAdaptiveBlueprintGrid(
  pxPerM: number,
  units: DisplayUnits,
): AdaptiveBlueprintGrid {
  const safePxPerM = Math.max(1e-3, pxPerM);
  const pxPerDisp = units === 'ft' ? safePxPerM * METERS_PER_FOOT : safePxPerM;
  const rawMajor = 100 / pxPerDisp;
  const exp = Math.floor(Math.log10(Math.max(rawMajor, 1e-9)));
  const base = 10 ** exp;
  const frac = rawMajor / base;
  const mult = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  const majorDisp = mult * base;
  const majorEvery = mult === 2 ? 4 : 5;
  const minorDisp = majorDisp / majorEvery;
  const stepM = units === 'ft' ? minorDisp * METERS_PER_FOOT : minorDisp;
  const majorStepM = units === 'ft' ? majorDisp * METERS_PER_FOOT : majorDisp;
  const tickDecimals =
    majorDisp < 1 ? Math.min(6, Math.max(1, Math.ceil(-Math.log10(majorDisp)))) : 0;
  return {
    stepM,
    majorStepM,
    majorEvery,
    majorDisp,
    minorDisp,
    tickDecimals,
  };
}

/**
 * Format a blueprint scale bar length cleanly in m/cm/mm/um or ft/in.
 */
export function formatScaleBarDistance(majorDisp: number, units: DisplayUnits): string {
  const clean = (v: number, maxDec: number) => String(Number(v.toFixed(maxDec)));
  if (units === 'ft') {
    if (majorDisp >= 1) return `${clean(majorDisp, 3)} ft`;
    return `${clean(majorDisp * 12, 3)} in`;
  }
  if (majorDisp >= 1) return `${clean(majorDisp, 3)} m`;
  if (majorDisp >= 0.01) return `${clean(majorDisp * 100, 2)} cm`;
  if (majorDisp >= 0.001) return `${clean(majorDisp * 1000, 2)} mm`;
  return `${clean(majorDisp * 1_000_000, 1)} µm`;
}

/**
 * Resolve effective wall thickness in meters (0 for dividers; explicit wall override or floor default).
 */
export function resolveWallThicknessM(
  wall: Pick<WallSegment, 'kind' | 'thicknessM'>,
  defaultWallThicknessM = DEFAULT_WALL_THICKNESS_M,
): number {
  if (wall.kind === 'divider') return 0;
  return wall.thicknessM ?? defaultWallThicknessM;
}

/**
 * Compute the 4 world-space 2D rectangle corners of a thick wall centered on `a -> b`.
 */
export function computeWallFootprintPolygon(
  wall: Pick<WallSegment, 'a' | 'b' | 'kind' | 'thicknessM'>,
  defaultWallThicknessM = DEFAULT_WALL_THICKNESS_M,
): [Vec2, Vec2, Vec2, Vec2] | null {
  const thickM = resolveWallThicknessM(wall, defaultWallThicknessM);
  if (thickM <= 0) return null;
  const dx = wall.b[0] - wall.a[0];
  const dy = wall.b[1] - wall.a[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const halfT = thickM * 0.5;
  const nx = (-dy / len) * halfT;
  const ny = (dx / len) * halfT;
  return [
    [wall.a[0] + nx, wall.a[1] + ny],
    [wall.b[0] + nx, wall.b[1] + ny],
    [wall.b[0] - nx, wall.b[1] - ny],
    [wall.a[0] - nx, wall.a[1] - ny],
  ];
}

/**
 * Format wall thickness with clean metric/imperial readout (e.g. `0.121m (4.75")` or `4.75"`).
 */
export function formatWallThickness(thicknessM: number, units: DisplayUnits): string {
  if (!Number.isFinite(thicknessM) || thicknessM <= 0) return 'thin';
  const inches = Number((thicknessM / 0.0254).toFixed(2));
  if (units === 'ft') {
    return `${inches}"`;
  }
  const meters = Number(thicknessM.toFixed(3));
  return `${meters} m (${inches}")`;
}

export interface FloorHistoryState {
  undoStack: FloorConfig[];
  redoStack: FloorConfig[];
}

export function createFloorHistory(): FloorHistoryState {
  return { undoStack: [], redoStack: [] };
}

function cloneFloorConfig(floor: FloorConfig): FloorConfig {
  return JSON.parse(JSON.stringify(floor)) as FloorConfig;
}

/**
 * Push a floor snapshot onto the undo stack (deduping identical top snapshots, capped at 60).
 */
export function recordFloorHistory(
  history: FloorHistoryState,
  snapshot: FloorConfig,
  maxEntries = 60,
): FloorHistoryState {
  const cloned = cloneFloorConfig(snapshot);
  const top = history.undoStack[history.undoStack.length - 1];
  if (top && JSON.stringify(top) === JSON.stringify(cloned)) {
    return history;
  }
  const undoStack = [...history.undoStack, cloned];
  if (undoStack.length > maxEntries) {
    undoStack.splice(0, undoStack.length - maxEntries);
  }
  return { undoStack, redoStack: [] };
}

/**
 * Pop the previous floor snapshot and push `current` onto the redo stack.
 */
export function undoFloorHistory(
  history: FloorHistoryState,
  current: FloorConfig,
): { nextFloor: FloorConfig; history: FloorHistoryState } | null {
  if (history.undoStack.length === 0) return null;
  const nextFloor = history.undoStack[history.undoStack.length - 1];
  return {
    nextFloor,
    history: {
      undoStack: history.undoStack.slice(0, -1),
      redoStack: [...history.redoStack, cloneFloorConfig(current)],
    },
  };
}

/**
 * Pop the most recently undone snapshot and push `current` back onto the undo stack.
 */
export function redoFloorHistory(
  history: FloorHistoryState,
  current: FloorConfig,
  maxEntries = 60,
): { nextFloor: FloorConfig; history: FloorHistoryState } | null {
  if (history.redoStack.length === 0) return null;
  const nextFloor = history.redoStack[history.redoStack.length - 1];
  const undoStack = [...history.undoStack, cloneFloorConfig(current)];
  if (undoStack.length > maxEntries) {
    undoStack.splice(0, undoStack.length - maxEntries);
  }
  return {
    nextFloor,
    history: {
      undoStack,
      redoStack: history.redoStack.slice(0, -1),
    },
  };
}

export type RotateDirection = 'cw' | 'ccw';

export interface RigidTransform2d90 {
  direction: RotateDirection;
  q: [[number, number, number], [number, number, number], [number, number, number]];
  shift: Vec3;
}

const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const r3 = (n: number): number => Math.round(n * 1e3) / 1e3;

function applyRigid2d90Vec3(v: Vec3, tf: RigidTransform2d90): Vec3 {
  const { q, shift } = tf;
  return [
    q[0][0] * v[0] + q[0][1] * v[1] + q[0][2] * v[2] + shift[0],
    q[1][0] * v[0] + q[1][1] * v[1] + q[1][2] * v[2] + shift[1],
    q[2][0] * v[0] + q[2][1] * v[1] + q[2][2] * v[2] + shift[2],
  ];
}

function rotateMatVec3(
  m: [[number, number, number], [number, number, number], [number, number, number]],
  v: Vec3,
): Vec3 {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

/**
 * Rigidly rotate the entire floorplan 90 degrees CW or CCW around +Z while anchoring
 * the resulting bounding box at (bounds.minX, bounds.minY).
 */
export function rotateFloorPlan90(
  floor: FloorConfig,
  direction: RotateDirection,
): { floor: FloorConfig; transform: RigidTransform2d90 } {
  const bounds = computeFloorBounds(
    floor.walls,
    floor.rooms,
    floor.lights,
    floor.defaultCeilingHeightM,
  );
  const q: [[number, number, number], [number, number, number], [number, number, number]] =
    direction === 'cw'
      ? [
          [0, 1, 0],
          [-1, 0, 0],
          [0, 0, 1],
        ]
      : [
          [0, -1, 0],
          [1, 0, 0],
          [0, 0, 1],
        ];
  const shift: Vec3 =
    direction === 'cw'
      ? [bounds.minX - bounds.minY, bounds.minY + bounds.maxX, 0]
      : [bounds.minX + bounds.maxY, bounds.minY - bounds.minX, 0];
  const transform: RigidTransform2d90 = { direction, q, shift };

  const rotPt2 = (pt: Vec2): Vec2 => {
    const p = applyRigid2d90Vec3([pt[0], pt[1], 0], transform);
    return [r6(p[0]), r6(p[1])];
  };

  let nextBackdrop = floor.backdrop;
  if (floor.backdrop) {
    const wM = floor.backdrop.imageWidthPx * floor.backdrop.metersPerPixel;
    const hM = floor.backdrop.imageHeightPx * floor.backdrop.metersPerPixel;
    const cx = floor.backdrop.originM[0] + wM / 2;
    const cy = floor.backdrop.originM[1] + hM / 2;
    const cNext = applyRigid2d90Vec3([cx, cy, 0], transform);
    const nextDeg = (((floor.backdrop.rotationDeg ?? 0) + (direction === 'cw' ? 90 : 270)) % 360 + 360) % 360;
    nextBackdrop = {
      ...floor.backdrop,
      originM: [r6(cNext[0] - wM / 2), r6(cNext[1] - hM / 2)],
      rotationDeg: nextDeg,
    };
  }

  const rotatedFloor: FloorConfig = {
    ...floor,
    walls: floor.walls.map((w) => ({
      ...w,
      a: rotPt2(w.a),
      b: rotPt2(w.b),
    })),
    rooms: floor.rooms.map((rm) => ({
      ...rm,
      polygon: rm.polygon.map(rotPt2),
    })),
    lights: floor.lights.map((l) => {
      const c = applyRigid2d90Vec3(l.center, transform);
      return {
        ...l,
        center: [r3(c[0]), r3(c[1]), r3(c[2])],
        ...(l.shape === 'box' && l.size
          ? { size: [l.size[1], l.size[0], l.size[2]] as Vec3 }
          : {}),
      };
    }),
    backdrop: nextBackdrop,
  };

  return { floor: rotatedFloor, transform };
}

/**
 * Transform a camera calibration's world extrinsics using the exact rigid 90° transform
 * returned by `rotateFloorPlan90`, preserving projection and optical center identities.
 */
export function rotateCalibrationExtrinsics90(
  cal: CalibrationProfile,
  transform: RigidTransform2d90,
): CalibrationProfile {
  if (!cal.extrinsics) return cal;
  const { q, shift } = transform;
  const qT: [[number, number, number], [number, number, number], [number, number, number]] = [
    [q[0][0], q[1][0], q[2][0]],
    [q[0][1], q[1][1], q[2][1]],
    [q[0][2], q[1][2], q[2][2]],
  ];
  const r = cal.extrinsics.roomToCameraR;
  const nextR: number[][] = [0, 1, 2].map((i) =>
    [0, 1, 2].map((j) => r[i][0] * qT[0][j] + r[i][1] * qT[1][j] + r[i][2] * qT[2][j]),
  );
  const rShift = rotateMatVec3(
    [
      [nextR[0][0], nextR[0][1], nextR[0][2]],
      [nextR[1][0], nextR[1][1], nextR[1][2]],
      [nextR[2][0], nextR[2][1], nextR[2][2]],
    ],
    shift,
  );
  const t = cal.extrinsics.roomToCameraT;
  const nextT: Vec3 = [t[0] - rShift[0], t[1] - rShift[1], t[2] - rShift[2]];

  return {
    ...cal,
    extrinsics: {
      ...cal.extrinsics,
      roomToCameraR: nextR,
      roomToCameraT: nextT,
      cameraPositionRoom: applyRigid2d90Vec3(cal.extrinsics.cameraPositionRoom, transform),
      cameraForwardRoom: rotateMatVec3(q, cal.extrinsics.cameraForwardRoom),
      cameraUpRoom: rotateMatVec3(q, cal.extrinsics.cameraUpRoom),
    },
  };
}

// ============================================================================
// 2D Blueprint CAD Orthogonal, Perpendicular & Corner Alignment Snapping
// ============================================================================

export interface SnapGuide {
  kind: 'cardinal_h' | 'cardinal_v' | 'perp' | 'align_x' | 'align_y' | 'diag45' | 'endpoint';
  from: Vec2;
  to: Vec2;
  label?: string;
}

export interface BlueprintSnapOptions {
  raw: Vec2;
  walls: ReadonlyArray<Pick<WallSegment, 'id' | 'a' | 'b'>>;
  pxPerM: number;
  gridSnap: boolean;
  orthoSnap: boolean;
  gridStepM: number;
  anchor?: Vec2 | null;
  excludeEndpoints?: ReadonlyArray<{ wallId: string; end: 'a' | 'b' }>;
  rawDecimals?: number;
}

export interface BlueprintSnapResult {
  point: Vec2;
  guides: SnapGuide[];
  snappedAngleLabel: string | null;
}

export function snapBlueprintPoint(opts: BlueprintSnapOptions): BlueprintSnapResult {
  const { raw, walls, pxPerM, gridSnap, orthoSnap, gridStepM, anchor, excludeEndpoints } = opts;
  const rawDec = opts.rawDecimals ?? 3;
  const safePxPerM = Math.max(pxPerM, 1);
  const gridDec = gridStepM > 0 && gridStepM < 0.001 ? 4 : Math.max(3, rawDec);
  const rDec = (val: number, dec: number): number => {
    const n = Number(val.toFixed(dec));
    return Object.is(n, -0) ? 0 : n;
  };
  const snapScalar = (val: number): number =>
    gridSnap && gridStepM > 0
      ? rDec(Math.round(val / gridStepM) * gridStepM, gridDec)
      : rDec(val, rawDec);

  const isExcluded = (wallId: string, end: 'a' | 'b'): boolean =>
    Boolean(excludeEndpoints?.some((ex) => ex.wallId === wallId && ex.end === end));

  const endpoints: Array<{ pt: Vec2; wallId: string; end: 'a' | 'b' }> = [];
  for (const w of walls) {
    if (!isExcluded(w.id, 'a')) endpoints.push({ pt: [w.a[0], w.a[1]], wallId: w.id, end: 'a' });
    if (!isExcluded(w.id, 'b')) endpoints.push({ pt: [w.b[0], w.b[1]], wallId: w.id, end: 'b' });
  }

  // 1. Existing endpoint snap (active whenever either snap mode is on)
  if (orthoSnap || gridSnap) {
    const endpointSnapDist = Math.min(0.24, 16 / safePxPerM);
    let bestEp: Vec2 | null = null;
    let bestDist = endpointSnapDist;
    for (const ep of endpoints) {
      const d = Math.hypot(ep.pt[0] - raw[0], ep.pt[1] - raw[1]);
      if (d < bestDist) {
        bestDist = d;
        bestEp = ep.pt;
      }
    }
    if (bestEp) {
      let snappedAngleLabel: string | null = null;
      if (anchor && Math.hypot(bestEp[0] - anchor[0], bestEp[1] - anchor[1]) > 1e-4) {
        if (Math.abs(bestEp[1] - anchor[1]) < 1e-4) {
          snappedAngleLabel = bestEp[0] >= anchor[0] ? '0° E' : '180° W';
        } else if (Math.abs(bestEp[0] - anchor[0]) < 1e-4) {
          snappedAngleLabel = bestEp[1] >= anchor[1] ? '90° N' : '270° S';
        }
      }
      return {
        point: [bestEp[0], bestEp[1]],
        guides: [{ kind: 'endpoint', from: anchor ?? raw, to: [bestEp[0], bestEp[1]] }],
        snappedAngleLabel,
      };
    }
  }

  const alignTolM = Math.min(0.18, 10 / safePxPerM);
  const findAxisAlign = (val: number, axis: 0 | 1, anchorVal: number | null): Vec2 | null => {
    let bestPt: Vec2 | null = null;
    let bestDiff = alignTolM;
    for (const ep of endpoints) {
      if (anchorVal !== null && Math.abs(ep.pt[axis] - anchorVal) <= 1e-4) continue;
      const diff = Math.abs(ep.pt[axis] - val);
      if (diff <= bestDiff) {
        bestDiff = diff;
        bestPt = ep.pt;
      }
    }
    return bestPt;
  };

  // 2. Orthogonal / cardinal / perpendicular / 45° lock relative to anchor
  if (orthoSnap && anchor) {
    const dx = raw[0] - anchor[0];
    const dy = raw[1] - anchor[1];
    const len = Math.hypot(dx, dy);
    const angleTolRad = (8 * Math.PI) / 180;

    if (len > Math.min(0.05, 6 / safePxPerM)) {
      const guides: SnapGuide[] = [];

      // a) Cardinal Horizontal (0° / 180°) — preserve anchor[1] strictly off-grid
      if (Math.atan2(Math.abs(dy), Math.abs(dx)) < angleTolRad) {
        const y = anchor[1];
        const alignEpX = findAxisAlign(raw[0], 0, anchor[0]);
        const x = alignEpX ? alignEpX[0] : snapScalar(raw[0]);
        if (alignEpX) {
          guides.push({ kind: 'align_x', from: alignEpX, to: [x, y] });
        }
        guides.push({ kind: 'cardinal_h', from: anchor, to: [x, y] });
        return {
          point: [x, y],
          guides,
          snappedAngleLabel: x >= anchor[0] ? '0° E' : '180° W',
        };
      }

      // b) Cardinal Vertical (90° / 270°) — preserve anchor[0] strictly off-grid
      if (Math.atan2(Math.abs(dx), Math.abs(dy)) < angleTolRad) {
        const x = anchor[0];
        const alignEpY = findAxisAlign(raw[1], 1, anchor[1]);
        const y = alignEpY ? alignEpY[1] : snapScalar(raw[1]);
        if (alignEpY) {
          guides.push({ kind: 'align_y', from: alignEpY, to: [x, y] });
        }
        guides.push({ kind: 'cardinal_v', from: anchor, to: [x, y] });
        return {
          point: [x, y],
          guides,
          snappedAngleLabel: y >= anchor[1] ? '90° N' : '270° S',
        };
      }

      // c) Perpendicular (⊥ 90°) or collinear extension to any wall meeting at anchor
      let bestRay: { dir: Vec2; isPerp: boolean; errRad: number } | null = null;
      for (const w of walls) {
        if (isExcluded(w.id, 'a') || isExcluded(w.id, 'b')) continue;
        const touchesA = Math.hypot(w.a[0] - anchor[0], w.a[1] - anchor[1]) < 1e-3;
        const touchesB = Math.hypot(w.b[0] - anchor[0], w.b[1] - anchor[1]) < 1e-3;
        if (!touchesA && !touchesB) continue;
        const wx = w.b[0] - w.a[0];
        const wy = w.b[1] - w.a[1];
        const wLen = Math.hypot(wx, wy);
        if (wLen < 1e-4) continue;
        const ux = wx / wLen;
        const uy = wy / wLen;
        const candidateRays: Array<{ dir: Vec2; isPerp: boolean }> = [
          { dir: [-uy, ux], isPerp: true },
          { dir: [uy, -ux], isPerp: true },
          { dir: [ux, uy], isPerp: false },
          { dir: [-ux, -uy], isPerp: false },
        ];
        for (const cand of candidateRays) {
          const dot = (dx * cand.dir[0] + dy * cand.dir[1]) / len;
          if (dot <= 0) continue;
          const errRad = Math.acos(Math.max(-1, Math.min(1, dot)));
          if (errRad < angleTolRad && (!bestRay || errRad < bestRay.errRad)) {
            bestRay = { dir: cand.dir, isPerp: cand.isPerp, errRad };
          }
        }
      }
      if (bestRay) {
        const rawProj = dx * bestRay.dir[0] + dy * bestRay.dir[1];
        const snappedProj =
          gridSnap && gridStepM > 0
            ? Math.round(rawProj / gridStepM) * gridStepM
            : rawProj;
        const pt: Vec2 = [
          rDec(anchor[0] + snappedProj * bestRay.dir[0], Math.max(rawDec, 3)),
          rDec(anchor[1] + snappedProj * bestRay.dir[1], Math.max(rawDec, 3)),
        ];
        const label = bestRay.isPerp ? '⊥ 90°' : '0° Ext';
        return {
          point: pt,
          guides: [{ kind: 'perp', from: anchor, to: pt, label }],
          snappedAngleLabel: label,
        };
      }

      // d) 45° diagonal snap
      const angle = Math.atan2(dy, dx);
      const step45 = Math.PI / 4;
      const nearest = Math.round(angle / step45) * step45;
      if (Math.abs(angle - nearest) < angleTolRad) {
        const ux = Math.cos(nearest);
        const uy = Math.sin(nearest);
        const rawProj = dx * ux + dy * uy;
        const snappedProj =
          gridSnap && gridStepM > 0
            ? Math.round(rawProj / gridStepM) * gridStepM
            : rawProj;
        const pt: Vec2 = [
          rDec(anchor[0] + snappedProj * ux, Math.max(rawDec, 3)),
          rDec(anchor[1] + snappedProj * uy, Math.max(rawDec, 3)),
        ];
        return {
          point: pt,
          guides: [{ kind: 'diag45', from: anchor, to: pt }],
          snappedAngleLabel: '45°',
        };
      }
    }
  }

  // 3. Free-angle / first-click corner alignment guides (when orthoSnap is on)
  if (orthoSnap) {
    const ax = findAxisAlign(raw[0], 0, null);
    const ay = findAxisAlign(raw[1], 1, null);
    const x = ax ? ax[0] : snapScalar(raw[0]);
    const y = ay ? ay[1] : snapScalar(raw[1]);
    const pt: Vec2 = [x, y];
    const guides: SnapGuide[] = [];
    if (ax) guides.push({ kind: 'align_x', from: ax, to: pt });
    if (ay) guides.push({ kind: 'align_y', from: ay, to: pt });
    return { point: pt, guides, snappedAngleLabel: null };
  }

  // 4. Plain grid snap or raw rounded coordinates
  return {
    point: [snapScalar(raw[0]), snapScalar(raw[1])],
    guides: [],
    snappedAngleLabel: null,
  };
}
