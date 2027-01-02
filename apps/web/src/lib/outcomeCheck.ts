import { fetchWithAuth } from '../stores/auth';
import { registerLogoutHook } from '../stores/logoutHooks';
import { SECOND_LOOK_MS } from './lostAnswerPause';

/**
 * The one loop for a write whose answer was lost: the page reads what would
 * show the result, and reads again until an answer comes.
 *
 * `checking`: the first read is on its way. `unread`: no read has worked yet;
 * the next one starts every 15 seconds while the window is visible, when the
 * browser is online again, when the person comes back to the window, or with
 * `retry()`. `retrying`: the person asked for that next one. One that nobody
 * asked for stays `unread`, so the page and a screen reader stay quiet; it is
 * told again when the browser or the person came back, never by the clock.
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

export interface CheckOptions {
  /** A check has just failed, so this one starts with the wait. */
  afterFailure?: boolean;
}

/** The server can still be at work when the connection breaks: what is not there at once is looked for again after this time. */
export const secondLook = { afterMs: SECOND_LOOK_MS };

/** A server that restarts tells nobody when it is back: a read that failed is repeated this often. */
const READ_AGAIN_MS = 15_000;

/**
 * `isThere`: whether the read shows the work. If not, it is read a second time
 * before the answer says so. At sign-out the check ends and `answer` stays
 * open: nothing of it is for the next person.
 */
export function readUntilAnswered<T>(
  read: () => Promise<T>,
  onState: (state: CheckState) => void,
  isThere: (value: T) => boolean = () => true,
  { afterFailure = false }: CheckOptions = {},
): OutcomeCheck<T> {
  const startedAt = Date.now();
  let shown: CheckState | undefined;
  let reading = false;
  let looked = false;
  let failed = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let repeating: ReturnType<typeof setInterval> | undefined;
  let over = false;
  let settle!: (answer: { value: T } | null) => void;
  const answer = new Promise<{ value: T } | null>((resolve) => { settle = resolve; });
  const show = (state: CheckState) => {
    if (shown === state) return;
    shown = state;
    onState(state);
  };
  const leave = () => {
    over = true;
    clearTimeout(waiting);
    clearInterval(repeating);
    signedOut();
    window.removeEventListener('online', onOnline);
    window.removeEventListener('focus', onWindow);
    document.removeEventListener('visibilitychange', onWindow);
  };
  const signedOut = registerLogoutHook(leave);
  const end = (value: { value: T } | null) => {
    if (over) return;
    leave();
    settle(value);
  };
  const fail = (byTheClock: boolean) => {
    failed = true;
    repeating ??= setInterval(() => onReturn(true), READ_AGAIN_MS);
    if (byTheClock && shown === 'unread') return;
    shown = 'unread';
    onState('unread');
  };
  async function again(byTheClock = false) {
    if (reading || over) return;
    reading = true;
    try {
      const value = await read();
      if (over) return;
      // A read that comes late because others failed is a second look by itself.
      const late = failed && Date.now() - startedAt > secondLook.afterMs;
      if (isThere(value) || looked || late) { end({ value }); return; }
      looked = true;
      // `reading` stays: a return to the window meanwhile starts no other read.
      waiting = setTimeout(() => { reading = false; void again(); }, secondLook.afterMs);
    } catch (err) {
      reading = false;
      if (over) return;
      if (err instanceof ReadRefusedError) { end(null); return; }
      console.warn('[outcomeCheck] the result of a lost answer could not be read', err);
      fail(byTheClock);
    }
  }
  function onReturn(byTheClock = false) { if (document.visibilityState === 'visible') void again(byTheClock); }
  const onOnline = () => void again();
  const onWindow = () => onReturn();
  function retry() {
    if (over) return;
    if (shown === 'unread') show('retrying');
    void again();
  }
  window.addEventListener('online', onOnline);
  window.addEventListener('focus', onWindow);
  document.addEventListener('visibilitychange', onWindow);
  if (afterFailure) fail(false);
  else { show('checking'); void again(); }
  return { answer, retry, stop: () => end(null) };
}

/** Statuses of 400 to 499 that say "not now", not "not for you". */
const PASSING = new Set([401, 408, 425, 429]);

/** Throws for an answer without the data: `ReadRefusedError` ends the check, any other error has it repeated. */
export function assertRead(response: Response): void {
  if (response.ok) return;
  const refused = response.status >= 400 && response.status < 500 && !PASSING.has(response.status);
  throw new (refused ? ReadRefusedError : Error)(`Answered ${response.status}`);
}

/**
 * How much earlier than the press a row may be dated and still count as made by
 * it. One for every page: the `Date` header has whole seconds, and the clock of
 * the database that dates the row can differ from the one of the server that
 * sends the header. Too little would miss the entry, and a second press would
 * make it twice; too much only matters for the same entry by the same person
 * half a minute before, because every caller compares the content, too.
 */
const CLOCK_SLACK_MS = 30_000;

/**
 * How far the clock of the server is ahead of the one of this computer, by the
 * `Date` of an answer: the computer of the person can be wrong by hours.
 */
const serverAhead = (response: Response): number => {
  const server = Date.parse(response.headers?.get('date') ?? '');
  return Number.isNaN(server) ? 0 : server - Date.now();
};

/** `moment`, written by the server, is not before `pressedAt` (`Date.now()` at the press). `response`: the answer it was read from, just now. */
export const notBefore = (moment: string | null | undefined, pressedAt: number, response: Response): boolean =>
  Date.parse(moment ?? '') >= pressedAt + serverAhead(response) - CLOCK_SLACK_MS;

export interface ServerRead<T> {
  data: T;
  /** True for a time of the server at or after `pressedAt`, a time of this browser. */
  since(time: string | null | undefined, pressedAt: number): boolean;
}

/** Reads `data` of an answer for `readUntilAnswered`. */
export async function readForCheck<T>(url: string): Promise<ServerRead<T>> {
  const res = await fetchWithAuth(url);
  assertRead(res);
  const body = (await res.json()) as { data?: T } | null;
  if (body?.data === undefined) throw new Error('Answered without data');
  const ahead = serverAhead(res);
  return {
    data: body.data,
    since: (time, pressedAt) => Date.parse(time ?? '') >= pressedAt + ahead - CLOCK_SLACK_MS,
  };
}
