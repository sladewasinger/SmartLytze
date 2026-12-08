import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { z } from 'zod';
import {
  BoardWallPlacementSchema,
  CalibrationProfileSchema,
  CharucoBoardSpecSchema,
  RoomConfigSchema,
  computeWallBoardGeometry,
  selectPointingTarget,
  type CalibrationProfile,
  type CameraConfig,
  type RoomConfig,
  type TelemetryFrame,
} from '@smartlytze/contracts';
import { AppStore } from './store.js';

const CURRENT_DIR =
  typeof import.meta.dirname === 'string'
    ? import.meta.dirname
    : path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '../../..');
const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? '127.0.0.1';
const VISION_URL = process.env.VISION_SERVICE_URL ?? 'http://127.0.0.1:8001';
const DATA_DIR = process.env.DATA_DIR ?? path.join(REPO_ROOT, 'data');
const EXAMPLE_ROOM_PATH = path.join(REPO_ROOT, 'configs', 'example-room.json');
const HA_BASE_URL = process.env.HA_BASE_URL ?? '';
const HA_TOKEN = process.env.HA_TOKEN ?? '';

const store = new AppStore(DATA_DIR);
store.seedDefaultRoomIfEmpty(EXAMPLE_ROOM_PATH);

const app = Fastify({ logger: false, bodyLimit: 15 * 1024 * 1024 });
await app.register(cors, { origin: true });
await app.register(websocket);

async function visionFetch(endpoint: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${VISION_URL}${endpoint}`, init);
  } catch (err) {
    const e = new Error(
      `Vision worker (${VISION_URL}) is unreachable. Start it with "npm run dev:vision". (${String(err)})`,
    ) as Error & { statusCode?: number };
    e.statusCode = 503;
    throw e;
  }
}

async function syncCameraToVision(cam: CameraConfig): Promise<void> {
  const streamUrl =
    cam.sourceType === 'simulated' ? null : store.getStreamSecret(cam.streamSecretRef);
  try {
    await visionFetch('/cameras/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({
        cameraId: cam.id,
        sourceType: cam.sourceType,
        streamUrl,
        audioTriggerEnabled: cam.audioTriggerEnabled,
      }),
    });
  } catch {
    // Vision worker may still be booting; will be registered on demand
  }
}

async function syncRoomAudioConfig(room: RoomConfig): Promise<void> {
  const counts = new Set<number>([room.clapCount]);
  for (const l of room.lights) {
    if (l.enabled && l.clapCountOverride !== null && l.clapCountOverride !== undefined) {
      counts.add(l.clapCountOverride);
    }
  }
  const body = JSON.stringify({
    validClapCounts: Array.from(counts).sort((a, b) => a - b),
    listenWindowSec: room.listenWindowSec,
  });
  for (const cam of room.cameras) {
    await visionFetch(`/cameras/${encodeURIComponent(cam.id)}/audio/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body,
    }).catch(() => {});
  }
}

async function syncAllCameras(): Promise<void> {
  for (const entry of store.listRooms()) {
    for (const cam of entry.room.cameras) {
      await syncCameraToVision(cam);
    }
    await syncRoomAudioConfig(entry.room);
  }
}

function findCameraById(cameraId: string): CameraConfig | null {
  for (const entry of store.listRooms()) {
    const found = entry.room.cameras.find((c) => c.id === cameraId);
    if (found) return found;
  }
  return null;
}

app.get('/api/health', async () => {
  let visionHealth: unknown = { ok: false };
  try {
    const res = await visionFetch('/health', { signal: AbortSignal.timeout(1500) });
    if (res.ok) visionHealth = await res.json();
  } catch {
    visionHealth = { ok: false, error: 'Vision worker unreachable or busy' };
  }
  return { ok: true, api: 'ready', vision: visionHealth };
});

// ---------------- Rooms ----------------

app.get('/api/rooms', async () => {
  return { rooms: store.listRooms() };
});

app.get('/api/rooms/:roomId', async (req, reply) => {
  const { roomId } = req.params as { roomId: string };
  const found = store.getRoom(roomId);
  if (!found) return reply.code(404).send({ error: 'Room not found' });
  return found;
});

app.put('/api/rooms/:roomId', async (req, reply) => {
  const { roomId } = req.params as { roomId: string };
  const parsed = RoomConfigSchema.safeParse({ ...(req.body as object), roomId });
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.flatten() });
  }
  const saved = store.saveRoom(parsed.data);
  void syncRoomAudioConfig(saved.room);
  return saved;
});

app.post('/api/rooms/import', async (req, reply) => {
  const parsed = RoomConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.flatten() });
  }
  const saved = store.saveRoom(parsed.data);
  for (const cam of saved.room.cameras) {
    await syncCameraToVision(cam);
  }
  return saved;
});

