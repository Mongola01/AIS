import { useEffect, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Grid3x3, MapPin, MousePointer2, Pentagon, Redo2, Spline, Trash2, Undo2, X } from 'lucide-react';
import { MissionMap } from './MissionMap';
import { NumField } from '../../components/forms/NumField';
import { ConfirmDialog } from '../../components/modals/ConfirmDialog';
import { Alert, Panel, StatusBadge } from '../../components/ui';
import { useMissionStore, type Tool } from '../../store/missionStore';
import { useAuthStore } from '../../store/authStore';
import { hasPermission } from '../../services/permissions';
import { loadDraft, resetDemoData, saveDraft } from '../../services/storage';
import { estimateMission, hasFailure, wpLabel } from './validation';
import { haversine, polygonAreaM2 } from '../../utils/geo';
import { analyzeRouteGeofences } from './geofenceAnalysis';
import { RouteGeofenceWarnings } from './BackendGeofences';
import { useOperationsStore } from '../../store/operationsStore';
import { missionStatus, shortId } from '../../utils/status';

function useDraftPersistence() {
  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
    void loadDraft().then(({ draft, recovered }) => {
      if (cancelled) return;
      if (draft) useMissionStore.getState().hydrate(draft);
      if (recovered) useMissionStore.setState({ notice: { kind: 'error', text: 'The saved draft was damaged or from an older version and was discarded.', n: Date.now() } });
    });
    const unsub = useMissionStore.subscribe((s, prev) => {
      if (s.polygon === prev.polygon && s.waypoints === prev.waypoints && s.params === prev.params) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void saveDraft({ polygon: s.polygon, waypoints: s.waypoints, params: s.params }); }, 600);
    });
    return () => { cancelled = true; clearTimeout(timer); unsub(); };
  }, []);
}

const TOOLS: { id: Tool; label: string; hint: string; Icon: typeof MousePointer2 }[] = [
  { id: 'select', label: 'Select', hint: 'Click a waypoint to edit it. Drag a waypoint to move it.', Icon: MousePointer2 },
  { id: 'polygon', label: 'Survey area', hint: 'Click the map to place each corner of the survey area, then choose Finish area (at least 3 corners).', Icon: Pentagon },
  { id: 'route', label: 'Route', hint: 'Click the map to add waypoints in flight order.', Icon: Spline },
  { id: 'waypoint', label: 'Waypoint', hint: 'Click the map to add a single waypoint at the end of the route.', Icon: MapPin },
];

function Toolbar({ canEdit }: { canEdit: boolean }) {
  const s = useMissionStore();
  const active = TOOLS.find((t) => t.id === s.tool);
  return (
    <div className="toolbar" role="toolbar" aria-label="Map editing tools">
      {TOOLS.map(({ id, label, Icon }) => (
        <button key={id} type="button" className="tool-btn" aria-pressed={s.tool === id}
          disabled={!canEdit && id !== 'select'} onClick={() => s.setTool(id)}><Icon size={16} aria-hidden />{label}</button>))}
      <span className="sep" aria-hidden />
      <button type="button" className="tool-btn" disabled={!canEdit || s.polygon.length < 3} onClick={s.generateGrid}
        title={s.polygon.length < 3 ? 'Draw a survey area first' : 'Replace the route with a lawn-mower grid over the survey area'}><Grid3x3 size={16} aria-hidden />Generate grid</button>
      <span className="sep" aria-hidden />
      <button type="button" className="tool-btn" aria-label="Undo" title="Undo" disabled={!canEdit || !s.past.length} onClick={s.undo}><Undo2 size={16} aria-hidden /></button>
      <button type="button" className="tool-btn" aria-label="Redo" title="Redo" disabled={!canEdit || !s.future.length} onClick={s.redo}><Redo2 size={16} aria-hidden /></button>
      <button type="button" className="tool-btn danger" disabled={!canEdit || !s.selectedId} onClick={s.deleteSelected}
        title={s.selectedId ? undefined : 'Select a waypoint first'}><Trash2 size={16} aria-hidden />Delete waypoint</button>
      {s.tool === 'polygon' ? (
        <span className="toolbar-draft" aria-live="polite">{s.draft.length} {s.draft.length === 1 ? 'corner' : 'corners'}
          <button type="button" className="btn small primary" disabled={s.draft.length < 3} onClick={s.finishPolygon}>Finish area</button></span>) : null}
      {canEdit && active ? <p className="tool-hint" aria-live="polite"><strong>{active.label}:</strong> {active.hint}</p> : null}
    </div>
  );
}

