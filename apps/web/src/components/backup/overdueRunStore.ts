import { create } from 'zustand';
import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import { i18n } from '../../lib/i18n';
import { sessionMayReturn, wasNeverSent } from '../../lib/neverSent';
import { registerLogoutHook } from '../../stores/logoutHooks';
import { showToast } from '../shared/Toast';
import { type BackupRunOutcome, groupNotStarted } from './BackupRunResult';
import { fetchOverduePage, type OverdueRow } from './overdueDevices';

/**
 * "Run overdue", one run for each organization. It lives here and not in the
 * page, because a run outlives the page: whoever comes back finds its progress.
 * Every request names the organization that the question was about.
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

export interface OverdueQuestion {
  rows: OverdueRow[];
  /** How many are overdue; more than `rows` when one run does not take them all. */
  total: number;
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
/** Another one after a sign-out: what belongs to the person before writes nothing any more. */
let session = Symbol('session');
const stops = new Map<string, AbortController>();

const of = (orgId: string): OverdueRunState => useOverdueRuns.getState().runs[orgId] ?? NO_OVERDUE_RUN;
const patch = (orgId: string, next: Partial<OverdueRunState>) =>
  useOverdueRuns.setState(({ runs }) => ({ runs: { ...runs, [orgId]: { ...of(orgId), ...next } } }));
const isWatched = (orgId: string) => (watchers.get(orgId) ?? 0) > 0;

const NOTHING_OVERDUE: BackupRunOutcome = {
  started: 0, notStarted: [], overdue: { started: 0, refused: 0, unknown: [], notSent: 0, left: 0 },
};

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

/** Waits for the turn of the next start. After a Stop it comes back at once, and nothing may be sent. */
function nextTurn(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  line = line.then(async () => {
    while (!signal.aborted) {
      const wait = Math.max(lastStart + START_GAP_MS, restUntil) - Date.now();
      if (wait <= 0) {
        lastStart = Date.now();
        return;
      }
      await pause(wait, signal);
    }
  });
  // A Stop does not wait for the runs before it in the line.
  return Promise.race([line, new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); })]);
}

/** Nothing more is started until the limit has room again. */
function slowDown(response: Response) {
  const named = Number(response.headers?.get('Retry-After') ?? NaN);
  const seconds = Number.isFinite(named) && named >= 0 ? Math.min(named, SLOW_DOWN_SECONDS) : SLOW_DOWN_SECONDS;
  restUntil = Math.max(restUntil, Date.now() + seconds * 1000);
}

type RunEnd = 'signedOut' | 'sessionPending' | 'mfa';
type Start =
  | { outcome: 'started'; jobs: number }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'unknown' }
  /** The server did nothing with it. `end`: nor would it with the next one. */
  | { outcome: 'not-sent'; end?: RunEnd };

async function startBackup(id: string, orgId: string, signal: AbortSignal): Promise<Start> {
  let response: Response;
  try {
    for (let tries = 1; ; tries += 1) {
      await nextTurn(signal);
      if (signal.aborted) return { outcome: 'not-sent' };
      // runaction-exempt: one request per device; the result box reports every outcome together.
      response = await fetchWithAuth(`/backup/jobs/run/${id}`, { method: 'POST', orgIdOverride: orgId });
      if (response.status !== 429) break;
      // Turned away before the server looked at the device, so asking again starts nothing twice.
      slowDown(response);
      if (tries === SLOW_DOWN_TRIES) break;
    }
  } catch (err) {
    if (wasNeverSent(err)) return { outcome: 'not-sent', end: sessionMayReturn(err) ? 'sessionPending' : 'signedOut' };
    console.error('[BackupDashboard] run overdue:', err);
    return { outcome: 'unknown' };
  }
  if (response.status === 401) return { outcome: 'not-sent', end: 'signedOut' };
  const body = await response.json().catch(() => null);
  // One job per kind of data the device backs up.
  if (response.ok) return { outcome: 'started', jobs: typeof body?.jobCount === 'number' ? body.jobCount : 1 };
  if (body?.code === 'MFA_REQUIRED') return { outcome: 'not-sent', end: 'mfa' };
  // A refusal over one part of the backup can come after the others started.
  if (Array.isArray(body?.jobIds) && body.jobIds.length > 0) return { outcome: 'started', jobs: body.jobIds.length };
  const reason = body?.code ?? body?.error;
  // A gateway that gave up says nothing about what the server did.
  if (!reason && response.status >= 500) return { outcome: 'unknown' };
  return { outcome: 'refused', reason: reason ?? 'request_failed' };
}

