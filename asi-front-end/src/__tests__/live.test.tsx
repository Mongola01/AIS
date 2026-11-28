import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { advance, applyCommand, initSim, startSim, type RoutePoint } from '../features/live-operations/simEngine';
import { mergeRecords } from '../features/live-operations/offlineSync';
import { ConfirmDialog } from '../components/modals/ConfirmDialog';
import { useAuthStore } from '../store/authStore';
import { useLiveStore } from '../store/liveStore';
import { useMissionStore } from '../store/missionStore';
import type { TelemetryRecord } from '../types';

const route: RoutePoint[] = [0, 1, 2, 3].map((i) => ({ lat: -13.92, lng: 33.79 + i * 0.001, alt: 80, speed: 10 }));
const flying = () => startSim(initSim(route, 0));
const asRole = (role: 'mission_commander' | 'spectrum_analyst') => useAuthStore.setState({ stage: 'authenticated', user: { name: 'T', role } });
const rec = (seq: number, t: number, source: TelemetryRecord['source'] = 'live'): TelemetryRecord =>
  ({ seq, t, lat: -13.92, lng: 33.79, alt: 80, heading: 0, speed: 8, battery: 80, voltage: 15, tempC: 45, lteDbm: -70, source });

describe('simulation engine', () => {
  it('flies the route to completion', () => {
    let s = flying();
    for (let i = 0; i < 100 && s.status === 'inflight'; i++) s = advance(s, 5).sim;
    expect(s.status).toBe('completed');
    expect(s.wpReached).toBe(route.length);
    expect(s.battery).toBeLessThan(96);
  });
  it('holds position while loitering and drains less battery', () => {
    const a = applyCommand(flying(), 'loiter').sim;
    const b = advance(a, 10).sim;
    expect(b.pos).toEqual(a.pos);
    expect(96 - b.battery).toBeLessThan(96 - advance(flying(), 10).sim.battery);
  });
  it('returns to launch and stops on abort', () => {
    let s = advance(flying(), 8).sim;
    s = applyCommand(s, 'rtl').sim;
    for (let i = 0; i < 50 && s.status === 'rtl'; i++) s = advance(s, 5).sim;
    expect(s.status).toBe('completed');
    expect(s.pos).toEqual(s.launch);
    const ab = applyCommand(advance(flying(), 5).sim, 'abort').sim;
    expect(ab.status).toBe('aborted');
    expect(advance(ab, 10).sim).toBe(ab);
  });
  it('rejects commands when not flying', () => {
    expect(applyCommand(initSim(route, 0), 'abort').error).toBeDefined();
  });
});

describe('offline record merge', () => {
  it('inserts chronologically, drops duplicates and malformed records', () => {
    const { merged, duplicates, rejected } = mergeRecords([rec(1, 1000), rec(4, 4000)], [rec(3, 3000, 'recovered'), rec(2, 2000, 'recovered'), rec(4, 4000), { ...rec(9, 9000), lat: NaN }]);
    expect(merged.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(duplicates).toBe(1);
    expect(rejected).toBe(1);
  });
});

describe('live store', () => {
  beforeEach(() => {
    asRole('mission_commander');
    useMissionStore.getState().clearMission();
    useMissionStore.setState({ status: 'draft', checks: null });
    useLiveStore.setState({ speedMult: 16 });
    useLiveStore.getState().reset();
  });
  it('runs the scripted offline scenario and recovers every record without gaps or duplicates', () => {
    const st = useLiveStore.getState();
    st.start();
    let sawLost = false;
    for (let i = 0; i < 2000 && useLiveStore.getState().running; i++) { useLiveStore.getState().tick(); if (useLiveStore.getState().link === 'lost') sawLost = true; }
    const s = useLiveStore.getState();
    expect(sawLost).toBe(true);
    expect(s.sim?.status).toBe('completed');
    expect(s.buffer).toHaveLength(0);
    expect(s.queue).toHaveLength(0);
    expect(s.recoveredCount).toBeGreaterThan(0);
    expect(s.duplicates).toBeGreaterThan(0);
    const seqs = s.records.map((r) => r.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // chronological and gap-free
    expect(s.records.some((r) => r.source === 'recovered')).toBe(true);
    expect(s.rf.length).toBeGreaterThan(0);
    expect(s.cam.length).toBeGreaterThan(0);
  });
  it('blocks commands while the link is lost', () => {
    useLiveStore.getState().start();
    useLiveStore.getState().setLink('lost');
    useLiveStore.getState().command('abort');
    expect(useLiveStore.getState().sim?.status).toBe('inflight');
    expect(useLiveStore.getState().notice?.text).toMatch(/disconnected/);
  });
  it('lets the commander loiter, then abort, and updates status', () => {
    useLiveStore.getState().start();
    useLiveStore.getState().command('loiter');
    expect(useLiveStore.getState().sim?.status).toBe('loitering');
    useLiveStore.getState().command('abort');
    expect(useLiveStore.getState().sim?.status).toBe('aborted');
  });
  it('prevents the analyst from starting or commanding', () => {
    useLiveStore.getState().start();
    asRole('spectrum_analyst');
    useLiveStore.getState().command('abort');
    expect(useLiveStore.getState().sim?.status).toBe('inflight');
    useLiveStore.getState().reset();
    expect(useLiveStore.getState().sim).not.toBeNull();
    useLiveStore.setState({ sim: null });
    useLiveStore.getState().start();
    expect(useLiveStore.getState().sim).toBeNull();
  });
  it('refuses to fly an unsubmitted planned mission', () => {
    useMissionStore.getState().loadDemo('valid'); useMissionStore.getState().generateGrid();
    useLiveStore.getState().start();
    expect(useLiveStore.getState().sim).toBeNull();
    expect(useLiveStore.getState().notice?.text).toMatch(/not submitted/);
  });
});

describe('ConfirmDialog', () => {
  it('requires acknowledgement for abort and never confirms on cancel', () => {
    let confirmed = 0, cancelled = 0;
    render(<ConfirmDialog open title="Abort Mission?" body="b" consequences={['x']} confirmLabel="Abort Mission" tone="crit" requireAck onConfirm={() => confirmed++} onCancel={() => cancelled++} />);
    const btn = screen.getByRole('button', { name: 'Abort Mission' });
    expect(btn).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(btn).toBeEnabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(cancelled).toBe(1);
    expect(confirmed).toBe(0);
  });
});
