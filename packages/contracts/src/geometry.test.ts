import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CharucoBoardSpecSchema,
  DEFAULT_WALL_THICKNESS_M,
  FloorConfigSchema,
  LightFixtureSchema,
  RoomConfigSchema,
  WallSegmentSchema,
  computeAdaptiveBlueprintGrid,
  computeFloorBounds,
  computeWallBoardGeometry,
  computeWallFootprintPolygon,
  computeWallSegmentBoardGeometry,
  createFloorHistory,
  createSampleMainFloor,
  detectEnclosedRooms,
  duplicateLightFixture,
  feetToMeters,
  findRoomForPoint,
  formatDistance,
  formatNumericInput,
  formatScaleBarDistance,
  formatWallThickness,
  getWallCornersRoom,
  getWallSegmentCorners3d,
  metersToFeet,
  parseNumericInput,
  recordFloorHistory,
  redoFloorHistory,
  resolveWallThicknessM,
  roomToThreeJs,
  selectPointingTarget,
  shouldSyncNumericInputValue,
  snapBlueprintPoint,
  threeJsToRoom,
  undoFloorHistory,
  rotateCalibrationExtrinsics90,
  rotateFloorPlan90,
  updateWallEndpoint,
  wallEndFromLengthAndAngle,
  wallSegmentLengthAndAngleDeg,
  type CalibrationProfile,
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
      beepPresetOverride: null,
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
      beepPresetOverride: null,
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
      beepPresetOverride: null,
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
      beepPresetOverride: null,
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
      beepPresetOverride: null,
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
      beepPresetOverride: null,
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
    beepPresetOverride: null,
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
    beepPresetOverride: null,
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

test('numeric input helpers allow empty/partial drafts and 3-decimal precision without snapping', () => {
  assert.equal(parseNumericInput(''), null);
  assert.equal(parseNumericInput('   '), null);
  assert.equal(parseNumericInput('-'), null);
  assert.equal(parseNumericInput('.'), null);
  assert.equal(parseNumericInput('2.'), 2);
  assert.equal(parseNumericInput('2.347'), 2.347);
  assert.equal(parseNumericInput('2.347', true), null);
  assert.equal(parseNumericInput('14', true), 14);

  assert.equal(formatNumericInput(2.347, 3), '2.347');
  assert.equal(formatNumericInput(4.0, 3), '4');
  assert.equal(formatDistance(2.347, 'm'), '2.347m');
  assert.equal(formatDistance(4.0, 'm'), '4m');

  // While focused and prop unchanged (e.g. user cleared input to ""), never force-sync
  assert.equal(shouldSyncNumericInputValue(4.0, 4.0, 4.0, true, 3), false);

  // Imperial round-trip (2.347 ft -> m -> ft) stays within tolerance while focused
  const roundTrippedFt = Number(metersToFeet(Number(feetToMeters(2.347).toFixed(6))).toFixed(3));
  assert.equal(shouldSyncNumericInputValue(roundTrippedFt, 4.0, 2.347, true, 3), false);

  // External change (e.g. 3D gizmo drag) syncs even while focused
  assert.equal(shouldSyncNumericInputValue(5.5, 4.0, 4.0, true, 3), true);

  // Blurring always syncs normalized value
  assert.equal(shouldSyncNumericInputValue(4.0, 4.0, 4.0, false, 3), true);
});

test('wall geometry & endpoint updates support 3-decimal precision and connected corners', () => {
  const walls: WallSegment[] = [
    { id: 'w1', a: [0, 0], b: [4, 0], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w2', a: [4, 0], b: [4, 3], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w3', a: [4, 3], b: [0, 3], kind: 'wall', blocking: 'pass_through', heightM: null },
    { id: 'w4', a: [0, 3], b: [0, 0], kind: 'wall', blocking: 'pass_through', heightM: null },
  ];

  const { lengthM, angleDeg } = wallSegmentLengthAndAngleDeg(walls[0]);
  assert.equal(lengthM, 4);
  assert.equal(angleDeg, 0);

  const nextEnd = wallEndFromLengthAndAngle(walls[0].a, 2.347, 0);
  assert.deepEqual(nextEnd, [2.347, 0]);

  // Moving w1.b with moveConnected=true also moves w2.a to [2.347, 0]
  const connected = updateWallEndpoint(walls, 'w1', 'b', nextEnd, true);
  assert.deepEqual(connected[0].b, [2.347, 0]);
  assert.deepEqual(connected[1].a, [2.347, 0]);
  assert.equal(detectEnclosedRooms(connected, []).length, 1);

  // Moving with moveConnected=false leaves w2.a untouched
  const detached = updateWallEndpoint(walls, 'w1', 'b', nextEnd, false);
  assert.deepEqual(detached[0].b, [2.347, 0]);
  assert.deepEqual(detached[1].a, [4, 0]);

  // Rejects collapsing a wall below 0.05m
  const collapsed = updateWallEndpoint(walls, 'w1', 'b', [0.01, 0], true);
  assert.deepEqual(collapsed[0].b, [4, 0]);
});

