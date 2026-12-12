import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CalibrationProfileSchema,
  CharucoBoardSpecSchema,
  FloorConfigSchema,
  LensProfileSchema,
  RoomConfigSchema,
  SafeIdSchema,
  createSampleMainFloor,
  type CalibrationProfile,
  type FloorConfig,
  type LensProfile,
  type RoomConfig,
  type TelemetryFrame,
} from '@smartlytze/contracts';

export interface HaActionEvent {
  id: number;
  roomId: string;
  entityId: string;
  action: string;
  dryRun: boolean;
  status: string;
  detail: string;
  createdAt: string;
}

export interface ReplaySummary {
  sessionId: string;
  roomId: string;
  cameraId: string;
  frameCount: number;
  createdAt: string;
}

export interface SavedIntrinsicsSample {
  id: string;
  cornerCount: number;
  totalCorners: number;
  corners2d: number[][];
  cornerIds: number[];
  imageWidth: number;
  imageHeight: number;
  coverageBbox: number[] | null;
  rmsErrorPx?: number | null;
  imageFile: string;
}

export interface SavedLandmarkCorrespondence {
  id: string;
  label: string;
  point3d: [number, number, number];
  imageNorm2d: [number, number];
}

export interface SavedExtrinsicsMeta {
  method: 'corners' | 'landmarks' | 'board';
  wall?: 'north_ymax' | 'south_y0' | 'west_x0' | 'east_xmax';
  wallId?: string;
  flipSide?: boolean;
  wallQuad?: Array<[number, number]>;
  wallInsets?: {
    leftM: number;
    rightM: number;
    topM: number;
    bottomM: number;
  };
  landmarks?: SavedLandmarkCorrespondence[];
  updatedAt: string;
}

export interface CalibrationAssets {
  calibrationId: string;
  samples: Array<SavedIntrinsicsSample & { previewUrl: string | null }>;
  extrinsicsPreviewUrl: string | null;
  wallSnapshotUrl: string | null;
  extrinsicsMeta: SavedExtrinsicsMeta | null;
}

interface StructuredSecrets {
  streams: Record<string, string>;
  ha: {
    baseUrl?: string;
    token?: string;
  };
}

