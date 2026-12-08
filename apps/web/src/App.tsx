import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  Box,
  Camera,
  Lightbulb,
  Plus,
  Save,
  Settings,
  Sliders,
  Trash2,
} from 'lucide-react';
import type {
  BoardWallPlacement,
  CalibrationProfile,
  CharucoBoardSpec,
  LightActionMode,
  LightFixture,
  RoomConfig,
  TelemetryFrame,
  Vec3,
} from '@smartlytze/contracts';
import { RoomViewport3D } from './components/RoomViewport3D';
import { CameraFeedPanel } from './components/CameraFeedPanel';
import { CalibrationWizard } from './components/CalibrationWizard';
import { ControlPanel } from './components/ControlPanel';
import { SettingsPanel, type HaLightOption } from './components/SettingsPanel';
import { NumberInput } from './components/NumberInput';

type Tab = 'control' | 'room' | 'setup' | 'settings';
type MobilePane = Tab | '3d';
type SetupStep = 'cameras' | 'calibration';

interface RoomEntry {
  room: RoomConfig;
  version: number;
}

function makeShortId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix}-${rand}`;
}

export function App() {
  const [rooms, setRooms] = useState<RoomEntry[]>([]);
  const [activeRoom, setActiveRoom] = useState<RoomConfig | null>(null);
  const [roomVersion, setRoomVersion] = useState(1);
  const [tab, setTab] = useState<Tab>('control');
  const [mobilePane, setMobilePane] = useState<MobilePane>('control');
  const [setupStep, setSetupStep] = useState<SetupStep>('cameras');
  // Never select a light by default on load or room switch
  const [selectedLightId, setSelectedLightId] = useState<string | null>(null);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(null);
  const [calibrations, setCalibrations] = useState<CalibrationProfile[]>([]);
  const [haLights, setHaLights] = useState<HaLightOption[]>([]);
  const [manualEntityMode, setManualEntityMode] = useState<Record<string, boolean>>({});
  const [saveStatus, setSaveStatus] = useState<{ text: string; isError: boolean } | null>(null);
  const [apiOnline, setApiOnline] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const [boardSpec, setBoardSpec] = useState<CharucoBoardSpec>(() => {
    try {
      const raw = window.localStorage.getItem('smartlytze:boardSpec');
      if (raw) return JSON.parse(raw) as CharucoBoardSpec;
    } catch {
      // Ignore storage errors
    }
    return {
      squaresX: 7,
      squaresY: 5,
      squareLengthM: 0.12,
      markerLengthM: 0.09,
      dictionary: 'DICT_4X4_50',
    };
  });
  const [wallPlacement, setWallPlacement] = useState<BoardWallPlacement>(() => {
    try {
      const raw = window.localStorage.getItem('smartlytze:wallPlacement');
      if (raw) return JSON.parse(raw) as BoardWallPlacement;
    } catch {
      // Ignore storage errors
    }
    return {
      wall: 'north_ymax',
      horizontalFromCornerM: 1.2,
      heightAboveFloorM: 1.0,
      wallOffsetM: 0.005,
    };
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('smartlytze:boardSpec', JSON.stringify(boardSpec));
    } catch {
      // Ignore storage errors
    }
  }, [boardSpec]);

  useEffect(() => {
    try {
      window.localStorage.setItem('smartlytze:wallPlacement', JSON.stringify(wallPlacement));
    } catch {
      // Ignore storage errors
    }
  }, [wallPlacement]);

  const [inferenceEnabled, setInferenceEnabled] = useState(true);
  const [clapGated, setClapGated] = useState(true);
  const [liveTelemetry, setLiveTelemetry] = useState<TelemetryFrame | null>(null);
  const [replayFrame, setReplayFrame] = useState<TelemetryFrame | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const saveSeqRef = useRef(0);
  const activeRoomRef = useRef<RoomConfig | null>(null);
  activeRoomRef.current = activeRoom;
  const wsRef = useRef<WebSocket | null>(null);
  const inferenceRef = useRef(inferenceEnabled);
  inferenceRef.current = inferenceEnabled;
  const clapGatedRef = useRef(clapGated);
  clapGatedRef.current = clapGated;

  const upsertRoomEntry = (entry: RoomEntry) => {
    setRooms((prev) => {
      const idx = prev.findIndex((r) => r.room.roomId === entry.room.roomId);
      if (idx === -1) return [...prev, entry];
      return prev.map((r, i) => (i === idx ? entry : r));
    });
  };

  const cancelPendingAutoSave = () => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  };

  useEffect(() => () => cancelPendingAutoSave(), []);

  const scheduleAutoSave = (nextRoom: RoomConfig) => {
    cancelPendingAutoSave();
    const seq = ++saveSeqRef.current;
    const targetRoomId = nextRoom.roomId;
    autoSaveTimerRef.current = window.setTimeout(async () => {
      autoSaveTimerRef.current = null;
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(targetRoomId)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(nextRoom),
        });
        const data = await res.json();
        if (seq !== saveSeqRef.current) return;
        if (!res.ok) {
          setSaveStatus({
            text: `Auto-save validation error: ${JSON.stringify(data.error ?? data)}`,
            isError: true,
          });
          return;
        }
        upsertRoomEntry({ room: data.room, version: data.version });
        if (activeRoomRef.current?.roomId === targetRoomId) {
          setRoomVersion(data.version);
          setSaveStatus({ text: `Saved v${data.version}`, isError: false });
        }
      } catch (err) {
        if (seq === saveSeqRef.current) {
          setSaveStatus({ text: `Auto-save failed: ${String(err)}`, isError: true });
        }
      }
    }, 300);
  };

  const refreshHaLights = async () => {
    try {
      const res = await fetch('/api/ha/lights');
      if (res.ok) {
        const data = await res.json();
        setHaLights((data.lights as HaLightOption[]) ?? []);
      }
    } catch {
      // HA not connected yet — manual input remains available
    }
  };

  const loadRooms = async (syncActiveRoom = false) => {
    setBootError(null);
    try {
      const rRes = await fetch('/api/rooms');
      if (rRes.ok) {
        setApiOnline(true);
        const data = await rRes.json();
        const loaded = (data.rooms as RoomEntry[]) ?? [];
        setRooms(loaded);
        if (loaded.length > 0 && !activeRoomRef.current) {
          const first = loaded[0];
          const preferredCam =
            first.room.cameras.find((c) => c.sourceType !== 'simulated') ?? first.room.cameras[0];
          setActiveRoom(first.room);
          setRoomVersion(first.version);
          setSelectedCameraId(preferredCam?.id ?? null);
          setSelectedLightId(null);
        } else if (syncActiveRoom && activeRoomRef.current) {
          const updated = loaded.find((x) => x.room.roomId === activeRoomRef.current?.roomId);
          if (updated) {
            setActiveRoom(updated.room);
            setRoomVersion(updated.version);
          }
        }
      } else {
        setApiOnline(false);
        setBootError(`API returned HTTP ${rRes.status}`);
      }
    } catch (err) {
      setApiOnline(false);
      setBootError(`Cannot reach SmartLytze API (${String(err)})`);
    }
  };

  const loadCalibrations = async (roomId: string) => {
    try {
      const res = await fetch(`/api/calibrations?roomId=${encodeURIComponent(roomId)}`);
      if (res.ok) {
        const data = await res.json();
        setCalibrations(data.calibrations ?? []);
      }
    } catch {
      // Ignore transient error
    }
  };

  useEffect(() => {
    void loadRooms();
    void refreshHaLights();
  }, []);

  useEffect(() => {
    if (activeRoom) {
      void loadCalibrations(activeRoom.roomId);
    }
  }, [activeRoom?.roomId]);

  // Persistent telemetry WebSocket with exponential-backoff reconnection
  const activeRoomId = activeRoom?.roomId ?? null;
  const fallbackCamId = activeRoom?.cameras[0]?.id ?? null;
  const effectiveCamId = selectedCameraId ?? fallbackCamId ?? 'cam-sim-1';

  useEffect(() => {
    if (!activeRoomId) return;
    setLiveTelemetry(null);
    let closed = false;
    let retryMs = 1000;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(
        `${proto}//${window.location.host}/ws/telemetry?roomId=${encodeURIComponent(activeRoomId)}&cameraId=${encodeURIComponent(effectiveCamId)}&inference=${inferenceRef.current ? '1' : '0'}&clapGated=${clapGatedRef.current ? '1' : '0'}`,
      );
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed) {
          ws.close(1000);
          return;
        }
        retryMs = 1000;
        setApiOnline(true);
        ws.send(
          JSON.stringify({
            inferenceEnabled: inferenceRef.current,
            clapGated: clapGatedRef.current,
          }),
        );
      };
      ws.onmessage = (evt) => {
        try {
          setLiveTelemetry(JSON.parse(evt.data) as TelemetryFrame);
        } catch {
          // Ignore malformed frame
        }
      };
      ws.onerror = () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, retryMs);
          retryMs = Math.min(retryMs * 2, 10000);
        }
      };
    };

    // Defer by one tick so React StrictMode's double-mount doesn't abort an in-flight WS handshake
    reconnectTimer = window.setTimeout(connect, 0);

    const onPageHide = () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.close(1000);
      }
    };
    window.addEventListener('pagehide', onPageHide);

    return () => {
      closed = true;
      window.removeEventListener('pagehide', onPageHide);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1000);
        } else if (ws.readyState === WebSocket.CONNECTING) {
          ws.onopen = () => ws.close(1000);
        }
      }
    };
  }, [activeRoomId, effectiveCamId]);

  // Send live inference/clapGated toggles over the open socket without tearing down WS
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ inferenceEnabled, clapGated }));
    }
  }, [inferenceEnabled, clapGated]);

  const mutateActiveRoom = (updater: (prev: RoomConfig) => RoomConfig) => {
    const current = activeRoomRef.current;
    if (!current) return;
    const nextRoom = updater(current);
    activeRoomRef.current = nextRoom;
    setActiveRoom(nextRoom);
    scheduleAutoSave(nextRoom);
  };

  const updateRoom = (patch: Partial<RoomConfig>) => {
    mutateActiveRoom((prev) => ({ ...prev, ...patch }));
  };

  const saveRoomNow = async (roomToSave: RoomConfig): Promise<boolean> => {
    cancelPendingAutoSave();
    const seq = ++saveSeqRef.current;
    setSaveStatus(null);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomToSave.roomId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(roomToSave),
      });
      const data = await res.json();
      if (seq !== saveSeqRef.current) return false;
      if (!res.ok) {
        setSaveStatus({
          text: `Validation error: ${JSON.stringify(data.error ?? data)}`,
          isError: true,
        });
        return false;
      }
      setActiveRoom(data.room);
      setRoomVersion(data.version);
      upsertRoomEntry({ room: data.room, version: data.version });
      setSaveStatus({ text: `Saved v${data.version}`, isError: false });
      return true;
    } catch (err) {
      setSaveStatus({ text: `Save failed: ${String(err)}`, isError: true });
      return false;
    }
  };

  const addNewRoom = async () => {
    const id = makeShortId('room');
    const newRoom: RoomConfig = {
      schemaVersion: 1,
      roomId: id,
      name: `New Room (${id.slice(-4)})`,
      units: 'm',
      axes: 'right-handed-z-up',
      dimensions: [4.2, 3.6, 2.45],
      cameras: [
        {
          id: `cam-${id}`,
          name: 'Simulated Camera',
          sourceType: 'simulated',
          streamSecretRef: `${id}:cam-${id}`,
          hasSecret: true,
          calibrationId: null,
          audioTriggerEnabled: false,
          enabled: true,
        },
      ],
      lights: [],
      acceptanceHalfAngleDeg: 12,
      clapCount: 3,
      listenWindowSec: 5,
      clapAction: 'toggle',
      minElbowAngleDeg: 35,
      minForearmPitchDeg: -35,
      minForearmLengthM: 0.06,
      minArmVisibility: 0.2,
      dwellFrames: 4,
      dryRun: true,
    };
    const ok = await saveRoomNow(newRoom);
    if (ok) {
      setSelectedCameraId(newRoom.cameras[0].id);
      setSelectedLightId(null);
    }
  };

  const addLight = () => {
    const current = activeRoomRef.current;
    if (!current) return;
    const id = makeShortId('light');
    const defaultEntity =
      haLights[0]?.entityId ??
      `light.${current.roomId.replace(/-/g, '_')}_${current.lights.length + 1}`;
    const nextLight: LightFixture = {
      id,
      name: `Light ${current.lights.length + 1}`,
      entityId: defaultEntity,
      shape: 'sphere',
      center: [
        Number((current.dimensions[0] / 2).toFixed(2)),
        Number((current.dimensions[1] / 2).toFixed(2)),
        Number((current.dimensions[2] - 0.1).toFixed(2)),
      ],
      radius: 0.22,
      size: [0.45, 0.35, 0.2],
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    };
    mutateActiveRoom((prev) => ({ ...prev, lights: [...prev.lights, nextLight] }));
    setSelectedLightId(id);
  };

  const updateLight = (id: string, patchOrFn: Partial<LightFixture> | ((prev: LightFixture) => LightFixture)) => {
    mutateActiveRoom((prev) => ({
      ...prev,
      lights: prev.lights.map((l) =>
        l.id === id
          ? typeof patchOrFn === 'function'
            ? patchOrFn(l)
            : { ...l, ...patchOrFn }
          : l,
      ),
    }));
  };

  const deleteLight = (light: LightFixture) => {
    if (!window.confirm(`Delete light "${light.name}" (${light.entityId})?`)) return;
    mutateActiveRoom((prev) => ({
      ...prev,
      lights: prev.lights.filter((l) => l.id !== light.id),
    }));
    setSelectedLightId((prev) => (prev === light.id ? null : prev));
  };

  const handleMoveLight = (id: string, newCenter: Vec3) => {
    updateLight(id, { center: newCenter });
  };

  const handleResizeLight = (id: string, patch: { radius?: number; size?: Vec3 }) => {
    updateLight(id, patch);
  };

  const exportRoomJson = () => {
    if (!activeRoom) return;
    const blob = new Blob([JSON.stringify(activeRoom, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeRoom.roomId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const importRoomJson = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      JSON.parse(text); // Validate JSON before sending
      const res = await fetch('/api/rooms/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: text,
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveStatus({
          text: `Import failed: ${JSON.stringify(data.error ?? data)}`,
          isError: true,
        });
        return;
      }
      cancelPendingAutoSave();
      const imported = data.room as RoomConfig;
      const prefCam =
        imported.cameras.find((c) => c.sourceType !== 'simulated') ?? imported.cameras[0];
      setActiveRoom(imported);
      setRoomVersion(data.version);
      setSelectedCameraId(prefCam?.id ?? null);
      setSelectedLightId(null);
      upsertRoomEntry({ room: imported, version: data.version });
      setSaveStatus({ text: `Imported "${imported.name}" (v${data.version})`, isError: false });
    } catch (err) {
      setSaveStatus({ text: `Invalid room JSON: ${String(err)}`, isError: true });
    } finally {
      e.target.value = '';
    }
  };

  if (!activeRoom) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center', padding: 20 }}>
        <div className="card" style={{ maxWidth: 420, width: '100%' }}>
          <div className="card-title">
            <span>{bootError ? 'Unable to Connect to SmartLytze API' : 'Connecting to SmartLytze API...'}</span>
          </div>
          {bootError && (
            <>
              <div className="pill err">{bootError}</div>
              <div className="muted">
                Ensure <code>npm run dev:api</code> is running, then click Retry.
              </div>
              <button className="btn primary" onClick={() => void loadRooms()}>
                Retry Connection
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const selectedLight = activeRoom.lights.find((l) => l.id === selectedLightId) ?? null;

  const entityCounts = new Map<string, number>();
  for (const l of activeRoom.lights) {
    entityCounts.set(l.entityId, (entityCounts.get(l.entityId) ?? 0) + 1);
  }

  const selectTab = (next: Tab) => {
    setTab(next);
    setMobilePane(next);
  };

  return (
    <div className={`app-shell mobile-pane-${mobilePane}`}>
      <header className="topbar">
        <div className="brand">
          <span className={`brand-dot ${apiOnline ? '' : 'offline'}`} />
          <span className="brand-title">SmartLytze</span>
          <span className={`pill ${apiOnline ? 'ok' : 'err'} api-pill`}>
            {apiOnline ? `Ready • v${roomVersion}` : 'Offline'}
          </span>
        </div>

        <div className="row room-switcher">
          <select
            className="room-select"
            value={activeRoom.roomId}
            onChange={(e) => {
              const found = rooms.find((r) => r.room.roomId === e.target.value);
              if (found) {
                cancelPendingAutoSave();
                const prefCam =
                  found.room.cameras.find((c) => c.sourceType !== 'simulated') ??
                  found.room.cameras[0];
                setActiveRoom(found.room);
                setRoomVersion(found.version);
                setSelectedCameraId(prefCam?.id ?? null);
                setSelectedLightId(null);
                setSaveStatus(null);
              }
            }}
          >
            {rooms.map(({ room: r }) => (
              <option key={r.roomId} value={r.roomId}>
                {r.name} ({r.dimensions.join('×')}m)
              </option>
            ))}
          </select>
          <button className="btn new-room-btn" onClick={() => void addNewRoom()} title="New Room">
            <Plus size={15} /> <span className="hide-mobile">New Room</span>
          </button>
        </div>

        <nav className="tabs desktop-tabs">
          <button
            className={`tab-btn ${tab === 'control' ? 'active' : ''}`}
            onClick={() => selectTab('control')}
          >
            <Sliders size={15} /> Control
          </button>
          <button
            className={`tab-btn ${tab === 'room' ? 'active' : ''}`}
            onClick={() => selectTab('room')}
          >
            <Lightbulb size={15} /> Room &amp; Lights
          </button>
          <button
            className={`tab-btn ${tab === 'setup' ? 'active' : ''}`}
            onClick={() => selectTab('setup')}
          >
            <Camera size={15} /> Setup
          </button>
          <button
            className={`tab-btn ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => selectTab('settings')}
          >
            <Settings size={15} /> Settings
          </button>
        </nav>
      </header>

      <main className="main-grid">
        <section className="viewport-pane">
          <RoomViewport3D
            room={activeRoom}
            selectedLightId={selectedLightId}
            selectedCameraId={selectedCameraId}
            onSelectLight={setSelectedLightId}
            onMoveLight={handleMoveLight}
            onResizeLight={handleResizeLight}
            calibrations={calibrations}
            boardSpec={boardSpec}
            wallPlacement={wallPlacement}
            showBoardPreview={tab === 'setup' && setupStep === 'calibration'}
            telemetry={replayFrame ?? liveTelemetry}
          />
        </section>

        <aside className="sidebar-pane">
          {tab === 'control' && (
            <ControlPanel
              room={activeRoom}
              selectedCameraId={selectedCameraId}
              liveTelemetry={liveTelemetry}
              inferenceEnabled={inferenceEnabled}
              onToggleInference={setInferenceEnabled}
              clapGated={clapGated}
              onToggleClapGated={setClapGated}
              onUpdateRoom={updateRoom}
            />
          )}

          {tab === 'room' && (
            <>
              <div className="card">
                <div className="card-title">
                  <span>Lights in Room ({activeRoom.lights.length})</span>
                  <button className="btn primary" onClick={addLight}>
                    <Plus size={14} /> Add Light
                  </button>
                </div>
                <div className="muted">
                  Click any light in the 3D box (or below) to <b>Move</b> or <b>Resize</b> it.
                  Click empty space or press <code>Esc</code> to deselect. Multiple lights can share
                  the same Home Assistant ID.
                </div>

                {activeRoom.lights.length === 0 && (
                  <div className="muted">No lights in this room yet. Click Add Light to place your first fixture.</div>
                )}

                {activeRoom.lights.map((light) => {
                  const sharedCount = entityCounts.get(light.entityId) ?? 1;
                  return (
                    <div
                      key={light.id}
                      className={`list-item ${selectedLightId === light.id ? 'selected' : ''}`}
                      style={light.enabled ? undefined : { opacity: 0.6 }}
                      onClick={() =>
                        setSelectedLightId((prev) => (prev === light.id ? null : light.id))
                      }
                    >
                      <div className="row" style={{ minWidth: 0, flex: 1 }}>
                        <Lightbulb size={15} color={light.enabled ? '#facc15' : '#64748b'} style={{ flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>
                            {light.name} {!light.enabled && <span className="muted">(disabled)</span>}
                          </div>
                          <div className="muted mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {light.entityId}
                            {sharedCount > 1 ? ` (shared ×${sharedCount})` : ''}
                            {light.clapCountOverride ? ` • ${light.clapCountOverride} claps` : ''}
                            {light.actionOverride ? ` • ${light.actionOverride}` : ''}
                          </div>
                        </div>
                      </div>
                      <button
                        className="btn danger"
                        style={{ flexShrink: 0 }}
                        title={`Delete ${light.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteLight(light);
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}

                {selectedLight && (() => {
                  const inHaList = haLights.some((h) => h.entityId === selectedLight.entityId);
                  const isManual = Boolean(manualEntityMode[selectedLight.id]) || haLights.length === 0 || !inHaList;
                  const boxSize: Vec3 = selectedLight.size ?? [0.45, 0.35, 0.2];

                  return (
                    <div className="card" style={{ background: 'var(--panel-alt)' }}>
                      <div className="card-title">
                        <span>Editing: {selectedLight.name}</span>
                        <div className="row">
                          <button
                            className={`btn ${selectedLight.enabled ? '' : 'warn'}`}
                            onClick={() =>
                              updateLight(selectedLight.id, { enabled: !selectedLight.enabled })
                            }
                          >
                            {selectedLight.enabled ? 'Enabled' : 'Disabled'}
                          </button>
                          <button className="btn" onClick={() => setSelectedLightId(null)}>
                            Done
                          </button>
                        </div>
                      </div>

                      <label className="field">
                        Friendly Name
                        <input
                          value={selectedLight.name}
                          onChange={(e) => updateLight(selectedLight.id, { name: e.target.value })}
                        />
                      </label>

                      <label className="field">
                        Home Assistant Light / Switch
                        {haLights.length > 0 && !isManual ? (
                          <select
                            value={selectedLight.entityId}
                            onChange={(e) => {
                              if (e.target.value === '__manual__') {
                                setManualEntityMode((m) => ({ ...m, [selectedLight.id]: true }));
                              } else {
                                updateLight(selectedLight.id, { entityId: e.target.value });
                              }
                            }}
                          >
                            {haLights.map((h) => (
                              <option key={h.entityId} value={h.entityId}>
                                {h.name} ({h.entityId})
                              </option>
                            ))}
                            <option value="__manual__">Enter entity ID manually...</option>
                          </select>
                        ) : (
                          <div className="row" style={{ flexWrap: 'nowrap', width: '100%' }}>
                            <input
                              value={selectedLight.entityId}
                              onChange={(e) =>
                                updateLight(selectedLight.id, { entityId: e.target.value })
                              }
                              style={{ flex: 1, minWidth: 0, width: 'auto' }}
                            />
                            {haLights.length > 0 && (
                              <button
                                type="button"
                                className="btn"
                                style={{ flexShrink: 0 }}
                                onClick={() => {
                                  setManualEntityMode((m) => ({ ...m, [selectedLight.id]: false }));
                                  if (!inHaList && haLights[0]) {
                                    updateLight(selectedLight.id, { entityId: haLights[0].entityId });
                                  }
                                }}
                              >
                                Pick List
                              </button>
                            )}
                          </div>
                        )}
                      </label>

                      <div className="grid-2">
                        <label className="field">
                          Shape
                          <select
                            value={selectedLight.shape}
                            onChange={(e) =>
                              updateLight(selectedLight.id, {
                                shape: e.target.value as 'sphere' | 'box',
                                radius: selectedLight.radius ?? 0.22,
                                size: selectedLight.size ?? [0.45, 0.35, 0.2],
                              })
                            }
                          >
                            <option value="sphere">Sphere (Bulb / Can)</option>
                            <option value="box">Rectangular Box (Bar / Panel)</option>
                          </select>
                        </label>

                        {selectedLight.shape === 'sphere' && (
                          <label className="field">
                            Radius (m)
                            <NumberInput
                              min={0.05}
                              max={3}
                              decimals={4}
                              value={selectedLight.radius ?? 0.22}
                              onChange={(val) => updateLight(selectedLight.id, { radius: val })}
                            />
                          </label>
                        )}
                      </div>

                      {selectedLight.shape === 'box' && (
                        <div className="grid-3">
                          <label className="field">
                            <span style={{ color: '#f87171' }}>Width X (m)</span>
                            <NumberInput
                              min={0.05}
                              max={10}
                              decimals={4}
                              accentColor="#ef4444"
                              value={boxSize[0]}
                              onChange={(val) =>
                                updateLight(selectedLight.id, (prev) => {
                                  const sz = prev.size ?? [0.45, 0.35, 0.2];
                                  return { ...prev, size: [val, sz[1], sz[2]] };
                                })
                              }
                            />
                          </label>
                          <label className="field">
                            <span style={{ color: '#4ade80' }}>Depth Y (m)</span>
                            <NumberInput
                              min={0.05}
                              max={10}
                              decimals={4}
                              accentColor="#22c55e"
                              value={boxSize[1]}
                              onChange={(val) =>
                                updateLight(selectedLight.id, (prev) => {
                                  const sz = prev.size ?? [0.45, 0.35, 0.2];
                                  return { ...prev, size: [sz[0], val, sz[2]] };
                                })
                              }
                            />
                          </label>
                          <label className="field">
                            <span style={{ color: '#60a5fa' }}>Height Z (m)</span>
                            <NumberInput
                              min={0.05}
                              max={6}
                              decimals={4}
                              accentColor="#3b82f6"
                              value={boxSize[2]}
                              onChange={(val) =>
                                updateLight(selectedLight.id, (prev) => {
                                  const sz = prev.size ?? [0.45, 0.35, 0.2];
                                  return { ...prev, size: [sz[0], sz[1], val] };
                                })
                              }
                            />
                          </label>
                        </div>
                      )}

                      <div className="grid-3">
                        <label className="field">
                          <span style={{ color: '#f87171' }}>Pos X (m)</span>
                          <NumberInput
                            decimals={4}
                            accentColor="#ef4444"
                            value={selectedLight.center[0]}
                            onChange={(val) =>
                              updateLight(selectedLight.id, (prev) => ({
                                ...prev,
                                center: [val, prev.center[1], prev.center[2]],
                              }))
                            }
                          />
                        </label>
                        <label className="field">
                          <span style={{ color: '#4ade80' }}>Pos Y (m)</span>
                          <NumberInput
                            decimals={4}
                            accentColor="#22c55e"
                            value={selectedLight.center[1]}
                            onChange={(val) =>
                              updateLight(selectedLight.id, (prev) => ({
                                ...prev,
                                center: [prev.center[0], val, prev.center[2]],
                              }))
                            }
                          />
                        </label>
                        <label className="field">
                          <span style={{ color: '#60a5fa' }}>Pos Z (m)</span>
                          <NumberInput
                            decimals={4}
                            accentColor="#3b82f6"
                            value={selectedLight.center[2]}
                            onChange={(val) =>
                              updateLight(selectedLight.id, (prev) => ({
                                ...prev,
                                center: [prev.center[0], prev.center[1], val],
                              }))
                            }
                          />
                        </label>
                      </div>

                      <div className="grid-2">
                        <label className="field">
                          Clap Action Override
                          <select
                            value={selectedLight.actionOverride ?? 'default'}
                            onChange={(e) =>
                              updateLight(selectedLight.id, {
                                actionOverride:
                                  e.target.value === 'default'
                                    ? null
                                    : (e.target.value as LightActionMode),
                              })
                            }
                          >
                            <option value="default">
                              Use Room Default ({activeRoom.clapAction})
                            </option>
                            <option value="toggle">Toggle On/Off</option>
                            <option value="turn_on">Turn On Only</option>
                            <option value="turn_off">Turn Off Only</option>
                          </select>
                        </label>
                        <label className="field">
                          Clap Count Override
                          <select
                            value={
                              selectedLight.clapCountOverride === null ||
                              selectedLight.clapCountOverride === undefined
                                ? 'default'
                                : String(selectedLight.clapCountOverride)
                            }
                            onChange={(e) =>
                              updateLight(selectedLight.id, {
                                clapCountOverride:
                                  e.target.value === 'default' ? null : Number(e.target.value),
                              })
                            }
                          >
                            <option value="default">
                              Use Room Default ({activeRoom.clapCount} claps)
                            </option>
                            <option value="2">2 claps</option>
                            <option value="3">3 claps</option>
                            <option value="4">4 claps</option>
                            <option value="5">5 claps</option>
                          </select>
                        </label>
                      </div>
                    </div>
                  );
                })()}
              </div>

              <div className="card">
                <div className="card-title">
                  <span>Room Box Size (Meters)</span>
                  <button className="btn primary" onClick={() => void saveRoomNow(activeRoom)}>
                    <Save size={14} /> Save
                  </button>
                </div>

                <div className="grid-2">
                  <label className="field">
                    Room Name
                    <input
                      value={activeRoom.name}
                      onChange={(e) => updateRoom({ name: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    Aim Cone Width (°)
                    <NumberInput
                      min={3}
                      max={45}
                      decimals={1}
                      value={activeRoom.acceptanceHalfAngleDeg}
                      onChange={(val) => updateRoom({ acceptanceHalfAngleDeg: val })}
                    />
                  </label>
                </div>

                <div className="grid-3">
                  <label className="field">
                    <span style={{ color: '#f87171', fontWeight: 600 }}>Length X (m)</span>
                    <NumberInput
                      min={0.6}
                      max={30}
                      decimals={4}
                      accentColor="#ef4444"
                      value={activeRoom.dimensions[0]}
                      onChange={(val) =>
                        mutateActiveRoom((prev) => ({
                          ...prev,
                          dimensions: [val, prev.dimensions[1], prev.dimensions[2]],
                        }))
                      }
                    />
                  </label>
                  <label className="field">
                    <span style={{ color: '#4ade80', fontWeight: 600 }}>Width Y (m)</span>
                    <NumberInput
                      min={0.6}
                      max={30}
                      decimals={4}
                      accentColor="#22c55e"
                      value={activeRoom.dimensions[1]}
                      onChange={(val) =>
                        mutateActiveRoom((prev) => ({
                          ...prev,
                          dimensions: [prev.dimensions[0], val, prev.dimensions[2]],
                        }))
                      }
                    />
                  </label>
                  <label className="field">
                    <span style={{ color: '#60a5fa', fontWeight: 600 }}>Height Z (m)</span>
                    <NumberInput
                      min={1.1}
                      max={10}
                      decimals={4}
                      accentColor="#3b82f6"
                      value={activeRoom.dimensions[2]}
                      onChange={(val) =>
                        mutateActiveRoom((prev) => ({
                          ...prev,
                          dimensions: [prev.dimensions[0], prev.dimensions[1], val],
                        }))
                      }
                    />
                  </label>
                </div>

                {saveStatus && (
                  <div className={`pill ${saveStatus.isError ? 'err' : 'ok'}`}>
                    {saveStatus.text}
                  </div>
                )}
              </div>
            </>
          )}

          {tab === 'setup' && (
            <>
              <div className="segmented">
                <button
                  type="button"
                  className={`seg-btn ${setupStep === 'cameras' ? 'active' : ''}`}
                  onClick={() => setSetupStep('cameras')}
                >
                  1. Camera &amp; Feed
                </button>
                <button
                  type="button"
                  className={`seg-btn ${setupStep === 'calibration' ? 'active' : ''}`}
                  onClick={() => setSetupStep('calibration')}
                >
                  2. Calibrate Position
                </button>
              </div>

              {setupStep === 'cameras' ? (
                <CameraFeedPanel
                  room={activeRoom}
                  selectedCameraId={selectedCameraId}
                  streamActive={mobilePane !== '3d'}
                  onSelectCamera={setSelectedCameraId}
                  onRoomUpdated={(updated) => {
                    setActiveRoom(updated);
                    upsertRoomEntry({ room: updated, version: roomVersion + 1 });
                    setRoomVersion((v) => v + 1);
                    if (
                      selectedCameraId &&
                      !updated.cameras.some((c) => c.id === selectedCameraId)
                    ) {
                      setSelectedCameraId(updated.cameras[0]?.id ?? null);
                    }
                  }}
                />
              ) : (
                <CalibrationWizard
                  room={activeRoom}
                  selectedCameraId={selectedCameraId}
                  calibrations={calibrations}
                  boardSpec={boardSpec}
                  onChangeBoardSpec={setBoardSpec}
                  wallPlacement={wallPlacement}
                  onChangeWallPlacement={setWallPlacement}
                  onCalibrationsUpdated={() => {
                    void loadCalibrations(activeRoom.roomId);
                    void loadRooms(true);
                  }}
                />
              )}
            </>
          )}

          {tab === 'settings' && (
            <SettingsPanel
              room={activeRoom}
              selectedCameraId={selectedCameraId}
              liveTelemetry={liveTelemetry}
              haLights={haLights}
              onRefreshHaLights={refreshHaLights}
              onUpdateRoom={updateRoom}
              onExportRoom={exportRoomJson}
              onImportRoom={importRoomJson}
              onReplayFrame={setReplayFrame}
            />
          )}
        </aside>
      </main>

      <nav className="mobile-nav" aria-label="Mobile navigation">
        <button
          className={`mobile-nav-btn ${mobilePane === '3d' ? 'active' : ''}`}
          onClick={() => setMobilePane('3d')}
        >
          <Box size={18} />
          <span>3D Box</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'control' ? 'active' : ''}`}
          onClick={() => selectTab('control')}
        >
          <Sliders size={18} />
          <span>Control</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'room' ? 'active' : ''}`}
          onClick={() => selectTab('room')}
        >
          <Lightbulb size={18} />
          <span>Room</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'setup' ? 'active' : ''}`}
          onClick={() => selectTab('setup')}
        >
          <Camera size={18} />
          <span>Setup</span>
        </button>
        <button
          className={`mobile-nav-btn ${mobilePane === 'settings' ? 'active' : ''}`}
          onClick={() => selectTab('settings')}
        >
          <Settings size={18} />
          <span>Settings</span>
        </button>
      </nav>
    </div>
  );
}
