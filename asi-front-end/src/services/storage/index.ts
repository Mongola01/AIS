import type { MissionDraft, Role } from '../../types';
import { DRAFT_VERSION, parseDraft } from './draftSchema';

const DB = 'asi-aihs-demo', STORE = 'kv', KEY = 'mission-draft';
const PREFS = 'asi-aihs:prefs';

function openDb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    if (typeof indexedDB === 'undefined') return rej(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(new Error('IndexedDB open failed'));
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((res, rej) => {
      const r = fn(db.transaction(STORE, mode).objectStore(STORE));
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(new Error('Storage operation failed'));
    });
  } finally { db.close(); }
}
export async function saveDraft(d: MissionDraft): Promise<boolean> {
  try { await tx('readwrite', (s) => s.put({ version: DRAFT_VERSION, savedAt: Date.now(), ...d }, KEY)); return true; }
  catch { return false; }
}
export async function loadDraft(): Promise<{ draft: MissionDraft | null; recovered: boolean }> {
  try {
    const raw: unknown = await tx('readonly', (s) => s.get(KEY));
    if (raw === undefined) return { draft: null, recovered: false };
    const draft = parseDraft(raw);
    if (!draft) { await tx('readwrite', (s) => s.delete(KEY)).catch(() => undefined); return { draft: null, recovered: true }; }
    return { draft, recovered: false };
  } catch { return { draft: null, recovered: false }; }
}
export async function resetDemoData(): Promise<void> {
  await tx('readwrite', (s) => s.clear()).catch(() => undefined);
  try { localStorage.removeItem(PREFS); } catch { /* storage unavailable */ }
}

export interface Prefs { role: Role; sidebarCollapsed: boolean }
export function loadPrefs(): Prefs {
  const d: Prefs = { role: 'mission_commander', sidebarCollapsed: false };
  try {
    const p = JSON.parse(localStorage.getItem(PREFS) ?? 'null') as Partial<Prefs> | null;
    return {
      role: p?.role === 'spectrum_analyst' || p?.role === 'mission_commander' ? p.role : d.role,
      sidebarCollapsed: p?.sidebarCollapsed === true,
    };
  } catch { return d; }
}
export function savePrefs(p: Prefs): void {
  try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* ignore */ }
}
