import { create } from 'zustand';
import type { Role, User } from '../types';
import { loadPrefs, savePrefs } from '../services/storage';
import { api, onUnauthorized } from '../services/api';

type Stage = 'anonymous' | 'mfa' | 'authenticated';
/** Why the last session ended; shown once on the sign-in screen. The token itself is never persisted or displayed. */
export type SessionEndReason = 'signed-out' | 'expired' | 'rejected';
interface AuthState {
  stage: Stage; user: User | null; pending: User | null; sidebarCollapsed: boolean; preferredRole: Role;
  accessToken: string | null; pendingCredentials: { username: string; password: string } | null;
  /** Epoch ms at which the backend access token expires (from the login response's expiresIn). */
  expiresAt: number | null;
  endReason: SessionEndReason | null;
  login: (name: string, password: string) => string | null;
  verifyMfa: (code: string) => Promise<string | null>;
  cancelMfa: () => void;
  logout: () => void;
  endSession: (reason: SessionEndReason) => void;
  toggleSidebar: () => void;
}
const prefs = loadPrefs();

export const useAuthStore = create<AuthState>((set, get) => ({
  stage: 'anonymous', user: null, pending: null, accessToken: null, pendingCredentials: null, expiresAt: null, endReason: null,
  sidebarCollapsed: prefs.sidebarCollapsed, preferredRole: prefs.role,
  login: (name, password) => {
    const n = name.trim();
    if (n.length < 2 || n.length > 40 || !/^[\p{L}\p{N} .'-]+$/u.test(n)) return 'Enter an operator name of 2-40 letters, numbers or spaces.';
    if (password.length === 0 || password.length > 72) return 'Enter the configured operator password (maximum 72 characters).';
    set({ stage: 'mfa', pending: { name: n, role: get().preferredRole }, pendingCredentials: { username: n, password }, endReason: null });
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
      const expiresAt = Number.isFinite(result.expiresIn) && result.expiresIn > 0 ? Date.now() + result.expiresIn * 1000 : null;
      set({ stage: 'authenticated', user, pending: null, pendingCredentials: null, accessToken: result.accessToken, preferredRole: result.role, expiresAt, endReason: null });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Sign-in failed. Please retry.';
    }
  },
  cancelMfa: () => set({ stage: 'anonymous', pending: null, pendingCredentials: null }),
  logout: () => get().endSession('signed-out'),
  endSession: (reason) => {
    if (get().stage === 'anonymous' && reason !== 'signed-out') return;
    set({ stage: 'anonymous', user: null, pending: null, pendingCredentials: null, accessToken: null, expiresAt: null, endReason: reason });
  },
  toggleSidebar: () => {
    const c = !get().sidebarCollapsed;
    savePrefs({ role: get().preferredRole, sidebarCollapsed: c });
    set({ sidebarCollapsed: c });
  },
}));

/* A 401 on any authenticated request means the backend no longer accepts this session. */
onUnauthorized(() => {
  if (useAuthStore.getState().stage === 'authenticated') useAuthStore.getState().endSession('rejected');
});