function WaypointPanel({ canEdit }: { canEdit: boolean }) {
  const { waypoints, selectedId, updateWaypoint, select } = useMissionStore();
  const index = waypoints.findIndex((x) => x.id === selectedId);
  const w = waypoints[index];
  if (!w) return <p className="muted small">{waypoints.length ? 'Choose Select, then click a waypoint on the map, or use the buttons below.' : 'No waypoints yet.'}
    {waypoints.length ? <span className="button-row" style={{ marginTop: 'var(--s2)' }}><button type="button" className="btn small" onClick={() => select(waypoints[0].id)}>Edit waypoint 1</button></span> : null}</p>;
  const set = (k: 'lat' | 'lng' | 'altitude' | 'speed' | 'loiter' | 'rfStartMHz' | 'rfEndMHz') => (v: number) => updateWaypoint(w.id, { [k]: v });
  return (
    <div key={w.id}>
      <div className="row between" style={{ marginBottom: 'var(--s3)' }}>
        <strong>Waypoint {index + 1} of {waypoints.length}</strong>
        <div className="button-row">
          <button type="button" className="btn small" aria-label="Previous waypoint" disabled={index === 0} onClick={() => select(waypoints[index - 1].id)}><ChevronLeft size={14} aria-hidden /></button>
          <button type="button" className="btn small" aria-label="Next waypoint" disabled={index === waypoints.length - 1} onClick={() => select(waypoints[index + 1].id)}><ChevronRight size={14} aria-hidden /></button>
        </div>
      </div>
      <div className="grid2">
        <NumField label="Latitude" value={w.lat} step={0.0001} disabled={!canEdit} onCommit={set('lat')} />
        <NumField label="Longitude" value={w.lng} step={0.0001} disabled={!canEdit} onCommit={set('lng')} />
        <NumField label="Altitude" unit="m above ground" value={w.altitude} disabled={!canEdit} onCommit={set('altitude')} />
        <NumField label="Airspeed" unit="m/s" value={w.speed} disabled={!canEdit} onCommit={set('speed')} />
        <NumField label="Hover time" unit="s" value={w.loiter} disabled={!canEdit} onCommit={set('loiter')} />
        <span />
        <NumField label="RF scan from" unit="MHz" value={w.rfStartMHz} disabled={!canEdit} onCommit={set('rfStartMHz')} />
        <NumField label="RF scan to" unit="MHz" value={w.rfEndMHz} disabled={!canEdit} onCommit={set('rfEndMHz')} />
      </div>
      <p className="field-hint">Values are saved when you leave a field or press Enter. Allowed: altitude 0–500 m, airspeed 1–30 m/s, hover 0–600 s.</p>
    </div>
  );
}

type Confirm = 'submit' | 'assign' | 'clear' | 'reset' | null;
const AIRCRAFT_ID = /^[A-Za-z0-9._-]{1,64}$/;

