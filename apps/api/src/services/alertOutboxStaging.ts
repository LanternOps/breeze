/**
 * #13616 — did this unit of work stage anything for the alert outbox?
 *
 * The `evaluate-device` job used to drain the outbox (`drainSubjectAlertOutbox`)
 * after every evaluation: at least four short transactions per device per
 * minute, almost always for nothing. It now drains only when the evaluation
 * staged something. Every writer that leaves work for that drain calls
 * `noteAlertOutboxStaged()`:
 *   - an alert envelope written on the row (`_subjectDispatch`,
 *     `_subjectResolutionDispatch`), including the after-commit dispatch
 *     registration (`scheduleStagedAlertDispatch`);
 *   - a retirement recovery envelope (`stageRetiredSubjectResolution`);
 *   - a latched recurrence escalation whose alert the drain raises
 *     (`stagePendingSubjectEscalations`).
 *
 * Outside `trackAlertOutboxStaging` the note is a no-op. A note from a
 * transaction that later rolled back only costs one unneeded drain. A writer
 * that forgets to note delays its event to the fleet-wide drain at the start
 * of the next `evaluate-all` tick, which covers every device but takes at most
 * 100 rows per step per tick, so a large backlog drains over several ticks.
 * The envelope stays on its row meanwhile: delayed, not lost.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const stagingStorage = new AsyncLocalStorage<{ staged: boolean }>();

/** Record that the current tracked unit of work staged outbox work. */
export function noteAlertOutboxStaged(): void {
  const state = stagingStorage.getStore();
  if (state) state.staged = true;
}

/** Run `fn`, reporting whether anything it ran called `noteAlertOutboxStaged`. */
export async function trackAlertOutboxStaging<T>(fn: () => Promise<T>): Promise<{ result: T; staged: boolean }> {
  const state = { staged: false };
  const result = await stagingStorage.run(state, fn);
  return { result, staged: state.staged };
}
