import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CharucoBoardSpecSchema,
  RoomConfigSchema,
  computeWallBoardGeometry,
  getWallCornersRoom,
  roomToThreeJs,
  selectPointingTarget,
  threeJsToRoom,
  type LightFixture,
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
