import { useEffect } from 'react';
import { Circle, Polygon, Tooltip } from 'react-leaflet';
import type { GeofenceResponse } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { useOperationsStore } from '../../store/operationsStore';
import { useMissionStore } from '../../store/missionStore';
import { analyzeRouteGeofences } from './geofenceAnalysis';

export function BackendGeofences() {
  const token = useAuthStore((s) => s.accessToken);
  const zones = useOperationsStore((s) => s.geofences);
  const error = useOperationsStore((s) => s.geofenceError);
  const load = useOperationsStore((s) => s.loadGeofences);
  const waypoints = useMissionStore((s) => s.waypoints);
  const analysis = analyzeRouteGeofences(waypoints, zones, !!error);
  useEffect(() => {
    if (token) void load(token);
  }, [load, token]);

  return <>
    {zones.map((zone) => {
      const restricted = zone.type === 'restricted';
      const style = { color: restricted ? '#F43F5E' : '#22C55E', weight: zone.authoritative ? 2.5 : 1.5,
        dashArray: zone.authoritative ? undefined : '6 5', fillOpacity: 0.12 };
      const label = `${zone.name} · ${zone.type.toUpperCase()} · ${zone.authoritative ? 'AUTHORITATIVE' : 'NON-AUTHORITATIVE'} · ${zone.sourceAuthority} ${zone.sourceVersion}`;
      if (zone.shape === 'circle' && zone.center && zone.radiusM != null) return <Circle key={zone.id} center={zone.center} radius={zone.radiusM} pathOptions={style}><Tooltip sticky>{label}</Tooltip></Circle>;
      if (zone.shape === 'polygon' && zone.points?.length) return <Polygon key={zone.id} positions={zone.points} pathOptions={style}><Tooltip sticky>{label}</Tooltip></Polygon>;
      return null;
    })}
    {(error || analysis.status === 'unknown') ? <div className="map-warn" role="status">{analysis.message}</div> : null}
  </>;
}

export function RouteGeofenceWarnings({ analysis }: { analysis: ReturnType<typeof analyzeRouteGeofences> }) {
  return <section className={`panel geofence-review ${analysis.status}`} aria-label="Advisory geofence analysis">
    <h3>Route and geofence review · Advisory</h3>
    <p className={analysis.status === 'known' ? 'muted small' : 'banner warn'}>{analysis.message}</p>
    {analysis.findings.length === 0 ? <p className="muted small">{analysis.status === 'unknown' ? 'No route intersection result is available.' : 'No route boundary intersections found in the loaded shapes.'}</p> :
      <ul className="checks">{analysis.findings.map((finding) => <li key={finding.key} className={finding.type === 'authorized-boundary' ? 'warning' : 'failed'}>
        <strong>{finding.type === 'authorized-boundary' ? 'REVIEW' : 'WARNING'}</strong> {finding.name} · {finding.sourceAuthority} {finding.sourceVersion}
        <small>{finding.detail}</small>
        <small>Segment WP{finding.segment}–WP{finding.segment + 1} · altitude {finding.startAltitudeM}–{finding.endAltitudeM} m · boundary max {finding.maxAltitudeM} m · {finding.authoritative ? 'authoritative' : 'non-authoritative'}</small>
      </li>)}</ul>}
    <small className="muted">Advisory only. Backend trusted-geofence validation controls mission submission.</small>
  </section>;
}
