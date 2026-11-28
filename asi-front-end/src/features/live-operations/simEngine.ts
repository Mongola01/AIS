import type { LatLng } from '../../types';
import { haversine } from '../../utils/geo';

export type SimStatus = 'idle' | 'inflight' | 'loitering' | 'rtl' | 'aborted' | 'completed';
export interface RoutePoint extends LatLng { alt: number; speed: number }
export interface SimState {
  status: SimStatus; t: number; elapsedS: number; route: RoutePoint[]; target: number; wpReached: number;
  pos: LatLng; heading: number; speed: number; alt: number; battery: number; launch: LatLng;
}
export interface SimEvent { level: 'info' | 'ok' | 'warn' | 'crit'; text: string }

export const ENDURANCE_S = 22 * 60; // matches the demo endurance model in validation.ts
export const AUTO_RTL_RESERVE = 25;
export const isTerminal = (s: SimStatus) => s === 'aborted' || s === 'completed';

export const initSim = (route: RoutePoint[], t0: number): SimState => ({
  status: 'idle', t: t0, elapsedS: 0, route, target: 1, wpReached: 0, pos: { lat: route[0].lat, lng: route[0].lng },
  heading: 0, speed: 0, alt: 0, battery: 96, launch: { lat: route[0].lat, lng: route[0].lng },
});
export const startSim = (s: SimState): SimState => ({ ...s, status: 'inflight', wpReached: 1, alt: s.route[0].alt, speed: s.route[0].speed });

const bearing = (a: LatLng, b: LatLng) =>
  ((Math.atan2((b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180), b.lat - a.lat) * 180) / Math.PI + 360) % 360;
const lerp = (a: LatLng, b: LatLng, f: number): LatLng => ({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });

/** Pure simulation step. dtS = simulated seconds. Never mutates its input. */
export function advance(prev: SimState, dtS: number): { sim: SimState; events: SimEvent[] } {
  const events: SimEvent[] = [];
  if (prev.status === 'idle' || isTerminal(prev.status) || !(dtS > 0)) return { sim: prev, events };
  const s: SimState = { ...prev, t: prev.t + dtS * 1000, elapsedS: prev.elapsedS + dtS };
  const drain = (100 / ENDURANCE_S) * dtS;
  s.battery = Math.max(0, prev.battery - (s.status === 'loitering' ? drain * 0.6 : drain));

  if (s.status === 'loitering') { s.speed = 0; return { sim: s, events }; }
  if (s.status === 'inflight' && s.battery <= AUTO_RTL_RESERVE) {
    s.status = 'rtl'; events.push({ level: 'crit', text: 'Battery reserve reached. Automatic return-to-launch (simulated).' });
  }
  const last = s.route.length;
  let rem = (s.status === 'rtl' ? s.route[Math.max(0, s.target - 1)].speed : s.route[Math.min(s.target, last - 1)].speed) * dtS;
  let pos = s.pos;
  while (rem > 0) {
    const dest: LatLng = s.status === 'rtl' ? s.launch : s.route[s.target];
    const d = haversine(pos, dest);
    if (d > 0.01) s.heading = bearing(pos, dest);
    if (rem < d) { pos = lerp(pos, dest, rem / d); rem = 0; break; }
    pos = dest; rem -= d;
    if (s.status === 'rtl') { s.status = 'completed'; events.push({ level: 'ok', text: 'Aircraft returned to launch point (simulated).' }); break; }
    s.target += 1; s.wpReached += 1;
    s.alt = s.route[Math.min(s.target, last - 1)].alt;
    if (s.target >= last) { s.status = 'completed'; events.push({ level: 'ok', text: 'Route complete. Simulated aircraft landed.' }); break; }
    if (s.wpReached % 10 === 0) events.push({ level: 'info', text: `Waypoint ${s.wpReached} of ${last} reached.` });
  }
  s.pos = pos;
  if (isTerminal(s.status)) s.speed = 0; else s.speed = s.route[Math.min(s.target, last - 1)].speed;
  return { sim: s, events };
}

export function applyCommand(s: SimState, cmd: 'loiter' | 'rtl' | 'abort'): { sim: SimState; error?: string; event?: SimEvent } {
  const live = s.status === 'inflight' || s.status === 'loitering' || s.status === 'rtl';
  if (!live) return { sim: s, error: 'No aircraft is currently flying in the simulation.' };
  if (cmd === 'loiter') {
    if (s.status === 'rtl') return { sim: s, error: 'Cannot loiter during return-to-launch.' };
    const to = s.status === 'inflight' ? 'loitering' : 'inflight';
    return { sim: { ...s, status: to }, event: { level: 'warn', text: to === 'loitering' ? 'Pause / Loiter commanded (simulated). Holding position.' : 'Mission resumed (simulated).' } };
  }
  if (cmd === 'rtl') return { sim: { ...s, status: 'rtl' }, event: { level: 'warn', text: 'Return to Launch commanded (simulated).' } };
  return { sim: { ...s, status: 'aborted', speed: 0 }, event: { level: 'crit', text: 'Mission ABORTED (simulated). Execution stopped.' } };
}
