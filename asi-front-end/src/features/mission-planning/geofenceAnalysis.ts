import type { GeofenceResponse } from '../../services/api';
import type { Waypoint } from '../../types';
import { haversine, insideGeofence, isValidLatLng, toLocal } from '../../utils/geo';

export interface GeofenceRouteFinding {
  key: string;
  geofenceId: string;
  name: string;
  sourceAuthority: string;
  sourceVersion: string;
  authoritative: boolean;
  type: 'restricted-intersection' | 'authorized-boundary' | 'altitude-limit';
  segment: number;
  startWaypointId: string;
  endWaypointId: string;
  startAltitudeM: number;
  endAltitudeM: number;
  maxAltitudeM: number;
  detail: string;
}

export interface GeofenceRouteAnalysis {
  status: 'known' | 'unknown' | 'incomplete';
  findings: GeofenceRouteFinding[];
  message: string;
}

function geometryValid(zone: GeofenceResponse) {
  if (zone.active === false) return true;
  if (zone.shape === 'circle') return !!zone.center && isValidLatLng(zone.center) && Number.isFinite(zone.radiusM) && (zone.radiusM ?? 0) > 0;
  return !!zone.points && zone.points.length >= 3 && zone.points.every(isValidLatLng);
}

function localSegmentDistance(point: { x: number; y: number }, start: { x: number; y: number }, end: { x: number; y: number }) {
  const dx = end.x - start.x, dy = end.y - start.y;
  const denom = dx * dx + dy * dy;
  const t = denom === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / denom));
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
}

function cross(a: { x: number; y: number }, b: { x: number; y: number }, p: { x: number; y: number }) {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function onSegment(a: { x: number; y: number }, b: { x: number; y: number }, p: { x: number; y: number }) {
  return p.x >= Math.min(a.x, b.x) - 1e-6 && p.x <= Math.max(a.x, b.x) + 1e-6
    && p.y >= Math.min(a.y, b.y) - 1e-6 && p.y <= Math.max(a.y, b.y) + 1e-6;
}

function segmentsIntersect(a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }, d: { x: number; y: number }) {
  const abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
  if (((abC > 0 && abD < 0) || (abC < 0 && abD > 0)) && ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0))) return true;
  return (Math.abs(abC) < 1e-6 && onSegment(a, b, c)) || (Math.abs(abD) < 1e-6 && onSegment(a, b, d))
    || (Math.abs(cdA) < 1e-6 && onSegment(c, d, a)) || (Math.abs(cdB) < 1e-6 && onSegment(c, d, b));
}

export function segmentIntersectsGeofence(start: Waypoint, end: Waypoint, zone: GeofenceResponse): boolean {
  if (!geometryValid(zone) || zone.active === false) return false;
  const startPoint = { lat: start.lat, lng: start.lng }, endPoint = { lat: end.lat, lng: end.lng };
  if (insideGeofence(startPoint, { ...zone, points: zone.points ?? [] }) || insideGeofence(endPoint, { ...zone, points: zone.points ?? [] })) return true;
  if (zone.shape === 'circle' && zone.center && zone.radiusM != null) {
    const origin = startPoint;
    const a = toLocal(startPoint, origin), b = toLocal(endPoint, origin), center = toLocal(zone.center, origin);
    return localSegmentDistance(center, a, b) <= zone.radiusM;
  }
  if (zone.shape !== 'polygon' || !zone.points) return false;
  const origin = startPoint;
  const a = toLocal(startPoint, origin), b = toLocal(endPoint, origin);
  const ring = zone.points.map((point) => toLocal(point, origin));
  return ring.some((point, index) => segmentsIntersect(a, b, point, ring[(index + 1) % ring.length]));
}

function crossesGeofenceBoundary(start: Waypoint, end: Waypoint, zone: GeofenceResponse) {
  if (!geometryValid(zone) || zone.active === false) return false;
  const startPoint = { lat: start.lat, lng: start.lng }, endPoint = { lat: end.lat, lng: end.lng };
  if (zone.shape === 'circle' && zone.center && zone.radiusM != null) {
    const a = toLocal(startPoint, startPoint), b = toLocal(endPoint, startPoint), center = toLocal(zone.center, startPoint);
    const startInside = haversine(startPoint, zone.center) <= zone.radiusM;
    const endInside = haversine(endPoint, zone.center) <= zone.radiusM;
    return startInside !== endInside || (!startInside && !endInside && localSegmentDistance(center, a, b) <= zone.radiusM);
  }
  if (!zone.points) return false;
  const a = toLocal(startPoint, startPoint), b = toLocal(endPoint, startPoint);
  const ring = zone.points.map((point) => toLocal(point, startPoint));
  return ring.some((point, index) => segmentsIntersect(a, b, point, ring[(index + 1) % ring.length]));
}

