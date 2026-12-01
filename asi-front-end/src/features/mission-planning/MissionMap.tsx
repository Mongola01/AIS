import { memo, useMemo, useState } from 'react';
import L from 'leaflet';
import { Circle, CircleMarker, LayersControl, MapContainer, Marker, Polygon, Polyline, TileLayer, Tooltip, useMapEvents } from 'react-leaflet';
import { DEMO_CENTER, DEMO_GEOFENCES, DEMO_HOTSPOTS } from '../../data/mock';
import { useMissionStore } from '../../store/missionStore';
import { MAP_PROVIDERS, DEFAULT_MAP_PROVIDER } from '../../services/mapProviders';
import { BackendGeofences } from './BackendGeofences';
import { MapUtilities } from './MapUtilities';
import { analyzeRouteGeofences } from './geofenceAnalysis';
import { useOperationsStore } from '../../store/operationsStore';

const icon = (n: number, cls: string) => L.divIcon({ className: '', html: `<span class="wp ${cls}">${n}</span>`, iconSize: [22, 22], iconAnchor: [11, 11] });

function Clicks() {
  useMapEvents({
    click(e) {
      const s = useMissionStore.getState();
      const p = { lat: e.latlng.lat, lng: e.latlng.lng };
      if (s.tool === 'polygon') s.addDraftVertex(p);
      else if (s.tool === 'route' || s.tool === 'waypoint') s.addWaypoint(p);
      else s.select(null);
    },
  });
  return null;
}

function Overlays() {
  return (
    <>
      {DEMO_GEOFENCES.map((g) => g.shape === 'circle' && g.center && g.radiusM !== undefined ? (
        <Circle key={g.id} center={g.center} radius={g.radiusM} pathOptions={{ color: '#F43F5E', weight: 2, fillOpacity: 0.15 }}>
          <Tooltip sticky>RESTRICTED • R-02 · DEMO / SIMULATED</Tooltip></Circle>
      ) : (
        <Polygon key={g.id} positions={g.points} pathOptions={{ color: '#38BDF8', weight: 1.5, dashArray: '6 6', fill: false }}>
          <Tooltip sticky>{g.name}</Tooltip></Polygon>
      ))}
      {DEMO_HOTSPOTS.map((h) => (
        <Circle key={h.id} center={h.center} radius={h.radiusM} pathOptions={{ color: '#F59E0B', weight: 1, dashArray: '2 4', fillOpacity: 0.1 }}>
          <Tooltip sticky>{h.label}</Tooltip></Circle>))}
    </>
  );
}
const StaticOverlays = memo(Overlays);
export const DemoOverlays = StaticOverlays;

export function MissionMap() {
  const { polygon, draft, waypoints, selectedId, checks, tool } = useMissionStore();
  const geofences = useOperationsStore((s) => s.geofences);
  const geofenceError = useOperationsStore((s) => s.geofenceError);
  const [tileErr, setTileErr] = useState(false);
  const failed = useMemo(() => new Set((checks ?? []).filter((c) => c.status === 'failed').flatMap((c) => c.waypointIds)), [checks]);
  const route = waypoints.map((w) => [w.lat, w.lng] as [number, number]);
  const routeAnalysis = analyzeRouteGeofences(waypoints, geofences, !!geofenceError);
  const tileHandlers = { tileerror: () => setTileErr(true), tileload: () => setTileErr(false) };
  return (
    <div className={`mapwrap tool-${tool}`}>
      <MapContainer center={[DEMO_CENTER.lat, DEMO_CENTER.lng]} zoom={15} scrollWheelZoom doubleClickZoom={tool === 'select'}>
        <LayersControl position="topright">
          {MAP_PROVIDERS.map((provider) => <LayersControl.BaseLayer key={provider.id} checked={provider.id === DEFAULT_MAP_PROVIDER} name={provider.name}>
            <TileLayer attribution={provider.attribution} url={provider.url} maxZoom={provider.maxZoom} eventHandlers={tileHandlers} />
          </LayersControl.BaseLayer>)}
        </LayersControl>
        <Clicks />
        <MapUtilities />
        <BackendGeofences />
        <StaticOverlays />
        {polygon.length >= 3 ? <Polygon positions={polygon} pathOptions={{ color: '#22D3EE', weight: 2, fillOpacity: 0.08 }}><Tooltip sticky>Survey polygon · {polygon.length} vertices</Tooltip></Polygon> : null}
        {draft.length ? <Polyline positions={draft} pathOptions={{ color: '#22D3EE', dashArray: '4 4' }} /> : null}
        {draft.map((p, i) => <CircleMarker key={i} center={p} radius={4} pathOptions={{ color: '#22D3EE' }} />)}
        {waypoints.slice(1).map((w, i) => {
          const findings = routeAnalysis.findings.filter((finding) => finding.segment === i + 1);
          const color = failed.has(w.id) || failed.has(waypoints[i].id) || findings.some((finding) => finding.type !== 'authorized-boundary')
            ? '#F43F5E' : findings.length ? '#F59E0B' : '#22D3EE';
          return <Polyline key={w.id} positions={[route[i], route[i + 1]]} pathOptions={{ color, weight: 3 }} />;
        })}
        {waypoints.map((w, i) => (
          <Marker key={w.id} position={[w.lat, w.lng]} draggable={tool === 'select'}
            icon={icon(i + 1, `${w.id === selectedId ? 'sel' : ''} ${failed.has(w.id) ? 'bad' : ''}`)}
            eventHandlers={{
              click: () => useMissionStore.getState().select(w.id),
              dragend: (e) => { const ll = (e.target as L.Marker).getLatLng(); useMissionStore.getState().moveWaypoint(w.id, { lat: ll.lat, lng: ll.lng }); },
            }} />))}
      </MapContainer>
      <div className="map-badge">SCHEMATIC DEMO · NOT FOR NAVIGATION</div>
      {tileErr ? <div className="map-warn" role="status">Some map tiles failed to load (offline or blocked). Planning tools still work.</div> : null}
    </div>
  );
}
