import { create } from 'zustand';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import { i18n } from '../../lib/i18n';
import { sessionMayReturn, wasNeverSent } from '../../lib/neverSent';
import { registerLogoutHook, registerSignOutPressedHook } from '../../stores/logoutHooks';
import { showToast } from '../shared/Toast';
import { type BackupRunOutcome, groupNotStarted, idsByName, isRunReason, overdueText, partlyText, startedAll } from './BackupRunResult';
import { fetchOverduePage, type OverdueCounts, type OverdueRow } from './overdueDevices';

/**
 * "Run overdue", one run for each organization. It lives here and not in the
 * page, because a run outlives the page: whoever comes back finds its progress.
 * Every request names the organization that the question was about. All of it
 * belongs to the person who pressed and ends with their session.
 */

/** One press starts no more devices than this; the route gives them in one page. */
export const OVERDUE_RUN_MAX = 500;

/** How many devices are asked to start at the same time. */
const AT_A_TIME = 4;
/**
 * The time between two starts, over all runs: 5 a second. It leaves the person
 * half of the requests that they may make in a minute (`USER_RATE_LIMIT_PER_MINUTE`).
 */
const START_GAP_MS = 200;

/** How often one device is asked again after "too many requests", and the wait when the answer names none: the whole window of the limit. */
const SLOW_DOWN_TRIES = 6;
const SLOW_DOWN_SECONDS = 60;

/** A question that was open longer than this is about a list that may have changed. */
const QUESTION_FRESH_MS = 60_000;

/** Nothing leaves later than this after the yes, also when the computer slept in between. */
const RUN_LIMIT_MS = 10 * 60_000;

/** How long one start may take, its answer included. */
const START_LIMIT_MS = 30_000;

/** So many starts in a row without an answer from the server end the run. */
const NO_ANSWERS_MAX = 5;

/** The devices that one run takes, of all that are overdue. */
interface OverdueRead {
  /** They can all start now. `counts.ready` is higher when one run does not take all that can. */
  rows: OverdueRow[];
  total: number;
  counts: OverdueCounts;
}

export interface OverdueQuestion extends OverdueRead {
  openedAt: number;
  /** Asked again, because the number was another one by the time of the answer. */
  changed: boolean;
}

export interface OverdueRunState {
  /** `checking`: the answer was yes, and the list is read again before the first start. */
  phase: 'idle' | 'reading' | 'asking' | 'checking' | 'running';
  question: OverdueQuestion | null;
  /** The devices could not be read, so nothing was asked or started. */
  unread: boolean;
  progress: { done: number; total: number; stopping: boolean } | null;
  result: BackupRunOutcome | undefined;
  /** Goes up when a press has come to its end and the overview is worth reading again. */
  ended: number;
}

export const NO_OVERDUE_RUN: OverdueRunState = {
  phase: 'idle', question: null, unread: false, progress: null, result: undefined, ended: 0,
};

export const useOverdueRuns = create<{ runs: Record<string, OverdueRunState> }>(() => ({ runs: {} }));

/** What is no state of the screen: who looks at a run, and how to stop it. */
const watchers = new Map<string, number>();
/** The newest read of an organization; what an older one brings is for nobody. */
const reads = new Map<string, symbol>();
type RunEnd = NonNullable<NonNullable<BackupRunOutcome['overdue']>['ended']>;
interface Run {
  orgId: string;
  /** Nothing leaves after this time. */
  until: number;
  /** Aborted: nothing further leaves. `end` says why. */
  stop: AbortController;
  end?: RunEnd;
  /** Starts in a row without an answer. */
  noAnswers: number;
}
/** The runs that go on. One that is not here any more writes nothing. */
const runs = new Map<string, Run>();

/** Whoever pressed; everything in this store is theirs. */
let owner: string | null = null;
const person = () => useAuthStore.getState().user?.id ?? null;
let unfollow: (() => void) | undefined;

const of = (orgId: string): OverdueRunState => useOverdueRuns.getState().runs[orgId] ?? NO_OVERDUE_RUN;
const patch = (orgId: string, next: Partial<OverdueRunState>) =>
  useOverdueRuns.setState(({ runs }) => ({ runs: { ...runs, [orgId]: { ...of(orgId), ...next } } }));
