import type { Geofence, Hotspot, LatLng, MissionParams } from '../types';

export const DEMO_CENTER: LatLng = { lat: -13.9208, lng: 33.7913 }; // Area 43, Lilongwe (demo)
export const DEFAULT_PARAMS: MissionParams = { spacing: 40, altitude: 80, speed: 8, loiter: 1, rfStartMHz: 100, rfEndMHz: 6000 };

/** DEMO / SIMULATED zones. Not official MACRA or Civil Aviation boundaries. */
export const DEMO_GEOFENCES: Geofence[] = [
  { id: 'gf-auth-43', name: 'Area 43 authorized zone (DEMO)', type: 'authorized', shape: 'polygon', maxAltM: 120,
    points: [{ lat: -13.9120, lng: 33.7820 }, { lat: -13.9120, lng: 33.8030 }, { lat: -13.9300, lng: 33.8030 }, { lat: -13.9300, lng: 33.7820 }] },
  { id: 'gf-res-02', name: 'R-02 restricted (DEMO)', type: 'restricted', shape: 'circle', maxAltM: 0, points: [],
    center: { lat: -13.9180, lng: 33.7985 }, radiusM: 220 },
];
export const DEMO_HOTSPOTS: Hotspot[] = [
  { id: 'hx-1', label: 'Historical RF anomaly zone (demo)', center: { lat: -13.9195, lng: 33.7900 }, radiusM: 110 },
  { id: 'hx-2', label: 'Historical RF anomaly zone (demo)', center: { lat: -13.9225, lng: 33.7940 }, radiusM: 90 },
];
const box = (n: number, s: number, w: number, e: number): LatLng[] => [
  { lat: n, lng: w }, { lat: n, lng: e }, { lat: s, lng: e }, { lat: s, lng: w }];
export const demoPolygon = (kind: 'valid' | 'blocked'): LatLng[] =>
  kind === 'valid' ? box(-13.9195, -13.9225, 33.7880, 33.7940) : box(-13.9150, -13.9230, 33.7940, 33.8100);
