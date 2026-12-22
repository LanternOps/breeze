import { useCallback, useEffect, useState } from 'react';
import type { DeploymentTargetConfig } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { asList } from '@/lib/asList';

export type TargetDeviceCount =
  | { status: 'idle' | 'loading' | 'error' }
  /** `upperBound`: the members of several groups can overlap. */
  | { status: 'ready'; count: number; upperBound: boolean };

async function readJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetchWithAuth(url, init);
  if (!response.ok) throw new Error(`device count: ${response.status}`);
  return response.json();
}

function requireCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('device count: malformed response');
  return value;
}

async function countDevices(target: DeploymentTargetConfig, orgId: string): Promise<{ count: number; upperBound: boolean }> {
  const org = `orgId=${encodeURIComponent(orgId)}`;
  if (target.type === 'groups') {
    const wanted = new Set(target.groupIds ?? []);
    const groups = (asList(await readJson(`/device-groups?${org}`), 'groups') as Array<{ id?: string; deviceCount?: unknown }>)
      .filter((group) => group.id !== undefined && wanted.has(group.id));
    if (groups.length !== wanted.size) throw new Error('device count: a group is missing');
    return { count: groups.reduce((sum, group) => sum + requireCount(group.deviceCount), 0), upperBound: wanted.size > 1 };
  }
  if (target.type === 'filter') {
    const body = await readJson(`/filters/preview?${org}`, {
      method: 'POST',
      body: JSON.stringify({ conditions: target.filter, limit: 1 }),
    }) as { data?: { totalCount?: unknown } } | null;
    return { count: requireCount(body?.data?.totalCount), upperBound: false };
  }
  const body = await readJson(`/devices/options?${org}&limit=1`) as { page?: { total?: unknown } } | null;
  return { count: requireCount(body?.page?.total), upperBound: false };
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
      (result) => { if (live) setState({ status: 'ready', ...result }); },
      () => { if (live) setState({ status: 'error' }); },
    );
    return () => { live = false; };
  }, [target, orgId, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, retry };
}
