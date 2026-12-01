import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, AlertTriangle, Battery, CircleDot, Clock3, MapPin, Plane, Radio, Signal, Wifi, WifiOff } from 'lucide-react';
import { LiveMap } from './LiveMap';
import { OperationsMap } from './OperationsMap';
import { useOperationalStream } from './useOperationalStream';
import { ConfirmDialog } from '../../components/modals/ConfirmDialog';
import { useLiveStore, type Command } from '../../store/liveStore';
import { useOperationsStore } from '../../store/operationsStore';
import { useAuthStore } from '../../store/authStore';
import { hasPermission, ROLE_LABEL } from '../../services/permissions';
import { api } from '../../services/api';
import { fmtUtc } from '../../utils/format';
import { haversine } from '../../utils/geo';
import type { LatLng } from '../../types';
import { analyzeRouteGeofences } from '../mission-planning/geofenceAnalysis';
import { RouteGeofenceWarnings } from '../mission-planning/BackendGeofences';

const STALE_AFTER_MS = 30_000;

interface OperationsEvent {
  id: string;
  time: number;
  category: string;
  severity: string;
  text: string;
  location?: LatLng;
  aircraftId?: string;
}

function fresh(aircraft: { lastTelemetryAt: string | null }) {
  const timestamp = aircraft.lastTelemetryAt ? Date.parse(aircraft.lastTelemetryAt) : NaN;
  return Number.isFinite(timestamp) && Date.now() - timestamp <= STALE_AFTER_MS;
}

function aircraftCondition(aircraft: { lastTelemetryAt: string | null; batteryPct?: number }): 'healthy' | 'warning' | 'unknown' {
  if (!fresh(aircraft)) return 'unknown';
  return aircraft.batteryPct != null && aircraft.batteryPct <= 20 ? 'warning' : 'healthy';
}

function value(value: number | undefined, digits = 1, unit = '') {
  return value == null || !Number.isFinite(value) ? 'Unavailable' : `${value.toFixed(digits)}${unit}`;
}

