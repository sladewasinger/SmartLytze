import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSampleMainFloor } from '@smartlytze/contracts';
import { FloorRuntimeManager } from './floorRuntime.js';
import { AppStore, parseLensProfileImport } from './store.js';

test('AppStore saves room atomically, increments version, and keeps secrets server-side', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-test-'));
  const store = new AppStore(tmpDir);

  store.setStreamSecret('living-room:cam-1', 'rtsp://user:secret@192.168.1.50:554/stream0');
  const saved1 = store.saveRoom({
    schemaVersion: 1,
    roomId: 'living-room',
    name: 'Living Room',
    units: 'm',
    axes: 'right-handed-z-up',
    dimensions: [4.5, 3.8, 2.4],
    acceptanceHalfAngleDeg: 12,
    clapCount: 3,
    listenWindowSec: 5,
    clapAction: 'toggle',
    audioTriggerMode: 'snaps_and_claps',
    audioSensitivity: 0.65,
    fingerGunFallback: true,
    speakerBeepPreset: 'classic',
    minElbowAngleDeg: 35,
    minForearmPitchDeg: -35,
    minForearmLengthM: 0.06,
    minArmVisibility: 0.2,
    dwellFrames: 4,
    dryRun: true,
    cameras: [
      {
        id: 'cam-1',
        name: 'Wyze Cam v3',
        sourceType: 'rtsp',
        streamSecretRef: 'living-room:cam-1',
        hasSecret: false,
        calibrationId: null,
        audioTriggerEnabled: true,
        speakerBeepEnabled: true,
        enabled: true,
      },
    ],
    lights: [],
  });

  assert.equal(saved1.version, 1);
  assert.equal(saved1.room.cameras[0].hasSecret, true);
  // Secret URL must never be present in room config JSON
  assert.equal(JSON.stringify(saved1.room).includes('secret@'), false);

  const saved2 = store.saveRoom({ ...saved1.room, name: 'Living Room Updated' });
  assert.equal(saved2.version, 2);
  assert.equal(
    fs.existsSync(path.join(tmpDir, 'snapshots', 'living-room.lkg.json')),
    true,
  );
  assert.equal(
    store.getStreamSecret('living-room:cam-1'),
    'rtsp://user:secret@192.168.1.50:554/stream0',
  );

  store.setHaConfig('http://homeassistant.local:8123/', 'ha-secret-token');
  assert.deepEqual(store.getHaConfig(), {
    baseUrl: 'http://homeassistant.local:8123',
    token: 'ha-secret-token',
  });
});

