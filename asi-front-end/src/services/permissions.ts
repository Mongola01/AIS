import type { Role } from '../types';

/** UI-level permission model. Production authorization MUST be enforced by a backend. */
export type Permission =
  | 'mission:view' | 'mission:create' | 'mission:approve' | 'mission:execute' | 'mission:abort'
  | 'rf:view' | 'rf:export' | 'report:view' | 'report:export' | 'system:configure' | 'geofence:manage';

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  mission_commander: [
    'mission:view', 'mission:create', 'mission:approve', 'mission:execute', 'mission:abort',
    'rf:view', 'report:view', 'report:export', 'system:configure', 'geofence:manage',
  ],
  spectrum_analyst: ['mission:view', 'rf:view', 'rf:export', 'report:view'],
};
export const ROLE_LABEL: Record<Role, string> = {
  mission_commander: 'Mission Commander', spectrum_analyst: 'Spectrum Analyst',
};
export const hasPermission = (role: Role | undefined, p: Permission): boolean =>
  role !== undefined && ROLE_PERMISSIONS[role].includes(p);
