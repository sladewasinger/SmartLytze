import crypto from 'node:crypto';
import {
  computeFloorBounds,
  selectPointingTarget,
  type BeepSoundPreset,
  type CameraConfig,
  type FloorConfig,
  type TelemetryFrame,
} from '@smartlytze/contracts';
export interface TelemetrySocket {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
}
import type { AppStore, HaActionEvent } from './store.js';

export interface VisionAudioState {
  cameraId: string;
  enabled: boolean;
  running: boolean;
  connected: boolean;
  rmsDb: number;
  noiseFloorDb: number;
  pendingClaps: number;
  requiredClaps?: number;
  validClapCounts?: number[];
  listenWindowSec?: number;
  activeClapCount: number | null;
  triggerCount: number;
  lastTriggerSnr?: number;
  lastTriggerWallTs?: number;
  inferenceActive: boolean;
  activeRemainingSec: number;
}

export interface FloorSubscriber {
  id: string;
  socket: TelemetrySocket;
  floorId: string;
  selectedCameraId: string;
  inferenceEnabled: boolean;
  clapGated: boolean;
  lastSentIdleAt: number;
  stableEntity: string | null;
  stableFrames: number;
}

interface PendingArbitration {
  floorId: string;
  deadlineMs: number;
  candidates: Map<string, { snr: number; clapCount: number }>;
}

interface ActiveFloorSession {
  floorId: string;
  activeCameraId: string;
  candidateQueue: string[];
  activeClapCount: number;
  startedAtMs: number;
  expiresAtMs: number;
  noPoseTicks: number;
  stableEntity: string | null;
  stableFrames: number;
  sessionToggledEntities: Set<string>;
  arbitrationStatus: string;
}

export interface FloorRuntimeDeps {
  store: AppStore;
  visionFetch: (endpoint: string, init?: RequestInit) => Promise<Response>;
  ensureCameraSynced: (cameraId: string) => Promise<boolean>;
  triggerHomeAssistantToggle: (
    floor: FloorConfig,
    entityId: string,
    actionMode?: 'toggle' | 'turn_on' | 'turn_off',
    forceLive?: boolean,
  ) => Promise<HaActionEvent>;
}

export class FloorRuntimeManager {
  private readonly deps: FloorRuntimeDeps;
  private readonly subscribers = new Map<string, FloorSubscriber>();
  private readonly lastTriggerCounts = new Map<string, number>();
  private readonly pendingArbitrations = new Map<string, PendingArbitration>();
  private readonly activeSessions = new Map<string, ActiveFloorSession>();
  private readonly globalLastToggleAt = new Map<string, number>();
  private readonly latestAudioStates = new Map<string, VisionAudioState>();
  private readonly lastSessionTs = new Map<string, number>();

  private audioTimer: ReturnType<typeof setTimeout> | null = null;
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(deps: FloorRuntimeDeps) {
    this.deps = deps;
  }

  start(): void {
    this.stopped = false;
    this.scheduleAudioPoll(150);
    this.scheduleStepLoop(120);
  }

  stop(): void {
    this.stopped = true;
    if (this.audioTimer) {
      clearTimeout(this.audioTimer);
      this.audioTimer = null;
    }
    if (this.stepTimer) {
      clearTimeout(this.stepTimer);
      this.stepTimer = null;
    }
    this.subscribers.clear();
    this.pendingArbitrations.clear();
    this.activeSessions.clear();
  }

