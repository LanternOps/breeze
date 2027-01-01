import { useCallback, useEffect, useRef, useState } from 'react';
import { navigateTo } from '@/lib/navigation';
import { readBody } from '../shared/states';
import { isExecutionFinished } from './executionStatus';
import type { ScriptExecution } from './scriptRun';

/** How far the read of the run's own record is. */
export type RunRecordState = 'loading' | 'error' | 'ready';

export interface OpenRunOptions {
  /** The run that the address names. It can be on any page of the list, or on none. */
  linkedId: string | null;
  /** The runs of the list as they were read last. */
  rows: readonly ScriptExecution[];
  read(path: string): Promise<Response>;
  /** Whether the run belongs to the script or device of the page: a link can name any run. */
  isOurs(run: ScriptExecution): boolean;
  /** Something that the page knows of every run of its list, and the record of one run does not say. */
  complete?(run: ScriptExecution): ScriptExecution;
}

export interface OpenRun {
  run: ScriptExecution | null;
  /** `loading` also between the end of a run and the read after it: what it wrote is not known yet. */
  record: RunRecordState;
  open(run: ScriptExecution): void;
  close(): void;
  readAgain(): void;
  /** The run of the address could not be opened. */
  linkFailed: boolean;
  openLinkAgain(): Promise<void>;
}

/**
 * The run whose details are open. A list leaves out what only the record of a
 * run has, so the record is read when the window opens and again when the run
 * ends. What was asked for a run that is closed by then is for nobody.
 */
export function useOpenRun({ linkedId, rows, read, isOurs, complete }: OpenRunOptions): OpenRun {
  const [run, setRun] = useState<ScriptExecution | null>(null);
  const [linkFailed, setLinkFailed] = useState(false);
  // `ended`: the record was read after the run ended, so it is complete.
  const [recordRead, setRecordRead] = useState<{ id: string; state: RunRecordState; ended: boolean } | null>(null);
  const seq = useRef(0);
  const latest = useRef({ rows, read, isOurs, complete, run });
  latest.current = { rows, read, isOurs, complete, run };

  /** Null when the session ended, and the login page is on its way. */
  const fetchRecord = useCallback(async (id: string): Promise<ScriptExecution | null> => {
    const response = await latest.current.read(`/scripts/executions/${encodeURIComponent(id)}`);
    if (response.status === 401) {
      void navigateTo('/login', { replace: true });
      return null;
    }
    const record = await readBody<ScriptExecution>(response);
    if (!latest.current.isOurs(record)) throw new Error('The run is of another script or device');
    return latest.current.complete?.(record) ?? record;
  }, []);

  // A background read leaves what the window shows alone until it has an answer.
  const readRecord = useCallback(async (id: string, background = false) => {
    const mine = ++seq.current;
    if (!background) setRecordRead({ id, state: 'loading', ended: false });
    try {
      const record = await fetchRecord(id);
      if (!record || mine !== seq.current) return;
      setRun((prev) => (prev?.id === id ? { ...prev, ...record } : prev));
      setRecordRead({ id, state: 'ready', ended: isExecutionFinished(record.status) });
    } catch (err) {
      if (mine !== seq.current) return;
      console.warn('[scripts] could not read the details of a run', err);
      if (!background) setRecordRead({ id, state: 'error', ended: false });
    }
  }, [fetchRecord]);

  const close = useCallback(() => {
    seq.current += 1;
    setRecordRead(null);
    setRun(null);
  }, []);
  const open = useCallback((next: ScriptExecution) => {
    seq.current += 1;
    setLinkFailed(false);
    setRecordRead(null);
    setRun(next);
  }, []);

  const openLinked = useCallback(async (id: string) => {
    const mine = ++seq.current;
    setLinkFailed(false);
    try {
      const record = await fetchRecord(id);
      if (!record || mine !== seq.current) return;
      const row = latest.current.rows.find((candidate) => candidate.id === id);
      setRun({ ...row, ...record });
      setRecordRead({ id, state: 'ready', ended: isExecutionFinished(record.status) });
    } catch (err) {
      if (mine !== seq.current) return;
      console.warn('[scripts] could not open the run of the link', err);
      setLinkFailed(true);
    }
  }, [fetchRecord]);

  // The address opens and closes its run. Each link is followed once: a list that is read again does not open it again.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    const before = followed.current;
    if (linkedId === before) return;
    followed.current = linkedId;
    const openId = latest.current.run?.id ?? null;
    if (linkedId === null) {
      setLinkFailed(false);
      // A read for the link that is still under way counts as its run, too.
      if (openId === null || openId === before) close();
      return;
    }
    if (linkedId === openId) return;
    close();
    void openLinked(linkedId);
  }, [linkedId, close, openLinked]);

  useEffect(() => {
    // The newest state of the open run, which a stop from inside of the window changes too.
    setRun((prev) => {
      const row = prev && rows.find((candidate) => candidate.id === prev.id);
      return row ? { ...prev, ...row } : prev;
    });
  }, [rows]);
  useEffect(() => {
    // The record could not be read, but the list brings the run after all.
    const row = linkFailed && linkedId !== null ? rows.find((candidate) => candidate.id === linkedId) : undefined;
    if (row) open(row);
  }, [linkFailed, linkedId, rows, open]);

  const id = run?.id;
  const finished = run !== null && isExecutionFinished(run.status);
  const completeId = recordRead?.ended ? recordRead.id : undefined;
  const completeIdRef = useRef(completeId);
  completeIdRef.current = completeId;
  const readIdRef = useRef<string | undefined>(undefined);
  readIdRef.current = recordRead?.state === 'ready' ? recordRead.id : undefined;
  useEffect(() => {
    if (!id) return;
    // A read that already saw the run ended is not repeated, nor the one that opened a link.
    if (finished ? completeIdRef.current === id : readIdRef.current === id) return;
    void readRecord(id);
  }, [id, finished, readRecord]);

  // Once newer runs have pushed the open run off the list, its own record is the one place that says that it ended.
  useEffect(() => {
    if (!id || finished || rows.some((candidate) => candidate.id === id)) return;
    void readRecord(id, true);
  }, [rows, id, finished, readRecord]);

  const record: RunRecordState = !recordRead || recordRead.id !== id || (recordRead.state === 'ready' && finished && !recordRead.ended)
    ? 'loading'
    : recordRead.state;

  return {
    run,
    record,
    open,
    close,
    readAgain: () => { if (id) void readRecord(id); },
    linkFailed: linkFailed && linkedId !== null,
    openLinkAgain: async () => { if (linkedId !== null) await openLinked(linkedId); },
  };
}
