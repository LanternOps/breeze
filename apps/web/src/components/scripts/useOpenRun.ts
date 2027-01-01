import { useCallback, useEffect, useRef, useState } from 'react';
import { navigateTo } from '@/lib/navigation';
import { readBody } from '../shared/states';
import { isExecutionFinished } from './executionStatus';
import type { ScriptExecution } from './scriptRun';

/** So many failed background reads in a row, and the window says that it may be out of date. */
const FAILURES_TO_SAY = 3;

/** A run that the server called ended does not go on again: an answer from before its end comes late. */
function newerOf(shown: ScriptExecution, read: ScriptExecution): ScriptExecution {
  const overtaken = isExecutionFinished(shown.status) && !isExecutionFinished(read.status);
  return overtaken ? { ...read, ...shown } : { ...shown, ...read };
}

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
  /** Resolves when the read has ended. */
  readAgain(): Promise<void>;
  /** The run is off the list and its record could not be read several times in a row: it may have gone on since. */
  mayBeOld: boolean;
  /** The run of the address could not be opened. */
  linkFailed: boolean;
  openLinkAgain(): Promise<void>;
}

/**
 * The run whose details are open. A list leaves out what only the record of a
 * run has, so the record is read when the window opens and again when the run
 * ends. Once newer runs have pushed the open run off the list, its record is
 * the one place that says how it goes on, so it is read with each new list.
 * One read at a time: a slow answer is waited for, not asked for again. What
 * was asked for a run that is closed by then is for nobody.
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

  // The read on its way, and what was known of the run when the last one began.
  const onItsWay = useRef<{ background: boolean; ended: Promise<void> } | null>(null);
  const began = useRef<{ id: string; rows: readonly ScriptExecution[]; finished: boolean } | null>(null);
  const [readsEnded, setReadsEnded] = useState(0);
  const [failures, setFailures] = useState(0);
  const forget = useCallback(() => {
    seq.current += 1;
    onItsWay.current = null;
    began.current = null;
    setFailures(0);
    setRecordRead(null);
  }, []);

  // A background read leaves what the window shows alone until it has an answer.
  const readRecord = useCallback((id: string, background = false): Promise<void> => {
    if (onItsWay.current) {
      // Somebody waits for it now.
      if (!background && onItsWay.current.background) {
        onItsWay.current.background = false;
        setRecordRead({ id, state: 'loading', ended: false });
      }
      return onItsWay.current.ended;
    }
    const mine = ++seq.current;
    const { rows: rowsNow, run: runNow } = latest.current;
    const wasFinished = runNow !== null && isExecutionFinished(runNow.status);
    began.current = { id, rows: rowsNow, finished: wasFinished };
    if (!background) setRecordRead({ id, state: 'loading', ended: false });
    const reading = { background, ended: Promise.resolve() };
    onItsWay.current = reading;
    reading.ended = (async () => {
      try {
        const record = await fetchRecord(id);
        if (!record || mine !== seq.current) return;
        setRun((prev) => (prev?.id === id ? newerOf(prev, record) : prev));
        setRecordRead({ id, state: 'ready', ended: wasFinished || isExecutionFinished(record.status) });
        setFailures(0);
      } catch (err) {
        if (mine !== seq.current) return;
        console.warn('[scripts] could not read the details of a run', err);
        if (reading.background) setFailures((n) => n + 1);
        else setRecordRead({ id, state: 'error', ended: false });
      } finally {
        if (mine === seq.current) {
          onItsWay.current = null;
          setReadsEnded((n) => n + 1);
        }
      }
    })();
    return reading.ended;
  }, [fetchRecord]);

  const close = useCallback(() => {
    forget();
    setRun(null);
  }, [forget]);
  const open = useCallback((next: ScriptExecution) => {
    forget();
    setLinkFailed(false);
    setRun(next);
  }, [forget]);

  const openLinked = useCallback(async (id: string) => {
    const mine = ++seq.current;
    began.current = { id, rows: latest.current.rows, finished: false };
    setLinkFailed(false);
    try {
      const record = await fetchRecord(id);
      if (!record || mine !== seq.current) return;
      const row = latest.current.rows.find((candidate) => candidate.id === id);
      setRun(row ? newerOf(row, record) : record);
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
      return row ? newerOf(prev, row) : prev;
    });
  }, [rows]);
  useEffect(() => {
    // The record could not be read, but the list brings the run after all.
    const row = linkFailed && linkedId !== null ? rows.find((candidate) => candidate.id === linkedId) : undefined;
    if (row) open(row);
  }, [linkFailed, linkedId, rows, open]);

  const id = run?.id;
  const finished = run !== null && isExecutionFinished(run.status);
  const onList = rows.some((candidate) => candidate.id === id);
  const recordComplete = recordRead?.id === id && recordRead?.ended === true;
  useEffect(() => {
    // `readsEnded`: what changed while a read was on its way is looked at after it.
    if (!id || onItsWay.current) return;
    const last = began.current?.id === id ? began.current : null;
    if (!last) void readRecord(id);
    // A read from after the end that failed is left to Retry.
    else if (finished) { if (!recordComplete && !last.finished) void readRecord(id); }
    else if (!onList && last.rows !== rows) void readRecord(id, true);
  }, [id, finished, recordComplete, onList, rows, readsEnded, readRecord]);

  const record: RunRecordState = !recordRead || recordRead.id !== id || (recordRead.state === 'ready' && finished && !recordRead.ended)
    ? 'loading'
    : recordRead.state;

  return {
    run,
    record,
    open,
    close,
    // With a record on screen it stays there until the next one comes.
    readAgain: async () => { if (id) await readRecord(id, record === 'ready'); },
    mayBeOld: failures >= FAILURES_TO_SAY && !finished && !onList,
    linkFailed: linkFailed && linkedId !== null,
    openLinkAgain: async () => { if (linkedId !== null) await openLinked(linkedId); },
  };
}