  addSubscriber(
    socket: TelemetrySocket,
    params: {
      floorId: string;
      selectedCameraId: string;
      inferenceEnabled: boolean;
      clapGated: boolean;
    },
  ): string {
    const id = `sub-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    this.subscribers.set(id, {
      id,
      socket,
      floorId: params.floorId,
      selectedCameraId: params.selectedCameraId,
      inferenceEnabled: params.inferenceEnabled,
      clapGated: params.clapGated,
      lastSentIdleAt: 0,
      stableEntity: null,
      stableFrames: 0,
    });
    return id;
  }

  updateSubscriber(
    subId: string,
    patch: Partial<Pick<FloorSubscriber, 'floorId' | 'selectedCameraId' | 'inferenceEnabled' | 'clapGated'>>,
  ): void {
    const sub = this.subscribers.get(subId);
    if (!sub) return;
    if (patch.floorId && patch.floorId !== sub.floorId) {
      sub.floorId = patch.floorId;
      sub.stableEntity = null;
      sub.stableFrames = 0;
      sub.lastSentIdleAt = 0;
    }
    if (patch.selectedCameraId && patch.selectedCameraId !== sub.selectedCameraId) {
      sub.selectedCameraId = patch.selectedCameraId;
      sub.stableEntity = null;
      sub.stableFrames = 0;
    }
    if (typeof patch.inferenceEnabled === 'boolean') sub.inferenceEnabled = patch.inferenceEnabled;
    if (typeof patch.clapGated === 'boolean') sub.clapGated = patch.clapGated;
  }

  removeSubscriber(subId: string): void {
    this.subscribers.delete(subId);
  }

  getFloorAudioSummary(floorId: string): {
    floorId: string;
    activeSession: {
      activeCameraId: string;
      activeClapCount: number;
      remainingSec: number;
      toggledEntities: string[];
      arbitrationStatus: string;
    } | null;
    cameras: VisionAudioState[];
  } {
    const entry = this.deps.store.getFloor(floorId);
    const camStates: VisionAudioState[] = [];
    if (entry) {
      for (const cam of entry.floor.cameras) {
        const st = this.latestAudioStates.get(cam.id);
        if (st) {
          camStates.push(st);
        } else {
          camStates.push({
            cameraId: cam.id,
            enabled: cam.audioTriggerEnabled && cam.sourceType === 'rtsp',
            running: false,
            connected: false,
            rmsDb: -90,
            noiseFloorDb: -90,
            pendingClaps: 0,
            activeClapCount: null,
            triggerCount: 0,
            inferenceActive: false,
            activeRemainingSec: 0,
          });
        }
      }
    }

    const session = this.activeSessions.get(floorId);
    const now = Date.now();
    return {
      floorId,
      activeSession:
        session && session.expiresAtMs > now
          ? {
              activeCameraId: session.activeCameraId,
              activeClapCount: session.activeClapCount,
              remainingSec: Number(Math.max(0, (session.expiresAtMs - now) / 1000).toFixed(2)),
              toggledEntities: Array.from(session.sessionToggledEntities),
              arbitrationStatus: session.arbitrationStatus,
            }
          : null,
      cameras: camStates,
    };
  }

  /**
   * Manually trigger/notify a test clap from the API so single-cam & multi-cam arbitration
   * reacts immediately even when no WebSocket client is open.
   */
  async notifyManualClap(floorId: string, cameraId: string, clapCount?: number, snr = 10.0): Promise<void> {
    const floorEntry = this.deps.store.getFloor(floorId);
    if (!floorEntry) return;
    const count = clapCount ?? floorEntry.floor.clapCount;
    const res = await this.deps.visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/test-clap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({ clapCount: count, snr }),
    });
    if (res.ok) {
      const st = (await res.json()) as VisionAudioState;
      this.latestAudioStates.set(cameraId, st);
      const existingSession = this.activeSessions.get(floorId);
      if (existingSession && existingSession.expiresAtMs > Date.now()) {
        // Re-activating or manually triggering mid-session still resets window & plays wake cue
        existingSession.activeCameraId = cameraId;
        existingSession.expiresAtMs = Date.now() + floorEntry.floor.listenWindowSec * 1000;
        this.playCameraSpeakerCue(floorEntry.floor, cameraId, 'wake');
      }
      this.handleCameraTrigger(floorEntry.floor, cameraId, st);
    }
  }

  private scheduleAudioPoll(delayMs: number): void {
    if (this.stopped) return;
    this.audioTimer = setTimeout(() => void this.pollAudioLoop(), delayMs);
  }

  private scheduleStepLoop(delayMs: number): void {
    if (this.stopped) return;
    this.stepTimer = setTimeout(() => void this.stepFloorsLoop(), delayMs);
  }

  private handleCameraTrigger(floor: FloorConfig, cameraId: string, st: VisionAudioState): void {
    const prevCount = this.lastTriggerCounts.get(cameraId) ?? 0;
    this.lastTriggerCounts.set(cameraId, st.triggerCount);
    if (st.triggerCount <= prevCount || !st.inferenceActive) return;

    const existingSession = this.activeSessions.get(floor.floorId);
    if (existingSession && existingSession.expiresAtMs > Date.now()) {
      // A session is already active on this floor; consume extra triggers on sibling mics
      if (cameraId !== existingSession.activeCameraId) {
        void this.consumeVisionAudio(cameraId);
      }
      return;
    }

    const snr = st.lastTriggerSnr ?? 1.0;
    const clapCount = st.activeClapCount ?? floor.clapCount;
    let pending = this.pendingArbitrations.get(floor.floorId);
    if (!pending) {
      pending = {
        floorId: floor.floorId,
        deadlineMs: Date.now() + 250,
        candidates: new Map(),
      };
      this.pendingArbitrations.set(floor.floorId, pending);
    }
    pending.candidates.set(cameraId, { snr, clapCount });
  }

  private async pollAudioLoop(): Promise<void> {
    try {
      const res = await this.deps.visionFetch('/audio/states', {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data = (await res.json()) as { cameras?: Record<string, VisionAudioState> };
        const camMap = data.cameras ?? {};
        for (const [cid, st] of Object.entries(camMap)) {
          this.latestAudioStates.set(cid, st);
        }

        const floors = this.deps.store.listFloors();
        for (const { floor } of floors) {
          for (const cam of floor.cameras) {
            if (!cam.enabled) continue;
            const st = camMap[cam.id];
            if (!st) continue;
            if (!this.lastTriggerCounts.has(cam.id)) {
              this.lastTriggerCounts.set(
                cam.id,
                st.inferenceActive ? Math.max(0, st.triggerCount - 1) : st.triggerCount,
              );
            }
            this.handleCameraTrigger(floor, cam.id, st);
          }

          const pending = this.pendingArbitrations.get(floor.floorId);
          if (pending && Date.now() >= pending.deadlineMs) {
            this.pendingArbitrations.delete(floor.floorId);
            await this.finalizeArbitration(floor, pending);
          }
        }
      }
    } catch {
      // Vision worker busy or booting
    } finally {
      this.scheduleAudioPoll(150);
    }
  }

  private async finalizeArbitration(floor: FloorConfig, pending: PendingArbitration): Promise<void> {
    const sortedTriggered = Array.from(pending.candidates.entries()).sort(
      (a, b) => b[1].snr - a[1].snr,
    );
    if (sortedTriggered.length === 0) return;

    const [winnerId, winnerInfo] = sortedTriggered[0];
    // Consume losing cameras that also heard the clap
    for (const [loserId] of sortedTriggered.slice(1)) {
      void this.consumeVisionAudio(loserId);
    }

    // Build fallback queue: remaining triggered cams by SNR, then other enabled calibrated cams
    const queue: string[] = sortedTriggered.slice(1).map(([id]) => id);
    const calibratedOthers: string[] = [];
    const uncalibratedOthers: string[] = [];
    for (const cam of floor.cameras) {
      if (!cam.enabled || cam.id === winnerId || queue.includes(cam.id)) continue;
      const cal = cam.calibrationId ? this.deps.store.getCalibration(cam.calibrationId) : null;
      if (cal?.extrinsics) calibratedOthers.push(cam.id);
      else uncalibratedOthers.push(cam.id);
    }
    const candidateQueue = [...queue, ...calibratedOthers, ...uncalibratedOthers];

    const winnerCam = floor.cameras.find((c) => c.id === winnerId);
    const label = winnerCam ? winnerCam.name : winnerId;
    const note =
      sortedTriggered.length > 1
        ? `Arbitrated ${sortedTriggered.length} mics → ${label} (SNR ${winnerInfo.snr.toFixed(1)}×)`
        : `Activated ${label} (${winnerInfo.clapCount} claps)`;

    const now = Date.now();
    this.activeSessions.set(floor.floorId, {
      floorId: floor.floorId,
      activeCameraId: winnerId,
      candidateQueue,
      activeClapCount: winnerInfo.clapCount,
      startedAtMs: now,
      expiresAtMs: now + floor.listenWindowSec * 1000,
      noPoseTicks: 0,
      stableEntity: null,
      stableFrames: 0,
      sessionToggledEntities: new Set(),
      arbitrationStatus: note,
    });
    this.playCameraSpeakerCue(floor, winnerId, 'wake');
  }

  private playCameraSpeakerCue(
    floor: FloorConfig,
    cameraId: string,
    cue: 'wake' | 'confirm' | 'timeout',
    presetOverride?: BeepSoundPreset | null,
  ): void {
    const cam = floor.cameras.find((c) => c.id === cameraId);
    if (!cam || cam.sourceType !== 'rtsp' || cam.speakerBeepEnabled === false) return;
    const preset: BeepSoundPreset = presetOverride ?? floor.speakerBeepPreset ?? 'classic';
    if (preset === 'silent') return;
    void this.deps
      .visionFetch(`/cameras/${encodeURIComponent(cameraId)}/speaker/beep`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ cue, preset, asyncPlay: true }),
      })
      .catch(() => {});
  }

  private async consumeVisionAudio(cameraId: string): Promise<void> {
    await this.deps
      .visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/consume`, {
        method: 'POST',
        signal: AbortSignal.timeout(1500),
      })
      .catch(() => {});
  }

  private async extendVisionAudio(cameraId: string, extraSec: number): Promise<void> {
    await this.deps
      .visionFetch(`/cameras/${encodeURIComponent(cameraId)}/audio/extend`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(1500),
        body: JSON.stringify({ extraSec }),
      })
      .catch(() => {});
  }

  private async callTelemetryStep(
    floor: FloorConfig,
    cam: CameraConfig,
    triggered = false,
  ): Promise<{
    imageLandmarks: Array<[number, number, number]> | null;
    hipRelativeLandmarks: Array<[number, number, number]> | null;
    roomSpaceLandmarks: Array<[number, number, number]> | null;
    poseConfidence: number | null;
    localizationMethod:
      | 'floor_anchor'
      | 'pnp_fallback'
      | 'upper_body_scale'
      | 'hand_finger_gun'
      | 'center_fallback'
      | 'simulated'
      | 'none';
    pointingRay: { origin: [number, number, number]; direction: [number, number, number] } | null;
    armDebug?: TelemetryFrame['armDebug'];
    activeClapCount?: number | null;
    frameSeq: number;
    timestampMonotonicMs: number;
  } | null> {
    const cal = cam.calibrationId ? this.deps.store.getCalibration(cam.calibrationId) : null;
    const bounds = computeFloorBounds(
      floor.walls,
      floor.rooms,
      floor.lights,
      floor.defaultCeilingHeightM,
    );
    const stepBody = JSON.stringify({
      cameraId: cam.id,
      roomId: floor.floorId,
      roomDimensions: [bounds.widthX, bounds.depthY, bounds.maxH],
      floorBounds: [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, bounds.maxH],
      lights: floor.lights,
      calibration: cal,
      inferenceEnabled: true,
      clapGated: false,
      triggered,
      fingerGunFallback: floor.fingerGunFallback ?? true,
      minElbowAngleDeg: floor.minElbowAngleDeg,
      minForearmPitchDeg: floor.minForearmPitchDeg,
      minForearmLengthM: floor.minForearmLengthM,
      minArmVisibility: floor.minArmVisibility,
    });

    let res = await this.deps.visionFetch('/telemetry/step', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2500),
      body: stepBody,
    });
    if (res.status === 404) {
      await this.deps.ensureCameraSynced(cam.id);
      res = await this.deps.visionFetch('/telemetry/step', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(2500),
        body: stepBody,
      });
    }
    if (!res.ok) return null;
    return (await res.json()) as {
      imageLandmarks: Array<[number, number, number]> | null;
      hipRelativeLandmarks: Array<[number, number, number]> | null;
      roomSpaceLandmarks: Array<[number, number, number]> | null;
      poseConfidence: number | null;
      localizationMethod:
        | 'floor_anchor'
        | 'pnp_fallback'
        | 'upper_body_scale'
        | 'hand_finger_gun'
        | 'center_fallback'
        | 'simulated'
        | 'none';
      pointingRay: { origin: [number, number, number]; direction: [number, number, number] } | null;
      armDebug?: TelemetryFrame['armDebug'];
      activeClapCount?: number | null;
      frameSeq: number;
      timestampMonotonicMs: number;
    };
  }

  private sendFrameToSubscribers(subs: FloorSubscriber[], frame: TelemetryFrame): void {
    const json = JSON.stringify(frame);
    for (const sub of subs) {
      if (sub.socket.readyState === 1 && sub.socket.bufferedAmount < 256 * 1024) {
        sub.socket.send(json);
      }
    }
  }

  private async stepFloorsLoop(): Promise<void> {
    try {
      const now = Date.now();
      const floors = this.deps.store.listFloors();

      // Group active WebSocket subscribers by floorId
      const subsByFloor = new Map<string, FloorSubscriber[]>();
      for (const sub of this.subscribers.values()) {
        if (sub.socket.readyState !== 1) continue;
        if (!subsByFloor.has(sub.floorId)) subsByFloor.set(sub.floorId, []);
        subsByFloor.get(sub.floorId)!.push(sub);
      }

      for (const { floor, version } of floors) {
        const floorSubs = subsByFloor.get(floor.floorId) ?? [];
        const session = this.activeSessions.get(floor.floorId);

        // Expire completed clap session
        if (session && now >= session.expiresAtMs) {
          if (session.sessionToggledEntities.size === 0) {
            this.playCameraSpeakerCue(floor, session.activeCameraId, 'timeout');
          }
          void this.consumeVisionAudio(session.activeCameraId);
          this.activeSessions.delete(floor.floorId);
        }

        const liveSession = this.activeSessions.get(floor.floorId);
        if (liveSession) {
          await this.processActiveClapSession(floor, version, liveSession, floorSubs);
          continue;
        }

        // No active clap session: process any "Test Aim (Always On)" subscribers
        const alwaysOnSubs = floorSubs.filter((s) => s.inferenceEnabled && !s.clapGated);
        if (alwaysOnSubs.length > 0) {
          const byCam = new Map<string, FloorSubscriber[]>();
          for (const sub of alwaysOnSubs) {
            const cam = floor.cameras.find((c) => c.id === sub.selectedCameraId) ?? floor.cameras[0];
            if (!cam) continue;
            if (!byCam.has(cam.id)) byCam.set(cam.id, []);
            byCam.get(cam.id)!.push(sub);
          }
          for (const [camId, camSubs] of byCam.entries()) {
            const cam = floor.cameras.find((c) => c.id === camId);
            if (!cam) continue;
            await this.processAlwaysOnCamera(floor, version, cam, camSubs);
          }
        }

        // Send periodic lightweight idle frames to clap-gated/paused subscribers
        const idleSubs = floorSubs.filter((s) => !s.inferenceEnabled || s.clapGated);
        for (const sub of idleSubs) {
          if (now - sub.lastSentIdleAt >= 450) {
            sub.lastSentIdleAt = now;
            const cam = floor.cameras.find((c) => c.id === sub.selectedCameraId) ?? floor.cameras[0];
            const cal = cam?.calibrationId ? this.deps.store.getCalibration(cam.calibrationId) : null;
            this.sendFrameToSubscribers([sub], {
              sessionId: 'floor-idle',
              roomId: floor.floorId,
              floorId: floor.floorId,
              cameraId: cam?.id ?? sub.selectedCameraId,
              activeCameraId: cam?.id,
              configVersion: version,
              calibrationVersion: cal?.version ?? null,
              timestampMonotonicMs: performance.now(),
              sessionStartUtc: new Date().toISOString(),
              frameSeq: 0,
              sourceTimestampMs: null,
              samplingIntervalMs: null,
              imageLandmarks: null,
              hipRelativeLandmarks: null,
              roomSpaceLandmarks: null,
              poseConfidence: null,
              localizationMethod: 'none',
              pointingRay: null,
              candidateScores: [],
              selectedEntityId: null,
              triggerStatus: 'idle',
              multiPointActive: false,
              sessionToggledEntities: [],
              listenRemainingSec: 0,
              arbitrationStatus: null,
            });
          }
        }
      }
    } catch {
      // Keep loop resilient if vision worker is temporarily unavailable
    } finally {
      this.scheduleStepLoop(100);
    }
  }

  private async processActiveClapSession(
    floor: FloorConfig,
    configVersion: number,
    session: ActiveFloorSession,
    floorSubs: FloorSubscriber[],
  ): Promise<void> {
    const cam = floor.cameras.find((c) => c.id === session.activeCameraId) ?? floor.cameras[0];
    if (!cam) {
      this.activeSessions.delete(floor.floorId);
      return;
    }

    const step = await this.callTelemetryStep(floor, cam, true);
    if (!step) return;

    // Pose fallback: if winning mic's camera sees no person for ~0.8s, hand off to next camera on floor
    if (!step.roomSpaceLandmarks) {
      session.noPoseTicks += 1;
      if (session.noPoseTicks >= 8 && session.candidateQueue.length > 0) {
        const nextCamId = session.candidateQueue.shift()!;
        const nextCam = floor.cameras.find((c) => c.id === nextCamId);
        if (nextCam) {
          session.activeCameraId = nextCam.id;
          session.noPoseTicks = 0;
          session.stableEntity = null;
          session.stableFrames = 0;
          session.arbitrationStatus = `Fallback → ${nextCam.name} (no person seen on ${cam.name})`;
        }
      }
    } else {
      session.noPoseTicks = 0;
    }

    const cal = cam.calibrationId ? this.deps.store.getCalibration(cam.calibrationId) : null;
    const prevTs = this.lastSessionTs.get(floor.floorId) ?? 0;
    const deltaMs = prevTs > 0 ? step.timestampMonotonicMs - prevTs : null;
    const samplingIntervalMs = deltaMs !== null && deltaMs >= 0 ? Number(deltaMs.toFixed(1)) : null;
    this.lastSessionTs.set(floor.floorId, step.timestampMonotonicMs);

    let candidateScores: TelemetryFrame['candidateScores'] = [];
    let selectedEntityId: string | null = null;
    let triggerStatus: TelemetryFrame['triggerStatus'] = 'tracking';

    if (step.pointingRay) {
      const selection = selectPointingTarget(
        step.pointingRay.origin,
        step.pointingRay.direction,
        floor.lights,
        floor.acceptanceHalfAngleDeg,
        3.0,
        floor.walls,
        floor.defaultCeilingHeightM,
      );
      candidateScores = selection.candidates;
      selectedEntityId = selection.selectedEntityId;
      triggerStatus = selection.status;

      const alreadyToggledInSession =
        selectedEntityId !== null &&
        floor.multiPointMode &&
        session.sessionToggledEntities.has(selectedEntityId);

      if (selectedEntityId && !alreadyToggledInSession && selectedEntityId === session.stableEntity) {
        session.stableFrames += 1;
      } else {
        session.stableEntity = alreadyToggledInSession ? null : selectedEntityId;
        session.stableFrames = selectedEntityId && !alreadyToggledInSession ? 1 : 0;
      }

      const targetLight = floor.lights.find((l) => l.id === selection.selectedLightId);
      const requiredClaps = targetLight?.clapCountOverride ?? floor.clapCount;
      const actionMode = targetLight?.actionOverride ?? floor.clapAction;
      const clapCountMatches = session.activeClapCount === requiredClaps;
      const nowMs = Date.now();
      const cooldownKey = `${floor.floorId}:${selectedEntityId}`;
      const prevGlobalToggle = this.globalLastToggleAt.get(cooldownKey) ?? 0;

      if (
        selectedEntityId &&
        !alreadyToggledInSession &&
        clapCountMatches &&
        session.stableFrames >= floor.dwellFrames &&
        nowMs - prevGlobalToggle > 1500
      ) {
        this.globalLastToggleAt.set(cooldownKey, nowMs);
        session.stableFrames = 0;

        if (floor.multiPointMode) {
          session.sessionToggledEntities.add(selectedEntityId);
          session.expiresAtMs = Math.max(
            session.expiresAtMs,
            nowMs + floor.multiPointExtendSec * 1000,
          );
          await this.extendVisionAudio(session.activeCameraId, floor.multiPointExtendSec);
        } else {
          await this.consumeVisionAudio(session.activeCameraId);
          this.activeSessions.delete(floor.floorId);
        }

        const evt = await this.deps.triggerHomeAssistantToggle(floor, selectedEntityId, actionMode);
        if (evt.status === 'sent' || evt.dryRun) {
          this.playCameraSpeakerCue(
            floor,
            session.activeCameraId,
            'confirm',
            targetLight?.beepPresetOverride,
          );
        }
        triggerStatus = evt.dryRun
          ? 'dry_run_toggled'
          : evt.status === 'sent'
            ? 'ha_toggled'
            : 'ha_error';
      }
    } else {
      session.stableEntity = null;
      session.stableFrames = 0;
    }

    const remainingSec = Math.max(0, (session.expiresAtMs - Date.now()) / 1000);
    const frame: TelemetryFrame = {
      sessionId: `floor-${floor.floorId}`,
      roomId: floor.floorId,
      floorId: floor.floorId,
      cameraId: cam.id,
      activeCameraId: cam.id,
      configVersion,
      calibrationVersion: cal?.version ?? null,
      timestampMonotonicMs: step.timestampMonotonicMs,
      sessionStartUtc: new Date(session.startedAtMs).toISOString(),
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
      armDebug: step.armDebug,
      selectedEntityId,
      triggerStatus,
      multiPointActive: floor.multiPointMode,
      sessionToggledEntities: Array.from(session.sessionToggledEntities),
      listenRemainingSec: Number(remainingSec.toFixed(2)),
      arbitrationStatus: session.arbitrationStatus,
    };

    this.sendFrameToSubscribers(
      floorSubs.filter((s) => s.inferenceEnabled),
      frame,
    );
  }

  private async processAlwaysOnCamera(
    floor: FloorConfig,
    configVersion: number,
    cam: CameraConfig,
    subs: FloorSubscriber[],
  ): Promise<void> {
    const step = await this.callTelemetryStep(floor, cam, true);
    if (!step) return;

    const cal = cam.calibrationId ? this.deps.store.getCalibration(cam.calibrationId) : null;
    const key = `${floor.floorId}:${cam.id}`;
    const prevTs = this.lastSessionTs.get(key) ?? 0;
    const deltaMs = prevTs > 0 ? step.timestampMonotonicMs - prevTs : null;
    const samplingIntervalMs = deltaMs !== null && deltaMs >= 0 ? Number(deltaMs.toFixed(1)) : null;
    this.lastSessionTs.set(key, step.timestampMonotonicMs);

    let candidateScores: TelemetryFrame['candidateScores'] = [];
    let selectedEntityId: string | null = null;
    let triggerStatus: TelemetryFrame['triggerStatus'] = 'tracking';
    const leadSub = subs[0];

    if (step.pointingRay) {
      const selection = selectPointingTarget(
        step.pointingRay.origin,
        step.pointingRay.direction,
        floor.lights,
        floor.acceptanceHalfAngleDeg,
        3.0,
        floor.walls,
        floor.defaultCeilingHeightM,
      );
      candidateScores = selection.candidates;
      selectedEntityId = selection.selectedEntityId;
      triggerStatus = selection.status;

      if (selectedEntityId && selectedEntityId === leadSub.stableEntity) {
        leadSub.stableFrames += 1;
      } else {
        leadSub.stableEntity = selectedEntityId;
        leadSub.stableFrames = selectedEntityId ? 1 : 0;
      }

      const nowMs = Date.now();
      const cooldownKey = `${floor.floorId}:${selectedEntityId}`;
      const prevGlobalToggle = this.globalLastToggleAt.get(cooldownKey) ?? 0;
      const targetLight = floor.lights.find((l) => l.id === selection.selectedLightId);
      const actionMode = targetLight?.actionOverride ?? floor.clapAction;

      if (
        selectedEntityId &&
        leadSub.stableFrames >= floor.dwellFrames &&
        nowMs - prevGlobalToggle > 4000
      ) {
        this.globalLastToggleAt.set(cooldownKey, nowMs);
        leadSub.stableFrames = 0;
        const evt = await this.deps.triggerHomeAssistantToggle(floor, selectedEntityId, actionMode);
        triggerStatus = evt.dryRun
          ? 'dry_run_toggled'
          : evt.status === 'sent'
            ? 'ha_toggled'
            : 'ha_error';
      }
    } else {
      leadSub.stableEntity = null;
      leadSub.stableFrames = 0;
    }

    const frame: TelemetryFrame = {
      sessionId: `always-on-${cam.id}`,
      roomId: floor.floorId,
      floorId: floor.floorId,
      cameraId: cam.id,
      activeCameraId: cam.id,
      configVersion,
      calibrationVersion: cal?.version ?? null,
      timestampMonotonicMs: step.timestampMonotonicMs,
      sessionStartUtc: new Date().toISOString(),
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
      armDebug: step.armDebug,
      selectedEntityId,
      triggerStatus,
      multiPointActive: false,
      sessionToggledEntities: [],
      listenRemainingSec: 0,
      arbitrationStatus: null,
    };

    this.sendFrameToSubscribers(subs, frame);
  }
}
