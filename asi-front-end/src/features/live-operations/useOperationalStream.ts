import { useEffect } from 'react';
import { api, ApiError } from '../../services/api';
import type { CameraDetection, RFDetection, TelemetryRecord } from '../../types';
import { useOperationsStore, type AircraftStatusUpdate } from '../../store/operationsStore';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

function telemetryRecords(value: unknown): TelemetryRecord[] {
  if (!Array.isArray(value)) throw new Error('Telemetry batch is not an array.');
  return value.map((item): TelemetryRecord => {
    if (!isObject(item)) throw new Error('Telemetry record is malformed.');
    const seq = number(item.seq), t = number(item.t), lat = number(item.lat), lng = number(item.lng);
    const alt = number(item.alt), heading = number(item.heading), speed = number(item.speed), battery = number(item.battery);
    const voltage = number(item.voltage), tempC = number(item.tempC);
    const rawSource = item.source;
    const source: TelemetryRecord['source'] | null = rawSource === 'live' || rawSource === 'recovered' || rawSource === 'historical'
      ? rawSource : null;
    const rawLteDbm = item.lteDbm;
    const lteDbm = rawLteDbm == null ? null : number(rawLteDbm);
    if (seq === null || t === null || lat === null || lng === null || alt === null || heading === null || speed === null
      || battery === null || voltage === null || tempC === null || source === null
      || (rawLteDbm != null && lteDbm === null)) throw new Error('Telemetry record has invalid fields.');
    return { seq, t, lat, lng, alt, heading, speed, battery, voltage, tempC, lteDbm, source };
  });
}

function rfDetections(value: unknown): RFDetection[] {
  if (!Array.isArray(value)) throw new Error('RF detection batch is not an array.');
  return value.map((item): RFDetection => {
    if (!isObject(item)) throw new Error('RF detection is malformed.');
    const freqMHz = number(item.freqMHz), dbm = number(item.dbm), lat = number(item.lat), lng = number(item.lng);
    const t = number(item.t), confidence = number(item.confidence);
    if (typeof item.id !== 'string' || typeof item.classification !== 'string'
      || (item.status !== 'reviewed' && item.status !== 'new') || freqMHz === null || dbm === null || lat === null
      || lng === null || t === null || confidence === null) throw new Error('RF detection has invalid fields.');
    return { id: item.id, freqMHz, dbm, lat, lng, t, confidence, classification: item.classification, status: item.status,
      source: item.source === 'operator' ? 'operator' : 'aircraft', recordedBy: optionalText(item.recordedBy) };
  });
}

const LINK_STATES = ['connected', 'disconnected', 'unknown', 'stale'] as const;
const optionalBool = (value: unknown): boolean | null => typeof value === 'boolean' ? value : null;
const optionalText = (value: unknown): string | null => typeof value === 'string' ? value : null;

/** Parses a backend `aircraftStatus` message. These messages carry no missionId; they are scoped by aircraft. */
export function aircraftStatus(payload: Record<string, unknown>): AircraftStatusUpdate | null {
  if (payload.type !== 'aircraftStatus' || typeof payload.aircraftId !== 'string') return null;
  const linkState = LINK_STATES.find((state) => state === payload.linkState);
  if (!linkState) return null;
  return {
    aircraftId: payload.aircraftId, linkState, heartbeatAt: optionalText(payload.heartbeatAt), armed: optionalBool(payload.armed),
    flightMode: optionalText(payload.flightMode), gpsFix: optionalText(payload.gpsFix), batteryHealthy: optionalBool(payload.batteryHealthy),
    failsafeFlags: Array.isArray(payload.failsafeFlags) ? payload.failsafeFlags : [],
  };
}

function cameraDetections(value: unknown): CameraDetection[] {
  if (!Array.isArray(value)) throw new Error('Camera detection batch is not an array.');
  return value.map((item): CameraDetection => {
    if (!isObject(item)) throw new Error('Camera detection is malformed.');
    const confidence = number(item.confidence), lat = number(item.lat), lng = number(item.lng), t = number(item.t);
    if (typeof item.id !== 'string' || typeof item.label !== 'string' || typeof item.mission !== 'string'
      || confidence === null || lat === null || lng === null || t === null) throw new Error('Camera detection has invalid fields.');
    return { id: item.id, label: item.label, confidence, lat, lng, t, mission: item.mission,
      source: item.source === 'operator' ? 'operator' : 'aircraft', recordedBy: optionalText(item.recordedBy) };
  });
}

