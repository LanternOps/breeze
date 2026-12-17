/**
 * The delivery a result handler owes for a follow-up command it queued (#14401, #13656 W2e).
 *
 * The handler queues the row with `deferDelivery`, so it commits or rolls back with the result, and returns
 * this for its transport to run once that transaction has committed. Pushed earlier, the command could reach
 * the agent before its row is visible, and with a second API process the relay refuses a push made while a DB
 * context is held. The push is started, not awaited: neither transport's answer to the agent waits for it.
 *
 * `deliver` is the queue's own (`QueueCommandForExecutionResult.deliver`): it never rejects, and it is absent
 * when there is nothing to push (a device that is not online, for one).
 */
import { runAfterDbContextCommit } from '../db';
import type { CommandResultAfterCommit } from './commandResultHandlers';

export function followUpAfterCommit(
  label: string,
  deliver: (() => Promise<unknown>) | undefined,
): CommandResultAfterCommit | undefined {
  if (!deliver) return undefined;
  // The transport runs this with no context held, so `deliver` starts at once.
  return { kind: 'afterCommit', label, run: async () => runAfterDbContextCommit(label, deliver) };
}
