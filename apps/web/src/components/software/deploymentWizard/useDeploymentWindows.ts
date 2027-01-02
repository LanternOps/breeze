import { useCallback, useEffect, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';

export type DeploymentWindow = {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  /** What the window was made for. */
  targetType?: string;
  siteIds?: string[] | null;
  groupIds?: string[] | null;
  deviceIds?: string[] | null;
};

export type DeploymentWindowsState =
  /** No single organization is selected; a window belongs to one. */
  | { status: 'noOrganization' }
  | { status: 'loading' | 'error' | 'empty' }
  | { status: 'ready'; windows: DeploymentWindow[] };

/** With less time left than this, the scheduler can miss the window. */
const MIN_REMAINING_MS = 2 * 60_000;

/**
 * Ended, or about to. A window that has ended never opens again: the scheduler
 * reads its stored start and end.
 */
export const windowIsOver = (window: DeploymentWindow, now = Date.now()) =>
  !(Date.parse(window.endTime) - now > MIN_REMAINING_MS);

/**
 * The windows a deployment of this organization can run in. The server takes
 * only the organization's own windows (a partner-wide one is refused), and the
 * scheduler starts a deployment only in a window that is `scheduled`.
 */
async function loadWindows(orgId: string): Promise<DeploymentWindow[]> {
  const response = await fetchWithAuth(`/maintenance/windows?orgId=${encodeURIComponent(orgId)}&status=scheduled`);
  if (!response.ok) throw new Error(`maintenance windows: ${response.status}`);
  const body = await response.json() as { data?: unknown } | null;
  if (!Array.isArray(body?.data)) throw new Error('maintenance windows: malformed response');
  return (body.data as Array<DeploymentWindow & { orgId: string | null; status: string }>)
    .filter((window) => window.orgId === orgId && window.status === 'scheduled' && !windowIsOver(window))
    .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
}

/** Loads while `enabled`; the answer always belongs to the `orgId` passed now. */
export function useDeploymentWindows(orgId: string | null, enabled: boolean) {
  const [answer, setAnswer] = useState<{ orgId: string; windows: DeploymentWindow[] | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled || !orgId) {
      setAnswer(null);
      return;
    }
    let live = true;
    loadWindows(orgId).then(
      (windows) => { if (live) setAnswer({ orgId, windows }); },
      () => { if (live) setAnswer({ orgId, windows: null }); },
    );
    return () => { live = false; };
  }, [enabled, orgId, attempt]);
  /** Reads again and keeps the present answer until the new one is there. */
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  /** Reads again from the loading state. */
  const retry = useCallback(() => {
    setAnswer(null);
    reload();
  }, [reload]);

  let state: DeploymentWindowsState;
  if (!orgId) state = { status: 'noOrganization' };
  else if (answer?.orgId !== orgId) state = { status: 'loading' };
  else if (answer.windows === null) state = { status: 'error' };
  else if (answer.windows.length === 0) state = { status: 'empty' };
  else state = { status: 'ready', windows: answer.windows };
  return { state, retry, reload };
}
