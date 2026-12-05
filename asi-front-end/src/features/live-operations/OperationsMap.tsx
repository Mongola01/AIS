import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { Circle, CircleMarker, LayersControl, MapContainer, Marker, Polygon, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';
import { MAP_PROVIDERS, DEFAULT_MAP_PROVIDER } from '../../services/mapProviders';
import type { AircraftResponse, GeofenceResponse, MissionResponse } from '../../services/api';
import type { CameraDetection, LatLng, RFDetection, TelemetryRecord } from '../../types';
import { toRuns } from './offlineSync';
import { MapUtilities } from '../mission-planning/MapUtilities';
import { analyzeRouteGeofences } from '../mission-planning/geofenceAnalysis';
import { aircraftStatus, ago, type LinkStatus } from '../../utils/status';

/** Marker colour AND glyph change with status: hollow triangle = not current, so state never relies on colour alone. */
function aircraftIcon(heading: number, selected: boolean, status: LinkStatus) {
  const current = status === 'connected' || status === 'degraded';
  const color = !current ? '#586577' : status === 'degraded' ? '#a86400' : selected ? '#1c5bb8' : '#17703f';
  return L.divIcon({
    className: `ops-aircraft-icon${selected ? ' selected' : ''}`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
    html: `<span style="transform:rotate(${Math.round(heading)}deg);color:${color}">${current ? '▲' : '△'}</span>`,
  });
}

function CenterSelected({ aircraft, request }: { aircraft?: AircraftResponse; request: number }) {
  const map = useMap();
  const centered = useRef<{ id: string | null; hasFix: boolean }>({ id: null, hasFix: false });
  const previousRequest = useRef(request);
  useEffect(() => {
    const requested = request !== previousRequest.current;
    previousRequest.current = request;
    if (aircraft?.id !== centered.current.id) centered.current = { id: aircraft?.id ?? null, hasFix: false };
    if (aircraft?.id && (!centered.current.hasFix || requested) && aircraft.latitude != null && aircraft.longitude != null) {
      map.setView([aircraft.latitude, aircraft.longitude], Math.max(map.getZoom(), 14));
      centered.current.hasFix = true;
    }
  }, [aircraft?.id, aircraft?.latitude, aircraft?.longitude, map, request]);
  return null;
}

function FitMission({ points, request }: { points: [number, number][]; request: number }) {
  const map = useMap();
  useEffect(() => {
    if (points.length > 1) map.fitBounds(L.latLngBounds(points), { padding: [40, 40] });
  }, [map, points, request]);
  return null;
}

function FocusLocation({ focusPoint }: { focusPoint: { location: LatLng; nonce: number } | null }) {
  const map = useMap();
  useEffect(() => {
    if (focusPoint) map.flyTo([focusPoint.location.lat, focusPoint.location.lng], Math.max(map.getZoom(), 15), { duration: 0.4 });
  }, [focusPoint, map]);
  return null;
}

interface OperationsMapProps {
  aircraft: AircraftResponse[];
  selectedAircraftId: string | null;
  onSelectAircraft: (id: string) => void;
  mission?: MissionResponse;
  telemetry: TelemetryRecord[];
  rf: RFDetection[];
  camera: CameraDetection[];
  geofences: GeofenceResponse[];
  geofenceError: string | null;
  focusPoint: { location: LatLng; nonce: number } | null;
}

export function OperationsMap({ aircraft, selectedAircraftId, onSelectAircraft, mission, telemetry, rf, camera, geofences, geofenceError, focusPoint }: OperationsMapProps) {
  const [tileErr, setTileErr] = useState(false);
  const [showAircraft, setShowAircraft] = useState(true);
  const [showWaypoints, setShowWaypoints] = useState(true);
  const [showGeofences, setShowGeofences] = useState(true);
  const [showTracks, setShowTracks] = useState(true);
  const [showDetections, setShowDetections] = useState(true);
  const [centerRequest, setCenterRequest] = useState(0);
  const [missionFitRequest, setMissionFitRequest] = useState(0);
  const [fleetFitRequest, setFleetFitRequest] = useState(0);
  const selectedAircraft = aircraft.find((item) => item.id === selectedAircraftId);
  const actualRuns = useMemo(() => toRuns(telemetry), [telemetry]);
  const planned = useMemo(() => mission?.waypoints.map((point) => [point.lat, point.lng] as [number, number]) ?? [], [mission?.waypoints]);
  const missionBounds = useMemo(() => mission?.polygon.map((point) => [point.lat, point.lng] as [number, number]) ?? planned, [mission?.polygon, planned]);
  const routeAnalysis = analyzeRouteGeofences(mission?.waypoints ?? [], geofences, !!geofenceError);
  const bounds = useMemo(() => aircraft.flatMap((item) => item.latitude != null && item.longitude != null ? [[item.latitude, item.longitude] as [number, number]] : []), [aircraft]);
  const hasSelectedFix = selectedAircraft?.latitude != null && selectedAircraft.longitude != null;

  return (
    <div className="mapwrap ops-map">
      <MapContainer center={[0, 0]} zoom={2} scrollWheelZoom>
        <LayersControl position="topright">
          {MAP_PROVIDERS.map((provider) => <LayersControl.BaseLayer key={provider.id} checked={provider.id === DEFAULT_MAP_PROVIDER} name={provider.name}>
            <TileLayer attribution={provider.attribution} url={provider.url} maxZoom={provider.maxZoom} eventHandlers={{ tileerror: () => setTileErr(true), tileload: () => setTileErr(false) }} />
          </LayersControl.BaseLayer>)}
        </LayersControl>
        <MapUtilities />
        <FocusLocation focusPoint={focusPoint} />
        <CenterSelected aircraft={selectedAircraft} request={centerRequest} />
        {!hasSelectedFix && missionBounds.length > 1 ? <FitMission points={missionBounds} request={missionFitRequest} /> : null}
        {showGeofences && geofences.map((zone) => {
          const restricted = zone.type === 'restricted';
          const style = {
            color: restricted ? '#c4314b' : '#1f8a4c',
            weight: zone.authoritative ? 2 : 1,
            dashArray: zone.authoritative ? undefined : '6 5',
            fillOpacity: 0.1,
          };
          const label = `${zone.name} · ${zone.type.toUpperCase()} · ${zone.authoritative ? 'AUTHORITATIVE' : 'NON-AUTHORITATIVE'} · ${zone.sourceAuthority} ${zone.sourceVersion}`;
          if (zone.shape === 'circle' && zone.center && zone.radiusM != null) {
            return <Circle key={zone.id} center={zone.center} radius={zone.radiusM} pathOptions={style}><Tooltip sticky>{label}</Tooltip></Circle>;
          }
          if (zone.shape === 'polygon' && zone.points?.length) {
            return <Polygon key={zone.id} positions={zone.points} pathOptions={style}><Tooltip sticky>{label}</Tooltip></Polygon>;
          }
          return null;
        })}
        {showWaypoints && mission?.polygon.length ? <Polygon positions={mission.polygon} pathOptions={{ color: '#1c5bb8', weight: 1.5, dashArray: '4 6', fillOpacity: 0.04 }}>
          <Tooltip>Mission boundary · backend submitted plan</Tooltip>
        </Polygon> : null}
        {showWaypoints && planned.slice(1).map((point, index) => {
          const findings = routeAnalysis.findings.filter((finding) => finding.segment === index + 1);
          const color = findings.some((finding) => finding.type !== 'authorized-boundary') ? '#c4314b' : findings.length ? '#a86400' : '#586577';
          return <Polyline key={`planned-${index}`} positions={[planned[index], point]} pathOptions={{ color, weight: 3, dashArray: '3 7' }} />;
        })}
        {showWaypoints && mission?.waypoints.map((point, index) => <Circle key={point.id} center={[point.lat, point.lng]} radius={12}
          pathOptions={{ color: '#1c5bb8', fillColor: '#ffffff', fillOpacity: 1, weight: 2 }}>
          <Tooltip>Waypoint {index + 1} · {point.altitude} m</Tooltip>
        </Circle>)}
        {showTracks && actualRuns.map((run, index) => <Polyline key={`${run.source}-${index}`} positions={run.pts}
          pathOptions={run.source === 'recovered'
            ? { color: '#d08a00', weight: 3, dashArray: '6 6' }
            : run.source === 'historical' ? { color: '#586577', weight: 2 } : { color: '#1c8fd6', weight: 4 }} />)}
        {showDetections && rf.map((detection) => <CircleMarker key={`rf-${detection.id}`} center={[detection.lat, detection.lng]} radius={7}
          pathOptions={{ color: '#7a4a00', fillColor: '#e0a526', fillOpacity: 0.8, weight: 1.5 }}>
          <Tooltip>RF · {detection.freqMHz} MHz · {detection.dbm} dBm · {detection.status === 'reviewed' ? 'reviewed' : 'unverified'}</Tooltip>
        </CircleMarker>)}
        {showDetections && camera.map((detection) => <CircleMarker key={`camera-${detection.id}`} center={[detection.lat, detection.lng]} radius={7}
          pathOptions={{ color: '#4b2a75', fillColor: '#9b6fd0', fillOpacity: 0.85, weight: 1.5 }}>
          <Tooltip>Camera · {detection.label} · model confidence {Math.round(detection.confidence * 100)}% · unverified</Tooltip>
        </CircleMarker>)}
        {showAircraft && aircraft.map((item) => {
          if (item.latitude == null || item.longitude == null) return null;
          const status = aircraftStatus(item);
          const current = status.status === 'connected' || status.status === 'degraded';
          return <Marker key={item.id} position={[item.latitude, item.longitude]}
            icon={aircraftIcon(item.headingDeg ?? 0, item.id === selectedAircraftId, status.status)}
            eventHandlers={{ click: () => onSelectAircraft(item.id) }} title={`${item.id}: ${status.label}`} alt={`${item.id}: ${status.label}`}>
            <Tooltip permanent direction="right">{item.id} · {status.label}{current ? '' : ` · last position ${ago(item.lastTelemetryAt)}`}</Tooltip>
          </Marker>;
        })}
        {bounds.length > 0 && !hasSelectedFix && missionBounds.length <= 1 ? <FitFleet points={bounds} request={fleetFitRequest} /> : null}
      </MapContainer>
      <div className="ops-layer-tools" role="group" aria-label="Map overlays">
        <button aria-pressed={showAircraft} onClick={() => setShowAircraft(!showAircraft)}>Aircraft</button>
        <button aria-pressed={showWaypoints} onClick={() => setShowWaypoints(!showWaypoints)}>Planned route</button>
        <button aria-pressed={showGeofences} onClick={() => setShowGeofences(!showGeofences)}>Geofences</button>
        <button aria-pressed={showTracks} onClick={() => setShowTracks(!showTracks)}>Flight paths</button>
        <button aria-pressed={showDetections} onClick={() => setShowDetections(!showDetections)}>Detections</button>
        <button onClick={() => setCenterRequest((n) => n + 1)} disabled={!hasSelectedFix}>Center selected</button>
        <button onClick={() => setMissionFitRequest((n) => n + 1)} disabled={missionBounds.length < 2}>Fit mission</button>
        <button onClick={() => setFleetFitRequest((n) => n + 1)} disabled={!bounds.length}>Fit aircraft</button>
      </div>
      <div className="ops-map-legend" role="group" aria-label="Map legend">
        <span><b aria-hidden style={{ color: '#17703f' }}>▲</b> Current</span>
        <span><b aria-hidden style={{ color: '#586577' }}>△</b> Stale / last known</span>
        <span><i className="legend-live" /> Live track</span>
        <span><i className="legend-recovered" /> Recovered after outage</span>
        <span><i className="legend-plan" /> Planned route</span>
        <span><i className="legend-zone" /> Authoritative zone</span>
        <span><i className="legend-zone legend-unverified" /> Non-authoritative zone</span>
        <span><i className="legend-zone legend-restricted" /> Restricted zone</span>
      </div>
      {tileErr ? <div className="map-warn" role="status">Some map tiles failed to load. Aircraft tracking remains available.</div> : null}
      <div className="map-badge">Backend data · Not for navigation</div>
    </div>
  );
}

function FitFleet({ points, request }: { points: [number, number][]; request: number }) {
  const map = useMap();
  const fitted = useRef(false);
  const previousRequest = useRef(request);
  useEffect(() => {
    const requested = request !== previousRequest.current;
    previousRequest.current = request;
    if (!points.length || (fitted.current && !requested)) return;
    if (points.length > 1) map.fitBounds(L.latLngBounds(points), { padding: [40, 40] });
    else if (points.length === 1) map.setView(points[0], Math.max(map.getZoom(), 14));
    fitted.current = true;
  }, [map, points, request]);
  return null;
}
