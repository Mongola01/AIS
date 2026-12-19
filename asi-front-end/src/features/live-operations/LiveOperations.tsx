import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { MapPin, Plane, Route } from 'lucide-react';
import { LiveMap } from './LiveMap';
import { OperationsMap } from './OperationsMap';
import { TelemetryGrid, STATUS_LABEL } from './Telemetry';
import { useOperationalStream } from './useOperationalStream';
import { COMMAND_EFFECT, COMMAND_LABEL, COMMAND_STEPS, commandStatus, isCommandPending, rejectionText } from './commandText';
import { ConfirmDialog } from '../../components/modals/ConfirmDialog';
import { Alert, DemoLabel, EmptyState, Panel, StatusBadge } from '../../components/ui';
import { useLiveStore, type Command } from '../../store/liveStore';
import { useOperationsStore } from '../../store/operationsStore';
import { useAuthStore } from '../../store/authStore';
import { hasPermission } from '../../services/permissions';
import { api, type AircraftResponse, type QueuedCommand } from '../../services/api';
import { haversine } from '../../utils/geo';
import type { LatLng } from '../../types';
import { analyzeRouteGeofences } from '../mission-planning/geofenceAnalysis';
import { RouteGeofenceWarnings } from '../mission-planning/BackendGeofences';
import { aircraftStatus, ago, eventLevel, failsafeText, isActiveMission, missionStatus, shortId, streamStatus, utc, type StatusView } from '../../utils/status';
import { useNow } from '../../utils/useNow';

const fixed = (value: number | null | undefined, digits: number, unit = '') =>
  value == null || !Number.isFinite(value) ? null : `${value.toFixed(digits)}${unit}`;

/* ------------------------------------------------------------------ Commands */

function CommandLifecycle({ status }: { status: string }) {
  const failed = status === 'rejected' || status === 'expired';
  const reached = failed ? 1 : COMMAND_STEPS.indexOf(status as typeof COMMAND_STEPS[number]);
  return <ol className="lifecycle" aria-label="Command progress">
    {COMMAND_STEPS.map((step, index) => {
      const label = step === 'acknowledged' ? 'Confirmed' : step === 'queued' ? 'Queued' : 'Delivered';
      if (failed && index === 2) return <li key={step} className="failed">{status === 'rejected' ? 'Refused' : 'Expired'}</li>;
      const cls = index < reached ? 'done' : index === reached ? 'current' : '';
      return <li key={step} className={cls}>{index <= reached ? '✓ ' : ''}{label}</li>;
    })}
  </ol>;
}

/**
 * Safety commands for a backend mission. Commands are only "done" when the aircraft reports an
 * outcome; queueing is shown as in progress, and refusals show the aircraft's reason.
 */
