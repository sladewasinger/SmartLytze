import { useEffect, useRef, useState } from 'react';
import { Camera, CheckCircle2, Eye, EyeOff, Mic, Radio, RefreshCw, Trash2, Volume2 } from 'lucide-react';
import type { CameraConfig, FloorConfig } from '@smartlytze/contracts';
import { apiUrl, isIngressMode } from '../api';
import { ToggleSwitch } from './ToggleSwitch';

interface Props {
  floor: FloorConfig;
  selectedCameraId: string | null;
  streamActive?: boolean;
  onSelectCamera: (id: string) => void;
  onFloorUpdated: (floor: FloorConfig) => void;
}

interface ProbeResult {
  reachable: boolean;
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  hasAudio?: boolean;
  audioCodec?: string | null;
  audioSampleRate?: number | null;
  audioLevelDb?: number | null;
  latencyMs?: number;
  note?: string;
  error?: string;
}

export function CameraFeedPanel({
  floor,
  selectedCameraId,
  streamActive = true,
  onSelectCamera,
  onFloorUpdated,
}: Props) {
  const [camId, setCamId] = useState('cam-wyze-1');
  const [camName, setCamName] = useState('Wyze Cam v3');
  const [sourceType, setSourceType] = useState<'rtsp' | 'simulated' | 'webcam'>('rtsp');
  const [streamUrl, setStreamUrl] = useState('');
  const [showStreamUrl, setShowStreamUrl] = useState(false);
  const [audioTriggerEnabled, setAudioTriggerEnabled] = useState(true);
  const [speakerBeepEnabled, setSpeakerBeepEnabled] = useState(true);
  const [beeping, setBeeping] = useState(false);
  const [beepRes, setBeepRes] = useState<{ ok: boolean; text: string } | null>(null);
  const [overlay, setOverlay] = useState<'none' | 'pose' | 'charuco'>('pose');
  const [probeRes, setProbeRes] = useState<ProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [streamError, setStreamError] = useState(false);
  const [useSnapshotFallback, setUseSnapshotFallback] = useState(() => isIngressMode());
  const [streamRetryTick, setStreamRetryTick] = useState(0);
  const mjpegImgRef = useRef<HTMLImageElement | null>(null);
  const [audioStatus, setAudioStatus] = useState<{
    enabled: boolean;
    connected: boolean;
    rmsDb: number;
    noiseFloorDb: number;
    pendingClaps: number;
    requiredClaps?: number;
    triggerCount: number;
    inferenceActive: boolean;
    activeRemainingSec: number;
    lastError?: string | null;
  } | null>(null);

  const activeCam: CameraConfig | undefined =
    floor.cameras.find((c) => c.id === selectedCameraId) ?? floor.cameras[0];

  const mjpegUrl = activeCam
    ? apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/stream.mjpeg?overlay=${overlay}&t=${streamRetryTick}`)
    : '';
  const frameJpegBaseUrl = activeCam
    ? apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/frame.jpg?overlay=${overlay}&maxWidth=720&quality=65`)
    : '';

  // Clear stale stream error whenever camera, overlay, retry tick, or visibility changes
  useEffect(() => {
    setStreamError(false);
    setUseSnapshotFallback(isIngressMode());
  }, [mjpegUrl, streamActive]);

  // Direct LAN/dev uses MJPEG streaming and automatically falls back to snapshot polling
  // under Home Assistant Ingress (where Core's ingress proxy strips multipart boundaries).
  useEffect(() => {
    const imgEl = mjpegImgRef.current;
    if (!streamActive || !mjpegUrl || streamError) {
      if (imgEl) {
        imgEl.onerror = null;
        imgEl.removeAttribute('src');
      }
      return;
    }
    if (!imgEl) return;

    if (!useSnapshotFallback) {
      let active = true;
      imgEl.onerror = () => {
        if (active) setUseSnapshotFallback(true);
      };
      imgEl.src = `${mjpegUrl}&_=${Date.now()}`;

      return () => {
        active = false;
        imgEl.onerror = null;
        imgEl.removeAttribute('src');
      };
    }

    let cancelled = false;
    let activeController: AbortController | null = null;
    let prevObjectUrl: string | null = null;
    let consecutiveFailures = 0;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, ms);
      });

    const pumpSnapshots = async () => {
      while (!cancelled) {
        const controller = new AbortController();
        activeController = controller;
        try {
          const res = await fetch(`${frameJpegBaseUrl}&_=${Date.now()}`, {
            cache: 'no-store',
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          if (cancelled) break;
          const nextUrl = URL.createObjectURL(blob);
          const toRevoke = prevObjectUrl;
          prevObjectUrl = nextUrl;
          imgEl.onerror = null;
          imgEl.src = nextUrl;
          if (toRevoke) URL.revokeObjectURL(toRevoke);
          consecutiveFailures = 0;
          await sleep(120);
        } catch (err) {
          if (cancelled || controller.signal.aborted) break;
          consecutiveFailures += 1;
          if (consecutiveFailures >= 3) {
            setStreamError(true);
            break;
          }
          await sleep(250);
        }
      }
    };

    void pumpSnapshots();

    return () => {
      cancelled = true;
      activeController?.abort();
      imgEl.onerror = null;
      imgEl.removeAttribute('src');
      if (prevObjectUrl) {
        URL.revokeObjectURL(prevObjectUrl);
        prevObjectUrl = null;
      }
    };
  }, [mjpegUrl, frameJpegBaseUrl, streamActive, streamError, useSnapshotFallback]);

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
        const res = await fetch(apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/audio/status`));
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

  const handleTestClap = async () => {
    if (!activeCam) return;
    try {
      const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/audio/test-clap`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cameraId: activeCam.id, clapCount: floor.clapCount }),
      });
      if (res.ok) {
        const data = await res.json();
        const camSt = (data.cameras ?? []).find((c: { cameraId: string }) => c.cameraId === activeCam.id);
        if (camSt) setAudioStatus(camSt);
      } else {
        setStatusMsg({ text: `Clap simulation failed (HTTP ${res.status}).`, isError: true });
      }
    } catch (err) {
      setStatusMsg({ text: `Clap simulation failed: ${String(err)}`, isError: true });
    }
  };

  const handleTestBeep = async () => {
    if (!activeCam) return;
    setBeeping(true);
    setBeepRes(null);
    const preset = floor.speakerBeepPreset ?? 'classic';
    try {
      const res = await fetch(apiUrl(`/api/cameras/${encodeURIComponent(activeCam.id)}/speaker/beep`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cue: 'wake', preset, asyncPlay: false }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        setBeepRes({
          ok: true,
          text: data.skipped
            ? 'Skipped: camera beep sound preset is Silent (Off)'
            : `Speaker chime played (${preset} • ${data.codec ?? 'RTSP'} @ ${data.sampleRate ?? 8000} Hz)`,
        });
      } else {
        setBeepRes({
          ok: false,
          text: data.error ?? data.detail ?? `Beep failed (HTTP ${res.status})`,
        });
      }
    } catch (err) {
      setBeepRes({ ok: false, text: `Beep request failed: ${String(err)}` });
    } finally {
      setBeeping(false);
    }
  };

  const handleProbe = async (useExisting = false) => {
    setProbing(true);
    setProbeRes(null);
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 10000);
    try {
      const payload = useExisting && activeCam
        ? {
            cameraId: activeCam.id,
            roomId: floor.floorId,
            sourceType: activeCam.sourceType,
          }
        : {
            sourceType,
            streamUrl: sourceType === 'simulated' ? undefined : streamUrl,
          };
      const res = await fetch(apiUrl('/api/cameras/probe'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await res.json();
      if (!res.ok) {
        setProbeRes({ reachable: false, error: data.message ?? data.error ?? `HTTP ${res.status}` });
      } else {
        setProbeRes(data as ProbeResult);
      }
    } catch (err) {
      const msg =
        err instanceof DOMException && err.name === 'AbortError'
          ? 'Timed out after 10s waiting for probe response.'
          : String(err);
      setProbeRes({ reachable: false, error: msg });
    } finally {
      window.clearTimeout(timeoutId);
      setProbing(false);
    }
  };

  const handleSaveCamera = async () => {
    if (!camId.trim()) {
      setStatusMsg({ text: 'Camera ID cannot be empty.', isError: true });
      return;
    }
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await fetch(apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/cameras`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: camId.trim(),
          name: camName.trim() || camId.trim(),
          sourceType,
          streamUrl: sourceType === 'simulated' ? undefined : streamUrl.trim(),
          audioTriggerEnabled,
          speakerBeepEnabled,
          enabled: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatusMsg({
          text: `Save failed: ${typeof data.error === 'string' ? data.error : JSON.stringify(data.error ?? data)}`,
          isError: true,
        });
        return;
      }
      onFloorUpdated(data.floor);
      onSelectCamera(camId.trim());
      setStreamUrl('');
      setStatusMsg({ text: 'Camera saved (stream URL stored server-side only).', isError: false });
    } catch (err) {
      setStatusMsg({ text: `Save failed: ${String(err)}`, isError: true });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (cam: CameraConfig) => {
    if (!window.confirm(`Delete camera "${cam.name}" (${cam.id}) and its saved stream URL?`)) {
      return;
    }
    try {
      const res = await fetch(
        apiUrl(`/api/floors/${encodeURIComponent(floor.floorId)}/cameras/${encodeURIComponent(cam.id)}`),
        { method: 'DELETE' },
      );
      if (res.ok) {
        const data = await res.json();
        onFloorUpdated(data.floor);
      } else {
        setStatusMsg({ text: `Delete failed (HTTP ${res.status}).`, isError: true });
      }
    } catch (err) {
      setStatusMsg({ text: `Delete failed: ${String(err)}`, isError: true });
    }
  };

  const populateFormFromCamera = (c: CameraConfig) => {
    setCamId(c.id);
    setCamName(c.name);
    setSourceType(c.sourceType);
    setAudioTriggerEnabled(c.audioTriggerEnabled);
    setSpeakerBeepEnabled(c.speakerBeepEnabled ?? true);
    setStreamUrl('');
  };

  const prepareNewCameraForm = () => {
    const nextIdx = floor.cameras.length + 1;
    setCamId(`cam-${nextIdx}`);
    setCamName(`Camera ${nextIdx}`);
    setSourceType('rtsp');
    setAudioTriggerEnabled(true);
    setSpeakerBeepEnabled(true);
    setStreamUrl('');
    setStatusMsg(null);
  };

  return (
    <>
      <div className="card">
        <div className="card-title">
          <span>Registered Cameras</span>
          <span className="muted">{floor.cameras.length} on floor</span>
        </div>

        {floor.cameras.length === 0 && (
          <div className="muted">No cameras registered on this floor yet. Add one below.</div>
        )}

        {floor.cameras.map((c) => (
          <div
            key={c.id}
            className={`list-item ${activeCam?.id === c.id ? 'selected' : ''}`}
            onClick={() => {
              onSelectCamera(c.id);
              populateFormFromCamera(c);
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>{c.name}</div>
              <div className="muted mono">
                {c.id} • {c.sourceType} • {c.hasSecret ? 'secret stored' : 'no URL'}
              </div>
            </div>
            <div className="row">
              {c.calibrationId && <span className="pill ok">Calibrated</span>}
              <button
                className="btn danger"
                title={`Delete ${c.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleDelete(c);
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
      </div>

      {activeCam && (
        <div className="card">
          <div className="card-title">
            <span>Live Proxied Feed — {activeCam.name}</span>
            <select
              style={{ width: 'auto' }}
              value={overlay}
              onChange={(e) => setOverlay(e.target.value as 'none' | 'pose' | 'charuco')}
            >
              <option value="pose">2D Pose Overlay</option>
              <option value="charuco">ChArUco Corners</option>
              <option value="none">Raw Feed</option>
            </select>
          </div>
          {streamError ? (
            <div className="pill err" style={{ borderRadius: 8, padding: 12, justifyContent: 'space-between' }}>
              <span>Live camera stream disconnected or unavailable.</span>
              <button
                className="btn"
                onClick={() => {
                  setStreamError(false);
                  setUseSnapshotFallback(isIngressMode());
                  setStreamRetryTick((t) => t + 1);
                }}
              >
                <RefreshCw size={13} /> Retry Stream
              </button>
            </div>
          ) : (
            <img
              ref={mjpegImgRef}
              className="preview-img"
              alt="Live proxied camera preview"
            />
          )}
          <div className="row">
            <button className="btn" disabled={probing} onClick={() => void handleProbe(true)}>
              <Radio size={14} /> {probing ? 'Testing...' : 'Test Active Stream (ffprobe)'}
            </button>
            <button className="btn" onClick={() => void handleTestClap()}>
              <Mic size={14} /> Simulate {floor.clapCount}-Clap Trigger
            </button>
            {activeCam.sourceType === 'rtsp' && (
              <button className="btn" disabled={beeping} onClick={() => void handleTestBeep()}>
                <Volume2 size={14} /> {beeping ? 'Beeping...' : 'Test Camera Beep'}
              </button>
            )}
          </div>
          {beepRes && (
            <div className={`pill ${beepRes.ok ? 'ok' : 'err'}`} style={{ borderRadius: 8, padding: 8 }}>
              <span className="mono">{beepRes.text}</span>
            </div>
          )}
          {audioStatus && (
            <div
              className={`pill ${audioStatus.inferenceActive ? 'ok' : audioStatus.lastError ? 'warn' : ''}`}
              style={{ borderRadius: 8, padding: 8 }}
            >
              <span className="mono">
                Mic: {audioStatus.connected ? `${audioStatus.rmsDb} dBFS (floor ${audioStatus.noiseFloorDb})` : audioStatus.enabled ? 'connecting...' : 'disabled'} •{' '}
                Claps: {audioStatus.pendingClaps}/{audioStatus.requiredClaps ?? floor.clapCount} (triggers: {audioStatus.triggerCount}) •{' '}
                {audioStatus.inferenceActive ? `ACTIVE (${audioStatus.activeRemainingSec}s)` : 'idle'}
                {audioStatus.lastError ? ` • ${audioStatus.lastError}` : ''}
              </span>
            </div>
          )}
          {probeRes && (
            <div className={`pill ${probeRes.reachable ? 'ok' : 'err'}`} style={{ borderRadius: 8, padding: 10 }}>
              {probeRes.reachable ? (
                <div className="mono">
                  <CheckCircle2 size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  {probeRes.width}×{probeRes.height} @ {probeRes.fps} fps ({probeRes.videoCodec}) •{' '}
                  Audio: {probeRes.hasAudio ? `${probeRes.audioCodec} (${probeRes.audioLevelDb ?? 'ok'} dBFS)` : 'none'} •{' '}
                  {probeRes.latencyMs} ms
                  {probeRes.note ? ` — ${probeRes.note}` : ''}
                </div>
              ) : (
                <div className="mono">Probe failed: {probeRes.error}</div>
              )}
            </div>
          )}
          <span className="muted">
            Browser receives proxied MJPEG only; RTSP credentials stay on server.
          </span>
        </div>
      )}

      <div className="card">
        <div className="card-title">
          <span>Add / Update Camera Feed</span>
          <button className="btn" onClick={prepareNewCameraForm} style={{ padding: '4px 9px', fontSize: 12 }}>
            <Camera size={13} /> New Camera
          </button>
        </div>
        <div className="grid-2">
          <label className="field">
            Camera ID
            <input value={camId} onChange={(e) => setCamId(e.target.value)} />
          </label>
          <label className="field">
            Display Name
            <input value={camName} onChange={(e) => setCamName(e.target.value)} />
          </label>
        </div>
        <div className="grid-2">
          <label className="field">
            Source Type
            <select
              value={sourceType}
              onChange={(e) => setSourceType(e.target.value as 'rtsp' | 'simulated' | 'webcam')}
            >
              <option value="rtsp">RTSP Camera (Wyze Thingino / Reolink)</option>
              <option value="simulated">Simulated Test Camera (No hardware needed)</option>
              <option value="webcam">Local USB Webcam (index 0)</option>
            </select>
          </label>
          <div className="field">
            <span>Built-in Mic Clap Trigger</span>
            <ToggleSwitch
              tone="success"
              checked={audioTriggerEnabled}
              onChange={setAudioTriggerEnabled}
              offLabel="Off"
              onLabel="Enabled"
            />
          </div>
        </div>

        {sourceType === 'rtsp' && (
          <div className="field">
            <span>Camera Speaker Beeps (Thingino ONVIF)</span>
            <ToggleSwitch
              tone="success"
              checked={speakerBeepEnabled}
              onChange={setSpeakerBeepEnabled}
              offLabel="Off"
              onLabel="Enabled"
            />
          </div>
        )}

        {sourceType !== 'simulated' && (
          <label className="field">
            {sourceType === 'rtsp'
              ? 'RTSP URL (e.g. rtsp://user:pass@192.168.1.50:554/ch0)'
              : 'Webcam Index (e.g. 0)'}
            <div className="row" style={{ flexWrap: 'nowrap', width: '100%' }}>
              <input
                type={showStreamUrl ? 'text' : 'password'}
                placeholder={sourceType === 'rtsp' ? 'rtsp://user:pass@camera-ip:554/ch0' : '0'}
                value={streamUrl}
                onChange={(e) => setStreamUrl(e.target.value)}
                style={{ flex: 1, minWidth: 0, width: 'auto' }}
              />
              <button
                type="button"
                className="btn"
                style={{ flexShrink: 0 }}
                title={showStreamUrl ? 'Hide URL' : 'Show URL'}
                aria-label={showStreamUrl ? 'Hide stream URL' : 'Show stream URL'}
                onClick={() => setShowStreamUrl((prev) => !prev)}
              >
                {showStreamUrl ? <EyeOff size={15} /> : <Eye size={15} />}
                {showStreamUrl ? 'Hide' : 'Show'}
              </button>
            </div>
          </label>
        )}

        <div className="row">
          <button className="btn" disabled={probing} onClick={() => void handleProbe(false)}>
            {probing ? 'Testing...' : 'Test Connection'}
          </button>
          <button className="btn primary" disabled={saving} onClick={() => void handleSaveCamera()}>
            {saving ? 'Saving...' : 'Save Camera'}
          </button>
        </div>

        {statusMsg && (
          <div className={`pill ${statusMsg.isError ? 'err' : 'ok'}`}>{statusMsg.text}</div>
        )}

        {!activeCam && probeRes && (
          <div className={`pill ${probeRes.reachable ? 'ok' : 'err'}`} style={{ borderRadius: 8, padding: 10 }}>
            {probeRes.reachable ? (
              <div className="mono">
                <CheckCircle2 size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                {probeRes.width}×{probeRes.height} @ {probeRes.fps} fps ({probeRes.videoCodec}) •{' '}
                Audio: {probeRes.hasAudio ? `${probeRes.audioCodec} (${probeRes.audioLevelDb ?? 'ok'} dBFS)` : 'none'} •{' '}
                {probeRes.latencyMs} ms
                {probeRes.note ? ` — ${probeRes.note}` : ''}
              </div>
            ) : (
              <div className="mono">Probe failed: {probeRes.error}</div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