test('duplicateLightFixture names copies sequentially, offsets X by 0.3m, and clones properties', () => {
  const original: LightFixture = {
    id: 'l-1',
    name: 'Kitchen Bar',
    entityId: 'light.kitchen_bar',
    shape: 'box',
    center: [2.123, 1.456, 2.4],
    size: [1.2, 0.25, 0.15],
    enabled: false,
    actionOverride: 'turn_on',
    clapCountOverride: 2,
    beepPresetOverride: 'retro_arcade',
  };

  const copy1 = duplicateLightFixture(original, [original], 'l-2', 1);
  assert.equal(copy1.id, 'l-2');
  assert.equal(copy1.name, 'Kitchen Bar (Copy)');
  assert.deepEqual(copy1.center, [2.423, 1.456, 2.4]);
  assert.deepEqual(copy1.size, [1.2, 0.25, 0.15]);
  assert.notEqual(copy1.size, original.size);
  assert.equal(copy1.entityId, 'light.kitchen_bar');
  assert.equal(copy1.enabled, false);
  assert.equal(copy1.actionOverride, 'turn_on');
  assert.equal(copy1.clapCountOverride, 2);
  assert.equal(copy1.beepPresetOverride, 'retro_arcade');

  const copy2 = duplicateLightFixture(original, [original, copy1], 'l-3', 2);
  assert.equal(copy2.name, 'Kitchen Bar (Copy 2)');
  assert.deepEqual(copy2.center, [2.723, 1.456, 2.4]);
});

test('FloorConfigSchema and CameraConfigSchema default snap, speaker, and finger-gun fields', () => {
  const floor = FloorConfigSchema.parse({
    floorId: 'test-floor',
    name: 'Test Floor',
    cameras: [
      {
        id: 'cam-1',
        name: 'Wyze',
        streamSecretRef: 'test-floor:cam-1',
      },
    ],
  });
  assert.equal(floor.audioTriggerMode, 'snaps_and_claps');
  assert.equal(floor.audioSensitivity, 0.65);
  assert.equal(floor.fingerGunFallback, true);
  assert.equal(floor.speakerBeepPreset, 'classic');
  assert.equal(floor.cameras[0].speakerBeepEnabled, true);
});

test('LightFixtureSchema defaults beepPresetOverride to null and accepts explicit presets', () => {
  const lightDefault = LightFixtureSchema.parse({
    id: 'l-def',
    entityId: 'light.default',
    center: [1, 2, 2.4],
  });
  assert.equal(lightDefault.beepPresetOverride, null);

  const lightCustom = LightFixtureSchema.parse({
    id: 'l-custom',
    entityId: 'light.custom',
    center: [1, 2, 2.4],
    beepPresetOverride: 'sci_fi',
  });
  assert.equal(lightCustom.beepPresetOverride, 'sci_fi');
});

test('computeAdaptiveBlueprintGrid and formatScaleBarDistance scale smoothly to extreme zoom', () => {
  for (const units of ['m', 'ft'] as const) {
    for (const pxPerM of [4, 70, 500, 10000, 500000]) {
      const grid = computeAdaptiveBlueprintGrid(pxPerM, units);
      const majorPx = grid.majorStepM * pxPerM;
      assert.ok(majorPx >= 50 && majorPx <= 250, `${units} @ ${pxPerM}px/m -> ${majorPx}px`);
      assert.ok(grid.stepM > 0);
      assert.ok(grid.majorEvery === 4 || grid.majorEvery === 5);
    }
  }
  assert.equal(formatScaleBarDistance(1, 'm'), '1 m');
  assert.equal(formatScaleBarDistance(0.05, 'm'), '5 cm');
  assert.equal(formatScaleBarDistance(0.002, 'm'), '2 mm');
  assert.equal(formatScaleBarDistance(0.0002, 'm'), '200 µm');
  assert.equal(formatScaleBarDistance(2, 'ft'), '2 ft');
  assert.equal(formatScaleBarDistance(0.25, 'ft'), '3 in');
});

