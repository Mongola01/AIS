import { describe, expect, it } from 'vitest';
import type { GeofenceResponse } from '../services/api';
import type { Waypoint } from '../types';
import { analyzeRouteGeofences, segmentIntersectsGeofence } from '../features/mission-planning/geofenceAnalysis';

const point = (id: string, lat: number, lng: number, altitude = 50): Waypoint => ({
  id, lat, lng, altitude, speed: 10, loiter: 0, rfStartMHz: 100, rfEndMHz: 200,
});
const fence = (overrides: Partial<GeofenceResponse> = {}): GeofenceResponse => ({
  id: 'zone-1', name: 'Test Zone', type: 'restricted', shape: 'polygon',
  points: [{ lat: -0.01, lng: -0.01 }, { lat: -0.01, lng: 0.01 }, { lat: 0.01, lng: 0.01 }, { lat: 0.01, lng: -0.01 }],
  maxAltM: 100, authoritative: true, active: true, sourceAuthority: 'Test source', sourceVersion: 'v1', ...overrides,
});

describe('advisory route and geofence analysis', () => {
  it('detects a route segment crossing a polygon when both endpoints are outside', () => {
    const start = point('a', 0, -0.02), end = point('b', 0, 0.02);
    expect(segmentIntersectsGeofence(start, end, fence())).toBe(true);
    expect(analyzeRouteGeofences([start, end], [fence()]).findings[0]).toMatchObject({
      type: 'restricted-intersection', segment: 1, geofenceId: 'zone-1', authoritative: true,
    });
  });

  it('detects circle crossings including a tangent segment', () => {
    const circle = fence({ shape: 'circle', points: undefined, center: { lat: 0, lng: 0 }, radiusM: 1000 });
    expect(segmentIntersectsGeofence(point('a', 0.0089, -0.02), point('b', 0.0089, 0.02), circle)).toBe(true);
  });

  it('treats an authorized maximum altitude as inclusive and warns above it', () => {
    const authorized = fence({ type: 'authorized', points: [{ lat: -0.02, lng: -0.02 }, { lat: -0.02, lng: 0.02 }, { lat: 0.02, lng: 0.02 }, { lat: 0.02, lng: -0.02 }], maxAltM: 80 });
    const atLimit = analyzeRouteGeofences([point('a', 0, -0.005, 80), point('b', 0, 0.005, 80)], [authorized]);
    const aboveLimit = analyzeRouteGeofences([point('a', 0, -0.005, 80), point('b', 0, 0.005, 81)], [authorized]);
    expect(atLimit.findings.some((finding) => finding.type === 'altitude-limit')).toBe(false);
    expect(aboveLimit.findings.some((finding) => finding.type === 'altitude-limit')).toBe(true);
  });

  it('ignores reference boundaries (e.g. Malawi districts): they neither flag nor authorise a route', () => {
    const district = fence({ id: 'mw-mw206', name: 'Lilongwe District', type: 'reference', authoritative: false, maxAltM: 0 });
    const crossing = [point('a', 0, -0.02), point('b', 0, 0.02)];
    const onlyReference = analyzeRouteGeofences(crossing, [district]);
    expect(onlyReference.findings).toEqual([]);
    expect(onlyReference.status).toBe('unknown');
    const authorized = fence({ id: 'auth', type: 'authorized', points: [{ lat: -0.05, lng: -0.05 }, { lat: -0.05, lng: 0.05 }, { lat: 0.05, lng: 0.05 }, { lat: 0.05, lng: -0.05 }] });
    const withAirspace = analyzeRouteGeofences(crossing, [authorized, district]);
    expect(withAirspace.status).toBe('known');
    expect(withAirspace.findings.some((finding) => finding.geofenceId === 'mw-mw206')).toBe(false);
  });

  it('ignores inactive shapes and marks an empty or unavailable dataset unknown', () => {
    expect(analyzeRouteGeofences([point('a', 0, 0), point('b', 0, 0.001)], [fence({ active: false })]).status).toBe('unknown');
    expect(analyzeRouteGeofences([point('a', 0, 0), point('b', 0, 0.001)], []).status).toBe('unknown');
    expect(analyzeRouteGeofences([point('a', 0, 0), point('b', 0, 0.001)], null, true).message).toMatch(/does not mean clear airspace/);
  });

  it('marks non-authoritative-only and malformed geofence sets incomplete', () => {
    expect(analyzeRouteGeofences([point('a', 0, 0), point('b', 0, 0.001)], [fence({ authoritative: false })]).status).toBe('incomplete');
    expect(analyzeRouteGeofences([point('a', 0, 0), point('b', 0, 0.001)], [fence({ points: [{ lat: 100, lng: 0 }] })]).status).toBe('incomplete');
  });
});
