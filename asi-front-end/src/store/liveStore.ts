import { create } from 'zustand';
import type { CameraDetection, MissionEvent, RFDetection, TelemetryRecord } from '../types';
import { DEFAULT_PARAMS, DEMO_HOTSPOTS, demoPolygon } from '../data/mock';
import { hasPermission, type Permission } from '../services/permissions';
import { advance, applyCommand, initSim, isTerminal, startSim, type RoutePoint, type SimState } from '../features/live-operations/simEngine';
import { mergeRecords } from '../features/live-operations/offlineSync';
import { generateSurveyGrid } from '../features/mission-planning/surveyGrid';
import { haversine } from '../utils/geo';
import { useAuthStore } from './authStore';
import { useMissionStore } from './missionStore';
import { api, type QueuedCommand } from '../services/api';

export type Command = 'loiter' | 'rtl' | 'abort';
export interface LiveNotice { kind: 'info' | 'success' | 'error'; text: string; n: number }
const TICK_REAL_S = 0.5, MAX_RECORDS = 3000, DRAIN_CHUNK = 40;
const CAM_LABELS: CameraDetection['label'][] = ['Human', 'Antenna'];
const FREQS = [2437, 1800, 900, 2100, 3500];

interface LiveState {
  sim: SimState | null; running: boolean; speedMult: number; link: 'connected' | 'lost';
  records: TelemetryRecord[]; buffer: TelemetryRecord[]; queue: TelemetryRecord[]; seq: number; duplicates: number; recoveredCount: number;
  events: MissionEvent[]; rf: RFDetection[]; cam: CameraDetection[]; notice: LiveNotice | null;
  backendCommands: QueuedCommand[]; backendCommandBusy: boolean;
  backendDataBusy: boolean; backendDataError: string | null;
  backendStreamStatus: 'connecting' | 'connected' | 'reconnecting' | 'unavailable';
  dataMode: 'demo' | 'backend';
  scripted: { dropped: boolean; restored: boolean }; hot: Record<string, number>; camFired: number; evId: number; missionLabel: string;
  start: () => void; toggleRun: () => void; setSpeed: (m: number) => void; reset: () => void;
  tick: () => void; command: (c: Command) => void; refreshBackendCommands: () => Promise<void>;
  refreshBackendData: () => Promise<void>;
  setBackendStreamStatus: (status: LiveState['backendStreamStatus']) => void;
  ingestBackendEvent: (event: { missionId: string; telemetry?: TelemetryRecord[]; rfDetections?: RFDetection[]; cameraDetections?: CameraDetection[] }) => void;
  setLink: (l: 'connected' | 'lost') => void; dismiss: () => void; clearSession: () => void;
  useBackendMode: () => void; useDemoMode: () => void;
}
const role = () => useAuthStore.getState().user?.role;
const allowed = (p: Permission) => hasPermission(role(), p);

function buildRoute(): { route: RoutePoint[]; label: string } | { error: string } {
  const m = useMissionStore.getState();
  if (m.waypoints.length >= 2) {
    if (m.status !== 'submitted') return { error: 'Your planned mission is not submitted. Validate and submit it in Mission Planning, or clear it to run the demo route.' };
    return { route: m.waypoints.map((w) => ({ lat: w.lat, lng: w.lng, alt: w.altitude, speed: w.speed })), label: 'M-024 / Planned mission' };
  }
  const pts = generateSurveyGrid(demoPolygon('valid'), { spacingM: DEFAULT_PARAMS.spacing, hotspots: DEMO_HOTSPOTS });
  return { route: pts.map((p) => ({ ...p, alt: DEFAULT_PARAMS.altitude, speed: DEFAULT_PARAMS.speed })), label: 'M-024 / Demo survey route' };
}

const blank = {
  sim: null, running: false, link: 'connected' as const, records: [] as TelemetryRecord[], buffer: [] as TelemetryRecord[], queue: [] as TelemetryRecord[],
  seq: 1, duplicates: 0, recoveredCount: 0, events: [] as MissionEvent[], rf: [] as RFDetection[], cam: [] as CameraDetection[],
  backendCommands: [] as QueuedCommand[], backendCommandBusy: false, backendDataBusy: false, backendDataError: null, backendStreamStatus: 'connecting' as const,
  dataMode: 'demo' as const,
  scripted: { dropped: false, restored: false }, hot: {} as Record<string, number>, camFired: 0, evId: 1, notice: null,
};