/** Asks every device to start, and says how it ended. */
async function run(orgId: string, devices: readonly OverdueRow[], total: number): Promise<void> {
  const mySession = session;
  const stop = new AbortController();
  stops.set(orgId, stop);
  const left = [...devices];
  const refused: Array<{ name: string; reason: string }> = [];
  const unknown: string[] = [];
  let jobs = 0;
  let started = 0;
  let end: RunEnd | undefined;
  const asked = () => started + refused.length + unknown.length;
  patch(orgId, { phase: 'running', question: null, progress: { done: 0, total: devices.length, stopping: false } });
  const work = async () => {
    for (let next = left.shift(); next && !stop.signal.aborted; next = left.shift()) {
      const start = await startBackup(next.id, orgId, stop.signal);
      if (mySession !== session) return;
      if (start.outcome === 'not-sent') {
        if (start.end) {
          end ??= start.end;
          stop.abort();
        }
        return;
      }
      if (start.outcome === 'unknown') unknown.push(next.name);
      else if (start.outcome === 'refused') refused.push({ name: next.name, reason: start.reason });
      else {
        started += 1;
        jobs += start.jobs;
      }
      patch(orgId, { progress: { done: asked(), total: devices.length, stopping: stop.signal.aborted } });
    }
  };
  await Promise.all(Array.from({ length: AT_A_TIME }, work));
  if (mySession !== session) return;
  stops.delete(orgId);
  const notSent = devices.length - asked();
  const outcome: BackupRunOutcome = {
    started: jobs,
    notStarted: groupNotStarted(refused),
    overdue: {
      started, refused: refused.length, unknown, notSent, left: Math.max(0, total - devices.length),
      // A Stop after the last device was asked stopped nothing.
      ended: end ?? (notSent > 0 ? 'stopped' : undefined),
    },
  };
  finish(orgId, { result: outcome });
  if (isWatched(orgId)) return;
  // The page with the result box is gone.
  showToast({
    type: refused.length || unknown.length || notSent ? 'warning' : 'success',
    message: notSent > 0
      ? i18n.t('backup:backupOverviewContent.run.overdueDevicesEnded', { started, refused: refused.length, unknown: unknown.length, notSent })
      : i18n.t('backup:backupOverviewContent.run.overdueDevices', { started, refused: refused.length, unknown: unknown.length }),
  });
}

const finish = (orgId: string, next: Partial<OverdueRunState>) =>
  patch(orgId, { phase: 'idle', question: null, progress: null, ended: of(orgId).ended + 1, ...next });

/** Reads the overdue devices; null when that failed, and the state then says so. */
async function readOverdue(orgId: string): Promise<{ rows: OverdueRow[]; total: number } | null> {
  const mine = Symbol(orgId);
  reads.set(orgId, mine);
  const wanted = () => reads.get(orgId) === mine;
  try {
    const { data, pagination } = await fetchOverduePage(1, OVERDUE_RUN_MAX, orgId);
    return wanted() ? { rows: data, total: pagination.total } : null;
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
  if (of(orgId).phase !== 'idle') return;
  patch(orgId, { phase: 'reading', unread: false, result: undefined });
  const read = await readOverdue(orgId);
  if (!read) return;
  if (read.rows.length === 0) finish(orgId, { result: NOTHING_OVERDUE });
  else patch(orgId, { phase: 'asking', question: { ...read, openedAt: Date.now(), changed: false } });
}

/** The answer yes. After a while the list is read again first, and another number is asked about again. */
export async function confirmOverdueRun(orgId: string): Promise<void> {
  const { phase, question } = of(orgId);
  if (phase !== 'asking' || !question) return;
  if (Date.now() - question.openedAt <= QUESTION_FRESH_MS) return run(orgId, question.rows, question.total);
  patch(orgId, { phase: 'checking', question: null });
  const read = await readOverdue(orgId);
  if (!read) return;
  if (read.rows.length === 0) return finish(orgId, { result: NOTHING_OVERDUE });
  if (read.total === question.total) return run(orgId, read.rows, read.total);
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
  stops.get(orgId)?.abort();
  if (progress) patch(orgId, { progress: { ...progress, stopping: true } });
}

/**
 * A page shows the run of this organization. Without one, an open question (or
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

/** Everything ends with the session: a run must not go on as the next person, who also sees nothing of it. */
function dropOverdueRuns(): void {
  session = Symbol('session');
  for (const stop of stops.values()) stop.abort();
  stops.clear();
  reads.clear();
  useOverdueRuns.setState({ runs: {} });
}
registerLogoutHook(dropOverdueRuns);

export function __resetOverdueRunsForTests(): void {
  dropOverdueRuns();
  watchers.clear();
  line = Promise.resolve();
  lastStart = -Infinity;
  restUntil = -Infinity;
}
