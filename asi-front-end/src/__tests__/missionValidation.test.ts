import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../services/api';
import { useAuthStore } from '../store/authStore';
import { useMissionStore } from '../store/missionStore';

afterEach(() => vi.restoreAllMocks());

describe('backend validation of an incomplete mission', () => {
  it('names the missing survey area and does not send the draft to the backend', async () => {
    useAuthStore.setState({ stage: 'authenticated', accessToken: 'tok', user: { name: 'op', role: 'mission_commander' } });
    useMissionStore.setState({ polygon: [], waypoints: [
      { id: 'wp-1', lat: 47.39, lng: 8.54, altitude: 40, speed: 8, loiter: 0, rfStartMHz: 2400, rfEndMHz: 2500 },
      { id: 'wp-2', lat: 47.40, lng: 8.55, altitude: 40, speed: 8, loiter: 0, rfStartMHz: 2400, rfEndMHz: 2500 },
    ], status: 'draft', backendMissionId: null, checks: null });
    const create = vi.spyOn(api, 'createMission');
    await useMissionStore.getState().runValidation();
    expect(create).not.toHaveBeenCalled();
    const checks = useMissionStore.getState().checks!;
    expect(checks.map((c) => c.status)).toEqual(['failed']);
    expect(checks[0].detail).toMatch(/survey polygon/);
    expect(useMissionStore.getState().status).toBe('draft');
  });
});
