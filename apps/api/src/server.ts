import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { z } from 'zod';
import {
  BeepSoundPresetSchema,
  BoardWallPlacementSchema,
  CalibrationProfileSchema,
  CharucoBoardSpecSchema,
  FloorConfigSchema,
  LensProfileSchema,
  RoomConfigSchema,
  SafeIdSchema,
  WallCornerInsetsSchema,
  WallSegmentCalibrationRefSchema,
  computeFloorBounds,
  computeFloorWireframeEdges,
  computeWallBoardGeometry,
  computeWallSegmentBasis,
  computeWallSegmentBoardGeometry,
  getWallCornersRoom,
  getWallSegmentCorners3d,
  rotateCalibrationExtrinsics90,
  rotateFloorPlan90,
  type CalibrationProfile,
  type CameraConfig,
  type FloorConfig,
  type LensProfile,
  type RoomConfig,
  type TelemetryFrame,
} from '@smartlytze/contracts';
import { FloorRuntimeManager } from './floorRuntime.js';
import { AppStore, parseLensProfileImport, type HaActionEvent } from './store.js';

const CURRENT_DIR =
  typeof import.meta.dirname === 'string'
    ? import.meta.dirname
    : path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '../../..');
const PORT = Number.parseInt(process.env.PORT || '3001', 10) || 3001;
const HOST = process.env.HOST ?? '127.0.0.1';
const VISION_URL = process.env.VISION_SERVICE_URL ?? 'http://127.0.0.1:8001';
const DATA_DIR = process.env.DATA_DIR ?? path.join(REPO_ROOT, 'data');
const EXAMPLE_ROOM_PATH = path.join(REPO_ROOT, 'configs', 'example-room.json');
const LENS_PRESETS_DIR = path.join(REPO_ROOT, 'configs', 'lens-profiles');
const SUPERVISOR_TOKEN = process.env.SUPERVISOR_TOKEN ?? '';
const HA_BASE_URL = process.env.HA_BASE_URL ?? (SUPERVISOR_TOKEN ? 'http://supervisor/core' : '');
const HA_TOKEN = process.env.HA_TOKEN ?? SUPERVISOR_TOKEN;
const FORCE_HA_DRY_RUN = process.env.HA_DRY_RUN?.toLowerCase() === 'true';
const WEB_DIST_DIR = process.env.WEB_DIST_DIR ?? path.join(REPO_ROOT, 'apps', 'web', 'dist');
const EXTRA_ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (EXTRA_ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.ui.nabu.casa')) return true;
    // Allow RFC1918 private LAN origins (for phone/tablet access on local Wi-Fi)
    if (
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const store = new AppStore(DATA_DIR);
store.migrateLegacyCalibrationsToLensProfiles();
store.seedLensProfilePresets(LENS_PRESETS_DIR);
store.seedDefaultFloorIfEmpty();
store.seedDefaultRoomIfEmpty(EXAMPLE_ROOM_PATH);

const app = Fastify({ logger: false, bodyLimit: 15 * 1024 * 1024 });
await app.register(cors, {
  origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
});
await app.register(websocket);

async function safeParseJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { detail: text };
  }
}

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

async function syncAudioConfig(
  cameras: CameraConfig[],
  clapCount: number,
  listenWindowSec: number,
  lights: FloorConfig['lights'],
  audioTriggerMode: 'snaps_and_claps' | 'claps' = 'snaps_and_claps',
  audioSensitivity = 0.65,
): Promise<void> {
  const counts = new Set<number>([clapCount]);
  for (const l of lights) {
    if (l.enabled && l.clapCountOverride !== null && l.clapCountOverride !== undefined) {
      counts.add(l.clapCountOverride);
    }
  }
  const body = JSON.stringify({
    validClapCounts: Array.from(counts).sort((a, b) => a - b),
    listenWindowSec,
    triggerMode: audioTriggerMode,
    sensitivity: audioSensitivity,
  });
  for (const cam of cameras) {
    await visionFetch(`/cameras/${encodeURIComponent(cam.id)}/audio/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body,
    }).catch(() => {});
  }
}

async function syncRoomAudioConfig(room: RoomConfig): Promise<void> {
  await syncAudioConfig(
    room.cameras,
    room.clapCount,
    room.listenWindowSec,
    room.lights,
    room.audioTriggerMode,
    room.audioSensitivity,
  );
}

async function syncFloorAudioConfig(floor: FloorConfig): Promise<void> {
  await syncAudioConfig(
    floor.cameras,
    floor.clapCount,
    floor.listenWindowSec,
    floor.lights,
    floor.audioTriggerMode,
    floor.audioSensitivity,
  );
}

async function syncFloorToVision(floor: FloorConfig): Promise<void> {
  for (const cam of floor.cameras) {
    await syncCameraToVision(cam);
  }
  await syncFloorAudioConfig(floor);
}

async function syncRoomToVision(room: RoomConfig): Promise<void> {
  for (const cam of room.cameras) {
    await syncCameraToVision(cam);
  }
  await syncRoomAudioConfig(room);
}

async function syncAllCameras(): Promise<void> {
  for (const entry of store.listFloors()) {
    await syncFloorToVision(entry.floor);
  }
  for (const entry of store.listRooms()) {
    await syncRoomToVision(entry.room);
  }
}

function findCameraAcrossAll(cameraId: string): {
  cam: CameraConfig;
  clapCount: number;
  listenWindowSec: number;
  audioTriggerMode: 'snaps_and_claps' | 'claps';
  audioSensitivity: number;
  cameras: CameraConfig[];
  lights: FloorConfig['lights'];
} | null {
  for (const entry of store.listFloors()) {
    const found = entry.floor.cameras.find((c) => c.id === cameraId);
    if (found) {
      return {
        cam: found,
        clapCount: entry.floor.clapCount,
        listenWindowSec: entry.floor.listenWindowSec,
        audioTriggerMode: entry.floor.audioTriggerMode,
        audioSensitivity: entry.floor.audioSensitivity,
        cameras: entry.floor.cameras,
        lights: entry.floor.lights,
      };
    }
  }
  for (const entry of store.listRooms()) {
    const found = entry.room.cameras.find((c) => c.id === cameraId);
    if (found) {
      return {
        cam: found,
        clapCount: entry.room.clapCount,
        listenWindowSec: entry.room.listenWindowSec,
        audioTriggerMode: entry.room.audioTriggerMode,
        audioSensitivity: entry.room.audioSensitivity,
        cameras: entry.room.cameras,
        lights: entry.room.lights,
      };
    }
  }
  return null;
}

async function ensureCameraSynced(cameraId: string): Promise<boolean> {
  const found = findCameraAcrossAll(cameraId);
  if (!found) return false;
  await syncCameraToVision(found.cam);
  await syncAudioConfig(
    found.cameras,
    found.clapCount,
    found.listenWindowSec,
    found.lights,
    found.audioTriggerMode,
    found.audioSensitivity,
  );
  return true;
}

const floorRuntime = new FloorRuntimeManager({
  store,
  visionFetch,
  ensureCameraSynced,
  triggerHomeAssistantToggle,
});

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

app.get('/api/pose/status', async (_req, reply) => {
  const res = await visionFetch('/pose/status', { signal: AbortSignal.timeout(3000) });
  return reply.code(res.status).send(await safeParseJson(res));
});

app.post('/api/pose/model', async (req, reply) => {
  const body = z
    .object({ variant: z.enum(['lite', 'full', 'heavy']) })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const res = await visionFetch('/pose/model', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(130000),
    body: JSON.stringify(body.data),
  });
  return reply.code(res.status).send(await safeParseJson(res));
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
  // Preserve server-owned streamSecretRef values so clients cannot forge or redirect secrets
  const existing = store.getRoom(roomId);
  const existingCamRefs = new Map(existing?.room.cameras.map((c) => [c.id, c.streamSecretRef]) ?? []);
  const sanitizedRoom: RoomConfig = {
    ...parsed.data,
    cameras: parsed.data.cameras.map((cam) => ({
      ...cam,
      streamSecretRef: existingCamRefs.get(cam.id) ?? `${roomId}:${cam.id}`,
    })),
  };
  const saved = store.saveRoom(sanitizedRoom);
  void syncRoomAudioConfig(saved.room);
  return saved;
});

app.post('/api/rooms/import', async (req, reply) => {
  const parsed = RoomConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.flatten() });
  }
  const existing = store.getRoom(parsed.data.roomId);
  const existingCamRefs = new Map(existing?.room.cameras.map((c) => [c.id, c.streamSecretRef]) ?? []);
  const sanitizedRoom: RoomConfig = {
    ...parsed.data,
    cameras: parsed.data.cameras.map((cam) => ({
      ...cam,
      streamSecretRef: existingCamRefs.get(cam.id) ?? `${parsed.data.roomId}:${cam.id}`,
    })),
  };
  const saved = store.saveRoom(sanitizedRoom);
  await syncRoomToVision(saved.room);
  return saved;
});

app.delete('/api/rooms/:roomId', async (req, reply) => {
  const { roomId } = req.params as { roomId: string };
  const existing = store.getRoom(roomId);
  if (!existing) return reply.code(404).send({ error: 'Room not found' });
  for (const cam of existing.room.cameras) {
    await visionFetch(`/cameras/${encodeURIComponent(cam.id)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  }
  store.deleteRoom(roomId);
  return { deleted: roomId };
});

// ---------------- Floors (Multi-Room Blueprints) ----------------

app.get('/api/floors', async () => {
  return { floors: store.listFloors() };
});

app.get('/api/floors/:floorId', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const found = store.getFloor(floorId);
  if (!found) return reply.code(404).send({ error: 'Floor not found' });
  return found;
});

