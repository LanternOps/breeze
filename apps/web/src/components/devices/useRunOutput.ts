import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExecutionStatus } from '@breeze/shared';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import type { ExecutionOutputState } from '../scripts/ExecutionDetails';
import { isExecutionFinished } from '../scripts/executionStatus';

type RunOutput = { stdout?: string; stderr?: string; outputPurgedAt?: string | null };
type OutputRead = RunOutput & { id: string; state: ExecutionOutputState; ended: boolean };

/**
 * Full output of the open run. The history list carries only an excerpt, so
 * this reads the run's own record when it opens and again when it ends.
 */
export function useRunOutput(runs: { id?: string }[], id: string | undefined, finished: boolean) {
  const fetchWithAuth = useRecordFetch();
  const [read, setRead] = useState<OutputRead | null>(null);
  // The one read whose answer counts; an answer to any other is dropped.
  const reading = useRef<{ id: string } | null>(null);
  const endedId = useRef<string | undefined>(undefined);

  const load = useCallback(async (runId: string, background = false) => {
    const mine = { id: runId };
    reading.current = mine;
    if (!background) setRead((prev) => ({ ...(prev?.id === runId ? prev : undefined), id: runId, state: 'loading', ended: false }));
    try {
      const response = await fetchWithAuth(`/scripts/executions/${runId}`);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!response.ok) throw new Error(`output read answered ${response.status}`);
      const { status, stdout, stderr, outputPurgedAt } = (await response.json()) as RunOutput & { status: ExecutionStatus };
      if (reading.current !== mine) return;
      const ended = isExecutionFinished(status);
      if (ended) endedId.current = runId;
      setRead({ id: runId, state: 'ready', ended, stdout, stderr, outputPurgedAt });
    } catch (err) {
      if (reading.current !== mine) return;
      console.warn('[DeviceScriptHistory] could not read the output of a run', err);
      if (!background) setRead((prev) => prev && { ...prev, state: 'error' });
    }
    reading.current = null;
  }, [fetchWithAuth]);

  useEffect(() => {
    if (!id) {
      reading.current = null;
      endedId.current = undefined;
      setRead(null);
    } else if (!finished || endedId.current !== id) {
      void load(id);
    }
  }, [id, finished, load]);

  // Once newer runs push the open run off the list, only its own record says that it ended.
  useEffect(() => {
    if (!id || finished || endedId.current === id || reading.current?.id === id || runs.some((run) => run.id === id)) return;
    void load(id, true);
  }, [runs, id, finished, load]);

  const current = read?.id === id ? read : null;
  return {
    stdout: current?.stdout,
    stderr: current?.stderr,
    outputPurgedAt: current?.outputPurgedAt,
    ended: current?.ended ?? false,
    // Between the end of a run and its second read the output is not known yet.
    state: !current || (current.state === 'ready' && finished && !current.ended) ? 'loading' as const : current.state,
    retry: () => { if (id) void load(id); },
  };
}
