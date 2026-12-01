import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Plane, WifiOff } from 'lucide-react';
import { Sidebar, NAV } from './Sidebar';
import { useAuthStore } from '../../store/authStore';
import { useSimLoop } from '../../features/live-operations/useSimLoop';
import { ROLE_LABEL } from '../../services/permissions';

export function Shell() {
  useSimLoop();
  const { pathname } = useLocation();
  const user = useAuthStore((s) => s.user);
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  const title = NAV.find((n) => (n.end ? pathname === n.to : pathname.startsWith(n.to)))?.label ?? 'ASI-AIHS';
  return (
    <div className="shell">
      <Sidebar />
      <div className="main">
        {pathname !== '/live' ? <header className="topbar">
          <div><p className="top-context">Ground control</p><h1>{title}</h1></div>
          <div className="status-row" aria-label="System status (simulated)">
            <span className="chip" aria-label="Simulation state"><Plane size={15} aria-hidden /> Demo / simulated</span>
            {user ? <span className="chip chip-role">{ROLE_LABEL[user.role]}</span> : null}
          </div>
        </header> : null}
        {!online ? <div className="banner warn" role="status"><WifiOff size={14} aria-hidden /> You are offline. Local drafts remain available; map tiles may not load.</div> : null}
        <main className="content"><Outlet /></main>
      </div>
    </div>
  );
}
