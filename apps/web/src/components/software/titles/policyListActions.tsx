import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../../stores/auth';
import { ActionError, runAction } from '../../../lib/runAction';
import { showToast } from '../../shared/Toast';
import type { ObjectAction } from '../../shared/list/types';
import {
  competitorList,
  SOFTWARE_POLICY_WOULD_NOT_APPLY,
  wouldNotApplyMessage,
  type SoftwarePolicyCompetitor,
} from '../softwarePolicyCompetitors';
import type { SoftwareTitleActionContext } from './registry';
import { titleKeyFromRowId, type SoftwareTitleKey, type SoftwareTitleQuery, type SoftwareTitleRow } from './types';

type ListWrite = 'approve' | 'deny' | 'clear';

interface ListWriteResult {
  overrides?: SoftwarePolicyCompetitor[];
  defaultConfigPolicyLink?: { linked: boolean; error?: string };
}

function titleKeys(targets: Parameters<ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>['run']>[0]): SoftwareTitleKey[] {
  // Row actions only in this wave: the list has no selection, so never "all matching".
  if (targets.mode !== 'ids') throw new Error('Software title actions take ticked titles only');
  return targets.ids.map(titleKeyFromRowId);
}

/**
 * Approve / Deny add the title to the organization's Default Allowlist /
 * Blocklist; Clear takes it off both. #9635: the API refuses Approve and Deny
 * (409 SOFTWARE_POLICY_WOULD_NOT_APPLY) when that list would govern no device
 * because another software policy wins them; runAction toasts the refusal,
 * naming the winner. On success the API may report policies the default now
 * takes precedence over, and whether the default configuration policy could
 * be linked to the list.
 */
type Translate = (key: string, opts?: Record<string, unknown>) => string;

function failedText(action: ListWrite, t: Translate): string {
  if (action === 'approve') return t('software.softwareInventory.failedToApprove');
  if (action === 'deny') return t('software.softwareInventory.failedToDeny');
  return t('software.softwareInventory.failedToClearStatus');
}

async function writeDefaultList(action: ListWrite, title: SoftwareTitleKey, t: Translate) {
  const listName = action === 'approve' ? 'Default Allowlist' : 'Default Blocklist';
  const successMessage =
    action === 'approve'
      ? t('software.softwareInventory.addedToAllowlist', { name: title.name })
      : action === 'deny'
        ? t('software.softwareInventory.addedToBlocklist', { name: title.name })
        : t('software.softwareInventory.statusCleared', { name: title.name });
  const result = await runAction<ListWriteResult>({
    request: () =>
      fetchWithAuth(`/software-inventory/${action}`, {
        method: 'POST',
        body: JSON.stringify({ softwareName: title.name, vendor: title.vendor || undefined }),
      }),
    errorFallback: failedText(action, t),
    successMessage,
    friendly: (code, _message, body) =>
      code === SOFTWARE_POLICY_WOULD_NOT_APPLY ? wouldNotApplyMessage(body) : undefined,
  });
  if (action === 'clear') return;
  if (result?.overrides && result.overrides.length > 0) {
    showToast({
      type: 'warning',
      message: t('software.softwareInventory.nowOverridesPolicies', {
        policy: listName,
        names: competitorList(result.overrides),
      }),
    });
  }
  // The entry is saved; the organization's default configuration policy may not
  // be linked to it (the API says why, e.g. it carries Privileged Access settings).
  const link = result?.defaultConfigPolicyLink;
  if (link && link.linked === false) {
    showToast({
      type: 'warning',
      message: t('software.softwareInventory.defaultListNotLinked', { policy: listName, reason: link.error ?? '' }),
    });
  }
}

/** Approve, Deny and Clear Status: the title's place on the organization's default lists. */
export function usePolicyListTitleActions(ctx: SoftwareTitleActionContext): {
  actions: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[];
} {
  const { t } = useTranslation('policies');
  const { scope, refresh } = ctx;
  const actions = useMemo<ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[]>(() => {
    // The default lists belong to one organization (OD-5); the API refuses a
    // write with none chosen.
    const blockedReason = scope === 'all' ? t('software.softwareInventory.chooseOrganizationToChange') : undefined;
    const run = (action: ListWrite) => async (targets: Parameters<ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>['run']>[0]) => {
      for (const title of titleKeys(targets)) {
        try {
          await writeDefaultList(action, title, t);
        } catch (err) {
          if (err instanceof ActionError) return; // runAction already toasted
          showToast({ type: 'error', message: err instanceof Error ? err.message : failedText(action, t) });
          return;
        }
      }
      refresh();
    };
    return [
      {
        id: 'approve',
        label: t('software.softwareInventory.approve'),
        appliesTo: () => true,
        blockedReason,
        surfaces: ['row'],
        run: run('approve'),
      },
      {
        id: 'deny',
        label: t('software.softwareInventory.deny'),
        appliesTo: () => true,
        blockedReason,
        surfaces: ['row'],
        run: run('deny'),
      },
      {
        id: 'clear',
        label: t('software.softwareInventory.clearStatus'),
        appliesTo: () => true,
        // Only a title on a list has a status to clear.
        visibleFor: (row) => row.policyStatus === 'allowed' || row.policyStatus === 'blocked',
        blockedReason,
        surfaces: ['row'],
        run: run('clear'),
      },
    ];
  }, [t, scope, refresh]);
  return { actions };
}