const isWatched = (orgId: string) => (watchers.get(orgId) ?? 0) > 0;

/** What a press comes to when there is nothing to ask about. */
const nothingToStart = (left: number): BackupRunOutcome => ({
  started: 0, notStarted: [], overdue: { started: 0, partly: [], refused: 0, unknown: [], notSent: 0, left },
});

function endRun(run: Run, why: RunEnd): void {
  run.end ??= why;
  run.stop.abort();
}

/** Asked directly before anything of a run leaves, and whenever it wakes up. */
function mayGoOn(run: Run): boolean {
  if (person() !== owner) dropOverdueRuns();
  else if (Date.now() >= run.until) endRun(run, 'timeUp');
  return !run.stop.signal.aborted;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

// One line for the starts of all runs: the limit counts the person, not the organization.
let line: Promise<void> = Promise.resolve();
let lastStart = -Infinity;
let restUntil = -Infinity;

/** Waits for the turn of the next start. Ask `mayGoOn` afterwards: when the run ends it comes back at once. */
function nextTurn(run: Run): Promise<void> {
  const { signal } = run.stop;
  if (signal.aborted) return Promise.resolve();
  line = line.then(async () => {
    while (mayGoOn(run)) {
      const now = Date.now();
      const wait = Math.max(lastStart + START_GAP_MS, restUntil) - now;
      if (wait <= 0) {
        lastStart = now;
        return;
      }
      await pause(Math.min(wait, run.until - now), signal);
    }
  });
  // A Stop does not wait for the runs before it in the line.
  return Promise.race([line, new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); })]);
}

/** Nothing more is started until the limit has room again. */
function slowDown(headers: Headers | undefined) {
  const named = Number(headers?.get('Retry-After') ?? NaN);
  const seconds = Number.isFinite(named) && named >= 0 ? Math.min(named, SLOW_DOWN_SECONDS) : SLOW_DOWN_SECONDS;
  restUntil = Math.max(restUntil, Date.now() + seconds * 1000);
}

type Answer = { ok: boolean; status: number; headers: Headers | undefined; body: any };

/** One request, with its body, within `START_LIMIT_MS`. `unsent`: it never left. `silent`: nobody knows what became of it. */
async function askToStart(run: Run, id: string): Promise<Answer | 'unsent' | 'silent'> {
  const limit = new AbortController();
  // The server has it, or may have it.
  let left = false;
  let held = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => { resolve('late'); limit.abort(); }, START_LIMIT_MS);
  });
  const request = async (): Promise<Answer> => {
    // runaction-exempt: one request per device; the result box reports every outcome together.
    const response = await fetchWithAuth(`/backup/jobs/run/${id}`, {
      method: 'POST',
      orgIdOverride: run.orgId,
      signal: limit.signal,
      beforeSend: () => {
        held = limit.signal.aborted || !mayGoOn(run);
        if (held) throw new Error('The run has ended');
        left = true;
      },
      // Turned away, and it waits for a new token to leave again.
      onAnswer: (status) => { if (status === 401) left = false; },
    });
    return { ok: response.ok, status: response.status, headers: response.headers, body: await response.json().catch(() => null) };
  };
  try {
    const answer = await Promise.race([request(), late]);
    if (answer !== 'late') return answer;
    if (left) return 'silent';
    // Half a minute without a session to send it with.
    endRun(run, 'sessionPending');
    return 'unsent';
  } catch (err) {
    if (held) return 'unsent';
    if (wasNeverSent(err)) {
      endRun(run, sessionMayReturn(err) ? 'sessionPending' : 'signedOut');
      return 'unsent';
    }
    console.error('[BackupDashboard] run overdue:', err);
    return 'silent';
  } finally {
    clearTimeout(timer);
  }
}

type Start =
  /** `partly`: only some of its jobs. */
  | { outcome: 'started'; jobs: number; partly?: boolean }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'unknown' }
  /** The server did nothing with it, because the run ended. */
  | { outcome: 'not-sent' };