test('wall thickness schema defaults, footprint polygon, and formatting behave accurately', () => {
  const sample = FloorConfigSchema.parse(createSampleMainFloor());
  assert.equal(sample.defaultWallThicknessM, DEFAULT_WALL_THICKNESS_M);
  assert.equal(WallSegmentSchema.parse({ id: 'w-def', a: [0, 0], b: [2, 0] }).blocking, 'opaque');
  assert.equal(resolveWallThicknessM({ kind: 'divider', thicknessM: 0.2 }, 0.12), 0);
  assert.equal(resolveWallThicknessM({ kind: 'wall', thicknessM: null }, 0.12065), 0.12065);
  assert.equal(resolveWallThicknessM({ kind: 'wall', thicknessM: 0.2032 }, 0.12065), 0.2032);

  const poly = computeWallFootprintPolygon(
    { a: [0, 0], b: [4, 0], kind: 'wall', thicknessM: 0.2 },
    DEFAULT_WALL_THICKNESS_M,
  );
  assert.ok(poly);
  assert.deepEqual(poly, [
    [0, 0.1],
    [4, 0.1],
    [4, -0.1],
    [0, -0.1],
  ]);
  assert.equal(computeWallFootprintPolygon({ a: [0, 0], b: [4, 0], kind: 'divider' }), null);
  assert.equal(formatWallThickness(0.12065, 'ft'), '4.75"');
  assert.equal(formatWallThickness(0.12065, 'm'), '0.121 m (4.75")');
  assert.equal(formatWallThickness(0, 'm'), 'thin');
});

test('recordFloorHistory / undoFloorHistory / redoFloorHistory support adds and deletes', () => {
  const base = createSampleMainFloor();
  let hist = createFloorHistory();

  // Add a wall
  const addedWallFloor = {
    ...base,
    walls: [
      ...base.walls,
      {
        id: 'w-extra',
        a: [1, 1] as [number, number],
        b: [3, 1] as [number, number],
        kind: 'wall' as const,
        blocking: 'opaque' as const,
        heightM: null,
        thicknessM: 0.2,
      },
    ],
  };
  hist = recordFloorHistory(hist, base);

  // Delete a light
  const deletedLightFloor = {
    ...addedWallFloor,
    lights: addedWallFloor.lights.slice(1),
  };
  hist = recordFloorHistory(hist, addedWallFloor);

  // Undo delete light
  const undo1 = undoFloorHistory(hist, deletedLightFloor);
  assert.ok(undo1);
  assert.equal(undo1.nextFloor.lights.length, base.lights.length);
  assert.equal(undo1.nextFloor.walls.length, base.walls.length + 1);
  hist = undo1.history;

  // Undo add wall
  const undo2 = undoFloorHistory(hist, undo1.nextFloor);
  assert.ok(undo2);
  assert.equal(undo2.nextFloor.walls.length, base.walls.length);
  hist = undo2.history;

  // Redo add wall and delete light
  const redo1 = redoFloorHistory(hist, undo2.nextFloor);
  assert.ok(redo1);
  assert.equal(redo1.nextFloor.walls.length, base.walls.length + 1);
  const redo2 = redoFloorHistory(redo1.history, redo1.nextFloor);
  assert.ok(redo2);
  assert.equal(redo2.nextFloor.lights.length, base.lights.length - 1);
});

