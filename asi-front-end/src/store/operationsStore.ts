import { create } from 'zustand';
import type { CameraDetection, MissionEvent, RFDetection, TelemetryRecord } from '../types';
import { api, type AircraftLinkState, type AircraftResponse, type DeviceResponse, type GeofenceResponse, type MissionResponse } from '../services/api';

/** A live vehicle-status message pushed by the backend when the aircraft agent reports. */
export interface AircraftStatusUpdate {
  aircraftId: string; linkState: AircraftLinkState; heartbeatAt: string | null; armed: boolean | null;
  flightMode: string | null; gpsFix: string | null; batteryHealthy: boolean | null; failsafeFlags: unknown[];
}

export type StreamState = 'offline' | 'connecting' | 'live' | 'reconnecting' | 'authentication-error';

interface OperationsState {
  aircraft: AircraftResponse[];
  missions: MissionResponse[];
  geofences: GeofenceResponse[];
  /** Registered aircraft identities (GET /devices); null when the registry could not be read. */
  devices: DeviceResponse[] | null;
  selectedAircraftId: string | null;
  selectedMissionId: string | null;
  telemetry: TelemetryRecord[];
  rf: RFDetection[];
  camera: CameraDetection[];
  events: MissionEvent[];
  loading: boolean;
  /** Epoch ms of the last successful fleet/mission list load. */
  loadedAt: number | null;
  error: string | null;
  geofenceError: string | null;
  streamError: string | null;
  streamState: StreamState;
  lastMessageAt: number | null;
  clear: () => void;
  load: (token: string) => Promise<void>;
  loadGeofences: (token: string) => Promise<void>;
  loadMissionData: (missionId: string, token: string) => Promise<void>;
  selectAircraft: (id: string) => void;
  selectMission: (id: string) => void;
  setStreamState: (state: StreamState) => void;
  setStreamError: (message: string | null) => void;
  applyTelemetry: (missionId: string, records: TelemetryRecord[]) => void;
  applyDetections: (missionId: string, rf: RFDetection[], camera: CameraDetection[]) => void;
  applyAircraftStatus: (update: AircraftStatusUpdate) => void;
  /** Replace one RF detection with the backend's updated record (after a review). */
  replaceRfDetection: (detection: RFDetection) => void;
}

const EMPTY: TelemetryRecord[] = [];
let loadGeneration = 0;

