import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type MissionResponse } from '../services/api';
import { useAuthStore } from '../store/authStore';
import { useOperationsStore } from '../store/operationsStore';
import type { Role } from '../types';

vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: unknown }) => children, TileLayer: () => null, Polyline: () => null, Polygon: () => null, Circle: () => null,
  CircleMarker: () => null, Marker: () => null, Tooltip: () => null, ScaleControl: () => null, LayersControl: Object.assign(() => null, { BaseLayer: () => null }),
  useMap: () => ({ fitBounds: () => undefined }), useMapEvents: () => null,
}));

const signIn = (role: Role) => useAuthStore.setState({ stage: 'authenticated', accessToken: 'tok', user: { name: 'op', role }, expiresAt: Date.now() + 600_000, endReason: null });
const mission = (over: Partial<MissionResponse> = {}): MissionResponse => ({ id: 'm-1234567890', status: 'submitted', assignedAircraft: 'asi-drone-001', polygon: [], waypoints: [],
  params: { spacing: 1, altitude: 1, speed: 1, loiter: 0, rfStartMHz: 100, rfEndMHz: 200 }, ownedByMe: true, ...over });

beforeEach(() => useOperationsStore.getState().clear());
afterEach(() => { vi.restoreAllMocks(); });

describe('mission cancellation', () => {
  it('confirms, calls the backend, and reports the status the backend stored', async () => {
    signIn('mission_commander');
    vi.spyOn(api, 'listCommands').mockResolvedValue([]);
    const cancel = vi.spyOn(api, 'cancelMission').mockResolvedValue({ missionId: 'm-1234567890', status: 'cancelled' });
    vi.spyOn(api, 'getMission').mockResolvedValue(mission({ status: 'cancelled' }));
    vi.spyOn(useOperationsStore.getState(), 'load').mockResolvedValue();
    const { BackendCommandControls } = await import('../features/live-operations/LiveOperations');
    render(<MemoryRouter><BackendCommandControls missionId="m-1234567890" aircraftId="asi-drone-001" status="submitted" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel mission…' }));
    const dialog = screen.getByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Cancel mission' });
    expect(confirm).toBeDisabled(); // acknowledgement required
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(confirm);
    expect(await screen.findByText(/recorded the mission as cancelled/)).toBeInTheDocument();
    expect(cancel).toHaveBeenCalledWith('m-1234567890', 'tok');
  });

  it('is not offered on missions the operator does not own or cannot approve', async () => {
    signIn('mission_commander');
    vi.spyOn(api, 'listCommands').mockResolvedValue([]);
    const { BackendCommandControls } = await import('../features/live-operations/LiveOperations');
    const { rerender } = render(<MemoryRouter><BackendCommandControls missionId="m-1" aircraftId="a" status="submitted" ownedByMe={false} /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Cancel mission…' })).toBeNull();
    signIn('spectrum_analyst');
    rerender(<MemoryRouter><BackendCommandControls missionId="m-1" aircraftId="a" status="submitted" /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Cancel mission…' })).toBeNull();
  });
});

describe('detection review', () => {
  it('marks a detection reviewed only after the backend returns the stored review', async () => {
    signIn('spectrum_analyst');
    useOperationsStore.setState({ missions: [mission({ ownedByMe: false })], selectedMissionId: 'm-1234567890' });
    vi.spyOn(api, 'rfDetections').mockResolvedValue([{ id: 'r1', freqMHz: 2437, dbm: -60, lat: -13.9, lng: 33.7, t: Date.now(), confidence: 0.8, classification: 'wifi', status: 'new' }]);
    vi.spyOn(api, 'cameraDetections').mockResolvedValue([]);
    let resolve!: (v: Awaited<ReturnType<typeof api.reviewRfDetection>>) => void;
    const review = vi.spyOn(api, 'reviewRfDetection').mockReturnValue(new Promise((r) => { resolve = r; }));
    const { default: RF } = await import('../features/rf-intelligence/RFIntelligence');
    render(<MemoryRouter><RF /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark as reviewed' }));
    expect(screen.getByRole('button', { name: 'Recording…' })).toBeDisabled();
    expect(screen.queryByText('Reviewed', { selector: '.badge *, .badge' })).toBeNull();
    resolve({ id: 'r1', freqMHz: 2437, dbm: -60, lat: -13.9, lng: 33.7, t: Date.now(), confidence: 0.8, classification: 'wifi', status: 'reviewed', reviewedAt: '2026-12-05T10:00:00Z', reviewedBy: 'analyst' });
    expect(await screen.findByText('Recorded as reviewed by analyst.')).toBeInTheDocument();
    expect(review).toHaveBeenCalledWith('m-1234567890', 'r1', 'tok');
    expect(screen.queryByRole('button', { name: 'Mark as reviewed' })).toBeNull();
  });

  it('reports a refused review and leaves the detection unverified', async () => {
    signIn('mission_commander');
    useOperationsStore.setState({ missions: [mission()], selectedMissionId: 'm-1234567890' });
    vi.spyOn(api, 'rfDetections').mockResolvedValue([{ id: 'r1', freqMHz: 433, dbm: -70, lat: 0, lng: 0, t: Date.now(), confidence: 0.5, classification: 'ism', status: 'new' }]);
    vi.spyOn(api, 'cameraDetections').mockResolvedValue([]);
    vi.spyOn(api, 'reviewRfDetection').mockRejectedValue(new Error('Forbidden'));
    const { default: RF } = await import('../features/rf-intelligence/RFIntelligence');
    render(<MemoryRouter><RF /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark as reviewed' }));
    expect(await screen.findByText('Not marked reviewed: Forbidden')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark as reviewed' })).toBeEnabled();
  });
});

describe('audit log', () => {
  it('shows backend audit records to commanders and pages with the backend cursor', async () => {
    signIn('mission_commander');
    const audit = vi.spyOn(api, 'auditEvents')
      .mockResolvedValueOnce({ events: [{ id: 'e1', occurredAt: '2026-12-05T10:00:00Z', eventType: 'mission.cancelled', subjectType: 'mission', subjectId: 'abcdef12-3456', outcome: 'success', actor: 'commander', actorRole: 'mission_commander', correlationId: 'c-1', details: {} }], nextBefore: '2026-12-05T10:00:00Z' })
      .mockResolvedValueOnce({ events: [{ id: 'e2', occurredAt: '2026-12-05T09:00:00Z', eventType: 'authentication.login', subjectType: 'operator', subjectId: 'ff00', outcome: 'failure', actor: null, actorRole: null, correlationId: 'c-2', details: { authentication: 'failed' } }], nextBefore: null });
    const { default: Events } = await import('../features/events/Events');
    render(<MemoryRouter><Events /></MemoryRouter>);
    expect(await screen.findByText('Mission cancelled')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load older records' }));
    expect(await screen.findByText('Unknown account')).toBeInTheDocument();
    expect(screen.getByText('Failed', { selector: '.badge *, .badge' })).toBeInTheDocument();
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ before: '2026-12-05T10:00:00Z' }), 'tok');
    expect(screen.queryByRole('button', { name: 'Load older records' })).toBeNull();
  });

  it('is not requested for roles without audit access', async () => {
    signIn('spectrum_analyst');
    const audit = vi.spyOn(api, 'auditEvents');
    const { default: Events } = await import('../features/events/Events');
    render(<MemoryRouter><Events /></MemoryRouter>);
    expect(screen.getByText(/available to mission commanders/)).toBeInTheDocument();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('aircraft registry', () => {
  it('lists registered aircraft that have no mission, with their heartbeat state', async () => {
    signIn('mission_commander');
    useOperationsStore.setState({ loadedAt: Date.now(), aircraft: [], devices: [
      { id: 'asi-drone-009', registered: true, connectionState: 'unknown', heartbeatAt: null, failsafeFlags: [], activeMissions: 0 }] });
    const { default: Fleet } = await import('../features/fleet/Fleet');
    render(<MemoryRouter><Fleet /></MemoryRouter>);
    const row = screen.getByRole('rowheader', { name: 'asi-drone-009' }).closest('tr')!;
    expect(within(row).getByText('None')).toBeInTheDocument();
    await waitFor(() => expect(within(row).getAllByText('Never').length).toBe(2));
  });
});
