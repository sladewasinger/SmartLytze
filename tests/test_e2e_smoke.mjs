import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON_BIN =
  process.platform === 'win32'
    ? path.join(ROOT, 'services', 'vision', '.venv', 'Scripts', 'python.exe')
    : path.join(ROOT, 'services', 'vision', '.venv', 'bin', 'python');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-e2e-'));
const visionPort = await getFreePort();
const apiPort = await getFreePort();

const visionProc = spawn(
  PYTHON_BIN,
  ['-u', '-m', 'uvicorn', '--app-dir', path.join(ROOT, 'services', 'vision'), 'api:app', '--host', '127.0.0.1', '--port', String(visionPort)],
  {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: tmpData, POSE_AUTO_DOWNLOAD: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

const apiProc = spawn(process.execPath, [path.join(ROOT, 'apps', 'api', 'dist', 'server.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    VISION_SERVICE_URL: `http://127.0.0.1:${visionPort}`,
    DATA_DIR: tmpData,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let visionOut = '';
let visionErr = '';
let apiOut = '';
let apiErr = '';
visionProc.stdout.on('data', (d) => (visionOut += d.toString()));
visionProc.stderr.on('data', (d) => (visionErr += d.toString()));
apiProc.stdout.on('data', (d) => (apiOut += d.toString()));
apiProc.stderr.on('data', (d) => (apiErr += d.toString()));

const apiBase = `http://127.0.0.1:${apiPort}`;

try {
  // 1. Boot & health check
  await waitForHttp(`http://127.0.0.1:${visionPort}/health`);
  await waitForHttp(`${apiBase}/api/health`);
  const healthRes = await fetch(`${apiBase}/api/health`);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.vision.ok, true);
  console.log('PASS: /api/health (API + Vision online)');

  // 2. Floors seeded
  const floorsData = await (await fetch(`${apiBase}/api/floors`)).json();
  assert.ok(floorsData.floors.length >= 1);
  const floor = floorsData.floors[0].floor;
  const camId = floor.cameras[0].id;
  const firstWall = floor.walls.find((w) => w.kind === 'wall');
  assert.ok(firstWall);
  console.log(`PASS: /api/floors (seeded ${floor.floorId} with ${camId}, ${floor.rooms.length} rooms)`);

  // 3. Single JPEG snapshot
  const snapRes = await fetch(`${apiBase}/api/cameras/${camId}/frame.jpg?overlay=pose`);
  assert.equal(snapRes.status, 200);
  const snapBuf = Buffer.from(await snapRes.arrayBuffer());
  assert.equal(snapBuf[0], 0xff);
  assert.equal(snapBuf[1], 0xd8);
  console.log(`PASS: /frame.jpg (${snapBuf.length} bytes valid JPEG)`);

  // 4. Live MJPEG stream must stay open for >= 2 multipart frames and abort cleanly
  const mjpegAc = new AbortController();
  const mjpegRes = await fetch(`${apiBase}/api/cameras/${camId}/stream.mjpeg?overlay=pose`, {
    signal: mjpegAc.signal,
  });
  assert.equal(mjpegRes.status, 200);
  assert.ok((mjpegRes.headers.get('content-type') || '').includes('multipart/x-mixed-replace'));
  const reader = mjpegRes.body.getReader();
  let boundaryCount = 0;
  let totalBytes = 0;
  const mjpegDeadline = Date.now() + 5000;
  while (boundaryCount < 2 && Date.now() < mjpegDeadline) {
    const { value, done } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    const chunkStr = Buffer.from(value).toString('latin1');
    const matches = chunkStr.match(/--frame\r\n/g);
    if (matches) boundaryCount += matches.length;
  }
  mjpegAc.abort();
  assert.ok(boundaryCount >= 2, `Expected >= 2 MJPEG frames, got ${boundaryCount}`);
  console.log(`PASS: /stream.mjpeg (${boundaryCount} frames, ${totalBytes} bytes)`);

  // 5. WebSocket telemetry: starts clap-gated (idle), switches live to always-on, receives 33 landmarks + ray
  const wsUrl = `ws://127.0.0.1:${apiPort}/ws/telemetry?floorId=${floor.floorId}&cameraId=${camId}&inference=1&clapGated=1`;
  const wsFrames = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const collected = { idleSeen: false, trackingFrame: null };
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`WS telemetry timed out: ${JSON.stringify(collected)}`));
    }, 6000);

    ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(String(ev.data));
      if (!collected.idleSeen && frame.localizationMethod === 'none') {
        collected.idleSeen = true;
        // Switch live to Test Aim (Always On) over open WS
        ws.send(JSON.stringify({ inferenceEnabled: true, clapGated: false }));
      } else if (collected.idleSeen && frame.roomSpaceLandmarks && frame.pointingRay) {
        collected.trackingFrame = frame;
        clearTimeout(timeout);
        ws.close();
        resolve(collected);
      }
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
  assert.equal(wsFrames.idleSeen, true);
  assert.equal(wsFrames.trackingFrame.roomSpaceLandmarks.length, 33);
  assert.equal(wsFrames.trackingFrame.pointingRay.origin.length, 3);
  console.log('PASS: /ws/telemetry (clapGated idle -> live switch -> 33 landmarks + pointingRay)');

  // 6. Calibration detect -> solve intrinsics -> solve 4-corner extrinsics -> verify persisted assets
  const boardSpec = {
    squaresX: 7,
    squaresY: 5,
    squareLengthM: 0.12,
    markerLengthM: 0.09,
    dictionary: 'DICT_4X4_50',
  };
  const samples = [];
  for (let i = 0; i < 4; i++) {
    await fetch(`${apiBase}/api/cameras/${camId}/sim-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'charuco_intrinsics', sampleIndex: i, roomDimensions: [8.2, 3.9, 2.5], boardSpec }),
    });
    const detRes = await fetch(`${apiBase}/api/calibration/intrinsics/detect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cameraId: camId, boardSpec }),
    });
    const det = await detRes.json();
    assert.equal(detRes.status, 200);
    assert.equal(det.detected, true);
    assert.ok(det.previewUrl);
    samples.push({ ...det, id: det.sampleId });
  }

  const solveIntrRes = await fetch(`${apiBase}/api/calibration/intrinsics/solve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      floorId: floor.floorId,
      cameraId: camId,
      boardSpec,
      imageWidth: samples[0].imageWidth,
      imageHeight: samples[0].imageHeight,
      samples,
    }),
  });
  assert.equal(solveIntrRes.status, 200);
  const intr = await solveIntrRes.json();
  const calId = intr.profile.calibrationId;

  // Save reusable lens profile
  const lpRes = await fetch(`${apiBase}/api/lens-profiles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Test Wyze Lens', calibrationId: calId }),
  });
  assert.equal(lpRes.status, 200);

  const solvePtsRes = await fetch(`${apiBase}/api/calibration/extrinsics/solve-wall-points`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      floorId: floor.floorId,
      cameraId: camId,
      calibrationId: calId,
      wallId: firstWall.id,
      flipSide: false,
      imagePoints2d: [
        [240, 140],
        [1040, 140],
        [1040, 580],
        [240, 580],
      ],
    }),
  });
  assert.equal(solvePtsRes.status, 200);

  const assets = await (await fetch(`${apiBase}/api/calibrations/${calId}/assets`)).json();
  assert.equal(assets.samples.length, 4);
  assert.ok(assets.extrinsicsPreviewUrl);
  assert.ok(assets.wallSnapshotUrl);
  assert.equal(assets.extrinsicsMeta.wallId, firstWall.id);

  const imgCheck = await fetch(`${apiBase}${assets.wallSnapshotUrl}`);
  assert.equal(imgCheck.status, 200);
  console.log('PASS: Calibration detect -> solve intrinsics -> save lens profile -> solve wall corners -> assets persisted');

  // 7. HA toggle dry-run returns structured event
  const toggleRes = await fetch(`${apiBase}/api/ha/toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ floorId: floor.floorId, entityId: 'light.test_lamp', action: 'toggle' }),
  });
  assert.equal(toggleRes.status, 200);
  const toggleData = await toggleRes.json();
  assert.equal(toggleData.event.status, 'simulated');
  console.log('PASS: /api/ha/toggle dry-run event');

  console.log('\nALL E2E SMOKE CHECKS PASSED!');
} catch (err) {
  console.error('E2E SMOKE FAILED:', err);
  if (visionOut) console.error('Vision stdout:\n', visionOut);
  if (visionErr) console.error('Vision stderr:\n', visionErr);
  if (apiOut) console.error('API stdout:\n', apiOut);
  if (apiErr) console.error('API stderr:\n', apiErr);
  process.exitCode = 1;
} finally {
  apiProc.kill('SIGTERM');
  visionProc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (apiProc.exitCode === null) apiProc.kill('SIGKILL');
  if (visionProc.exitCode === null) visionProc.kill('SIGKILL');
  try {
    fs.rmSync(tmpData, { recursive: true, force: true });
  } catch {
    // ignore temp cleanup
  }
}
