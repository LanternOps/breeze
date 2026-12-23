import { useCallback, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import { readWholeList, type WholeListRead } from '../../lib/readWholeList';
import { type BackupRunOutcome, groupNotStarted } from './BackupRunResult';
import { fetchOverduePage, type OverdueRow } from './overdueDevices';

/** How many devices are asked to start at the same time. */
const AT_A_TIME = 4;

type Start = { outcome: 'started'; jobs: number } | { outcome: 'refused'; reason: string } | { outcome: 'unknown' | 'signed-out' };

async function startBackup(id: string): Promise<Start> {
  let response: Response;
  try {
    // runaction-exempt: one request per device; the result box reports every outcome together.
    response = await fetchWithAuth(`/backup/jobs/run/${id}`, { method: 'POST' });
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

async function startBackups(devices: readonly OverdueRow[]): Promise<BackupRunOutcome | null> {
  const left = [...devices];
  const refused: Array<{ name: string; reason: string }> = [];
  const unknown: string[] = [];
  let jobs = 0;
  let started = 0;
  let signedOut = false;
  const work = async () => {
    for (let next = left.shift(); next && !signedOut; next = left.shift()) {
      const start = await startBackup(next.id);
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
    overdue: { started, refused: refused.length, unknown, notRead: 0 },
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

/** "Run overdue": reads every overdue device, asks with the number, and starts a backup on each. */
export function useOverdueRun(refresh: () => Promise<void>): OverdueRun {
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
      const read = await readWholeList<OverdueRow>(fetchOverduePage, { id: (device) => device.id });
      if (read && read.rows.length > 0) {
        setQuestion(read);
        enter('asking');
        return;
      }
      setResult({ started: 0, notStarted: [], overdue: { started: 0, refused: 0, unknown: [], notRead: 0 } });
      await refresh();
    } catch (err) {
      // On a 401 the auth redirect handles it.
      if (!(err instanceof ListFetchError && err.status === 401)) {
        console.error('[BackupDashboard] overdue devices:', err);
        setUnread(true);
      }
    }
    enter('idle');
  }, [enter, refresh]);

  const confirm = useCallback(async () => {
    if (stage.current !== 'asking' || !question) return;
    enter('working');
    setQuestion(null);
    try {
      const outcome = await startBackups(question.rows);
      if (!outcome) return;
      const notRead = question.end === 'complete' ? 0 : Math.max(0, question.total - question.rows.length);
      setResult({ ...outcome, overdue: { ...outcome.overdue!, notRead } });
      await refresh();
    } finally {
      enter('idle');
    }
  }, [enter, question, refresh]);

  const dismiss = useCallback(() => {
    if (stage.current !== 'asking') return;
    setQuestion(null);
    enter('idle');
  }, [enter]);

  return { busy, question, unread, result, press, confirm, dismiss };
}