app.put('/api/floors/:floorId', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const parsed = FloorConfigSchema.safeParse({ ...(req.body as object), floorId });
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.flatten() });
  }
  const existing = store.getFloor(floorId);
  const existingCamRefs = new Map(existing?.floor.cameras.map((c) => [c.id, c.streamSecretRef]) ?? []);
  const sanitizedFloor: FloorConfig = {
    ...parsed.data,
    cameras: parsed.data.cameras.map((cam) => ({
      ...cam,
      streamSecretRef: existingCamRefs.get(cam.id) ?? `${floorId}:${cam.id}`,
    })),
  };
  const saved = store.saveFloor(sanitizedFloor);
  void syncFloorAudioConfig(saved.floor);
  return saved;
});

app.post('/api/floors/:floorId/rotate', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const body = z
    .object({ direction: z.enum(['cw', 'ccw']).default('cw') })
    .safeParse(req.body ?? {});
  if (!body.success) {
    return reply.code(400).send({ error: body.error.flatten() });
  }
  const existing = store.getFloor(floorId);
  if (!existing) {
    return reply.code(404).send({ error: 'Floor not found' });
  }
  const { floor: rotatedFloor, transform } = rotateFloorPlan90(existing.floor, body.data.direction);
  const saved = store.saveFloor(rotatedFloor);
  const calibrations = store
    .listCalibrations(floorId)
    .map((cal) => store.saveCalibration(rotateCalibrationExtrinsics90(cal, transform)));
  return { floor: saved.floor, version: saved.version, calibrations };
});

app.post('/api/floors/import', async (req, reply) => {
  const parsed = FloorConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.flatten() });
  }
  const existing = store.getFloor(parsed.data.floorId);
  const existingCamRefs = new Map(existing?.floor.cameras.map((c) => [c.id, c.streamSecretRef]) ?? []);
  const sanitizedFloor: FloorConfig = {
    ...parsed.data,
    cameras: parsed.data.cameras.map((cam) => ({
      ...cam,
      streamSecretRef: existingCamRefs.get(cam.id) ?? `${parsed.data.floorId}:${cam.id}`,
    })),
  };
  const saved = store.saveFloor(sanitizedFloor);
  await syncFloorToVision(saved.floor);
  return saved;
});