test('rotateFloorPlan90 and rotateCalibrationExtrinsics90 preserve rigid geometry and projection', () => {
  const base = createSampleMainFloor();
  const sampleBoxFloor = {
    ...base,
    walls: [
      { id: 'w-south', a: [0, 0] as [number, number], b: [5, 0] as [number, number], kind: 'wall' as const, blocking: 'opaque' as const, heightM: null },
      { id: 'w-east', a: [5, 0] as [number, number], b: [5, 4] as [number, number], kind: 'wall' as const, blocking: 'opaque' as const, heightM: null },
      { id: 'w-north', a: [5, 4] as [number, number], b: [0, 4] as [number, number], kind: 'wall' as const, blocking: 'opaque' as const, heightM: null },
      { id: 'w-west', a: [0, 4] as [number, number], b: [0, 0] as [number, number], kind: 'wall' as const, blocking: 'opaque' as const, heightM: null },
    ],
    rooms: [],
    lights: [
      {
        id: 'l-box',
        name: 'Linear',
        entityId: 'light.linear',
        shape: 'box' as const,
        center: [2.5, 3.0, 2.4] as [number, number, number],
        size: [1.6, 0.2, 0.1] as [number, number, number],
        enabled: true,
        actionOverride: null,
        clapCountOverride: null,
        beepPresetOverride: null,
      },
    ],
  };

  // Clockwise: [0..5] x [0..4] -> [0..4] x [0..5]; North wall (y=4) moves to East (x=4)
  const { floor: cw1, transform: tf1 } = rotateFloorPlan90(sampleBoxFloor, 'cw');
  assert.deepEqual(cw1.walls[2].a, [4, 0]);
  assert.deepEqual(cw1.walls[2].b, [4, 5]);
  assert.deepEqual(cw1.lights[0].center, [3.0, 2.5, 2.4]);
  assert.deepEqual(cw1.lights[0].size, [0.2, 1.6, 0.1]);

  // 4x CW restores exact start
  const cw2 = rotateFloorPlan90(cw1, 'cw').floor;
  const cw3 = rotateFloorPlan90(cw2, 'cw').floor;
  const cw4 = rotateFloorPlan90(cw3, 'cw').floor;
  assert.deepEqual(cw4.walls, sampleBoxFloor.walls);
  assert.deepEqual(cw4.lights[0].center, sampleBoxFloor.lights[0].center);
  assert.deepEqual(cw4.lights[0].size, sampleBoxFloor.lights[0].size);

  // CW then CCW restores exact start
  const back = rotateFloorPlan90(cw1, 'ccw').floor;
  assert.deepEqual(back.walls, sampleBoxFloor.walls);

  // Camera projection invariance: R'*p' + t' === R*p + t and R'*c' + t' === 0
  // Arbitrary orthonormal R (rotation around Z by 0.4 rad, X by 0.3 rad)
  const cz = Math.cos(0.4);
  const sz = Math.sin(0.4);
  const cx = Math.cos(0.3);
  const sx = Math.sin(0.3);
  const R = [
    [cz, -sz * cx, sz * sx],
    [sz, cz * cx, -cz * sx],
    [0, sx, cx],
  ];
  const camPos: [number, number, number] = [4.5, 3.5, 2.1];
  const t: [number, number, number] = [
    -(R[0][0] * camPos[0] + R[0][1] * camPos[1] + R[0][2] * camPos[2]),
    -(R[1][0] * camPos[0] + R[1][1] * camPos[1] + R[1][2] * camPos[2]),
    -(R[2][0] * camPos[0] + R[2][1] * camPos[1] + R[2][2] * camPos[2]),
  ];
  const cal: CalibrationProfile = {
    calibrationId: 'cal-rot',
    cameraId: 'cam-1',
    roomId: base.floorId,
    lensProfileId: null,
    version: 1,
    imageWidth: 1920,
    imageHeight: 1080,
    cameraMatrix: [[1000, 0, 960], [0, 1000, 540], [0, 0, 1]],
    distCoeffs: [0, 0, 0, 0, 0],
    distortionModel: 'plumb_bob',
    intrinsicsRmsErrorPx: 0.2,
    intrinsicsSampleCount: 10,
    boardSpec: { squaresX: 7, squaresY: 5, squareLengthM: 0.12, markerLengthM: 0.09, dictionary: 'DICT_4X4_50' },
    extrinsics: {
      roomToCameraR: R,
      roomToCameraT: t,
      cameraPositionRoom: camPos,
      cameraForwardRoom: [R[2][0], R[2][1], R[2][2]],
      cameraUpRoom: [-R[1][0], -R[1][1], -R[1][2]],
      reprojectionErrorPx: 0.5,
      verifiedAt: '2026-01-01T00:00:00Z',
    },
    stale: false,
    staleReason: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };

  const rotCal = rotateCalibrationExtrinsics90(cal, tf1);
  assert.ok(rotCal.extrinsics);
  const Rp = rotCal.extrinsics.roomToCameraR;
  const tp = rotCal.extrinsics.roomToCameraT;
  const cRot = rotCal.extrinsics.cameraPositionRoom;

  for (let i = 0; i < 3; i++) {
    const optVal = Rp[i][0] * cRot[0] + Rp[i][1] * cRot[1] + Rp[i][2] * cRot[2] + tp[i];
    assert.ok(Math.abs(optVal) < 1e-9, `optical center residual ${i}: ${optVal}`);
  }

  const pOrig: [number, number, number] = [2.5, 3.0, 2.4];
  const pRot: [number, number, number] = [cw1.lights[0].center[0], cw1.lights[0].center[1], cw1.lights[0].center[2]];
  for (let i = 0; i < 3; i++) {
    const camOrig = R[i][0] * pOrig[0] + R[i][1] * pOrig[1] + R[i][2] * pOrig[2] + t[i];
    const camRot = Rp[i][0] * pRot[0] + Rp[i][1] * pRot[1] + Rp[i][2] * pRot[2] + tp[i];
    assert.ok(Math.abs(camOrig - camRot) < 1e-9, `projection mismatch ${i}: ${camOrig} vs ${camRot}`);
  }
});

