import { useEffect, useState } from 'react';
import { AlertTriangle, Hand, Mic, Pause, Play, RotateCcw, ShieldAlert, Volume2 } from 'lucide-react';
import {
  BEEP_SOUND_PRESETS,
  type AudioTriggerMode,
  type BeepSoundPreset,
  type FloorConfig,
  type LightActionMode,
  type TelemetryFrame,
} from '@smartlytze/contracts';
import { apiUrl } from '../api';
import { NumberInput } from './NumberInput';
import { ToggleSwitch } from './ToggleSwitch';

interface HaEvent {
  id: number;
  roomId: string;
  entityId: string;
  action: string;
  dryRun: boolean;
  status: string;
  detail: string;
  createdAt: string;
}

interface CameraAudioStatus {
  cameraId: string;
  enabled: boolean;
  connected: boolean;
  rmsDb: number;
  noiseFloorDb: number;
  pendingClaps: number;
  requiredClaps?: number;
  activeClapCount?: number | null;
  triggerCount: number;
  inferenceActive: boolean;
  activeRemainingSec: number;
}

interface FloorAudioSummary {
  floorId: string;
  activeSession: {
    activeCameraId: string;
    activeClapCount: number;
    remainingSec: number;
    toggledEntities: string[];
    arbitrationStatus: string;
  } | null;
  cameras: CameraAudioStatus[];
}

interface Props {
  floor: FloorConfig;
  selectedCameraId: string | null;
  liveTelemetry: TelemetryFrame | null;
  inferenceEnabled: boolean;
  onToggleInference: (enabled: boolean) => void;
  clapGated: boolean;
  onToggleClapGated: (gated: boolean) => void;
  onUpdateFloor: (patch: Partial<FloorConfig>) => void;
}

function formatActionLabel(action: string): string {
  if (action.endsWith('.turn_off')) return 'Turned Off';
  if (action.endsWith('.turn_on')) return 'Turned On';
  return 'Toggled';
}

