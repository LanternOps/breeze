// Approve and dismiss for the ticked assets of the network asset list.
import type { TFunction } from 'i18next';
import type { NetworkAssetListRow } from '@breeze/shared';
import { mayHaveHappened, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import type { ActionTargets, ObjectAction, RowFacts } from '../shared/list/types';
import { showToast } from '../shared/Toast';
import type { NetworkAssetQuery } from './networkAssetSource';

export type OrgCount = { orgId: string; orgName: string; count: number };

/** The most ids the server takes in one request. */
const BULK_LIMIT = 200;

/** The list's `getRowFacts`: without it neither action knows the customer of a ticked row. */
export function networkAssetRowFacts(row: NetworkAssetListRow): RowFacts {
  return { class: 'network', status: row.facts?.approvalStatus ?? '', orgId: row.orgId, siteId: row.siteId, decommissioned: false };
}

export function networkAssetBulkActions({ t, onChanged, orgNameOf, confirm: askFirst }: {
  t: TFunction;
  /**
   * Read list and numbers again. `done`: the server changed the ticked assets, so
   * the page clears the ticks. `unknown`: no answer, or one that does not say which were changed, so they stay.
   */
  onChanged(outcome: 'done' | 'unknown'): void;
  orgNameOf(id: string): string;
  /** Asked before the assets of several customers are approved. */
  confirm: (counts: OrgCount[]) => Promise<boolean>;
}): ObjectAction<NetworkAssetListRow, NetworkAssetQuery>[] {
  /** The ticked ids and how many there are of each customer, by name. */
  const read = (targets: ActionTargets<NetworkAssetQuery>): { ids: string[]; counts: OrgCount[] } => {
    // `matching: false` and `networkAssetRowFacts` rule both out: never guess whose assets are changed.
    if (targets.mode !== 'ids' || targets.facts.length !== targets.ids.length) {
      throw new Error('Network assets are approved and dismissed by id, with the organization of each');
    }
    const byOrg = new Map<string, number>();
    for (const { orgId } of targets.facts) byOrg.set(orgId, (byOrg.get(orgId) ?? 0) + 1);
    const counts = [...byOrg].map(([orgId, count]) => ({ orgId, orgName: orgNameOf(orgId), count }));
    return { ids: targets.ids, counts: counts.sort((a, b) => a.orgName.localeCompare(b.orgName)) };
  };

  /** Without `orgId` the server takes the assets of every customer the user may change. */
  const send = async (decision: 'approve' | 'dismiss', ids: string[], orgId: string | null) => {
    const approve = decision === 'approve';
    const path = approve ? '/discovery/assets/bulk-approve' : '/discovery/assets/bulk-dismiss';
    try {
      const data = await runAction<{ approvedCount?: number; dismissedCount?: number } | null>({
        request: () => fetchWithAuth(orgId ? `${path}?orgId=${encodeURIComponent(orgId)}` : path, {
          method: 'POST',
          body: JSON.stringify({ assetIds: ids }),
          skipOrgIdInjection: true,
        }),
        errorFallback: approve ? t('networkAssets:actions.approveFailed') : t('networkAssets:actions.dismissFailed'),
        // Without a clear answer it may be done: that is said below, not "failed".
        suppressErrorToast: (status) => status === 0 || status >= 500,
      });
      // The number the server changed, which can be less than the number sent.
      const count = approve ? data?.approvedCount : data?.dismissedCount;
      if (typeof count === 'number' && count < ids.length) {
        const some = { changed: count, total: ids.length };
        showToast({
          type: 'warning',
          message: approve ? t('networkAssets:actions.approvedSome', some) : t('networkAssets:actions.dismissedSome', some),
          // It does not name the others: no tick goes, rather than one of an asset that was refused.
          detail: t('common:list.bulkResult.notNamed'),
        });
        onChanged('unknown');
        return;
      }
      const done = typeof count !== 'number'
        ? (approve ? t('networkAssets:actions.approvedUncounted') : t('networkAssets:actions.dismissedUncounted'))
        : (approve ? t('networkAssets:actions.approved', { count }) : t('networkAssets:actions.dismissed', { count }));
      showToast({ type: 'success', message: done });
    } catch (err) {
      if (mayHaveHappened(err)) {
        showToast({ type: 'warning', message: approve ? t('networkAssets:actions.approveUnknown') : t('networkAssets:actions.dismissUnknown') });
        onChanged('unknown');
      }
      // The bulk bar takes it from here: what was said is not said twice, and the ticks stay.
      throw err;
    }
    onChanged('done');
  };

  const shared = {
    permission: 'devices:write',
    surfaces: ['bulk'],
    matching: false,
    maxTargets: BULK_LIMIT,
    overCapReason: t('networkAssets:actions.overCap', { count: BULK_LIMIT }),
    appliesTo: () => true,
    appliesToFacts: () => true,
  } satisfies Partial<ObjectAction<NetworkAssetListRow, NetworkAssetQuery>>;

  return [
    {
      ...shared,
      id: 'approve',
      label: t('networkAssets:actions.approve'),
      // The server takes one customer in a request. Once it takes several (#15691, wave 4), only this line goes.
      sameOrg: true,
      run: async (targets) => {
        const { ids, counts } = read(targets);
        if (counts.length > 1 && !(await askFirst(counts))) return;
        await send('approve', ids, counts.length === 1 ? counts[0]!.orgId : null);
      },
    },
    {
      ...shared,
      id: 'dismiss',
      label: t('networkAssets:actions.dismiss'),
      sameOrg: true,
      run: async (targets) => {
        const { ids, counts } = read(targets);
        if (counts.length !== 1) {
          showToast({ type: 'error', message: t('networkAssets:actions.oneCustomer') });
          return;
        }
        await send('dismiss', ids, counts[0]!.orgId);
      },
    },
  ];
}
