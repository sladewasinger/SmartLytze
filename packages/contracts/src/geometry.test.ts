import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CharucoBoardSpecSchema,
  FloorConfigSchema,
  RoomConfigSchema,
  computeFloorBounds,
  computeWallBoardGeometry,
  computeWallSegmentBoardGeometry,
  createSampleMainFloor,
  detectEnclosedRooms,
  findRoomForPoint,
  formatDistance,
  getWallCornersRoom,
  getWallSegmentCorners3d,
  roomToThreeJs,
  selectPointingTarget,
  threeJsToRoom,
  type LightFixture,
  type WallSegment,
} from './index.js';

test('roomToThreeJs and threeJsToRoom are exact inverses', () => {
  const original: [number, number, number] = [2.4, 1.95, 2.35];
  const three = roomToThreeJs(original);
  assert.deepEqual(three, [2.4, 2.35, -1.95]);
  assert.deepEqual(threeJsToRoom(three), original);
});

test('computeWallBoardGeometry places board inside north wall', () => {
  const geom = computeWallBoardGeometry(
    [5.0, 4.0, 2.5],
    {
      wall: 'north_ymax',
      horizontalFromCornerM: 1.0,
      heightAboveFloorM: 0.8,
      wallOffsetM: 0.01,
    },
    {
      squaresX: 7,
      squaresY: 5,
      squareLengthM: 0.1,
      markerLengthM: 0.075,
      dictionary: 'DICT_4X4_50',
    },
  );
  assert.deepEqual(geom.bottomLeft, [1.0, 3.99, 0.8]);
  assert.deepEqual(geom.topRight, [1.7, 3.99, 1.3]);
  assert.deepEqual(geom.normalIntoRoom, [0, -1, 0]);
});

test('selectPointingTarget selects light within cone and rejects lights behind wrist', () => {
  const lights: LightFixture[] = [
    {
      id: 'front',
      name: 'Front Ceiling',
      entityId: 'light.front',
      shape: 'sphere',
      center: [3.0, 2.0, 2.4],
      radius: 0.2,
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    },
    {
      id: 'behind',
      name: 'Behind Lamp',
      entityId: 'light.behind',
      shape: 'sphere',
      center: [0.2, 2.0, 1.2],
      radius: 0.2,
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    },
  ];
  const res = selectPointingTarget([1.0, 2.0, 1.4], [2.0, 0.0, 1.0], lights, 12);
  assert.equal(res.status, 'selected');
  assert.equal(res.selectedEntityId, 'light.front');
  assert.equal(res.selectedLightId, 'front');
  assert.equal(res.candidates.some((c) => c.lightId === 'behind'), false);
});

test('selectPointingTarget flags ambiguous closely spaced targets with different entities', () => {
  const lights: LightFixture[] = [
    {
      id: 'a',
      name: 'Light A',
      entityId: 'light.a',
      shape: 'sphere',
      center: [3.5, 1.9, 2.4],
      radius: 0.1,
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    },
    {
      id: 'b',
      name: 'Light B',
      entityId: 'light.b',
      shape: 'sphere',
      center: [3.5, 2.1, 2.4],
      radius: 0.1,
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    },
  ];
  const res = selectPointingTarget([1.0, 2.0, 1.4], [2.5, 0.0, 1.0], lights, 15, 3.0);
  assert.equal(res.status, 'ambiguous');
  assert.equal(res.selectedEntityId, null);
});

test('selectPointingTarget deduplicates closely spaced fixtures sharing the same entityId', () => {
  const lights: LightFixture[] = [
    {
      id: 'can-1',
      name: 'Can 1',
      entityId: 'light.shared_ceiling',
      shape: 'sphere',
      center: [3.5, 1.9, 2.4],
      radius: 0.1,
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    },
    {
      id: 'can-2',
      name: 'Can 2',
      entityId: 'light.shared_ceiling',
      shape: 'sphere',
      center: [3.5, 2.1, 2.4],
      radius: 0.1,
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    },
  ];
  const res = selectPointingTarget([1.0, 2.0, 1.4], [2.5, 0.0, 1.0], lights, 15, 3.0);
  assert.equal(res.status, 'selected');
  assert.equal(res.selectedEntityId, 'light.shared_ceiling');
});

