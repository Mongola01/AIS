import type { TelemetryRecord } from '../../types';
import { isValidLatLng } from '../../utils/geo';

const ok = (r: TelemetryRecord) => isValidLatLng(r) && Number.isFinite(r.t) && Number.isInteger(r.seq) && r.seq >= 0;
/** Inserts recovered records chronologically; drops duplicate sequence IDs and malformed records (untrusted input). */
export function mergeRecords(existing: TelemetryRecord[], incoming: TelemetryRecord[]):
  { merged: TelemetryRecord[]; duplicates: number; rejected: number } {
  const seen = new Set(existing.map((r) => r.seq));
  const out = [...existing];
  let duplicates = 0, rejected = 0;
  for (const r of incoming) {
    if (!ok(r)) { rejected++; continue; }
    if (seen.has(r.seq)) { duplicates++; continue; }
    seen.add(r.seq); out.push(r);
  }
  out.sort((a, b) => a.t - b.t || a.seq - b.seq);
  return { merged: out, duplicates, rejected };
}
/** Splits records into contiguous same-source runs (sharing boundary points) for drawing distinct styles. */
export function toRuns(recs: TelemetryRecord[]): { source: TelemetryRecord['source']; pts: [number, number][] }[] {
  const runs: { source: TelemetryRecord['source']; pts: [number, number][] }[] = [];
  for (const r of recs) {
    const p: [number, number] = [r.lat, r.lng];
    const cur = runs[runs.length - 1];
    if (cur && cur.source === r.source) cur.pts.push(p);
    else { if (cur) cur.pts.push(p); runs.push({ source: r.source, pts: [p] }); }
  }
  return runs.filter((r) => r.pts.length > 1);
}
