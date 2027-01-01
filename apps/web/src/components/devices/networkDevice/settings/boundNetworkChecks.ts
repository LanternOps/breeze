// The network checks that keep an asset from being deleted. The server refuses
// the delete while any check is bound to it, retired ones included, because
// their results are kept (DELETE /discovery/assets/:id).

import { asList } from '@/lib/asList';
import type { ActionError } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';

/** The `error` of that 409. */
export const HAS_CHECKS = 'asset_has_retained_network_checks';

/** `name` is null when only the monitor is known; `monitorId` when there is none to open. */
export type BoundCheck = { id: string; name: string | null; monitorId: string | null; retired: boolean };

type CheckRow = { id: string; name: string; managedByMonitorId?: string | null; retiredAt?: string | null };

/** Null when the checks could not be read: the server then still says it on the delete. */
export async function readBoundChecks(assetId: string): Promise<BoundCheck[] | null> {
  try {
    const response = await fetchWithAuth(`/monitors?assetId=${encodeURIComponent(assetId)}&includeRetired=true`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return asList<CheckRow>(await response.json()).map(({ id, name, managedByMonitorId, retiredAt }) => {
      const retired = Boolean(retiredAt);
      // A check is retired when its monitor is deleted, so that one has nothing to open.
      return { id, name, monitorId: retired ? null : managedByMonitorId ?? null, retired };
    });
  } catch (err) {
    console.warn('[network-settings] bound network checks could not be read', assetId, err);
    return null;
  }
}

/** The checks a refused delete tells of; null when it was refused for another reason. */
export function checksOfRefusal({ body }: ActionError): BoundCheck[] | null {
  if (!body || typeof body !== 'object') return null;
  const { error, monitorIds } = body as { error?: unknown; monitorIds?: unknown };
  if (error !== HAS_CHECKS) return null;
  return asList<unknown>(monitorIds)
    .filter((id): id is string => typeof id === 'string')
    .map((id) => ({ id, name: null, monitorId: id, retired: false }));
}