test('AppStore persists calibration sample images, extrinsics previews, and blocks path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-cal-test-'));
  const store = new AppStore(tmpDir);
  const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

  const s1 = store.addIntrinsicsSampleAsset('cal-cam-1', {
    id: 'samp-1',
    cornerCount: 18,
    totalCorners: 24,
    corners2d: [[10, 20]],
    cornerIds: [0],
    imageWidth: 1920,
    imageHeight: 1080,
    coverageBbox: [0.1, 0.1, 0.5, 0.5],
    previewJpegB64: fakeJpgB64,
  });
  const s2 = store.addIntrinsicsSampleAsset('cal-cam-1', {
    id: 'samp-2',
    cornerCount: 20,
    totalCorners: 24,
    corners2d: [[30, 40]],
    cornerIds: [1],
    imageWidth: 1920,
    imageHeight: 1080,
    coverageBbox: [0.2, 0.2, 0.6, 0.6],
    previewJpegB64: fakeJpgB64,
  });
  assert.ok(s1.previewUrl?.includes('sample-samp-1.jpg'));
  assert.ok(s2.previewUrl?.includes('sample-samp-2.jpg'));

  // Re-save with RMS error and only samp-1 kept (samp-2 file should be cleaned up)
  store.saveIntrinsicsAssets('cal-cam-1', [
    {
      ...s1,
      rmsErrorPx: 0.42,
    },
  ]);

  store.saveExtrinsicsAssets('cal-cam-1', {
    previewJpegB64: fakeJpgB64,
    rawSnapshotJpegB64: fakeJpgB64,
    method: 'corners',
    wall: 'north_ymax',
    wallQuad: [
      [0.2, 0.1],
      [0.8, 0.1],
      [0.8, 0.7],
      [0.2, 0.7],
    ],
  });

  const assets = store.getCalibrationAssets('cal-cam-1');
  assert.equal(assets.samples.length, 1);
  assert.equal(assets.samples[0].rmsErrorPx, 0.42);
  assert.ok(assets.extrinsicsPreviewUrl?.includes('extrinsics-preview.jpg'));
  assert.ok(assets.wallSnapshotUrl?.includes('wall-snapshot.jpg'));
  assert.equal(assets.extrinsicsMeta?.wall, 'north_ymax');
  assert.equal(assets.extrinsicsMeta?.wallQuad?.length, 4);

  // Orphaned sample-samp-2.jpg should be gone
  assert.equal(store.getCalibrationAssetFile('cal-cam-1', 'sample-samp-2.jpg'), null);
  assert.ok(store.getCalibrationAssetFile('cal-cam-1', 'sample-samp-1.jpg'));
  assert.ok(store.getCalibrationAssetFile('cal-cam-1', 'extrinsics-preview.jpg'));
  assert.ok(store.getCalibrationAssetFile('cal-cam-1', 'wall-snapshot.jpg'));

  // Path traversal & non-jpg must be rejected
  assert.equal(store.getCalibrationAssetFile('cal-cam-1', '../secrets.json'), null);
  assert.equal(store.getCalibrationAssetFile('cal-cam-1', 'intrinsics-samples.json'), null);

  assert.equal(store.deleteIntrinsicsSampleAsset('cal-cam-1', 'samp-1'), true);
  assert.equal(store.getCalibrationAssets('cal-cam-1').samples.length, 0);
  assert.equal(store.getCalibrationAssetFile('cal-cam-1', 'sample-samp-1.jpg'), null);
});

test('AppStore migrates legacy flat secrets, isolates stream vs HA keys, and blocks replay traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-sec-test-'));
  // Seed a legacy flat secrets.json like existing installs have
  fs.writeFileSync(
    path.join(tmpDir, 'secrets.json'),
    JSON.stringify({
      'living-room:cam-1': 'rtsp://user:pass@192.168.1.50:554/ch0',
      'ha:baseUrl': 'http://homeassistant.local:8123',
      'ha:token': 'super-secret-ha-token',
    }),
    'utf8',
  );

  const store = new AppStore(tmpDir);
  assert.equal(store.getStreamSecret('living-room:cam-1'), 'rtsp://user:pass@192.168.1.50:554/ch0');
  assert.deepEqual(store.getHaConfig(), {
    baseUrl: 'http://homeassistant.local:8123',
    token: 'super-secret-ha-token',
  });

  // Stream namespace must NOT expose or delete ha:token
  assert.equal(store.getStreamSecret('ha:token'), null);
  store.deleteStreamSecret('ha:token');
  assert.equal(store.getHaConfig().token, 'super-secret-ha-token');

  // Replay path traversal must return empty array
  assert.deepEqual(store.getReplayFrames('../secrets'), []);
  assert.deepEqual(store.getReplayFrames('..\\secrets'), []);
});