export function BackendCommandControls({ missionId, aircraftId, status, aircraftState, ownedByMe = true }: {
  missionId: string; aircraftId?: string; status: string; aircraftState?: StatusView; ownedByMe?: boolean;
}) {
  const token = useAuthStore((state) => state.accessToken);
  const role = useAuthStore((state) => state.user?.role);
  const [pending, setPending] = useState<Command | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'crit'; text: string } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [history, setHistory] = useState<QueuedCommand[]>([]);
  const awaitingOutcome = history.some((command) => isCommandPending(command.status));
  const canExecute = hasPermission(role, 'mission:execute');
  const canAbort = hasPermission(role, 'mission:abort');
  const reloadFleet = useOperationsStore((state) => state.load);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  // The backend allows cancellation of submitted missions by the operator who owns them (mission:approve).
  const canCancel = hasPermission(role, 'mission:approve') && ownedByMe && status === 'submitted' && !!token;

  const cancelMission = async () => {
    if (!token) return;
    setCancelBusy(true);
    setNotice(null);
    try {
      await api.cancelMission(missionId, token);
      // Report the state the backend stored, not the request we sent.
      const stored = await api.getMission(missionId, token);
      setNotice(stored.status === 'cancelled'
        ? { tone: 'info', text: 'The backend recorded the mission as cancelled and expired its unsent commands. The aircraft drops the mission at its next synchronisation; this does not stop an aircraft that is already flying.' }
        : { tone: 'crit', text: `The backend accepted the request but the mission is now ${missionStatus(stored.status).label.toLowerCase()}. Check Events before acting.` });
      await reloadFleet(token);
      await loadHistory(() => true);
    } catch (error) {
      setNotice({ tone: 'crit', text: `The mission was not cancelled: ${error instanceof Error ? error.message : 'the backend refused the request.'}` });
    } finally {
      setCancelBusy(false);
      setCancelOpen(false);
    }
  };

  const blockers: string[] = [];
  if (!aircraftId) blockers.push('No aircraft is assigned to this mission. Assign one in Mission Planning.');
  if (status !== 'submitted') blockers.push(`Commands can only be sent to a submitted mission. This mission is ${missionStatus(status).label.toLowerCase()}.`);
  if (!token) blockers.push('Your session has ended. Sign in again.');
  const enabled = canExecute && !blockers.length && !busy;

  const loadHistory = useCallback(async (isActive: () => boolean) => {
    if (!missionId || !token) return;
    try {
      const commands = await api.listCommands(missionId, token);
      if (isActive()) { setHistory(commands); setHistoryError(null); }
    } catch (error) {
      if (isActive()) setHistoryError(error instanceof Error ? error.message : 'Command history is unavailable.');
    }
  }, [missionId, token]);
  // Load once per mission.
  useEffect(() => {
    let active = true;
    void loadHistory(() => active);
    return () => { active = false; };
  }, [loadHistory]);
  // Refresh every 3 s only while a command awaits the aircraft's outcome; stops once every outcome is final.
  useEffect(() => {
    if (!awaitingOutcome) return;
    let active = true;
    const timer = setInterval(() => { void loadHistory(() => active); }, 3000);
    return () => { active = false; clearInterval(timer); };
  }, [awaitingOutcome, loadHistory]);

  const confirm = async () => {
    const command = pending;
    if (!command || !token) return;
    if (!globalThis.crypto?.randomUUID) {
      setNotice({ tone: 'crit', text: 'This browser cannot create a secure command request ID. Use a current browser.' });
      setPending(null);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const queued = await api.queueCommand(missionId, command, globalThis.crypto.randomUUID(), token);
      setHistory((items) => [queued, ...items.filter((item) => item.id !== queued.id)].slice(0, 100));
      setNotice({ tone: 'info', text: `${COMMAND_LABEL[command]} sent to the backend. It is not carried out until the aircraft confirms it below.` });
    } catch (error) {
      setNotice({ tone: 'crit', text: `${COMMAND_LABEL[command]} was not sent: ${error instanceof Error ? error.message : 'the backend did not accept the command.'}` });
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const sorted = [...history].sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''));
  return <section className="ops-section" aria-labelledby="cmd-title">
    <div className="ops-section-title"><h2 id="cmd-title">Safety commands</h2></div>
    <p className="small" style={{ margin: 0 }}>Target: <strong className="mono">{aircraftId ?? 'none'}</strong> · mission <span className="mono" title={missionId}>{shortId(missionId)}</span></p>
    {!canExecute ? <p className="ops-muted">Your role can monitor this mission but cannot send commands.</p> : <>
      {blockers.length ? <ul className="unavailable-reasons" aria-label="Why commands are unavailable">{blockers.map((b) => <li key={b}>{b}</li>)}</ul> : null}
      {!blockers.length && aircraftState && aircraftState.status !== 'connected' ? <Alert tone="warn" className="small">
        The aircraft is <strong>{aircraftState.label.toLowerCase()}</strong>. A command waits until the aircraft reconnects, and expires if it does not.</Alert> : null}
      <div className="command-buttons">
        <button type="button" className="btn" disabled={!enabled} onClick={() => setPending('loiter')}>Hold position</button>
        <button type="button" className="btn" disabled={!enabled} onClick={() => setPending('rtl')}>Return to launch</button>
        {canAbort ? <button type="button" className="btn danger" disabled={!enabled} onClick={() => setPending('abort')}>Abort mission</button> : null}
      </div>
      {canCancel ? <div className="cancel-row">
        <button type="button" className="btn small" disabled={cancelBusy} onClick={() => setCancelOpen(true)}>Cancel mission…</button>
        <span className="ops-muted">Withdraws the signed mission. Use the commands above to act on an aircraft in flight.</span>
      </div> : null}
      {awaitingOutcome ? <p className="ops-muted" role="status">A command is awaiting the aircraft's result. Checking every 3 seconds.</p> : null}
    </>}
    {notice ? <Alert tone={notice.tone} live={notice.tone === 'crit' ? 'assertive' : 'polite'} className="small">{notice.text}</Alert> : null}
    {historyError ? <p className="field-err" role="status">Command history could not be loaded: {historyError}</p> : null}
    {sorted.length ? <>
      <h3 className="ops-muted" style={{ marginTop: 'var(--s3)' }}>Recent commands</h3>
      <ul className="command-history" aria-live="polite">{sorted.slice(0, 4).map((command) => {
        const s = commandStatus(command.status);
        return <li key={command.id}>
          <div className="cmd-head"><strong>{COMMAND_LABEL[command.type] ?? command.type}</strong><StatusBadge tone={s.tone} label={s.label} title={s.detail} /></div>
          <CommandLifecycle status={command.status} />
          {command.createdAt ? <div className="ops-muted">Requested {utc(command.createdAt)}</div> : null}
          {command.rejectionReason ? <p className="cmd-reason">{rejectionText(command.rejectionReason)}</p> : null}
        </li>;
      })}</ul>
      <Link className="link" to="/events">All commands for this mission</Link>
    </> : null}
    {pending ? <ConfirmDialog open busy={busy} title={`${COMMAND_LABEL[pending]}?`}
      body={COMMAND_EFFECT[pending]}
      target={[['Aircraft', aircraftId ?? '—'], ['Mission', shortId(missionId)], ['Aircraft link', aircraftState?.label ?? 'Unknown']]}
      consequences={[
        'This is sent to a real aircraft through the backend.',
        'The aircraft checks the command against its own safety rules and may refuse it.',
        'You will see "Confirmed by aircraft" only when the aircraft reports that it was carried out.',
      ]}
      confirmLabel={`Send ${COMMAND_LABEL[pending].toLowerCase()}`} tone={pending === 'abort' ? 'crit' : 'warn'}
      requireAck={pending === 'abort'} ackLabel="I understand the mission ends and cannot be resumed."
      onCancel={() => { if (!busy) setPending(null); }} onConfirm={() => { void confirm(); }} /> : null}
    {cancelOpen ? <ConfirmDialog open busy={cancelBusy} title="Cancel this mission?"
      body="The backend marks the mission cancelled and expires any commands that have not reached the aircraft."
      target={[['Mission', shortId(missionId)], ['Aircraft', aircraftId ?? 'Not assigned'], ['Aircraft link', aircraftState?.label ?? 'Unknown']]}
      consequences={[
        'A cancelled mission cannot be resubmitted; plan a new one instead.',
        'The aircraft stops receiving the mission at its next synchronisation.',
        'Cancelling does not command an aircraft that is already flying. Use Hold, Return to launch or Abort for that.',
      ]}
      confirmLabel="Cancel mission" tone="warn" requireAck ackLabel="I understand the mission cannot be resumed."
      onCancel={() => { if (!cancelBusy) setCancelOpen(false); }} onConfirm={() => { void cancelMission(); }} /> : null}
  </section>;
}

