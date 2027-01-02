import { useAuthStore } from '../stores/auth';
import type { RunningTimer } from './timerActions';

/**
 * What was typed or changed in the window "Stop timer" and not saved: for one
 * timer and one person, in memory only, so that the window opens again with it.
 * It goes with the timer (`TimerWidget`), and as soon as that person is not the
 * one who is signed in: every way out of a session empties `user` in the store,
 * also those that run no logout hook.
 */
interface StopDraft {
  timerId: string;
  description: string;
  billable: boolean;
  /** What the timer said when the window opened. */
  from: Pick<RunningTimer, 'description' | 'isBillable'>;
}

let draft: StopDraft | null = null;
let stopWatching: (() => void) | null = null;

const signedIn = (): string | null => useAuthStore.getState().user?.id ?? null;

export function forgetStopDraft(): void {
  draft = null;
  stopWatching?.();
  stopWatching = null;
}

export function keepStopDraft(next: StopDraft): void {
  forgetStopDraft();
  const person = signedIn();
  if (!person) return;
  draft = next;
  stopWatching = useAuthStore.subscribe(() => { if (signedIn() !== person) forgetStopDraft(); });
}

export const hasStopDraft = (): boolean => draft !== null;
export const stopDraftFor = (timerId: string | undefined): StopDraft | null => (draft && draft.timerId === timerId ? draft : null);

/** What the window opens with. A note that was saved elsewhere meanwhile stands before the kept text: neither replaces the other. */
export function openingText(timer: RunningTimer): { description: string; billable: boolean } {
  const saved = timer.description ?? '';
  const kept = stopDraftFor(timer.id);
  if (!kept) return { description: saved, billable: timer.isBillable };
  const changedElsewhere = saved !== (kept.from.description ?? '') && saved !== kept.description;
  return {
    description: changedElsewhere ? [saved, kept.description].filter(Boolean).join('\n') : kept.description,
    billable: kept.billable === kept.from.isBillable ? timer.isBillable : kept.billable,
  };
}
