import { useNavigate } from 'react-router-dom';
import { Plane, RefreshCw } from 'lucide-react';
import { useOperationsStore } from '../../store/operationsStore';
import type { AircraftResponse } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { Alert, EmptyState, Loading, PageHeader, Panel, StatusBadge } from '../../components/ui';
import { aircraftStatus, ago, failsafeText, missionStatus, shortId, utc } from '../../utils/status';
import { useNow } from '../../utils/useNow';

const yesNo = (value: boolean | null | undefined, yes: string, no: string) => value === true ? yes : value === false ? no : 'Not reported';

export default function Fleet() {
  const aircraft = useOperationsStore((s) => s.aircraft);
  const loading = useOperationsStore((s) => s.loading);
  const loadedAt = useOperationsStore((s) => s.loadedAt);
  const error = useOperationsStore((s) => s.error);
  const load = useOperationsStore((s) => s.load);
  const selectAircraft = useOperationsStore((s) => s.selectAircraft);
  const token = useAuthStore((s) => s.accessToken);
  const navigate = useNavigate();
  const now = useNow(1000);

  const devices = useOperationsStore((s) => s.devices);
  // The registry (GET /devices) lists every provisioned aircraft; /aircraft adds mission telemetry for those
  // linked to missions you can read. Registry-only aircraft show their heartbeat and no mission.
  const merged: AircraftResponse[] = devices
    ? devices.map((device) => aircraft.find((item) => item.id === device.id) ?? {
      id: device.id, missionId: null, missionStatus: null, lastTelemetryAt: null, connectionState: device.connectionState,
      heartbeatAt: device.heartbeatAt, armed: device.armed, flightMode: device.flightMode, gpsFix: device.gpsFix,
      batteryHealthy: device.batteryHealthy, failsafeFlags: device.failsafeFlags,
    }).concat(aircraft.filter((item) => !devices.some((device) => device.id === item.id)))
    : aircraft;
  const rows = merged.map((item) => ({ item, status: aircraftStatus(item, now) }));
  const counts = rows.reduce<Record<string, number>>((acc, { status }) => ({ ...acc, [status.status]: (acc[status.status] ?? 0) + 1 }), {});

  return <div className="page">
    <PageHeader title="Aircraft" description="Every registered aircraft, with the most recent status each one reported and telemetry from missions you can see. The list refreshes every 15 seconds."
      actions={<button type="button" className="btn" disabled={!token || loading} onClick={() => { if (token) void load(token); }}>
        <RefreshCw size={16} aria-hidden />{loading ? 'Refreshing…' : 'Refresh'}</button>} />
    {devices === null && loadedAt ? <Alert tone="warn" title="The aircraft registry could not be read.">Only aircraft linked to your missions are listed.</Alert> : null}
    {error ? <Alert tone="crit" live="assertive" title="The aircraft list could not be loaded.">{error} Values below are from the last successful load{loadedAt ? ` (${ago(loadedAt, now)})` : ''}.</Alert> : null}
    <Panel title={`${merged.length} aircraft`} description={loadedAt ? `Last updated ${utc(loadedAt)}` : undefined} flush
      actions={<div className="button-row" role="group" aria-label="Status summary">
        {(['connected', 'degraded', 'stale', 'disconnected', 'unavailable'] as const).filter((k) => counts[k]).map((k) => {
          const sample = rows.find((r) => r.status.status === k)!.status;
          return <StatusBadge key={k} tone={sample.tone} label={`${counts[k]} ${sample.label.toLowerCase()}`} />;
        })}</div>}>
      {loading && !loadedAt ? <div className="panel-body"><Loading label="Loading aircraft…" /></div>
        : !merged.length ? <div className="panel-body"><EmptyState icon={Plane} title="No aircraft registered">
          The backend has no provisioned aircraft identities. Aircraft are registered in the backend device configuration with their signing key.</EmptyState></div>
        : <div className="table-wrap"><table className="data">
          <caption className="sr-only">Aircraft status. Times are UTC.</caption>
          <thead><tr>
            <th scope="col">Aircraft</th><th scope="col">Link</th><th scope="col">Mission</th><th scope="col">Last heartbeat</th>
            <th scope="col">Last telemetry</th><th scope="col">Mode</th><th scope="col">Armed</th><th scope="col">GPS</th>
            <th scope="col" className="num">Battery</th><th scope="col">Alerts</th><th scope="col"><span className="sr-only">Actions</span></th>
          </tr></thead>
          <tbody>{rows.map(({ item, status }) => {
            const mission = missionStatus(item.missionStatus);
            const flags = failsafeText(item.failsafeFlags);
            const lowBattery = item.batteryHealthy === false;
            return <tr key={item.id}>
              <th scope="row" className="mono">{item.id}</th>
              <td><StatusBadge tone={status.tone} label={status.label} title={status.detail} /></td>
              <td>{item.missionId ? <span title={item.missionId}><span className="mono">{shortId(item.missionId)}</span> · {mission.label}</span> : <span className="muted">None</span>}</td>
              <td className="nowrap" title={item.heartbeatAt ? utc(item.heartbeatAt, true) : undefined}>{item.heartbeatAt ? ago(item.heartbeatAt, now) : <span className="muted">Never</span>}</td>
              <td className="nowrap" title={item.lastTelemetryAt ? utc(item.lastTelemetryAt, true) : undefined}>{item.lastTelemetryAt ? ago(item.lastTelemetryAt, now) : <span className="muted">Never</span>}</td>
              <td>{item.flightMode ?? <span className="muted">Not reported</span>}</td>
              <td>{yesNo(item.armed, 'Armed', 'Disarmed')}</td>
              <td>{item.gpsFix ?? <span className="muted">Not reported</span>}</td>
              <td className="num">{item.batteryPct != null ? `${Math.round(item.batteryPct)}%` : <span className="muted">—</span>}</td>
              <td>{flags.length || lowBattery ? <div className="button-row">
                {lowBattery ? <StatusBadge tone="warn" label="Battery unhealthy" /> : null}
                {flags.map((flag) => <StatusBadge key={flag} tone="crit" label={flag} />)}</div> : <span className="muted">None reported</span>}</td>
              <td className="row-action"><button type="button" className="btn small" onClick={() => { selectAircraft(item.id); navigate('/live'); }}
                aria-label={`Monitor ${item.id} in Live Operations`}>Monitor</button></td>
            </tr>;
          })}</tbody>
        </table></div>}
    </Panel>
    <p className="muted small">Link status follows the backend heartbeat: <strong>Connected</strong> means a heartbeat in the last 30 seconds with a reported autopilot link;
      <strong> Stale</strong> means no heartbeat for over 30 seconds, so values are last known; <strong>Unavailable</strong> means the aircraft has never reported.</p>
  </div>;
}
