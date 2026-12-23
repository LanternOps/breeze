import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import { readWholeList, type WholeListRead } from '../../lib/readWholeList';
import { showToast } from '../shared/Toast';
import { type BackupRunOutcome, groupNotStarted } from './BackupRunResult';
import { fetchOverduePage, type OverdueRow } from './overdueDevices';

/** How many devices are asked to start at the same time. */
const AT_A_TIME = 4;

/** How often one device is asked again after "too many requests", and the wait when the answer names none. */
const SLOW_DOWN_TRIES = 6;
const SLOW_DOWN_SECONDS = 10;

type Start =
  | { outcome: 'started'; jobs: number }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'unknown' }
  | { outcome: 'signed-out' };

/** The server turns "too many requests" away before it looks at the device, so asking again starts nothing twice. */
async function slowDown(response: Response): Promise<void> {
  const named = Number(response.headers?.get('Retry-After') ?? NaN);
  const seconds = Number.isFinite(named) && named >= 0 ? Math.min(named, 60) : SLOW_DOWN_SECONDS;
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

async function startBackup(id: string, orgId: string | undefined): Promise<Start> {
  let response: Response;
  try {
    for (let tries = 1; ; tries += 1) {
      // runaction-exempt: one request per device; the result box reports every outcome together.
      response = await fetchWithAuth(`/backup/jobs/run/${id}`, { method: 'POST', orgIdOverride: orgId });
      if (response.status !== 429 || tries === SLOW_DOWN_TRIES) break;
      await slowDown(response);
    }
  } catch (err) {
    console.error('[BackupDashboard] run overdue:', err);
    return { outcome: 'unknown' };
  }
  if (response.status === 401) return { outcome: 'signed-out' };
  const body = await response.json().catch(() => null);
  // One job per kind of data the device backs up.
  if (response.ok) return { outcome: 'started', jobs: typeof body?.jobCount === 'number' ? body.jobCount : 1 };
  // A refusal over one part of the backup can come after the others started.
  if (Array.isArray(body?.jobIds) && body.jobIds.length > 0) return { outcome: 'started', jobs: body.jobIds.length };
  const reason = body?.code ?? body?.error;
  // A gateway that gave up says nothing about what the server did.
  if (!reason && response.status >= 500) return { outcome: 'unknown' };
  return { outcome: 'refused', reason: reason ?? 'request_failed' };
}

type Started = Omit<BackupRunOutcome, 'overdue'> & {
  overdue: Omit<NonNullable<BackupRunOutcome['overdue']>, 'notRead' | 'changed'>;
};

async function startBackups(devices: readonly OverdueRow[], orgId: string | undefined): Promise<Started | null> {
  const left = [...devices];
  const refused: Array<{ name: string; reason: string }> = [];
  const unknown: string[] = [];
  let jobs = 0;
  let started = 0;
  let signedOut = false;
  const work = async () => {
    for (let next = left.shift(); next && !signedOut; next = left.shift()) {
      const start = await startBackup(next.id, orgId);
      if (start.outcome === 'signed-out') signedOut = true;
      else if (start.outcome === 'unknown') unknown.push(next.name);
      else if (start.outcome === 'refused') refused.push({ name: next.name, reason: start.reason });
      else {
        started += 1;
        jobs += start.jobs;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_A_TIME }, work));
  if (signedOut) return null;
  return {
    started: jobs,
    notStarted: groupNotStarted(refused),
    overdue: { started, refused: refused.length, unknown },
  };
}

export interface OverdueRun {
  /** Between the press and the result, except while the question is open. */
  busy: boolean;
  /** The devices the open question is about. */
  question: WholeListRead<OverdueRow> | null;
  /** The devices could not be read, so nothing was asked or started. */
  unread: boolean;
  result: BackupRunOutcome | undefined;
  press: () => void;
  confirm: () => void;
  dismiss: () => void;
}

/**
 * "Run overdue": reads every overdue device, asks with the number, and starts a
 * backup on each. All requests stay with the organization of the page: they can
 * go on after the reader has switched to another one.
 */
export function useOverdueRun(refresh: () => Promise<void>, orgId: string | undefined): OverdueRun {
  const { t } = useTranslation('backup');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // A ref, because the second of two presses comes before the next render.
  const stage = useRef<'idle' | 'working' | 'asking'>('idle');
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState<WholeListRead<OverdueRow> | null>(null);
  const [unread, setUnread] = useState(false);
  const [result, setResult] = useState<BackupRunOutcome>();

  const enter = useCallback((next: 'idle' | 'working' | 'asking') => {
    stage.current = next;
    setBusy(next === 'working');
  }, []);

  const press = useCallback(async () => {
    if (stage.current !== 'idle') return;
    enter('working');
    setUnread(false);
    setResult(undefined);
    try {
      const read = await readWholeList<OverdueRow>((page, limit) => fetchOverduePage(page, limit, orgId), { id: (device) => device.id });
      if (read && read.rows.length > 0) {
        setQuestion(read);
        enter('asking');
        return;
      }
      setResult({ started: 0, notStarted: [], overdue: { started: 0, refused: 0, unknown: [], notRead: 0, changed: false } });
      await refresh();
    } catch (err) {
      // On a 401 the auth redirect handles it.
      if (!(err instanceof ListFetchError && err.status === 401)) {
        console.error('[BackupDashboard] overdue devices:', err);
        setUnread(true);
      }
    }
    enter('idle');
  }, [enter, orgId, refresh]);

  const confirm = useCallback(async () => {
    if (stage.current !== 'asking' || !question) return;
    enter('working');
    setQuestion(null);
    try {
      const outcome = await startBackups(question.rows, orgId);
      if (!outcome) return;
      const changed = question.end !== 'complete';
      const notRead = changed ? Math.max(0, question.total - question.rows.length) : 0;
      if (!mounted.current) {
        // The page with the result box is gone.
        const { started, refused, unknown } = outcome.overdue;
        showToast({
          type: refused || unknown.length || changed ? 'warning' : 'success',
          message: t('backupOverviewContent.run.overdueDevices', { started, refused, unknown: unknown.length }),
        });
        return;
      }
      setResult({ ...outcome, overdue: { ...outcome.overdue, notRead, changed } });
      await refresh();
    } finally {
      enter('idle');
    }
  }, [enter, orgId, question, refresh, t]);

  const dismiss = useCallback(() => {
    if (stage.current !== 'asking') return;
    setQuestion(null);
    enter('idle');
  }, [enter]);

  return { busy, question, unread, result, press, confirm, dismiss };
}
