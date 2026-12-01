import { create } from 'zustand';
import type { Role, User } from '../types';
import { loadPrefs, savePrefs } from '../services/storage';
import { api } from '../services/api';

type Stage = 'anonymous' | 'mfa' | 'authenticated';
interface AuthState {
  stage: Stage; user: User | null; pending: User | null; sidebarCollapsed: boolean; preferredRole: Role;
  accessToken: string | null; pendingCredentials: { username: string; password: string } | null;
  login: (name: string, password: string) => string | null;
  verifyMfa: (code: string) => Promise<string | null>;
  cancelMfa: () => void;
  logout: () => void;
  toggleSidebar: () => void;
}
const prefs = loadPrefs();

export const useAuthStore = create<AuthState>((set, get) => ({
  stage: 'anonymous', user: null, pending: null, accessToken: null, pendingCredentials: null,
  sidebarCollapsed: prefs.sidebarCollapsed, preferredRole: prefs.role,
  login: (name, password) => {
    const n = name.trim();
    if (n.length < 2 || n.length > 40 || !/^[\p{L}\p{N} .'-]+$/u.test(n)) return 'Enter an operator name of 2-40 letters, numbers or spaces.';
    if (password.length === 0 || password.length > 72) return 'Enter the configured operator password (maximum 72 characters).';
    set({ stage: 'mfa', pending: { name: n, role: get().preferredRole }, pendingCredentials: { username: n, password } });
    return null;
  },
  verifyMfa: async (code) => {
    if (!/^\d{6}$/.test(code)) return 'Enter the 6-digit authenticator code.';
    const credentials = get().pendingCredentials;
    if (!credentials) return 'Session expired. Sign in again.';
    try {
      const result = await api.login(credentials.username, credentials.password, code);
      if (!result.accessToken || !result.name || !['mission_commander', 'spectrum_analyst'].includes(result.role)) {
        return 'The authentication service returned an invalid session.';
      }
      const user = { name: result.name, role: result.role };
      savePrefs({ role: result.role, sidebarCollapsed: get().sidebarCollapsed });
      set({ stage: 'authenticated', user, pending: null, pendingCredentials: null, accessToken: result.accessToken, preferredRole: result.role });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Sign-in failed. Please retry.';
    }
  },
  cancelMfa: () => set({ stage: 'anonymous', pending: null, pendingCredentials: null }),
  logout: () => set({ stage: 'anonymous', user: null, pending: null, pendingCredentials: null, accessToken: null }),
  toggleSidebar: () => {
    const c = !get().sidebarCollapsed;
    savePrefs({ role: get().preferredRole, sidebarCollapsed: c });
    set({ sidebarCollapsed: c });
  },
}));