app.delete('/api/floors/:floorId', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const existing = store.getFloor(floorId);
  if (!existing) return reply.code(404).send({ error: 'Floor not found' });
  for (const cam of existing.floor.cameras) {
    await visionFetch(`/cameras/${encodeURIComponent(cam.id)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  }
  store.deleteFloor(floorId);
  return { deleted: floorId };
});

app.post('/api/floors/:floorId/cameras', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const existingFloor = store.getFloor(floorId);
  if (!existingFloor) return reply.code(404).send({ error: 'Floor not found' });

  const body = UpsertCameraBody.safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const prevCam = existingFloor.floor.cameras.find((c) => c.id === body.data.id);
  const targetSecretRef = prevCam?.streamSecretRef ?? `${floorId}:${body.data.id}`;
  if (body.data.streamUrl && body.data.streamUrl.trim() !== '') {
    store.setStreamSecret(targetSecretRef, body.data.streamUrl.trim());
  }

  const newCam: CameraConfig = {
    id: body.data.id,
    name: body.data.name,
    sourceType: body.data.sourceType,
    streamSecretRef: targetSecretRef,
    hasSecret:
      body.data.sourceType === 'simulated' ||
      Boolean(body.data.streamUrl?.trim()) ||
      Boolean(store.getStreamSecret(targetSecretRef)),
    calibrationId: prevCam?.calibrationId ?? null,
    audioTriggerEnabled: body.data.audioTriggerEnabled,
    speakerBeepEnabled: body.data.speakerBeepEnabled,
    enabled: body.data.enabled,
  };

  const nextFloor: FloorConfig = {
    ...existingFloor.floor,
    cameras: [
      ...existingFloor.floor.cameras.filter((c) => c.id !== newCam.id),
      newCam,
    ],
  };
  const saved = store.saveFloor(nextFloor);
  await syncCameraToVision(newCam);
  await syncFloorAudioConfig(saved.floor);
  return saved;
});

app.delete('/api/floors/:floorId/cameras/:cameraId', async (req, reply) => {
  const { floorId, cameraId } = req.params as { floorId: string; cameraId: string };
  const existingFloor = store.getFloor(floorId);
  if (!existingFloor) return reply.code(404).send({ error: 'Floor not found' });
  const target = existingFloor.floor.cameras.find((c) => c.id === cameraId);
  if (target) {
    store.deleteStreamSecret(target.streamSecretRef);
  }
  await visionFetch(`/cameras/${encodeURIComponent(cameraId)}`, { method: 'DELETE' }).catch(() => {});
  const saved = store.saveFloor({
    ...existingFloor.floor,
    cameras: existingFloor.floor.cameras.filter((c) => c.id !== cameraId),
  });
  return saved;
});

app.get('/api/floors/:floorId/audio/status', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const existingFloor = store.getFloor(floorId);
  if (!existingFloor) return reply.code(404).send({ error: 'Floor not found' });
  return floorRuntime.getFloorAudioSummary(floorId);
});

app.post('/api/floors/:floorId/audio/test-clap', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const existingFloor = store.getFloor(floorId);
  if (!existingFloor) return reply.code(404).send({ error: 'Floor not found' });
  const body = z
    .object({
      cameraId: SafeIdSchema.optional(),
      clapCount: z.number().int().min(2).max(5).optional(),
      snr: z.number().min(0.1).max(200).optional(),
    })
    .safeParse(req.body ?? {});
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const targetCamId = body.data.cameraId ?? existingFloor.floor.cameras[0]?.id;
  if (!targetCamId) return reply.code(400).send({ error: 'No camera on floor' });
  await floorRuntime.notifyManualClap(floorId, targetCamId, body.data.clapCount, body.data.snr ?? 10.0);
  return floorRuntime.getFloorAudioSummary(floorId);
});

app.post('/api/floors/:floorId/backdrop', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const existingFloor = store.getFloor(floorId);
  if (!existingFloor) return reply.code(404).send({ error: 'Floor not found' });

  const body = z
    .object({
      imageB64: z.string().min(10),
      imageWidthPx: z.number().int().positive(),
      imageHeightPx: z.number().int().positive(),
      metersPerPixel: z.number().positive().default(0.015),
      originM: z.tuple([z.number(), z.number()]).default([0, 0]),
      rotationDeg: z.number().default(0),
      opacity: z.number().min(0).max(1).default(0.45),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const match = body.data.imageB64.match(/^data:image\/(png|jpe?g|webp);base64,/i);
  const ext = match ? match[1].toLowerCase().replace('jpeg', 'jpg') : 'png';
  const rawB64 = body.data.imageB64.includes(',')
    ? body.data.imageB64.slice(body.data.imageB64.indexOf(',') + 1)
    : body.data.imageB64;
  const buf = Buffer.from(rawB64, 'base64');
  if (buf.length === 0 || buf.length > 14 * 1024 * 1024) {
    return reply.code(400).send({ error: 'Invalid or oversized backdrop image' });
  }

  if (existingFloor.floor.backdrop?.filename) {
    store.deleteBackdropFile(existingFloor.floor.backdrop.filename);
  }
  const filename = store.saveBackdropFile(floorId, ext, buf);
  const saved = store.saveFloor({
    ...existingFloor.floor,
    backdrop: {
      filename,
      imageWidthPx: body.data.imageWidthPx,
      imageHeightPx: body.data.imageHeightPx,
      metersPerPixel: body.data.metersPerPixel,
      originM: body.data.originM,
      rotationDeg: body.data.rotationDeg,
      opacity: body.data.opacity,
      visible: true,
    },
  });
  return saved;
});

app.get('/api/floors/:floorId/backdrop/:filename', async (req, reply) => {
  const { filename } = req.params as { floorId: string; filename: string };
  const buf = store.getBackdropFile(filename);
  if (!buf) return reply.code(404).send({ error: 'Backdrop image not found' });
  const ext = path.extname(filename).toLowerCase();
  const mime =
    ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/png';
  reply.header('content-type', mime);
  reply.header('cache-control', 'no-store');
  return reply.send(buf);
});

app.delete('/api/floors/:floorId/backdrop', async (req, reply) => {
  const { floorId } = req.params as { floorId: string };
  const existingFloor = store.getFloor(floorId);
  if (!existingFloor) return reply.code(404).send({ error: 'Floor not found' });
  if (existingFloor.floor.backdrop?.filename) {
    store.deleteBackdropFile(existingFloor.floor.backdrop.filename);
  }
  return store.saveFloor({ ...existingFloor.floor, backdrop: null });
});

// ---------------- Reusable Lens Profiles ----------------

app.get('/api/lens-profiles', async () => {
  return { profiles: store.listLensProfiles() };
});

app.get('/api/lens-profiles/:lensProfileId', async (req, reply) => {
  const { lensProfileId } = req.params as { lensProfileId: string };
  const profile = store.getLensProfile(lensProfileId);
  if (!profile) return reply.code(404).send({ error: 'Lens profile not found' });
  return { profile };
});

app.post('/api/lens-profiles/import', async (req, reply) => {
  try {
    const lp = parseLensProfileImport(req.body);
    store.saveLensProfile(lp);
    return { profile: lp };
  } catch (err) {
    return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/lens-profiles', async (req, reply) => {
  const body = z
    .object({
      name: z.string().min(1).max(80),
      calibrationId: SafeIdSchema.optional(),
      lensProfileId: SafeIdSchema.optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  if (!body.data.calibrationId) {
    return reply.code(400).send({ error: 'calibrationId is required to save a lens profile' });
  }
  const cal = store.getCalibration(body.data.calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration profile not found' });

  const now = new Date().toISOString();
  const lpId =
    body.data.lensProfileId ?? `lens-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  const lp: LensProfile = LensProfileSchema.parse({
    lensProfileId: lpId,
    name: body.data.name.trim(),
    imageWidth: cal.imageWidth,
    imageHeight: cal.imageHeight,
    cameraMatrix: cal.cameraMatrix,
    distCoeffs: cal.distCoeffs,
    distortionModel: cal.distortionModel,
    intrinsicsRmsErrorPx: cal.intrinsicsRmsErrorPx,
    intrinsicsSampleCount: cal.intrinsicsSampleCount,
    boardSpec: cal.boardSpec,
    createdAt: now,
    updatedAt: now,
  });
  store.saveLensProfile(lp);
  store.saveCalibration({ ...cal, lensProfileId: lpId, updatedAt: now });
  return { profile: lp };
});

app.delete('/api/lens-profiles/:lensProfileId', async (req, reply) => {
  const { lensProfileId } = req.params as { lensProfileId: string };
  const deleted = store.deleteLensProfile(lensProfileId);
  if (!deleted) return reply.code(404).send({ error: 'Lens profile not found' });
  return { deleted: lensProfileId };
});

// ---------------- Cameras & Feed ----------------

const UpsertCameraBody = z.object({
  id: SafeIdSchema,
  name: z.string().min(1),
  sourceType: z.enum(['rtsp', 'simulated', 'webcam']),
  streamUrl: z.string().optional(),
  audioTriggerEnabled: z.boolean().default(true),
  speakerBeepEnabled: z.boolean().default(true),
  enabled: z.boolean().default(true),
});

app.post('/api/rooms/:roomId/cameras', async (req, reply) => {
  const { roomId } = req.params as { roomId: string };
  const existingRoom = store.getRoom(roomId);
  if (!existingRoom) return reply.code(404).send({ error: 'Room not found' });

  const body = UpsertCameraBody.safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const prevCam = existingRoom.room.cameras.find((c) => c.id === body.data.id);
  const targetSecretRef = prevCam?.streamSecretRef ?? `${roomId}:${body.data.id}`;
  if (body.data.streamUrl && body.data.streamUrl.trim() !== '') {
    store.setStreamSecret(targetSecretRef, body.data.streamUrl.trim());
  }

  const newCam: CameraConfig = {
    id: body.data.id,
    name: body.data.name,
    sourceType: body.data.sourceType,
    streamSecretRef: targetSecretRef,
    hasSecret:
      body.data.sourceType === 'simulated' ||
      Boolean(body.data.streamUrl?.trim()) ||
      Boolean(store.getStreamSecret(targetSecretRef)),
    calibrationId: prevCam?.calibrationId ?? null,
    audioTriggerEnabled: body.data.audioTriggerEnabled,
    speakerBeepEnabled: body.data.speakerBeepEnabled,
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
  await syncRoomAudioConfig(saved.room);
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
    const floor = store.getFloor(body.data.roomId);
    const floorCam = floor?.floor.cameras.find((c) => c.id === body.data.cameraId);
    if (floorCam) {
      streamUrl = store.getStreamSecret(floorCam.streamSecretRef);
    } else {
      const room = store.getRoom(body.data.roomId);
      const cam = room?.room.cameras.find((c) => c.id === body.data.cameraId);
      if (cam) {
        streamUrl = store.getStreamSecret(cam.streamSecretRef);
      }
    }
  }

  const res = await visionFetch('/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      sourceType: body.data.sourceType,
      streamUrl,
    }),
  });
  return reply.code(res.status).send(await safeParseJson(res));
});