export function useOperationalStream(missionIds: string[], selectedMissionId: string | null, token: string | null) {
  const loadMissionData = useOperationsStore((state) => state.loadMissionData);
  const setStreamState = useOperationsStore((state) => state.setStreamState);
  const setStreamError = useOperationsStore((state) => state.setStreamError);
  const applyTelemetry = useOperationsStore((state) => state.applyTelemetry);
  const applyDetections = useOperationsStore((state) => state.applyDetections);
  const applyAircraftStatus = useOperationsStore((state) => state.applyAircraftStatus);

  const missionIdsKey = [...new Set(missionIds)].join('|');
  useEffect(() => {
    const activeMissionIds = missionIdsKey ? missionIdsKey.split('|') : [];
    if (!token || !activeMissionIds.length) {
      setStreamState('offline');
      setStreamError(null);
      if (selectedMissionId && token) void loadMissionData(selectedMissionId, token);
      return;
    }

    let active = true;
    const sockets = new Set<WebSocket>();
    const retryTimers = new Set<number>();
    const attempts = new Map<string, number>();
    const recover = () => {
      if (selectedMissionId) void loadMissionData(selectedMissionId, token);
    };
    const connect = async (missionId: string) => {
      if (!active) return;
      if (missionId === selectedMissionId) setStreamState(attempts.has(missionId) ? 'reconnecting' : 'connecting');
      try {
        const { ticket } = await api.streamTicket(missionId, token);
        if (!active) return;
        const next = new WebSocket(api.streamSocketUrl(missionId, ticket));
        sockets.add(next);
        next.onopen = () => {
          if (!active) { next.close(); return; }
          attempts.set(missionId, 0);
          if (missionId === selectedMissionId) {
            setStreamState('live');
            setStreamError(null);
          }
          setStreamError(null);
        };
        next.onmessage = (event) => {
          try {
            const payload: unknown = JSON.parse(String(event.data));
            if (!isObject(payload)) return;
            const status = aircraftStatus(payload);
            if (status) { applyAircraftStatus(status); return; }
            if (payload.missionId !== missionId) return;
            const records = telemetryRecords(payload.telemetry);
            if (records.length) applyTelemetry(missionId, records);
            applyDetections(missionId, rfDetections(payload.rfDetections), cameraDetections(payload.cameraDetections));
          } catch (error) {
            setStreamError(error instanceof Error ? error.message : 'Could not parse live telemetry message.');
            console.error('Could not parse live telemetry message.', error);
          }
        };
        next.onerror = () => next.close();
        next.onclose = () => {
          sockets.delete(next);
          if (!active) return;
          if (missionId === selectedMissionId) {
            setStreamState('reconnecting');
            setStreamError('Telemetry stream disconnected; reconnecting.');
            recover();
          }
          const attempt = attempts.get(missionId) ?? 0;
          const delay = Math.min(30_000, 1_000 * (2 ** Math.min(attempt, 5)));
          attempts.set(missionId, attempt + 1);
          const timer = window.setTimeout(() => {
            retryTimers.delete(timer);
            void connect(missionId);
          }, delay);
          retryTimers.add(timer);
        };
      } catch (error) {
        if (!active) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          if (missionId === selectedMissionId) {
            setStreamState('authentication-error');
            setStreamError('Stream authentication or mission authorization failed. Sign in again or select an authorized mission.');
          }
          return;
        }
        if (missionId === selectedMissionId) {
          setStreamState('reconnecting');
          setStreamError(error instanceof Error ? error.message : 'Could not establish the telemetry stream.');
        }
        const attempt = attempts.get(missionId) ?? 0;
        const delay = Math.min(30_000, 1_000 * (2 ** Math.min(attempt, 5)));
        attempts.set(missionId, attempt + 1);
        const timer = window.setTimeout(() => {
          retryTimers.delete(timer);
          void connect(missionId);
        }, delay);
        retryTimers.add(timer);
        console.error('Could not establish the authenticated telemetry stream.', error);
      }
    };

    recover();
    if (selectedMissionId && activeMissionIds.includes(selectedMissionId)) setStreamState('connecting');
    else setStreamState('offline');
    for (const missionId of activeMissionIds) void connect(missionId);
    return () => {
      active = false;
      for (const timer of retryTimers) window.clearTimeout(timer);
      for (const socket of sockets) socket.close();
      setStreamState('offline');
      setStreamError(null);
    };
  }, [missionIdsKey, selectedMissionId, token, loadMissionData, setStreamState, setStreamError, applyTelemetry, applyDetections, applyAircraftStatus]);
}
