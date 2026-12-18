import { beforeEach, describe, expect, it } from 'vitest';
import { hasPermission, ROLE_PERMISSIONS } from '../services/permissions';
import { generateSurveyGrid } from '../features/mission-planning/surveyGrid';
import { validateMission, hasFailure } from '../features/mission-planning/validation';
import { canTransition, transition } from '../features/mission-planning/lifecycle';
import { parseDraft } from '../services/storage/draftSchema';
import { DEFAULT_PARAMS, DEMO_GEOFENCES, demoPolygon } from '../data/mock';
import { pointInPolygon } from '../utils/geo';
import { useAuthStore } from '../store/authStore';
import { useMissionStore } from '../store/missionStore';
import type { Waypoint } from '../types';

const wp = (id: string, lat: number, lng: number, o: Partial<Waypoint> = {}): Waypoint =>
  ({ id, lat, lng, altitude: 80, speed: 8, loiter: 10, rfStartMHz: 100, rfEndMHz: 6000, ...o });
const asRole = (role: 'mission_commander' | 'spectrum_analyst') =>
  useAuthStore.setState({ stage: 'authenticated', user: { name: 'Test', role } });

describe('permissions', () => {
  it('gives commander and analyst different permissions', () => {
    expect(hasPermission('mission_commander', 'mission:approve')).toBe(true);
    expect(hasPermission('spectrum_analyst', 'mission:approve')).toBe(false);
    expect(hasPermission('spectrum_analyst', 'mission:abort')).toBe(false);
    expect(hasPermission('spectrum_analyst', 'rf:export')).toBe(true);
    expect(hasPermission(undefined, 'mission:view')).toBe(false);
    expect(ROLE_PERMISSIONS.mission_commander).not.toEqual(ROLE_PERMISSIONS.spectrum_analyst);
  });
});

describe('survey grid', () => {
  const poly = demoPolygon('valid');
  it('keeps every waypoint inside the polygon and alternates direction', () => {
    const pts = generateSurveyGrid(poly, { spacingM: 40 });
    expect(pts.length).toBeGreaterThan(10);
    expect(pts.every((p) => pointInPolygon(p, poly))).toBe(true);
    expect(pts[0].lng).toBeLessThan(pts[1].lng); // first line runs west->east
  });
  it('adds waypoints near hotspots', () => {
    const base = generateSurveyGrid(poly, { spacingM: 40 }).length;
    const dense = generateSurveyGrid(poly, { spacingM: 40, hotspots: [{ id: 'h', label: 'h', center: { lat: -13.9205, lng: 33.791 }, radiusM: 150 }] }).length;
    expect(dense).toBeGreaterThan(base);
  });
  it('rejects bad spacing and polygons', () => {
    expect(() => generateSurveyGrid(poly, { spacingM: NaN })).toThrow(RangeError);
    expect(() => generateSurveyGrid(poly, { spacingM: 1 })).toThrow(RangeError);
    expect(() => generateSurveyGrid(poly.slice(0, 2), { spacingM: 40 })).toThrow(RangeError);
  });
});