export default function MissionPlanning() {
  useDraftPersistence();
  const s = useMissionStore();
  const role = useAuthStore((a) => a.user?.role);
  const geofences = useOperationsStore((a) => a.geofences);
  const geofenceError = useOperationsStore((a) => a.geofenceError);
  const linkedAircraft = useOperationsStore((a) => a.aircraft);
  const registry = useOperationsStore((a) => a.devices);
  // Suggest every registered aircraft (GET /devices); fall back to aircraft known from missions.
  const knownAircraft = registry ?? linkedAircraft;
  const [aircraftId, setAircraftId] = useState('');
  const [aircraftError, setAircraftError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [showTraining, setShowTraining] = useState(false);
  const canEdit = hasPermission(role, 'mission:create');
  const canApprove = hasPermission(role, 'mission:approve');
  const est = estimateMission(s.waypoints);
  const geofenceAnalysis = analyzeRouteGeofences(s.waypoints, geofences, !!geofenceError);
  const altitudes = s.waypoints.map((point) => point.altitude).filter(Number.isFinite);
  const failed = s.checks ? hasFailure(s.checks) : false;
  const step = s.polygon.length < 3 && s.waypoints.length < 2 ? 1 : s.waypoints.length < 2 ? 2 : s.status === 'submitted' ? 5 : s.status === 'ready' ? 4 : 3;
  const locked = s.status === 'submitted';
  const status = missionStatus(s.status);

  useEffect(() => {
    if (!s.notice || s.notice.kind === 'error') return;
    const t = setTimeout(() => useMissionStore.getState().dismissNotice(), 8000);
    return () => clearTimeout(t);
  }, [s.notice]);

  const NEXT: Record<number, string> = {
    1: 'Choose Survey area in the map toolbar and click the map to outline the area to survey. Or choose Route to place waypoints directly.',
    2: 'Choose Generate grid to create a survey route over the area, or add waypoints with the Route tool.',
    3: 'Check the route and waypoint values, then run validation. The backend checks the route against authoritative geofences.',
    4: 'Validation passed. Submit the mission so the backend signs it for the aircraft.',
    5: s.assignedAircraft ? `Assigned to ${s.assignedAircraft}. Monitor it in Live Operations.` : 'Submitted. Assign an aircraft so it can collect the signed mission.',
  };

  const assign = () => {
    const id = aircraftId.trim();
    if (!AIRCRAFT_ID.test(id)) { setAircraftError('Use 1–64 letters, numbers, dots, dashes or underscores, for example asi-drone-001.'); return; }
    setAircraftError(null);
    setConfirm('assign');
  };

  return (
    <div className="plan">
      <div className="plan-map">
        <Toolbar canEdit={canEdit && !locked} />
        <MissionMap showTraining={showTraining} />
        {s.notice ? <div className={`toast ${s.notice.kind}`} role={s.notice.kind === 'error' ? 'alert' : 'status'}>
          <span>{s.notice.text}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss message" onClick={s.dismissNotice}><X size={14} aria-hidden /></button></div> : null}
      </div>
      <aside className="plan-panel" aria-label="Mission configuration" tabIndex={canEdit ? undefined : 0}>
        {!canEdit ? <Alert tone="info" title="View only">Your role can review missions but cannot edit, validate or submit them.</Alert> : null}
        <ol className="steps" aria-label="Planning progress">
          {['Define survey area', 'Create route', 'Validate', 'Submit', 'Assign aircraft'].map((t, i) => (
            <li key={t} className={i + 1 === step ? 'on' : i + 1 < step ? 'done' : ''} aria-current={i + 1 === step ? 'step' : undefined}>
              <span>{i + 1 < step ? <Check size={12} aria-label="done" /> : i + 1}</span>{t}</li>))}
        </ol>
        {canEdit ? <div className="panel next-step"><div className="panel-body"><strong>Next step</strong><p className="small" style={{ margin: 'var(--s1) 0 0' }}>{NEXT[step]}</p></div></div> : null}

        {s.waypoints.length && geofenceAnalysis.status !== 'known' ? <Alert tone="warn" title="Airspace status unknown">{geofenceAnalysis.message}</Alert> : null}
        {!s.waypoints.length && geofenceError ? <Alert tone="warn" title="Geofences unavailable">{geofenceError}</Alert> : null}
        <Panel title="Mission" headingLevel={2} actions={<StatusBadge tone={status.tone} label={status.label} />}>
          <dl className="kv cols-2">
            <div><dt>Waypoints</dt><dd>{s.waypoints.length}</dd></div>
            <div><dt>Route length</dt><dd>{(est.distanceM / 1000).toFixed(2)} km</dd></div>
            <div><dt>Estimated flight time</dt><dd className={est.durationS == null ? 'unavailable' : undefined}>{est.durationS == null ? 'Not available' : `about ${Math.floor(est.durationS / 60)} min ${Math.round(est.durationS % 60)} s`}</dd></div>
            <div><dt>Altitude range</dt><dd className={altitudes.length ? undefined : 'unavailable'}>{altitudes.length ? `${Math.min(...altitudes)}–${Math.max(...altitudes)} m` : 'Not available'}</dd></div>
            <div><dt>Survey area</dt><dd className={s.polygon.length >= 3 ? undefined : 'unavailable'}>{s.polygon.length >= 3 ? `${(polygonAreaM2(s.polygon) / 1_000_000).toFixed(3)} km²` : 'Not drawn'}</dd></div>
            <div><dt>Backend record</dt><dd>{s.backendMissionId ? <span className="mono" title={s.backendMissionId}>{shortId(s.backendMissionId)}</span> : <span className="unavailable">Not saved yet</span>}</dd></div>
          </dl>
          <p className="field-hint" style={{ marginTop: 'var(--s3)' }}>Time is estimated from planned speeds only. Wind, battery endurance and reserve are not modelled.</p>
        </Panel>

        <Panel title="Survey settings" headingLevel={2} description="Used when generating a grid and for new waypoints." collapsible defaultOpen={false}>
          <div className="grid2">
            <NumField label="Line spacing" unit="m" value={s.params.spacing} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ spacing: v })} />
            <NumField label="Altitude" unit="m above ground" value={s.params.altitude} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ altitude: v })} />
            <NumField label="Airspeed" unit="m/s" value={s.params.speed} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ speed: v })} />
            <NumField label="Hover time" unit="s" value={s.params.loiter} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ loiter: v })} />
          </div>
          <p className="field-hint">RF scan range defaults to 100 MHz – 6 GHz for each new waypoint.</p>
        </Panel>

        <Panel title="Selected waypoint" headingLevel={2}><WaypointPanel canEdit={canEdit && !locked} /></Panel>

        {s.waypoints.length > 0 ? <Panel title={`Route (${s.waypoints.length} waypoints)`} headingLevel={2} collapsible defaultOpen={false} className="route-legs">
          <ol>{s.waypoints.map((waypoint, index) => <li key={waypoint.id}>
            <button type="button" className="link" onClick={() => s.select(waypoint.id)}>WP{index + 1}</button>
            {' '}<span className="mono">{waypoint.lat.toFixed(5)}, {waypoint.lng.toFixed(5)}</span> · {waypoint.altitude} m · {waypoint.speed} m/s
            {index > 0 ? <span className="muted"> · leg {(haversine(s.waypoints[index - 1], waypoint) / 1000).toFixed(3)} km</span> : <span className="muted"> · start</span>}
          </li>)}</ol>
        </Panel> : null}

        <Panel title="Route and geofence review" headingLevel={2} collapsible defaultOpen={geofenceAnalysis.status !== 'known' || geofenceAnalysis.findings.length > 0} actions={<span className="badge tone-neutral">Advisory</span>}>
          <RouteGeofenceWarnings analysis={geofenceAnalysis} embedded />
        </Panel>

        <Panel title="Validation and submission" headingLevel={2}>
          {s.checks ? <ul className="checks" aria-label="Validation results">{s.checks.map((c) => (
            <li key={c.id} className={c.status}>
              <strong>{c.status === 'passed' ? '✓ Passed' : c.status === 'warning' ? '! Warning' : '✕ Failed'}: {c.label}</strong>
              <small>{c.detail}</small>
              {c.waypointIds.length ? <span className="button-row small">Affects: {c.waypointIds.map((id) =>
                <button key={id} type="button" className="link" onClick={() => s.select(id)}>{wpLabel(s.waypoints, id)}</button>)}</span> : null}
            </li>))}</ul>
            : <p className="muted small">Not validated yet. Validation saves the mission to the backend and runs its safety checks.</p>}
          {failed ? <Alert tone="crit" className="small" title="Submission is blocked.">Fix every failed check above, then validate again.</Alert> : null}
          <div className="button-row" style={{ marginTop: 'var(--s3)' }}>
            {canEdit ? <button type="button" className="btn" onClick={() => { void s.runValidation(); }} disabled={s.status === 'validating' || locked || s.waypoints.length < 2}
              aria-busy={s.status === 'validating'}>{s.status === 'validating' ? 'Validating…' : 'Validate mission'}</button> : null}
            {canApprove ? <button type="button" className="btn primary" disabled={s.status !== 'ready' || failed || s.backendBusy} onClick={() => setConfirm('submit')}>
              {s.status === 'submitted' ? 'Submitted' : s.backendBusy ? 'Submitting…' : 'Submit mission'}</button> : null}
          </div>
          {canApprove && s.status !== 'ready' && s.status !== 'submitted' ? <p className="field-hint">Submit becomes available after validation passes.</p> : null}
          {s.status === 'submitted' && s.backendMissionId && canApprove ? <div className="field" style={{ marginTop: 'var(--s4)' }}>
            <label htmlFor="aircraft-id">Assign to aircraft</label>
            <div className="row">
              <input id="aircraft-id" list="known-aircraft" className="mono" value={aircraftId} onChange={(e) => { setAircraftId(e.target.value); setAircraftError(null); }}
                placeholder="e.g. asi-drone-001" disabled={s.backendBusy} aria-invalid={!!aircraftError} aria-describedby="aircraft-hint" />
              <datalist id="known-aircraft">{knownAircraft.map((a) => <option key={a.id} value={a.id} />)}</datalist>
              <button type="button" className="btn" disabled={s.backendBusy || !aircraftId.trim()} onClick={assign}>{s.backendBusy ? 'Assigning…' : 'Assign'}</button>
            </div>
            {aircraftError ? <span className="field-err" role="alert">{aircraftError}</span>
              : <span id="aircraft-hint" className="field-hint">{registry ? `Choose a registered aircraft (${registry.length} provisioned). The backend rejects unknown IDs.` : 'Enter the provisioned aircraft ID. The registry could not be read, so suggestions list only aircraft known from your missions.'}</span>}
            {s.assignedAircraft ? <Alert tone="ok" className="small">Assigned to <strong className="mono">{s.assignedAircraft}</strong>. The aircraft collects the signed mission when it next synchronises.</Alert> : null}
          </div> : null}
        </Panel>

        {canEdit ? <Panel title="Training and reset" headingLevel={2} collapsible defaultOpen={false}>
          <p className="small">Example areas for practice. Training zones are simulated and are not used by backend validation.</p>
          <label className="checkbox"><input type="checkbox" checked={showTraining} onChange={(e) => setShowTraining(e.target.checked)} /> Show simulated training zones on the map</label>
          <div className="button-row" style={{ marginTop: 'var(--s3)' }}>
            <button type="button" className="btn small" disabled={locked} onClick={() => { s.loadDemo('valid'); setShowTraining(true); }}>Load example area</button>
            <button type="button" className="btn small" disabled={locked} onClick={() => { s.loadDemo('blocked'); setShowTraining(true); }}>Load example crossing a zone</button>
          </div>
          <div className="button-row" style={{ marginTop: 'var(--s3)' }}>
            <button type="button" className="btn small danger" disabled={!s.waypoints.length && !s.polygon.length} onClick={() => setConfirm('clear')}>Clear mission</button>
            <button type="button" className="btn small danger" onClick={() => setConfirm('reset')}>Reset saved drafts</button>
          </div>
        </Panel> : null}
      </aside>

      <ConfirmDialog open={confirm === 'submit'} tone="warn" title="Submit this mission?" busy={s.backendBusy}
        body="The backend signs the mission so an assigned aircraft can accept it. After submission the route can no longer be edited."
        target={[['Waypoints', String(s.waypoints.length)], ['Route length', `${(est.distanceM / 1000).toFixed(2)} km`],
          ['Altitude range', altitudes.length ? `${Math.min(...altitudes)}–${Math.max(...altitudes)} m` : '—'],
          ['Geofence review', geofenceAnalysis.status !== 'known' ? 'Unavailable' : geofenceAnalysis.findings.length ? `${geofenceAnalysis.findings.length} item(s) to review` : 'No crossings']]}
        consequences={['Submission does not start a flight.', 'The aircraft still verifies the signature and its own safety rules.']}
        confirmLabel="Submit mission" onCancel={() => setConfirm(null)} onConfirm={() => { void s.submit().finally(() => setConfirm(null)); }} />
      <ConfirmDialog open={confirm === 'assign'} tone="warn" title="Assign this aircraft?" busy={s.backendBusy}
        body="The aircraft will be able to collect this signed mission. Check the ID carefully; the backend refuses unknown aircraft."
        target={[['Aircraft', aircraftId.trim()], ['Mission', shortId(s.backendMissionId)]]}
        consequences={[]} confirmLabel="Assign aircraft" onCancel={() => setConfirm(null)}
        onConfirm={() => { void s.assignAircraft(aircraftId).finally(() => setConfirm(null)); }} />
      <ConfirmDialog open={confirm === 'clear'} tone="crit" title="Clear this mission?" body="The survey area, route and validation results are removed from this device."
        consequences={locked ? ['The submitted backend mission is not cancelled; it remains in the backend.'] : ['Undo restores the area and route, but you will need to validate again.']}
        confirmLabel="Clear mission" onCancel={() => setConfirm(null)} onConfirm={() => { s.clearMission(); setConfirm(null); }} />
      <ConfirmDialog open={confirm === 'reset'} tone="crit" title="Reset saved drafts?" body="All planning drafts saved in this browser are deleted. Backend missions are not affected."
        consequences={['This cannot be undone.']} requireAck confirmLabel="Delete drafts" onCancel={() => setConfirm(null)}
        onConfirm={() => { void resetDemoData().then(() => { s.clearMission(); useMissionStore.setState({ notice: { kind: 'success', text: 'Saved drafts were deleted.', n: Date.now() } }); }).finally(() => setConfirm(null)); }} />
    </div>
  );
}
