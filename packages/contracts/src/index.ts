import { z } from 'zod';

export const SafeIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'ID must be 1–64 alphanumeric, dash, or underscore characters');

export const Vec3Schema = z.tuple([z.number(), z.number(), z.number()]);
export type Vec3 = z.infer<typeof Vec3Schema>;

export const PositiveVec3Schema = z.tuple([
  z.number().positive(),
  z.number().positive(),
  z.number().positive(),
]);

export const LightShapeSchema = z.enum(['sphere', 'box']);
export type LightShape = z.infer<typeof LightShapeSchema>;

export const LightActionModeSchema = z.enum(['toggle', 'turn_on', 'turn_off']);
export type LightActionMode = z.infer<typeof LightActionModeSchema>;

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
});
export type LightFixture = z.infer<typeof LightFixtureSchema>;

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
  minElbowAngleDeg: z.number().min(0).max(170).default(35),
  minForearmPitchDeg: z.number().min(-75).max(45).default(-35),
  minForearmLengthM: z.number().min(0.01).max(0.3).default(0.06),
  minArmVisibility: z.number().min(0.05).max(0.8).default(0.2),
  dwellFrames: z.number().int().min(1).max(12).default(4),
  dryRun: z.boolean().default(true),
});
export type RoomConfig = z.infer<typeof RoomConfigSchema>;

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

export const CalibrationProfileSchema = z.object({
  calibrationId: SafeIdSchema,
  cameraId: SafeIdSchema,
  roomId: SafeIdSchema,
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
      wallPlacement: BoardWallPlacementSchema,
      /** 3x3 rotation matrix transforming room coordinates into OpenCV camera coordinates (X right, Y down, Z forward). */
      roomToCameraR: z.array(z.array(z.number()).length(3)).length(3),
      /** 3-vector translation transforming room coordinates into OpenCV camera coordinates. */
      roomToCameraT: Vec3Schema,
      /** Camera optical center in room coordinates (meters, Z-up). */
      cameraPositionRoom: Vec3Schema,
      /** Unit forward view direction in room coordinates. */
      cameraForwardRoom: Vec3Schema,
      /** Unit up direction of camera sensor in room coordinates. */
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
  cameraId: z.string(),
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
 * Evaluates a pointing ray against all enabled room light fixtures.
 * Rejects fixtures behind the wrist (dot <= 0) and outside the acceptance half-angle.
 */
export function selectPointingTarget(
  origin: Vec3,
  directionRaw: Vec3,
  lights: LightFixture[],
  acceptanceHalfAngleDeg = 12,
  ambiguityMarginDeg = 3.0,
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
      rayHit = perpDist <= effectiveRadius;
      angularRadiusDeg = (Math.atan2(effectiveRadius, dist) * 180) / Math.PI;
    } else {
      const boxSize: Vec3 = light.size ?? [0.4, 0.4, 0.2];
      rayHit = rayIntersectsAabb(origin, dir, light.center, boxSize);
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

    const withinCone = angleDeg <= acceptanceHalfAngleDeg + angularRadiusDeg || rayHit;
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