function BackendCommandControls({ missionId, aircraftId, status }: { missionId: string; aircraftId?: string; status: string }) {
  const token = useAuthStore((state) => state.accessToken);
  const role = useAuthStore((state) => state.user?.role);
  const [pending, setPending] = useState<Command | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [history, setHistory] = useState<{ id: string; type: string; status: string }[]>([]);
  const canExecute = hasPermission(role, 'mission:execute');
  const canAbort = hasPermission(role, 'mission:abort');
  const enabled = canExecute && status === 'submitted' && !!aircraftId && !!token && !busy;

  useEffect(() => {
    let active = true;
    if (!missionId || !token) return () => { active = false; };
    void api.listCommands(missionId, token).then((commands) => {
      if (active) setHistory(commands);
    }).catch((error: unknown) => {
      if (active) setNotice(error instanceof Error ? error.message : 'Command history is unavailable.');
    });
    return () => { active = false; };
  }, [missionId, token]);

  const confirm = async () => {
    const command = pending;
    if (!command || !token) return;
    if (!globalThis.crypto?.randomUUID) {
      setNotice('This browser cannot create a secure command request ID.');
      setPending(null);
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const queued = await api.queueCommand(missionId, command, globalThis.crypto.randomUUID(), token);
      setHistory((items) => [queued, ...items].slice(0, 100));
      setNotice(`${command.toUpperCase()} queued. Delivery and execution are not confirmed.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The command could not be queued.');
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  if (!canExecute) return <section className="ops-section"><h3>Operational controls</h3><p className="ops-muted">Your role is view-only.</p></section>;
  return <section className="ops-section">
    <div className="ops-section-title"><h3>Operational controls</h3><span className="ops-muted">Queue only</span></div>
    {!aircraftId ? <p className="ops-muted">No aircraft is assigned to this mission.</p> : null}
    {status !== 'submitted' ? <p className="ops-muted">Only submitted missions can receive backend commands.</p> : null}
    <div className="ops-command-buttons">
      <button className="ops-command" disabled={!enabled} onClick={() => setPending('loiter')}>Loiter</button>
      <button className="ops-command" disabled={!enabled} onClick={() => setPending('rtl')}>Return to launch</button>
      {canAbort ? <button className="ops-command critical" disabled={!enabled} onClick={() => setPending('abort')}>Abort</button> : null}
    </div>
    <p className="ops-muted">Backend queueing is not aircraft acknowledgement or execution.</p>
    {notice ? <p className="ops-notice" role="status">{notice}</p> : null}
    {history.slice(0, 3).map((command) => <p className="ops-command-history" key={command.id}>
      {command.type.toUpperCase()} · {command.status}
    </p>)}
    {pending ? <ConfirmDialog open title={`${pending.toUpperCase()} mission?`}
      body={`Confirm queuing ${pending.toUpperCase()} for ${aircraftId ?? 'the assigned aircraft'}.`}
      consequences={['The backend may expire a queued command before retrieval.', 'Queueing does not confirm delivery or execution.']}
      confirmLabel={`Queue ${pending.toUpperCase()}`} tone={pending === 'abort' ? 'crit' : 'warn'}
      requireAck={pending === 'abort'} onCancel={() => setPending(null)} onConfirm={() => { void confirm(); }} /> : null}
  </section>;
}

export default function LiveOperations() {
  const token = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const role = user?.role;
  const aircraft = useOperationsStore((state) => state.aircraft);
  const missions = useOperationsStore((state) => state.missions);
  const geofences = useOperationsStore((state) => state.geofences);
  const geofenceError = useOperationsStore((state) => state.geofenceError);
  const selectedAircraftId = useOperationsStore((state) => state.selectedAircraftId);
  const selectedMissionId = useOperationsStore((state) => state.selectedMissionId);
  const telemetry = useOperationsStore((state) => state.telemetry);
  const rf = useOperationsStore((state) => state.rf);
  const camera = useOperationsStore((state) => state.camera);
  const events = useOperationsStore((state) => state.events);
  const loading = useOperationsStore((state) => state.loading);
  const error = useOperationsStore((state) => state.error);
  const streamState = useOperationsStore((state) => state.streamState);
  const streamError = useOperationsStore((state) => state.streamError);
  const lastMessageAt = useOperationsStore((state) => state.lastMessageAt);
  const load = useOperationsStore((state) => state.load);
  const selectAircraft = useOperationsStore((state) => state.selectAircraft);
  const selectMission = useOperationsStore((state) => state.selectMission);
  const live = useLiveStore();
  const [demoView, setDemoView] = useState(false);
  const [utc, setUtc] = useState(() => new Date().toISOString().slice(11, 19));
  const [eventCategory, setEventCategory] = useState('all');
  const [eventSeverity, setEventSeverity] = useState('all');
  const [focusPoint, setFocusPoint] = useState<{ location: LatLng; nonce: number } | null>(null);
  const selectedAircraft = aircraft.find((item) => item.id === selectedAircraftId);
  const selectedMission = missions.find((item) => item.id === selectedMissionId);
  const streamMissionIds = useMemo(() => missions
    .filter((mission) => mission.status === 'submitted' && !!mission.assignedAircraft)
    .map((mission) => mission.id), [missions]);

  useEffect(() => {
    if (!token) return;
    void load(token);
    const timer = window.setInterval(() => { void load(token); }, 30_000);
    return () => window.clearInterval(timer);
  }, [load, token]);

  useEffect(() => {
    const timer = window.setInterval(() => setUtc(new Date().toISOString().slice(11, 19)), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useOperationalStream(demoView ? [] : streamMissionIds, selectedMissionId, token);

  const connected = aircraft.filter(fresh).length;
  const stale = aircraft.length - connected;
  const warnings = aircraft.filter((item) => aircraftCondition(item) === 'warning').length;
  const latest = telemetry.at(-1);
  const ageMs = selectedAircraft?.lastTelemetryAt ? Date.now() - Date.parse(selectedAircraft.lastTelemetryAt) : Number.POSITIVE_INFINITY;
  const distanceM = useMemo(() => telemetry.slice(1).reduce((sum, record, index) => {
    const previous = telemetry[index];
    return sum + haversine({ lat: previous.lat, lng: previous.lng }, { lat: record.lat, lng: record.lng });
  }, 0), [telemetry]);
  const progress = selectedMission && latest
    ? selectedMission.waypoints.filter((waypoint) => haversine({ lat: waypoint.lat, lng: waypoint.lng }, { lat: latest.lat, lng: latest.lng }) <= 20).length
    : null;
  const geofenceAnalysis = analyzeRouteGeofences(selectedMission?.waypoints ?? [], geofences, !!geofenceError);

  const eventRows = useMemo<OperationsEvent[]>(() => [
    ...events.map((event) => ({ id: `mission-${event.id}`, time: event.t, category: 'Mission', severity: event.level, text: event.text, aircraftId: selectedMission?.assignedAircraft })),
    ...rf.map((detection) => ({ id: `rf-${detection.id}`, time: detection.t, category: 'RF detection', severity: 'warn',
      text: `${detection.id} · ${detection.freqMHz} MHz · ${detection.dbm} dBm`, location: { lat: detection.lat, lng: detection.lng }, aircraftId: selectedMission?.assignedAircraft })),
    ...camera.map((detection) => ({ id: `camera-${detection.id}`, time: detection.t, category: 'AI camera', severity: 'warn',
      text: `${detection.label} · ${Math.round(detection.confidence * 100)}% confidence`, location: { lat: detection.lat, lng: detection.lng }, aircraftId: selectedMission?.assignedAircraft })),
    ...aircraft.flatMap((item) => {
      const batteryPct = item.batteryPct;
      const time = item.lastTelemetryAt ? Date.parse(item.lastTelemetryAt) : NaN;
      if (batteryPct == null || batteryPct > 20 || !Number.isFinite(time)) return [];
      return [{
        id: `battery-${item.id}`, time,
        category: 'Aircraft', severity: 'warn', text: `${item.id} battery low · ${Math.round(batteryPct)}%`,
        aircraftId: item.id,
        ...(item.latitude != null && item.longitude != null ? { location: { lat: item.latitude, lng: item.longitude } } : {}),
      }];
    }),
  ].sort((a, b) => b.time - a.time), [aircraft, camera, events, rf, selectedMission?.assignedAircraft]);
  const visibleEvents = eventRows.filter((event) =>
    (eventCategory === 'all' || event.category === eventCategory)
    && (eventSeverity === 'all' || event.severity === eventSeverity));

  return (
    <div className="operations-page">
      <header className="operations-header">
        <div className="operations-brand">
          <span className="operations-mark">ASI</span>
          <span><strong>AIHS Ground Control</strong><small>LIVE OPERATIONS</small></span>
        </div>
        <div className="operations-context">
          <span>MISSION <strong>{selectedMission?.id ?? '—'}</strong></span>
          <span>AIRCRAFT <strong>{selectedAircraft?.id ?? '—'}</strong></span>
          <span>STATUS <strong>{selectedMission?.status?.toUpperCase() ?? 'UNASSIGNED'}</strong></span>
        </div>
        <div className="operations-system">
          <span className={`ops-state ${streamState === 'live' ? 'healthy' : streamState === 'connecting' || streamState === 'reconnecting' ? 'warning' : streamState === 'authentication-error' ? 'critical' : ''}`}>
            {streamState === 'live' ? <Wifi size={14} /> : streamState === 'offline' ? <WifiOff size={14} /> : <Activity size={14} />}
            {streamState === 'live' ? 'WEBSOCKET CONNECTED' : streamState === 'authentication-error' ? 'STREAM AUTHENTICATION FAILED' : `SELECTED STREAM ${streamState.toUpperCase()}`}
          </span>
          <span className="ops-state"><CircleDot size={13} /> API {loading ? 'SYNCING' : error ? 'ERROR' : token ? 'CONNECTED' : 'OFFLINE'}</span>
          {streamError ? <span className="ops-stream-error" role="status">{streamError}</span> : null}
          <span className="ops-clock"><Clock3 size={14} /> UTC {utc}</span>
          {user ? <span className="ops-user">{ROLE_LABEL[user.role]}</span> : null}
        </div>
      </header>

      <div className="operations-workspace">
        <aside className="operations-left" aria-label="Aircraft and mission selection">
          <section className="ops-section">
            <div className="ops-section-title"><h3>Assigned aircraft</h3><span>{aircraft.length} listed</span></div>
            <div className="ops-counts">
              <span><i className="state-dot healthy" />{connected} live</span>
              <span><i className="state-dot warning" />{warnings} warning</span>
              <span><i className="state-dot unknown" />{stale} stale / unknown</span>
            </div>
            {loading && !aircraft.length ? <p className="ops-muted">Loading configured aircraft…</p> : null}
            {!loading && !aircraft.length ? <p className="ops-empty">No configured aircraft are assigned to your operator missions.</p> : null}
            <div className="ops-aircraft-list">
              {aircraft.map((item) => {
                const condition = aircraftCondition(item);
                const mission = missions.find((record) => record.id === item.missionId);
                return <button key={item.id} className={`ops-aircraft-row ${item.id === selectedAircraftId ? 'selected' : ''}`}
                  onClick={() => { selectAircraft(item.id); setDemoView(false); }} aria-pressed={item.id === selectedAircraftId}>
                  <span className={`state-dot ${condition}`} />
                  <span className="ops-aircraft-copy"><strong>{item.id}</strong>
                    <small>{mission ? `Mission ${mission.id}` : 'Mission metadata unavailable'}</small>
                  </span>
                  <span className="ops-aircraft-meta">{condition === 'warning' ? 'WARNING' : condition === 'healthy' ? 'LIVE' : item.lastTelemetryAt ? 'STALE' : 'UNKNOWN'}
                    <small>{item.batteryPct == null ? 'Battery —' : `Battery ${Math.round(item.batteryPct)}%`}</small>
                  </span>
                </button>;
              })}
            </div>
          </section>
          <section className="ops-section ops-missions">
            <div className="ops-section-title"><h3>Missions</h3><Link to="/planning">Planning</Link></div>
            {!missions.length ? <p className="ops-empty">No operator missions found.</p> : missions.map((mission) =>
              <button key={mission.id} className={`ops-mission-row ${mission.id === selectedMissionId ? 'selected' : ''}`}
                onClick={() => { selectMission(mission.id); setDemoView(false); }} aria-pressed={mission.id === selectedMissionId}>
                <span><strong>{mission.id}</strong><small>{mission.assignedAircraft ?? 'Unassigned aircraft'}</small></span>
                <span className={`ops-mission-status ${mission.status}`}>{mission.status}</span>
              </button>)}
          </section>
          {error ? <p className="ops-error" role="alert">{error}</p> : null}
        </aside>

        <section className="operations-map-area" aria-label="Operational map">
          <div className="ops-map-toolbar">
            <strong>{demoView ? 'DEMO SIMULATION' : 'OPERATIONAL MAP'}</strong>
            <div role="group" aria-label="Map data mode">
              <button className={!demoView ? 'active' : ''} onClick={() => setDemoView(false)}>Backend</button>
              <button className={demoView ? 'active' : ''} onClick={() => setDemoView(true)}>Demo</button>
            </div>
            <span>{demoView ? 'Synthetic scenario · isolated from backend' : `${aircraft.length} assigned aircraft · ${geofences.length} geofences`}</span>
          </div>
          {demoView
            ? <LiveMap />
            : <OperationsMap aircraft={aircraft} selectedAircraftId={selectedAircraftId} onSelectAircraft={selectAircraft}
              mission={selectedMission} telemetry={telemetry} rf={rf} camera={camera} geofences={geofences} geofenceError={geofenceError}
              focusPoint={focusPoint} />}
        </section>

        <aside className="operations-right" aria-label="Selected aircraft telemetry">
          {selectedMission ? <RouteGeofenceWarnings analysis={geofenceAnalysis} /> : <section className="ops-section">
            <h3>Route and geofence review</h3><p className="ops-muted">Select an operator mission to view advisory boundary analysis. Unknown airspace is not clear airspace.</p>
          </section>}
          <section className="ops-section">
            <div className="ops-section-title"><h3>Aircraft status</h3>
              <span className={`ops-status-pill ${selectedAircraft && fresh(selectedAircraft) ? 'healthy' : 'unknown'}`}>
                {selectedAircraft ? fresh(selectedAircraft) ? 'LIVE' : selectedAircraft.lastTelemetryAt ? 'STALE' : 'UNKNOWN' : 'NONE'}
              </span>
            </div>
            <h2 className="ops-selected-id">{selectedAircraft?.id ?? 'No aircraft selected'}</h2>
            <p className="ops-muted">{selectedAircraft?.missionId ? `Mission ${selectedAircraft.missionId}` : 'No associated backend mission'}</p>
            <div className="ops-last-seen"><Clock3 size={13} />
              {selectedAircraft?.lastTelemetryAt ? `${ageMs > STALE_AFTER_MS ? `STALE · ${Math.floor(ageMs / 1000)}s · ` : ''}Last telemetry ${fmtUtc(Date.parse(selectedAircraft.lastTelemetryAt))}` : 'No telemetry received'}
            </div>
            <div className="ops-telemetry-grid">
              <div><small>Latitude</small><strong>{value(selectedAircraft?.latitude, 5, '°')}</strong></div>
              <div><small>Longitude</small><strong>{value(selectedAircraft?.longitude, 5, '°')}</strong></div>
              <div><small>Altitude</small><strong>{value(selectedAircraft?.altitudeM, 1, ' m')}</strong></div>
              <div><small>Ground speed</small><strong>{value(selectedAircraft?.speedMps, 1, ' m/s')}</strong></div>
              <div><small>Heading</small><strong>{value(selectedAircraft?.headingDeg, 0, '°')}</strong></div>
              <div><small>Battery</small><strong>{value(selectedAircraft?.batteryPct, 0, '%')}</strong></div>
              <div><small>Voltage</small><strong>{value(selectedAircraft?.voltageV, 2, ' V')}</strong></div>
              <div><small>Cellular</small><strong>{selectedAircraft?.lteDbm == null ? 'Unavailable' : `${selectedAircraft.lteDbm} dBm`}</strong></div>
              <div><small>Vertical speed</small><strong>Unavailable</strong></div>
              <div><small>GPS accuracy</small><strong>Unavailable</strong></div>
            </div>
            <div className="ops-metrics">
              <span><Battery size={14} /> Battery health unavailable</span>
              <span><Signal size={14} /> Signal: {selectedAircraft?.lteDbm == null ? 'unavailable' : `${selectedAircraft.lteDbm} dBm`}</span>
              <span><MapPin size={14} /> Distance logged: {distanceM ? `${(distanceM / 1000).toFixed(2)} km` : 'unavailable'}</span>
              <span><Plane size={14} /> Waypoints near latest fix: {progress == null ? 'unavailable' : `${progress}/${selectedMission?.waypoints.length ?? 0}`}</span>
            </div>
            <p className="ops-muted">Model, vertical speed, GPS accuracy, health and flight duration are not provided by the backend.</p>
          </section>

          {selectedMission ? <BackendCommandControls missionId={selectedMission.id} aircraftId={selectedMission.assignedAircraft} status={selectedMission.status} /> : null}
          {demoView ? <section className="ops-section">
            <h3>Demo controls</h3>
            <div className="ops-command-buttons">
              <button className="ops-command" disabled={!hasPermission(role, 'mission:execute')} onClick={() => { live.start(); }}>Start demo mission</button>
              <button className="ops-command" disabled={!live.sim} onClick={live.toggleRun}>{live.running ? 'Pause demo' : 'Resume demo'}</button>
              <button className="ops-command" disabled={!live.sim} onClick={live.reset}>Reset</button>
            </div>
            <p className="ops-muted">Demo telemetry and detections are synthetic; no aircraft receives commands.</p>
          </section> : null}
        </aside>
      </div>

      <footer className="operations-footer">
        <div className="ops-footer-summary">
          <span><i className={`state-dot ${streamState === 'live' ? 'healthy' : streamState === 'authentication-error' ? 'critical' : 'unknown'}`} />Selected WebSocket {streamState}</span>
          <span><i className={`state-dot ${aircraft.length && stale === 0 ? 'healthy' : 'unknown'}`} />Telemetry {aircraft.length ? `${connected}/${aircraft.length} fresh` : 'not available'}</span>
          <span>Stream message {lastMessageAt ? fmtUtc(lastMessageAt) : 'not received'}</span>
          <span>API data refreshes every 30 seconds</span>
        </div>
        <section className="ops-event-panel">
          <div className="ops-section-title">
            <h3>Operational events · {visibleEvents.length}</h3>
            <div className="ops-filters">
              <label>Category <select value={eventCategory} onChange={(event) => setEventCategory(event.target.value)}>
                <option value="all">All</option><option>Mission</option><option>Aircraft</option><option>RF detection</option><option>AI camera</option>
              </select></label>
              <label>Severity <select value={eventSeverity} onChange={(event) => setEventSeverity(event.target.value)}>
                <option value="all">All</option><option value="crit">Critical</option><option value="warn">Warning</option><option value="info">Info</option><option value="ok">Normal</option>
              </select></label>
            </div>
          </div>
          {!visibleEvents.length ? <p className="ops-muted">{loading ? 'Loading events…' : 'No matching backend events or detections.'}</p> :
            <ul className="ops-events">{visibleEvents.slice(0, 8).map((event) =>
              <li key={event.id} className={`severity-${event.severity}`}>
                <button aria-label={`Focus ${event.category}: ${event.text}`} onClick={() => {
                  if (event.location) setFocusPoint({ location: event.location, nonce: Date.now() });
                  if (event.aircraftId && event.aircraftId !== selectedAircraftId) selectAircraft(event.aircraftId);
                }}>
                  <time>{fmtUtc(event.time)}</time><strong>{event.category}</strong><span>{event.text}</span>
                </button>
              </li>)}</ul>}
        </section>
      </footer>
    </div>
  );
}
