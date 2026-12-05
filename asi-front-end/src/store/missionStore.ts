import { create } from 'zustand';
import type { LatLng, MissionParams, MissionStatus, ValidationCheck, Waypoint, MissionDraft } from '../types';
import { DEFAULT_PARAMS, DEMO_GEOFENCES, DEMO_HOTSPOTS, demoPolygon } from '../data/mock';
import { hasPermission, type Permission } from '../services/permissions';
import { generateSurveyGrid } from '../features/mission-planning/surveyGrid';
import { transition } from '../features/mission-planning/lifecycle';
import { hasFailure, validateMission, RF_MAX_MHZ, RF_MIN_MHZ } from '../features/mission-planning/validation';
import { isValidLatLng } from '../utils/geo';
import { useAuthStore } from './authStore';
import { api, type MissionDraftPayload } from '../services/api';

export type Tool = 'select' | 'polygon' | 'route' | 'waypoint';
export interface Notice { kind: 'info' | 'success' | 'error'; text: string; n: number }
interface Snapshot { polygon: LatLng[]; waypoints: Waypoint[] }

interface MissionState extends Snapshot {
  params: MissionParams; status: MissionStatus; checks: ValidationCheck[] | null;
  backendMissionId: string | null; assignedAircraft: string | null; backendBusy: boolean;
  tool: Tool; draft: LatLng[]; selectedId: string | null; past: Snapshot[]; future: Snapshot[]; notice: Notice | null;
  setTool: (t: Tool) => void;
  addDraftVertex: (p: LatLng) => void;
  finishPolygon: () => void;
  addWaypoint: (p: LatLng) => void;
  moveWaypoint: (id: string, p: LatLng) => void;
  updateWaypoint: (id: string, patch: Partial<Omit<Waypoint, 'id'>>) => string | null;
  setParams: (patch: Partial<MissionParams>) => string | null;
  select: (id: string | null) => void;
  deleteSelected: () => void;
  generateGrid: () => void;
  loadDemo: (kind: 'valid' | 'blocked') => void;
  clearMission: () => void;
  undo: () => void; redo: () => void;
  runValidation: () => Promise<void>;
  submit: () => Promise<void>;
  assignAircraft: (aircraftId: string) => Promise<void>;
  markOutcome: (o: 'completed' | 'aborted') => void;
  clearSession: () => void;
  hydrate: (d: MissionDraft) => void;
  dismissNotice: () => void;
}

let seq = 0;
const newId = () => `wp_${Date.now().toString(36)}${(seq++).toString(36)}`;
const role = () => useAuthStore.getState().user?.role;
const allowed = (p: Permission) => hasPermission(role(), p);

/** Range-checks numeric waypoint/mission fields. Returns an error message or null. */
export function validateFields(f: Partial<Waypoint & MissionParams>): string | null {
  const rng: [keyof (Waypoint & MissionParams), number, number, string][] = [
    ['altitude', 0, 500, 'Altitude'], ['speed', 1, 30, 'Airspeed'], ['loiter', 0, 600, 'Loiter'],
    ['spacing', 5, 500, 'Grid spacing'], ['rfStartMHz', RF_MIN_MHZ, RF_MAX_MHZ, 'RF start'], ['rfEndMHz', RF_MIN_MHZ, RF_MAX_MHZ, 'RF end'],
  ];
  for (const [k, lo, hi, label] of rng) {
    const v = f[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) return `${label} must be a number between ${lo} and ${hi}.`;
  }
  if ((f.lat !== undefined || f.lng !== undefined) && !isValidLatLng({ lat: f.lat ?? 0, lng: f.lng ?? 0 })) return 'Latitude must be -90..90 and longitude -180..180.';
  if (f.rfStartMHz !== undefined && f.rfEndMHz !== undefined && f.rfStartMHz >= f.rfEndMHz) return 'RF start must be below RF end.';
  return null;
}

