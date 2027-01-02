import { fetchWithAuth } from '../stores/auth';
import { registerLogoutHook } from '../stores/logoutHooks';

/**
 * After a write whose answer was lost: the page reads what would show the
 * result, and reads again until an answer comes.
 *
 * `checking`: the first read is on its way. `unread`: no read has worked yet;
 * the next one starts when the browser is online again, when the person comes
 * back to the window, or with `retry()`. `retrying`: that next one is on its way.
 */
export type CheckState = 'checking' | 'unread' | 'retrying';

/** The server answered that this person may not read it: no later read will say more. */
export class ReadRefusedError extends Error {
  override name = 'ReadRefusedError';
}

export interface OutcomeCheck<T> {
  /** What was read. Null: it cannot be read by this person, or the check was stopped. */
  answer: Promise<{ value: T } | null>;
  retry(): void;
  stop(): void;
}

/** The server can still be at work when the connection breaks: what is not there at once is looked for again after this time. */
export const secondLook = { afterMs: 3_000 };

/**
 * `isThere`: whether the read shows the work. If not, it is read a second time
 * before the answer says so. At sign-out the check ends and `answer` stays
 * open: nothing of it is for the next person.
 */
export function readUntilAnswered<T>(read: () => Promise<T>, onState: (state: CheckState) => void, isThere: (value: T) => boolean = () => true): OutcomeCheck<T> {
  let reading = false;
  let looked = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  let settle!: (answer: { value: T } | null) => void;
  const answer = new Promise<{ value: T } | null>((resolve) => { settle = resolve; });
  const leave = () => {
    over = true;
    clearTimeout(waiting);
    signedOut();
    window.removeEventListener('online', retry);
    window.removeEventListener('focus', onReturn);
    document.removeEventListener('visibilitychange', onReturn);
  };
  const signedOut = registerLogoutHook(leave);
  const end = (value: { value: T } | null) => {
    if (over) return;
    leave();
    settle(value);
  };
  const run = async (state: CheckState) => {
    if (reading || over) return;
    reading = true;
    onState(state);
    try {
      const value = await read();
      if (over) return;
      if (isThere(value) || looked) { end({ value }); return; }
      looked = true;
      // `reading` stays: a return to the window meanwhile starts no other read.
      waiting = setTimeout(() => { reading = false; void run(state); }, secondLook.afterMs);
    } catch (err) {
      reading = false;
      if (over) return;
      if (err instanceof ReadRefusedError) end(null);
      else onState('unread');
    }
  };
  function retry() { void run('retrying'); }
  function onReturn() { if (document.visibilityState === 'visible') retry(); }
  window.addEventListener('online', retry);
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  void run('checking');
  return { answer, retry, stop: () => end(null) };
}

/** Statuses of 400 to 499 that say "not now", not "not for you". */
const PASSING = new Set([401, 408, 425, 429]);

export interface ServerRead<T> {
  data: T;
  /** True for a time of the server at or after `pressedAt`, a time of this browser. */
  since(time: string | null | undefined, pressedAt: number): boolean;
}

/** The `Date` header has whole seconds, and the answer was some time on its way. */
const CLOCK_TOLERANCE_MS = 2_000;

/**
 * Reads `data` of an answer for `readUntilAnswered`. The clock of this browser
 * can be wrong: what was made "since the press" is measured with the clock of
 * the server when the answer carries it.
 */
export async function readForCheck<T>(url: string): Promise<ServerRead<T>> {
  const res = await fetchWithAuth(url);
  if (!res.ok) {
    if (res.status >= 400 && res.status < 500 && !PASSING.has(res.status)) throw new ReadRefusedError(`Answered ${res.status}`);
    throw new Error(`Answered ${res.status}`);
  }
  const body = (await res.json()) as { data?: T } | null;
  if (body?.data === undefined) throw new Error('Answered without data');
  const serverNow = Date.parse(res.headers?.get('Date') ?? '');
  const ahead = Number.isNaN(serverNow) ? 0 : serverNow - Date.now();
  return {
    data: body.data,
    since: (time, pressedAt) => !!time && Date.parse(time) >= pressedAt + ahead - CLOCK_TOLERANCE_MS,
  };
}