export const useOperationsStore = create<OperationsState>((set, get) => ({
  aircraft: [],
  missions: [],
  geofences: [],
  devices: null,
  selectedAircraftId: null,
  selectedMissionId: null,
  telemetry: EMPTY,
  rf: [],
  camera: [],
  events: [],
  loading: false,
  loadedAt: null,
  error: null,
  geofenceError: null,
  streamError: null,
  streamState: 'offline',
  lastMessageAt: null,
  clear: () => {
    loadGeneration += 1;
    set({
      aircraft: [], missions: [], geofences: [], devices: null, selectedAircraftId: null, selectedMissionId: null,
      telemetry: EMPTY, rf: [], camera: [], events: [], loading: false, loadedAt: null, error: null, geofenceError: null,
      streamError: null, streamState: 'offline', lastMessageAt: null,
    });
  },
  load: async (token) => {
    const generation = ++loadGeneration;
    set({ loading: true, error: null });
    const [aircraftResult, missionsResult, geofenceResult, devicesResult] = await Promise.allSettled([
      api.listAircraft(token),
      api.listMissions(token),
      api.listGeofences(token),
      api.listDevices(token),
    ]);
    if (generation !== loadGeneration) return;
    if (aircraftResult.status === 'rejected' || missionsResult.status === 'rejected') {
      const error = aircraftResult.status === 'rejected' ? aircraftResult.reason : missionsResult.status === 'rejected' ? missionsResult.reason : null;
      set({ loading: false, error: error instanceof Error ? error.message : 'Could not load aircraft and mission data.' });
      return;
    }

    const aircraft = aircraftResult.value;
    const missions = missionsResult.value;
    const currentMission = missions.find((item) => item.id === get().selectedMissionId);
    const selectedAircraftId = currentMission
      ? currentMission.assignedAircraft ?? null
      : aircraft.some((item) => item.id === get().selectedAircraftId)
        ? get().selectedAircraftId
        : aircraft.find((item) => item.missionId)?.id ?? aircraft[0]?.id ?? null;
    const selectedAircraft = aircraft.find((item) => item.id === selectedAircraftId);
    const selectedMissionId = currentMission?.id ?? selectedAircraft?.missionId ?? null;
    set({
      aircraft,
      missions,
      selectedAircraftId,
      selectedMissionId,
      geofences: geofenceResult.status === 'fulfilled' ? geofenceResult.value : [],
      geofenceError: geofenceResult.status === 'rejected'
        ? geofenceResult.reason instanceof Error ? geofenceResult.reason.message : 'Authoritative geofences are unavailable.'
        : null,
      devices: devicesResult.status === 'fulfilled' ? devicesResult.value : null,
      loading: false,
      loadedAt: Date.now(),
      error: null,
    });
  },
  replaceRfDetection: (detection) => set((state) => ({ rf: state.rf.map((item) => item.id === detection.id ? detection : item) })),
  loadGeofences: async (token) => {
    try {
      const geofences = await api.listGeofences(token);
      set({ geofences, geofenceError: null });
    } catch (error) {
      set({ geofences: [], geofenceError: error instanceof Error ? error.message : 'Backend geofences are unavailable.' });
    }
  },
  loadMissionData: async (missionId, token) => {
    try {
      const [telemetry, rf, camera, events] = await Promise.all([
        api.telemetry(missionId, token),
        api.rfDetections(missionId, token),
        api.cameraDetections(missionId, token),
        api.missionEvents(missionId, token),
      ]);
      const current = get();
      if (current.selectedMissionId !== missionId) return;
      const recordsBySequence = new Map(telemetry.map((record) => [record.seq, record]));
      current.telemetry.forEach((record) => recordsBySequence.set(record.seq, record));
      const rfById = new Map(rf.map((detection) => [detection.id, detection]));
      current.rf.forEach((detection) => rfById.set(detection.id, detection));
      const cameraById = new Map(camera.map((detection) => [detection.id, detection]));
      current.camera.forEach((detection) => cameraById.set(detection.id, detection));
      set({
        telemetry: [...recordsBySequence.values()].sort((a, b) => a.t - b.t || a.seq - b.seq).slice(-10000),
        rf: [...rfById.values()].slice(-1000),
        camera: [...cameraById.values()].slice(-1000),
        events,
        error: null,
      });
    } catch (error) {
      if (get().selectedMissionId !== missionId) return;
      set({ error: error instanceof Error ? error.message : 'Could not recover mission history.' });
    }
  },
  selectAircraft: (id) => {
    const aircraft = get().aircraft.find((item) => item.id === id);
    const missionId = aircraft?.missionId ?? null;
    set({
      selectedAircraftId: id,
      selectedMissionId: missionId,
      telemetry: EMPTY,
      rf: [],
      camera: [],
      events: [],
      lastMessageAt: null,
    });
  },
  selectMission: (id) => {
    const mission = get().missions.find((item) => item.id === id);
    set({
      selectedMissionId: id,
      selectedAircraftId: mission?.assignedAircraft ?? null,
      telemetry: EMPTY,
      rf: [],
      camera: [],
      events: [],
      lastMessageAt: null,
    });
  },
  setStreamState: (streamState) => set({ streamState }),
  setStreamError: (streamError) => set({ streamError }),
  applyTelemetry: (missionId, records) => {
    const state = get();
    if (!records.length) return;
    const mission = state.missions.find((item) => item.id === missionId);
    const aircraftId = mission?.assignedAircraft;
    const latest = records.reduce((newest, record) => record.t > newest.t ? record : newest);
    const timestamp = latest ? new Date(latest.t).toISOString() : null;
    const aircraft = state.aircraft.map((item) => {
      const currentTime = item.lastTelemetryAt ? Date.parse(item.lastTelemetryAt) : Number.NEGATIVE_INFINITY;
      const currentSequence = item.sequence ?? -1;
      if (item.id !== aircraftId || !latest || (Number.isFinite(currentTime)
        && (currentTime > latest.t || (currentTime === latest.t && currentSequence >= latest.seq)))) return item;
      return {
      ...item,
      lastTelemetryAt: timestamp,
      sequence: latest.seq,
      latitude: latest.lat,
      longitude: latest.lng,
      altitudeM: latest.alt,
      headingDeg: latest.heading,
      speedMps: latest.speed,
      batteryPct: latest.battery,
      voltageV: latest.voltage,
      computeTempC: latest.tempC,
      lteDbm: latest.lteDbm,
      };
    });
    let telemetry = state.telemetry;
    if (state.selectedMissionId === missionId) {
      const recordsBySequence = new Map(state.telemetry.map((record) => [record.seq, record]));
      records.forEach((record) => recordsBySequence.set(record.seq, record));
      telemetry = [...recordsBySequence.values()].sort((a, b) => a.t - b.t || a.seq - b.seq).slice(-10000);
    }
    set({ aircraft, telemetry, lastMessageAt: Date.now() });
  },
  applyDetections: (missionId, rf, camera) => {
    if (get().selectedMissionId !== missionId) return;
    const state = get();
    set({
      rf: [...state.rf, ...rf].slice(-1000),
      camera: [...state.camera, ...camera].slice(-1000),
      lastMessageAt: Date.now(),
    });
  },
  applyAircraftStatus: (update) => {
    const state = get();
    if (!state.aircraft.some((item) => item.id === update.aircraftId)) return;
    set({
      aircraft: state.aircraft.map((item) => {
        if (item.id !== update.aircraftId) return item;
        const current = item.heartbeatAt ? Date.parse(item.heartbeatAt) : Number.NEGATIVE_INFINITY;
        const incoming = update.heartbeatAt ? Date.parse(update.heartbeatAt) : Date.now();
        if (Number.isFinite(current) && current > incoming) return item;
        return {
          ...item, connectionState: update.linkState, heartbeatAt: update.heartbeatAt, armed: update.armed,
          flightMode: update.flightMode, gpsFix: update.gpsFix, batteryHealthy: update.batteryHealthy, failsafeFlags: update.failsafeFlags,
        };
      }),
    });
  },
}));
