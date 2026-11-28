import type { LatLng, MissionDraft, MissionParams, Waypoint } from '../../types';
import { isValidLatLng } from '../../utils/geo';

export const DRAFT_VERSION = 1;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length < 64;

function parseWaypoint(v: unknown): Waypoint | null {
  if (typeof v !== 'object' || v === null) return null;
  const w = v as Record<string, unknown>;
  if (!str(w.id) || !isValidLatLng(w) || ![w.altitude, w.speed, w.loiter, w.rfStartMHz, w.rfEndMHz].every(num)) return null;
  return { id: w.id, lat: w.lat as number, lng: w.lng as number, altitude: w.altitude as number, speed: w.speed as number,
    loiter: w.loiter as number, rfStartMHz: w.rfStartMHz as number, rfEndMHz: w.rfEndMHz as number };
}
function parseParams(v: unknown): MissionParams | null {
  if (typeof v !== 'object' || v === null) return null;
  const p = v as Record<string, unknown>;
  if (![p.spacing, p.altitude, p.speed, p.loiter, p.rfStartMHz, p.rfEndMHz].every(num)) return null;
  return { spacing: p.spacing as number, altitude: p.altitude as number, speed: p.speed as number,
    loiter: p.loiter as number, rfStartMHz: p.rfStartMHz as number, rfEndMHz: p.rfEndMHz as number };
}
/** Treats persisted data as untrusted: returns null unless fully valid and version-compatible. */
export function parseDraft(raw: unknown): MissionDraft | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== DRAFT_VERSION || !Array.isArray(r.polygon) || !Array.isArray(r.waypoints)) return null;
  if (r.polygon.length > 500 || r.waypoints.length > 5000 || !r.polygon.every(isValidLatLng)) return null;
  const waypoints = r.waypoints.map(parseWaypoint);
  const params = parseParams(r.params);
  if (!params || waypoints.some((w) => w === null)) return null;
  return { polygon: (r.polygon as LatLng[]).map((p) => ({ lat: p.lat, lng: p.lng })), waypoints: waypoints as Waypoint[], params };
}
