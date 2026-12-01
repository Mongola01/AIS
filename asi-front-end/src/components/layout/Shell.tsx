import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Bell, Cloud, Plane, Signal, WifiOff } from 'lucide-react';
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
          <div><h1>{title}</h1><span className="top-context">M-024 / Lilongwe spectrum survey · Malawi · Area 43</span></div>
          <div className="status-row" aria-label="System status (simulated)">
            <span className="chip chip-demo">DEMO / SIMULATED</span>
            <span className="chip" aria-label="Aircraft: not connected"><Plane size={15} aria-hidden /> Aircraft: not connected</span>
            <span className="chip" aria-label="Cellular: unavailable"><Signal size={15} aria-hidden /> Cellular: unavailable</span>
            <span className="chip" aria-label="Data: saved on this device"><Cloud size={15} aria-hidden /> Saved on this device</span>
            <span className="chip" aria-label="Notifications: none"><Bell size={15} aria-hidden /> No new alerts</span>
            {user ? <span className="chip">{ROLE_LABEL[user.role]}</span> : null}
          </div>
        </header> : null}
        {!online ? <div className="banner warn" role="status"><WifiOff size={14} aria-hidden /> You are offline. Local drafts remain available; map tiles may not load.</div> : null}
        <main className="content"><Outlet /></main>
      </div>
    </div>
  );
}
