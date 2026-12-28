import type { DeviceOptionPage, FilterConditionGroup, FilterPreviewResult } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { readBody, useRead, type Read } from '../shared/states/useRead';

/** How many devices a target reaches, as far as the caller may see. */
export interface TargetCount {
  devices: number;
  /** Organizations holding at least one of them; missing when the count was not asked for an owner. */
  organizations?: number;
  /** The caller sees only part of the target: the number is a lower bound. */
  partial?: boolean;
  /** A run refuses the filter and reaches nothing: the fields it refuses, or none when a device group is why. */
  refused?: { fields: string[] };
}

/** Whose devices are counted: of all organizations of the partner, of one, or (neither) of what the header shows. */
export interface TargetCountScope {
  orgId?: string;
  allOrgs?: boolean;
}

/** The owner a count is asked for, in the words of the API. */
export const countOwner = ({ orgId, allOrgs }: TargetCountScope): 'partner' | 'organization' | undefined =>
  allOrgs ? 'partner' : orgId ? 'organization' : undefined;

/** A run does not reach a quarantined device: it takes no command. The preview of a filter leaves them out itself (`forRun`). */
export const RUN_EXCLUDED_STATUS = 'quarantined';

export const countOfPreview = (preview: FilterPreviewResult): TargetCount => ({
  devices: preview.totalCount,
  organizations: preview.organizationCount,
  partial: preview.partial,
  refused: preview.runRefused,
});

interface UseTargetCountInput extends TargetCountScope {
  /** All devices, those a filter matches, or null to count nothing. */
  target: { type: 'all' } | { type: 'filter'; filter: FilterConditionGroup } | null;
  siteId?: string;
  status?: string;
  excludeStatus?: string;
  osType?: string;
}

/** The devices a run of `target` started now would reach. Read again whenever the owner or the target changes. */
export function useTargetCount({ target, orgId, allOrgs = false, siteId, status, excludeStatus, osType }: UseTargetCountInput): Read<TargetCount> {
  const owner = countOwner({ orgId, allOrgs });
  const params = new URLSearchParams();
  if (!allOrgs && orgId) params.set('orgId', orgId);
  let body: string | undefined;
  if (target?.type === 'filter') {
    body = JSON.stringify({ conditions: target.filter, limit: 1, owner, forRun: true });
  } else {
    params.set('limit', '1');
    if (owner) params.set('owner', owner);
    for (const [name, value] of Object.entries({ siteId, status, excludeStatus, osType })) if (value) params.set(name, value);
  }
  const query = params.toString();
  const url = `${body ? '/filters/preview' : '/devices/options'}${query ? `?${query}` : ''}`;

  return useRead<TargetCount>(target ? `${url} ${body ?? ''}` : null, async (_key, signal) => {
    const scope = allOrgs ? { skipOrgIdInjection: true } : {};
    if (body) {
      const res = await fetchWithAuth(url, { method: 'POST', body, signal, ...scope });
      return countOfPreview((await readBody<{ data: FilterPreviewResult }>(res)).data);
    }
    const { page } = await readBody<DeviceOptionPage>(await fetchWithAuth(url, { signal, ...scope }));
    if (typeof page?.total !== 'number') throw new Error('The device count came without its number');
    return { devices: page.total, organizations: page.organizationCount, partial: page.partial };
  });
}
