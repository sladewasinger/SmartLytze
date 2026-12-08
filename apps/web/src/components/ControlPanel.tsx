import { useEffect, useState } from 'react';
import { AlertTriangle, Hand, Mic, Pause, Play, RotateCcw, ShieldAlert } from 'lucide-react';
import type { LightActionMode, RoomConfig, TelemetryFrame } from '@smartlytze/contracts';
import { NumberInput } from './NumberInput';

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

interface AudioStatus {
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

interface Props {
  room: RoomConfig;
  selectedCameraId: string | null;
  liveTelemetry: TelemetryFrame | null;
  inferenceEnabled: boolean;
  onToggleInference: (enabled: boolean) => void;
  clapGated: boolean;
  onToggleClapGated: (gated: boolean) => void;
  onUpdateRoom: (patch: Partial<RoomConfig>) => void;
}

function formatActionLabel(action: string): string {
  if (action.endsWith('.turn_off')) return 'Turned Off';
  if (action.endsWith('.turn_on')) return 'Turned On';
  return 'Toggled';
}

export function ControlPanel({
  room,
  selectedCameraId,
  liveTelemetry,
  inferenceEnabled,
  onToggleInference,
  clapGated,
  onToggleClapGated,
  onUpdateRoom,
}: Props) {
  const [haEvents, setHaEvents] = useState<HaEvent[]>([]);
  const [audioStatus, setAudioStatus] = useState<AudioStatus | null>(null);

  const activeCam = room.cameras.find((c) => c.id === selectedCameraId) ?? room.cameras[0];

  useEffect(() => {
    let cancelled = false;
    let timerId: number | null = null;
    const loadEvents = async () => {
      try {
        const res = await fetch('/api/ha/events');
        if (res.ok && !cancelled) {
          const data = await res.json();
          const all = (data.events as HaEvent[]) ?? [];
          setHaEvents(all.filter((e) => e.roomId === room.roomId));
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
  }, [room.roomId]);

  useEffect(() => {
    if (!activeCam) {
      setAudioStatus(null);
      return;
    }
    setAudioStatus(null);
    let cancelled = false;
    let timerId: number | null = null;
    const poll = async () => {
      try {
        const res = await fetch(`/api/cameras/${encodeURIComponent(activeCam.id)}/audio/status`);
        if (res.ok && !cancelled) {
          setAudioStatus(await res.json());
        }
      } catch {
        // Ignore transient poll errors
      } finally {
        if (!cancelled) {
          timerId = window.setTimeout(() => void poll(), 600);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [activeCam?.id]);

  const handleSimulateClap = async () => {
    if (!activeCam) return;
    try {
      const res = await fetch(`/api/cameras/${encodeURIComponent(activeCam.id)}/audio/test-clap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clapCount: room.clapCount }),
      });
      if (res.ok) {
        setAudioStatus(await res.json());
      }
    } catch {
      // Ignore network failure on manual test trigger
    }
  };

  const topCandidate = liveTelemetry?.candidateScores?.[0];
  const targetLight = liveTelemetry?.selectedEntityId
    ? ((topCandidate && topCandidate.entityId === liveTelemetry.selectedEntityId
        ? room.lights.find((l) => l.id === topCandidate.lightId)
        : null) ?? room.lights.find((l) => l.entityId === liveTelemetry.selectedEntityId))
    : null;
  const presetWindows = [3, 5, 7, 10, 15];
  const windowOptions = presetWindows.includes(room.listenWindowSec)
    ? presetWindows
    : [...presetWindows, room.listenWindowSec].sort((a, b) => a - b);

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
            ? `Stays idle until you clap ${room.clapCount} times, then tracks your aim for ${room.listenWindowSec}s and stops after one light responds.`
            : 'Tracks your pointing continuously without clapping—great for checking aim while setting up.'}
        </div>

        {!clapGated && !room.dryRun && (
          <div className="banner-warn">
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <strong>Live Mode + Always-On Tracking:</strong> Pointing at a light will control it
              immediately without clapping.
            </div>
            <button
              className="btn"
              style={{ flexShrink: 0 }}
              onClick={() => onUpdateRoom({ dryRun: true })}
            >
              Safe Test Mode
            </button>
          </div>
        )}

        {activeCam && (
          <div
            className={`pill ${audioStatus?.inferenceActive ? 'ok' : ''}`}
            style={{ borderRadius: 8, padding: '8px 10px', justifyContent: 'space-between', width: '100%' }}
          >
            <span className="row" style={{ gap: 6 }}>
              <Mic size={14} />
              <span>
                {audioStatus?.inferenceActive
                  ? `Aiming (${audioStatus.activeRemainingSec}s left${audioStatus.activeClapCount ? ` • ${audioStatus.activeClapCount} claps` : ''})`
                  : audioStatus?.connected
                    ? `Waiting for ${room.clapCount} claps (${audioStatus.pendingClaps}/${room.clapCount})`
                    : `${activeCam.name} mic idle`}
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
      </div>

      <div className="card">
        <div className="card-title">
          <span>Room Clap Rules</span>
          <span className={`pill ${room.dryRun ? 'warn' : 'ok'}`}>
            {room.dryRun ? 'Safe Test Mode' : 'Live Home Assistant'}
          </span>
        </div>

        <div className="grid-3">
          <label className="field">
            Claps Needed
            <select
              value={room.clapCount}
              onChange={(e) => onUpdateRoom({ clapCount: Number(e.target.value) })}
            >
              <option value={2}>2 claps</option>
              <option value={3}>3 claps</option>
              <option value={4}>4 claps</option>
              <option value={5}>5 claps</option>
            </select>
          </label>
          <label className="field">
            Aim Window
            <select
              value={room.listenWindowSec}
              onChange={(e) => onUpdateRoom({ listenWindowSec: Number(e.target.value) })}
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
              value={room.clapAction}
              onChange={(e) => onUpdateRoom({ clapAction: e.target.value as LightActionMode })}
            >
              <option value="toggle">Toggle On/Off</option>
              <option value="turn_on">Turn On Only</option>
              <option value="turn_off">Turn Off Only</option>
            </select>
          </label>
        </div>

        <div className="muted">
          You can override the clap count or action for any individual light in the <b>Room &amp; Lights</b> tab.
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
                  value={room.minElbowAngleDeg}
                  onChange={(val) => onUpdateRoom({ minElbowAngleDeg: val })}
                />
              </label>
              <label className="field">
                Min Forearm Pitch (°)
                <NumberInput
                  min={-75}
                  max={45}
                  decimals={0}
                  value={room.minForearmPitchDeg}
                  onChange={(val) => onUpdateRoom({ minForearmPitchDeg: val })}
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
                  value={room.minForearmLengthM}
                  onChange={(val) => onUpdateRoom({ minForearmLengthM: val })}
                />
              </label>
              <label className="field">
                Arm Conf (0.05–0.8)
                <NumberInput
                  min={0.05}
                  max={0.8}
                  decimals={2}
                  value={room.minArmVisibility}
                  onChange={(val) => onUpdateRoom({ minArmVisibility: val })}
                />
              </label>
              <label className="field">
                Hold Frames
                <NumberInput
                  integer
                  min={1}
                  max={12}
                  value={room.dwellFrames}
                  onChange={(val) => onUpdateRoom({ dwellFrames: val })}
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
                  onUpdateRoom({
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
          <div className="muted">Pointing detected—aim at a light fixture inside the room box.</div>
        ) : (
          <div className="muted">
            {clapGated && !audioStatus?.inferenceActive
              ? `Idle—clap ${room.clapCount} times and point at a light.`
              : 'Raise and extend either arm to point at a light.'}
          </div>
        )}

        {liveTelemetry && liveTelemetry.candidateScores.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {liveTelemetry.candidateScores.slice(0, 4).map((c) => {
              const l = room.lights.find((x) => x.id === c.lightId);
              return (
                <div
                  key={c.lightId}
                  className={`pill ${c.withinCone ? 'ok' : ''}`}
                  style={{ justifyContent: 'space-between', width: '100%' }}
                >
                  <span>{l?.name ?? c.entityId}</span>
                  <span className="mono">
                    {c.angleDeg}° away {c.withinCone ? '• IN CONE' : ''}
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
          {room.dryRun && (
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
