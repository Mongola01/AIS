import { useEffect, useRef, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Menu } from 'lucide-react';
import { Sidebar, NAV } from './Sidebar';
import { useAuthStore } from '../../store/authStore';
import { useLiveStore } from '../../store/liveStore';
import { useOperationsStore } from '../../store/operationsStore';
import { useSimLoop } from '../../features/live-operations/useSimLoop';
import { ROLE_LABEL } from '../../services/permissions';
import { api } from '../../services/api';
import { Alert, StatusBadge, DemoLabel } from '../ui';
import { formatAge } from '../../utils/status';
import { useNow } from '../../utils/useNow';

const HEALTH_POLL_MS = 30_000;
const FLEET_POLL_MS = 15_000;
const SESSION_WARN_MS = 5 * 60_000;

type ApiState = 'checking' | 'up' | 'down';

/** Polls the unauthenticated health endpoint so every page shows whether the backend is reachable. */
function useApiHealth(): { state: ApiState; checkedAt: number | null } {
  const [value, setValue] = useState<{ state: ApiState; checkedAt: number | null }>({ state: 'checking', checkedAt: null });
  useEffect(() => {
    let active = true;
    const check = () => api.health()
      .then((r) => { if (active) setValue({ state: r?.status === 'UP' ? 'up' : 'down', checkedAt: Date.now() }); })
      .catch(() => { if (active) setValue({ state: 'down', checkedAt: Date.now() }); });
    void check();
    const id = window.setInterval(() => { void check(); }, HEALTH_POLL_MS);
    return () => { active = false; window.clearInterval(id); };
  }, []);
  return value;
}

/** Keeps the shared fleet and mission lists current for every page. */
function useFleetRefresh(token: string | null) {
  const load = useOperationsStore((s) => s.load);
  useEffect(() => {
    if (!token) return;
    void load(token);
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') void load(token); }, FLEET_POLL_MS);
    return () => window.clearInterval(id);
  }, [load, token]);
}

export function Shell() {
  useSimLoop();
  const { pathname } = useLocation();
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.accessToken);
  const expiresAt = useAuthStore((s) => s.expiresAt);
  const collapsed = useAuthStore((s) => s.sidebarCollapsed);
  const logout = useAuthStore((s) => s.logout);
  const endSession = useAuthStore((s) => s.endSession);
  const demoActive = useLiveStore((s) => s.sim !== null);
  const [navOpen, setNavOpen] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const health = useApiHealth();
  const now = useNow(1000);
  const mainRef = useRef<HTMLElement>(null);
  useFleetRefresh(token);

  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  useEffect(() => { setNavOpen(false); }, [pathname]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  // Session expiry: warn five minutes ahead, then end the session when the token lapses.
  const remaining = expiresAt === null ? null : expiresAt - now;
  useEffect(() => { if (remaining !== null && remaining <= 0) endSession('expired'); }, [remaining, endSession]);

  const item = NAV.find((n) => (n.end ? pathname === n.to : pathname.startsWith(n.to)));
  const title = item?.label ?? 'ASI-GCS';
  useEffect(() => { document.title = `${title} · ASI-GCS`; }, [title]);
  const apiBadge = health.state === 'up' ? <StatusBadge tone="ok" label="Available" />
    : health.state === 'down' ? <StatusBadge tone="crit" label="Unreachable" /> : <StatusBadge tone="info" label="Checking" icon={null} />;

  return (
    <div className={`shell${collapsed ? ' collapsed' : ''}${navOpen ? ' nav-open' : ''}`}>
      <a className="skip-link" href="#main" onClick={(e) => { e.preventDefault(); mainRef.current?.focus(); }}>Skip to main content</a>
      <Sidebar onNavigate={() => setNavOpen(false)} />
      {navOpen ? <div className="nav-scrim" aria-hidden onClick={() => setNavOpen(false)} /> : null}
      <div className="main">
        <header className="topbar">
          <button type="button" className="icon-btn menu-btn" aria-label="Open navigation" aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}><Menu size={20} aria-hidden /></button>
          <div className="topbar-title">
            <h1>{title}</h1>
            {item ? <p>{item.description}</p> : null}
          </div>
          <div className="topbar-status" role="group" aria-label="System status">
            {demoActive ? <DemoLabel>Demo simulation running</DemoLabel> : null}
            <div className="status-item essential"><span>Backend</span><strong>{apiBadge}</strong></div>
            {remaining !== null ? <div className="status-item optional"><span>Session</span>
              <strong className={remaining <= SESSION_WARN_MS ? 'tone-text-warn' : undefined}>{remaining > 0 ? `${formatAge(remaining)} left` : 'Expired'}</strong></div> : null}
            <span className="divider-v" aria-hidden />
            {user ? <div className="user-chip"><strong>{user.name}</strong><span>{ROLE_LABEL[user.role]}</span></div> : null}
          </div>
        </header>
        <div className="global-banners">
          {!online ? <Alert tone="warn" live="polite" title="This device is offline.">Live data and commands are unavailable. Saved planning drafts remain on this device; map tiles may not load.</Alert> : null}
          {online && health.state === 'down' ? <Alert tone="crit" live="polite" title="The backend is unreachable.">
            Aircraft positions, mission status and commands cannot be updated. Values on screen are the last ones received. Retrying every 30 seconds.</Alert> : null}
          {remaining !== null && remaining > 0 && remaining <= SESSION_WARN_MS ? <Alert tone="warn" live="polite" title={`Your session ends in ${formatAge(remaining)}.`}
            actions={<button type="button" className="btn small" onClick={logout}>Sign out now</button>}>
            Sign in again before it ends to avoid interrupting command monitoring. Unsaved planning drafts are kept on this device.</Alert> : null}
        </div>
        <main id="main" className="content" ref={mainRef} tabIndex={-1}><Outlet /></main>
      </div>
    </div>
  );
}
