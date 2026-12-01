import { useEffect, useState } from 'react';
import { Check, Grid3x3, MapPin, MousePointer2, Pentagon, Redo2, Spline, Trash2, Undo2, X } from 'lucide-react';
import { MissionMap } from './MissionMap';
import { NumField } from '../../components/forms/NumField';
import { useMissionStore, type Tool } from '../../store/missionStore';
import { useAuthStore } from '../../store/authStore';
import { hasPermission } from '../../services/permissions';
import { loadDraft, resetDemoData, saveDraft } from '../../services/storage';
import { estimateMission, hasFailure, wpLabel } from './validation';
import { haversine, polygonAreaM2 } from '../../utils/geo';
import { analyzeRouteGeofences } from './geofenceAnalysis';
import { RouteGeofenceWarnings } from './BackendGeofences';
import { useOperationsStore } from '../../store/operationsStore';

function useDraftPersistence() {
  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
    void loadDraft().then(({ draft, recovered }) => {
      if (cancelled) return;
      if (draft) useMissionStore.getState().hydrate(draft);
      if (recovered) useMissionStore.setState({ notice: { kind: 'error', text: 'Saved draft was corrupted or from an incompatible version and was discarded.', n: Date.now() } });
    });
    const unsub = useMissionStore.subscribe((s, prev) => {
      if (s.polygon === prev.polygon && s.waypoints === prev.waypoints && s.params === prev.params) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void saveDraft({ polygon: s.polygon, waypoints: s.waypoints, params: s.params }); }, 600);
    });
    return () => { cancelled = true; clearTimeout(timer); unsub(); };
  }, []);
}

const TOOLS: { id: Tool; label: string; Icon: typeof MousePointer2 }[] = [
  { id: 'select', label: 'Select / move', Icon: MousePointer2 }, { id: 'polygon', label: 'Draw polygon', Icon: Pentagon },
  { id: 'route', label: 'Draw route', Icon: Spline }, { id: 'waypoint', label: 'Add waypoint', Icon: MapPin },
];

function Toolbar({ canEdit }: { canEdit: boolean }) {
  const s = useMissionStore();
  return (
    <div className="toolbar" role="toolbar" aria-label="Map tools">
      {TOOLS.map(({ id, label, Icon }) => (
        <button key={id} className={`icon-btn${s.tool === id ? ' active' : ''}`} aria-label={label} aria-pressed={s.tool === id} title={label}
          disabled={!canEdit && id !== 'select'} onClick={() => s.setTool(id)}><Icon size={16} /></button>))}
      <button className="icon-btn" aria-label="Generate survey grid" title="Generate survey grid" disabled={!canEdit || s.polygon.length < 3} onClick={s.generateGrid}><Grid3x3 size={16} /></button>
      <button className="icon-btn" aria-label="Undo" title="Undo" disabled={!canEdit || !s.past.length} onClick={s.undo}><Undo2 size={16} /></button>
      <button className="icon-btn" aria-label="Redo" title="Redo" disabled={!canEdit || !s.future.length} onClick={s.redo}><Redo2 size={16} /></button>
      <button className="icon-btn danger" aria-label="Delete selected waypoint" title="Delete selected" disabled={!canEdit || !s.selectedId} onClick={s.deleteSelected}><Trash2 size={16} /></button>
      {s.tool === 'polygon' ? (
        <span className="toolbar-draft">{s.draft.length} vertices
          <button className="btn small primary" disabled={s.draft.length < 3} onClick={s.finishPolygon}>Finish polygon</button></span>) : null}
    </div>
  );
}

function WaypointPanel({ canEdit }: { canEdit: boolean }) {
  const { waypoints, selectedId, updateWaypoint } = useMissionStore();
  const w = waypoints.find((x) => x.id === selectedId);
  if (!w) return <p className="muted small">Select a waypoint on the map to edit it.</p>;
  const set = (k: 'lat' | 'lng' | 'altitude' | 'speed' | 'loiter' | 'rfStartMHz' | 'rfEndMHz') => (v: number) => updateWaypoint(w.id, { [k]: v });
  return (
    <div className="grid2" key={w.id}>
      <NumField label="Latitude" value={w.lat} step={0.0001} disabled={!canEdit} onCommit={set('lat')} />
      <NumField label="Longitude" value={w.lng} step={0.0001} disabled={!canEdit} onCommit={set('lng')} />
      <NumField label="Altitude" unit="m AGL" value={w.altitude} disabled={!canEdit} onCommit={set('altitude')} />
      <NumField label="Airspeed" unit="m/s" value={w.speed} disabled={!canEdit} onCommit={set('speed')} />
      <NumField label="Loiter" unit="s" value={w.loiter} disabled={!canEdit} onCommit={set('loiter')} />
      <span />
      <NumField label="RF start" unit="MHz" value={w.rfStartMHz} disabled={!canEdit} onCommit={set('rfStartMHz')} />
      <NumField label="RF end" unit="MHz" value={w.rfEndMHz} disabled={!canEdit} onCommit={set('rfEndMHz')} />
    </div>
  );
}

