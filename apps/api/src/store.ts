import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CalibrationProfileSchema,
  RoomConfigSchema,
  type CalibrationProfile,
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

export interface SavedExtrinsicsMeta {
  method: 'corners' | 'board';
  wall?: 'north_ymax' | 'south_y0' | 'west_x0' | 'east_xmax';
  wallQuad?: Array<[number, number]>;
  updatedAt: string;
}

export interface CalibrationAssets {
  calibrationId: string;
  samples: Array<SavedIntrinsicsSample & { previewUrl: string | null }>;
  extrinsicsPreviewUrl: string | null;
  wallSnapshotUrl: string | null;
  extrinsicsMeta: SavedExtrinsicsMeta | null;
}

export class AppStore {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly secretsPath: string;
  readonly snapshotsDir: string;
  readonly replaysDir: string;
  readonly calibrationsDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.secretsPath = path.join(this.dataDir, 'secrets.json');
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.replaysDir = path.join(this.dataDir, 'replays');
    this.calibrationsDir = path.join(this.dataDir, 'calibrations');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
    fs.mkdirSync(this.replaysDir, { recursive: true });
    fs.mkdirSync(this.calibrationsDir, { recursive: true });

    this.db = new DatabaseSync(path.join(this.dataDir, 'smartlytze.db'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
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

  private readSecrets(): Record<string, string> {
    if (!fs.existsSync(this.secretsPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(this.secretsPath, 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private writeSecrets(secrets: Record<string, string>): void {
    const tmp = `${this.secretsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(secrets, null, 2), 'utf8');
    fs.renameSync(tmp, this.secretsPath);
  }

  setStreamSecret(secretRef: string, streamUrl: string): void {
    const secrets = this.readSecrets();
    secrets[secretRef] = streamUrl;
    this.writeSecrets(secrets);
  }

  getStreamSecret(secretRef: string): string | null {
    const secrets = this.readSecrets();
    return secrets[secretRef] ?? null;
  }

  deleteStreamSecret(secretRef: string): void {
    const secrets = this.readSecrets();
    if (secretRef in secrets) {
      delete secrets[secretRef];
      this.writeSecrets(secrets);
    }
  }

  setHaConfig(baseUrl: string, token?: string): void {
    const secrets = this.readSecrets();
    secrets['ha:baseUrl'] = baseUrl.trim().replace(/\/$/, '');
    if (token !== undefined && token.trim() !== '') {
      secrets['ha:token'] = token.trim();
    }
    this.writeSecrets(secrets);
  }

  getHaConfig(envBaseUrl = '', envToken = ''): { baseUrl: string; token: string } {
    const secrets = this.readSecrets();
    return {
      baseUrl: (secrets['ha:baseUrl'] ?? envBaseUrl).trim().replace(/\/$/, ''),
      token: (secrets['ha:token'] ?? envToken).trim(),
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
        hasSecret: cam.sourceType === 'simulated' || Boolean(secrets[cam.streamSecretRef]),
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
      hasSecret: cam.sourceType === 'simulated' || Boolean(secrets[cam.streamSecretRef]),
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
      const snapPath = path.join(this.snapshotsDir, `${parsed.roomId}.lkg.json`);
      const tmp = `${snapPath}.tmp`;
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
    const res = this.db.prepare('DELETE FROM rooms WHERE room_id = ?').run(roomId);
    return Number(res.changes) > 0;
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
    const filePath = path.join(this.replaysDir, `${sessionId}.jsonl`);
    const lines = frames.map((f) => JSON.stringify(f)).join('\n');
    fs.writeFileSync(filePath, lines, 'utf8');
    this.db
      .prepare(
        `INSERT INTO replay_sessions (session_id, room_id, camera_id, frame_count, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionId, roomId, cameraId, frames.length, createdAt);
    return { sessionId, roomId, cameraId, frameCount: frames.length, createdAt };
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
    const filePath = path.join(this.replaysDir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) return [];
    const text = fs.readFileSync(filePath, 'utf8').trim();
    if (!text) return [];
    return text.split('\n').map((line) => JSON.parse(line) as TelemetryFrame);
  }

  private safeSegment(raw: string): string {
    const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
    return cleaned || 'default';
  }

  private getCalibrationDir(calibrationId: string): string {
    const dir = path.resolve(this.calibrationsDir, this.safeSegment(calibrationId));
    if (!dir.startsWith(this.calibrationsDir + path.sep)) {
      throw new Error('Invalid calibrationId');
    }
    return dir;
  }

  private writeAtomicJson(filePath: string, value: unknown): void {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  private writeBase64Jpeg(filePath: string, b64: string): void {
    const raw = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const buf = Buffer.from(raw, 'base64');
    const tmp = `${filePath}.tmp`;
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
      const imageFile = s.imageFile ? this.safeSegment(s.imageFile) : `sample-${safeId}.jpg`;
      const imagePath = path.join(calDir, imageFile);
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
      method: 'corners' | 'board';
      wall?: SavedExtrinsicsMeta['wall'];
      wallQuad?: Array<[number, number]>;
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
      wallQuad: payload.wallQuad ?? prevMeta?.wallQuad,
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
