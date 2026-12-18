import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../services/api';
import { useAuthStore } from '../store/authStore';
import { useOperationsStore } from '../store/operationsStore';
import { AuthFlow } from '../features/authentication/AuthFlow';
import { parseGeofenceForm } from '../features/operations/OperationalPages';
import { StatusBadge, Tabs } from '../components/ui';

vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: unknown }) => children, TileLayer: () => null, Polyline: () => null, Polygon: () => null, Circle: () => null,
  CircleMarker: () => null, Marker: () => null, Tooltip: () => null, ScaleControl: () => null, LayersControl: Object.assign(() => null, { BaseLayer: () => null }),
  useMap: () => ({ fitBounds: () => undefined }), useMapEvents: () => null,
}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const signIn = () => useAuthStore.setState({ stage: 'authenticated', accessToken: 'tok', user: { name: 'T', role: 'mission_commander' }, expiresAt: Date.now() + 600_000, endReason: null });

describe('session handling', () => {
  it('ends the session when the backend answers 401, and says why on the sign-in screen', async () => {
    signIn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"detail":"expired"}', { status: 401 })));
    await expect(api.listAircraft('tok')).rejects.toThrow('expired');
    expect(useAuthStore.getState().stage).toBe('anonymous');
    expect(useAuthStore.getState().accessToken).toBeNull();
    render(<AuthFlow />);
    expect(screen.getByText('The server ended your session.')).toBeInTheDocument();
  });
  it('does not end the session for unauthenticated calls such as a failed login', async () => {
    signIn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"detail":"bad code"}', { status: 401 })));
    await expect(api.login('a', 'b', '123456')).rejects.toThrow();
    expect(useAuthStore.getState().stage).toBe('authenticated');
  });
  it('records the expiry from expiresIn and explains an expired session', async () => {
    useAuthStore.setState({ stage: 'mfa', pendingCredentials: { username: 'op', password: 'pw' } });
    vi.spyOn(api, 'login').mockResolvedValue({ accessToken: 't', tokenType: 'Bearer', expiresIn: 600, name: 'op', role: 'mission_commander' });
    const before = Date.now();
    expect(await useAuthStore.getState().verifyMfa('123456')).toBeNull();
    const expiresAt = useAuthStore.getState().expiresAt!;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 600_000);
    useAuthStore.getState().endSession('expired');
    render(<AuthFlow />);
    expect(screen.getByText('Your session expired.')).toBeInTheDocument();
  });
});

describe('geofence form validation', () => {
  const base = { id: 'z1', name: 'Zone', type: 'authorized' as const, shape: 'polygon' as const, pointsText: '', centerLat: '', centerLng: '', radiusM: '500', maxAltM: '120', sourceAuthority: 'DCA', sourceVersion: '2026-1' };
  it('names the specific line that is wrong', () => {
    const { errors } = parseGeofenceForm({ ...base, pointsText: '-13.9, 33.7\n-13.9 33.8\n-13.95, 33.7' });
    expect(errors.points).toBe('Line 2 is not "latitude, longitude".');
  });
  it('rejects out-of-range coordinates and too few points', () => {
    expect(parseGeofenceForm({ ...base, pointsText: '-13.9, 33.7\n95, 33.8\n-13.95, 33.7' }).errors.points).toMatch(/Line 2 is outside/);
    expect(parseGeofenceForm({ ...base, pointsText: '-13.9, 33.7\n-13.95, 33.7' }).errors.points).toMatch(/at least 3 points; 2 entered/);
  });
  it('reports every missing required field at once', () => {
    const { errors, payload } = parseGeofenceForm({ ...base, id: '', name: '', sourceAuthority: '', sourceVersion: '', shape: 'circle', maxAltM: 'abc' });
    expect(payload).toBeUndefined();
    expect(Object.keys(errors).sort()).toEqual(['centerLat', 'centerLng', 'id', 'maxAltM', 'name', 'sourceAuthority', 'sourceVersion']);
  });
  it('builds a valid request', () => {
    const { payload } = parseGeofenceForm({ ...base, pointsText: '-13.9, 33.7\n-13.9, 33.8\n-13.95, 33.7' });
    expect(payload).toMatchObject({ name: 'Zone', maxAltM: 120, points: [{ lat: -13.9, lng: 33.7 }, { lat: -13.9, lng: 33.8 }, { lat: -13.95, lng: 33.7 }] });
  });
});