describe('mission validation & geofence', () => {
  const input = (wps: Waypoint[]) => ({ polygon: demoPolygon('valid'), waypoints: wps, geofences: DEMO_GEOFENCES, params: DEFAULT_PARAMS });
  it('passes a compliant short route', () => {
    const c = validateMission(input([wp('a', -13.9200, 33.7880), wp('b', -13.9210, 33.7900)]));
    expect(hasFailure(c)).toBe(false);
  });
  it('flags waypoints outside the authorized zone', () => {
    const c = validateMission(input([wp('a', -13.9200, 33.7880), wp('b', -13.9200, 33.8200)]));
    expect(c.find((x) => x.id === 'geofence')?.waypointIds).toEqual(['b']);
  });
  it('flags restricted-zone intersection along a segment', () => {
    const c = validateMission(input([wp('a', -13.9180, 33.7940), wp('b', -13.9180, 33.8020)]));
    expect(c.find((x) => x.id === 'restricted')?.status).toBe('failed');
  });
  it('flags altitude, NaN coordinates and incomplete missions', () => {
    expect(validateMission(input([wp('a', -13.92, 33.79, { altitude: 150 }), wp('b', -13.921, 33.791)])).find((x) => x.id === 'altitude')?.status).toBe('failed');
    expect(validateMission(input([wp('a', NaN, 33.79), wp('b', -13.921, 33.791)])).find((x) => x.id === 'coords')?.status).toBe('failed');
    expect(hasFailure(validateMission(input([])))).toBe(true);
  });
  it('does not claim an endurance reserve result without a verified aircraft profile', () => {
    // Since 27e6260 the reserve is not estimated (no verified endurance profile), so even a
    // very long route reports "not evaluated" as a warning instead of a guessed pass/fail.
    const c = validateMission(input([wp('a', -13.92, 33.785), wp('b', -13.92, 33.80, { loiter: 900 })]));
    const rtl = c.find((x) => x.id === 'rtl');
    expect(rtl?.status).toBe('warning');
    expect(rtl?.detail ?? '').toMatch(/Not evaluated/);
  });
});

describe('lifecycle', () => {
  it('allows only valid transitions', () => {
    expect(transition('draft', 'validating')).toBe('validating');
    expect(canTransition('draft', 'submitted')).toBe(false);
    expect(() => transition('completed', 'draft')).toThrow();
  });
});

describe('draft persistence schema', () => {
  const good = { version: 1, polygon: demoPolygon('valid'), waypoints: [wp('a', -13.92, 33.79)], params: DEFAULT_PARAMS };
  it('accepts valid and rejects corrupted/incompatible data', () => {
    expect(parseDraft(good)).not.toBeNull();
    expect(parseDraft({ ...good, version: 99 })).toBeNull();
    expect(parseDraft({ ...good, waypoints: [{ id: 'x', lat: 'bad' }] })).toBeNull();
    expect(parseDraft({ ...good, polygon: [{ lat: 500, lng: 0 }] })).toBeNull();
    expect(parseDraft('garbage')).toBeNull();
  });
});

describe('mission store enforcement', () => {
  beforeEach(() => { asRole('mission_commander'); useMissionStore.getState().clearMission(); useMissionStore.setState({ status: 'draft', checks: null, params: DEFAULT_PARAMS }); });
  it('blocks submission when validation fails', () => {
    const s = useMissionStore.getState();
    s.loadDemo('blocked'); useMissionStore.getState().generateGrid(); useMissionStore.getState().runValidation();
    expect(useMissionStore.getState().status).toBe('draft');
    useMissionStore.getState().submit();
    expect(useMissionStore.getState().status).not.toBe('submitted');
  });
  it('allows submission after a passing validation', () => {
    useMissionStore.getState().loadDemo('valid'); useMissionStore.getState().generateGrid(); useMissionStore.getState().runValidation();
    expect(useMissionStore.getState().status).toBe('ready');
    useMissionStore.getState().submit();
    expect(useMissionStore.getState().status).toBe('submitted');
  });
  it('prevents the analyst from editing or approving via the store', () => {
    asRole('spectrum_analyst');
    useMissionStore.getState().loadDemo('valid');
    expect(useMissionStore.getState().polygon).toHaveLength(0);
    useMissionStore.setState({ status: 'ready', checks: [] });
    useMissionStore.getState().submit();
    expect(useMissionStore.getState().status).toBe('ready');
  });
  it('rejects invalid waypoint field values', () => {
    useMissionStore.getState().addWaypoint({ lat: -13.92, lng: 33.79 });
    const id = useMissionStore.getState().waypoints[0].id;
    expect(useMissionStore.getState().updateWaypoint(id, { altitude: NaN })).toMatch(/Altitude/);
    expect(useMissionStore.getState().updateWaypoint(id, { rfStartMHz: 50 })).toMatch(/RF start/);
    expect(useMissionStore.getState().updateWaypoint(id, { lat: 200 })).toMatch(/Latitude/);
  });
});
