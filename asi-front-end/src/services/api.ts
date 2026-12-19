import type { Role } from '../types';
import type { CameraDetection, MissionEvent, RFDetection, TelemetryRecord } from '../types';

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '/api/v1').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

async function responseError(response: Response): Promise<ApiError> {
  let message = `Request failed (${response.status}).`;
  const body = await response.text();
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === 'object' && parsed !== null) {
        const value = parsed as { detail?: unknown; error?: unknown; message?: unknown; title?: unknown };
        const detail = value.detail ?? value.error ?? value.message ?? value.title;
        if (typeof detail === 'string') message = detail;
      }
    } catch {
      message = body;
    }
  }
  return new ApiError(message, response.status);
}

/**
 * Called when an authenticated request is answered with 401: the session has expired or was revoked.
 * The auth store registers a handler that ends the session; the token never leaves memory.
 */
let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(handler: (() => void) | null) { unauthorizedHandler = handler; }

async function request<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  if (!response.ok) {
    if (response.status === 401 && token) unauthorizedHandler?.();
    throw await responseError(response);
  }
  if (response.status === 204) return undefined as T;
  const body = await response.text();
  return body ? JSON.parse(body) as T : undefined as T;
}

export interface LoginResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  name: string;
  role: Role;
}

export interface MissionDraftPayload {
  polygon: { lat: number; lng: number }[];
  waypoints: {
    id: string; lat: number; lng: number; altitude: number; speed: number; loiter: number;
    rfStartMHz: number; rfEndMHz: number;
  }[];
  params: {
    spacing: number; altitude: number; speed: number; loiter: number;
    rfStartMHz: number; rfEndMHz: number;
  };
}

export interface MissionResponse {
  id: string;
  status: string;
  assignedAircraft?: string;
  polygon: MissionDraftPayload['polygon'];
  waypoints: MissionDraftPayload['waypoints'];
  params: MissionDraftPayload['params'];
  validation?: { valid?: boolean; checks?: ValidationResponse[] };
  /** Record metadata (ISO-8601). Older backends omit these. */
  createdAt?: string;
  updatedAt?: string;
  submittedAt?: string;
  /** False when the operator can read but not change the mission (analysts see every mission). */
  ownedByMe?: boolean;
}

/** Link state as classified by the backend from the aircraft heartbeat. */
export type AircraftLinkState = 'connected' | 'stale' | 'disconnected' | 'unknown';

export interface AircraftResponse {
  id: string;
  missionId: string | null;
  missionStatus: string | null;
  lastTelemetryAt: string | null;
  /* Vehicle status reported by the aircraft agent (all optional: absent until the agent reports). */
  connectionState?: AircraftLinkState | null;
  heartbeatAt?: string | null;
  armed?: boolean | null;
  flightMode?: string | null;
  gpsFix?: string | null;
  batteryHealthy?: boolean | null;
  failsafeFlags?: unknown[] | null;
  altitudeReference?: string | null;
  sequence?: number;
  latitude?: number;
  longitude?: number;
  altitudeM?: number;
  headingDeg?: number;
  speedMps?: number;
  batteryPct?: number;
  voltageV?: number;
  computeTempC?: number;
  lteDbm?: number | null;
}

export interface ValidationResponse {
  id: string;
  label: string;
  status: 'passed' | 'warning' | 'failed';
  detail: string;
  waypointIds: string[];
}

export interface GeofenceResponse {
  id: string;
  name: string;
  type: 'authorized' | 'restricted' | 'reference';
  shape: 'polygon' | 'circle';
  points?: { lat: number; lng: number }[];
  center?: { lat: number; lng: number };
  radiusM?: number;
  maxAltM: number;
  authoritative: boolean;
  active: boolean;
  sourceAuthority: string;
  sourceVersion: string;
}

export interface GeofenceWriteRequest {
  name: string;
  type: 'authorized' | 'restricted' | 'reference';
  shape: 'polygon' | 'circle';
  points?: { lat: number; lng: number }[];
  center?: { lat: number; lng: number };
  radiusM?: number;
  maxAltM: number;
  sourceAuthority: string;
  sourceVersion: string;
}

export interface QueuedCommand {
  id: string;
  type: 'loiter' | 'rtl' | 'abort';
  status: string;
  priority: number;
  /** Aircraft-reported reason code when status is "rejected" (see DEVICE_API.md). */
  rejectionReason?: string | null;
  createdAt?: string;
  expiresAt?: string;
}

/** A registered aircraft identity from GET /devices. Never carries key material. */
export interface DeviceResponse {
  id: string; registered: boolean; connectionState: AircraftLinkState; heartbeatAt: string | null;
  armed?: boolean | null; flightMode?: string | null; gpsFix?: string | null; batteryHealthy?: boolean | null;
  failsafeFlags: unknown[]; activeMissions: number;
}
export interface AuditEvent {
  id: string; occurredAt: string; eventType: string; subjectType: string; subjectId: string | null;
  outcome: 'success' | 'failure' | 'denied'; actor: string | null; actorRole: string | null; correlationId: string;
  details: Record<string, unknown>;
}
export interface AuditPage { events: AuditEvent[]; nextBefore: string | null }
export interface AuditQuery { subjectType?: string; subjectId?: string; eventType?: string; outcome?: string; before?: string; limit?: number }
export interface SigningKey { algorithm: string; purpose: string; keyId: string; publicKey: string }
export interface SigningKeys extends Partial<SigningKey> { keys?: SigningKey[] }
export interface StreamTicketResponse { ticket: string; expiresIn: number }
export interface PlaceSearchResult { id: string; label: string; lat: number; lng: number; attribution: string }
export interface ReadinessResponse { status: 'UP' | 'DOWN'; checks: { database: 'UP' | 'DOWN' } }

