import { useEffect, useState } from 'react';
import { Camera, CheckCircle2, Eye, EyeOff, Mic, Radio, Trash2 } from 'lucide-react';
import type { CameraConfig, RoomConfig } from '@smartlytze/contracts';

interface Props {
  room: RoomConfig;
  selectedCameraId: string | null;
  onSelectCamera: (id: string) => void;
  onRoomUpdated: (room: RoomConfig) => void;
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
  room,
  selectedCameraId,
  onSelectCamera,
  onRoomUpdated,
}: Props) {
  const [camId, setCamId] = useState('cam-wyze-1');
  const [camName, setCamName] = useState('Wyze Cam v3');
  const [sourceType, setSourceType] = useState<'rtsp' | 'simulated' | 'webcam'>('rtsp');
  const [streamUrl, setStreamUrl] = useState('');
  const [showStreamUrl, setShowStreamUrl] = useState(false);
  const [audioTriggerEnabled, setAudioTriggerEnabled] = useState(true);
  const [overlay, setOverlay] = useState<'none' | 'pose' | 'charuco'>('pose');
  const [probeRes, setProbeRes] = useState<ProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [audioStatus, setAudioStatus] = useState<{
    enabled: boolean;
    connected: boolean;
    rmsDb: number;
    noiseFloorDb: number;
    pendingClaps: number;
    triggerCount: number;
    inferenceActive: boolean;
    activeRemainingSec: number;
    lastError?: string | null;
  } | null>(null);

  const activeCam: CameraConfig | undefined =
    room.cameras.find((c) => c.id === selectedCameraId) ?? room.cameras[0];

  useEffect(() => {
    if (!activeCam) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/cameras/${encodeURIComponent(activeCam.id)}/audio/status`);
        if (res.ok && !cancelled) {
          setAudioStatus(await res.json());
        }
      } catch {
        // Ignore transient poll errors
      }
    };
    void poll();
    const id = window.setInterval(() => void poll(), 600);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [activeCam?.id]);

  const handleTestClap = async () => {
    if (!activeCam) return;
    const res = await fetch(`/api/cameras/${encodeURIComponent(activeCam.id)}/audio/test-clap`, {
      method: 'POST',
    });
    if (res.ok) {
      setAudioStatus(await res.json());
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
            roomId: room.roomId,
            sourceType: activeCam.sourceType,
          }
        : {
            sourceType,
            streamUrl: sourceType === 'simulated' ? undefined : streamUrl,
          };
      const res = await fetch('/api/cameras/probe', {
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
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(room.roomId)}/cameras`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: camId.trim(),
          name: camName.trim() || camId.trim(),
          sourceType,
          streamUrl: sourceType === 'simulated' ? undefined : streamUrl.trim(),
          audioTriggerEnabled,
          enabled: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatusMsg(`Save failed: ${JSON.stringify(data.error ?? data)}`);
        return;
      }
      onRoomUpdated(data.room);
      onSelectCamera(camId.trim());
      setStreamUrl('');
      setStatusMsg('Camera saved (stream URL stored server-side only).');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    const res = await fetch(
      `/api/rooms/${encodeURIComponent(room.roomId)}/cameras/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    if (res.ok) {
      const data = await res.json();
      onRoomUpdated(data.room);
    }
  };

  return (
    <>
      <div className="card">
        <div className="card-title">
          <span>Registered Cameras</span>
          <span className="muted">{room.cameras.length} in room</span>
        </div>

        {room.cameras.map((c) => (
          <div
            key={c.id}
            className={`list-item ${activeCam?.id === c.id ? 'selected' : ''}`}
            onClick={() => onSelectCamera(c.id)}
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
                onClick={(e) => {
                  e.stopPropagation();
                  void handleDelete(c.id);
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
          <img
            key={`${activeCam.id}:${overlay}`}
            className="preview-img"
            src={`/api/cameras/${encodeURIComponent(activeCam.id)}/stream.mjpeg?overlay=${overlay}`}
            alt="Live proxied camera preview"
          />
          <div className="row">
            <button className="btn" disabled={probing} onClick={() => void handleProbe(true)}>
              <Radio size={14} /> {probing ? 'Testing...' : 'Test Active Stream (ffprobe)'}
            </button>
            <button className="btn" onClick={() => void handleTestClap()}>
              <Mic size={14} /> Simulate 3-Clap Trigger
            </button>
          </div>
          {audioStatus && (
            <div className={`pill ${audioStatus.inferenceActive ? 'ok' : ''}`} style={{ borderRadius: 8, padding: 8 }}>
              <span className="mono">
                Mic: {audioStatus.connected ? `${audioStatus.rmsDb} dBFS (floor ${audioStatus.noiseFloorDb})` : audioStatus.enabled ? 'connecting...' : 'disabled'} •{' '}
                Claps: {audioStatus.pendingClaps}/3 (triggers: {audioStatus.triggerCount}) •{' '}
                {audioStatus.inferenceActive ? `ACTIVE (${audioStatus.activeRemainingSec}s)` : 'idle'}
              </span>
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
          <Camera size={15} />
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
          <label className="field">
            Built-in Mic Clap Trigger
            <select
              value={audioTriggerEnabled ? 'yes' : 'no'}
              onChange={(e) => setAudioTriggerEnabled(e.target.value === 'yes')}
            >
              <option value="yes">Enabled (RTSP audio)</option>
              <option value="no">Disabled</option>
            </select>
          </label>
        </div>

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

        {statusMsg && <div className="pill ok">{statusMsg}</div>}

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
      </div>
    </>
  );
}
