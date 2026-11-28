import type { MissionStatus } from '../../types';

const NEXT: Record<MissionStatus, readonly MissionStatus[]> = {
  draft: ['validating'],
  validating: ['ready', 'draft'],
  ready: ['draft', 'submitted'],
  submitted: ['completed', 'aborted'],
  completed: [],
  aborted: ['draft'],
};
export const canTransition = (from: MissionStatus, to: MissionStatus): boolean => NEXT[from].includes(to);
export function transition(from: MissionStatus, to: MissionStatus): MissionStatus {
  if (!canTransition(from, to)) throw new Error(`Invalid mission transition: ${from} -> ${to}`);
  return to;
}
