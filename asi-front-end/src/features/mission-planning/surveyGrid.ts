import type { Hotspot, LatLng } from '../../types';
import { centroid, fromLocal, isValidLatLng, toLocal, type XY } from '../../utils/geo';

export interface GridOptions { spacingM: number; coarseStepM?: number; fineStepM?: number; hotspots?: Hotspot[] }

/** Boustrophedon (lawnmower) route fully inside `polygon`; denser waypoints inside hotspots. Runs in the browser only. */
export function generateSurveyGrid(polygon: LatLng[], o: GridOptions): LatLng[] {
  if (polygon.length < 3 || !polygon.every(isValidLatLng)) throw new RangeError('Polygon needs at least 3 valid vertices.');
  const s = o.spacingM;
  if (!Number.isFinite(s) || s < 5 || s > 500) throw new RangeError('Grid spacing must be between 5 m and 500 m.');
  const coarse = o.coarseStepM ?? 120, fine = o.fineStepM ?? 30;
  const origin = centroid(polygon);
  const pts = polygon.map((p) => toLocal(p, origin));
  const hs = (o.hotspots ?? []).map((h) => ({ c: toLocal(h.center, origin), r: h.radiusM }));
  const hot = (q: XY) => hs.some((h) => Math.hypot(q.x - h.c.x, q.y - h.c.y) <= h.r);
  const ys = pts.map((p) => p.y);
  const out: LatLng[] = [];
  let row = 0;
  for (let y = Math.min(...ys) + s / 2; y < Math.max(...ys); y += s, row++) {
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
    xs.sort((m, n) => m - n);
    const segs: [number, number][] = [];
    for (let i = 0; i + 1 < xs.length; i += 2) {
      let x1 = xs[i], x2 = xs[i + 1];
      if (x2 - x1 > 2) { x1 += 1; x2 -= 1; } // keep strictly inside the boundary
      segs.push([x1, x2]);
    }
    const ltr = row % 2 === 0;
    for (const [x1, x2] of ltr ? segs : [...segs].reverse()) {
      const a: XY = { x: ltr ? x1 : x2, y }, b: XY = { x: ltr ? x2 : x1, y };
      const len = Math.abs(b.x - a.x);
      const line: XY[] = [a];
      let last = 0;
      for (let d = fine; d < len; d += fine) {
        const q = { x: a.x + ((b.x - a.x) * d) / len, y };
        if (hot(q) || d - last >= coarse) { line.push(q); last = d; }
      }
      if (len > 0) line.push(b);
      out.push(...line.map((q) => fromLocal(q, origin)));
    }
  }
  return out;
}
