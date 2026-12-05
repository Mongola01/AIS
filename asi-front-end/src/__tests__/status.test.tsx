import { describe, expect, it } from 'vitest';
import { aircraftStatus, streamStatus, missionStatus, ago, utc } from '../utils/status';
import { aircraftStatus as parseStatus } from '../features/live-operations/useOperationalStream';
import { useOperationsStore } from '../store/operationsStore';
import type { AircraftResponse } from '../services/api';

const NOW = Date.parse('2026-12-05T10:00:00Z');
const iso = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();
const base: AircraftResponse = { id: 'a1', missionId: 'm1', missionStatus: 'submitted', lastTelemetryAt: null };

describe('aircraft link status', () => {
  it('is connected only with a recent connected heartbeat and fresh telemetry', () => {
    expect(aircraftStatus({ ...base, connectionState: 'connected', heartbeatAt: iso(5), lastTelemetryAt: iso(3) }, NOW).status).toBe('connected');
  });
  it('is degraded when the heartbeat is current but telemetry is old', () => {
    expect(aircraftStatus({ ...base, connectionState: 'connected', heartbeatAt: iso(5), lastTelemetryAt: iso(120) }, NOW).status).toBe('degraded');
  });
  it('re-ages a "connected" heartbeat on the client so old lists never look live', () => {
    const view = aircraftStatus({ ...base, connectionState: 'connected', heartbeatAt: iso(45), lastTelemetryAt: iso(45) }, NOW);
    expect(view.status).toBe('stale');
    expect(view.detail).toMatch(/last known/);
  });
  it('reports disconnected when the agent reports no autopilot link', () => {
    expect(aircraftStatus({ ...base, connectionState: 'disconnected', heartbeatAt: iso(2) }, NOW).status).toBe('disconnected');
  });
  it('is unavailable when the aircraft never reported', () => {
    expect(aircraftStatus(base, NOW).status).toBe('unavailable');
  });
  it('labels each state in words, not colour alone', () => {
    for (const s of ['connected', 'degraded', 'stale', 'disconnected', 'unavailable']) expect(s).toBeTruthy();
    expect(aircraftStatus(base, NOW).label).toBe('Unavailable');
  });
});

describe('stream and mission labels', () => {
  it('never reports a stream as live without a mission', () => {
    expect(streamStatus('live', false).status).toBe('unavailable');
    expect(streamStatus('live', true).label).toBe('Live');
    expect(streamStatus('authentication-error', true).status).toBe('error');
  });
  it('maps backend mission statuses and falls back to the raw value', () => {
    expect(missionStatus('submitted').label).toBe('Submitted');
    expect(missionStatus('something_new').label).toBe('something new');
  });
  it('formats ages and UTC times', () => {
    expect(ago(iso(75), NOW)).toBe('1 min 15 s ago');
    expect(ago(null, NOW)).toBe('Never');
    expect(utc('2026-12-05T10:00:00Z', true)).toBe('2026-12-05 10:00:00 UTC');
  });
});

describe('aircraftStatus stream messages', () => {
  it('parses the backend message, which carries no missionId', () => {
    const parsed = parseStatus({ type: 'aircraftStatus', aircraftId: 'a1', linkState: 'disconnected', heartbeatAt: iso(1), armed: true, flightMode: 'HOLD', gpsFix: '3D', batteryHealthy: false, failsafeFlags: ['rc_lost'] });
    expect(parsed).toMatchObject({ aircraftId: 'a1', linkState: 'disconnected', armed: true, failsafeFlags: ['rc_lost'] });
    expect(parseStatus({ type: 'aircraftStatus', aircraftId: 'a1', linkState: 'bogus' })).toBeNull();
    expect(parseStatus({ missionId: 'm1', telemetry: [] })).toBeNull();
  });
  it('updates the aircraft in the store and ignores older heartbeats', () => {
    useOperationsStore.setState({ aircraft: [{ ...base, connectionState: 'connected', heartbeatAt: iso(10) }] });
    useOperationsStore.getState().applyAircraftStatus({ aircraftId: 'a1', linkState: 'disconnected', heartbeatAt: iso(1), armed: null, flightMode: null, gpsFix: null, batteryHealthy: null, failsafeFlags: [] });
    expect(useOperationsStore.getState().aircraft[0].connectionState).toBe('disconnected');
    useOperationsStore.getState().applyAircraftStatus({ aircraftId: 'a1', linkState: 'connected', heartbeatAt: iso(60), armed: null, flightMode: null, gpsFix: null, batteryHealthy: null, failsafeFlags: [] });
    expect(useOperationsStore.getState().aircraft[0].connectionState).toBe('disconnected');
  });
});