test('selectPointingTarget uses exact ray-AABB intersection for linear box lights and handles NaN safely', () => {
  const linearBar: LightFixture = {
    id: 'led-bar',
    name: 'Linear LED Bar',
    entityId: 'light.led_bar',
    shape: 'box',
    center: [3.0, 2.0, 2.4],
    size: [2.0, 0.1, 0.1],
    enabled: true,
    actionOverride: null,
    clapCountOverride: null,
  };

  // Pointing straight at one end of the 2m bar (x=3.8, y=2.0, z=2.4) should hit the AABB
  const directHit = selectPointingTarget([2.0, 2.0, 1.4], [1.8, 0.0, 1.0], [linearBar], 5);
  assert.equal(directHit.status, 'selected');
  assert.equal(directHit.candidates[0].rayHit, true);

  // Pointing 0.6m off to the side in Y (y=2.6) must NOT falsely register a rayHit
  const sideMiss = selectPointingTarget([3.0, 2.6, 1.4], [0.0, 0.0, 1.0], [linearBar], 5);
  assert.equal(sideMiss.candidates[0]?.rayHit ?? false, false);

  // NaN input safely yields no_target
  const nanRes = selectPointingTarget([NaN, 0, 0], [1, 0, 0], [linearBar], 12);
  assert.equal(nanRes.status, 'no_target');
});

test('getWallCornersRoom and schema validations reject invalid IDs and oversized markers', () => {
  const north = getWallCornersRoom([4.0, 3.0, 2.4], 'north_ymax');
  assert.deepEqual(north, [
    [0, 3.0, 2.4],
    [4.0, 3.0, 2.4],
    [4.0, 3.0, 0],
    [0, 3.0, 0],
  ]);

  assert.equal(
    CharucoBoardSpecSchema.safeParse({
      squaresX: 7,
      squaresY: 5,
      squareLengthM: 0.1,
      markerLengthM: 0.1,
      dictionary: 'DICT_4X4_50',
    }).success,
    false,
  );

  assert.equal(
    RoomConfigSchema.safeParse({
      roomId: '../escape',
      name: 'Bad',
      dimensions: [4, 3, 2.5],
    }).success,
    false,
  );
});

test('wall-segment calibration geometry matches legacy wall corners and supports flipSide', () => {
  // North wall at y=3.9 from x=0 to x=4.8 (a->b goes East, normal points South -Y into room)
  const northSeg: WallSegment = {
    id: 'w-north',
    a: [0, 3.9],
    b: [4.8, 3.9],
    kind: 'wall',
    blocking: 'pass_through',
    heightM: null,
  };
  assert.deepEqual(getWallSegmentCorners3d(northSeg, 2.5, false), [
    [0, 3.9, 2.5],
    [4.8, 3.9, 2.5],
    [4.8, 3.9, 0],
    [0, 3.9, 0],
  ]);

  // Flipped side reverses left/right and flips normal to +Y
  assert.deepEqual(getWallSegmentCorners3d(northSeg, 2.5, true), [
    [4.8, 3.9, 2.5],
    [0, 3.9, 2.5],
    [0, 3.9, 0],
    [4.8, 3.9, 0],
  ]);

  const boardGeom = computeWallSegmentBoardGeometry(
    northSeg,
    2.5,
    {
      wallId: 'w-north',
      flipSide: false,
      horizontalFromCornerM: 1.0,
      heightAboveFloorM: 0.8,
      wallOffsetM: 0.01,
    },
    {
      squaresX: 7,
      squaresY: 5,
      squareLengthM: 0.1,
      markerLengthM: 0.075,
      dictionary: 'DICT_4X4_50',
    },
  );
  assert.deepEqual(boardGeom.bottomLeft, [1.0, 3.89, 0.8]);
  assert.deepEqual(boardGeom.topRight, [1.7, 3.89, 1.3]);
  assert.deepEqual(boardGeom.normalIntoRoom, [0, -1, 0]);
});