describe('accessible components', () => {
  it('status badges carry text, not colour alone', () => {
    render(<StatusBadge tone="crit" label="Disconnected" />);
    expect(screen.getByText('Disconnected')).toBeInTheDocument();
  });
  it('tabs follow the WAI-ARIA keyboard pattern', () => {
    const onChange = vi.fn();
    render(<Tabs label="Kind" value="a" onChange={onChange} tabs={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]} />);
    const a = screen.getByRole('tab', { name: 'A' });
    expect(a).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'B' })).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(a, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('b');
  });
});

describe('flight replay', () => {
  it('plays recorded telemetry with a working speed control and never invents positions', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signIn();
    const t0 = Date.parse('2026-12-05T10:00:00Z');
    const rec = (seq: number, s: number) => ({ seq, t: t0 + s * 1000, lat: -13.9 + seq / 1000, lng: 33.7, alt: 50, heading: 90, speed: 5, battery: 90, voltage: 16, tempC: 40, lteDbm: null, source: 'live' as const });
    vi.spyOn(api, 'telemetry').mockResolvedValue([rec(1, 0), rec(2, 2), rec(3, 4), rec(4, 120), rec(5, 122)]);
    useOperationsStore.setState({ missions: [{ id: 'm-1111111', status: 'completed', polygon: [], waypoints: [], params: { spacing: 1, altitude: 1, speed: 1, loiter: 0, rfStartMHz: 100, rfEndMHz: 200 } }], selectedMissionId: 'm-1111111' });
    const { default: History } = await import('../features/history/History');
    render(<MemoryRouter><History /></MemoryRouter>);
    expect(await screen.findByText('Record 1 of 5')).toBeInTheDocument();
    expect(screen.getByText('Gaps over 30 s').nextSibling).toHaveTextContent('1');
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    // 600 ms at 8x covers 4.8 s of recording: records at 0, 2 and 4 s.
    expect(screen.getByText('Record 3 of 5')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    // The 116 s gap is skipped rather than waited through in real time.
    await waitFor(() => expect(screen.getByText(/Record [45] of 5/)).toBeInTheDocument());
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText('Record 5 of 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument(); // stopped at the end
  });
});

describe('detections', () => {
  it('labels unverified detections and never shows a confirmed state without a backend review', async () => {
    signIn();
    useOperationsStore.setState({ missions: [{ id: 'm-2222222', status: 'submitted', assignedAircraft: 'asi-drone-001', polygon: [], waypoints: [], params: { spacing: 1, altitude: 1, speed: 1, loiter: 0, rfStartMHz: 100, rfEndMHz: 200 } }], selectedMissionId: 'm-2222222' });
    vi.spyOn(api, 'rfDetections').mockResolvedValue([
      { id: 'r1', freqMHz: 2437, dbm: -60, lat: -13.9, lng: 33.7, t: Date.now() - 5000, confidence: 0.8, classification: 'wifi', status: 'new' },
      { id: 'r2', freqMHz: 2437, dbm: -55, lat: -13.9, lng: 33.7, t: Date.now() - 1000, confidence: 0.6, classification: '', status: 'reviewed' },
    ]);
    vi.spyOn(api, 'cameraDetections').mockResolvedValue([]);
    const { default: RF } = await import('../features/rf-intelligence/RFIntelligence');
    render(<MemoryRouter><RF /></MemoryRouter>);
    expect(await screen.findByRole('cell', { name: 'wifi' })).toBeInTheDocument();
    expect(screen.getAllByText('Unverified').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Reviewed').length).toBeGreaterThan(0);
    expect(screen.getByRole('cell', { name: 'Unclassified' })).toBeInTheDocument(); // missing value is labelled
    expect(screen.queryByText(/simulated spectrum/i)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]);
    expect(screen.getByText('asi-drone-001', { selector: 'dd' })).toBeInTheDocument();
  });
});
