import type { AircraftResponse } from '../services/api';
import type { StreamState } from '../store/operationsStore';

/** Same threshold the backend applies to heartbeats (AircraftController: 30 s). */
export const STALE_AFTER_MS = 30_000;

export type Tone = 'ok' | 'warn' | 'crit' | 'info' | 'neutral' | 'demo';

/**
 * Operational link status shown to operators. Seven distinct states so that "no data" is never
 * confused with "lost link", and old data is never shown as live.
 */
export type LinkStatus = 'connected' | 'connecting' | 'degraded' | 'stale' | 'disconnected' | 'unavailable' | 'error';

export interface StatusView { status: LinkStatus; label: string; tone: Tone; detail: string }

export const LINK_STATUS: Record<LinkStatus, { label: string; tone: Tone }> = {
  connected: { label: 'Connected', tone: 'ok' },
  connecting: { label: 'Connecting', tone: 'info' },
  degraded: { label: 'Degraded', tone: 'warn' },
  stale: { label: 'Stale', tone: 'warn' },
  disconnected: { label: 'Disconnected', tone: 'crit' },
  unavailable: { label: 'Unavailable', tone: 'neutral' },
  error: { label: 'Error', tone: 'crit' },
};

const ageOf = (iso: string | null | undefined, now: number): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, now - t) : null;
};

/**
 * Classifies an aircraft from the backend heartbeat state (`connectionState`, `heartbeatAt`)
 * and telemetry age. The client re-ages timestamps so a list loaded minutes ago does not stay "Connected".
 */
export function aircraftStatus(aircraft: AircraftResponse, now = Date.now()): StatusView {
  const heartbeatAge = ageOf(aircraft.heartbeatAt, now);
  const telemetryAge = ageOf(aircraft.lastTelemetryAt, now);
  const telemetryFresh = telemetryAge !== null && telemetryAge <= STALE_AFTER_MS;
  const heartbeatFresh = heartbeatAge !== null && heartbeatAge <= STALE_AFTER_MS;
  const state = aircraft.connectionState ?? 'unknown';
  const view = (status: LinkStatus, detail: string): StatusView => ({ status, ...LINK_STATUS[status], detail });

  if (state === 'disconnected' && heartbeatFresh) return view('disconnected', 'The aircraft agent reports no autopilot link.');
  if (state === 'connected' && heartbeatFresh) {
    return telemetryFresh || aircraft.lastTelemetryAt === null && !aircraft.missionId
      ? view('connected', 'Heartbeat and telemetry are current.')
      : view('degraded', telemetryAge === null ? 'Heartbeat current; no telemetry received yet.' : `Heartbeat current; telemetry last received ${formatAge(telemetryAge)} ago.`);
  }
  if (heartbeatAge !== null || state === 'stale') {
    return view('stale', heartbeatAge === null ? 'Heartbeat is overdue.' : `No heartbeat for ${formatAge(heartbeatAge)}. Values shown are last known.`);
  }
  // No heartbeat ever reported: fall back to telemetry age only.
  if (telemetryFresh) return view('degraded', 'Telemetry is current, but no heartbeat status has been reported.');
  if (telemetryAge !== null) return view('stale', `No telemetry for ${formatAge(telemetryAge)}. Values shown are last known.`);
  return view('unavailable', 'This aircraft has not reported a heartbeat or telemetry.');
}

export function streamStatus(state: StreamState, hasMission: boolean, streamable = hasMission): StatusView {
  const view = (status: LinkStatus, label: string, detail: string): StatusView => ({ status, label, tone: LINK_STATUS[status].tone, detail });
  if (!hasMission) return view('unavailable', 'No mission selected', 'Select a mission with an assigned aircraft to receive live updates.');
  if (!streamable) return view('unavailable', 'Not available', 'Live updates are only available for submitted missions with an assigned aircraft. Recorded data is shown.');
  switch (state) {
    case 'live': return view('connected', 'Live', 'Receiving live updates from the backend.');
    case 'connecting': return view('connecting', 'Connecting', 'Opening the live update stream.');
    case 'reconnecting': return view('degraded', 'Reconnecting', 'Live updates were interrupted. History is reloaded automatically when the stream returns.');
    case 'authentication-error': return view('error', 'Not authorized', 'The backend refused the live stream for this mission. Sign in again or choose another mission.');
    default: return view('unavailable', 'Not streaming', 'The mission has no active live stream.');
  }
}

export function formatAge(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} days`;
}

/** Relative age with an absolute UTC fallback, e.g. "12 s ago". */
export function ago(iso: string | number | null | undefined, now = Date.now()): string {
  if (iso === null || iso === undefined) return 'Never';
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return 'Unknown';
  return `${formatAge(Math.max(0, now - t))} ago`;
}

/** UTC timestamp, the operational reference used across the application. */
export function utc(iso: string | number | null | undefined, withDate = false): string {
  if (iso === null || iso === undefined) return '—';
  const d = new Date(typeof iso === 'number' ? iso : Date.parse(iso));
  if (Number.isNaN(d.getTime())) return '—';
  const s = d.toISOString();
  return withDate ? `${s.slice(0, 10)} ${s.slice(11, 19)} UTC` : `${s.slice(11, 19)} UTC`;
}

/** A short, readable mission reference; the full identifier remains available in titles and details. */
export const shortId = (id: string | null | undefined) => (id ? id.slice(0, 8) : '—');

const MISSION_STATUS_LABEL: Record<string, { label: string; tone: Tone }> = {
  draft: { label: 'Draft', tone: 'neutral' },
  validating: { label: 'Validating', tone: 'info' },
  validated: { label: 'Validated', tone: 'info' },
  ready: { label: 'Ready', tone: 'info' },
  submitted: { label: 'Submitted', tone: 'info' },
  approved: { label: 'Approved', tone: 'info' },
  assigned: { label: 'Assigned', tone: 'info' },
  synced: { label: 'Synced to aircraft', tone: 'info' },
  active: { label: 'Active', tone: 'ok' },
  in_progress: { label: 'In progress', tone: 'ok' },
  completed: { label: 'Completed', tone: 'ok' },
  aborted: { label: 'Aborted', tone: 'crit' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  rejected: { label: 'Rejected', tone: 'crit' },
  failed: { label: 'Failed', tone: 'crit' },
};
export function missionStatus(status: string | null | undefined): { label: string; tone: Tone } {
  if (!status) return { label: 'No mission', tone: 'neutral' };
  return MISSION_STATUS_LABEL[status.toLowerCase()] ?? { label: status.replaceAll('_', ' '), tone: 'neutral' };
}

/** Missions that may still produce live data. Finished or cancelled missions are history only. */
export const isActiveMission = (status: string | null | undefined) =>
  !!status && !['draft', 'completed', 'aborted', 'cancelled', 'rejected', 'failed'].includes(status.toLowerCase());

export const EVENT_LEVEL: Record<string, { label: string; tone: Tone }> = {
  info: { label: 'Info', tone: 'info' },
  ok: { label: 'Normal', tone: 'ok' },
  warn: { label: 'Warning', tone: 'warn' },
  crit: { label: 'Critical', tone: 'crit' },
};
export const eventLevel = (level: string) => EVENT_LEVEL[level] ?? { label: level, tone: 'neutral' as Tone };

/** Failsafe flags are free-form from the agent; render them as readable text without inventing meaning. */
export function failsafeText(flags: unknown[] | null | undefined): string[] {
  if (!Array.isArray(flags)) return [];
  return flags.map((flag) => typeof flag === 'string' ? flag.replaceAll('_', ' ') : JSON.stringify(flag)).filter(Boolean);
}