app.post('/api/cameras/:cameraId/sim-mode', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const res = await visionFetch(`/cameras/${encodeURIComponent(cameraId)}/sim-mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify(req.body ?? {}),
  });
  return reply.code(res.status).send(await safeParseJson(res));
});

app.get('/api/cameras/:cameraId/audio/status', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const res = await visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/status`, {
    signal: AbortSignal.timeout(3000),
  });
  return reply.code(res.status).send(await safeParseJson(res));
});

app.post('/api/cameras/:cameraId/audio/test-clap', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const body = z
    .object({ clapCount: z.number().int().min(2).max(5).optional() })
    .safeParse(req.body ?? {});
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const res = await visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/test-clap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(3000),
    body: JSON.stringify(body.data),
  });
  return reply.code(res.status).send(await safeParseJson(res));
});

app.post('/api/cameras/:cameraId/speaker/beep', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const body = z
    .object({
      cue: z.enum(['wake', 'confirm', 'timeout']).default('wake'),
      preset: BeepSoundPresetSchema.default('classic'),
      asyncPlay: z.boolean().default(false),
    })
    .safeParse(req.body ?? {});
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const endpoint = `/cameras/${encodeURIComponent(cameraId)}/speaker/beep`;
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify(body.data),
  };
  let res = await visionFetch(endpoint, init);
  if (res.status === 404 && (await ensureCameraSynced(cameraId))) {
    res = await visionFetch(endpoint, { ...init, signal: AbortSignal.timeout(8000) });
  }
  return reply.code(res.status).send(await safeParseJson(res));
});

app.get('/api/cameras/:cameraId/frame.jpg', async (req, reply) => {
  const { cameraId } = req.params as { cameraId: string };
  const qs = new URLSearchParams(req.query as Record<string, string>).toString();
  const url = `/cameras/${encodeURIComponent(cameraId)}/frame.jpg${qs ? `?${qs}` : ''}`;
  let res = await visionFetch(url, { signal: AbortSignal.timeout(8000) });
  if (res.status === 404 && (await ensureCameraSynced(cameraId))) {
    res = await visionFetch(url, { signal: AbortSignal.timeout(8000) });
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
  const ac = new AbortController();
  let nodeStream: Readable | null = null;
  // Listen on reply.raw (response socket), NOT req.raw — in Node 16+, req.raw emits 'close'
  // immediately after GET headers are parsed, which would abort the stream before sending bytes.
  reply.raw.on('close', () => {
    ac.abort();
    nodeStream?.destroy();
  });

  let res = await visionFetch(url, { signal: ac.signal });
  if (res.status === 404 && (await ensureCameraSynced(cameraId))) {
    res = await visionFetch(url, { signal: ac.signal });
  }
  if (!res.ok || !res.body) return reply.code(res.status).send('Stream unavailable');
  reply.header('content-type', res.headers.get('content-type') || 'multipart/x-mixed-replace; boundary=frame');
  reply.header('cache-control', 'no-store');
  reply.header('x-accel-buffering', 'no');
  nodeStream = Readable.fromWeb(res.body as unknown as import('stream/web').ReadableStream);
  return reply.send(nodeStream);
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
    signal: AbortSignal.timeout(15000),
    body: bodyStr,
  });
  if (res.status === 404 && payload?.cameraId && (await ensureCameraSynced(payload.cameraId))) {
    res = await visionFetch('/calibration/intrinsics/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: bodyStr,
    });
  }
  const parsed = await safeParseJson(res);
  if (res.ok && parsed.detected && payload?.cameraId) {
    const found = findCameraAcrossAll(payload.cameraId);
    const calId = payload.calibrationId || found?.cam.calibrationId || `cal-${payload.cameraId}`;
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
});

