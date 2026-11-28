import { useEffect } from 'react';
import { useLiveStore } from '../../store/liveStore';

/** Single controlled interval (2 Hz). Starts only while the simulation runs and is always cleaned up. */
export function useSimLoop() {
  const running = useLiveStore((s) => s.running);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => useLiveStore.getState().tick(), 500);
    return () => clearInterval(id);
  }, [running]);
}
