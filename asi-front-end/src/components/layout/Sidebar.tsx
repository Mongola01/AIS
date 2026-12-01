import { NavLink } from 'react-router-dom';
import { AudioWaveform, FileText, HeartPulse, History, LayoutDashboard, LogOut, PanelLeft, PanelLeftClose, Radar, Route, Settings, ShieldAlert, Plane, type LucideIcon } from 'lucide-react';
import { hasPermission, ROLE_LABEL, type Permission } from '../../services/permissions';
import { useAuthStore } from '../../store/authStore';

interface NavItem { to: string; label: string; icon: LucideIcon; perm: Permission; end?: boolean }
export const NAV: NavItem[] = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, perm: 'mission:view', end: true },
  { to: '/planning', label: 'Mission Planning', icon: Route, perm: 'mission:view' },
  { to: '/live', label: 'Live Operations', icon: Radar, perm: 'mission:view' },
  { to: '/rf', label: 'RF Intelligence', icon: AudioWaveform, perm: 'rf:view' },
  { to: '/history', label: 'Mission History', icon: History, perm: 'mission:view' },
  { to: '/reports', label: 'Reports', icon: FileText, perm: 'report:view' },
  { to: '/geofences', label: 'Airspace & Geofences', icon: ShieldAlert, perm: 'mission:view' },
  { to: '/health', label: 'System Health', icon: HeartPulse, perm: 'mission:view' },
  { to: '/settings', label: 'Settings', icon: Settings, perm: 'system:configure' },
];

export function Sidebar() {
  const { user, logout, sidebarCollapsed, toggleSidebar } = useAuthStore();
  const items = NAV.filter((n) => hasPermission(user?.role, n.perm));
  return (
    <nav className={`sidebar${sidebarCollapsed ? ' collapsed' : ''}`} aria-label="Primary">
      <div className="brand"><span className="brand-mark" aria-hidden><Plane size={22} strokeWidth={1.8} /></span>
        <span className="label"><strong>ASI-AIHS</strong><small>GROUND CONTROL</small></span></div>
      <ul>
        {items.map(({ to, label, icon: Icon, end }) => (
          <li key={to}><NavLink to={to} end={end} title={label}><Icon size={16} aria-hidden /><span className="label">{label}</span></NavLink></li>
        ))}
      </ul>
      <div className="sidebar-foot">
        <button className="icon-btn" onClick={toggleSidebar} aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title="Toggle sidebar">
          {sidebarCollapsed ? <PanelLeft size={16} /> : <PanelLeftClose size={16} />}</button>
        {user ? <div className="user label"><strong>{user.name}</strong><small>{ROLE_LABEL[user.role]}</small></div> : null}
        <button className="icon-btn" onClick={logout} aria-label="Log out" title="Log out"><LogOut size={16} /></button>
      </div>
    </nav>
  );
}