/* ------------------------------------------------------------------ Aircraft detail */

function AircraftDetail({ aircraft, status, distanceM, progress, waypointCount, now }: {
  aircraft: AircraftResponse; status: StatusView; distanceM: number; progress: number | null; waypointCount: number; now: number;
}) {
  const current = status.status === 'connected' || status.status === 'degraded';
  const flags = failsafeText(aircraft.failsafeFlags);
  const battery = aircraft.batteryPct;
  const telemetry: [string, string | null][] = [
    ['Latitude', fixed(aircraft.latitude, 5, '°')], ['Longitude', fixed(aircraft.longitude, 5, '°')],
    ['Altitude', fixed(aircraft.altitudeM, 1, ` m${aircraft.altitudeReference ? ` (${aircraft.altitudeReference.toLowerCase().replaceAll('_', ' ')})` : ''}`)],
    ['Ground speed', fixed(aircraft.speedMps, 1, ' m/s')], ['Heading', fixed(aircraft.headingDeg, 0, '°')],
    ['Battery', fixed(battery, 0, '%')], ['Voltage', fixed(aircraft.voltageV, 2, ' V')],
    ['Cellular signal', aircraft.lteDbm == null ? null : `${aircraft.lteDbm} dBm`], ['Computer temp.', fixed(aircraft.computeTempC, 1, ' °C')],
  ];
  return <section className="ops-section" aria-labelledby="ac-title">
    <div className="aircraft-head">
      <div><h2 id="ac-title">{aircraft.id}</h2>
        <p className="ops-muted">{aircraft.missionId ? <>Mission <span className="mono" title={aircraft.missionId}>{shortId(aircraft.missionId)}</span> · {missionStatus(aircraft.missionStatus).label}</> : 'No mission'}</p></div>
      <StatusBadge tone={status.tone} label={status.label} />
    </div>
    <p className="small" style={{ margin: 0 }}>{status.detail}</p>
    {flags.length ? <Alert tone="crit" title="Failsafe reported" className="small">{flags.join(', ')}</Alert> : null}
    {aircraft.batteryHealthy === false ? <Alert tone="warn" title="Battery reported unhealthy" className="small">Consider returning to launch.</Alert> : null}
    <dl className="state-lines">
      <div><dt>Last heartbeat</dt><dd title={utc(aircraft.heartbeatAt, true)}>{ago(aircraft.heartbeatAt, now)}</dd></div>
      <div><dt>Last telemetry</dt><dd title={utc(aircraft.lastTelemetryAt, true)}>{ago(aircraft.lastTelemetryAt, now)}</dd></div>
      <div><dt>Flight mode</dt><dd>{aircraft.flightMode ?? <span className="muted">Not reported</span>}</dd></div>
      <div><dt>Armed</dt><dd>{aircraft.armed == null ? <span className="muted">Not reported</span> : aircraft.armed ? 'Armed' : 'Disarmed'}</dd></div>
      <div><dt>GPS fix</dt><dd>{aircraft.gpsFix ?? <span className="muted">Not reported</span>}</dd></div>
    </dl>
    <h3 className="ops-muted">{current ? 'Latest telemetry' : 'Last known telemetry (not current)'}</h3>
    <dl className={`kv cols-2${current ? '' : ' stale-values'}`}>
      {telemetry.map(([label, value]) => <div key={label}><dt>{label}</dt><dd className={value === null ? 'unavailable' : undefined}>{value ?? 'Not reported'}</dd></div>)}
    </dl>
    <p className="ops-muted" style={{ marginTop: 'var(--s3)' }}>
      <MapPin size={12} aria-hidden /> Distance recorded: {distanceM ? `${(distanceM / 1000).toFixed(2)} km` : 'none'} ·
      Waypoints within 20 m of the latest position: {progress == null ? '—' : `${progress} of ${waypointCount}`}</p>
  </section>;
}