app.delete('/api/rooms/:roomId', async (req, reply) => {
  const { roomId } = req.params as { roomId: string };
  const ok = store.deleteRoom(roomId);
  if (!ok) return reply.code(404).send({ error: 'Room not found' });
  return { deleted: roomId };
});

// ---------------- Cameras & Feed ----------------

const UpsertCameraBody = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  sourceType: z.enum(['rtsp', 'simulated', 'webcam']),
  streamUrl: z.string().optional(),
  audioTriggerEnabled: z.boolean().default(true),
  enabled: z.boolean().default(true),
});

app.post('/api/rooms/:roomId/cameras', async (req, reply) => {
  const { roomId } = req.params as { roomId: string };
  const existingRoom = store.getRoom(roomId);
  if (!existingRoom) return reply.code(404).send({ error: 'Room not found' });

  const body = UpsertCameraBody.safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const secretRef = `${roomId}:${body.data.id}`;
  if (body.data.streamUrl && body.data.streamUrl.trim() !== '') {
    store.setStreamSecret(secretRef, body.data.streamUrl.trim());
  }

  const prevCam = existingRoom.room.cameras.find((c) => c.id === body.data.id);
  const newCam: CameraConfig = {
    id: body.data.id,
    name: body.data.name,
    sourceType: body.data.sourceType,
    streamSecretRef: prevCam?.streamSecretRef ?? secretRef,
    hasSecret:
      body.data.sourceType === 'simulated' ||
      Boolean(body.data.streamUrl?.trim()) ||
      Boolean(store.getStreamSecret(prevCam?.streamSecretRef ?? secretRef)),
    calibrationId: prevCam?.calibrationId ?? null,
    audioTriggerEnabled: body.data.audioTriggerEnabled,
    enabled: body.data.enabled,
  };

  const nextRoom: RoomConfig = {
    ...existingRoom.room,
    cameras: [
      ...existingRoom.room.cameras.filter((c) => c.id !== newCam.id),
      newCam,
    ],
  };
  const saved = store.saveRoom(nextRoom);
  await syncCameraToVision(newCam);
  return saved;
});

app.delete('/api/rooms/:roomId/cameras/:cameraId', async (req, reply) => {
  const { roomId, cameraId } = req.params as { roomId: string; cameraId: string };
  const existingRoom = store.getRoom(roomId);
  if (!existingRoom) return reply.code(404).send({ error: 'Room not found' });
  const target = existingRoom.room.cameras.find((c) => c.id === cameraId);
  if (target) {
    store.deleteStreamSecret(target.streamSecretRef);
  }
  await visionFetch(`/cameras/${encodeURIComponent(cameraId)}`, { method: 'DELETE' }).catch(() => {});
  const saved = store.saveRoom({
    ...existingRoom.room,
    cameras: existingRoom.room.cameras.filter((c) => c.id !== cameraId),
  });
  return saved;
});

app.post('/api/cameras/probe', async (req, reply) => {
  const body = z
    .object({
      cameraId: z.string().optional(),
      roomId: z.string().optional(),
      sourceType: z.enum(['rtsp', 'simulated', 'webcam']),
      streamUrl: z.string().optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  let streamUrl = body.data.streamUrl?.trim() || null;
  if (!streamUrl && body.data.cameraId && body.data.roomId) {
    const room = store.getRoom(body.data.roomId);
    const cam = room?.room.cameras.find((c) => c.id === body.data.cameraId);
    if (cam) {
      streamUrl = store.getStreamSecret(cam.streamSecretRef);
    }
  }

  const res = await visionFetch('/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sourceType: body.data.sourceType,
      streamUrl,
    }),
  });
  return reply.code(res.status).send(await res.json());
});

app.post('/api/cameras/:cameraId/sim-mode', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const res = await visionFetch(`/cameras/${encodeURIComponent(cameraId)}/sim-mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req.body ?? {}),
  });
  return reply.code(res.status).send(await res.json());
});

app.get('/api/cameras/:cameraId/audio/status', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const res = await visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/status`);
  return reply.code(res.status).send(await res.json());
});

app.post('/api/cameras/:cameraId/audio/test-clap', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const body = (req.body as { clapCount?: number } | undefined) ?? {};
  const res = await visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/test-clap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return reply.code(res.status).send(await res.json());
});