test('AppStore manages floors, preserves legacy intrinsics as lens profiles, and isolates backdrops', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-floor-test-'));
  const store = new AppStore(tmpDir);

  // Seed legacy calibration before running migration
  store.saveCalibration({
    calibrationId: 'cal-wyze-1',
    cameraId: 'wyze-1',
    roomId: 'living-room',
    lensProfileId: null,
    version: 1,
    imageWidth: 1920,
    imageHeight: 1080,
    cameraMatrix: [
      [1050, 0, 960],
      [0, 1050, 540],
      [0, 0, 1],
    ],
    distCoeffs: [-0.15, 0.04, 0, 0, 0],
    distortionModel: 'plumb_bob',
    intrinsicsRmsErrorPx: 0.41,
    intrinsicsSampleCount: 15,
    boardSpec: {
      squaresX: 7,
      squaresY: 5,
      squareLengthM: 0.12,
      markerLengthM: 0.09,
      dictionary: 'DICT_4X4_50',
    },
    extrinsics: null,
    stale: false,
    staleReason: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  const migrated = store.migrateLegacyCalibrationsToLensProfiles();
  assert.equal(migrated, 1);
  const lensProfiles = store.listLensProfiles();
  assert.equal(lensProfiles.length, 1);
  assert.equal(lensProfiles[0].imageWidth, 1920);
  assert.equal(lensProfiles[0].cameraMatrix[0][0], 1050);

  // Floor seeding + update
  store.seedDefaultFloorIfEmpty();
  const floors = store.listFloors();
  assert.equal(floors.length, 1);
  assert.equal(floors[0].floor.floorId, 'main-floor');

  // Backdrop save/get/traversal check
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const filename = store.saveBackdropFile('main-floor', 'png', fakePng);
  assert.ok(store.getBackdropFile(filename));
  assert.equal(store.getBackdropFile('../secrets.json'), null);
  store.deleteBackdropFile(filename);
  assert.equal(store.getBackdropFile(filename), null);
});

test('FloorRuntimeManager arbitrates loudest clap camera and supports rolling multi-point chaining', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-runtime-test-'));
  const store = new AppStore(tmpDir);
  const floor = createSampleMainFloor();
  floor.multiPointMode = true;
  floor.multiPointExtendSec = 4;
  floor.dwellFrames = 1;
  floor.cameras = [
    {
      id: 'cam-living',
      name: 'Living Cam',
      sourceType: 'simulated',
      streamSecretRef: 'main-floor:cam-living',
      hasSecret: true,
      calibrationId: null,
      audioTriggerEnabled: true,
      speakerBeepEnabled: true,
      enabled: true,
    },
    {
      id: 'cam-kitchen',
      name: 'Kitchen Cam',
      sourceType: 'simulated',
      streamSecretRef: 'main-floor:cam-kitchen',
      hasSecret: true,
      calibrationId: null,
      audioTriggerEnabled: true,
      speakerBeepEnabled: true,
      enabled: true,
    },
  ];
  store.saveFloor(floor);

  const consumed: string[] = [];
  const extended: string[] = [];
  const toggled: string[] = [];
  let pointPhase = 0;

  const runtime = new FloorRuntimeManager({
    store,
    ensureCameraSynced: async () => true,
    triggerHomeAssistantToggle: async (fl, entityId) => {
      toggled.push(entityId);
      return {
        id: toggled.length,
        roomId: fl.floorId ?? 'main-floor',
        entityId,
        action: 'light.toggle',
        dryRun: true,
        status: 'simulated',
        detail: 'test',
        createdAt: new Date().toISOString(),
      };
    },
    visionFetch: async (endpoint) => {
      if (endpoint === '/audio/states') {
        return new Response(
          JSON.stringify({
            cameras: {
              'cam-living': {
                cameraId: 'cam-living',
                enabled: true,
                running: true,
                connected: true,
                rmsDb: -20,
                noiseFloorDb: -50,
                pendingClaps: 0,
                activeClapCount: 3,
                triggerCount: 1,
                lastTriggerSnr: 6.2,
                inferenceActive: true,
                activeRemainingSec: 5,
              },
              'cam-kitchen': {
                cameraId: 'cam-kitchen',
                enabled: true,
                running: true,
                connected: true,
                rmsDb: -12,
                noiseFloorDb: -50,
                pendingClaps: 0,
                activeClapCount: 3,
                triggerCount: 1,
                lastTriggerSnr: 18.5,
                inferenceActive: true,
                activeRemainingSec: 5,
              },
            },
          }),
          { status: 200 },
        );
      }
      if (endpoint.endsWith('/audio/consume')) {
        consumed.push(endpoint);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (endpoint.endsWith('/audio/extend')) {
        extended.push(endpoint);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (endpoint === '/telemetry/step') {
        // Phase 0 points at kitchen island (6.5, 1.95, 2.25); Phase 1 points at living ceiling (2.4, 1.95, 2.42)
        const dir = pointPhase === 0 ? [1.5, 0, 0.95] : [-2.6, 0, 1.12];
        return new Response(
          JSON.stringify({
            imageLandmarks: [[100, 100, 0.9]],
            hipRelativeLandmarks: [[0, 0, 0]],
            roomSpaceLandmarks: [[5.0, 1.95, 1.3]],
            poseConfidence: 0.95,
            localizationMethod: 'simulated',
            pointingRay: { origin: [5.0, 1.95, 1.3], direction: dir },
            frameSeq: 1,
            timestampMonotonicMs: performance.now(),
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  runtime.start();
  await new Promise((r) => setTimeout(r, 650));
  const summary1 = runtime.getFloorAudioSummary('main-floor');
  assert.equal(summary1.activeSession?.activeCameraId, 'cam-kitchen');
  assert.ok(consumed.some((u) => u.includes('cam-living')));
  assert.deepEqual(toggled, ['light.kitchen_island']);
  assert.ok(extended.some((u) => u.includes('cam-kitchen')));

  // Now user swings arm to Living Room Ceiling inside the extended window
  pointPhase = 1;
  await new Promise((r) => setTimeout(r, 250));
  runtime.stop();

  assert.deepEqual(toggled, ['light.kitchen_island', 'light.living_room_main']);
});

test('AppStore seeds valid lens preset JSONs idempotently and parses minimal OpenCV imports', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-preset-test-'));
  const presetsDir = path.join(tmpDir, 'presets');
  fs.mkdirSync(presetsDir, { recursive: true });

  fs.writeFileSync(
    path.join(presetsDir, 'wyze-cam-v3-1080p.json'),
    JSON.stringify({
      lensProfileId: 'wyze-cam-v3-1080p',
      name: 'Wyze Cam v3 (1080p)',
      imageWidth: 1920,
      imageHeight: 1080,
      cameraMatrix: [
        [1050, 0, 960],
        [0, 1050, 540],
        [0, 0, 1],
      ],
      distCoeffs: [-0.31, 0.1, 0, 0, -0.01],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(presetsDir, 'broken.json'), '{not json', 'utf8');

  const store = new AppStore(tmpDir);
  assert.equal(store.seedLensProfilePresets(presetsDir), 1);
  const loaded = store.getLensProfile('wyze-cam-v3-1080p');
  assert.ok(loaded);
  assert.equal(loaded.name, 'Wyze Cam v3 (1080p)');

  // Customizing existing profile is preserved across restarts
  store.saveLensProfile({ ...loaded, name: 'My Custom Wyze v3' });
  assert.equal(store.seedLensProfilePresets(presetsDir), 0);
  assert.equal(store.getLensProfile('wyze-cam-v3-1080p')?.name, 'My Custom Wyze v3');

  // Minimal import without lensProfileId generates a safe ID
  const imported = parseLensProfileImport({
    name: 'Wyze Cam v4',
    imageWidth: 2560,
    imageHeight: 1440,
    cameraMatrix: [
      [1400, 0, 1280],
      [0, 1400, 720],
      [0, 0, 1],
    ],
    distCoeffs: [-0.25, 0.08, 0, 0],
  });
  assert.match(imported.lensProfileId, /^lens-/);
  assert.equal(imported.imageWidth, 2560);
});