/* ------------------------------------------------------------------ Page */

type EventCategory = 'all' | 'mission' | 'rf' | 'camera';
const MISSION_LIMIT = 6;
interface LogRow { id: string; time: number; category: Exclude<EventCategory, 'all'>; level?: string; text: string; location?: LatLng }

export default function LiveOperations() {
  const token = useAuthStore((state) => state.accessToken);
  const role = useAuthStore((state) => state.user?.role);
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
  const loadedAt = useOperationsStore((state) => state.loadedAt);
  const error = useOperationsStore((state) => state.error);
  const streamState = useOperationsStore((state) => state.streamState);
  const streamError = useOperationsStore((state) => state.streamError);
  const lastMessageAt = useOperationsStore((state) => state.lastMessageAt);
  const selectAircraft = useOperationsStore((state) => state.selectAircraft);
  const selectMission = useOperationsStore((state) => state.selectMission);
  const sim = useLiveStore((s) => s.sim);
  const simRunning = useLiveStore((s) => s.running);
  const startSim = useLiveStore((s) => s.start);
  const toggleSim = useLiveStore((s) => s.toggleRun);
  const resetSim = useLiveStore((s) => s.reset);
  const simNotice = useLiveStore((s) => s.notice);
  const [params, setParams] = useSearchParams();
  const demoView = params.get('view') === 'demo';
  const setDemoView = (demo: boolean) => setParams(demo ? { view: 'demo' } : {}, { replace: true });
  const [category, setCategory] = useState<EventCategory>('all');
  const [showAllMissions, setShowAllMissions] = useState(false);
  const [showSelectionPanel, setShowSelectionPanel] = useState(true);
  const [focusPoint, setFocusPoint] = useState<{ location: LatLng; nonce: number } | null>(null);
  const now = useNow(1000);

  const selectedAircraft = aircraft.find((item) => item.id === selectedAircraftId);
  const selectedMission = missions.find((item) => item.id === selectedMissionId);
  // Active missions first; finished ones are history. The selected mission always stays visible.
  const nonDraft = missions.filter((m) => m.status !== 'draft').sort((a, b) => Number(isActiveMission(b.status)) - Number(isActiveMission(a.status)));
  const listedMissions = showAllMissions ? nonDraft : nonDraft.filter((m, i) => i < MISSION_LIMIT || m.id === selectedMissionId);
  const selectedStatus = selectedAircraft ? aircraftStatus(selectedAircraft, now) : undefined;
  const streamMissionIds = useMemo(() => missions
    .filter((mission) => mission.status === 'submitted' && !!mission.assignedAircraft)
    .map((mission) => mission.id), [missions]);
  useOperationalStream(demoView ? [] : streamMissionIds, selectedMissionId, token);

  const stream = streamStatus(streamState, !!selectedMissionId, !!selectedMissionId && streamMissionIds.includes(selectedMissionId));
  const latest = telemetry.at(-1);
  const distanceM = useMemo(() => telemetry.slice(1).reduce((sum, record, index) => {
    const previous = telemetry[index];
    return sum + haversine({ lat: previous.lat, lng: previous.lng }, { lat: record.lat, lng: record.lng });
  }, 0), [telemetry]);
  const progress = selectedMission && latest
    ? selectedMission.waypoints.filter((waypoint) => haversine({ lat: waypoint.lat, lng: waypoint.lng }, { lat: latest.lat, lng: latest.lng }) <= 20).length
    : null;
  const geofenceAnalysis = analyzeRouteGeofences(selectedMission?.waypoints ?? [], geofences, !!geofenceError);

  // Only backend records. Detections carry no severity from the backend, so none is invented here.
  const rows = useMemo<LogRow[]>(() => [
    ...events.map((event) => ({ id: `mission-${event.id}`, time: event.t, category: 'mission' as const, level: event.level, text: event.text })),
    ...rf.map((d) => ({ id: `rf-${d.id}`, time: d.t, category: 'rf' as const, text: `${d.freqMHz} MHz at ${d.dbm} dBm · ${d.classification || 'unclassified'} · ${d.status === 'reviewed' ? 'reviewed' : 'unverified'}`, location: { lat: d.lat, lng: d.lng } })),
    ...camera.map((d) => ({ id: `camera-${d.id}`, time: d.t, category: 'camera' as const, text: `${d.label} · model confidence ${Math.round(d.confidence * 100)}% · unverified`, location: { lat: d.lat, lng: d.lng } })),
  ].sort((a, b) => b.time - a.time), [camera, events, rf]);
  const visible = rows.filter((row) => category === 'all' || row.category === category);
  const CATEGORY_LABEL = { mission: 'Mission event', rf: 'RF detection', camera: 'Camera detection' } as const;

  return (
    <div className={`ops${showSelectionPanel ? '' : ' selection-collapsed'}`}>
      <div className="ops-context" role="group" aria-label="Current selection">
        <div className="ctx-item"><span>Mission</span><strong>{selectedMission
          ? <><span className="mono" title={selectedMission.id}>{shortId(selectedMission.id)}</span> · {missionStatus(selectedMission.status).label}</> : 'None selected'}</strong></div>
        <div className="ctx-item"><span>Aircraft</span><strong className="row">{selectedAircraft
          ? <><span className="mono">{selectedAircraft.id}</span>{selectedStatus ? <StatusBadge tone={selectedStatus.tone} label={selectedStatus.label} /> : null}</> : 'None'}</strong></div>
        <div className="ctx-item"><span>Live updates</span><strong className="row"><StatusBadge tone={stream.tone} label={stream.label} title={stream.detail} />
          <span className="muted small">{lastMessageAt ? `last ${ago(lastMessageAt, now)}` : ''}</span></strong></div>
        <div className="ctx-item"><span>Data refreshed</span><strong>{loadedAt ? ago(loadedAt, now) : loading ? 'Loading…' : '—'}</strong></div>
        <span className="spacer" />
        <div className="segmented" role="group" aria-label="Data source">
          <button type="button" aria-pressed={!demoView} onClick={() => setDemoView(false)}>Live data</button>
          <button type="button" aria-pressed={demoView} onClick={() => setDemoView(true)}>Training simulation</button>
        </div>
        <button type="button" className="btn small ops-list-toggle" aria-expanded={showSelectionPanel} aria-controls="ops-selection-panel"
          onClick={() => setShowSelectionPanel((shown) => !shown)}>
          {showSelectionPanel ? 'Hide aircraft and missions' : 'Show aircraft and missions'}
        </button>
      </div>

      <aside className="ops-left" id="ops-selection-panel" aria-label="Aircraft and missions" hidden={!showSelectionPanel}>
        <section className="ops-section">
          <div className="ops-section-title"><h2>Aircraft</h2><span className="ops-muted">{aircraft.length}</span></div>
          {loading && !loadedAt ? <p className="ops-muted">Loading aircraft…</p> : null}
          {loadedAt && !aircraft.length ? <EmptyState compact icon={Plane} title="No aircraft">Aircraft appear once a submitted mission is assigned to them.</EmptyState> : null}
          <ul className="select-list">{aircraft.map((item) => {
            const s = aircraftStatus(item, now);
            return <li key={item.id}><button type="button" className="select-row" aria-pressed={item.id === selectedAircraftId}
              onClick={() => { selectAircraft(item.id); setDemoView(false); }}>
              <span className="row-id">{item.id}</span><StatusBadge tone={s.tone} label={s.label} />
              <span className="row-sub">{item.missionId ? `Mission ${shortId(item.missionId)}` : 'No mission'} · {item.batteryPct == null ? 'battery —' : `battery ${Math.round(item.batteryPct)}%`} · {ago(item.heartbeatAt ?? item.lastTelemetryAt, now)}</span>
            </button></li>;
          })}</ul>
        </section>
        <section className="ops-section">
          <div className="ops-section-title"><h2>Missions</h2><Link className="link" to="/planning">Plan new</Link></div>
          {!missions.length ? <p className="ops-muted">No missions yet.</p> : <ul className="select-list" id="ops-missions">{listedMissions.map((mission) => {
            const s = missionStatus(mission.status);
            return <li key={mission.id}><button type="button" className="select-row" aria-pressed={mission.id === selectedMissionId}
              onClick={() => { selectMission(mission.id); setDemoView(false); }}>
              <span className="row-id" title={mission.id}>{shortId(mission.id)}</span><StatusBadge tone={s.tone} label={s.label} icon={null} />
              <span className="row-sub">{mission.assignedAircraft ?? 'No aircraft assigned'} · {mission.waypoints.length} waypoints</span>
            </button></li>;
          })}</ul>}
          {nonDraft.length > MISSION_LIMIT ? <button type="button" className="link" aria-expanded={showAllMissions} aria-controls="ops-missions" onClick={() => setShowAllMissions(!showAllMissions)}>
            {showAllMissions ? 'Show fewer' : `Show all ${nonDraft.length} missions`}</button> : null}
          {missions.some((m) => m.status === 'draft') ? <p className="ops-muted">Draft missions are in Mission Planning.</p> : null}
        </section>
      </aside>

      <section className="ops-map-area" aria-label={demoView ? 'Training simulation map' : 'Operational map'}>
        {error ? <Alert tone="crit" live="assertive" title="Live data could not be refreshed.">{error} The map shows the last data received.</Alert> : null}
        {!demoView && streamError && streamState !== 'live' ? <Alert tone={streamState === 'authentication-error' ? 'crit' : 'warn'} live="polite">{streamError}</Alert> : null}
        {demoView ? <Alert tone="demo" title="Training simulation">Generated in this browser. No aircraft or backend is involved, and nothing here is recorded.</Alert> : null}
        {demoView ? <LiveMap /> : <OperationsMap aircraft={aircraft} selectedAircraftId={selectedAircraftId} onSelectAircraft={selectAircraft}
          mission={selectedMission} telemetry={telemetry} rf={rf} camera={camera} geofences={geofences} geofenceError={geofenceError} focusPoint={focusPoint} />}
      </section>

      {!demoView ? <section className="ops-events-area" aria-labelledby="log-title">
        <div className="ops-section" style={{ borderBottom: 0, paddingBottom: 0 }}>
          <div className="ops-section-title"><h2 id="log-title">Mission log · {visible.length}</h2>
            <div className="field" style={{ margin: 0, flexDirection: 'row', alignItems: 'center' }}><label htmlFor="log-cat" className="small">Show</label>
              <select id="log-cat" value={category} onChange={(e) => setCategory(e.target.value as EventCategory)} style={{ minHeight: 30, width: 'auto' }}>
                <option value="all">Everything</option><option value="mission">Mission events</option><option value="rf">RF detections</option><option value="camera">Camera detections</option>
              </select></div>
          </div>
        </div>
        {!selectedMissionId ? <p className="ops-muted" style={{ padding: '0 var(--s4) var(--s3)' }}>Select a mission to see its log.</p>
          : !visible.length ? <p className="ops-muted" style={{ padding: '0 var(--s4) var(--s3)' }}>{rows.length ? 'Nothing in this category.' : 'No events or detections recorded for this mission yet.'}</p>
          : <div className="table-wrap"><table className="data">
            <caption className="sr-only">Mission log, newest first. Times are UTC.</caption>
            <thead><tr><th scope="col">Time</th><th scope="col">Type</th><th scope="col">Details</th><th scope="col"><span className="sr-only">Map</span></th></tr></thead>
            <tbody>{visible.slice(0, 50).map((row) => { const level = row.level ? eventLevel(row.level) : null; return <tr key={row.id}>
              <td className="mono nowrap">{utc(row.time)}</td>
              <td className="nowrap">{level ? <StatusBadge tone={level.tone} label={level.label} /> : <span className="badge tone-neutral">{CATEGORY_LABEL[row.category]}</span>}</td>
              <td>{row.text}</td>
              <td className="row-action">{row.location ? <button type="button" className="btn small" onClick={() => setFocusPoint({ location: row.location!, nonce: Date.now() })}
                aria-label={`Show ${CATEGORY_LABEL[row.category].toLowerCase()} at ${utc(row.time)} on map`}>Show on map</button> : null}</td>
            </tr>; })}</tbody>
          </table></div>}
      </section> : null}

      <aside className="ops-right" aria-label={demoView ? 'Training simulation controls' : 'Selected aircraft'}>
        {demoView ? <section className="ops-section">
          <div className="ops-section-title"><h2>Simulation</h2><DemoLabel /></div>
          <p className="small">State: <strong>{sim ? STATUS_LABEL[sim.status] : 'Not started'}</strong>{sim && !simRunning ? ' (paused)' : ''}</p>
          <div className="command-buttons">
            <button type="button" className="btn primary" disabled={!hasPermission(role, 'mission:execute') || !!sim} onClick={startSim}>Start simulation</button>
            <button type="button" className="btn" disabled={!sim} onClick={toggleSim}>{simRunning ? 'Pause' : 'Resume'}</button>
            <button type="button" className="btn" disabled={!sim} onClick={resetSim}>Reset</button>
          </div>
          {!hasPermission(role, 'mission:execute') ? <p className="ops-muted">Your role cannot start the simulation.</p> : null}
          {simNotice ? <Alert tone={simNotice.kind === 'error' ? 'crit' : 'info'} live="polite" className="small">{simNotice.text}</Alert> : null}
          <h3 className="ops-muted" style={{ marginTop: 'var(--s3)' }}>Simulated telemetry</h3>
          <TelemetryGrid />
        </section> : <>
          {selectedAircraft && selectedStatus ? <AircraftDetail aircraft={selectedAircraft} status={selectedStatus} distanceM={distanceM} progress={progress}
            waypointCount={selectedMission?.waypoints.length ?? 0} now={now} />
            : <section className="ops-section"><EmptyState compact icon={Plane} title="No aircraft selected">Choose an aircraft or mission on the left to see its status and commands.</EmptyState></section>}
          {selectedMission ? <BackendCommandControls missionId={selectedMission.id} aircraftId={selectedMission.assignedAircraft} status={selectedMission.status} aircraftState={selectedStatus} ownedByMe={selectedMission.ownedByMe !== false} /> : null}
          {selectedMission ? <div className="ops-section"><Panel title="Route and geofence review" headingLevel={3} collapsible defaultOpen={geofenceAnalysis.status !== 'known' || geofenceAnalysis.findings.length > 0} className="inset">
            <RouteGeofenceWarnings analysis={geofenceAnalysis} embedded />
          </Panel></div> : <section className="ops-section"><p className="ops-muted"><Route size={12} aria-hidden /> Select a mission to see its route checked against geofences.</p></section>}
        </>}
      </aside>
    </div>
  );
}
