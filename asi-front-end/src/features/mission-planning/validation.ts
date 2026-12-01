import type { Geofence, LatLng, MissionParams, ValidationCheck, Waypoint } from '../../types';
import { insideGeofence, isValidLatLng, pathLength, samplePath } from '../../utils/geo';

export const ALTITUDE_CEILING_M = 120;
export const RTL_RESERVE_PCT = 25;
export const ENDURANCE_MIN = 22; // demo endurance model, not a real aircraft spec
export const RF_MIN_MHZ = 100;
export const RF_MAX_MHZ = 6000;

export interface MissionEstimate { distanceM: number; durationS: number | null; batteryPct: number | null; reservePct: number | null }

export function estimateMission(wps: Waypoint[]): MissionEstimate {
  const route = wps.map((w) => ({ lat: w.lat, lng: w.lng }));
  const distanceM = pathLength(route);
  if (wps.length < 2 || wps.some((w) => !Number.isFinite(w.speed) || w.speed <= 0 || !Number.isFinite(w.loiter) || w.loiter < 0)) {
    return { distanceM, durationS: null, batteryPct: null, reservePct: null };
  }
  let durationS = wps.reduce((s, w) => s + w.loiter, 0);
  for (let i = 1; i < wps.length; i++) durationS += pathLength([route[i - 1], route[i]]) / wps[i - 1].speed;
  const batteryPct = (durationS / 60 / ENDURANCE_MIN) * 100;
  return { distanceM, durationS, batteryPct, reservePct: 100 - batteryPct };
}
const validLL = (lat: number, lng: number): boolean => isValidLatLng({ lat, lng });
export const wpLabel = (wps: Waypoint[], id: string) => `WP${wps.findIndex((w) => w.id === id) + 1}`;
const names = (wps: Waypoint[], ids: string[]) => ids.map((i) => wpLabel(wps, i)).join(', ');

export interface ValidationInput { polygon: LatLng[]; waypoints: Waypoint[]; geofences: Geofence[]; params: MissionParams }

/** Browser-side advisory checks only. This is NOT official flight authorization. */
export function validateMission(inp: ValidationInput): ValidationCheck[] {
  const { polygon, waypoints: wps, geofences } = inp;
  const checks: ValidationCheck[] = [];
  const add = (id: string, label: string, status: ValidationCheck['status'], detail: string, ids: string[] = []) =>
    checks.push({ id, label, status, detail, waypointIds: ids });

  const badCoord = wps.filter((w) => !validLL(w.lat, w.lng)).map((w) => w.id);
  add('coords', 'Valid waypoint coordinates', badCoord.length ? 'failed' : 'passed',
    badCoord.length ? `Invalid WGS 84 coordinates at ${names(wps, badCoord)}.` : `${wps.length} valid WGS 84 coordinates.`, badCoord);

  const missing: string[] = [];
  if (polygon.length < 3) missing.push('survey polygon (3+ vertices)');
  if (wps.length < 2) missing.push('route with 2+ waypoints');
  const badRf = wps.filter((w) => !(w.rfStartMHz >= RF_MIN_MHZ && w.rfEndMHz <= RF_MAX_MHZ && w.rfStartMHz < w.rfEndMHz)).map((w) => w.id);
  if (badRf.length) missing.push(`RF range 100-6000 MHz at ${names(wps, badRf)}`);
  add('config', 'Mission configuration complete', missing.length ? 'failed' : 'passed',
    missing.length ? `Missing or invalid: ${missing.join('; ')}.` : 'Polygon, route and RF configuration present.', badRf);

  const auth = geofences.filter((g) => g.type === 'authorized');
  const outside = wps.filter((w) => validLL(w.lat, w.lng) && auth.length > 0 && !auth.some((g) => insideGeofence(w, g))).map((w) => w.id);
  add('geofence', 'Geofence compliance', outside.length ? 'failed' : 'passed',
    outside.length ? `${names(wps, outside)} outside the authorized demo boundary.` : 'All route points inside the authorized demo area.', outside);

  const restricted = geofences.filter((g) => g.type === 'restricted');
  const hit = new Set<string>();
  const hitZones = new Set<string>();
  wps.forEach((w, i) => {
    const pts = i === 0 ? [w] : samplePath(wps[i - 1], w, 10);
    for (const g of restricted) {
      if (pts.some((p) => insideGeofence(p, g))) { hit.add(w.id); if (i > 0) hit.add(wps[i - 1].id); hitZones.add(g.name); }
    }
  });
  add('restricted', 'Restricted airspace', hit.size ? 'failed' : 'passed',
    hit.size ? `Route intersects ${[...hitZones].join(', ')} near ${names(wps, [...hit])}.` : '0 restricted-zone intersections.', [...hit]);

  const high = wps.filter((w) => w.altitude > ALTITUDE_CEILING_M || w.altitude < 10).map((w) => w.id);
  add('altitude', 'Altitude limits', high.length ? 'failed' : 'passed',
    high.length ? `${names(wps, high)} outside 10-${ALTITUDE_CEILING_M} m AGL.` : `Within the ${ALTITUDE_CEILING_M} m AGL ceiling.`, high);

  if (wps.length >= 2) {
    const e = estimateMission(wps);
    if (e.durationS === null || e.batteryPct === null || e.reservePct === null) {
      add('endurance', 'Flight duration estimate', 'warning', 'Unavailable: a valid positive planned speed and loiter value is required for every waypoint.');
      add('rtl', 'Aircraft endurance reserve', 'warning', 'Unavailable: the backend does not provide a verified aircraft endurance profile.');
      return checks;
    }
    add('endurance', 'Battery endurance', e.batteryPct > 100 ? 'failed' : e.batteryPct > 75 ? 'warning' : 'passed',
      `${e.batteryPct.toFixed(0)}% estimated consumption (demo model).`);
    add('rtl', 'Return-to-launch reserve', e.reservePct < RTL_RESERVE_PCT ? 'failed' : e.reservePct < RTL_RESERVE_PCT + 5 ? 'warning' : 'passed',
      `${Math.max(0, e.reservePct).toFixed(0)}% available / minimum ${RTL_RESERVE_PCT}%.`);
  } else {
    add('endurance', 'Battery endurance', 'failed', 'Cannot estimate without a route.');
  }
  return checks;
}
export const hasFailure = (c: ValidationCheck[]) => c.some((x) => x.status === 'failed');