test('detectEnclosedRooms detects adjacent rooms, T-junctions, dividers, and preserves names', () => {
  // Two rooms side-by-side sharing a T-junction divider at x=4.8
  const walls: WallSegment[] = [
    { id: 'w1', a: [0, 0], b: [8.0, 0], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w2', a: [8.0, 0], b: [8.0, 4.0], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w3', a: [8.0, 4.0], b: [0, 4.0], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w4', a: [0, 4.0], b: [0, 0], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w-div', a: [4.8, 0.02], b: [4.8, 3.98], kind: 'divider', blocking: 'pass_through', heightM: null },
    // Dangling stub should be ignored
    { id: 'w-stub', a: [2.0, 0], b: [2.0, 1.0], kind: 'wall', blocking: 'opaque', heightM: null },
  ];

  const rooms = detectEnclosedRooms(walls, [
    {
      id: 'living-custom',
      name: 'Living Room',
      polygon: [
        [0, 0],
        [4.8, 0],
        [4.8, 4.0],
        [0, 4.0],
      ],
      color: '#38bdf8',
      ceilingHeightM: 2.7,
      autoDetected: true,
    },
  ]);

  assert.equal(rooms.length, 2);
  const living = findRoomForPoint([2.0, 2.0], rooms);
  const kitchen = findRoomForPoint([6.5, 2.0], rooms);
  assert.ok(living);
  assert.ok(kitchen);
  assert.equal(living.id, 'living-custom');
  assert.equal(living.name, 'Living Room');
  assert.equal(living.ceilingHeightM, 2.7);
  assert.notEqual(kitchen.id, living.id);

  // Sample main floor should validate cleanly and expose 2 rooms + bounds
  const sample = FloorConfigSchema.parse(createSampleMainFloor());
  assert.equal(sample.rooms.length, 2);
  const bounds = computeFloorBounds(sample.walls, sample.rooms, sample.lights, sample.defaultCeilingHeightM);
  assert.equal(bounds.widthX, 8.2);
  assert.equal(bounds.depthY, 3.9);
  assert.equal(formatDistance(1.524, 'ft'), "5'");
});

test('selectPointingTarget blocks rays through opaque walls but allows pass-through walls and openings', () => {
  const kitchenLight: LightFixture = {
    id: 'k-light',
    name: 'Kitchen Light',
    entityId: 'light.kitchen',
    shape: 'sphere',
    center: [6.5, 2.0, 2.3],
    radius: 0.25,
    enabled: true,
    actionOverride: null,
    clapCountOverride: null,
  };

  // Pointing from (2.0, 2.0, 1.3) toward (6.5, 2.0, 2.3)
  const origin: [number, number, number] = [2.0, 2.0, 1.3];
  const dir: [number, number, number] = [4.5, 0.0, 1.0];

  // 1. Opaque wall at x=4.8 across y=[0..4] blocks the light
  const opaqueWall: WallSegment[] = [
    { id: 'w-mid', a: [4.8, 0], b: [4.8, 4.0], kind: 'wall', blocking: 'opaque', heightM: null },
  ];
  const blocked = selectPointingTarget(origin, dir, [kitchenLight], 12, 3.0, opaqueWall, 2.5);
  assert.equal(blocked.status, 'no_target');
  assert.equal(blocked.candidates[0]?.occludedByWall, true);

  // 2. Pass-through wall at x=4.8 allows pointing through the wall
  const passWall: WallSegment[] = [
    { id: 'w-mid', a: [4.8, 0], b: [4.8, 4.0], kind: 'wall', blocking: 'pass_through', heightM: null },
  ];
  const passed = selectPointingTarget(origin, dir, [kitchenLight], 12, 3.0, passWall, 2.5);
  assert.equal(passed.status, 'selected');
  assert.equal(passed.selectedEntityId, 'light.kitchen');

  // 3. Opaque wall stubs with an openway at y=[1.0..3.0] allow pointing through the openway
  const openwayWalls: WallSegment[] = [
    { id: 'w-s', a: [4.8, 0], b: [4.8, 1.0], kind: 'wall', blocking: 'opaque', heightM: null },
    { id: 'w-n', a: [4.8, 3.0], b: [4.8, 4.0], kind: 'wall', blocking: 'opaque', heightM: null },
  ];
  const throughOpening = selectPointingTarget(origin, dir, [kitchenLight], 12, 3.0, openwayWalls, 2.5);
  assert.equal(throughOpening.status, 'selected');
  assert.equal(throughOpening.selectedEntityId, 'light.kitchen');
});
