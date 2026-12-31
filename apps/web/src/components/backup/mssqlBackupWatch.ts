import { fetchWithAuth } from '../../stores/auth';
import { readWhileVisible, type ReadPace } from './readWhileVisible';

/** Every 10 seconds for five minutes, then once a minute: about two hours in all. A backup may take longer than that. */
export const JOB_PACE: ReadPace = [{ reads: 30, everyMs: 10_000 }, { reads: 115, everyMs: 60_000 }];

/**
 * What the watch of a started backup found.
 * - `ended`: the job has one of its last states.
 * - `notReadable`: this person may not read the job.
 * - `unknown`: the job is not there, or it still ran when the last read was used up.
 */
export type WatchedBackup = { kind: 'ended'; status: string } | { kind: 'notReadable' } | { kind: 'unknown' };

/** Reads the backup job until it has ended. Returns the stop, for a page that is left. */
export function watchBackupJob(jobId: string, orgId: string | undefined, onResult: (result: WatchedBackup) => void): () => void {
  return readWhileVisible({
    pace: JOB_PACE,
    onGiveUp: () => onResult({ kind: 'unknown' }),
    read: async () => {
      const response = await fetchWithAuth(`/backup/jobs/${encodeURIComponent(jobId)}`, { orgIdOverride: orgId });
      if (response.status === 403) {
        onResult({ kind: 'notReadable' });
        return true;
      }
      if (response.status === 404) {
        onResult({ kind: 'unknown' });
        return true;
      }
      if (!response.ok) return false;
      const status = (await response.json() as { status?: unknown } | null)?.status;
      if (typeof status !== 'string' || status === 'pending' || status === 'running') return false;
      onResult({ kind: 'ended', status });
      return true;
    },
  });
}