test('getWallSegmentCorners3d supports inward margin insets', () => {
  const wall = { a: [0, 3] as [number, number], b: [4, 3] as [number, number], heightM: 2.5 };
  const corners = getWallSegmentCorners3d(wall, 2.5, false, {
    leftM: 0.5,
    rightM: 1.0,
    topM: 0.3,
    bottomM: 0.4,
  });
  assert.deepEqual(corners, [
    [0.5, 3, 2.2],
    [3.0, 3, 2.2],
    [3.0, 3, 0.4],
    [0.5, 3, 0.4],
  ]);

  const flipped = getWallSegmentCorners3d(wall, 2.5, true, {
    leftM: 0.5,
    rightM: 1.0,
    topM: 0.3,
    bottomM: 0.4,
  });
  assert.deepEqual(flipped, [
    [3.5, 3, 2.2],
    [1.0, 3, 2.2],
    [1.0, 3, 0.4],
    [3.5, 3, 0.4],
  ]);

  assert.throws(() =>
    getWallSegmentCorners3d(wall, 2.5, false, { leftM: 2.5, rightM: 1.6 }),
  );
});

test('snapBlueprintPoint preserves off-grid right angles, aligns to corners, and snaps perpendicular to angled walls', () => {
  const walls = [
    { id: 'w1', a: [0, 0] as [number, number], b: [1.937, 0] as [number, number] },
  ];

  // 1. Vertical 90° N from off-grid 1.937m endpoint with 0.1m Grid Snap ON must keep x === 1.937
  const vert = snapBlueprintPoint({
    raw: [1.955, 2.42],
    walls,
    pxPerM: 100,
    gridSnap: true,
    orthoSnap: true,
    gridStepM: 0.1,
    anchor: [1.937, 0],
  });
  assert.deepEqual(vert.point, [1.937, 2.4]);
  assert.equal(vert.snappedAngleLabel, '90° N');
  assert.ok(vert.guides.some((g) => g.kind === 'cardinal_v'));

  // 2. Horizontal 0° E toward x ≈ 1.94 aligns to corner (1.937, 0) while preserving y = 3.142
  const horizAlign = snapBlueprintPoint({
    raw: [1.945, 3.16],
    walls,
    pxPerM: 100,
    gridSnap: true,
    orthoSnap: true,
    gridStepM: 0.1,
    anchor: [0, 3.142],
  });
  assert.deepEqual(horizAlign.point, [1.937, 3.142]);
  assert.ok(horizAlign.guides.some((g) => g.kind === 'cardinal_h'));
  assert.ok(horizAlign.guides.some((g) => g.kind === 'align_x'));

  // 3. With Grid Snap OFF and Ortho Align ON, lengths remain completely free while strictly 90°
  const freeLen = snapBlueprintPoint({
    raw: [1.945, 2.347],
    walls,
    pxPerM: 100,
    gridSnap: false,
    orthoSnap: true,
    gridStepM: 0.1,
    anchor: [1.937, 0],
  });
  assert.deepEqual(freeLen.point, [1.937, 2.347]);

  // 4. Perpendicular 90° snap off an angled 30° wall from its endpoint
  const angleRad = Math.PI / 6;
  const angledEnd: [number, number] = [2 * Math.cos(angleRad), 2 * Math.sin(angleRad)];
  const perpTarget: [number, number] = [
    angledEnd[0] - 1.5 * Math.sin(angleRad) + 0.02,
    angledEnd[1] + 1.5 * Math.cos(angleRad) - 0.01,
  ];
  const perpSnap = snapBlueprintPoint({
    raw: perpTarget,
    walls: [{ id: 'w-ang', a: [0, 0], b: angledEnd }],
    pxPerM: 100,
    gridSnap: false,
    orthoSnap: true,
    gridStepM: 0.1,
    anchor: angledEnd,
  });
  assert.equal(perpSnap.snappedAngleLabel, '⊥ 90°');
  const dot =
    (perpSnap.point[0] - angledEnd[0]) * angledEnd[0] +
    (perpSnap.point[1] - angledEnd[1]) * angledEnd[1];
  assert.ok(Math.abs(dot) < 1e-2, `expected orthogonal dot ~0, got ${dot}`);
});
