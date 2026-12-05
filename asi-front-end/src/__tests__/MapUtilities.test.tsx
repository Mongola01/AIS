import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MapUtilities } from '../features/mission-planning/MapUtilities';
import { api } from '../services/api';
import { useAuthStore } from '../store/authStore';

const { mockMap } = vi.hoisted(() => ({ mockMap: { setView: vi.fn(), flyTo: vi.fn(), getZoom: vi.fn(() => 10), invalidateSize: vi.fn(), getContainer: vi.fn(() => document.createElement('div')) } }));
vi.mock('react-leaflet', () => ({
  Circle: () => null, CircleMarker: () => null, Marker: () => null, ScaleControl: () => null, Tooltip: () => null,
  useMap: () => mockMap, useMapEvents: () => null,
}));

let previousGeolocation: PropertyDescriptor | undefined;
function setGeolocation(value: Geolocation) {
  previousGeolocation = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value });
}
function renderMap() {
  return render(<MapUtilities />);
}

afterEach(() => {
  if (previousGeolocation) Object.defineProperty(navigator, 'geolocation', previousGeolocation);
  else Object.defineProperty(navigator, 'geolocation', { configurable: true, value: undefined });
  previousGeolocation = undefined;
  useAuthStore.setState({ accessToken: null });
  vi.restoreAllMocks();
});

describe('map operator GPS and place search', () => {
  it('shows an explicitly requested one-shot GPS fix and accuracy', async () => {
    const getCurrentPosition = vi.fn((success: PositionCallback) => success({
      coords: { latitude: -13.91, longitude: 33.71, accuracy: 12 } as GeolocationCoordinates,
      timestamp: Date.now(),
    } as GeolocationPosition));
    setGeolocation({ getCurrentPosition } as unknown as Geolocation);
    renderMap();

    fireEvent.click(screen.getByRole('button', { name: 'Show my location' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('±12 m'));
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  });

  it('reports denied GPS permission without enabling background tracking', async () => {
    const getCurrentPosition = vi.fn((_success: PositionCallback, error: PositionErrorCallback) => error({
      code: 1, message: 'denied', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3,
    } as GeolocationPositionError));
    setGeolocation({ getCurrentPosition } as unknown as Geolocation);
    renderMap();

    fireEvent.click(screen.getByRole('button', { name: 'Show my location' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Location permission was denied.'));
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  });

  it('shows provider errors for submitted place queries and supports result selection', async () => {
    useAuthStore.setState({ accessToken: 'token' });
    const search = vi.spyOn(api, 'searchPlaces').mockRejectedValueOnce(new Error('Place search is not configured.'))
      .mockResolvedValueOnce([{ id: 'place-1', label: 'Test Airport', lat: -13.9, lng: 33.7, attribution: '© OpenStreetMap contributors' }]);
    renderMap();

    fireEvent.change(screen.getByRole('textbox', { name: 'Search place or coordinates' }), { target: { value: 'Test Airport' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Place search unavailable/));

    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Test Airport' }));
    expect(screen.getByRole('status')).toHaveTextContent('Test Airport');
    expect(search).toHaveBeenCalledTimes(2);
  });
});
