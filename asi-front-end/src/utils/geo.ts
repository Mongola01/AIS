import type { Geofence, LatLng } from '../types';

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;
export interface XY { x: number; y: number }

export function isValidLatLng(p: unknown): p is LatLng {
  if (typeof p !== 'object' || p === null) return false;
  const { lat, lng } = p as Record<string, unknown>;
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
export function toLocal(p: LatLng, o: LatLng): XY {
  return { x: rad(p.lng - o.lng) * R * Math.cos(rad(o.lat)), y: rad(p.lat - o.lat) * R };
}
export function fromLocal(q: XY, o: LatLng): LatLng {
  return {
    lat: o.lat + (q.y / R) * (180 / Math.PI),
    lng: o.lng + (q.x / (R * Math.cos(rad(o.lat)))) * (180 / Math.PI),
  };
}
export function centroid(pts: LatLng[]): LatLng {
  const n = pts.length || 1;
  return { lat: pts.reduce((s, p) => s + p.lat, 0) / n, lng: pts.reduce((s, p) => s + p.lng, 0) / n };
}
export function pointInPolygon(p: LatLng, poly: LatLng[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.lat > p.lat) !== (b.lat > p.lat) &&
        p.lng < ((b.lng - a.lng) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lng) inside = !inside;
  }
  return inside;
}
export function pathLength(pts: LatLng[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1], pts[i]);
  return d;
}
/** Spherical polygon area approximation; suitable for planning context, not authoritative survey coverage. */
export function polygonAreaM2(points: LatLng[]): number {
  if (points.length < 3 || points.some((point) => !isValidLatLng(point))) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const current = points[i], next = points[(i + 1) % points.length];
    sum += rad(next.lng - current.lng) * (2 + Math.sin(rad(current.lat)) + Math.sin(rad(next.lat)));
  }
  return Math.abs(sum * R * R / 2);
}
export function samplePath(a: LatLng, b: LatLng, stepM: number): LatLng[] {
  const len = haversine(a, b);
  const n = Math.max(1, Math.ceil(len / stepM));
  return Array.from({ length: n + 1 }, (_, i) => ({
    lat: a.lat + ((b.lat - a.lat) * i) / n, lng: a.lng + ((b.lng - a.lng) * i) / n,
  }));
}
export function insideGeofence(p: LatLng, g: Geofence): boolean {
  if (g.shape === 'circle' && g.center && g.radiusM !== undefined) return haversine(p, g.center) <= g.radiusM;
  return pointInPolygon(p, g.points);
}
