import type { QueuedCommand } from '../../services/api';
import type { Tone } from '../../utils/status';

/** Plain-language names for the safety commands the backend supports. */
export const COMMAND_LABEL: Record<QueuedCommand['type'], string> = {
  loiter: 'Hold position', rtl: 'Return to launch', abort: 'Abort mission',
};
export const COMMAND_EFFECT: Record<QueuedCommand['type'], string> = {
  loiter: 'The aircraft stops and holds its current position until another command is sent.',
  rtl: 'The aircraft stops the survey and flies back to its launch point to land.',
  abort: 'The mission ends and the aircraft returns to launch. The mission cannot be resumed.',
};

/**
 * Command lifecycle as recorded by the backend. Only "acknowledged" means the aircraft confirmed it;
 * "queued" and "delivered" are in progress and must never be presented as success.
 */
export const COMMAND_STEPS = ['queued', 'delivered', 'acknowledged'] as const;
const STATUS: Record<string, { label: string; tone: Tone; detail: string; final: boolean }> = {
  queued: { label: 'Queued', tone: 'info', detail: 'Waiting for the aircraft to collect the command.', final: false },
  delivered: { label: 'Delivered, awaiting result', tone: 'info', detail: 'The aircraft collected the command and has not yet reported the result.', final: false },
  acknowledged: { label: 'Confirmed by aircraft', tone: 'ok', detail: 'The aircraft reported that the command was carried out.', final: true },
  rejected: { label: 'Refused by aircraft', tone: 'crit', detail: 'The aircraft did not carry out the command.', final: true },
  expired: { label: 'Expired', tone: 'warn', detail: 'The aircraft did not collect or confirm the command before it expired. It will not be carried out.', final: true },
};
export function commandStatus(status: string) {
  return STATUS[status] ?? { label: status, tone: 'neutral' as Tone, detail: 'Unrecognised status from the backend.', final: true };
}
export const isCommandPending = (status: string) => status === 'queued' || status === 'delivered';

const REASON: Record<string, string> = {
  execution_disabled: 'Command execution is turned off on this aircraft (its default setting). No action was taken.',
  missing_authorization: 'The command signature could not be verified.',
  bad_command_signature: 'The command signature could not be verified.',
  unknown_key_id: 'The command was signed with a key the aircraft does not trust.',
  key_unavailable: 'The aircraft has no verification key loaded.',
  revoked_key: 'The command was signed with a revoked key.',
  invalid_command: 'The command was malformed.',
  invalid_parameters: 'The command parameters were invalid.',
  command_mismatch: 'The signed command did not match the request.',
  wrong_aircraft: 'The command was addressed to a different aircraft.',
  command_expired: 'The command was too old when it reached the aircraft.',
  command_not_yet_valid: 'The command was not yet valid (check the clocks on the aircraft and the server).',
  unknown_mission: 'The aircraft does not hold this mission.',
  type_not_allowed: 'This command type is not permitted on this aircraft.',
  px4_unavailable: 'The autopilot is not connected.',
  vehicle_state_stale: 'The aircraft state was out of date, so the command was refused for safety.',
  vehicle_state_unknown: 'The aircraft state was unknown, so the command was refused for safety.',
  failsafe_active: 'An autopilot failsafe is active.',
  landing_in_progress: 'The aircraft is landing.',
  not_armed: 'The aircraft is not armed.',
  not_in_air: 'The aircraft is not airborne.',
  armed_on_ground: 'The aircraft is armed on the ground.',
  would_override_return: 'The aircraft is already returning; the command would override it.',
  interrupted_by_restart: 'The aircraft agent restarted while handling the command. It will not be repeated.',
  outcome_unknown_after_restart: 'The agent restarted and the outcome is unknown. Check the aircraft directly. The command will not be repeated.',
};
/** Human-readable reason, with the raw code kept for support and audit. */
export function rejectionText(code: string): string {
  if (code.startsWith('execution_failed')) {
    const cause = code.split(':')[1];
    return `The autopilot did not carry out or confirm the command${cause ? ` (${cause.replaceAll('_', ' ')})` : ''}. [${code}]`;
  }
  return `${REASON[code] ?? 'Refused by the aircraft.'} [${code}]`;
}
