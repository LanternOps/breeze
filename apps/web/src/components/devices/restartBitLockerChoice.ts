import type { RestartBitLockerOptions } from '../../services/deviceActions';

/**
 * When the restart dialogs show "Don't suspend BitLocker this time" (#13204),
 * and what they send. Force reboot has its own dialog and needs only
 * `isWindowsOs`.
 */

// Page action ids (`reboot_safe_mode`) and the device list's ids
// (`reboot-safe-mode`) both name Safe Mode.
const RESTART_ACTIONS: ReadonlySet<string> = new Set(['reboot', 'reboot_safe_mode', 'reboot-safe-mode']);

/** Reboot and Reboot to Safe Mode. Not Shutdown, Lock or any other action. */
export function isRestartAction(action: string): boolean {
  return RESTART_ACTIONS.has(action);
}

export function isWindowsOs(os: string | null | undefined): boolean {
  return typeof os === 'string' && os.trim().toLowerCase() === 'windows';
}

/**
 * A bulk restart reaches Windows when one target is Windows, or when one
 * target's OS is not known (a device on a page the list never showed, or an
 * agent that has not reported its OS yet).
 */
export function restartReachesWindows(oses: ReadonlyArray<string | null | undefined>): boolean {
  return oses.some((os) => !os || isWindowsOs(os));
}

/** The dialog's answer: `{ bitLockerChoice: 'none' }` only when the shown box is ticked. */
export function restartBitLockerAnswer(visible: boolean, skip: boolean | undefined): RestartBitLockerOptions | undefined {
  return visible && skip ? { bitLockerChoice: 'none' } : undefined;
}

/**
 * The options a request builder gets for `action`: the choice for a restart,
 * nothing for any other action, so a stray choice is never sent.
 */
export function restartBitLockerOptions(
  action: string,
  answer: RestartBitLockerOptions | undefined,
): RestartBitLockerOptions | undefined {
  return isRestartAction(action) && answer?.bitLockerChoice === 'none' ? { bitLockerChoice: 'none' } : undefined;
}
