import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from '../components/layout/Shell';
import { AuthFlow } from '../features/authentication/AuthFlow';
import { useAuthStore } from '../store/authStore';
import { useLiveStore } from '../store/liveStore';
import { useMissionStore } from '../store/missionStore';
import { useOperationsStore } from '../store/operationsStore';

const Overview = lazy(() => import('../features/dashboard/Overview'));
const LiveOperations = lazy(() => import('../features/live-operations/LiveOperations'));
const MissionPlanning = lazy(() => import('../features/mission-planning/MissionPlanning'));
const RF = lazy(() => import('../features/rf-intelligence/RFIntelligence'));
const History = lazy(() => import('../features/history/History'));
const Reports = lazy(() => import('../features/reports/Reports'));
const Fleet = lazy(() => import('../features/fleet/Fleet'));
const Events = lazy(() => import('../features/events/Events'));
import { Geofences, Health, Settings } from '../features/operations/OperationalPages';

export default function App() {
  const stage = useAuthStore((s) => s.stage);
  const accessToken = useAuthStore((s) => s.accessToken);
  useEffect(() => {
    if (!accessToken) {
      useMissionStore.getState().clearSession();
      useLiveStore.getState().clearSession();
      useOperationsStore.getState().clear();
    }
  }, [accessToken]);
  if (stage !== 'authenticated') return <AuthFlow />;
  return (
    <BrowserRouter>
      <Suspense fallback={<div className="page"><p className="loading" role="status">Loading…</p></div>}>
        <Routes>
          <Route element={<Shell />}>
            <Route path="/" element={<Overview />} />
            <Route path="/live" element={<LiveOperations />} />
            <Route path="/planning" element={<MissionPlanning />} />
            <Route path="/fleet" element={<Fleet />} /><Route path="/events" element={<Events />} />
            <Route path="/rf" element={<RF />} /><Route path="/history" element={<History />} /><Route path="/reports" element={<Reports />} />
            <Route path="/geofences" element={<Geofences />} /><Route path="/health" element={<Health />} /><Route path="/settings" element={<Settings />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