const IntrinsicsSampleInputSchema = z.object({
  id: z.string().optional(),
  cornerCount: z.number().int().nonnegative().optional(),
  totalCorners: z.number().int().nonnegative().optional(),
  corners2d: z.array(z.array(z.number()).length(2)),
  cornerIds: z.array(z.number().int().nonnegative()),
  imageWidth: z.number().int().positive().optional(),
  imageHeight: z.number().int().positive().optional(),
  coverageBbox: z.array(z.number()).nullable().optional(),
  imageFile: z.string().optional(),
  previewJpegB64: z.string().optional(),
});

app.post('/api/calibration/intrinsics/solve', async (req, reply) => {
  const body = z
    .object({
      roomId: SafeIdSchema.optional(),
      floorId: SafeIdSchema.optional(),
      cameraId: SafeIdSchema,
      boardSpec: CharucoBoardSpecSchema,
      imageWidth: z.number().int().positive(),
      imageHeight: z.number().int().positive(),
      samples: z.array(IntrinsicsSampleInputSchema).min(3),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const targetId = body.data.floorId ?? body.data.roomId;
  if (!targetId) return reply.code(400).send({ error: 'floorId or roomId is required' });

  const visionSamples = body.data.samples.map((s) => ({
    corners2d: s.corners2d,
    cornerIds: s.cornerIds,
  }));

  const res = await visionFetch('/calibration/intrinsics/solve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      boardSpec: body.data.boardSpec,
      imageWidth: body.data.imageWidth,
      imageHeight: body.data.imageHeight,
      samples: visionSamples,
    }),
  });
  const data = await safeParseJson(res);
  if (!res.ok) return reply.code(res.status).send(data);

  const floorEntry = store.getFloor(targetId);
  const roomEntry = floorEntry ? null : store.getRoom(targetId);
  const cam =
    floorEntry?.floor.cameras.find((c) => c.id === body.data.cameraId) ??
    roomEntry?.room.cameras.find((c) => c.id === body.data.cameraId);
  const existingCal = cam?.calibrationId ? store.getCalibration(cam.calibrationId) : null;
  const now = new Date().toISOString();
  const calId = existingCal?.calibrationId ?? `cal-${body.data.cameraId}`;
  const hadExtrinsics = Boolean(existingCal?.extrinsics);
  const resolutionChanged =
    Boolean(existingCal) &&
    (existingCal!.imageWidth !== data.imageWidth || existingCal!.imageHeight !== data.imageHeight);

  const profile: CalibrationProfile = CalibrationProfileSchema.parse({
    calibrationId: calId,
    cameraId: body.data.cameraId,
    roomId: targetId,
    lensProfileId: existingCal?.lensProfileId ?? null,
    version: (existingCal?.version ?? 0) + 1,
    imageWidth: data.imageWidth,
    imageHeight: data.imageHeight,
    cameraMatrix: data.cameraMatrix,
    distCoeffs: data.distCoeffs,
    distortionModel: 'plumb_bob',
    intrinsicsRmsErrorPx: data.rmsErrorPx,
    intrinsicsSampleCount: data.sampleCount,
    boardSpec: body.data.boardSpec,
    extrinsics: resolutionChanged ? null : (existingCal?.extrinsics ?? null),
    stale: hadExtrinsics,
    staleReason: hadExtrinsics
      ? 'Lens intrinsics updated — re-run Step 2 (Locate Camera) to align extrinsics.'
      : null,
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
    body.data.samples.map((s, idx) => ({
      id: s.id || `sample-${idx}`,
      cornerCount: s.cornerCount ?? s.cornerIds.length,
      totalCorners: s.totalCorners ?? totalCorners,
      corners2d: s.corners2d,
      cornerIds: s.cornerIds,
      imageWidth: s.imageWidth ?? body.data.imageWidth,
      imageHeight: s.imageHeight ?? body.data.imageHeight,
      coverageBbox: s.coverageBbox ?? null,
      rmsErrorPx: errByIdx.get(idx) ?? null,
      imageFile: s.imageFile,
      previewJpegB64: s.previewJpegB64,
    })),
  );

  if (floorEntry && cam) {
    store.saveFloor({
      ...floorEntry.floor,
      cameras: floorEntry.floor.cameras.map((c) =>
        c.id === cam.id ? { ...c, calibrationId: calId } : c,
      ),
    });
  } else if (roomEntry && cam) {
    store.saveRoom({
      ...roomEntry.room,
      cameras: roomEntry.room.cameras.map((c) =>
        c.id === cam.id ? { ...c, calibrationId: calId } : c,
      ),
    });
  }

  return { profile, perSampleErrors: data.perSampleErrors };
});