app.get('/api/cameras/:cameraId/frame.jpg', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const qs = new URLSearchParams(req.query as Record<string, string>).toString();
  const url = `/cameras/${encodeURIComponent(cameraId)}/frame.jpg${qs ? `?${qs}` : ''}`;
  let res = await visionFetch(url);
  if (res.status === 404) {
    const cam = findCameraById(cameraId);
    if (cam) {
      await syncCameraToVision(cam);
      res = await visionFetch(url);
    }
  }
  if (!res.ok) return reply.code(res.status).send(await res.text());
  const buf = Buffer.from(await res.arrayBuffer());
  reply.header('content-type', 'image/jpeg');
  reply.header('cache-control', 'no-store');
  return reply.send(buf);
});

app.get('/api/cameras/:cameraId/stream.mjpeg', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const qs = new URLSearchParams(req.query as Record<string, string>).toString();
  const url = `/cameras/${encodeURIComponent(cameraId)}/stream.mjpeg${qs ? `?${qs}` : ''}`;
  let res = await visionFetch(url);
  if (res.status === 404) {
    const cam = findCameraById(cameraId);
    if (cam) {
      await syncCameraToVision(cam);
      res = await visionFetch(url);
    }
  }
  if (!res.ok || !res.body) return reply.code(res.status).send('Stream unavailable');
  reply.header('content-type', res.headers.get('content-type') || 'multipart/x-mixed-replace; boundary=frame');
  reply.header('cache-control', 'no-store');
  return reply.send(Readable.fromWeb(res.body as unknown as import('stream/web').ReadableStream));
});

// ---------------- Calibration ----------------

app.get('/api/charuco/board.png', async (req, reply) => {
  const qs = new URLSearchParams(req.query as Record<string, string>).toString();
  const res = await visionFetch(`/charuco/board.png${qs ? `?${qs}` : ''}`);
  if (!res.ok) return reply.code(res.status).send(await res.text());
  const buf = Buffer.from(await res.arrayBuffer());
  reply.header('content-type', 'image/png');
  return reply.send(buf);
});

app.post('/api/calibration/intrinsics/detect', async (req, reply) => {
  const payload = req.body as { cameraId?: string; calibrationId?: string };
  const bodyStr = JSON.stringify(req.body);
  let res = await visionFetch('/calibration/intrinsics/detect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: bodyStr,
  });
  if (res.status === 404 && payload?.cameraId) {
    const cam = findCameraById(payload.cameraId);
    if (cam) {
      await syncCameraToVision(cam);
      res = await visionFetch('/calibration/intrinsics/detect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodyStr,
      });
    }
  }
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (res.ok && parsed.detected && payload?.cameraId) {
      const cam = findCameraById(payload.cameraId);
      const calId = payload.calibrationId || cam?.calibrationId || `cal-${payload.cameraId}`;
      const sampleId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const saved = store.addIntrinsicsSampleAsset(calId, {
        id: sampleId,
        cornerCount: Number(parsed.cornerCount ?? 0),
        totalCorners: Number(parsed.totalCorners ?? 0),
        corners2d: (parsed.corners2d as number[][]) ?? [],
        cornerIds: (parsed.cornerIds as number[]) ?? [],
        imageWidth: Number(parsed.imageWidth ?? 1920),
        imageHeight: Number(parsed.imageHeight ?? 1080),
        coverageBbox: (parsed.coverageBbox as number[] | null) ?? null,
        previewJpegB64: typeof parsed.previewJpegB64 === 'string' ? parsed.previewJpegB64 : undefined,
      });
      parsed.sampleId = saved.id;
      parsed.imageFile = saved.imageFile;
      parsed.previewUrl = saved.previewUrl;
    }
    return reply.code(res.status).send(parsed);
  } catch {
    return reply.code(res.status).send({ detail: text || `HTTP ${res.status}` });
  }
});