export function parseLensProfileImport(
  raw: unknown,
  opts?: { fallbackId?: string; fallbackName?: string },
): LensProfile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Lens profile JSON must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const matrix = obj.cameraMatrix;
  if (
    !Array.isArray(matrix) ||
    matrix.length !== 3 ||
    !matrix.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 3 &&
        row.every((v) => typeof v === 'number' && Number.isFinite(v)),
    )
  ) {
    throw new Error('cameraMatrix must be a finite 3x3 matrix');
  }
  if (matrix[0][0] <= 0 || matrix[1][1] <= 0) {
    throw new Error('cameraMatrix focal lengths (fx, fy) must be positive');
  }
  const dist = obj.distCoeffs;
  if (!Array.isArray(dist) || !dist.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new Error('distCoeffs must be an array of finite numbers');
  }

  const now = new Date().toISOString();
  const parsedId = SafeIdSchema.safeParse(obj.lensProfileId);
  const lensProfileId = parsedId.success
    ? parsedId.data
    : (opts?.fallbackId ?? `lens-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);

  const parsedBoard = CharucoBoardSpecSchema.safeParse(obj.boardSpec);
  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0
      ? obj.name.trim().slice(0, 80)
      : (opts?.fallbackName ?? 'Imported Lens Profile');

  const rmsRaw = typeof obj.intrinsicsRmsErrorPx === 'number' && Number.isFinite(obj.intrinsicsRmsErrorPx)
    ? Math.max(0, obj.intrinsicsRmsErrorPx)
    : 0;
  const sampleCountRaw =
    typeof obj.intrinsicsSampleCount === 'number' && Number.isInteger(obj.intrinsicsSampleCount)
      ? Math.max(0, obj.intrinsicsSampleCount)
      : 0;

  return LensProfileSchema.parse({
    lensProfileId,
    name,
    imageWidth: obj.imageWidth,
    imageHeight: obj.imageHeight,
    cameraMatrix: matrix,
    distCoeffs: dist,
    distortionModel:
      typeof obj.distortionModel === 'string' && obj.distortionModel.trim()
        ? obj.distortionModel.trim()
        : 'plumb_bob',
    intrinsicsRmsErrorPx: rmsRaw,
    intrinsicsSampleCount: sampleCountRaw,
    boardSpec: parsedBoard.success ? parsedBoard.data : CharucoBoardSpecSchema.parse({}),
    createdAt: typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : now,
    updatedAt: now,
  });
}

export class AppStore {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly secretsPath: string;
  readonly snapshotsDir: string;
  readonly replaysDir: string;
  readonly calibrationsDir: string;
  readonly backdropsDir: string;
  private secretsCache: StructuredSecrets | null = null;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.secretsPath = path.join(this.dataDir, 'secrets.json');
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.replaysDir = path.join(this.dataDir, 'replays');
    this.calibrationsDir = path.join(this.dataDir, 'calibrations');
    this.backdropsDir = path.join(this.dataDir, 'backdrops');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
    fs.mkdirSync(this.replaysDir, { recursive: true });
    fs.mkdirSync(this.calibrationsDir, { recursive: true });
    fs.mkdirSync(this.backdropsDir, { recursive: true });

    this.db = new DatabaseSync(path.join(this.dataDir, 'smartlytze.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS floors (
        floor_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lens_profiles (
        lens_profile_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calibrations (
        calibration_id TEXT PRIMARY KEY,
        camera_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ha_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        dry_run INTEGER NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS replay_sessions (
        session_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        camera_id TEXT NOT NULL,
        frame_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  seedDefaultFloorIfEmpty(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM floors').get() as { c: number };
    if (countRow.c > 0) return;
    this.saveFloor(createSampleMainFloor());
  }

  migrateLegacyCalibrationsToLensProfiles(): number {
    const rows = this.db
      .prepare('SELECT profile_json FROM calibrations')
      .all() as Array<{ profile_json: string }>;
    let created = 0;
    for (const r of rows) {
      try {
        const cal = CalibrationProfileSchema.parse(JSON.parse(r.profile_json));
        const lpId = `lens-${this.safeSegment(cal.calibrationId)}`.slice(0, 64);
        if (this.getLensProfile(lpId)) continue;
        const profile: LensProfile = LensProfileSchema.parse({
          lensProfileId: lpId,
          name: `Saved Lens (${cal.cameraId} ${cal.imageWidth}x${cal.imageHeight})`,
          imageWidth: cal.imageWidth,
          imageHeight: cal.imageHeight,
          cameraMatrix: cal.cameraMatrix,
          distCoeffs: cal.distCoeffs,
          distortionModel: cal.distortionModel,
          intrinsicsRmsErrorPx: cal.intrinsicsRmsErrorPx,
          intrinsicsSampleCount: cal.intrinsicsSampleCount,
          boardSpec: cal.boardSpec,
          createdAt: cal.createdAt,
          updatedAt: cal.updatedAt,
        });
        this.saveLensProfile(profile);
        if (!cal.lensProfileId) {
          this.saveCalibration({ ...cal, lensProfileId: lpId });
        }
        created += 1;
      } catch {
        // Ignore malformed legacy calibration entries
      }
    }
    return created;
  }

  seedDefaultRoomIfEmpty(exampleRoomPath: string): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM rooms').get() as { c: number };
    if (countRow.c > 0) return;

    if (fs.existsSync(exampleRoomPath)) {
      const raw = JSON.parse(fs.readFileSync(exampleRoomPath, 'utf8'));
      const parsed = RoomConfigSchema.parse(raw);
      this.saveRoom(parsed);
      return;
    }

    const fallback = RoomConfigSchema.parse({
      roomId: 'living-room',
      name: 'Living Room',
      dimensions: [4.8, 3.9, 2.5],
      cameras: [
        {
          id: 'cam-sim-1',
          name: 'Simulated Test Camera',
          sourceType: 'simulated',
          streamSecretRef: 'cam-sim-1',
          hasSecret: true,
          calibrationId: null,
          audioTriggerEnabled: false,
          enabled: true,
        },
      ],
      lights: [
        {
          id: 'ceiling-1',
          name: 'Main Ceiling Light',
          entityId: 'light.living_room_main',
          shape: 'sphere',
          center: [2.4, 1.95, 2.4],
          radius: 0.25,
          enabled: true,
        },
      ],
    });
    this.saveRoom(fallback);
  }

  private readSecrets(): StructuredSecrets {
    if (this.secretsCache) return this.secretsCache;
    if (!fs.existsSync(this.secretsPath)) {
      this.secretsCache = { streams: {}, ha: {} };
      return this.secretsCache;
    }
    const raw = JSON.parse(fs.readFileSync(this.secretsPath, 'utf8')) as Record<string, unknown>;
    if (
      raw &&
      typeof raw === 'object' &&
      raw.streams &&
      typeof raw.streams === 'object' &&
      !Array.isArray(raw.streams)
    ) {
      const haObj = (raw.ha && typeof raw.ha === 'object' ? raw.ha : {}) as Record<string, unknown>;
      this.secretsCache = {
        streams: { ...(raw.streams as Record<string, string>) },
        ha: {
          baseUrl: typeof haObj.baseUrl === 'string' ? haObj.baseUrl : undefined,
          token: typeof haObj.token === 'string' ? haObj.token : undefined,
        },
      };
      return this.secretsCache;
    }
    // Migrate legacy flat secrets.json cleanly without losing existing RTSP/HA credentials
    const migrated: StructuredSecrets = { streams: {}, ha: {} };
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v !== 'string') continue;
      if (k === 'ha:baseUrl') migrated.ha.baseUrl = v;
      else if (k === 'ha:token') migrated.ha.token = v;
      else migrated.streams[k] = v;
    }
    this.secretsCache = migrated;
    return migrated;
  }

  private writeSecrets(secrets: StructuredSecrets): void {
    const tmp = `${this.secretsPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(secrets, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.secretsPath);
    this.secretsCache = secrets;
  }

  setStreamSecret(secretRef: string, streamUrl: string): void {
    const secrets = this.readSecrets();
    secrets.streams[secretRef] = streamUrl;
    this.writeSecrets(secrets);
  }

  getStreamSecret(secretRef: string): string | null {
    const secrets = this.readSecrets();
    return secrets.streams[secretRef] ?? null;
  }

  deleteStreamSecret(secretRef: string): void {
    const secrets = this.readSecrets();
    if (secretRef in secrets.streams) {
      delete secrets.streams[secretRef];
      this.writeSecrets(secrets);
    }
  }

  setHaConfig(baseUrl: string, token?: string): void {
    const secrets = this.readSecrets();
    secrets.ha.baseUrl = baseUrl.trim().replace(/\/$/, '');
    if (token !== undefined && token.trim() !== '') {
      secrets.ha.token = token.trim();
    }
    this.writeSecrets(secrets);
  }

  getHaConfig(envBaseUrl = '', envToken = ''): { baseUrl: string; token: string } {
    const secrets = this.readSecrets();
    return {
      baseUrl: (secrets.ha.baseUrl ?? envBaseUrl).trim().replace(/\/$/, ''),
      token: (secrets.ha.token ?? envToken).trim(),
    };
  }

  listRooms(): Array<{ room: RoomConfig; version: number; updatedAt: string }> {
    const rows = this.db
      .prepare('SELECT config_json, version, updated_at FROM rooms ORDER BY room_id')
      .all() as Array<{ config_json: string; version: number; updated_at: string }>;

    const secrets = this.readSecrets();
    return rows.map((r) => {
      const parsed = RoomConfigSchema.parse(JSON.parse(r.config_json));
      parsed.cameras = parsed.cameras.map((cam) => ({
        ...cam,
        hasSecret: cam.sourceType === 'simulated' || Boolean(secrets.streams[cam.streamSecretRef]),
      }));
      return { room: parsed, version: r.version, updatedAt: r.updated_at };
    });
  }

  getRoom(roomId: string): { room: RoomConfig; version: number; updatedAt: string } | null {
    const row = this.db
      .prepare('SELECT config_json, version, updated_at FROM rooms WHERE room_id = ?')
      .get(roomId) as { config_json: string; version: number; updated_at: string } | undefined;
    if (!row) return null;

    const secrets = this.readSecrets();
    const parsed = RoomConfigSchema.parse(JSON.parse(row.config_json));
    parsed.cameras = parsed.cameras.map((cam) => ({
      ...cam,
      hasSecret: cam.sourceType === 'simulated' || Boolean(secrets.streams[cam.streamSecretRef]),
    }));
    return { room: parsed, version: row.version, updatedAt: row.updated_at };
  }

  saveRoom(roomInput: RoomConfig): { room: RoomConfig; version: number; updatedAt: string } {
    const parsed = RoomConfigSchema.parse(roomInput);
    const existing = this.db
      .prepare('SELECT version, config_json FROM rooms WHERE room_id = ?')
      .get(parsed.roomId) as { version: number; config_json: string } | undefined;

    const nextVersion = existing ? existing.version + 1 : 1;
    const now = new Date().toISOString();

    if (existing) {
      // Save last-known-good snapshot before atomic update
      const snapPath = this.resolveContainedPath(
        this.snapshotsDir,
        `${this.safeSegment(parsed.roomId)}.lkg.json`,
      );
      const tmp = `${snapPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, existing.config_json, 'utf8');
      fs.renameSync(tmp, snapPath);
    }

    this.db
      .prepare(
        `INSERT INTO rooms (room_id, version, config_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET
           version = excluded.version,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(parsed.roomId, nextVersion, JSON.stringify(parsed), now);

    return this.getRoom(parsed.roomId)!;
  }

  deleteRoom(roomId: string): boolean {
    const existing = this.getRoom(roomId);
    const res = this.db.prepare('DELETE FROM rooms WHERE room_id = ?').run(roomId);
    if (Number(res.changes) === 0) return false;
    if (existing) {
      for (const cam of existing.room.cameras) {
        this.deleteStreamSecret(cam.streamSecretRef);
      }
    }
    this.db.prepare('DELETE FROM calibrations WHERE room_id = ?').run(roomId);
    try {
      const snapPath = this.resolveContainedPath(
        this.snapshotsDir,
        `${this.safeSegment(roomId)}.lkg.json`,
      );
      if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);
    } catch {
      // ignore cleanup error
    }
    return true;
  }

  // ---------------- Floors & Lens Profiles ----------------

  listFloors(): Array<{ floor: FloorConfig; version: number; updatedAt: string }> {
    const rows = this.db
      .prepare('SELECT config_json, version, updated_at FROM floors ORDER BY floor_id')
      .all() as Array<{ config_json: string; version: number; updated_at: string }>;

    const secrets = this.readSecrets();
    return rows.map((r) => {
      const parsed = FloorConfigSchema.parse(JSON.parse(r.config_json));
      parsed.cameras = parsed.cameras.map((cam) => ({
        ...cam,
        hasSecret: cam.sourceType === 'simulated' || Boolean(secrets.streams[cam.streamSecretRef]),
      }));
      return { floor: parsed, version: r.version, updatedAt: r.updated_at };
    });
  }

  getFloor(floorId: string): { floor: FloorConfig; version: number; updatedAt: string } | null {
    const row = this.db
      .prepare('SELECT config_json, version, updated_at FROM floors WHERE floor_id = ?')
      .get(floorId) as { config_json: string; version: number; updated_at: string } | undefined;
    if (!row) return null;

    const secrets = this.readSecrets();
    const parsed = FloorConfigSchema.parse(JSON.parse(row.config_json));
    parsed.cameras = parsed.cameras.map((cam) => ({
      ...cam,
      hasSecret: cam.sourceType === 'simulated' || Boolean(secrets.streams[cam.streamSecretRef]),
    }));
    return { floor: parsed, version: row.version, updatedAt: row.updated_at };
  }

  saveFloor(floorInput: FloorConfig): { floor: FloorConfig; version: number; updatedAt: string } {
    const parsed = FloorConfigSchema.parse(floorInput);
    const existing = this.db
      .prepare('SELECT version, config_json FROM floors WHERE floor_id = ?')
      .get(parsed.floorId) as { version: number; config_json: string } | undefined;

    const nextVersion = existing ? existing.version + 1 : 1;
    const now = new Date().toISOString();

    if (existing) {
      const snapPath = this.resolveContainedPath(
        this.snapshotsDir,
        `floor-${this.safeSegment(parsed.floorId)}.lkg.json`,
      );
      const tmp = `${snapPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, existing.config_json, 'utf8');
      fs.renameSync(tmp, snapPath);
    }

    this.db
      .prepare(
        `INSERT INTO floors (floor_id, version, config_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(floor_id) DO UPDATE SET
           version = excluded.version,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(parsed.floorId, nextVersion, JSON.stringify(parsed), now);

    return this.getFloor(parsed.floorId)!;
  }

  deleteFloor(floorId: string): boolean {
    const existing = this.getFloor(floorId);
    const res = this.db.prepare('DELETE FROM floors WHERE floor_id = ?').run(floorId);
    if (Number(res.changes) === 0) return false;
    if (existing) {
      for (const cam of existing.floor.cameras) {
        this.deleteStreamSecret(cam.streamSecretRef);
      }
      if (existing.floor.backdrop?.filename) {
        this.deleteBackdropFile(existing.floor.backdrop.filename);
      }
    }
    this.db.prepare('DELETE FROM calibrations WHERE room_id = ?').run(floorId);
    try {
      const snapPath = this.resolveContainedPath(
        this.snapshotsDir,
        `floor-${this.safeSegment(floorId)}.lkg.json`,
      );
      if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);
    } catch {
      // ignore cleanup error
    }
    return true;
  }

  listLensProfiles(): LensProfile[] {
    const rows = this.db
      .prepare('SELECT profile_json FROM lens_profiles ORDER BY updated_at DESC')
      .all() as Array<{ profile_json: string }>;
    return rows.map((r) => LensProfileSchema.parse(JSON.parse(r.profile_json)));
  }

  getLensProfile(lensProfileId: string): LensProfile | null {
    const row = this.db
      .prepare('SELECT profile_json FROM lens_profiles WHERE lens_profile_id = ?')
      .get(lensProfileId) as { profile_json: string } | undefined;
    if (!row) return null;
    return LensProfileSchema.parse(JSON.parse(row.profile_json));
  }

  saveLensProfile(profileInput: LensProfile): LensProfile {
    const parsed = LensProfileSchema.parse(profileInput);
    this.db
      .prepare(
        `INSERT INTO lens_profiles (lens_profile_id, name, profile_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lens_profile_id) DO UPDATE SET
           name = excluded.name,
           profile_json = excluded.profile_json,
           updated_at = excluded.updated_at`,
      )
      .run(parsed.lensProfileId, parsed.name, JSON.stringify(parsed), parsed.updatedAt);
    return parsed;
  }

  deleteLensProfile(lensProfileId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM lens_profiles WHERE lens_profile_id = ?')
      .run(lensProfileId);
    return Number(res.changes) > 0;
  }

  seedLensProfilePresets(presetsDir: string): number {
    if (!fs.existsSync(presetsDir)) return 0;
    const files = fs
      .readdirSync(presetsDir)
      .filter((f) => f.toLowerCase().endsWith('.json'))
      .sort();
    let added = 0;
    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(presetsDir, file), 'utf8'));
        const baseSlug = file.replace(/\.json$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56);
        const fallbackId = `preset-${baseSlug || 'lens'}`;
        const fallbackName = baseSlug ? baseSlug.replace(/[-_]+/g, ' ') : 'Preset Lens';
        const profile = parseLensProfileImport(raw, { fallbackId, fallbackName });
        if (!this.getLensProfile(profile.lensProfileId)) {
          this.saveLensProfile(profile);
          added += 1;
        }
      } catch (err) {
        console.warn(`Skipping invalid lens preset "${file}":`, err);
      }
    }
    return added;
  }

  saveBackdropFile(floorId: string, ext: string, buffer: Buffer): string {
    const safeExt = ['png', 'jpg', 'jpeg', 'webp'].includes(ext.toLowerCase())
      ? ext.toLowerCase()
      : 'png';
    const filename = `backdrop-${this.safeSegment(floorId)}-${Date.now()}.${safeExt}`;
    const fullPath = this.resolveContainedPath(this.backdropsDir, filename);
    const tmp = `${fullPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, fullPath);
    return filename;
  }

  getBackdropFile(filename: string): Buffer | null {
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp)$/i.test(filename) || filename.includes('..')) {
      return null;
    }
    const fullPath = path.resolve(this.backdropsDir, filename);
    if (!fullPath.startsWith(this.backdropsDir + path.sep)) return null;
    if (!fs.existsSync(fullPath)) return null;
    return fs.readFileSync(fullPath);
  }

  deleteBackdropFile(filename: string): void {
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp)$/i.test(filename) || filename.includes('..')) {
      return;
    }
    const fullPath = path.resolve(this.backdropsDir, filename);
    if (fullPath.startsWith(this.backdropsDir + path.sep) && fs.existsSync(fullPath)) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }

  listCalibrations(roomId?: string): CalibrationProfile[] {
    const rows = roomId
      ? (this.db
          .prepare('SELECT profile_json FROM calibrations WHERE room_id = ? ORDER BY updated_at DESC')
          .all(roomId) as Array<{ profile_json: string }>)
      : (this.db
          .prepare('SELECT profile_json FROM calibrations ORDER BY updated_at DESC')
          .all() as Array<{ profile_json: string }>);
    return rows.map((r) => CalibrationProfileSchema.parse(JSON.parse(r.profile_json)));
  }

  getCalibration(calibrationId: string): CalibrationProfile | null {
    const row = this.db
      .prepare('SELECT profile_json FROM calibrations WHERE calibration_id = ?')
      .get(calibrationId) as { profile_json: string } | undefined;
    if (!row) return null;
    return CalibrationProfileSchema.parse(JSON.parse(row.profile_json));
  }

  saveCalibration(profileInput: CalibrationProfile): CalibrationProfile {
    const parsed = CalibrationProfileSchema.parse(profileInput);
    this.db
      .prepare(
        `INSERT INTO calibrations (calibration_id, camera_id, room_id, profile_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(calibration_id) DO UPDATE SET
           camera_id = excluded.camera_id,
           room_id = excluded.room_id,
           profile_json = excluded.profile_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        parsed.calibrationId,
        parsed.cameraId,
        parsed.roomId,
        JSON.stringify(parsed),
        parsed.updatedAt,
      );
    return parsed;
  }

  recordHaEvent(evt: Omit<HaActionEvent, 'id' | 'createdAt'>): HaActionEvent {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO ha_events (room_id, entity_id, action, dry_run, status, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(evt.roomId, evt.entityId, evt.action, evt.dryRun ? 1 : 0, evt.status, evt.detail, now);
    // Keep table bounded to latest 500 events
    this.db
      .prepare(
        `DELETE FROM ha_events WHERE id NOT IN (SELECT id FROM ha_events ORDER BY id DESC LIMIT 500)`,
      )
      .run();
    return {
      id: Number(res.lastInsertRowid),
      ...evt,
      createdAt: now,
    };
  }

  listHaEvents(limit = 50): HaActionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT id, room_id, entity_id, action, dry_run, status, detail, created_at
         FROM ha_events ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: number;
      room_id: string;
      entity_id: string;
      action: string;
      dry_run: number;
      status: string;
      detail: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      entityId: r.entity_id,
      action: r.action,
      dryRun: Boolean(r.dry_run),
      status: r.status,
      detail: r.detail,
      createdAt: r.created_at,
    }));
  }

  saveReplay(sessionId: string, roomId: string, cameraId: string, frames: TelemetryFrame[]): ReplaySummary {
    const createdAt = new Date().toISOString();
    const safeSession = this.safeSegment(sessionId);
    const filePath = this.resolveContainedPath(this.replaysDir, `${safeSession}.jsonl`);
    const lines = frames.map((f) => JSON.stringify(f)).join('\n');
    fs.writeFileSync(filePath, lines, 'utf8');
    this.db
      .prepare(
        `INSERT INTO replay_sessions (session_id, room_id, camera_id, frame_count, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(safeSession, roomId, cameraId, frames.length, createdAt);

    // Prune older replay sessions beyond 30
    const staleRows = this.db
      .prepare(
        `SELECT session_id FROM replay_sessions
         WHERE session_id NOT IN (SELECT session_id FROM replay_sessions ORDER BY created_at DESC LIMIT 30)`,
      )
      .all() as Array<{ session_id: string }>;
    for (const stale of staleRows) {
      this.db.prepare('DELETE FROM replay_sessions WHERE session_id = ?').run(stale.session_id);
      try {
        const stalePath = this.resolveContainedPath(
          this.replaysDir,
          `${this.safeSegment(stale.session_id)}.jsonl`,
        );
        if (fs.existsSync(stalePath)) fs.unlinkSync(stalePath);
      } catch {
        // ignore cleanup error
      }
    }

    return { sessionId: safeSession, roomId, cameraId, frameCount: frames.length, createdAt };
  }

  listReplays(): ReplaySummary[] {
    const rows = this.db
      .prepare(
        `SELECT session_id, room_id, camera_id, frame_count, created_at
         FROM replay_sessions ORDER BY created_at DESC LIMIT 30`,
      )
      .all() as Array<{
      session_id: string;
      room_id: string;
      camera_id: string;
      frame_count: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      sessionId: r.session_id,
      roomId: r.room_id,
      cameraId: r.camera_id,
      frameCount: r.frame_count,
      createdAt: r.created_at,
    }));
  }

  getReplayFrames(sessionId: string): TelemetryFrame[] {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(sessionId)) return [];
    const filePath = this.resolveContainedPath(this.replaysDir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) return [];
    const text = fs.readFileSync(filePath, 'utf8').trim();
    if (!text) return [];
    const frames: TelemetryFrame[] = [];
    for (const line of text.split('\n')) {
      try {
        frames.push(JSON.parse(line) as TelemetryFrame);
      } catch {
        // Skip corrupt lines rather than failing entire replay
      }
    }
    return frames;
  }

  private safeSegment(raw: string): string {
    const cleaned = raw
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '_')
      .replace(/^\.+/, '');
    return cleaned || 'default';
  }

  private resolveContainedPath(baseDir: string, filename: string): string {
    const resolvedBase = path.resolve(baseDir);
    const fullPath = path.resolve(resolvedBase, filename);
    if (!fullPath.startsWith(resolvedBase + path.sep)) {
      throw new Error('Invalid path outside storage directory');
    }
    return fullPath;
  }

  private getCalibrationDir(calibrationId: string): string {
    return this.resolveContainedPath(this.calibrationsDir, this.safeSegment(calibrationId));
  }

  private writeAtomicJson(filePath: string, value: unknown): void {
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  private writeBase64Jpeg(filePath: string, b64: string): void {
    const raw = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const buf = Buffer.from(raw, 'base64');
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, filePath);
  }

  private readIntrinsicsSampleList(calDir: string): SavedIntrinsicsSample[] {
    const metaPath = path.join(calDir, 'intrinsics-samples.json');
    if (!fs.existsSync(metaPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as SavedIntrinsicsSample[]) : [];
    } catch {
      return [];
    }
  }

  addIntrinsicsSampleAsset(
    calibrationId: string,
    sample: Omit<SavedIntrinsicsSample, 'imageFile'> & { previewJpegB64?: string },
  ): SavedIntrinsicsSample & { previewUrl: string | null } {
    const calDir = this.getCalibrationDir(calibrationId);
    fs.mkdirSync(calDir, { recursive: true });

    const safeId = this.safeSegment(sample.id);
    const imageFile = `sample-${safeId}.jpg`;
    const imagePath = path.join(calDir, imageFile);
    if (sample.previewJpegB64) {
      this.writeBase64Jpeg(imagePath, sample.previewJpegB64);
    }

    const existing = this.readIntrinsicsSampleList(calDir);
    const entry: SavedIntrinsicsSample = {
      id: sample.id,
      cornerCount: sample.cornerCount,
      totalCorners: sample.totalCorners,
      corners2d: sample.corners2d,
      cornerIds: sample.cornerIds,
      imageWidth: sample.imageWidth,
      imageHeight: sample.imageHeight,
      coverageBbox: sample.coverageBbox,
      rmsErrorPx: sample.rmsErrorPx ?? null,
      imageFile,
    };

    const next = [...existing.filter((item) => item.id !== entry.id), entry];
    this.writeAtomicJson(path.join(calDir, 'intrinsics-samples.json'), next);

    const previewUrl = fs.existsSync(imagePath)
      ? `/api/calibrations/${encodeURIComponent(calibrationId)}/files/${encodeURIComponent(imageFile)}?t=${Math.trunc(fs.statSync(imagePath).mtimeMs)}`
      : null;

    return { ...entry, previewUrl };
  }

  deleteIntrinsicsSampleAsset(calibrationId: string, sampleId: string): boolean {
    const calDir = this.getCalibrationDir(calibrationId);
    if (!fs.existsSync(calDir)) return false;

    const existing = this.readIntrinsicsSampleList(calDir);
    const target = existing.find((s) => s.id === sampleId);
    if (!target) return false;

    const next = existing.filter((s) => s.id !== sampleId);
    this.writeAtomicJson(path.join(calDir, 'intrinsics-samples.json'), next);

    if (target.imageFile) {
      const imgPath = path.resolve(calDir, this.safeSegment(target.imageFile));
      if (imgPath.startsWith(calDir + path.sep) && fs.existsSync(imgPath)) {
        try {
          fs.unlinkSync(imgPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    return true;
  }

  saveIntrinsicsAssets(
    calibrationId: string,
    samples: Array<
      Omit<SavedIntrinsicsSample, 'imageFile'> & {
        imageFile?: string;
        previewJpegB64?: string;
      }
    >,
  ): void {
    const calDir = this.getCalibrationDir(calibrationId);
    fs.mkdirSync(calDir, { recursive: true });

    const keepFiles = new Set<string>();
    const savedList: SavedIntrinsicsSample[] = samples.map((s, idx) => {
      const safeId = this.safeSegment(s.id || `s-${idx}`);
      // Restrict imageFile strictly to sample-*.jpg so user input can never overwrite metadata/extrinsics files
      const requestedFile =
        s.imageFile && /^sample-[a-zA-Z0-9._-]+\.jpg$/.test(s.imageFile) && !s.imageFile.includes('..')
          ? s.imageFile
          : `sample-${safeId}.jpg`;
      const imageFile = requestedFile;
      const imagePath = this.resolveContainedPath(calDir, imageFile);
      if (s.previewJpegB64) {
        this.writeBase64Jpeg(imagePath, s.previewJpegB64);
      }
      keepFiles.add(imageFile);
      return {
        id: s.id || `s-${idx}`,
        cornerCount: s.cornerCount,
        totalCorners: s.totalCorners,
        corners2d: s.corners2d,
        cornerIds: s.cornerIds,
        imageWidth: s.imageWidth,
        imageHeight: s.imageHeight,
        coverageBbox: s.coverageBbox,
        rmsErrorPx: s.rmsErrorPx ?? null,
        imageFile,
      };
    });

    this.writeAtomicJson(path.join(calDir, 'intrinsics-samples.json'), savedList);

    // Clean up orphaned sample-*.jpg files that were removed before solving
    try {
      for (const name of fs.readdirSync(calDir)) {
        if (name.startsWith('sample-') && name.endsWith('.jpg') && !keepFiles.has(name)) {
          fs.unlinkSync(path.join(calDir, name));
        }
      }
    } catch {
      // ignore cleanup failure
    }
  }

  saveExtrinsicsAssets(
    calibrationId: string,
    payload: {
      previewJpegB64?: string;
      rawSnapshotJpegB64?: string;
      method: 'corners' | 'landmarks' | 'board';
      wall?: SavedExtrinsicsMeta['wall'];
      wallId?: string;
      flipSide?: boolean;
      wallQuad?: Array<[number, number]>;
      wallInsets?: SavedExtrinsicsMeta['wallInsets'];
      landmarks?: SavedLandmarkCorrespondence[];
    },
  ): void {
    const calDir = this.getCalibrationDir(calibrationId);
    fs.mkdirSync(calDir, { recursive: true });

    if (payload.previewJpegB64) {
      this.writeBase64Jpeg(path.join(calDir, 'extrinsics-preview.jpg'), payload.previewJpegB64);
    }
    if (payload.rawSnapshotJpegB64) {
      this.writeBase64Jpeg(path.join(calDir, 'wall-snapshot.jpg'), payload.rawSnapshotJpegB64);
    }

    const metaPath = path.join(calDir, 'extrinsics-meta.json');
    let prevMeta: SavedExtrinsicsMeta | null = null;
    if (fs.existsSync(metaPath)) {
      try {
        prevMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SavedExtrinsicsMeta;
      } catch {
        prevMeta = null;
      }
    }

    const nextMeta: SavedExtrinsicsMeta = {
      method: payload.method,
      wall: payload.wall ?? prevMeta?.wall,
      wallId: payload.wallId ?? prevMeta?.wallId,
      flipSide: payload.flipSide ?? prevMeta?.flipSide,
      wallQuad: payload.wallQuad ?? prevMeta?.wallQuad,
      wallInsets: payload.wallInsets ?? prevMeta?.wallInsets,
      landmarks: payload.landmarks ?? prevMeta?.landmarks,
      updatedAt: new Date().toISOString(),
    };
    this.writeAtomicJson(metaPath, nextMeta);
  }

  getCalibrationAssets(calibrationId: string): CalibrationAssets {
    const calDir = this.getCalibrationDir(calibrationId);
    if (!fs.existsSync(calDir)) {
      return {
        calibrationId,
        samples: [],
        extrinsicsPreviewUrl: null,
        wallSnapshotUrl: null,
        extrinsicsMeta: null,
      };
    }

    const fileUrl = (filename: string): string | null => {
      const fullPath = path.join(calDir, filename);
      if (!fs.existsSync(fullPath)) return null;
      const mtime = Math.trunc(fs.statSync(fullPath).mtimeMs);
      return `/api/calibrations/${encodeURIComponent(calibrationId)}/files/${encodeURIComponent(filename)}?t=${mtime}`;
    };

    const samples = this.readIntrinsicsSampleList(calDir).map((s) => ({
      ...s,
      previewUrl: s.imageFile ? fileUrl(s.imageFile) : null,
    }));

    let extrinsicsMeta: SavedExtrinsicsMeta | null = null;
    const metaPath = path.join(calDir, 'extrinsics-meta.json');
    if (fs.existsSync(metaPath)) {
      try {
        extrinsicsMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SavedExtrinsicsMeta;
      } catch {
        extrinsicsMeta = null;
      }
    }

    return {
      calibrationId,
      samples,
      extrinsicsPreviewUrl: fileUrl('extrinsics-preview.jpg'),
      wallSnapshotUrl: fileUrl('wall-snapshot.jpg'),
      extrinsicsMeta,
    };
  }

  getCalibrationAssetFile(calibrationId: string, filename: string): Buffer | null {
    if (!/^[a-zA-Z0-9._-]+\.jpg$/.test(filename) || filename.includes('..')) {
      return null;
    }
    const calDir = this.getCalibrationDir(calibrationId);
    const fullPath = path.resolve(calDir, filename);
    if (!fullPath.startsWith(calDir + path.sep)) return null;
    if (!fs.existsSync(fullPath)) return null;
    return fs.readFileSync(fullPath);
  }
}
