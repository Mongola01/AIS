import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendCommandControls } from '../features/live-operations/LiveOperations';
import { api } from '../services/api';
import { useAuthStore } from '../store/authStore';

vi.mock('react-leaflet', () => ({
  MapContainer: () => null, TileLayer: () => null, Polyline: () => null, Polygon: () => null, Circle: () => null,
  CircleMarker: () => null, Marker: () => null, Tooltip: () => null, ScaleControl: () => null,
  useMap: () => ({}), useMapEvents: () => null,
}));

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('backend command outcome', () => {
  it('refreshes until the aircraft reports an outcome and shows the rejection reason', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useAuthStore.setState({ stage: 'authenticated', accessToken: 'tok', user: { name: 'T', role: 'mission_commander' } });
    const base = { id: 'c1', type: 'rtl' as const, priority: 10 };
    const list = vi.spyOn(api, 'listCommands')
      .mockResolvedValueOnce([{ ...base, status: 'delivered' }])
      .mockResolvedValue([{ ...base, status: 'rejected', rejectionReason: 'execution_disabled' }]);
    render(<MemoryRouter><BackendCommandControls missionId="m1" aircraftId="asi-drone-001" status="submitted" /></MemoryRouter>);
    // Delivered is shown as in progress, never as success.
    expect(await screen.findByText('Delivered, awaiting result')).toBeInTheDocument();
    expect(screen.queryByText('Confirmed by aircraft')).toBeNull();
    await vi.advanceTimersByTimeAsync(3100);
    await waitFor(() => expect(screen.getByText('Refused by aircraft')).toBeInTheDocument());
    expect(screen.getByText(/execution is turned off on this aircraft.*\[execution_disabled\]/)).toBeInTheDocument();
    const calls = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);           // final outcome: polling stops
    expect(list.mock.calls.length).toBe(calls);
  });

  it('names the target, explains disabled commands and confirms before sending', async () => {
    useAuthStore.setState({ stage: 'authenticated', accessToken: 'tok', user: { name: 'T', role: 'mission_commander' } });
    const queued = { id: 'c9', type: 'loiter' as const, status: 'queued', priority: 10 };
    vi.spyOn(api, 'listCommands').mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([queued]);
    const queue = vi.spyOn(api, 'queueCommand').mockResolvedValue(queued);
    const { unmount } = render(<MemoryRouter><BackendCommandControls missionId="m1" status="draft" /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Hold position' })).toBeDisabled();
    expect(screen.getByText(/No aircraft is assigned/)).toBeInTheDocument();
    expect(screen.getByText(/only be sent to a submitted mission/)).toBeInTheDocument();
    unmount();

    render(<MemoryRouter><BackendCommandControls missionId="m1" aircraftId="asi-drone-001" status="submitted" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Hold position' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('asi-drone-001');
    expect(dialog).toHaveTextContent('sent to a real aircraft');
    expect(dialog).not.toHaveTextContent(/DEMO/);
    expect(queue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send hold position' }));
    await waitFor(() => expect(queue).toHaveBeenCalledTimes(1));
    // Queued is reported as sent, not as done.
    expect(await screen.findByText(/not carried out until the aircraft confirms/)).toBeInTheDocument();
    expect(screen.getByText('Queued')).toBeInTheDocument();
  });
});
