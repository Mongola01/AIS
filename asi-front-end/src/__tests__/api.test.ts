import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../services/api';

describe('place search API', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends a single user-requested query with the authenticated session', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { id: '1', label: 'Airport', lat: -13.9, lng: 33.7, attribution: '© OpenStreetMap contributors' },
    ]), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await api.searchPlaces('Airport, Malawi', 'jwt-token');

    expect(result[0].label).toBe('Airport');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('q=Airport%2C%20Malawi');
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer jwt-token');
  });

  it('surfaces provider unavailability without substituting fabricated results', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Place search is not configured.' }), { status: 503 })));

    await expect(api.searchPlaces('Test Place', 'jwt-token')).rejects.toThrow('Place search is not configured.');
  });
});
