/**
 * Errors that `executeCommand` threw while it checked the device or wrote the
 * command, so before it could send anything. A caller that has to say what
 * became of a change can tell them from an error while waiting for the answer,
 * when the device may have done it. The error itself is not changed.
 *
 * An error of the insert does not prove that there is no command: a lost
 * connection can hide a commit. A timeout while waiting for a connection does.
 */
const beforeCommand = new WeakMap<object, 'precheck' | 'insert'>();

export function noteBeforeCommand(err: unknown, step: 'precheck' | 'insert' = 'insert'): void {
  if (typeof err === 'object' && err !== null) beforeCommand.set(err, step);
}

export function wasBeforeCommand(err: unknown): boolean {
  return typeof err === 'object' && err !== null && beforeCommand.has(err);
}

/** From the checks, which come before the insert: there is certainly no command. */
export function wasInPrecheck(err: unknown): boolean {
  return typeof err === 'object' && err !== null && beforeCommand.get(err) === 'precheck';
}
