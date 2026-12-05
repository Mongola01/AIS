import { NavLink } from 'react-router-dom';
import {
  Activity, AudioWaveform, FileText, HeartPulse, History, LayoutDashboard, LogOut, PanelLeft, PanelLeftClose, Plane, Radar, Route,
  Settings, ShieldAlert, type LucideIcon,
} from 'lucide-react';
import { hasPermission, type Permission } from '../../services/permissions';
import { useAuthStore } from '../../store/authStore';

export interface NavItem { to: string; label: string; icon: LucideIcon; perm: Permission; end?: boolean; description: string }
export interface NavGroup { label: string; items: NavItem[] }

/** Information architecture: the order operators work in, grouped by purpose. */
export const NAV_GROUPS: NavGroup[] = [
  { label: 'Operations', items: [
    { to: '/', label: 'Overview', icon: LayoutDashboard, perm: 'mission:view', end: true, description: 'Fleet, mission and alert summary from the backend.' },
    { to: '/live', label: 'Live Operations', icon: Radar, perm: 'mission:view', description: 'Monitor aircraft in flight and issue safety commands.' },
    { to: '/planning', label: 'Mission Planning', icon: Route, perm: 'mission:view', description: 'Draw a survey area, edit waypoints, validate and submit.' },
  ] },
  { label: 'Data & records', items: [
    { to: '/fleet', label: 'Aircraft', icon: Plane, perm: 'mission:view', description: 'Every aircraft assigned to your missions and its last report.' },
    { to: '/rf', label: 'Detections', icon: AudioWaveform, perm: 'rf:view', description: 'Radio-frequency and camera detections recorded by the backend.' },
    { to: '/events', label: 'Events', icon: Activity, perm: 'mission:view', description: 'Mission events, commands and the audit log.' },
    { to: '/history', label: 'Flight Replay', icon: History, perm: 'mission:view', description: 'Replay a recorded mission track.' },
    { to: '/reports', label: 'Reports', icon: FileText, perm: 'report:view', description: 'Mission reports and exports.' },
  ] },
  { label: 'Administration', items: [
    { to: '/geofences', label: 'Airspace & Geofences', icon: ShieldAlert, perm: 'mission:view', description: 'Authorized and restricted zones used for validation.' },
    { to: '/health', label: 'System Health', icon: HeartPulse, perm: 'mission:view', description: 'Backend, database and live-link status.' },
    { to: '/settings', label: 'Settings', icon: Settings, perm: 'system:configure', description: 'Interface preferences, signing keys and map providers.' },
  ] },
];
export const NAV: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);

export function Sidebar({ onNavigate, onRequestLogout }: { onNavigate?: () => void; onRequestLogout?: () => void }) {
  const { user, logout, sidebarCollapsed, toggleSidebar } = useAuthStore();
  const groups = NAV_GROUPS.map((group) => ({ ...group, items: group.items.filter((item) => hasPermission(user?.role, item.perm)) }))
    .filter((group) => group.items.length);
  return (
    <aside className="sidebar" aria-label="Application">
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden>ASI</span>
        <span className="brand-text"><strong>ASI-GCS</strong><small>Ground Control Station</small></span>
      </div>
      <nav aria-label="Primary">
        {groups.map((group) => (
          <ul className="nav-group" key={group.label} aria-label={group.label}>
            <li aria-hidden><span className="nav-group-label">{group.label}</span></li>
            {group.items.map(({ to, label, icon: Icon, end }) => (
              <li key={to}>
                <NavLink to={to} end={end} className="nav-link" title={sidebarCollapsed ? label : undefined} onClick={onNavigate}>
                  <Icon size={18} aria-hidden /><span className="nav-label">{label}</span>
                </NavLink>
              </li>
            ))}
          </ul>
        ))}
      </nav>
      <div className="sidebar-foot">
        <button type="button" className="nav-btn collapse-btn" onClick={toggleSidebar} aria-expanded={!sidebarCollapsed}
          title={sidebarCollapsed ? 'Expand navigation' : undefined}>
          {sidebarCollapsed ? <PanelLeft size={18} aria-hidden /> : <PanelLeftClose size={18} aria-hidden />}
          <span className="nav-label">{sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'}</span>
        </button>
        <button type="button" className="nav-btn" onClick={onRequestLogout ?? logout} title={sidebarCollapsed ? 'Sign out' : undefined}>
          <LogOut size={18} aria-hidden /><span className="nav-label">Sign out</span>
        </button>
      </div>
    </aside>
  );
}
