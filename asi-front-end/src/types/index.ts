export interface LatLng { lat: number; lng: number }
export type Role = 'mission_commander' | 'spectrum_analyst';
export interface User { name: string; role: Role }

export interface Waypoint {
  id: string; lat: number; lng: number;
  altitude: number; speed: number; loiter: number;
  rfStartMHz: number; rfEndMHz: number;
}
export interface MissionParams {
  spacing: number; altitude: number; speed: number; loiter: number;
  rfStartMHz: number; rfEndMHz: number;
}
export type MissionStatus = 'draft' | 'validating' | 'ready' | 'submitted' | 'completed' | 'aborted';

export interface Geofence {
  id: string; name: string; type: 'authorized' | 'restricted' | 'reference';
  shape: 'polygon' | 'circle'; points: LatLng[];
  center?: LatLng; radiusM?: number; maxAltM: number;
}
export interface Hotspot { id: string; label: string; center: LatLng; radiusM: number }

export type CheckStatus = 'passed' | 'warning' | 'failed';
export interface ValidationCheck {
  id: string; label: string; status: CheckStatus; detail: string; waypointIds: string[];
}
export interface MissionDraft {
  polygon: LatLng[]; waypoints: Waypoint[]; params: MissionParams;
}

export interface TelemetryRecord {
  seq: number; t: number; // t = UTC epoch ms
  lat: number; lng: number; alt: number; heading: number; speed: number;
  battery: number; voltage: number; tempC: number; lteDbm: number | null;
  source: 'live' | 'recovered' | 'historical';
}
export interface RFDetection {
  id: string; freqMHz: number; dbm: number; lat: number; lng: number; t: number; confidence: number;
  classification: string; status: 'new' | 'reviewed';
  source?: 'aircraft' | 'operator'; recordedBy?: string | null;
  /** Set by the backend when an operator marks the detection reviewed. */
  reviewedAt?: string; reviewedBy?: string | null;
}
export interface CameraDetection {
  id: string; label: string;
  confidence: number; lat: number; lng: number; t: number; mission: string;
  source?: 'aircraft' | 'operator'; recordedBy?: string | null;
}
export interface MissionEvent { id: number; t: number; level: 'info' | 'ok' | 'warn' | 'crit'; text: string }
