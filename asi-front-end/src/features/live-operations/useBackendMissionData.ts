import { useEffect } from 'react';
import { useLiveStore } from '../../store/liveStore';
import { useMissionStore } from '../../store/missionStore';

export function useBackendMissionData() {
  const missionId = useMissionStore((s) => s.backendMissionId);
  const refresh = useLiveStore((s) => s.refreshBackendData);
  const useBackendMode = useLiveStore((s) => s.useBackendMode);
  const useDemoMode = useLiveStore((s) => s.useDemoMode);
  useEffect(() => {
    if (!missionId) {
      useDemoMode();
      return;
    }
    useBackendMode();
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 10000);
    return () => window.clearInterval(timer);
  }, [missionId, refresh, useBackendMode, useDemoMode]);
}
