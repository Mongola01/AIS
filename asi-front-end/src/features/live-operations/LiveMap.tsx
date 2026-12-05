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
const RUN_STYLE = { live: { color: '#1c8fd6', weight: 4 }, recovered: { color: '#d08a00', weight: 4, dashArray: '6 6' }, historical: { color: '#586577', weight: 3 } };

export function LiveMap() {
  const [tileErr, setTileErr] = useState(false);
  const { sim, records, rf, cam, link } = useLiveStore();
  const planned = useMissionStore((s) => s.waypoints);
  const plannedPts = useMemo(() => (sim ? sim.route : planned).map((p) => [p.lat, p.lng] as [number, number]), [sim?.route, planned]); // eslint-disable-line react-hooks/exhaustive-deps
  const runs = useMemo(() => toRuns(records), [records]);
  const lastLive = useMemo(() => [...records].reverse().find((r) => r.source === 'live'), [records]);
  const stale = link === 'lost';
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
        <DemoOverlays />
        <Fit pts={plannedPts} />
        {plannedPts.length > 1 ? <Polyline positions={plannedPts} pathOptions={{ color: '#586577', weight: 2, dashArray: '2 6' }} /> : null}
        {runs.map((r, i) => <Polyline key={i} positions={r.pts} pathOptions={RUN_STYLE[r.source]} />)}
        {rf.map((d) => (
          <CircleMarker key={d.id} center={[d.lat, d.lng]} radius={7} pathOptions={{ color: '#6b3fa0', fillColor: '#9b6fd0', fillOpacity: 0.6 }}>
            <Tooltip>Simulated RF · {d.freqMHz} MHz · {d.dbm} dBm</Tooltip></CircleMarker>))}
        {cam.map((c) => <Marker key={c.id} position={[c.lat, c.lng]} icon={camIcon}><Tooltip>Simulated camera detection · {c.label}</Tooltip></Marker>)}
        {lastLive ? <Marker position={[lastLive.lat, lastLive.lng]} icon={icon} zIndexOffset={1000}>
          <Tooltip permanent direction="right">{stale ? `Simulated aircraft · link lost · last known ${fmtUtc(lastLive.t)}` : 'Simulated aircraft'}</Tooltip></Marker> : null}
      </MapContainer>
      <div className="map-badge">Training simulation · Not for navigation</div>
      {tileErr ? <div className="map-warn" role="status">Some map tiles failed to load. Tracking data remains available.</div> : null}
      <div className="legend"><span className="l-live">Live</span><span className="l-rec">Recovered offline</span><span className="l-plan">Planned</span></div>
    </div>
  );
}
