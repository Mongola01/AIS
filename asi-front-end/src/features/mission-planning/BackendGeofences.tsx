import { Alert } from '../../components/ui';
import { useEffect } from 'react';
import { Circle, Polygon, Tooltip } from 'react-leaflet';
import { useAuthStore } from '../../store/authStore';
import { useOperationsStore } from '../../store/operationsStore';
import { analyzeRouteGeofences } from './geofenceAnalysis';

export function BackendGeofences() {
  const token = useAuthStore((s) => s.accessToken);
  const zones = useOperationsStore((s) => s.geofences);
  const load = useOperationsStore((s) => s.loadGeofences);
  useEffect(() => {
    if (token) void load(token);
  }, [load, token]);

  return <>
    {zones.map((zone) => {
      const restricted = zone.type === 'restricted';
      const style = { color: restricted ? '#c4314b' : '#1f8a4c', weight: zone.authoritative ? 2.5 : 1.5,
        dashArray: zone.authoritative ? undefined : '6 5', fillOpacity: 0.12 };
      const label = `${zone.name} · ${zone.type.toUpperCase()} · ${zone.authoritative ? 'AUTHORITATIVE' : 'NON-AUTHORITATIVE'} · ${zone.sourceAuthority} ${zone.sourceVersion}`;
      if (zone.shape === 'circle' && zone.center && zone.radiusM != null) return <Circle key={zone.id} center={zone.center} radius={zone.radiusM} pathOptions={style}><Tooltip sticky>{label}</Tooltip></Circle>;
      if (zone.shape === 'polygon' && zone.points?.length) return <Polygon key={zone.id} positions={zone.points} pathOptions={style}><Tooltip sticky>{label}</Tooltip></Polygon>;
      return null;
    })}
  </>;
}

export function RouteGeofenceWarnings({ analysis, embedded }: { analysis: ReturnType<typeof analyzeRouteGeofences>; embedded?: boolean }) {
  const body = <>
    {analysis.status === 'known' ? <p className="muted small">{analysis.message}</p> : <Alert tone="warn" className="small">{analysis.message}</Alert>}
    {analysis.findings.length === 0 ? <p className="muted small">{analysis.status === 'unknown' ? 'No route intersection result is available. Unknown airspace is not clear airspace.' : 'The planned route does not cross any loaded zone boundary.'}</p> :
      <ul className="checks">{analysis.findings.map((finding) => <li key={finding.key} className={finding.type === 'authorized-boundary' ? 'warning' : 'failed'}>
        <strong>{finding.type === 'authorized-boundary' ? 'Review' : 'Conflict'}: {finding.name}</strong>
        <small>{finding.detail}</small>
        <small>Leg WP{finding.segment} to WP{finding.segment + 1} · altitude {finding.startAltitudeM}–{finding.endAltitudeM} m · zone ceiling {finding.maxAltitudeM} m · {finding.authoritative ? 'authoritative' : 'non-authoritative'} source {finding.sourceAuthority} {finding.sourceVersion}</small>
      </li>)}</ul>}
    <p className="muted small" style={{ marginTop: 'var(--s2)' }}>Advisory only. The backend's trusted-geofence validation decides whether a mission can be submitted.</p>
  </>;
  if (embedded) return body;
  return <section className={`panel geofence-review ${analysis.status}`} aria-labelledby="geo-review-h">
    <h3 id="geo-review-h">Route and geofence review <span className="badge tone-neutral">Advisory</span></h3>
    {body}
  </section>;
}
