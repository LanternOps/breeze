import { useCallback, useEffect, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';

export type DeploymentWindow = { id: string; name: string; startTime: string; endTime: string };

export type DeploymentWindowsState =
  /** No single organization is selected; a window belongs to one. */
  | { status: 'noOrganization' }
  | { status: 'loading' | 'error' | 'empty' }
  | { status: 'ready'; windows: DeploymentWindow[] };

/** A window that has ended never opens again: the scheduler reads its stored start and end. */
export const windowHasEnded = (window: DeploymentWindow, now = Date.now()) => !(Date.parse(window.endTime) > now);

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
    .filter((window) => window.orgId === orgId && window.status === 'scheduled' && !windowHasEnded(window))
    .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
}

/** Loads while `enabled`; the answer always belongs to the `orgId` passed now. */
export function useDeploymentWindows(orgId: string | null, enabled: boolean) {
  const [answer, setAnswer] = useState<{ orgId: string; windows: DeploymentWindow[] | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled || !orgId) return;
    let live = true;
    setAnswer(null);
    loadWindows(orgId).then(
      (windows) => { if (live) setAnswer({ orgId, windows }); },
      () => { if (live) setAnswer({ orgId, windows: null }); },
    );
    return () => { live = false; };
  }, [enabled, orgId, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  let state: DeploymentWindowsState;
  if (!orgId) state = { status: 'noOrganization' };
  else if (answer?.orgId !== orgId) state = { status: 'loading' };
  else if (answer.windows === null) state = { status: 'error' };
  else if (answer.windows.length === 0) state = { status: 'empty' };
  else state = { status: 'ready', windows: answer.windows };
  return { state, retry };
}