export function ControlPanel({
  floor,
  selectedCameraId,
  liveTelemetry,
  inferenceEnabled,
  onToggleInference,
  clapGated,
  onToggleClapGated,
  onUpdateFloor,
}: Props) {
  const [haEvents, setHaEvents] = useState<HaEvent[]>([]);
  const [floorAudio, setFloorAudio] = useState<FloorAudioSummary | null>(null);
  const [beepingCue, setBeepingCue] = useState<'wake' | 'confirm' | null>(null);
  const [beepNotice, setBeepNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const activeCam = floor.cameras.find((c) => c.id === selectedCameraId) ?? floor.cameras[0];
  const rtspCam = (activeCam?.sourceType === 'rtsp' ? activeCam : floor.cameras.find((c) => c.sourceType === 'rtsp')) ?? null;
  const activeBeepPreset: BeepSoundPreset = floor.speakerBeepPreset ?? 'classic';

  useEffect(() => {
    let cancelled = false;
    let timerId: number | null = null;
    const loadEvents = async () => {
      try {
        const res = await fetch(apiUrl('/api/ha/events'));
        if (res.ok && !cancelled) {
          const data = await res.json();
          const all = (data.events as HaEvent[]) ?? [];
          setHaEvents(all.filter((e) => e.roomId === floor.floorId));
        }
      } catch {
        // Ignore transient poll errors
      } finally {
        if (!cancelled) {
          timerId = window.setTimeout(() => void loadEvents(), 2500);
        }
      }
    };
    void loadEvents();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [floor.floorId]);

  useEffect(() => {
    setFloorAudio(null);
    let cancelled = false;
    let timerId: number | null = null;
    const poll = async () => {
      try {
        const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/audio/status`));
        if (res.ok && !cancelled) {
          setFloorAudio(await res.json());
        }
      } catch {
        // Ignore transient poll errors
      } finally {
        if (!cancelled) {
          timerId = window.setTimeout(() => void poll(), 500);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [floor.floorId]);

  const handleSimulateClap = async () => {
    if (!activeCam) return;
    try {
      const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/audio/test-clap`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cameraId: activeCam.id, clapCount: floor.clapCount }),
      });
      if (res.ok) {
        setFloorAudio(await res.json());
      }
    } catch {
      // Ignore network failure on manual test trigger
    }
  };

  const handlePreviewBeep = async (cue: 'wake' | 'confirm') => {
    if (!rtspCam || activeBeepPreset === 'silent') return;
    setBeepingCue(cue);
    setBeepNotice(null);
    try {
      const res = await fetch(apiUrl(`/api/cameras/${encodeURIComponent(rtspCam.id)}/speaker/beep`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cue, preset: activeBeepPreset, asyncPlay: false }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        const label = BEEP_SOUND_PRESETS.find((p) => p.value === activeBeepPreset)?.label ?? activeBeepPreset;
        setBeepNotice({
          ok: true,
          text: `Played ${cue} (${label}) on ${rtspCam.name}`,
        });
      } else {
        setBeepNotice({
          ok: false,
          text: data.error ?? data.detail ?? `Beep failed (HTTP ${res.status})`,
        });
      }
    } catch (err) {
      setBeepNotice({ ok: false, text: `Beep request failed: ${String(err)}` });
    } finally {
      setBeepingCue(null);
    }
  };

  const audioStatus = floorAudio?.cameras.find((c) => c.cameraId === activeCam?.id) ?? null;
  const activeSession = floorAudio?.activeSession ?? null;
  const topCandidate = liveTelemetry?.candidateScores?.[0];
  const targetLight = liveTelemetry?.selectedEntityId
    ? ((topCandidate && topCandidate.entityId === liveTelemetry.selectedEntityId
        ? floor.lights.find((l) => l.id === topCandidate.lightId)
        : null) ?? floor.lights.find((l) => l.entityId === liveTelemetry.selectedEntityId))
    : null;
  const presetWindows = [3, 5, 7, 10, 15];
  const windowOptions = presetWindows.includes(floor.listenWindowSec)
    ? presetWindows
    : [...presetWindows, floor.listenWindowSec].sort((a, b) => a - b);

  return (
    <>
      <div className="card">
        <div className="card-title">
          <span>How Tracking Activates</span>
          <button
            className={`btn ${inferenceEnabled ? '' : 'primary'}`}
            onClick={() => onToggleInference(!inferenceEnabled)}
          >
            {inferenceEnabled ? <Pause size={14} /> : <Play size={14} />}
            {inferenceEnabled ? 'Pause' : 'Resume'}
          </button>
        </div>

        <div className="segmented">
          <button
            type="button"
            className={`seg-btn ${clapGated ? 'active' : ''}`}
            onClick={() => onToggleClapGated(true)}
          >
            Clap-Activated
          </button>
          <button
            type="button"
            className={`seg-btn ${!clapGated ? 'active' : ''}`}
            onClick={() => onToggleClapGated(false)}
          >
            Test Aim (Always On)
          </button>
        </div>

        <div className="muted">
          {clapGated
            ? floor.multiPointMode
              ? `Clap ${floor.clapCount}× to aim across multiple lights—each toggled light extends the window by +${floor.multiPointExtendSec}s and locks out until you lower your arm.`
              : `Stays idle until you ${floor.audioTriggerMode === 'snaps_and_claps' ? 'snap or clap' : 'clap'} ${floor.clapCount}× (loudest mic on floor wins), then tracks your aim for ${floor.listenWindowSec}s.`
            : 'Tracks your pointing continuously without clapping—great for checking aim while setting up.'}
        </div>

        {!clapGated && !floor.dryRun && (
          <div className="banner-warn">
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <strong>Live Mode + Always-On Tracking:</strong> Pointing at a light will control it
              immediately without clapping.
            </div>
            <button
              className="btn"
              style={{ flexShrink: 0 }}
              onClick={() => onUpdateFloor({ dryRun: true })}
            >
              Safe Test Mode
            </button>
          </div>
        )}

        {activeCam && (
          <div
            className={`pill ${activeSession || audioStatus?.inferenceActive ? 'ok' : ''}`}
            style={{ borderRadius: 8, padding: '8px 10px', justifyContent: 'space-between', width: '100%' }}
          >
            <span className="row" style={{ gap: 6 }}>
              <Mic size={14} />
              <span>
                {activeSession
                  ? `${activeSession.arbitrationStatus} • ${activeSession.remainingSec}s left`
                  : audioStatus?.inferenceActive
                    ? `Aiming (${audioStatus.activeRemainingSec}s left${audioStatus.activeClapCount ? ` • ${audioStatus.activeClapCount} claps` : ''})`
                    : audioStatus?.connected
                      ? `Waiting for ${floor.clapCount} claps (${audioStatus.pendingClaps}/${floor.clapCount})`
                      : `${floor.cameras.length} camera(s) listening on floor`}
              </span>
            </span>
            <button
              className="btn"
              style={{ padding: '4px 9px', minHeight: 28, fontSize: 12 }}
              onClick={() => void handleSimulateClap()}
            >
              Test Clap
            </button>
          </div>
        )}

        {activeSession && activeSession.toggledEntities.length > 0 && (
          <div className="row" style={{ gap: 6 }}>
            <span className="muted">Chain toggled:</span>
            {activeSession.toggledEntities.map((eid) => (
              <span key={eid} className="pill ok mono">
                {eid}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <span>Floor Clap &amp; Pointing Rules</span>
          <span className={`pill ${floor.dryRun ? 'warn' : 'ok'}`}>
            {floor.dryRun ? 'Safe Test Mode' : 'Live Home Assistant'}
          </span>
        </div>

        <div className="segmented">
          <button
            type="button"
            className={`seg-btn ${!floor.multiPointMode ? 'active' : ''}`}
            onClick={() => onUpdateFloor({ multiPointMode: false })}
          >
            Single Light
          </button>
          <button
            type="button"
            className={`seg-btn ${floor.multiPointMode ? 'active' : ''}`}
            onClick={() => onUpdateFloor({ multiPointMode: true })}
          >
            Multi-Point Chain
          </button>
        </div>

        <div className="grid-3">
          <label className="field">
            Claps / Snaps Needed
            <select
              value={floor.clapCount}
              onChange={(e) => onUpdateFloor({ clapCount: Number(e.target.value) })}
            >
              <option value={2}>2 triggers</option>
              <option value={3}>3 triggers</option>
              <option value={4}>4 triggers</option>
              <option value={5}>5 triggers</option>
            </select>
          </label>
          <label className="field">
            Aim Window
            <select
              value={floor.listenWindowSec}
              onChange={(e) => onUpdateFloor({ listenWindowSec: Number(e.target.value) })}
            >
              {windowOptions.map((sec) => (
                <option key={sec} value={sec}>
                  {sec} sec
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Default Action
            <select
              value={floor.clapAction}
              onChange={(e) => onUpdateFloor({ clapAction: e.target.value as LightActionMode })}
            >
              <option value="toggle">Toggle On/Off</option>
              <option value="turn_on">Turn On Only</option>
              <option value="turn_off">Turn Off Only</option>
            </select>
          </label>
        </div>

        <div className="grid-3">
          <label className="field">
            Trigger Sound
            <select
              value={floor.audioTriggerMode ?? 'snaps_and_claps'}
              onChange={(e) =>
                onUpdateFloor({ audioTriggerMode: e.target.value as AudioTriggerMode })
              }
            >
              <option value="snaps_and_claps">Snaps &amp; Claps</option>
              <option value="claps">Claps Only</option>
            </select>
          </label>
          <label className="field">
            Snap/Clap Sensitivity ({Math.round((floor.audioSensitivity ?? 0.65) * 100)}%)
            <input
              type="range"
              min={0.1}
              max={1.0}
              step={0.05}
              value={floor.audioSensitivity ?? 0.65}
              onChange={(e) => onUpdateFloor({ audioSensitivity: Number(e.target.value) })}
            />
          </label>
          <div className="field">
            <span>Finger-Gun Fallback</span>
            <ToggleSwitch
              checked={floor.fingerGunFallback ?? true}
              onChange={(v) => onUpdateFloor({ fingerGunFallback: v })}
              offLabel="Arm Only"
              onLabel="Finger-Gun"
            />
          </div>
        </div>

        <label className="field">
          Camera Beep Sound
          <div className="row">
            <select
              value={activeBeepPreset}
              onChange={(e) => {
                setBeepNotice(null);
                onUpdateFloor({ speakerBeepPreset: e.target.value as BeepSoundPreset });
              }}
              style={{ flex: 1, minWidth: 0 }}
            >
              {BEEP_SOUND_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
            {rtspCam && (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={beepingCue !== null || activeBeepPreset === 'silent'}
                  onClick={() => void handlePreviewBeep('wake')}
                  title={`Test wake sound on ${rtspCam.name}`}
                >
                  <Volume2 size={14} /> {beepingCue === 'wake' ? 'Playing...' : 'Test Wake'}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={beepingCue !== null || activeBeepPreset === 'silent'}
                  onClick={() => void handlePreviewBeep('confirm')}
                  title={`Test confirm sound on ${rtspCam.name}`}
                >
                  <Volume2 size={14} /> {beepingCue === 'confirm' ? 'Playing...' : 'Test Confirm'}
                </button>
              </>
            )}
          </div>
        </label>

        {beepNotice && (
          <div className={`pill ${beepNotice.ok ? 'ok' : 'err'}`} style={{ borderRadius: 8, padding: '6px 10px' }}>
            {beepNotice.text}
          </div>
        )}

        {floor.multiPointMode && (
          <label className="field">
            Chain Extension Per Light
            <select
              value={floor.multiPointExtendSec}
              onChange={(e) => onUpdateFloor({ multiPointExtendSec: Number(e.target.value) })}
            >
              <option value={2}>+2 sec per light</option>
              <option value={3.5}>+3.5 sec per light</option>
              <option value={5}>+5 sec per light</option>
              <option value={7}>+7 sec per light</option>
            </select>
          </label>
        )}

        <div className="muted">
          You can override the clap count, action, or confirm beep for any individual light in the <b>Floor &amp; Lights</b> tab.
        </div>

        <details>
          <summary className="details-summary">Pointing Pose &amp; Forearm Sensitivity</summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
            <div className="muted">
              Uses your <b>forearm direction</b> (elbow → wrist) regardless of upper-arm position.
              Set <b>Min Elbow Angle</b> to <code>0</code> to ignore upper-arm bend completely.
            </div>
            <div className="grid-2">
              <label className="field">
                Min Elbow Angle (° • 0 = off)
                <NumberInput
                  min={0}
                  max={170}
                  decimals={0}
                  value={floor.minElbowAngleDeg}
                  onChange={(val) => onUpdateFloor({ minElbowAngleDeg: val })}
                />
              </label>
              <label className="field">
                Min Forearm Pitch (°)
                <NumberInput
                  min={-75}
                  max={45}
                  decimals={0}
                  value={floor.minForearmPitchDeg}
                  onChange={(val) => onUpdateFloor({ minForearmPitchDeg: val })}
                />
              </label>
            </div>
            <div className="grid-3">
              <label className="field">
                Min Forearm Len (m)
                <NumberInput
                  min={0.01}
                  max={0.3}
                  decimals={3}
                  value={floor.minForearmLengthM}
                  onChange={(val) => onUpdateFloor({ minForearmLengthM: val })}
                />
              </label>
              <label className="field">
                Arm Conf (0.05–0.8)
                <NumberInput
                  min={0.05}
                  max={0.8}
                  decimals={2}
                  value={floor.minArmVisibility}
                  onChange={(val) => onUpdateFloor({ minArmVisibility: val })}
                />
              </label>
              <label className="field">
                Hold Frames
                <NumberInput
                  integer
                  min={1}
                  max={12}
                  value={floor.dwellFrames}
                  onChange={(val) => onUpdateFloor({ dwellFrames: val })}
                />
              </label>
            </div>

            {liveTelemetry?.armDebug && liveTelemetry.armDebug.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {liveTelemetry.armDebug.map((a) => (
                  <div
                    key={a.arm}
                    className={`pill ${a.accepted ? 'ok' : ''}`}
                    style={{ borderRadius: 8, padding: '6px 8px', justifyContent: 'space-between', width: '100%' }}
                  >
                    <span className="mono">
                      <b>{a.arm.toUpperCase()}</b>: elbow {a.elbowAngleDeg}° • pitch {a.forearmPitchDeg}° • len {a.forearmLengthM}m • vis {a.visibility}
                    </span>
                    <span className="mono" style={{ opacity: 0.9 }}>
                      {a.accepted ? 'ACTIVE' : a.reason}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="muted">
                Pitch: −90° = straight down, 0° = level, +45° = angled up.
              </span>
              <button
                type="button"
                className="btn"
                style={{ padding: '4px 9px', fontSize: 12 }}
                onClick={() =>
                  onUpdateFloor({
                    minElbowAngleDeg: 35,
                    minForearmPitchDeg: -35,
                    minForearmLengthM: 0.06,
                    minArmVisibility: 0.2,
                    dwellFrames: 4,
                  })
                }
              >
                <RotateCcw size={12} /> Defaults
              </button>
            </div>
          </div>
        </details>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Current Aim Status</span>
          <Hand size={15} />
        </div>

        {!inferenceEnabled ? (
          <div className="muted">Tracking is paused.</div>
        ) : liveTelemetry?.triggerStatus === 'ha_error' ? (
          <div className="pill err" style={{ borderRadius: 8, padding: 10 }}>
            Home Assistant command failed — check connection &amp; token in Settings.
          </div>
        ) : liveTelemetry?.triggerStatus === 'ambiguous' ? (
          <div className="pill warn" style={{ borderRadius: 8, padding: 10 }}>
            Multiple lights are too close in your aim cone — point more directly at one fixture.
          </div>
        ) : targetLight ? (
          <div className="pill ok" style={{ borderRadius: 8, padding: 10 }}>
            Aiming at <b>{targetLight.name}</b> ({targetLight.entityId})
          </div>
        ) : liveTelemetry?.pointingRay ? (
          <div className="muted">Pointing detected—aim at a light fixture on the floorplan.</div>
        ) : (
          <div className="muted">
            {clapGated && !audioStatus?.inferenceActive && !activeSession
              ? `Idle—${floor.audioTriggerMode === 'snaps_and_claps' ? 'snap or clap' : 'clap'} ${floor.clapCount} times and point at a light.`
              : 'Raise an arm (or point a finger-gun) toward a light.'}
          </div>
        )}

        {liveTelemetry && liveTelemetry.candidateScores.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {liveTelemetry.candidateScores.slice(0, 4).map((c) => {
              const l = floor.lights.find((x) => x.id === c.lightId);
              return (
                <div
                  key={c.lightId}
                  className={`pill ${c.withinCone ? 'ok' : c.occludedByWall ? 'warn' : ''}`}
                  style={{ justifyContent: 'space-between', width: '100%' }}
                >
                  <span>{l?.name ?? c.entityId}</span>
                  <span className="mono">
                    {c.occludedByWall
                      ? 'BLOCKED BY WALL'
                      : `${c.angleDeg}° away ${c.withinCone ? '• IN CONE' : ''}`}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <span>Recent Light Activity</span>
          {floor.dryRun && (
            <span className="row muted" style={{ fontSize: 12 }}>
              <ShieldAlert size={13} /> Safe Test Mode
            </span>
          )}
        </div>
        {haEvents.length === 0 && (
          <div className="muted">No light actions triggered yet.</div>
        )}
        {haEvents.slice(0, 6).map((ev) => (
          <div key={ev.id} className="list-item" style={{ cursor: 'default' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                {formatActionLabel(ev.action)} • <span className="mono">{ev.entityId}</span>
              </div>
              <div className="muted">{ev.detail}</div>
            </div>
            <span
              className={`pill ${
                ev.dryRun ? 'warn' : ev.status === 'sent' ? 'ok' : 'err'
              }`}
            >
              {ev.dryRun ? 'TEST' : ev.status.toUpperCase()}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}