export default function MissionPlanning() {
  useDraftPersistence();
  const s = useMissionStore();
  const role = useAuthStore((a) => a.user?.role);
  const geofences = useOperationsStore((a) => a.geofences);
  const geofenceError = useOperationsStore((a) => a.geofenceError);
  const [aircraftId, setAircraftId] = useState('');
  const canEdit = hasPermission(role, 'mission:create');
  const canApprove = hasPermission(role, 'mission:approve');
  const est = estimateMission(s.waypoints);
  const geofenceAnalysis = analyzeRouteGeofences(s.waypoints, geofences, !!geofenceError);
  const altitudes = s.waypoints.map((point) => point.altitude).filter(Number.isFinite);
  const failed = s.checks ? hasFailure(s.checks) : false;
  const step = s.polygon.length < 3 ? 1 : s.waypoints.length < 2 ? 2 : s.status === 'ready' || s.status === 'submitted' ? 4 : 3;
  const locked = s.status === 'submitted';

  useEffect(() => {
    if (!s.notice) return;
    const t = setTimeout(() => useMissionStore.getState().dismissNotice(), 6000);
    return () => clearTimeout(t);
  }, [s.notice]);

  return (
    <div className="plan">
      <div className="plan-map">
        {!canEdit ? <div className="banner info map-banner">Read-only: your role (Spectrum Analyst) cannot edit or approve missions.</div> : null}
        <Toolbar canEdit={canEdit && !locked} />
        <MissionMap />
        {s.notice ? <div className={`toast ${s.notice.kind}`} role="status">{s.notice.text}<button className="icon-btn" aria-label="Dismiss" onClick={s.dismissNotice}><X size={12} /></button></div> : null}
      </div>
      <aside className="plan-panel" aria-label="Mission configuration">
        <ol className="steps">
          {['Draw operational area', 'Generate & edit route', 'Pre-flight review', 'Submit mission'].map((t, i) => (
            <li key={t} className={i + 1 === step ? 'on' : i + 1 < step ? 'done' : ''}><span>{i + 1 < step ? <Check size={11} /> : i + 1}</span>{t}</li>))}
        </ol>
        <section className="panel"><h3>Mission summary</h3>
          <dl className="stats">
            <div><dt>Waypoints</dt><dd>{s.waypoints.length}</dd></div>
            <div><dt>Route</dt><dd>{(est.distanceM / 1000).toFixed(2)} km</dd></div>
            <div><dt>Est. duration</dt><dd>{est.durationS == null ? 'Unavailable' : `~${Math.floor(est.durationS / 60)}m ${Math.round(est.durationS % 60)}s`}</dd></div>
            <div><dt>Altitude range</dt><dd>{altitudes.length ? `${Math.min(...altitudes)}–${Math.max(...altitudes)} m AGL` : 'Unavailable'}</dd></div>
            <div><dt>Survey footprint</dt><dd>{s.polygon.length >= 3 ? `${(polygonAreaM2(s.polygon) / 1_000_000).toFixed(3)} km²` : 'Unavailable'}</dd></div>
            <div><dt>Battery est. · demo model</dt><dd>{est.batteryPct == null ? 'Unavailable' : `${est.batteryPct.toFixed(0)}%`}</dd></div>
            <div><dt>RTL reserve · demo model</dt><dd>{est.reservePct == null ? 'Unavailable' : `${Math.max(0, est.reservePct).toFixed(0)}%`}</dd></div>
            <div><dt>Status</dt><dd className="cap">{s.status}</dd></div>
          </dl></section>
        <section className="panel"><h3>Survey parameters</h3>
          <div className="grid2">
            <NumField label="Grid spacing" unit="m" value={s.params.spacing} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ spacing: v })} />
            <NumField label="Altitude" unit="m AGL" value={s.params.altitude} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ altitude: v })} />
            <NumField label="Speed" unit="m/s" value={s.params.speed} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ speed: v })} />
            <NumField label="Loiter" unit="s" value={s.params.loiter} disabled={!canEdit || locked} onCommit={(v) => s.setParams({ loiter: v })} />
          </div>
          <p className="muted small">RF scan range 100 MHz to 6 GHz. Applied to newly created waypoints.</p>
          {canEdit ? <div className="row wrap">
            <button className="btn small" disabled={locked} onClick={() => s.loadDemo('valid')}>Load demo polygon</button>
            <button className="btn small" disabled={locked} onClick={() => s.loadDemo('blocked')}>Load blocked demo</button>
            <button className="btn small" disabled={locked || s.polygon.length < 3} onClick={s.generateGrid}>Generate survey grid</button>
            <button className="btn small danger" onClick={s.clearMission}>Clear</button></div> : null}
        </section>
        <RouteGeofenceWarnings analysis={geofenceAnalysis} />
        {s.waypoints.length > 0 ? <details className="panel route-legs"><summary>Waypoint sequence and leg distances</summary>
          <ol>{s.waypoints.map((waypoint, index) => <li key={waypoint.id}>
            <strong>WP{index + 1}</strong> · {waypoint.lat.toFixed(5)}, {waypoint.lng.toFixed(5)} · {waypoint.altitude} m AGL · {waypoint.speed} m/s
            {index > 0 ? <span> · leg {(haversine(s.waypoints[index - 1], waypoint) / 1000).toFixed(3)} km</span> : <span> · launch point</span>}
          </li>)}</ol>
          <small className="muted">Distance and time are route estimates; actual aircraft performance is not provided.</small>
        </details> : null}
        <section className="panel"><h3>Waypoint</h3><WaypointPanel canEdit={canEdit && !locked} /></section>
        <section className="panel"><h3>Pre-flight validation</h3>
          {s.checks ? <ul className="checks">{s.checks.map((c) => (
            <li key={c.id} className={c.status}><strong>{c.status.toUpperCase()}</strong> {c.label}<small>{c.detail}</small>
              {c.waypointIds.length ? <small className="muted">Affected: {c.waypointIds.map((id) => wpLabel(s.waypoints, id)).join(', ')}</small> : null}</li>))}</ul>
            : <p className="muted small">Not yet run.</p>}
          <p className="muted small">Backend validation uses the provisioned authoritative geofence dataset. Browser checks are advisory only.</p>
          {canEdit ? <button className="btn" onClick={s.runValidation} disabled={s.status === 'validating'}>Run safety validation</button> : null}
          {canApprove ? <button className="btn primary" disabled={s.status !== 'ready' || failed || s.backendBusy} onClick={s.submit}>
            {s.status === 'submitted' ? 'Mission submitted' : failed ? 'Submission disabled · safety failed' : s.backendBusy ? 'Submitting…' : 'Submit mission'}</button> : null}
          {s.status === 'submitted' && s.backendMissionId && canApprove ? <div className="field">
            <label htmlFor="aircraft-id">Assign to provisioned aircraft</label>
            <div className="row wrap">
              <input id="aircraft-id" value={aircraftId} onChange={(e) => setAircraftId(e.target.value)} placeholder="Aircraft ID" disabled={s.backendBusy} />
              <button className="btn" disabled={s.backendBusy || !aircraftId.trim()} onClick={() => { void s.assignAircraft(aircraftId); }}>
                {s.backendBusy ? 'Assigning…' : 'Assign aircraft'}
              </button>
            </div>
            {s.assignedAircraft ? <small className="muted">Assigned aircraft: {s.assignedAircraft}</small> : null}
          </div> : null}
          {s.backendMissionId ? <p className="muted small">Backend mission ID: {s.backendMissionId}</p> : null}
          {canEdit ? <button className="link" onClick={() => { void resetDemoData().then(() => { s.clearMission(); useMissionStore.setState({ notice: { kind: 'success', text: 'Demo data reset.', n: Date.now() } }); }); }}>Reset demo data</button> : null}
        </section>
      </aside>
    </div>
  );
}
