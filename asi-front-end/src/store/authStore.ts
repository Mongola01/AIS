import { create } from 'zustand';
import type { Role, User } from '../types';
import { loadPrefs, savePrefs } from '../services/storage';

type Stage = 'anonymous' | 'mfa' | 'authenticated';
interface AuthState {
  stage: Stage; user: User | null; pending: User | null; sidebarCollapsed: boolean; preferredRole: Role;
  login: (name: string, password: string, role: Role) => string | null;
  verifyMfa: (code: string) => string | null;
  cancelMfa: () => void;
  logout: () => void;
  toggleSidebar: () => void;
}
const prefs = loadPrefs();

/** SIMULATED authentication: no credentials are checked, stored or transmitted. Never rely on this for security. */
export const useAuthStore = create<AuthState>((set, get) => ({
  stage: 'anonymous', user: null, pending: null,
  sidebarCollapsed: prefs.sidebarCollapsed, preferredRole: prefs.role,
  login: (name, password, role) => {
    const n = name.trim();
    if (n.length < 2 || n.length > 40 || !/^[\p{L}\p{N} .'-]+$/u.test(n)) return 'Enter an operator name of 2-40 letters, numbers or spaces.';
    if (password.length === 0) return 'Enter any password. Authentication is simulated and nothing is verified.';
    savePrefs({ role, sidebarCollapsed: get().sidebarCollapsed });
    set({ stage: 'mfa', pending: { name: n, role }, preferredRole: role });
    return null;
  },
  verifyMfa: (code) => {
    if (!/^\d{6}$/.test(code)) return 'Enter the 6-digit demo code (any 6 digits).';
    const pending = get().pending;
    if (!pending) return 'Session expired. Sign in again.';
    set({ stage: 'authenticated', user: pending, pending: null });
    return null;
  },
  cancelMfa: () => set({ stage: 'anonymous', pending: null }),
  logout: () => set({ stage: 'anonymous', user: null, pending: null }),
  toggleSidebar: () => {
    const c = !get().sidebarCollapsed;
    savePrefs({ role: get().preferredRole, sidebarCollapsed: c });
    set({ sidebarCollapsed: c });
  },
}));
