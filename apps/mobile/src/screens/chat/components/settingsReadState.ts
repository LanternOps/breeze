/**
 * What Settings may say about something it reads from the server. "None" and a
 * switch position are claims, so they are shown only for a value that was read.
 */
export type ListReadState =
  | 'loading'
  | 'empty'
  | 'failed'
  | 'list'
  /** A list from an earlier read whose refresh failed: still useful, but labelled. */
  | 'stale';

export function listReadState({
  loaded,
  loading,
  error,
  count,
}: {
  /** An answer has arrived since sign-in. */
  loaded: boolean;
  loading: boolean;
  error: string | null;
  count: number;
}): ListReadState {
  if (error !== null && !loading) return count > 0 ? 'stale' : 'failed';
  if (count > 0) return 'list';
  return loading || !loaded ? 'loading' : 'empty';
}

export const PREFS_FAILED_REASON = 'Could not load this setting, so it cannot be changed.';

/** `reason` is 'offline' where the row has its own offline words. */
export function prefsControlState({
  known,
  failed,
  connected,
  saving,
}: {
  known: boolean;
  failed: boolean;
  connected: boolean;
  saving: boolean;
}): { disabled: boolean; reason: string | null } {
  if (!known) return { disabled: true, reason: failed ? PREFS_FAILED_REASON : 'Loading…' };
  return { disabled: !connected || saving, reason: connected ? null : 'offline' };
}

/**
 * Whether the Wisp values count as read. Their slice keeps the old values after
 * a failed read, and a retry goes through `loading`: they stay off limits until
 * a read succeeds.
 */
export function wispPrefsUnread(
  previous: boolean,
  status: 'idle' | 'loading' | 'ready' | 'error',
): boolean {
  if (status === 'error') return true;
  return status === 'ready' ? false : previous;
}

export type ReadPhase = 'reading' | 'failed' | 'read';

/** What a screen reader hears once a "Try again" has an outcome. */
export function retryAnnouncement(phase: ReadPhase, name: string): string | null {
  if (phase === 'reading') return null;
  return phase === 'failed' ? `Could not load ${name}.` : `Loaded ${name}.`;
}
