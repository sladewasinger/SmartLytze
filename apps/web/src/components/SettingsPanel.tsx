import { useEffect, useState, type ChangeEvent } from 'react';
import {
  CircleDot,
  Download,
  Eye,
  EyeOff,
  Pause,
  Play,
  Plug,
  RefreshCw,
  SkipBack,
  SkipForward,
  Upload,
  Zap,
} from 'lucide-react';
import type { FloorConfig, TelemetryFrame } from '@smartlytze/contracts';
import { apiUrl } from '../api';

export interface HaLightOption {
  entityId: string;
  name: string;
  state: string;
}

interface ReplaySummary {
  sessionId: string;
  roomId: string;
  cameraId: string;
  frameCount: number;
  createdAt: string;
}

interface Props {
  floor: FloorConfig;
  selectedCameraId: string | null;
  liveTelemetry: TelemetryFrame | null;
  haLights: HaLightOption[];
  onRefreshHaLights: () => Promise<void>;
  onUpdateFloor: (patch: Partial<FloorConfig>) => void;
  onExportFloor: () => void;
  onImportFloor: (e: ChangeEvent<HTMLInputElement>) => void;
  onReplayFrame: (frame: TelemetryFrame | null) => void;
}

export function SettingsPanel({
  floor,
  selectedCameraId,
  liveTelemetry,
  haLights,
  onRefreshHaLights,
  onUpdateFloor,
  onExportFloor,
  onImportFloor,
  onReplayFrame,
}: Props) {
  const [haBaseUrl, setHaBaseUrl] = useState('http://homeassistant.local:8123');
  const [haToken, setHaToken] = useState('');
  const [showHaToken, setShowHaToken] = useState(false);
  const [hasToken, setHasToken] = useState(false);
  const [haStatus, setHaStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [testEntityId, setTestEntityId] = useState(floor.lights[0]?.entityId ?? '');
  const [busyHa, setBusyHa] = useState(false);

  const [recording, setRecording] = useState(false);
  const [recordedFrames, setRecordedFrames] = useState<TelemetryFrame[]>([]);
  const [replays, setReplays] = useState<ReplaySummary[]>([]);
  const [activeReplay, setActiveReplay] = useState<TelemetryFrame[]>([]);
  const [replayIdx, setReplayIdx] = useState(0);
  const [playingReplay, setPlayingReplay] = useState(false);

  const [poseVariant, setPoseVariant] = useState<'lite' | 'full' | 'heavy'>('full');
  const [poseDownloaded, setPoseDownloaded] = useState<string[]>([]);
  const [poseLoaded, setPoseLoaded] = useState<boolean | null>(null);
  const [poseDownloading, setPoseDownloading] = useState(false);
  const [poseError, setPoseError] = useState<string | null>(null);
  const [busyPoseModel, setBusyPoseModel] = useState(false);
  const [poseModelMsg, setPoseModelMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const applyPoseStatus = (data: Record<string, unknown>) => {
    if (data.modelVariant === 'lite' || data.modelVariant === 'full' || data.modelVariant === 'heavy') {
      setPoseVariant(data.modelVariant);
    }
    if (Array.isArray(data.downloadedVariants)) {
      setPoseDownloaded(data.downloadedVariants.filter((v): v is string => typeof v === 'string'));
    }
    if (typeof data.loaded === 'boolean') {
      setPoseLoaded(data.loaded);
    }
    if (typeof data.downloading === 'boolean') {
      setPoseDownloading(data.downloading);
    }
    setPoseError(typeof data.error === 'string' && data.error ? data.error : null);
  };

  const loadReplays = async () => {
    try {
      const res = await fetch(apiUrl('/api/replays'));
      if (res.ok) {
        const data = await res.json();
        setReplays(data.replays ?? []);
      }
    } catch {
      // Ignore transient replay load errors
    }
  };

  useEffect(() => {
    let cancelled = false;
    const loadHa = async () => {
      try {
        const res = await fetch(apiUrl('/api/ha/config'));
        if (res.ok && !cancelled) {
          const data = await res.json();
          if (data.baseUrl) setHaBaseUrl(data.baseUrl);
          setHasToken(Boolean(data.hasToken));
        }
      } catch {
        // Ignore transient HA config load errors
      }
    };
    const loadPose = async () => {
      try {
        const res = await fetch(apiUrl('/api/pose/status'));
        if (res.ok && !cancelled) {
          applyPoseStatus((await res.json()) as Record<string, unknown>);
        }
      } catch {
        // ignore
      }
    };
    void loadHa();
    void loadPose();
    void loadReplays();
    return () => {
      cancelled = true;
      // Always exit replay mode on unmount so the 3D viewport is never permanently locked
      onReplayFrame(null);
    };
  }, [onReplayFrame]);

  useEffect(() => {
    if (haLights.length > 0 && !haLights.some((l) => l.entityId === testEntityId)) {
      setTestEntityId(haLights[0].entityId);
    }
  }, [haLights, testEntityId]);

  useEffect(() => {
    if (recording && liveTelemetry) {
      setRecordedFrames((prev) => [...prev.slice(-199), liveTelemetry]);
    }
  }, [recording, liveTelemetry]);

  useEffect(() => {
    if (activeReplay.length === 0) {
      onReplayFrame(null);
    } else {
      onReplayFrame(activeReplay[replayIdx] ?? null);
    }
  }, [activeReplay, replayIdx, onReplayFrame]);

  useEffect(() => {
    if (!playingReplay || activeReplay.length === 0) return;
    const id = window.setInterval(() => {
      setReplayIdx((prev) => (prev + 1) % activeReplay.length);
    }, 150);
    return () => window.clearInterval(id);
  }, [playingReplay, activeReplay]);

  useEffect(() => {
    if (!poseDownloading) return;
    let cancelled = false;
    const id = window.setInterval(async () => {
      try {
        const res = await fetch(apiUrl('/api/pose/status'));
        if (res.ok && !cancelled) {
          applyPoseStatus((await res.json()) as Record<string, unknown>);
        }
      } catch {
        // ignore transient poll error
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [poseDownloading]);

  const handleSelectPoseModel = async (variant: 'lite' | 'full' | 'heavy') => {
    setBusyPoseModel(true);
    setPoseModelMsg(null);
    try {
      const res = await fetch(apiUrl('/api/pose/model'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ variant }),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errText =
          typeof data.detail === 'string' ? data.detail : JSON.stringify(data.error ?? data);
        setPoseError(errText);
        setPoseLoaded(false);
        setPoseModelMsg({ ok: false, text: errText });
        return;
      }
      applyPoseStatus(data);
      setPoseModelMsg({ ok: true, text: `Switched pose tracker to "${variant}" model.` });
    } catch (err) {
      setPoseModelMsg({ ok: false, text: `Model switch failed: ${String(err)}` });
    } finally {
      setBusyPoseModel(false);
    }
  };

  const handleSaveHa = async () => {
    setBusyHa(true);
    setHaStatus(null);
    try {
      const res = await fetch(apiUrl('/api/ha/config'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: haBaseUrl.trim(),
          token: haToken.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setHaStatus({
          ok: false,
          text: typeof data.error === 'string' ? data.error : JSON.stringify(data.error ?? data),
        });
        return;
      }
      setHasToken(Boolean(data.hasToken));
      setHaToken('');
      setHaStatus({ ok: Boolean(data.connected), text: data.detail ?? 'Saved' });
      if (data.connected) {
        await onRefreshHaLights();
      }
    } catch (err) {
      setHaStatus({ ok: false, text: `Request failed: ${String(err)}` });
    } finally {
      setBusyHa(false);
    }
  };

  const handleTestToggle = async () => {
    const target = testEntityId.trim() || floor.lights[0]?.entityId;
    if (!target) return;
    setBusyHa(true);
    setHaStatus(null);
    try {
      const res = await fetch(apiUrl('/api/ha/toggle'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          floorId: floor.floorId,
          entityId: target,
          action: 'toggle',
          forceLive: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setHaStatus({ ok: false, text: `Toggle failed: ${JSON.stringify(data.error ?? data)}` });
        return;
      }
      const ev = data.event ?? data.events?.[0];
      if (ev?.status === 'sent') {
        setHaStatus({ ok: true, text: `Sent ${ev.action} to ${target}` });
      } else if (ev?.status === 'simulated') {
        setHaStatus({ ok: false, text: `Simulated only (${ev.detail})` });
      } else {
        setHaStatus({ ok: false, text: `Home Assistant error (${ev?.status ?? 'unknown'}): ${ev?.detail ?? ''}` });
      }
    } catch (err) {
      setHaStatus({ ok: false, text: `Toggle failed: ${String(err)}` });
    } finally {
      setBusyHa(false);
    }
  };

  const handleToggleRecording = async () => {
    if (!recording) {
      setRecordedFrames([]);
      setRecording(true);
      return;
    }
    setRecording(false);
    if (recordedFrames.length > 0) {
      try {
        await fetch(apiUrl('/api/replays'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            roomId: floor.floorId,
            cameraId: selectedCameraId ?? floor.cameras[0]?.id ?? 'cam-sim-1',
            frames: recordedFrames,
          }),
        });
        await loadReplays();
      } catch {
        // ignore save failure
      }
    }
  };

  const openReplay = async (sessionId: string) => {
    try {
      const res = await fetch(apiUrl(`/api/replays/${encodeURIComponent(sessionId)}`));
      if (!res.ok) return;
      const data = await res.json();
      const frames = (data.frames ?? []) as TelemetryFrame[];
      setActiveReplay(frames);
      setReplayIdx(0);
      setPlayingReplay(false);
    } catch {
      // ignore load failure
    }
  };

  return (
    <>
      <div className="card">
        <div className="card-title">
          <span>Home Assistant Connection</span>
          <span className={`pill ${hasToken ? 'ok' : 'warn'}`}>
            {hasToken ? 'Token Saved' : 'Not Connected'}
          </span>
        </div>

        <label className="field">
          Home Assistant URL (use numeric LAN IP if .local fails)
          <input
            placeholder="http://192.168.50.x:8123"
            value={haBaseUrl}
            onChange={(e) => setHaBaseUrl(e.target.value)}
          />
        </label>

        <label className="field">
          Long-Lived Access Token
          <div className="row" style={{ flexWrap: 'nowrap', width: '100%' }}>
            <input
              type={showHaToken ? 'text' : 'password'}
              placeholder={hasToken ? '•••••••• (saved on server — paste to replace)' : 'Paste Home Assistant token'}
              value={haToken}
              onChange={(e) => setHaToken(e.target.value)}
              style={{ flex: 1, minWidth: 0, width: 'auto' }}
            />
            <button
              type="button"
              className="btn"
              style={{ flexShrink: 0 }}
              onClick={() => setShowHaToken((prev) => !prev)}
            >
              {showHaToken ? <EyeOff size={15} /> : <Eye size={15} />}
              {showHaToken ? 'Hide' : 'Show'}
            </button>
          </div>
        </label>

        <div className="row">
          <button className="btn primary" disabled={busyHa} onClick={() => void handleSaveHa()}>
            <Plug size={14} /> {busyHa ? 'Connecting...' : 'Save & Test Connection'}
          </button>
          {hasToken && (
            <button className="btn" onClick={() => void onRefreshHaLights()}>
              <RefreshCw size={14} /> Refresh Lights ({haLights.length})
            </button>
          )}
        </div>

        {haStatus && <div className={`pill ${haStatus.ok ? 'ok' : 'err'}`}>{haStatus.text}</div>}

        <div className="row">
          {haLights.length > 0 ? (
            <select
              style={{ flex: 1, minWidth: 0 }}
              value={testEntityId}
              onChange={(e) => setTestEntityId(e.target.value)}
            >
              {haLights.map((l) => (
                <option key={l.entityId} value={l.entityId}>
                  {l.name} ({l.entityId}) [{l.state}]
                </option>
              ))}
            </select>
          ) : (
            <input
              style={{ flex: 1, minWidth: 0 }}
              placeholder="light.living_room_main"
              value={testEntityId}
              onChange={(e) => setTestEntityId(e.target.value)}
            />
          )}
          <button
            className="btn success"
            style={{ flexShrink: 0 }}
            disabled={busyHa}
            onClick={() => void handleTestToggle()}
          >
            <Zap size={14} /> Test Toggle
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Light Control Safety Mode</span>
          <span className={`pill ${floor.dryRun ? 'warn' : 'ok'}`}>
            {floor.dryRun ? 'Safe Test Mode' : 'LIVE'}
          </span>
        </div>
        <div className="segmented">
          <button
            type="button"
            className={`seg-btn ${floor.dryRun ? 'active' : ''}`}
            onClick={() => onUpdateFloor({ dryRun: true })}
          >
            Safe Test Mode (Dry-Run)
          </button>
          <button
            type="button"
            className={`seg-btn ${!floor.dryRun ? 'active' : ''}`}
            onClick={() => {
              if (!floor.dryRun) return;
              if (
                !hasToken &&
                !window.confirm('Home Assistant token is not configured yet. Switch to Live Mode anyway?')
              ) {
                return;
              }
              onUpdateFloor({ dryRun: false });
            }}
          >
            Live Light Control
          </button>
        </div>
        <div className="muted">
          {floor.dryRun
            ? 'Safe Test Mode logs which light would be controlled without switching real devices.'
            : 'Live Mode sends real Turn On / Turn Off / Toggle commands to Home Assistant.'}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Pose Tracking Model</span>
          {(() => {
            const label = poseVariant.toUpperCase();
            if (poseError) return <span className="pill err">{label} • ERROR</span>;
            if (poseDownloading) return <span className="pill warn">{label} • DOWNLOADING</span>;
            if (poseLoaded === true) return <span className="pill ok">{label} • READY</span>;
            if (poseLoaded === false) return <span className="pill warn">{label} • NOT LOADED</span>;
            return <span className="pill">{label}</span>;
          })()}
        </div>
        <div className="muted">
          Higher-tier models handle arms crossing in front of your torso and B&amp;W night vision
          much better (first switch downloads once to <code>data/models/</code>).
        </div>
        <div className="row">
          {(
            [
              { id: 'lite', label: 'Lite (Fastest)' },
              { id: 'full', label: 'Full (Recommended)' },
              { id: 'heavy', label: 'Heavy (Best Cross-Body)' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`btn ${poseVariant === opt.id ? 'primary' : ''}`}
              disabled={busyPoseModel}
              onClick={() => void handleSelectPoseModel(opt.id)}
            >
              {busyPoseModel && poseVariant !== opt.id ? opt.label : opt.label}
              {poseDownloaded.includes(opt.id) ? ' ✓' : ''}
            </button>
          ))}
        </div>
        {busyPoseModel && (
          <div className="muted">Downloading / loading MediaPipe model... (takes a few seconds first time)</div>
        )}
        {poseError && !poseModelMsg && <div className="pill err">{poseError}</div>}
        {poseModelMsg && (
          <div className={`pill ${poseModelMsg.ok ? 'ok' : 'err'}`}>{poseModelMsg.text}</div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <span>Floor Backup &amp; Restore</span>
        </div>
        <div className="row">
          <button className="btn" onClick={onExportFloor}>
            <Download size={14} /> Export Floor JSON
          </button>
          <label className="btn" style={{ cursor: 'pointer' }}>
            <Upload size={14} /> Import Floor JSON
            <input type="file" accept="application/json" hidden onChange={onImportFloor} />
          </label>
        </div>
      </div>

      <details className="card details-card">
        <summary className="details-summary">
          Advanced Diagnostics &amp; Gesture Replays ({replays.length})
        </summary>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          {liveTelemetry && (
            <div className="mono muted">
              Method: {liveTelemetry.localizationMethod} • Confidence:{' '}
              {liveTelemetry.poseConfidence ?? 'none'} • Interval:{' '}
              {liveTelemetry.samplingIntervalMs ?? '-'} ms
            </div>
          )}

          <div className="row">
            <button
              className={`btn ${recording ? 'danger' : ''}`}
              onClick={() => void handleToggleRecording()}
            >
              <CircleDot size={14} />
              {recording ? `Stop & Save (${recordedFrames.length} frames)` : 'Record Diagnostic Clip'}
            </button>
            {activeReplay.length > 0 && (
              <button
                className="btn"
                onClick={() => {
                  setPlayingReplay(false);
                  setActiveReplay([]);
                  onReplayFrame(null);
                }}
              >
                Exit Replay
              </button>
            )}
          </div>

          {activeReplay.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input
                type="range"
                min={0}
                max={Math.max(activeReplay.length - 1, 0)}
                value={replayIdx}
                onChange={(e) => {
                  setReplayIdx(Number(e.target.value));
                }}
              />
              <div className="row">
                <button
                  className="btn"
                  onClick={() => {
                    setReplayIdx((prev) => Math.max(0, prev - 1));
                  }}
                >
                  <SkipBack size={14} /> Step
                </button>
                <button className="btn primary" onClick={() => setPlayingReplay(!playingReplay)}>
                  {playingReplay ? <Pause size={14} /> : <Play size={14} />}
                  {playingReplay ? 'Pause' : 'Play'}
                </button>
                <button
                  className="btn"
                  onClick={() => {
                    setReplayIdx((prev) => Math.min(activeReplay.length - 1, prev + 1));
                  }}
                >
                  <SkipForward size={14} /> Step
                </button>
                <span className="muted mono">
                  {replayIdx + 1}/{activeReplay.length}
                </span>
              </div>
            </div>
          )}

          {replays.map((r) => (
            <div key={r.sessionId} className="list-item" onClick={() => void openReplay(r.sessionId)}>
              <div>
                <div className="mono">{r.sessionId}</div>
                <div className="muted">
                  {r.frameCount} frames • {r.cameraId}
                </div>
              </div>
              <span className="pill">Load</span>
            </div>
          ))}
        </div>
      </details>
    </>
  );
}