app.post('/api/calibration/intrinsics/solve', async (req, reply) => {
  const body = z
    .object({
      roomId: z.string().min(1),
      cameraId: z.string().min(1),
      boardSpec: CharucoBoardSpecSchema,
      imageWidth: z.number().int().positive(),
      imageHeight: z.number().int().positive(),
      samples: z.array(z.any()),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const visionSamples = body.data.samples.map((s: Record<string, unknown>) => ({
    corners2d: s.corners2d,
    cornerIds: s.cornerIds,
  }));

  const res = await visionFetch('/calibration/intrinsics/solve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      boardSpec: body.data.boardSpec,
      imageWidth: body.data.imageWidth,
      imageHeight: body.data.imageHeight,
      samples: visionSamples,
    }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) return reply.code(res.status).send(data);

  const roomEntry = store.getRoom(body.data.roomId);
  const cam = roomEntry?.room.cameras.find((c) => c.id === body.data.cameraId);
  const existingCal = cam?.calibrationId ? store.getCalibration(cam.calibrationId) : null;
  const now = new Date().toISOString();
  const calId = existingCal?.calibrationId ?? `cal-${body.data.cameraId}`;

  const profile: CalibrationProfile = CalibrationProfileSchema.parse({
    calibrationId: calId,
    cameraId: body.data.cameraId,
    roomId: body.data.roomId,
    version: (existingCal?.version ?? 0) + 1,
    imageWidth: data.imageWidth,
    imageHeight: data.imageHeight,
    cameraMatrix: data.cameraMatrix,
    distCoeffs: data.distCoeffs,
    distortionModel: 'plumb_bob',
    intrinsicsRmsErrorPx: data.rmsErrorPx,
    intrinsicsSampleCount: data.sampleCount,
    boardSpec: body.data.boardSpec,
    extrinsics: existingCal?.extrinsics ?? null,
    stale: false,
    staleReason: null,
    createdAt: existingCal?.createdAt ?? now,
    updatedAt: now,
  });

  store.saveCalibration(profile);

  // Persist intrinsics samples + per-sample RMS errors & thumbnails
  const errByIdx = new Map<number, number>();
  for (const item of (data.perSampleErrors as Array<{ sampleIndex: number; rmsErrorPx: number }>) ?? []) {
    errByIdx.set(item.sampleIndex, item.rmsErrorPx);
  }
  const totalCorners = (body.data.boardSpec.squaresX - 1) * (body.data.boardSpec.squaresY - 1);
  store.saveIntrinsicsAssets(
    calId,
    body.data.samples.map((s: Record<string, unknown>, idx: number) => ({
      id: typeof s.id === 'string' && s.id ? s.id : `sample-${idx}`,
      cornerCount: Number(s.cornerCount ?? (Array.isArray(s.cornerIds) ? s.cornerIds.length : 0)),
      totalCorners: Number(s.totalCorners ?? totalCorners),
      corners2d: (s.corners2d as number[][]) ?? [],
      cornerIds: (s.cornerIds as number[]) ?? [],
      imageWidth: Number(s.imageWidth ?? body.data.imageWidth),
      imageHeight: Number(s.imageHeight ?? body.data.imageHeight),
      coverageBbox: (s.coverageBbox as number[] | null) ?? null,
      rmsErrorPx: errByIdx.get(idx) ?? null,
      imageFile: typeof s.imageFile === 'string' ? s.imageFile : undefined,
      previewJpegB64: typeof s.previewJpegB64 === 'string' ? s.previewJpegB64 : undefined,
    })),
  );

  if (roomEntry && cam) {
    store.saveRoom({
      ...roomEntry.room,
      cameras: roomEntry.room.cameras.map((c) =>
        c.id === cam.id ? { ...c, calibrationId: calId } : c,
      ),
    });
  }

  return { profile, perSampleErrors: data.perSampleErrors };
});

app.post('/api/calibration/extrinsics/solve', async (req, reply) => {
  const body = z
    .object({
      roomId: z.string().min(1),
      cameraId: z.string().min(1),
      calibrationId: z.string().min(1),
      wallPlacement: BoardWallPlacementSchema,
      boardSpec: CharucoBoardSpecSchema.optional(),
      imageB64: z.string().optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const roomEntry = store.getRoom(body.data.roomId);
  if (!roomEntry) return reply.code(404).send({ error: 'Room not found' });

  const cal = store.getCalibration(body.data.calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration profile not found (run intrinsics first)' });

  const spec = body.data.boardSpec ?? cal.boardSpec;
  const geom = computeWallBoardGeometry(roomEntry.room.dimensions, body.data.wallPlacement, spec);

  const res = await visionFetch('/calibration/extrinsics/solve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      cameraId: body.data.cameraId,
      boardSpec: spec,
      cameraMatrix: cal.cameraMatrix,
      distCoeffs: cal.distCoeffs,
      boardTopLeftRoom: geom.topLeft,
      rightDirRoom: geom.rightDir,
      upDirRoom: geom.upDir,
      roomDimensions: roomEntry.room.dimensions,
      imageB64: body.data.imageB64,
    }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) return reply.code(res.status).send(data);

  const now = new Date().toISOString();
  const updated = store.saveCalibration({
    ...cal,
    version: cal.version + 1,
    boardSpec: spec,
    extrinsics: {
      wallPlacement: body.data.wallPlacement,
      roomToCameraR: data.roomToCameraR as number[][],
      roomToCameraT: data.roomToCameraT as [number, number, number],
      cameraPositionRoom: data.cameraPositionRoom as [number, number, number],
      cameraForwardRoom: data.cameraForwardRoom as [number, number, number],
      cameraUpRoom: data.cameraUpRoom as [number, number, number],
      reprojectionErrorPx: data.reprojectionErrorPx as number,
      verifiedAt: now,
    },
    stale: false,
    staleReason: null,
    updatedAt: now,
  });

  store.saveExtrinsicsAssets(cal.calibrationId, {
    previewJpegB64: typeof data.previewJpegB64 === 'string' ? data.previewJpegB64 : undefined,
    rawSnapshotJpegB64:
      typeof data.rawSnapshotJpegB64 === 'string' ? data.rawSnapshotJpegB64 : undefined,
    method: 'board',
    wall: body.data.wallPlacement.wall,
  });

  return { profile: updated, previewJpegB64: data.previewJpegB64, cornerCount: data.cornerCount };
});

app.post('/api/calibration/extrinsics/solve-points', async (req, reply) => {
  const body = z
    .object({
      roomId: z.string().min(1),
      cameraId: z.string().min(1),
      calibrationId: z.string().min(1),
      wall: z.enum(['north_ymax', 'south_y0', 'west_x0', 'east_xmax']),
      /** Four 2D pixel points [Top-Left, Top-Right, Bottom-Right, Bottom-Left] on the full-res frame. */
      imagePoints2d: z.array(z.tuple([z.number(), z.number()])).length(4),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const roomEntry = store.getRoom(body.data.roomId);
  if (!roomEntry) return reply.code(404).send({ error: 'Room not found' });

  const cal = store.getCalibration(body.data.calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration profile not found (run lens calibration first)' });

  const [L, W, H] = roomEntry.room.dimensions;
  let objectPoints3d: Array<[number, number, number]>;
  switch (body.data.wall) {
    case 'north_ymax':
      objectPoints3d = [[0, W, H], [L, W, H], [L, W, 0], [0, W, 0]];
      break;
    case 'south_y0':
      objectPoints3d = [[L, 0, H], [0, 0, H], [0, 0, 0], [L, 0, 0]];
      break;
    case 'west_x0':
      objectPoints3d = [[0, 0, H], [0, W, H], [0, W, 0], [0, 0, 0]];
      break;
    case 'east_xmax':
      objectPoints3d = [[L, W, H], [L, 0, H], [L, 0, 0], [L, W, 0]];
      break;
  }

  const payloadStr = JSON.stringify({
    cameraId: body.data.cameraId,
    cameraMatrix: cal.cameraMatrix,
    distCoeffs: cal.distCoeffs,
    imagePoints2d: body.data.imagePoints2d,
    objectPoints3d,
    roomDimensions: roomEntry.room.dimensions,
  });

  let res = await visionFetch('/calibration/extrinsics/solve-points', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payloadStr,
  });
  if (res.status === 404) {
    const cam = findCameraById(body.data.cameraId);
    if (cam) {
      await syncCameraToVision(cam);
      res = await visionFetch('/calibration/extrinsics/solve-points', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payloadStr,
      });
    }
  }

  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) return reply.code(res.status).send(data);

  const now = new Date().toISOString();
  const updated = store.saveCalibration({
    ...cal,
    version: cal.version + 1,
    extrinsics: {
      wallPlacement: {
        wall: body.data.wall,
        horizontalFromCornerM: 0,
        heightAboveFloorM: 0,
        wallOffsetM: 0,
      },
      roomToCameraR: data.roomToCameraR as number[][],
      roomToCameraT: data.roomToCameraT as [number, number, number],
      cameraPositionRoom: data.cameraPositionRoom as [number, number, number],
      cameraForwardRoom: data.cameraForwardRoom as [number, number, number],
      cameraUpRoom: data.cameraUpRoom as [number, number, number],
      reprojectionErrorPx: data.reprojectionErrorPx as number,
      verifiedAt: now,
    },
    stale: false,
    staleReason: null,
    updatedAt: now,
  });

  const fullW = cal.imageWidth || 1920;
  const fullH = cal.imageHeight || 1080;
  const normalizedQuad = body.data.imagePoints2d.map(([x, y]) => [
    Math.max(0, Math.min(1, Number((x / fullW).toFixed(5)))),
    Math.max(0, Math.min(1, Number((y / fullH).toFixed(5)))),
  ]) as Array<[number, number]>;

  store.saveExtrinsicsAssets(cal.calibrationId, {
    previewJpegB64: typeof data.previewJpegB64 === 'string' ? data.previewJpegB64 : undefined,
    rawSnapshotJpegB64:
      typeof data.rawSnapshotJpegB64 === 'string' ? data.rawSnapshotJpegB64 : undefined,
    method: 'corners',
    wall: body.data.wall,
    wallQuad: normalizedQuad,
  });

  return { profile: updated, previewJpegB64: data.previewJpegB64, cornerCount: 4 };
});

app.get('/api/calibrations', async (req) => {
  const { roomId } = req.query as { roomId?: string };
  return { calibrations: store.listCalibrations(roomId) };
});

app.get('/api/calibrations/:calibrationId/assets', async (req) => {
  const { calibrationId } = req.params as { calibrationId: string };
  return store.getCalibrationAssets(calibrationId);
});

app.get('/api/calibrations/:calibrationId/files/:filename', async (req, reply) => {
  const { calibrationId, filename } = req.params as { calibrationId: string; filename: string };
  const buf = store.getCalibrationAssetFile(calibrationId, filename);
  if (!buf) return reply.code(404).send({ error: 'Calibration image not found' });
  reply.header('content-type', 'image/jpeg');
  reply.header('cache-control', 'no-store');
  return reply.send(buf);
});

app.delete('/api/calibrations/:calibrationId/samples/:sampleId', async (req) => {
  const { calibrationId, sampleId } = req.params as { calibrationId: string; sampleId: string };
  const deleted = store.deleteIntrinsicsSampleAsset(calibrationId, sampleId);
  return { ok: true, deleted };
});

app.post('/api/calibrations/:calibrationId/mark-stale', async (req, reply) => {
  const { calibrationId } = req.params as { calibrationId: string };
  const cal = store.getCalibration(calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration not found' });
  const reason = (req.body as { reason?: string } | undefined)?.reason ?? 'Marked stale by user';
  return store.saveCalibration({
    ...cal,
    stale: true,
    staleReason: reason,
    updatedAt: new Date().toISOString(),
  });
});

// ---------------- Home Assistant & Replays ----------------

const globalLastToggleAt = new Map<string, number>();

async function triggerHomeAssistantToggle(
  room: RoomConfig,
  entityId: string,
  actionMode: 'toggle' | 'turn_on' | 'turn_off' = 'toggle',
  forceLive = false,
): Promise<void> {
  const ha = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  const domain = entityId.includes('.') ? entityId.split('.')[0] : 'light';
  const serviceDomain = domain === 'switch' ? 'switch' : 'light';

  if ((!forceLive && room.dryRun) || !ha.baseUrl || !ha.token) {
    store.recordHaEvent({
      roomId: room.roomId,
      entityId,
      action: `${serviceDomain}.${actionMode}`,
      dryRun: true,
      status: 'simulated',
      detail:
        !forceLive && room.dryRun
          ? 'Safe Test Mode (Dry-Run) enabled'
          : 'Home Assistant URL or token not configured',
    });
    return;
  }

  try {
    let serviceAction: string = actionMode;
    if (actionMode === 'toggle') {
      // Query current state so we explicitly send turn_off when on and turn_on when off
      try {
        const stateRes = await fetch(
          `${ha.baseUrl}/api/states/${encodeURIComponent(entityId)}`,
          {
            headers: { Authorization: `Bearer ${ha.token}` },
            signal: AbortSignal.timeout(1500),
          },
        );
        if (stateRes.ok) {
          const st = (await stateRes.json()) as { state?: string };
          if (st.state === 'on') serviceAction = 'turn_off';
          else if (st.state === 'off') serviceAction = 'turn_on';
        }
      } catch {
        // Fall back to toggle if state check fails
      }
    }

    const res = await fetch(`${ha.baseUrl}/api/services/${serviceDomain}/${serviceAction}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ha.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ entity_id: entityId }),
    });
    store.recordHaEvent({
      roomId: room.roomId,
      entityId,
      action: `${serviceDomain}.${serviceAction}`,
      dryRun: false,
      status: res.ok ? 'sent' : `http_${res.status}`,
      detail: res.ok ? `Sent ${serviceDomain}.${serviceAction} via Home Assistant` : await res.text(),
    });
  } catch (err) {
    store.recordHaEvent({
      roomId: room.roomId,
      entityId,
      action: `${serviceDomain}.${actionMode}`,
      dryRun: false,
      status: 'network_error',
      detail: String(err),
    });
  }
}

app.get('/api/ha/config', async () => {
  const ha = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  return {
    baseUrl: ha.baseUrl,
    hasToken: Boolean(ha.token),
  };
});

app.put('/api/ha/config', async (req, reply) => {
  const body = z
    .object({
      baseUrl: z.string().url(),
      token: z.string().optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  store.setHaConfig(body.data.baseUrl, body.data.token);
  const ha = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  if (!ha.token) {
    return { baseUrl: ha.baseUrl, hasToken: false, connected: false, detail: 'No token saved yet' };
  }

  try {
    const res = await fetch(`${ha.baseUrl}/api/`, {
      headers: { Authorization: `Bearer ${ha.token}` },
    });
    const text = await res.text();
    return {
      baseUrl: ha.baseUrl,
      hasToken: true,
      connected: res.ok,
      detail: res.ok ? 'Connected to Home Assistant API' : `HTTP ${res.status}: ${text}`,
    };
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    const detail = cause ? `${String(err)} (${cause.code ?? ''} ${cause.message ?? ''})`.trim() : String(err);
    return {
      baseUrl: ha.baseUrl,
      hasToken: true,
      connected: false,
      detail,
    };
  }
});

app.get('/api/ha/lights', async (_req, reply) => {
  const ha = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  if (!ha.baseUrl || !ha.token) {
    return reply.code(400).send({ error: 'Home Assistant URL and token are not configured' });
  }
  try {
    const res = await fetch(`${ha.baseUrl}/api/states`, {
      headers: { Authorization: `Bearer ${ha.token}` },
    });
    if (!res.ok) {
      return reply.code(res.status).send({ error: await res.text() });
    }
    const states = (await res.json()) as Array<{
      entity_id: string;
      state: string;
      attributes?: { friendly_name?: string };
    }>;
    const lights = states
      .filter((s) => s.entity_id.startsWith('light.') || s.entity_id.startsWith('switch.'))
      .map((s) => ({
        entityId: s.entity_id,
        state: s.state,
        name: s.attributes?.friendly_name ?? s.entity_id,
      }));
    return { lights };
  } catch (err) {
    return reply.code(502).send({ error: String(err) });
  }
});

app.get('/api/ha/events', async () => {
  return { events: store.listHaEvents() };
});

app.post('/api/ha/toggle', async (req, reply) => {
  const body = z
    .object({
      roomId: z.string(),
      entityId: z.string(),
      action: z.enum(['toggle', 'turn_on', 'turn_off']).optional(),
      forceLive: z.boolean().optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const room = store.getRoom(body.data.roomId);
  if (!room) return reply.code(404).send({ error: 'Room not found' });
  await triggerHomeAssistantToggle(
    room.room,
    body.data.entityId,
    body.data.action ?? 'toggle',
    Boolean(body.data.forceLive),
  );
  return { events: store.listHaEvents(10) };
});

app.get('/api/replays', async () => {
  return { replays: store.listReplays() };
});

app.post('/api/replays', async (req, reply) => {
  const body = z
    .object({
      roomId: z.string(),
      cameraId: z.string(),
      frames: z.array(z.any()).min(1),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const sessionId = `rec-${Date.now()}`;
  const summary = store.saveReplay(
    sessionId,
    body.data.roomId,
    body.data.cameraId,
    body.data.frames as TelemetryFrame[],
  );
  return summary;
});

app.get('/api/replays/:sessionId', async (req) => {
  const { sessionId } = req.params as { sessionId: string };
  return { frames: store.getReplayFrames(sessionId) };
});

// ---------------- Live Telemetry WebSocket ----------------

app.get('/ws/telemetry', { websocket: true }, (socket, req) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  let roomId = url.searchParams.get('roomId') ?? 'living-room';
  let cameraId = url.searchParams.get('cameraId') ?? 'cam-sim-1';
  let inferenceEnabled = url.searchParams.get('inference') !== '0';
  let clapGated = url.searchParams.get('clapGated') === '1';

  const sessionId = `ws-${Date.now()}`;
  const sessionStartUtc = new Date().toISOString();
  let lastTs = 0;
  let lastToggleAt = 0;
  let stableEntity: string | null = null;
  let stableFrames = 0;

  socket.on('message', (raw: Buffer) => {
    try {
      const msg = JSON.parse(raw.toString('utf8')) as {
        roomId?: string;
        cameraId?: string;
        inferenceEnabled?: boolean;
        clapGated?: boolean;
      };
      if (msg.roomId) roomId = msg.roomId;
      if (msg.cameraId) cameraId = msg.cameraId;
      if (typeof msg.inferenceEnabled === 'boolean') inferenceEnabled = msg.inferenceEnabled;
      if (typeof msg.clapGated === 'boolean') clapGated = msg.clapGated;
    } catch {
      // Ignore malformed client control messages
    }
  });

  const timer = setInterval(async () => {
    if (socket.readyState !== 1) return;
    const roomEntry = store.getRoom(roomId);
    if (!roomEntry) return;
    const room = roomEntry.room;
    const cam = room.cameras.find((c) => c.id === cameraId) ?? room.cameras[0];
    if (!cam) return;
    const cal = cam.calibrationId ? store.getCalibration(cam.calibrationId) : null;

    try {
      const stepBody = JSON.stringify({
        cameraId: cam.id,
        roomId: room.roomId,
        roomDimensions: room.dimensions,
        lights: room.lights,
        calibration: cal,
        inferenceEnabled,
        clapGated,
      });
      let res = await visionFetch('/telemetry/step', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stepBody,
      });
      if (res.status === 404) {
        await syncCameraToVision(cam);
        res = await visionFetch('/telemetry/step', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: stepBody,
        });
      }
      if (!res.ok) return;
      const step = (await res.json()) as {
        imageLandmarks: Array<[number, number, number]> | null;
        hipRelativeLandmarks: Array<[number, number, number]> | null;
        roomSpaceLandmarks: Array<[number, number, number]> | null;
        poseConfidence: number | null;
        localizationMethod: 'floor_anchor' | 'pnp_fallback' | 'simulated' | 'none';
        pointingRay: { origin: [number, number, number]; direction: [number, number, number] } | null;
        activeClapCount?: number | null;
        frameSeq: number;
        timestampMonotonicMs: number;
      };

      const samplingIntervalMs = lastTs > 0 ? Number((step.timestampMonotonicMs - lastTs).toFixed(1)) : null;
      lastTs = step.timestampMonotonicMs;

      let candidateScores: TelemetryFrame['candidateScores'] = [];
      let selectedEntityId: string | null = null;
      let triggerStatus: TelemetryFrame['triggerStatus'] = inferenceEnabled ? 'tracking' : 'idle';

      if (step.pointingRay) {
        const selection = selectPointingTarget(
          step.pointingRay.origin,
          step.pointingRay.direction,
          room.lights,
          room.acceptanceHalfAngleDeg,
        );
        candidateScores = selection.candidates;
        selectedEntityId = selection.selectedEntityId;
        triggerStatus = selection.status;

        if (selectedEntityId && selectedEntityId === stableEntity) {
          stableFrames += 1;
        } else {
          stableEntity = selectedEntityId;
          stableFrames = selectedEntityId ? 1 : 0;
        }

        const nowMs = Date.now();
        const cooldownKey = `${room.roomId}:${selectedEntityId}`;
        const prevGlobalToggle = globalLastToggleAt.get(cooldownKey) ?? 0;
        const targetLight = room.lights.find((l) => l.id === selection.selectedLightId);
        const requiredClaps = targetLight?.clapCountOverride ?? room.clapCount;
        const actionMode = targetLight?.actionOverride ?? room.clapAction;
        const clapCountMatches =
          !clapGated ||
          step.activeClapCount === null ||
          step.activeClapCount === undefined ||
          step.activeClapCount === requiredClaps;

        if (selectedEntityId && clapCountMatches && stableFrames >= 8 && nowMs - prevGlobalToggle > 4000) {
          globalLastToggleAt.set(cooldownKey, nowMs);
          lastToggleAt = nowMs;
          stableFrames = 0;
          await triggerHomeAssistantToggle(room, selectedEntityId, actionMode);
          if (clapGated) {
            await visionFetch(`/cameras/${encodeURIComponent(cam.id)}/audio/consume`, {
              method: 'POST',
              signal: AbortSignal.timeout(1500),
            }).catch(() => {});
          }
          triggerStatus = room.dryRun ? 'dry_run_toggled' : 'ha_toggled';
        }
      } else {
        stableEntity = null;
        stableFrames = 0;
      }

      const payload: TelemetryFrame = {
        sessionId,
        roomId: room.roomId,
        cameraId: cam.id,
        configVersion: roomEntry.version,
        calibrationVersion: cal?.version ?? null,
        timestampMonotonicMs: step.timestampMonotonicMs,
        sessionStartUtc,
        frameSeq: step.frameSeq,
        sourceTimestampMs: step.timestampMonotonicMs,
        samplingIntervalMs,
        imageLandmarks: step.imageLandmarks,
        hipRelativeLandmarks: step.hipRelativeLandmarks,
        roomSpaceLandmarks: step.roomSpaceLandmarks,
        poseConfidence: step.poseConfidence,
        localizationMethod: step.localizationMethod,
        pointingRay: step.pointingRay,
        candidateScores,
        selectedEntityId,
        triggerStatus,
      };

      if (socket.readyState === 1) {
        socket.send(JSON.stringify(payload));
      }
    } catch {
      // Skip frame if vision worker is temporarily busy
    }
  }, 150);

  socket.on('close', () => clearInterval(timer));
});

await app.listen({ port: PORT, host: HOST });
console.log(`SmartLytze API listening on http://${HOST}:${PORT}`);
void syncAllCameras();
