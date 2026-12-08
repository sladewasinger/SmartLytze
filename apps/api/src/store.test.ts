import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from './store.js';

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
