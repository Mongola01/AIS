import { useEffect, useMemo, useState } from 'react';
import L from 'leaflet';
import { CircleMarker, MapContainer, Marker, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';
import { DEMO_CENTER } from '../../data/mock';
import { DemoOverlays } from '../mission-planning/MissionMap';
import { useLiveStore } from '../../store/liveStore';
import { useMissionStore } from '../../store/missionStore';
import { toRuns } from './offlineSync';
import { fmtUtc } from '../../utils/format';
import { MAP_PROVIDERS, DEFAULT_MAP_PROVIDER } from '../../services/mapProviders';
import { BackendGeofences } from '../mission-planning/BackendGeofences';
import { LayersControl } from 'react-leaflet';
import { MapUtilities } from '../mission-planning/MapUtilities';

const acIcon = (h: number, stale: boolean) => L.divIcon({ className: '', iconSize: [24, 24], iconAnchor: [12, 12],
  html: `<span class="ac${stale ? ' stale' : ''}" style="transform:rotate(${Math.round(h)}deg)">▲</span>` });
const camIcon = L.divIcon({ className: '', iconSize: [18, 18], iconAnchor: [9, 9], html: '<span class="camdot">AI</span>' });

function Fit({ pts }: { pts: [number, number][] }) {
  const map = useMap();
  useEffect(() => { if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { padding: [30, 30] }); }, [map, pts.length > 1]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
const RUN_STYLE = { live: { color: '#22D3EE', weight: 4 }, recovered: { color: '#F59E0B', weight: 4, dashArray: '6 6' }, historical: { color: '#94A3B8', weight: 3 } };

export function LiveMap() {
  const [tileErr, setTileErr] = useState(false);
  const { sim, records, rf, cam, link } = useLiveStore();
  const planned = useMissionStore((s) => s.waypoints);
  const backendMissionId = useMissionStore((s) => s.backendMissionId);
  const assignedAircraft = useMissionStore((s) => s.assignedAircraft);
  const plannedPts = useMemo(() => (sim ? sim.route : planned).map((p) => [p.lat, p.lng] as [number, number]), [sim?.route, planned]); // eslint-disable-line react-hooks/exhaustive-deps
  const runs = useMemo(() => toRuns(records), [records]);
  const lastLive = useMemo(() => backendMissionId ? records.at(-1) : [...records].reverse().find((r) => r.source === 'live'), [records, backendMissionId]);
  const stale = !backendMissionId && link === 'lost';
  const icon = useMemo(() => acIcon(lastLive?.heading ?? 0, stale), [Math.round(lastLive?.heading ?? 0), stale]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="mapwrap">
      <MapContainer center={[DEMO_CENTER.lat, DEMO_CENTER.lng]} zoom={15} scrollWheelZoom>
        <LayersControl position="topright">
          {MAP_PROVIDERS.map((provider) => <LayersControl.BaseLayer key={provider.id} checked={provider.id === DEFAULT_MAP_PROVIDER} name={provider.name}>
            <TileLayer attribution={provider.attribution} url={provider.url} maxZoom={provider.maxZoom} eventHandlers={{ tileerror: () => setTileErr(true), tileload: () => setTileErr(false) }} />
          </LayersControl.BaseLayer>)}
        </LayersControl>
        <MapUtilities />
        {backendMissionId ? <BackendGeofences /> : <DemoOverlays />}
        <Fit pts={plannedPts} />
        {plannedPts.length > 1 ? <Polyline positions={plannedPts} pathOptions={{ color: '#94A3B8', weight: 2, dashArray: '2 6' }} /> : null}
        {runs.map((r, i) => <Polyline key={i} positions={r.pts} pathOptions={RUN_STYLE[r.source]} />)}
        {rf.map((d) => (
          <CircleMarker key={d.id} center={[d.lat, d.lng]} radius={7} pathOptions={{ color: d.dbm > -52 ? '#F43F5E' : '#F59E0B', fillOpacity: 0.5 }}>
            <Tooltip>{d.id} · {d.freqMHz} MHz · {d.dbm} dBm · RF {backendMissionId ? '(backend)' : '(simulated)'}</Tooltip></CircleMarker>))}
        {cam.map((c) => <Marker key={c.id} position={[c.lat, c.lng]} icon={camIcon}><Tooltip>{c.id} · AI camera: {c.label} {Math.round(c.confidence * 100)}% {backendMissionId ? '(backend)' : '(simulated)'}</Tooltip></Marker>)}
        {lastLive ? <Marker position={[lastLive.lat, lastLive.lng]} icon={icon} zIndexOffset={1000}>
          <Tooltip permanent direction="right">{backendMissionId ? `${assignedAircraft ?? 'Aircraft'} · ${fmtUtc(lastLive.t)}` : stale ? `OFFLINE · last known ${fmtUtc(lastLive.t)}` : 'ASI-01 (simulated)'}</Tooltip></Marker> : null}
      </MapContainer>
      <div className="map-badge">{backendMissionId ? 'BACKEND TELEMETRY · NOT FOR NAVIGATION' : 'SIMULATED AIRCRAFT · NOT FOR NAVIGATION'}</div>
      {tileErr ? <div className="map-warn" role="status">Some map tiles failed to load. Tracking data remains available.</div> : null}
      <div className="legend"><span className="l-live">Live</span><span className="l-rec">Recovered offline</span><span className="l-plan">Planned</span></div>
    </div>
  );
}
