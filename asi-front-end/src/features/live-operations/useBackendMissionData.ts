import { useEffect } from 'react';
import { api } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { useLiveStore } from '../../store/liveStore';
import { useMissionStore } from '../../store/missionStore';

export function useBackendMissionData() {
  const missionId = useMissionStore((s) => s.backendMissionId);
  const token = useAuthStore((s) => s.accessToken);
  const refresh = useLiveStore((s) => s.refreshBackendData);
  const useBackendMode = useLiveStore((s) => s.useBackendMode);
  const useDemoMode = useLiveStore((s) => s.useDemoMode);
  const setStreamStatus = useLiveStore((s) => s.setBackendStreamStatus);
  const ingest = useLiveStore((s) => s.ingestBackendEvent);
  useEffect(() => {
    if (!missionId) {
      useDemoMode();
      return;
    }
    useBackendMode();
    void refresh();
  }, [missionId, refresh, useBackendMode, useDemoMode]);

  useEffect(() => {
    if (!missionId || !token) return;
    let active = true;
    let socket: WebSocket | null = null;
    let retryTimer = 0;
    let retryDelay = 1000;
    let stopped = false;
    const connect = async () => {
      if (stopped) return;
      setStreamStatus(retryDelay === 1000 ? 'connecting' : 'reconnecting');
      try {
        const { ticket } = await api.streamTicket(missionId, token);
        if (stopped || !active) return;
        socket = new WebSocket(api.streamSocketUrl(missionId, ticket));
        socket.onopen = () => {
          if (!active) return;
          retryDelay = 1000;
          setStreamStatus('connected');
          void refresh(); // REST snapshot recovers anything missed while disconnected.
        };
        socket.onmessage = (message) => {
          try { ingest(JSON.parse(String(message.data)) as Parameters<typeof ingest>[0]); }
          catch { /* Ignore malformed stream data; REST recovery remains available. */ }
        };
        socket.onerror = () => socket?.close();
        socket.onclose = () => {
          if (stopped) return;
          setStreamStatus('reconnecting');
          retryTimer = window.setTimeout(() => { retryDelay = Math.min(retryDelay * 2, 30000); void connect(); }, retryDelay);
        };
      } catch {
        if (!stopped) {
          setStreamStatus('unavailable');
          retryTimer = window.setTimeout(() => { retryDelay = Math.min(retryDelay * 2, 30000); void connect(); }, retryDelay);
        }
      }
    };
    void connect();
    return () => {
      active = false; stopped = true; window.clearTimeout(retryTimer); socket?.close();
    };
  }, [missionId, token, refresh, ingest, setStreamStatus]);
}
