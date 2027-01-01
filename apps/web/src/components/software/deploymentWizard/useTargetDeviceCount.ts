import { useCallback, useEffect, useState } from 'react';
import { MAX_GROUP_EXECUTION_VERDICT_IDS, type DeploymentTargetConfig, type FilterPreviewResult } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { parseGroupVerdicts } from '@/lib/groupExecutionVerdicts';
import { countOfPreview, type TargetCount } from '../../filters/useTargetCount';

export type TargetDeviceCount =
  | { status: 'idle' | 'loading' | 'error' }
  | ({ status: 'ready' } & Count)
  /** Create refuses this filter. */
  | { status: 'refused'; count: TargetCount };

async function readJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetchWithAuth(url, init);
  if (!response.ok) throw new Error(`device count: ${response.status}`);
  return response.json();
}

function requireCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('device count: malformed response');
  return value;
}

type Count = { count: number; bound: 'exact' | 'atLeast' | 'upTo' };

/** The devices the server would run on, from its own verdict: none of a refused group, the admitted ones of a reviewed group. */
async function countGroups(groupIds: string[]): Promise<number> {
  let total = 0;
  for (let i = 0; i < groupIds.length; i += MAX_GROUP_EXECUTION_VERDICT_IDS) {
    const chunk = groupIds.slice(i, i + MAX_GROUP_EXECUTION_VERDICT_IDS);
    // runaction-exempt: a read sent as POST for its id list; the caller shows the failure.
    const verdicts = parseGroupVerdicts(await readJson('/groups/execution-verdicts', {
      method: 'POST',
      body: JSON.stringify({ groupIds: chunk }),
    }));
    const byId = new Map(verdicts.map((verdict) => [verdict.groupId, verdict.execution]));
    for (const id of chunk) {
      const execution = byId.get(id);
      if (!execution) throw new Error('device count: a group was not answered');
      if (execution.source === 'refused') continue;
      total += execution.source === 'admissions' ? requireCount(execution.admitted) : execution.memberCount;
    }
  }
  return total;
}

async function countDevices(target: DeploymentTargetConfig, orgId: string): Promise<Count | { refused: TargetCount }> {
  const org = `orgId=${encodeURIComponent(orgId)}`;
  if (target.type === 'groups') {
    const groupIds = [...new Set(target.groupIds ?? [])];
    // The members of several groups can overlap.
    return { count: await countGroups(groupIds), bound: groupIds.length > 1 ? 'upTo' : 'exact' };
  }
  if (target.type === 'filter') {
    // runaction-exempt: a read sent as POST for its conditions; the caller shows the failure.
    const body = await readJson(`/filters/preview?${org}`, {
      method: 'POST',
      body: JSON.stringify({ conditions: target.filter, limit: 1, forRun: true }),
    }) as { data?: FilterPreviewResult } | null;
    const count = requireCount(body?.data?.totalCount);
    const preview = countOfPreview(body!.data!);
    return preview.refused ? { refused: preview } : { count, bound: 'upTo' };
  }
  // The options leave out devices that "all devices" still covers, such as removed ones.
  const body = await readJson(`/devices/options?${org}&limit=1`) as { page?: { total?: unknown } } | null;
  return { count: requireCount(body?.page?.total), bound: 'atLeast' };
}

/**
 * How many devices a group, filter or whole-organization target covers right
 * now. The server resolves the real set when the deployment is created, so this
 * is an indication for the review step. Pass null when there is nothing to count
 * (the chosen devices are known, or no organization is selected).
 */
export function useTargetDeviceCount(target: DeploymentTargetConfig | null, orgId: string | null) {
  const [state, setState] = useState<TargetDeviceCount>({ status: 'idle' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!target || !orgId) {
      setState({ status: 'idle' });
      return;
    }
    let live = true;
    setState({ status: 'loading' });
    countDevices(target, orgId).then(
      (result) => {
        if (live) setState('refused' in result ? { status: 'refused', count: result.refused } : { status: 'ready', ...result });
      },
      () => { if (live) setState({ status: 'error' }); },
    );
    return () => { live = false; };
  }, [target, orgId, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, retry };
}
