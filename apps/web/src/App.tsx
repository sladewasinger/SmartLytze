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

export function App() {
  const [rooms, setRooms] = useState<RoomConfig[]>([]);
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
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [apiOnline, setApiOnline] = useState(false);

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

  const scheduleAutoSave = (nextRoom: RoomConfig) => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
    }
    autoSaveTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(nextRoom.roomId)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(nextRoom),
        });
        if (!res.ok) return;
        const data = await res.json();
        setRoomVersion(data.version);
        setRooms((prev) => [...prev.filter((r) => r.roomId !== data.room.roomId), data.room]);
        setSaveStatus(`Saved v${data.version}`);
      } catch {
        // Ignore transient network errors during drag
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

  const loadRooms = async () => {
    try {
      const rRes = await fetch('/api/rooms');
      if (rRes.ok) {
        setApiOnline(true);
        const data = await rRes.json();
        const loaded = (data.rooms as Array<{ room: RoomConfig; version: number }>) ?? [];
        setRooms(loaded.map((x) => x.room));
        if (loaded.length > 0 && !activeRoom) {
          const firstRoom = loaded[0].room;
          const preferredCam =
            firstRoom.cameras.find((c) => c.sourceType !== 'simulated') ?? firstRoom.cameras[0];
          setActiveRoom(firstRoom);
          setRoomVersion(loaded[0].version);
          setSelectedCameraId(preferredCam?.id ?? null);
          setSelectedLightId(null);
        }
      } else {
        setApiOnline(false);
      }
      fetch('/api/health')
        .then((hRes) => setApiOnline(hRes.ok))
        .catch(() => {});
    } catch {
      setApiOnline(false);
    }
  };

  const loadCalibrations = async (roomId: string) => {
    const res = await fetch(`/api/calibrations?roomId=${encodeURIComponent(roomId)}`);
    if (res.ok) {
      const data = await res.json();
      setCalibrations(data.calibrations ?? []);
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

  useEffect(() => {
    if (!activeRoom) return;
    const camId = selectedCameraId ?? activeRoom.cameras[0]?.id ?? 'cam-sim-1';
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}/ws/telemetry?roomId=${encodeURIComponent(activeRoom.roomId)}&cameraId=${encodeURIComponent(camId)}&inference=${inferenceEnabled ? '1' : '0'}&clapGated=${clapGated ? '1' : '0'}`,
    );
    ws.onmessage = (evt) => {
      try {
        setLiveTelemetry(JSON.parse(evt.data) as TelemetryFrame);
      } catch {
        // Ignore malformed frame
      }
    };
    return () => ws.close();
  }, [activeRoom?.roomId, selectedCameraId, inferenceEnabled, clapGated]);

  const updateRoom = (patch: Partial<RoomConfig>) => {
    setActiveRoom((prev) => {
      if (!prev) return prev;
      const nextRoom: RoomConfig = { ...prev, ...patch };
      scheduleAutoSave(nextRoom);
      return nextRoom;
    });
  };

  const saveRoomNow = async (roomToSave: RoomConfig) => {
    setSaveStatus(null);
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomToSave.roomId)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(roomToSave),
    });
    const data = await res.json();
    if (!res.ok) {
      setSaveStatus(`Validation error: ${JSON.stringify(data.error)}`);
      return;
    }
    setActiveRoom(data.room);
    setRoomVersion(data.version);
    setRooms((prev) => [...prev.filter((r) => r.roomId !== data.room.roomId), data.room]);
    setSaveStatus(`Saved v${data.version}`);
  };

  const addNewRoom = async () => {
    const id = `room-${Date.now().toString().slice(-4)}`;
    const newRoom: RoomConfig = {
      schemaVersion: 1,
      roomId: id,
      name: `New Room (${id})`,
      units: 'm',
      axes: 'right-handed-z-up',
      dimensions: [4.2, 3.6, 2.45],
      cameras: [
        {
          id: `cam-${id}`,
          name: 'Simulated Camera',
          sourceType: 'simulated',
          streamSecretRef: `cam-${id}`,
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
      dryRun: true,
    };
    await saveRoomNow(newRoom);
    setActiveRoom(newRoom);
    setSelectedCameraId(newRoom.cameras[0].id);
    setSelectedLightId(null);
  };

  const addLight = () => {
    if (!activeRoom) return;
    const id = `light-${Date.now().toString().slice(-4)}`;
    const defaultEntity =
      haLights[0]?.entityId ??
      `light.${activeRoom.roomId.replace(/-/g, '_')}_${activeRoom.lights.length + 1}`;
    const nextLight: LightFixture = {
      id,
      name: `Light ${activeRoom.lights.length + 1}`,
      entityId: defaultEntity,
      shape: 'sphere',
      center: [
        Number((activeRoom.dimensions[0] / 2).toFixed(2)),
        Number((activeRoom.dimensions[1] / 2).toFixed(2)),
        Number((activeRoom.dimensions[2] - 0.1).toFixed(2)),
      ],
      radius: 0.22,
      size: [0.45, 0.35, 0.2],
      enabled: true,
      actionOverride: null,
      clapCountOverride: null,
    };
    const nextRoom: RoomConfig = { ...activeRoom, lights: [...activeRoom.lights, nextLight] };
    setActiveRoom(nextRoom);
    setSelectedLightId(id);
    scheduleAutoSave(nextRoom);
  };

  const updateLight = (id: string, patch: Partial<LightFixture>) => {
    setActiveRoom((prev) => {
      if (!prev) return prev;
      const nextRoom: RoomConfig = {
        ...prev,
        lights: prev.lights.map((l) => (l.id === id ? { ...l, ...patch } : l)),
      };
      scheduleAutoSave(nextRoom);
      return nextRoom;
    });
  };

  const deleteLight = (id: string) => {
    setActiveRoom((prev) => {
      if (!prev) return prev;
      const nextRoom: RoomConfig = {
        ...prev,
        lights: prev.lights.filter((l) => l.id !== id),
      };
      scheduleAutoSave(nextRoom);
      return nextRoom;
    });
    setSelectedLightId((prev) => (prev === id ? null : prev));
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
    const text = await file.text();
    const res = await fetch('/api/rooms/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: text,
    });
    if (res.ok) {
      const data = await res.json();
      setActiveRoom(data.room);
      setRoomVersion(data.version);
      setSelectedLightId(null);
      await loadRooms();
    }
    e.target.value = '';
  };

  if (!activeRoom) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="card">Connecting to SmartLytze API...</div>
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
          <span className="brand-dot" />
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
              const found = rooms.find((r) => r.roomId === e.target.value);
              if (found) {
                const prefCam =
                  found.cameras.find((c) => c.sourceType !== 'simulated') ?? found.cameras[0];
                setActiveRoom(found);
                setSelectedCameraId(prefCam?.id ?? null);
                setSelectedLightId(null);
              }
            }}
          >
            {rooms.map((r) => (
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

                {activeRoom.lights.map((light) => {
                  const sharedCount = entityCounts.get(light.entityId) ?? 1;
                  return (
                    <div
                      key={light.id}
                      className={`list-item ${selectedLightId === light.id ? 'selected' : ''}`}
                      onClick={() =>
                        setSelectedLightId((prev) => (prev === light.id ? null : light.id))
                      }
                    >
                      <div className="row" style={{ minWidth: 0, flex: 1 }}>
                        <Lightbulb size={15} color="#facc15" style={{ flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>{light.name}</div>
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
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteLight(light.id);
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
                        <button className="btn" onClick={() => setSelectedLightId(null)}>
                          Done
                        </button>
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
                                updateLight(selectedLight.id, {
                                  size: [val, boxSize[1], boxSize[2]],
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
                                updateLight(selectedLight.id, {
                                  size: [boxSize[0], val, boxSize[2]],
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
                                updateLight(selectedLight.id, {
                                  size: [boxSize[0], boxSize[1], val],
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
                              updateLight(selectedLight.id, {
                                center: [val, selectedLight.center[1], selectedLight.center[2]],
                              })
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
                              updateLight(selectedLight.id, {
                                center: [selectedLight.center[0], val, selectedLight.center[2]],
                              })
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
                              updateLight(selectedLight.id, {
                                center: [selectedLight.center[0], selectedLight.center[1], val],
                              })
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
                        updateRoom({
                          dimensions: [val, activeRoom.dimensions[1], activeRoom.dimensions[2]],
                        })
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
                        updateRoom({
                          dimensions: [activeRoom.dimensions[0], val, activeRoom.dimensions[2]],
                        })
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
                        updateRoom({
                          dimensions: [activeRoom.dimensions[0], activeRoom.dimensions[1], val],
                        })
                      }
                    />
                  </label>
                </div>

                {saveStatus && <div className="pill ok">{saveStatus}</div>}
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
                  onSelectCamera={setSelectedCameraId}
                  onRoomUpdated={(updated) => setActiveRoom(updated)}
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
                  onCalibrationsUpdated={() => void loadCalibrations(activeRoom.roomId)}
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