export const api = {
  login: (username: string, password: string, code: string) =>
    request<LoginResponse>('/auth/login', { method: 'POST', body: JSON.stringify({ username, password, code }) }),
  listMissions: (token: string) => request<MissionResponse[]>('/missions', {}, token),
  listAircraft: (token: string) => request<AircraftResponse[]>('/aircraft', {}, token),
  streamTicket: (missionId: string, token: string) =>
    request<{ ticket: string; expiresIn: number }>('/stream/ticket', { method: 'POST', body: JSON.stringify({ missionId }) }, token),
  streamSocketUrl: (missionId: string, ticket: string) => {
    const base = new URL(API_BASE, window.location.origin);
    base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    base.pathname = `${base.pathname.replace(/\/$/, '')}/stream`;
    base.search = new URLSearchParams({ missionId, ticket }).toString();
    return base.toString();
  },
  searchPlaces: (query: string, token: string) =>
    request<PlaceSearchResult[]>(`/places/search?q=${encodeURIComponent(query)}`, {}, token),
  createMission: (payload: MissionDraftPayload, token: string) =>
    request<MissionResponse>('/missions', { method: 'POST', body: JSON.stringify(payload) }, token),
  updateMission: (id: string, payload: MissionDraftPayload, token: string) =>
    request<MissionResponse>(`/missions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }, token),
  validateMission: (id: string, token: string) =>
    request<{ id: string; valid: boolean; status: string; checks: ValidationResponse[] }>(`/missions/${encodeURIComponent(id)}/validate`, { method: 'POST' }, token),
  submitMission: (id: string, token: string) =>
    request<{ id: string; status: string }>(`/missions/${encodeURIComponent(id)}/submit`, { method: 'POST' }, token),
  assignMission: (id: string, aircraftId: string, token: string) =>
    request<{ missionId: string; aircraftId: string; status: string }>(`/missions/${encodeURIComponent(id)}/assign`, {
      method: 'POST', body: JSON.stringify({ aircraftId }),
    }, token),
  queueCommand: (missionId: string, type: QueuedCommand['type'], requestId: string, token: string) =>
    request<QueuedCommand>('/commands', { method: 'POST', body: JSON.stringify({ missionId, type, requestId }) }, token),
  listCommands: (missionId: string, token: string) =>
    request<QueuedCommand[]>(`/commands?missionId=${encodeURIComponent(missionId)}`, {}, token),
  telemetry: (missionId: string, token: string) =>
    request<TelemetryRecord[]>(`/telemetry/missions/${encodeURIComponent(missionId)}`, {}, token),
  rfDetections: (missionId: string, token: string) =>
    request<RFDetection[]>(`/telemetry/missions/${encodeURIComponent(missionId)}/rf`, {}, token),
  recordRfDetection: (missionId: string, payload: { freqMHz: number; dbm: number; classification: string; confidence: number; lat: number; lng: number; t: number }, token: string) =>
    request<RFDetection>(`/telemetry/missions/${encodeURIComponent(missionId)}/rf`, { method: 'POST', body: JSON.stringify(payload) }, token),
  cameraDetections: (missionId: string, token: string) =>
    request<CameraDetection[]>(`/telemetry/missions/${encodeURIComponent(missionId)}/camera`, {}, token),
  recordCameraDetection: (missionId: string, payload: { label: string; confidence: number; lat: number; lng: number; t: number }, token: string) =>
    request<CameraDetection>(`/telemetry/missions/${encodeURIComponent(missionId)}/camera`, { method: 'POST', body: JSON.stringify(payload) }, token),
  missionEvents: (missionId: string, token: string) =>
    request<MissionEvent[]>(`/telemetry/missions/${encodeURIComponent(missionId)}/events`, {}, token),
  getMission: (id: string, token: string) => request<MissionResponse>(`/missions/${encodeURIComponent(id)}`, {}, token),
  cancelMission: (id: string, token: string) =>
    request<{ missionId: string; status: 'cancelled' }>(`/missions/${encodeURIComponent(id)}/cancel`, { method: 'POST' }, token),
  reviewRfDetection: (missionId: string, detectionId: string, token: string) =>
    request<RFDetection>(`/telemetry/missions/${encodeURIComponent(missionId)}/rf/${encodeURIComponent(detectionId)}/review`, { method: 'POST' }, token),
  listDevices: (token: string) => request<DeviceResponse[]>('/devices', {}, token),
  auditEvents: (query: AuditQuery, token: string) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value));
    const qs = params.toString();
    return request<AuditPage>(`/audit-events${qs ? `?${qs}` : ''}`, {}, token);
  },
  /** Public mission-signing verification key (no authentication needed; never a private key). */
  signingKeys: () => request<SigningKeys>('/signing/keys'),
  listGeofences: (token: string) => request<GeofenceResponse[]>('/geofences', {}, token),
  upsertGeofence: (id: string, payload: GeofenceWriteRequest, token: string) =>
    request<Record<string, unknown>>(`/geofences/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }, token),
  deleteGeofence: (id: string, token: string) =>
    request<void>(`/geofences/${encodeURIComponent(id)}`, { method: 'DELETE' }, token),
  health: () => request<{ status: string }>('/health'),
  readiness: (token: string) => request<ReadinessResponse>('/health/ready', {}, token),
  report: (missionId: string, token: string) =>
    request<Record<string, unknown>>(`/reports/${encodeURIComponent(missionId)}`, {}, token),
  exportReport: async (missionId: string, format: 'pdf' | 'csv' | 'json', token: string): Promise<Blob> => {
    const response = await fetch(`${API_BASE}/reports/${encodeURIComponent(missionId)}/export?format=${format}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      if (response.status === 401) unauthorizedHandler?.();
      throw await responseError(response);
    }
    return response.blob();
  },
};