app.post('/api/calibration/intrinsics/apply-lens-profile', async (req, reply) => {
  const body = z
    .object({
      floorId: SafeIdSchema,
      cameraId: SafeIdSchema,
      lensProfileId: SafeIdSchema,
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const floorEntry = store.getFloor(body.data.floorId);
  if (!floorEntry) return reply.code(404).send({ error: 'Floor not found' });
  const cam = floorEntry.floor.cameras.find((c) => c.id === body.data.cameraId);
  if (!cam) return reply.code(404).send({ error: 'Camera not found on floor' });

  const lp = store.getLensProfile(body.data.lensProfileId);
  if (!lp) return reply.code(404).send({ error: 'Lens profile not found' });

  const existingCal = cam.calibrationId ? store.getCalibration(cam.calibrationId) : null;
  const calId = existingCal?.calibrationId ?? `cal-${body.data.cameraId}`;
  const now = new Date().toISOString();
  const hadExtrinsics = Boolean(existingCal?.extrinsics);
  const resolutionChanged =
    Boolean(existingCal) &&
    (existingCal!.imageWidth !== lp.imageWidth || existingCal!.imageHeight !== lp.imageHeight);

  const profile: CalibrationProfile = CalibrationProfileSchema.parse({
    calibrationId: calId,
    cameraId: body.data.cameraId,
    roomId: body.data.floorId,
    lensProfileId: lp.lensProfileId,
    version: (existingCal?.version ?? 0) + 1,
    imageWidth: lp.imageWidth,
    imageHeight: lp.imageHeight,
    cameraMatrix: lp.cameraMatrix,
    distCoeffs: lp.distCoeffs,
    distortionModel: lp.distortionModel,
    intrinsicsRmsErrorPx: lp.intrinsicsRmsErrorPx,
    intrinsicsSampleCount: lp.intrinsicsSampleCount,
    boardSpec: lp.boardSpec,
    extrinsics: resolutionChanged ? null : (existingCal?.extrinsics ?? null),
    stale: hadExtrinsics,
    staleReason: hadExtrinsics
      ? 'Lens profile applied — re-run Step 2 (Locate Camera) to confirm alignment.'
      : null,
    createdAt: existingCal?.createdAt ?? now,
    updatedAt: now,
  });

  store.saveCalibration(profile);
  store.saveFloor({
    ...floorEntry.floor,
    cameras: floorEntry.floor.cameras.map((c) =>
      c.id === cam.id ? { ...c, calibrationId: calId } : c,
    ),
  });

  return { profile };
});

app.post('/api/calibration/extrinsics/solve-wall-board', async (req, reply) => {
  const body = z
    .object({
      floorId: SafeIdSchema,
      cameraId: SafeIdSchema,
      calibrationId: SafeIdSchema,
      wallRef: WallSegmentCalibrationRefSchema,
      boardSpec: CharucoBoardSpecSchema.optional(),
      imageB64: z.string().optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const floorEntry = store.getFloor(body.data.floorId);
  if (!floorEntry) return reply.code(404).send({ error: 'Floor not found' });
  const wall = floorEntry.floor.walls.find((w) => w.id === body.data.wallRef.wallId);
  if (!wall) return reply.code(404).send({ error: 'Wall segment not found on floor' });

  const cal = store.getCalibration(body.data.calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration profile not found (apply or solve lens first)' });
  if (cal.roomId !== body.data.floorId || cal.cameraId !== body.data.cameraId) {
    return reply.code(400).send({ error: 'Calibration profile does not match floor/camera' });
  }

  const spec = body.data.boardSpec ?? cal.boardSpec;
  const geom = computeWallSegmentBoardGeometry(
    wall,
    floorEntry.floor.defaultCeilingHeightM,
    body.data.wallRef,
    spec,
  );
  const bounds = computeFloorBounds(
    floorEntry.floor.walls,
    floorEntry.floor.rooms,
    floorEntry.floor.lights,
    floorEntry.floor.defaultCeilingHeightM,
  );
  const wireframeEdges = computeFloorWireframeEdges(
    floorEntry.floor.walls,
    floorEntry.floor.defaultCeilingHeightM,
  );

  const payloadStr = JSON.stringify({
    cameraId: body.data.cameraId,
    boardSpec: spec,
    cameraMatrix: cal.cameraMatrix,
    distCoeffs: cal.distCoeffs,
    boardTopLeftRoom: geom.topLeft,
    rightDirRoom: geom.rightDir,
    upDirRoom: geom.upDir,
    roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
    floorBounds: [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, bounds.maxH],
    wireframeEdges,
    imageB64: body.data.imageB64,
  });

  let res = await visionFetch('/calibration/extrinsics/solve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: payloadStr,
  });
  if (res.status === 404 && (await ensureCameraSynced(body.data.cameraId))) {
    res = await visionFetch('/calibration/extrinsics/solve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: payloadStr,
    });
  }
  const data = await safeParseJson(res);
  if (!res.ok) return reply.code(res.status).send(data);

  const now = new Date().toISOString();
  const updated = store.saveCalibration({
    ...cal,
    version: cal.version + 1,
    boardSpec: spec,
    extrinsics: {
      wallRef: body.data.wallRef,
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
    wallId: body.data.wallRef.wallId,
    flipSide: body.data.wallRef.flipSide,
  });

  return { profile: updated, previewJpegB64: data.previewJpegB64, cornerCount: data.cornerCount };
});

app.post('/api/calibration/extrinsics/solve-wall-points', async (req, reply) => {
  const body = z
    .object({
      floorId: SafeIdSchema,
      cameraId: SafeIdSchema,
      calibrationId: SafeIdSchema,
      wallId: SafeIdSchema,
      flipSide: z.boolean().default(false),
      /** Four 2D pixel points [Top-Left, Top-Right, Bottom-Right, Bottom-Left] on the full-res frame. */
      imagePoints2d: z.array(z.tuple([z.number(), z.number()])).length(4),
      insets: WallCornerInsetsSchema.optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const floorEntry = store.getFloor(body.data.floorId);
  if (!floorEntry) return reply.code(404).send({ error: 'Floor not found' });
  const wall = floorEntry.floor.walls.find((w) => w.id === body.data.wallId);
  if (!wall) return reply.code(404).send({ error: 'Wall segment not found on floor' });

  const cal = store.getCalibration(body.data.calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration profile not found (apply or solve lens first)' });
  if (cal.roomId !== body.data.floorId || cal.cameraId !== body.data.cameraId) {
    return reply.code(400).send({ error: 'Calibration profile does not match floor/camera' });
  }

  let objectPoints3d: [number, number, number][];
  try {
    objectPoints3d = getWallSegmentCorners3d(
      wall,
      floorEntry.floor.defaultCeilingHeightM,
      body.data.flipSide,
      body.data.insets,
    );
  } catch (err) {
    return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
  }
  const basis = computeWallSegmentBasis(
    wall,
    floorEntry.floor.defaultCeilingHeightM,
    body.data.flipSide,
  );
  const wallCenter: [number, number, number] = [
    (objectPoints3d[0][0] + objectPoints3d[2][0]) / 2,
    (objectPoints3d[0][1] + objectPoints3d[2][1]) / 2,
    (objectPoints3d[0][2] + objectPoints3d[2][2]) / 2,
  ];
  const bounds = computeFloorBounds(
    floorEntry.floor.walls,
    floorEntry.floor.rooms,
    floorEntry.floor.lights,
    floorEntry.floor.defaultCeilingHeightM,
  );
  const wireframeEdges = computeFloorWireframeEdges(
    floorEntry.floor.walls,
    floorEntry.floor.defaultCeilingHeightM,
  );

  const payloadStr = JSON.stringify({
    cameraId: body.data.cameraId,
    cameraMatrix: cal.cameraMatrix,
    distCoeffs: cal.distCoeffs,
    imagePoints2d: body.data.imagePoints2d,
    objectPoints3d,
    roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
    floorBounds: [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, bounds.maxH],
    wireframeEdges,
    wallCenter,
    wallNormal: basis.normalIntoRoom,
  });

  let res = await visionFetch('/calibration/extrinsics/solve-points', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: payloadStr,
  });
  if (res.status === 404 && (await ensureCameraSynced(body.data.cameraId))) {
    res = await visionFetch('/calibration/extrinsics/solve-points', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: payloadStr,
    });
  }

  const data = await safeParseJson(res);
  if (!res.ok) return reply.code(res.status).send(data);

  const now = new Date().toISOString();
  const updated = store.saveCalibration({
    ...cal,
    version: cal.version + 1,
    extrinsics: {
      wallRef: {
        wallId: body.data.wallId,
        flipSide: body.data.flipSide,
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
    wallId: body.data.wallId,
    flipSide: body.data.flipSide,
    wallQuad: normalizedQuad,
    wallInsets: body.data.insets ?? { leftM: 0, rightM: 0, topM: 0, bottomM: 0 },
  });

  return { profile: updated, previewJpegB64: data.previewJpegB64, cornerCount: 4 };
});

app.post('/api/calibration/extrinsics/solve-custom-points', async (req, reply) => {
  const body = z
    .object({
      floorId: SafeIdSchema,
      cameraId: SafeIdSchema,
      calibrationId: SafeIdSchema,
      correspondences: z
        .array(
          z.object({
            id: z.string().min(1).max(64),
            label: z.string().min(1).max(80),
            point3d: z.tuple([z.number(), z.number(), z.number()]),
            imagePoint2d: z.tuple([z.number(), z.number()]),
          }),
        )
        .min(4)
        .max(20),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });

  const floorEntry = store.getFloor(body.data.floorId);
  if (!floorEntry) return reply.code(404).send({ error: 'Floor not found' });

  const cal = store.getCalibration(body.data.calibrationId);
  if (!cal) return reply.code(404).send({ error: 'Calibration profile not found (apply or solve lens first)' });
  if (cal.roomId !== body.data.floorId || cal.cameraId !== body.data.cameraId) {
    return reply.code(400).send({ error: 'Calibration profile does not match floor/camera' });
  }

  const bounds = computeFloorBounds(
    floorEntry.floor.walls,
    floorEntry.floor.rooms,
    floorEntry.floor.lights,
    floorEntry.floor.defaultCeilingHeightM,
  );
  const wireframeEdges = computeFloorWireframeEdges(
    floorEntry.floor.walls,
    floorEntry.floor.defaultCeilingHeightM,
  );

  const payloadStr = JSON.stringify({
    cameraId: body.data.cameraId,
    cameraMatrix: cal.cameraMatrix,
    distCoeffs: cal.distCoeffs,
    imagePoints2d: body.data.correspondences.map((c) => c.imagePoint2d),
    objectPoints3d: body.data.correspondences.map((c) => c.point3d),
    roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
    floorBounds: [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, bounds.maxH],
    wireframeEdges,
  });

  let res = await visionFetch('/calibration/extrinsics/solve-points', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: payloadStr,
  });
  if (res.status === 404 && (await ensureCameraSynced(body.data.cameraId))) {
    res = await visionFetch('/calibration/extrinsics/solve-points', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: payloadStr,
    });
  }

  const data = await safeParseJson(res);
  if (!res.ok) return reply.code(res.status).send(data);

  const now = new Date().toISOString();
  const updated = store.saveCalibration({
    ...cal,
    version: cal.version + 1,
    extrinsics: {
      ...(cal.extrinsics?.wallRef ? { wallRef: cal.extrinsics.wallRef } : {}),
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
  store.saveExtrinsicsAssets(cal.calibrationId, {
    previewJpegB64: typeof data.previewJpegB64 === 'string' ? data.previewJpegB64 : undefined,
    rawSnapshotJpegB64:
      typeof data.rawSnapshotJpegB64 === 'string' ? data.rawSnapshotJpegB64 : undefined,
    method: 'landmarks',
    landmarks: body.data.correspondences.map((c) => ({
      id: c.id,
      label: c.label,
      point3d: c.point3d,
      imageNorm2d: [
        Math.max(0, Math.min(1, Number((c.imagePoint2d[0] / fullW).toFixed(5)))),
        Math.max(0, Math.min(1, Number((c.imagePoint2d[1] / fullH).toFixed(5)))),
      ],
    })),
  });

  return {
    profile: updated,
    previewJpegB64: data.previewJpegB64,
    pointCount: body.data.correspondences.length,
  };
});

app.post('/api/calibration/extrinsics/solve', async (req, reply) => {
  const body = z
    .object({
      roomId: SafeIdSchema,
      cameraId: SafeIdSchema,
      calibrationId: SafeIdSchema,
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
  if (cal.roomId !== body.data.roomId || cal.cameraId !== body.data.cameraId) {
    return reply.code(400).send({ error: 'Calibration profile does not match room/camera' });
  }

  const spec = body.data.boardSpec ?? cal.boardSpec;
  const geom = computeWallBoardGeometry(roomEntry.room.dimensions, body.data.wallPlacement, spec);

  const payloadStr = JSON.stringify({
    cameraId: body.data.cameraId,
    boardSpec: spec,
    cameraMatrix: cal.cameraMatrix,
    distCoeffs: cal.distCoeffs,
    boardTopLeftRoom: geom.topLeft,
    rightDirRoom: geom.rightDir,
    upDirRoom: geom.upDir,
    roomDimensions: roomEntry.room.dimensions,
    imageB64: body.data.imageB64,
  });

  let res = await visionFetch('/calibration/extrinsics/solve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: payloadStr,
  });
  if (res.status === 404 && (await ensureCameraSynced(body.data.cameraId))) {
    res = await visionFetch('/calibration/extrinsics/solve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: payloadStr,
    });
  }
  const data = await safeParseJson(res);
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
      roomId: SafeIdSchema,
      cameraId: SafeIdSchema,
      calibrationId: SafeIdSchema,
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
  if (cal.roomId !== body.data.roomId || cal.cameraId !== body.data.cameraId) {
    return reply.code(400).send({ error: 'Calibration profile does not match room/camera' });
  }

  const objectPoints3d = getWallCornersRoom(roomEntry.room.dimensions, body.data.wall);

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
    signal: AbortSignal.timeout(15000),
    body: payloadStr,
  });
  if (res.status === 404 && (await ensureCameraSynced(body.data.cameraId))) {
    res = await visionFetch('/calibration/extrinsics/solve-points', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: payloadStr,
    });
  }

  const data = await safeParseJson(res);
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
  const parsedBody = z.object({ reason: z.string().min(1).max(200).optional() }).safeParse(req.body ?? {});
  const reason = parsedBody.success ? (parsedBody.data.reason ?? 'Marked stale by user') : 'Marked stale by user';
  return store.saveCalibration({
    ...cal,
    stale: true,
    staleReason: reason,
    updatedAt: new Date().toISOString(),
  });
});

// ---------------- Home Assistant & Replays ----------------

async function triggerHomeAssistantToggle(
  target: { roomId?: string; floorId?: string; dryRun: boolean },
  entityId: string,
  actionMode: 'toggle' | 'turn_on' | 'turn_off' = 'toggle',
  forceLive = false,
): Promise<HaActionEvent> {
  const scopeId = target.floorId ?? target.roomId ?? 'default';
  const ha = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  const domain = entityId.includes('.') ? entityId.split('.')[0] : 'light';
  const serviceDomain =
    domain === 'light' || domain === 'switch' || domain === 'fan' || domain === 'input_boolean'
      ? domain
      : 'homeassistant';

  const effectiveDryRun = FORCE_HA_DRY_RUN || (!forceLive && target.dryRun);
  if (effectiveDryRun || !ha.baseUrl || !ha.token) {
    return store.recordHaEvent({
      roomId: scopeId,
      entityId,
      action: `${serviceDomain}.${actionMode}`,
      dryRun: true,
      status: 'simulated',
      detail: FORCE_HA_DRY_RUN
        ? 'Global HA_DRY_RUN=true environment override active'
        : !forceLive && target.dryRun
          ? 'Safe Test Mode (Dry-Run) enabled'
          : 'Home Assistant URL or token not configured',
    });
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
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ entity_id: entityId }),
    });
    return store.recordHaEvent({
      roomId: scopeId,
      entityId,
      action: `${serviceDomain}.${serviceAction}`,
      dryRun: false,
      status: res.ok ? 'sent' : `http_${res.status}`,
      detail: res.ok ? `Sent ${serviceDomain}.${serviceAction} via Home Assistant` : await res.text(),
    });
  } catch (err) {
    return store.recordHaEvent({
      roomId: scopeId,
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

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(body.data.baseUrl);
  } catch {
    return reply.code(400).send({ error: 'Invalid Home Assistant URL' });
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return reply.code(400).send({ error: 'Home Assistant URL must use http:// or https://' });
  }

  // Prevent reusing a stored token against a newly changed host/origin
  const prevHa = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  const newOrigin = parsedUrl.origin;
  let prevOrigin = '';
  if (prevHa.baseUrl) {
    try {
      prevOrigin = new URL(prevHa.baseUrl).origin;
    } catch {
      prevOrigin = '';
    }
  }
  const hasNewToken = Boolean(body.data.token && body.data.token.trim() !== '');
  if (prevOrigin && prevOrigin !== newOrigin && !hasNewToken) {
    return reply.code(400).send({
      error: 'Changing the Home Assistant URL requires re-entering the Long-Lived Access Token.',
    });
  }

  store.setHaConfig(body.data.baseUrl, body.data.token);
  const ha = store.getHaConfig(HA_BASE_URL, HA_TOKEN);
  if (!ha.token) {
    return { baseUrl: ha.baseUrl, hasToken: false, connected: false, detail: 'No token saved yet' };
  }

  try {
    const res = await fetch(`${ha.baseUrl}/api/`, {
      headers: { Authorization: `Bearer ${ha.token}` },
      signal: AbortSignal.timeout(5000),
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
      signal: AbortSignal.timeout(5000),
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
      roomId: SafeIdSchema.optional(),
      floorId: SafeIdSchema.optional(),
      entityId: z.string().min(1),
      action: z.enum(['toggle', 'turn_on', 'turn_off']).optional(),
      forceLive: z.boolean().optional(),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const targetId = body.data.floorId ?? body.data.roomId;
  if (!targetId) return reply.code(400).send({ error: 'floorId or roomId is required' });
  const floor = store.getFloor(targetId);
  const room = floor ? null : store.getRoom(targetId);
  if (!floor && !room) return reply.code(404).send({ error: 'Floor or room not found' });
  const event = await triggerHomeAssistantToggle(
    floor ? floor.floor : room!.room,
    body.data.entityId,
    body.data.action ?? 'toggle',
    Boolean(body.data.forceLive),
  );
  return { event, events: store.listHaEvents(10) };
});

app.get('/api/replays', async () => {
  return { replays: store.listReplays() };
});

app.post('/api/replays', async (req, reply) => {
  const body = z
    .object({
      roomId: SafeIdSchema,
      cameraId: SafeIdSchema,
      frames: z.array(z.any()).min(1).max(3000),
    })
    .safeParse(req.body);
  if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
  const sessionId = `rec-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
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

const activeWsCleanups = new Set<() => void>();

app.get('/ws/telemetry', { websocket: true }, (socket, req) => {
  const url = new URL(req.url, 'http://localhost');
  const initialFloorId = url.searchParams.get('floorId') ?? url.searchParams.get('roomId') ?? 'main-floor';
  const initialCamId = url.searchParams.get('cameraId') ?? 'cam-sim-1';
  const initialInference = url.searchParams.get('inference') !== '0';
  const initialClapGated = url.searchParams.get('clapGated') === '1';

  const subId = floorRuntime.addSubscriber(socket, {
    floorId: initialFloorId,
    selectedCameraId: initialCamId,
    inferenceEnabled: initialInference,
    clapGated: initialClapGated,
  });

  const cleanup = () => {
    floorRuntime.removeSubscriber(subId);
    activeWsCleanups.delete(cleanup);
  };
  activeWsCleanups.add(cleanup);

  socket.on('close', cleanup);
  socket.on('error', cleanup);

  socket.on('message', (raw: Buffer) => {
    try {
      const parsed = z
        .object({
          floorId: SafeIdSchema.optional(),
          roomId: SafeIdSchema.optional(),
          cameraId: SafeIdSchema.optional(),
          inferenceEnabled: z.boolean().optional(),
          clapGated: z.boolean().optional(),
        })
        .safeParse(JSON.parse(raw.toString('utf8')));
      if (!parsed.success) return;
      const msg = parsed.data;
      floorRuntime.updateSubscriber(subId, {
        floorId: msg.floorId ?? msg.roomId,
        selectedCameraId: msg.cameraId,
        inferenceEnabled: msg.inferenceEnabled,
        clapGated: msg.clapGated,
      });
    } catch {
      // Ignore malformed client control messages
    }
  });
});

// ---------------- Static Web UI (Single-Container / HA Add-on Mode) ----------------

const WEB_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const resolvedWebDist = path.resolve(WEB_DIST_DIR);
const webIndexPath = path.join(resolvedWebDist, 'index.html');
if (fs.existsSync(webIndexPath)) {
  app.get('/*', async (req, reply) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath.startsWith('/api/') || reqPath.startsWith('/ws/')) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const cleanRel = reqPath.replace(/^\/+/, '');
    const candidate = cleanRel ? path.resolve(resolvedWebDist, cleanRel) : webIndexPath;
    if (
      candidate.startsWith(resolvedWebDist + path.sep) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      const ext = path.extname(candidate).toLowerCase();
      reply.header('content-type', WEB_MIME_TYPES[ext] ?? 'application/octet-stream');
      return reply.send(fs.readFileSync(candidate));
    }
    reply.header('content-type', 'text/html; charset=utf-8');
    return reply.send(fs.readFileSync(webIndexPath));
  });
}

const shutdown = async () => {
  floorRuntime.stop();
  for (const fn of activeWsCleanups) fn();
  try {
    await app.close();
  } catch {
    // ignore
  }
  try {
    store.db.close();
  } catch {
    // ignore
  }
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

await app.listen({ port: PORT, host: HOST });
console.log(`SmartLytze API listening on http://${HOST}:${PORT}`);
void syncAllCameras().then(() => {
  floorRuntime.start();
});