async function startBackup(run: Run, id: string): Promise<Start> {
  for (let tries = 1; ; tries += 1) {
    await nextTurn(run);
    if (!mayGoOn(run)) return { outcome: 'not-sent' };
    const answer = await askToStart(run, id);
    if (answer === 'unsent') return { outcome: 'not-sent' };
    const noAnswer = answer === 'silent' || [502, 503, 504].includes(answer.status);
    run.noAnswers = noAnswer ? run.noAnswers + 1 : 0;
    if (run.noAnswers >= NO_ANSWERS_MAX) endRun(run, 'outage');
    if (answer === 'silent') return { outcome: 'unknown' };
    const { ok, status, body } = answer;
    if (status === 429) {
      // The limit counts the person, so it is nothing to the next one.
      if (runs.get(run.orgId) === run) slowDown(answer.headers);
      // Turned away before the server looked at the device, so asking again starts nothing twice.
      if (tries < SLOW_DOWN_TRIES) continue;
    }
    if (status === 401 || body?.code === 'MFA_REQUIRED') {
      endRun(run, status === 401 ? 'signedOut' : 'mfa');
      return { outcome: 'not-sent' };
    }
    // One job per kind of data the device backs up.
    if (ok) return { outcome: 'started', jobs: typeof body?.jobCount === 'number' ? body.jobCount : 1 };
    // Some of its jobs run. For a first backup in parts whose next part is not due that is all there was to start.
    if (Array.isArray(body?.jobIds) && body.jobIds.length > 0) {
      return { outcome: 'started', jobs: body.jobIds.length, partly: body.code !== 'seed_not_due' };
    }
    const reason = body?.code ?? body?.error;
    // A gateway or a server that is not up says nothing about the device.
    if ((status >= 500 && !reason) || (status === 503 && !isRunReason(body.code))) return { outcome: 'unknown' };
    return { outcome: 'refused', reason: reason ?? 'request_failed' };
  }
}

/** Asks every device to start, and says how it ended. */
async function startRun(orgId: string, { rows, total }: OverdueRead, until: number): Promise<void> {
  const run: Run = { orgId, until, stop: new AbortController(), noAnswers: 0 };
  runs.set(orgId, run);
  const left = [...rows];
  const refused: Array<{ name: string; reason: string }> = [];
  const unknown: string[] = [];
  const partly: string[] = [];
  let jobs = 0;
  let started = 0;
  const asked = () => started + refused.length + unknown.length;
  patch(orgId, { phase: 'running', question: null, progress: { done: 0, total: rows.length, stopping: false } });
  const work = async () => {
    for (let next = left.shift(); next && !run.stop.signal.aborted; next = left.shift()) {
      const start = await startBackup(run, next.id);
      if (runs.get(orgId) !== run || start.outcome === 'not-sent') return;
      if (start.outcome === 'unknown') unknown.push(next.name);
      else if (start.outcome === 'refused') refused.push({ name: next.name, reason: start.reason });
      else {
        started += 1;
        jobs += start.jobs;
        if (start.partly) partly.push(next.name);
      }
      patch(orgId, { progress: { done: asked(), total: rows.length, stopping: run.stop.signal.aborted } });
    }
  };
  await Promise.all(Array.from({ length: AT_A_TIME }, work));
  if (runs.get(orgId) !== run) return;
  runs.delete(orgId);
  const notSent = rows.length - asked();
  finish(orgId, {
    started: jobs,
    notStarted: groupNotStarted(refused),
    deviceIds: idsByName(rows),
    overdue: {
      started, partly, refused: refused.length, unknown, notSent, left: Math.max(0, total - rows.length),
      // An end after the last device was asked ended nothing.
      ended: notSent > 0 ? run.end : undefined,
    },
  });
}

/** A press has come to its end. Where the box with the result is not on screen, a message says the same. */
function finish(orgId: string, result: BackupRunOutcome): void {
  patch(orgId, { phase: 'idle', question: null, progress: null, ended: of(orgId).ended + 1, result });
  if (isWatched(orgId)) return;
  showToast({ type: startedAll(result) ? 'success' : 'warning', message: [overdueText(result, i18n.t), partlyText(result, i18n.t)].filter(Boolean).join(' ') });
}