function altitudeExceedsInside(start: Waypoint, end: Waypoint, zone: GeofenceResponse) {
  if (zone.type !== 'authorized') return false;
  const distance = haversine(start, end);
  const steps = Math.max(1, Math.min(2000, Math.ceil(distance / 50)));
  for (let index = 0; index <= steps; index++) {
    const ratio = index / steps;
    const point = { lat: start.lat + (end.lat - start.lat) * ratio, lng: start.lng + (end.lng - start.lng) * ratio };
    const altitude = start.altitude + (end.altitude - start.altitude) * ratio;
    if (altitude > zone.maxAltM && insideGeofence(point, { ...zone, points: zone.points ?? [] })) return true;
  }
  return false;
}

export function analyzeRouteGeofences(waypoints: Waypoint[], geofences: GeofenceResponse[] | null, loadError = false): GeofenceRouteAnalysis {
  if (loadError || geofences === null) return { status: 'unknown', findings: [], message: 'Backend geofence data is unavailable. Airspace status is unknown; missing data does not mean clear airspace.' };
  if (waypoints.some((point) => !isValidLatLng(point))) return { status: 'incomplete', findings: [], message: 'Route coordinates are incomplete or invalid; boundary analysis is unavailable.' };
  // Reference zones (administrative boundaries) are map context only and never take part in airspace analysis.
  const active = geofences.filter((zone) => zone.active !== false && zone.type !== 'reference');
  if (!active.length) return { status: 'unknown', findings: [], message: 'No active backend geofences are available. Airspace status is unknown; missing data does not mean clear airspace.' };
  const invalid = active.filter((zone) => !geometryValid(zone));
  const complete = active.filter(geometryValid);
  const findings: GeofenceRouteFinding[] = [];
  for (let segment = 1; segment < waypoints.length; segment++) {
    const start = waypoints[segment - 1], end = waypoints[segment];
    for (const zone of complete) {
      const intersects = segmentIntersectsGeofence(start, end, zone);
      if (zone.type === 'restricted') {
        if (!intersects) continue;
        findings.push({ key: `${zone.id}:${segment}:restricted`, geofenceId: zone.id, name: zone.name, sourceAuthority: zone.sourceAuthority,
          sourceVersion: zone.sourceVersion, authoritative: zone.authoritative, type: 'restricted-intersection', segment,
          startWaypointId: start.id, endWaypointId: end.id, startAltitudeM: start.altitude, endAltitudeM: end.altitude, maxAltitudeM: zone.maxAltM,
          detail: 'Route segment intersects a restricted boundary. Current backend validation applies restricted geometry without an altitude exception.' });
      } else {
        if (crossesGeofenceBoundary(start, end, zone)) findings.push({ key: `${zone.id}:${segment}:authorized`, geofenceId: zone.id, name: zone.name, sourceAuthority: zone.sourceAuthority,
          sourceVersion: zone.sourceVersion, authoritative: zone.authoritative, type: 'authorized-boundary', segment,
          startWaypointId: start.id, endWaypointId: end.id, startAltitudeM: start.altitude, endAltitudeM: end.altitude, maxAltitudeM: zone.maxAltM,
          detail: 'Route segment crosses or touches this authorized boundary. Coverage by other zones is not inferred.' });
      }
      if (intersects && altitudeExceedsInside(start, end, zone)) {
        findings.push({ key: `${zone.id}:${segment}:altitude`, geofenceId: zone.id, name: zone.name, sourceAuthority: zone.sourceAuthority,
          sourceVersion: zone.sourceVersion, authoritative: zone.authoritative, type: 'altitude-limit', segment,
          startWaypointId: start.id, endWaypointId: end.id, startAltitudeM: start.altitude, endAltitudeM: end.altitude, maxAltitudeM: zone.maxAltM,
          detail: `Planned altitude exceeds this authorized boundary's ${zone.maxAltM} m maximum where the route is inside it.` });
      }
    }
  }
  const hasAuthoritative = complete.some((zone) => zone.authoritative);
  const hasAuthoritativeAuthorization = complete.some((zone) => zone.authoritative && zone.type === 'authorized');
  const incomplete = invalid.length > 0 || !hasAuthoritative || !hasAuthoritativeAuthorization;
  return { status: incomplete ? 'incomplete' : 'known', findings,
    message: incomplete
      ? 'Geofence coverage is incomplete or non-authoritative. This advisory analysis cannot establish that airspace is clear; backend mission validation remains authoritative.'
      : 'Showing active backend boundaries only. This advisory analysis does not approve a flight; backend mission validation remains authoritative.' };
}