export const useLiveStore = create<LiveState>((set, get) => {
  const notify = (kind: LiveNotice['kind'], text: string) => set({ notice: { kind, text, n: Date.now() } });
  const guard = (p: Permission) => { if (allowed(p)) return true; notify('error', 'Your role does not permit this action.'); return false; };
  const log = (level: MissionEvent['level'], text: string, t?: number) => {
    const s = get();
    set({ events: [{ id: s.evId, t: t ?? s.sim?.t ?? Date.now(), level, text }, ...s.events].slice(0, 200), evId: s.evId + 1 });
  };
  const loseLink = (why: string) => { if (get().link === 'lost') return; set({ link: 'lost' }); log('warn', `Cellular connection lost (${why}). Onboard recording continues.`); };
  const restoreLink = () => {
    const s = get();
    if (s.link !== 'lost') return;
    const resent = s.records.filter((r) => r.source === 'live').slice(-2); // aircraft re-sends the last delivered records
    set({ link: 'connected', queue: [...s.buffer, ...resent], buffer: [] });
    log('ok', `Cellular connection restored. Synchronizing ${s.buffer.length} recovered records.`);
  };
  return {
    ...blank, speedMult: 8, missionLabel: 'No mission',
    clearSession: () => set({ ...blank, speedMult: get().speedMult, missionLabel: 'No mission' }),
    useBackendMode: () => {
      if (get().dataMode === 'backend') return;
      set({ ...blank, speedMult: get().speedMult, missionLabel: 'Backend mission', dataMode: 'backend' });
    },
    useDemoMode: () => {
      if (get().dataMode === 'demo') return;
      set({ ...blank, speedMult: get().speedMult, missionLabel: 'No mission', dataMode: 'demo' });
    },
    start: () => {
      if (!guard('mission:execute')) return;
      if (useMissionStore.getState().backendMissionId) return notify('error', 'A backend mission is active. Clear it before starting the separate demo simulation.');
      const cur = get().sim;
      if (cur && !isTerminal(cur.status) && cur.status !== 'idle') return notify('info', 'A simulation is already running.');
      const b = buildRoute();
      if ('error' in b) return notify('error', b.error);
      if (b.route.length < 2) return notify('error', 'Route is too short to simulate.');
      set({ ...blank, speedMult: get().speedMult, missionLabel: b.label, sim: startSim(initSim(b.route, Date.now())), running: true });
      log('ok', `${b.label} started. SIMULATION ONLY: no aircraft is connected.`);
    },
    toggleRun: () => { if (guard('mission:execute') && get().sim) { set({ running: !get().running }); log('info', get().running ? 'Simulation clock resumed.' : 'Simulation clock paused.'); } },
    setSpeed: (m) => { if ([1, 4, 8, 16].includes(m)) set({ speedMult: m }); },
    reset: () => { if (!guard('mission:execute')) return; set({ ...blank, speedMult: get().speedMult, missionLabel: 'No mission' }); },
    dismiss: () => set({ notice: null }),
    setBackendStreamStatus: (backendStreamStatus) => set({ backendStreamStatus }),
    ingestBackendEvent: (event) => {
      if (event.missionId !== useMissionStore.getState().backendMissionId || get().dataMode !== 'backend') return;
      const current = get();
      const records = mergeRecords(current.records, (event.telemetry ?? []).map((r) => ({ ...r, source: r.source ?? 'live' })) as TelemetryRecord[]).merged.slice(-MAX_RECORDS);
      const mergeById = <T extends { id: string }>(existing: T[], incoming: T[]) => {
        const ids = new Set(existing.map((item) => item.id));
        return [...existing, ...incoming.filter((item) => !ids.has(item.id))].slice(-MAX_RECORDS);
      };
      set({ records, rf: mergeById(current.rf, event.rfDetections ?? []), cam: mergeById(current.cam, event.cameraDetections ?? []) });
    },
    setLink: (l) => {
      if (!guard('mission:execute')) return;
      const s = get();
      if (!s.sim || isTerminal(s.sim.status) || s.sim.status === 'idle') return notify('error', 'Start a simulation first.');
      set({ scripted: { dropped: true, restored: true } }); // manual control overrides the scripted scenario
      if (l === 'lost') loseLink('manual'); else restoreLink();
    },
    command: (c) => {
      if (!guard(c === 'abort' ? 'mission:abort' : 'mission:execute')) return;
      const mission = useMissionStore.getState();
      const auth = useAuthStore.getState();
      if (mission.status === 'submitted' && mission.backendMissionId) {
        if (!mission.assignedAircraft) return notify('error', 'Assign this submitted mission to an aircraft before queueing commands.');
        if (!auth.accessToken) return notify('error', 'Your backend session has expired. Sign in again.');
        if (!globalThis.crypto?.randomUUID) return notify('error', 'This browser cannot create a secure command request ID.');
        set({ backendCommandBusy: true });
        void api.queueCommand(mission.backendMissionId, c, globalThis.crypto.randomUUID(), auth.accessToken)
          .then((queued) => {
            set({ backendCommands: [queued, ...get().backendCommands].slice(0, 100) });
            notify('success', `${c.toUpperCase()} command queued by the backend. Delivery and execution are not yet confirmed.`);
          })
          .catch((error: unknown) => notify('error', error instanceof Error ? error.message : 'Backend command could not be queued.'))
          .finally(() => set({ backendCommandBusy: false }));
        return;
      }
      const s = get();
      if (!s.sim) return notify('error', 'No active simulation.');
      if (s.link === 'lost') return notify('error', 'Commands cannot be acknowledged while the aircraft is disconnected.');
      const r = applyCommand(s.sim, c);
      if (r.error) return notify('error', r.error);
      set({ sim: r.sim });
      if (r.event) log(r.event.level, r.event.text);
      if (c === 'abort') { useMissionStore.getState().markOutcome('aborted'); set({ running: get().queue.length > 0 }); }
      notify('success', 'Simulated command applied. Nothing was transmitted to any aircraft.');
    },
    refreshBackendCommands: async () => {
      const { backendMissionId } = useMissionStore.getState();
      const { accessToken } = useAuthStore.getState();
      if (!backendMissionId || !accessToken) return;
      try {
        const backendCommands = await api.listCommands(backendMissionId, accessToken);
        if (useMissionStore.getState().backendMissionId !== backendMissionId) return;
        set({ backendCommands });
      } catch (error) {
        notify('error', error instanceof Error ? error.message : 'Could not load backend command history.');
      }
    },
    refreshBackendData: async () => {
      const { backendMissionId } = useMissionStore.getState();
      const { accessToken } = useAuthStore.getState();
      if (!backendMissionId || !accessToken || get().backendDataBusy) return;
      set({ backendDataBusy: true });
      try {
        const [records, rf, cam, events] = await Promise.all([
          api.telemetry(backendMissionId, accessToken),
          api.rfDetections(backendMissionId, accessToken),
          api.cameraDetections(backendMissionId, accessToken),
          api.missionEvents(backendMissionId, accessToken),
        ]);
        if (useMissionStore.getState().backendMissionId !== backendMissionId || get().dataMode !== 'backend') return;
        set({ records, rf, cam, events, backendDataError: null });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not load backend mission data.';
        if (get().backendDataError !== message) notify('error', message);
        set({ backendDataError: message });
      } finally {
        set({ backendDataBusy: false });
      }
    },
    tick: () => {
      const s = get();
      if (s.dataMode === 'backend' || !s.sim || !s.running) return;
      let sim = s.sim, link = s.link;
      const wasLive = !isTerminal(sim.status) && sim.status !== 'idle';
      if (wasLive) {
        const r = advance(sim, TICK_REAL_S * s.speedMult);
        sim = r.sim;
        set({ sim });
        r.events.forEach((e) => log(e.level, e.text, sim.t));
        const frac = sim.wpReached / sim.route.length;
        if (!get().scripted.dropped && frac >= 0.35) { set({ scripted: { dropped: true, restored: false } }); loseLink('scripted LTE interruption'); }
        else if (get().scripted.dropped && !get().scripted.restored && frac >= 0.55) { set({ scripted: { dropped: true, restored: true } }); restoreLink(); }
        if (isTerminal(sim.status) && get().link === 'lost') restoreLink();
        link = get().link;
        const rec: TelemetryRecord = {
          seq: s.seq, t: sim.t, lat: sim.pos.lat, lng: sim.pos.lng, alt: sim.alt, heading: sim.heading, speed: sim.speed, battery: sim.battery,
          voltage: 14.4 + sim.battery * 0.016, tempC: Math.min(53, 44 + sim.elapsedS * 0.012), lteDbm: link === 'lost' ? null : Math.round(-72 + 6 * Math.sin(sim.elapsedS / 20)),
          source: 'live',
        };
        set(link === 'lost' ? { buffer: [...get().buffer, rec], seq: s.seq + 1 } : { records: [...get().records, rec].slice(-MAX_RECORDS), seq: s.seq + 1 });
        // RF detections near demo hotspots (simulated)
        for (const h of DEMO_HOTSPOTS) {
          if (haversine(sim.pos, h.center) > h.radiusM) continue;
          const n = (get().hot[h.id] ?? 0) + 1;
          set({ hot: { ...get().hot, [h.id]: n } });
          if (n % 4 === 1 && n <= 17) {
            const id = `RF-${String(get().rf.length + 1).padStart(3, '0')}`;
            const d: RFDetection = { id, freqMHz: FREQS[get().rf.length % FREQS.length], dbm: -47 - (get().rf.length % 5) * 4, lat: sim.pos.lat, lng: sim.pos.lng,
              t: sim.t, confidence: 0.9 + (get().rf.length % 7) / 100, classification: 'Unidentified emitter (simulated)', status: 'new' };
            set({ rf: [...get().rf, d] });
            log('warn', `${id} detected at ${d.freqMHz} MHz / ${d.dbm} dBm (simulated).`, sim.t);
          }
        }
        // AI camera detections at fixed route fractions (simulated)
        const f2 = sim.wpReached / sim.route.length;
        if (get().camFired < CAM_LABELS.length && f2 >= 0.3 + get().camFired * 0.3) {
          const label = CAM_LABELS[get().camFired];
          const c: CameraDetection = { id: `AI-${String(get().cam.length + 1).padStart(3, '0')}`, label, confidence: label === 'Human' ? 0.94 : 0.88,
            lat: sim.pos.lat, lng: sim.pos.lng, t: sim.t, mission: get().missionLabel };
          set({ cam: [...get().cam, c], camFired: get().camFired + 1 });
          log('warn', `AI camera: ${label} ${Math.round(c.confidence * 100)}% (simulated).`, sim.t);
        }
        if (isTerminal(sim.status)) {
          useMissionStore.getState().markOutcome(sim.status === 'completed' ? 'completed' : 'aborted');
        }
      }
      // drain synchronization queue while connected: recovered records are merged chronologically
      const q = get().queue;
      if (get().link === 'connected' && q.length) {
        const chunk = q.slice(0, DRAIN_CHUNK).map((r) => ({ ...r, source: 'recovered' as const }));
        const m = mergeRecords(get().records, chunk);
        set({ records: m.merged.slice(-MAX_RECORDS), queue: q.slice(DRAIN_CHUNK), duplicates: get().duplicates + m.duplicates,
          recoveredCount: get().recoveredCount + chunk.length - m.duplicates - m.rejected });
        if (get().queue.length === 0) log('ok', `Synchronization complete. ${get().recoveredCount} records recovered, ${get().duplicates} duplicate(s) discarded.`);
      }
      const fin = get();
      if (fin.sim && isTerminal(fin.sim.status) && fin.queue.length === 0 && fin.buffer.length === 0) set({ running: false });
      void link;
    },
  };
});
