import { Link, useNavigate } from 'react-router-dom';
import { CheckCircle2, Plane, Route } from 'lucide-react';
import { useOperationsStore } from '../../store/operationsStore';
import { useAuthStore } from '../../store/authStore';
import { useLiveStore } from '../../store/liveStore';
import { hasPermission } from '../../services/permissions';
import { Alert, DemoLabel, EmptyState, Loading, Metric, Panel, StatusBadge } from '../../components/ui';
import { aircraftStatus, ago, failsafeText, isActiveMission, missionStatus, shortId, utc, type Tone } from '../../utils/status';
import { useNow } from '../../utils/useNow';
import { STATUS_LABEL } from '../live-operations/Telemetry';

interface Attention { key: string; tone: Tone; title: string; detail: string; aircraftId?: string }

export default function Overview() {
  const aircraft = useOperationsStore((s) => s.aircraft);
  const missions = useOperationsStore((s) => s.missions);
  const loading = useOperationsStore((s) => s.loading);
  const loadedAt = useOperationsStore((s) => s.loadedAt);
  const error = useOperationsStore((s) => s.error);
  const geofenceError = useOperationsStore((s) => s.geofenceError);
  const selectAircraft = useOperationsStore((s) => s.selectAircraft);
  const role = useAuthStore((s) => s.user?.role);
  const sim = useLiveStore((s) => s.sim);
  const navigate = useNavigate();
  const now = useNow(1000);

  const fleet = aircraft.map((item) => ({ item, status: aircraftStatus(item, now) }));
  const active = missions.filter((m) => isActiveMission(m.status));
  const drafts = missions.filter((m) => m.status === 'draft' || m.status === 'ready' || m.status === 'validating');
  const connected = fleet.filter((f) => f.status.status === 'connected').length;

  // Only facts the backend reported; nothing here is inferred beyond the status rules in utils/status.
  const attention: Attention[] = [];
  for (const { item, status } of fleet) {
    const flags = failsafeText(item.failsafeFlags);
    if (flags.length) attention.push({ key: `${item.id}-fs`, tone: 'crit', aircraftId: item.id, title: `${item.id}: failsafe active`, detail: flags.join(', ') });
    if (item.missionId && isActiveMission(item.missionStatus) && (status.status === 'disconnected' || status.status === 'stale')) {
      attention.push({ key: `${item.id}-link`, tone: status.status === 'disconnected' ? 'crit' : 'warn', aircraftId: item.id, title: `${item.id}: ${status.label.toLowerCase()} during an active mission`, detail: status.detail });
    }
    if (item.batteryHealthy === false) attention.push({ key: `${item.id}-bat`, tone: 'warn', aircraftId: item.id, title: `${item.id}: battery reported unhealthy`, detail: item.batteryPct != null ? `Last reported ${Math.round(item.batteryPct)}%.` : 'Charge level not reported.' });
  }
  if (geofenceError) attention.push({ key: 'geofences', tone: 'warn', title: 'Geofences unavailable', detail: 'Route checks against authorised and restricted zones cannot run until geofences load.' });
  const order: Record<Tone, number> = { crit: 0, warn: 1, info: 2, ok: 3, neutral: 4, demo: 5 };
  attention.sort((a, b) => order[a.tone] - order[b.tone]);

  return <div className="page">
    {error ? <Alert tone="crit" live="assertive" title="Fleet and mission data could not be loaded.">{error}{loadedAt ? ` Showing data from ${ago(loadedAt, now)}.` : ''}</Alert> : null}
    <div className="metrics" role="group" aria-label="Summary">
      <Metric label="Aircraft connected" value={loadedAt ? `${connected} of ${aircraft.length}` : '—'} detail={aircraft.length ? 'Heartbeat within 30 s' : 'No aircraft assigned yet'} />
      <Metric label="Active missions" value={loadedAt ? active.length : '—'} detail="Submitted and not finished" />
      <Metric label="Needs attention" value={loadedAt ? attention.length : '—'} tone={attention.some((a) => a.tone === 'crit') ? 'crit' : attention.length ? 'warn' : undefined} detail={attention.length ? 'See list below' : 'Nothing reported'} />
      <Metric label="Missions in planning" value={loadedAt ? drafts.length : '—'} detail="Draft, validating or ready" />
    </div>

    <div className="split">
      <div className="stack">
        <Panel title="Needs attention" description={loadedAt ? `Updated ${utc(loadedAt)}` : undefined}>
          {loading && !loadedAt ? <Loading /> : attention.length ? <ul className="attention-list">{attention.map((a) =>
            <li key={a.key}><Alert tone={a.tone} title={a.title} actions={a.aircraftId ? <button type="button" className="btn small" onClick={() => { selectAircraft(a.aircraftId!); navigate('/live'); }}>Monitor</button> : undefined}>{a.detail}</Alert></li>)}</ul>
            : <EmptyState compact icon={CheckCircle2} title="No issues reported">No failsafes, lost links during active missions or unhealthy batteries have been reported.</EmptyState>}
        </Panel>

        <Panel title="Aircraft" flush actions={<Link className="btn small" to="/fleet">View all aircraft</Link>}>
          {fleet.length ? <div className="table-wrap"><table className="data">
            <caption className="sr-only">Aircraft summary</caption>
            <thead><tr><th scope="col">Aircraft</th><th scope="col">Link</th><th scope="col">Mission</th><th scope="col">Last report</th><th scope="col" className="num">Battery</th></tr></thead>
            <tbody>{fleet.slice(0, 6).map(({ item, status }) => <tr key={item.id}>
              <th scope="row" className="mono">{item.id}</th>
              <td><StatusBadge tone={status.tone} label={status.label} title={status.detail} /></td>
              <td>{item.missionId ? <><span className="mono" title={item.missionId}>{shortId(item.missionId)}</span> · {missionStatus(item.missionStatus).label}</> : <span className="muted">None</span>}</td>
              <td className="nowrap">{ago(item.heartbeatAt ?? item.lastTelemetryAt, now)}</td>
              <td className="num">{item.batteryPct != null ? `${Math.round(item.batteryPct)}%` : '—'}</td>
            </tr>)}</tbody></table></div>
            : <div className="panel-body"><EmptyState compact icon={Plane} title="No aircraft assigned">Assign a submitted mission to an aircraft in Mission Planning. It will appear here once it reports.</EmptyState></div>}
        </Panel>
      </div>

      <div className="stack">
        <Panel title="Start here">
          <div className="stack-sm">
            {hasPermission(role, 'mission:create') ? <Link className="btn primary block" to="/planning"><Route size={16} aria-hidden />Plan a mission</Link> : null}
            <Link className="btn block" to="/live">Open Live Operations</Link>
            <Link className="btn block" to="/events">Review events</Link>
          </div>
        </Panel>
        <Panel title="Recent missions" flush>
          {missions.length ? <ul className="record-list" style={{ padding: '0 var(--s4)' }}>{missions.slice(0, 6).map((m) => { const s = missionStatus(m.status); return <li key={m.id}>
            <StatusBadge tone={s.tone} label={s.label} />
            <span><span className="mono record-title" title={m.id}>{shortId(m.id)}</span> <span className="muted small">{m.waypoints.length} waypoints{m.assignedAircraft ? ` · ${m.assignedAircraft}` : ' · not assigned'}</span></span>
          </li>; })}</ul> : <div className="panel-body"><p className="muted">No missions yet.</p></div>}
        </Panel>
        {sim ? <Panel title={<span className="row">Training simulation <DemoLabel /></span>}>
          <p className="small">A browser-only simulated flight is running: <strong>{STATUS_LABEL[sim.status]}</strong>. It does not involve any aircraft or the backend.</p>
          <Link className="btn small" to="/live?view=demo">Open simulation</Link>
        </Panel> : null}
      </div>
    </div>
  </div>;
}