export const useMissionStore = create<MissionState>((set, get) => {
  const notify = (kind: Notice['kind'], text: string) => set({ notice: { kind, text, n: Date.now() } });
  const guard = (p: Permission): boolean => {
    if (allowed(p)) return true;
    notify('error', 'Your role does not permit this action.');
    return false;
  };
  const locked = (): boolean => {
    if (get().status === 'submitted') { notify('error', 'This mission is submitted and can no longer be edited. Clear it to plan a new mission.'); return true; }
    return false;
  };
  const commit = (next: Partial<Snapshot>) => {
    const { polygon, waypoints, past } = get();
    set({ past: [...past.slice(-49), { polygon, waypoints }], future: [], checks: null, status: 'draft', ...next });
  };
  const mk = (p: LatLng): Waypoint => {
    const { params } = get();
    return { id: newId(), lat: p.lat, lng: p.lng, altitude: params.altitude, speed: params.speed, loiter: params.loiter,
      rfStartMHz: params.rfStartMHz, rfEndMHz: params.rfEndMHz };
  };
  return {
    polygon: [], waypoints: [], params: DEFAULT_PARAMS, status: 'draft', checks: null,
    backendMissionId: null, assignedAircraft: null, backendBusy: false, tool: 'select', draft: [],
    selectedId: null, past: [], future: [], notice: null,
    setTool: (tool) => { if (tool !== 'select' && !guard('mission:create')) return; set({ tool, draft: [] }); },
    addDraftVertex: (p) => { if (!guard('mission:create') || locked() || !isValidLatLng(p)) return; set({ draft: [...get().draft, p] }); },
    finishPolygon: () => {
      if (!guard('mission:create') || locked()) return;
      if (get().draft.length < 3) return notify('error', 'A polygon needs at least 3 vertices.');
      commit({ polygon: get().draft }); set({ draft: [], tool: 'select' }); notify('success', 'Survey polygon defined.');
    },
    addWaypoint: (p) => {
      if (!guard('mission:create') || locked() || !isValidLatLng(p)) return;
      const w = mk(p); commit({ waypoints: [...get().waypoints, w] });
      set({ selectedId: w.id, tool: get().tool === 'waypoint' ? 'select' : get().tool });
    },
    moveWaypoint: (id, p) => {
      if (!guard('mission:create') || locked() || !isValidLatLng(p)) return;
      commit({ waypoints: get().waypoints.map((w) => (w.id === id ? { ...w, lat: p.lat, lng: p.lng } : w)) });
    },
    updateWaypoint: (id, patch) => {
      if (!guard('mission:create') || locked()) return 'Not permitted.';
      const cur = get().waypoints.find((w) => w.id === id);
      if (!cur) return 'Waypoint no longer exists.';
      const err = validateFields({ ...cur, ...patch });
      if (err) return err;
      commit({ waypoints: get().waypoints.map((w) => (w.id === id ? { ...w, ...patch } : w)) });
      return null;
    },
    setParams: (patch) => {
      if (!guard('mission:create') || locked()) return 'Not permitted.';
      const err = validateFields({ ...get().params, ...patch });
      if (err) return err;
      set({ params: { ...get().params, ...patch } });
      return null;
    },
    select: (id) => set({ selectedId: id }),
    deleteSelected: () => {
      const id = get().selectedId;
      if (!id || !guard('mission:create') || locked()) return;
      commit({ waypoints: get().waypoints.filter((w) => w.id !== id) }); set({ selectedId: null });
    },
    generateGrid: () => {
      if (!guard('mission:create') || locked()) return;
      try {
        const pts = generateSurveyGrid(get().polygon, { spacingM: get().params.spacing, hotspots: DEMO_HOTSPOTS });
        if (pts.length < 2) return notify('error', 'Polygon is too small for this spacing. Reduce the spacing or enlarge the area.');
        commit({ waypoints: pts.map(mk) }); set({ selectedId: null });
        notify('success', `Generated ${pts.length} waypoints (adaptive density near demo historical RF zones).`);
      } catch (e) { notify('error', e instanceof RangeError ? e.message : 'Survey grid generation failed.'); }
    },
    loadDemo: (kind) => {
      if (!guard('mission:create') || locked()) return;
      commit({ polygon: demoPolygon(kind), waypoints: [] }); set({ selectedId: null, draft: [] });
      notify('info', kind === 'valid' ? 'Example area loaded. Choose Generate grid to create a route.' : 'Example area crossing simulated training zone R-02 loaded. Backend validation uses authoritative geofences, which may not include this training zone.');
    },
    clearMission: () => {
      if (!guard('mission:create')) return;
      commit({ polygon: [], waypoints: [] });
      set({ selectedId: null, draft: [], status: 'draft', backendMissionId: null, assignedAircraft: null });
    },
    undo: () => {
      const { past, future, polygon, waypoints } = get();
      if (!past.length || !guard('mission:create') || locked()) return;
      set({ ...past[past.length - 1], past: past.slice(0, -1), future: [{ polygon, waypoints }, ...future], checks: null, status: 'draft', selectedId: null });
    },
    redo: () => {
      const { past, future, polygon, waypoints } = get();
      if (!future.length || !guard('mission:create') || locked()) return;
      set({ ...future[0], future: future.slice(1), past: [...past, { polygon, waypoints }], checks: null, status: 'draft', selectedId: null });
    },
    runValidation: async () => {
      if (!guard('mission:create')) return;
      try {
        let st = get().status;
        if (st === 'submitted' || st === 'completed') return notify('error', 'Mission is already submitted. Clear it to re-validate.');
        if (st === 'ready' || st === 'aborted') st = transition(st, 'draft');
        set({ status: transition(st, 'validating') });
        const checks = validateMission({ polygon: get().polygon, waypoints: get().waypoints, geofences: DEMO_GEOFENCES, params: get().params });
        const { accessToken } = useAuthStore.getState();
        if (!accessToken) {
          const failed = hasFailure(checks);
          set({ checks, status: transition('validating', failed ? 'draft' : 'ready') });
          notify(failed ? 'error' : 'success', failed ? 'Validation failed. Submission is blocked until issues are corrected.' : 'Local validation passed (demo mode).');
          return;
        }

        // The backend rejects an incomplete draft with a bare 400. Stop here and name what is missing instead.
        // (Only completeness checks are used: the local geofence checks use training zones, not real airspace.)
        const incomplete = checks.filter((check) => (check.id === 'config' || check.id === 'coords') && check.status === 'failed');
        if (incomplete.length) {
          set({ checks: incomplete, status: transition('validating', 'draft') });
          notify('error', `The mission is not complete yet: ${incomplete.map((check) => check.detail).join(' ')}`);
          return;
        }

        const { polygon, waypoints, params, backendMissionId } = get();
        const payload: MissionDraftPayload = { polygon, waypoints, params };
        const draft = backendMissionId
          ? await api.updateMission(backendMissionId, payload, accessToken)
          : await api.createMission(payload, accessToken);
        const id = draft.id;
        set({ backendMissionId: id });
        const result = await api.validateMission(id, accessToken);
        const serverChecks = result.checks.map((check) => ({ ...check }));
        const serverFailed = !result.valid || hasFailure(serverChecks);
        set({
          backendMissionId: id,
          checks: serverChecks,
          status: transition('validating', serverFailed ? 'draft' : 'ready'),
        });
        notify(serverFailed ? 'error' : 'success', serverFailed
          ? 'Backend validation failed. Resolve the reported issues before submission.'
          : 'Backend validation passed. Mission is ready for authorized submission.');
      } catch (error) {
        set({ status: 'draft' });
        notify('error', error instanceof Error ? error.message : 'Backend validation failed.');
      }
    },
    submit: async () => {
      const { status, checks } = get();
      if (!guard('mission:approve')) return;
      if (status !== 'ready' || !checks || hasFailure(checks)) return notify('error', 'Submission blocked: run validation and resolve all failures first.');
      const { accessToken } = useAuthStore.getState();
      const { backendMissionId } = get();
      if (accessToken) {
        if (!backendMissionId) return notify('error', 'Save and validate this mission with the backend before submitting.');
        set({ backendBusy: true });
        try {
          await api.submitMission(backendMissionId, accessToken);
          set({ status: transition('ready', 'submitted'), assignedAircraft: null });
          notify('success', 'Mission submitted and signed by the backend. Assign an aircraft to enable command queueing.');
        } catch (error) {
          notify('error', error instanceof Error ? error.message : 'Backend mission submission failed.');
        } finally {
          set({ backendBusy: false });
        }
        return;
      }
      set({ status: transition('ready', 'submitted') });
      notify('success', 'Mission submitted for SIMULATION only. No aircraft receives this mission.');
    },
    assignAircraft: async (aircraftId) => {
      if (!guard('mission:approve')) return;
      const { accessToken } = useAuthStore.getState();
      const { backendMissionId, status } = get();
      const id = aircraftId.trim();
      if (!accessToken || !backendMissionId || status !== 'submitted') return notify('error', 'Submit this mission with the backend before assigning an aircraft.');
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) return notify('error', 'Enter a valid aircraft ID.');
      set({ backendBusy: true });
      try {
        const assignment = await api.assignMission(backendMissionId, id, accessToken);
        set({ assignedAircraft: assignment.aircraftId });
        notify('success', `Mission assigned to ${assignment.aircraftId}.`);
      } catch (error) {
        notify('error', error instanceof Error ? error.message : 'Aircraft assignment failed.');
      } finally {
        set({ backendBusy: false });
      }
    },
    markOutcome: (o) => { if (get().status === 'submitted') set({ status: transition('submitted', o) }); },
    clearSession: () => set({
      polygon: [], waypoints: [], params: DEFAULT_PARAMS, status: 'draft', checks: null,
      backendMissionId: null, assignedAircraft: null, backendBusy: false, tool: 'select', draft: [],
      selectedId: null, past: [], future: [], notice: null,
    }),
    hydrate: (d) => set({ polygon: d.polygon, waypoints: d.waypoints, params: d.params, status: 'draft', checks: null, past: [], future: [] }),
    dismissNotice: () => set({ notice: null }),
  };
});