/** Reads which devices to start; null when that failed, and the state then says so. */
async function readOverdue(orgId: string): Promise<OverdueRead | null> {
  const mine = Symbol(orgId);
  reads.set(orgId, mine);
  const wanted = () => reads.get(orgId) === mine && person() === owner;
  try {
    // Those that can start come first.
    const { data, pagination, counts } = await fetchOverduePage(1, OVERDUE_RUN_MAX, orgId);
    return wanted() ? { rows: data.filter((row) => row.canStart), total: pagination.total, counts } : null;
  } catch (err) {
    if (!wanted()) return null;
    // On a 401 the auth redirect handles it.
    const signedOut = (err instanceof ListFetchError && err.status === 401) || wasNeverSent(err);
    if (!signedOut) {
      console.error('[BackupDashboard] overdue devices:', err);
      if (!isWatched(orgId)) showToast({ type: 'error', message: i18n.t('backup:backupOverviewContent.runOverdueUnread') });
    }
    patch(orgId, { phase: 'idle', unread: !signedOut });
    return null;
  }
}

/** The button: reads which devices are overdue, and asks. */
export async function pressOverdueRun(orgId: string): Promise<void> {
  unfollow ??= useAuthStore.subscribe(() => { if (person() !== owner) dropOverdueRuns(); });
  if (person() !== owner) dropOverdueRuns();
  if (of(orgId).phase !== 'idle') return;
  patch(orgId, { phase: 'reading', unread: false, result: undefined });
  const read = await readOverdue(orgId);
  if (!read) return;
  if (read.rows.length === 0) finish(orgId, nothingToStart(read.total));
  else patch(orgId, { phase: 'asking', question: { ...read, openedAt: Date.now(), changed: false } });
}

/** The answer yes. After a while the list is read again first, and another number is asked about again. */
export async function confirmOverdueRun(orgId: string): Promise<void> {
  const { phase, question } = of(orgId);
  if (phase !== 'asking' || !question) return;
  const until = Date.now() + RUN_LIMIT_MS;
  if (Date.now() - question.openedAt <= QUESTION_FRESH_MS) return startRun(orgId, question, until);
  patch(orgId, { phase: 'checking', question: null });
  const read = await readOverdue(orgId);
  if (!read) return;
  if (read.rows.length === 0) return finish(orgId, nothingToStart(read.total));
  if (read.counts.ready === question.counts.ready) return startRun(orgId, read, until);
  if (isWatched(orgId)) {
    patch(orgId, { phase: 'asking', question: { ...read, openedAt: Date.now(), changed: true } });
    return;
  }
  // Nobody is there to be asked.
  patch(orgId, { phase: 'idle' });
  showToast({ type: 'warning', message: i18n.t('backup:backupOverviewContent.runOverdueChanged') });
}

/** The answer no. */
export function dismissOverdueRun(orgId: string): void {
  if (of(orgId).phase === 'asking') patch(orgId, { phase: 'idle', question: null });
}

/** Sends nothing further. Requests that are under way still count. */
export function stopOverdueRun(orgId: string): void {
  const { progress } = of(orgId);
  const run = runs.get(orgId);
  if (run) endRun(run, 'stopped');
  if (progress) patch(orgId, { progress: { ...progress, stopping: true } });
}

/**
 * The button and the result of this organization are on screen. Without them, an open question (or
 * the read before it) ends, and a result that was on screen is over; a run goes on.
 */
export function watchOverdueRun(orgId: string): () => void {
  watchers.set(orgId, (watchers.get(orgId) ?? 0) + 1);
  return () => {
    watchers.set(orgId, (watchers.get(orgId) ?? 1) - 1);
    if (isWatched(orgId)) return;
    const { phase } = of(orgId);
    if (phase === 'reading') reads.delete(orgId);
    if (phase === 'reading' || phase === 'asking' || phase === 'idle') {
      patch(orgId, { ...NO_OVERDUE_RUN, ended: of(orgId).ended });
    }
  };
}

/** Everything ends with the person's session: the next one starts nothing of it, sees nothing of it and waits for nothing of it. */
function dropOverdueRuns(): void {
  for (const run of runs.values()) run.stop.abort();
  runs.clear();
  reads.clear();
  restUntil = -Infinity;
  owner = person();
  useOverdueRuns.setState({ runs: {} });
}
registerSignOutPressedHook(dropOverdueRuns);
registerLogoutHook(dropOverdueRuns);

export function __resetOverdueRunsForTests(): void {
  dropOverdueRuns();
  watchers.clear();
  line = Promise.resolve();
  lastStart = -Infinity;
}
