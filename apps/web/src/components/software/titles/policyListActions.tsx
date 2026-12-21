import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  SOFTWARE_TITLE_BULK_MAX,
  type BulkItemsResult,
  type SoftwareTitleBulkCode,
} from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ActionError, runAction } from '../../../lib/runAction';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { bulkResultMessage } from '../../shared/list/bulkResultToast';
import type { ActionTargets, ObjectAction } from '../../shared/list/types';
import {
  competitorList,
  SOFTWARE_POLICY_WOULD_NOT_APPLY,
  wouldNotApplyMessage,
  type SoftwarePolicyCompetitor,
} from '../softwarePolicyCompetitors';
import type { SoftwareTitleActionContext } from './registry';
import { resolveSoftwareTitleTargets, type SoftwareTitleResolution } from './targets';
import { titleKeyFromRowId, type SoftwareTitleKey, type SoftwareTitleQuery, type SoftwareTitleRow } from './types';

type ListWrite = 'approve' | 'deny' | 'clear';
type TitleAction = ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>;

interface ListWriteResult {
  overrides?: SoftwarePolicyCompetitor[];
  defaultConfigPolicyLink?: { linked: boolean; error?: string };
}

/** `POST /software-inventory/bulk`: the per-title outcomes plus the row action's notes. */
type BulkWriteResult = BulkItemsResult<SoftwareTitleKey, SoftwareTitleBulkCode> & ListWriteResult;

type Translate = (key: string, opts?: Record<string, unknown>) => string;

function failedText(action: ListWrite, t: Translate): string {
  if (action === 'approve') return t('software.softwareInventory.failedToApprove');
  if (action === 'deny') return t('software.softwareInventory.failedToDeny');
  return t('software.softwareInventory.failedToClearStatus');
}

function listNameOf(action: ListWrite): string {
  return action === 'approve' ? 'Default Allowlist' : 'Default Blocklist';
}

const friendly = (code: string, _message: string, body?: unknown) =>
  code === SOFTWARE_POLICY_WOULD_NOT_APPLY ? wouldNotApplyMessage(body) : undefined;

/**
 * After an Approve or Deny: the policies the default list now takes precedence
 * over, and whether the organization's default configuration policy could be
 * linked to the list (the API says why not, e.g. it carries Privileged Access
 * settings). The entry is saved either way.
 */
function noteListWrite(action: ListWrite, result: ListWriteResult | undefined, t: Translate): void {
  if (action === 'clear') return;
  const listName = listNameOf(action);
  if (result?.overrides && result.overrides.length > 0) {
    showToast({
      type: 'warning',
      message: t('software.softwareInventory.nowOverridesPolicies', {
        policy: listName,
        names: competitorList(result.overrides),
      }),
    });
  }
  const link = result?.defaultConfigPolicyLink;
  if (link && link.linked === false) {
    showToast({
      type: 'warning',
      message: t('software.softwareInventory.defaultListNotLinked', { policy: listName, reason: link.error ?? '' }),
    });
  }
}

/**
 * One title: Approve / Deny add it to the organization's Default Allowlist /
 * Blocklist; Clear takes it off both. #9635: the API refuses Approve and Deny
 * (409 SOFTWARE_POLICY_WOULD_NOT_APPLY) when that list would govern no device
 * because another software policy wins them; runAction toasts the refusal,
 * naming the winner.
 */
async function writeDefaultList(action: ListWrite, title: SoftwareTitleKey, t: Translate) {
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
    friendly,
  });
  noteListWrite(action, result, t);
}

/** The bulk answer as one toast: counts, each skip reason, and the titles another policy still governs. */
function showBulkWriteResult(action: ListWrite, result: BulkWriteResult, t: Translate): void {
  const labels: Record<SoftwareTitleBulkCode, string> = {
    NOT_FOUND: t('software.softwareInventory.bulk.codeNotFound'),
    GOVERNED_BY_OTHER_POLICY: t('software.softwareInventory.bulk.codeGovernedByOtherPolicy'),
    MOVED_FROM_OTHER_LIST: t('software.softwareInventory.bulk.codeMovedFromOtherList'),
  };
  const { type, message, details } = bulkResultMessage(result, labels);
  // These two codes ride on titles that changed or were already set: they are
  // not skips, so the shared message does not list them.
  const results = Array.isArray(result.results) ? result.results : [];
  const changedWith = (code: SoftwareTitleBulkCode) =>
    results.filter((r) => r.code === code && (r.outcome === 'succeeded' || r.outcome === 'unchanged')).length;
  const governed = changedWith('GOVERNED_BY_OTHER_POLICY');
  if (governed > 0) {
    details.push(t('software.softwareInventory.bulk.governedDetail', { formatted: formatNumber(governed) }));
  }
  const moved = changedWith('MOVED_FROM_OTHER_LIST');
  if (moved > 0) {
    details.push(
      t('software.softwareInventory.bulk.movedDetail', {
        formatted: formatNumber(moved),
        policy: action === 'approve' ? 'Default Blocklist' : 'Default Allowlist',
      }),
    );
  }
  showToast(details.length > 0 ? { type, message, detail: details.join(' · ') } : { type, message });
}

/** Many titles in one request, written in `orgId` whatever the switcher shows by then. */
async function writeDefaultListBulk(action: ListWrite, titles: SoftwareTitleKey[], orgId: string, t: Translate) {
  const result = await runAction<BulkWriteResult>({
    request: () =>
      fetchWithAuth('/software-inventory/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, titles }),
        orgIdOverride: orgId,
      }),
    errorFallback: failedText(action, t),
    friendly,
  });
  // The write landed: a fault while describing it must not read as a failed write.
  try {
    showBulkWriteResult(action, result, t);
    noteListWrite(action, result, t);
  } catch (err) {
    console.error(`[software] the "${action}" bulk result could not be shown`, err);
    showToast({ type: 'success', message: t('software.softwareInventory.bulk.savedNoSummary') });
  }
}

/** Toasts a failure runAction has not already toasted. */
function toastUnlessToasted(err: unknown, fallback: string): void {
  if (err instanceof ActionError) return;
  showToast({ type: 'error', message: err instanceof Error && err.message ? err.message : fallback });
}

interface PendingMatching {
  action: ListWrite;
  label: string;
  /** The organization the selection was captured in: the write goes there. */
  orgId: string;
  resolution: SoftwareTitleResolution;
}

/**
 * Approve, Deny and Clear Status: the title's place on the organization's
 * default lists, for one row, ticked rows (one bulk request) or "all
 * matching" (resolved by the server, then confirmed).
 */
export function usePolicyListTitleActions(ctx: SoftwareTitleActionContext): {
  actions: TitleAction[];
  element: ReactNode;
} {
  const { t } = useTranslation('policies');
  const { scope, orgId, refresh } = ctx;
  const [pending, setPending] = useState<PendingMatching | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const resolveSeq = useRef(0);

  const resolveMatching = useCallback(
    async (action: ListWrite, label: string, targets: Extract<ActionTargets<SoftwareTitleQuery>, { mode: 'matching' }>) => {
      const seq = ++resolveSeq.current;
      const capturedOrg = targets.query.orgId;
      let resolution: SoftwareTitleResolution;
      try {
        resolution = await resolveSoftwareTitleTargets(targets.query, targets.excluded, action);
      } catch (err) {
        console.error(`[software] resolving the matching titles for "${action}" failed`, err);
        if (seq !== resolveSeq.current) return;
        toastUnlessToasted(err, t('software.softwareInventory.bulk.resolveFailed'));
        return;
      }
      if (seq !== resolveSeq.current || !capturedOrg) return;
      setPending({ action, label, orgId: capturedOrg, resolution });
    },
    [t],
  );

  const actions = useMemo<TitleAction[]>(() => {
    // The default lists belong to one organization (OD-5); the API refuses a
    // write with none chosen.
    const blockedReason = scope === 'all' ? t('software.softwareInventory.chooseOrganizationToChange') : undefined;
    const run = (action: ListWrite, label: string) => async (targets: ActionTargets<SoftwareTitleQuery>) => {
      if (targets.mode === 'matching') {
        await resolveMatching(action, label, targets);
        return;
      }
      const titles = targets.ids.map(titleKeyFromRowId);
      try {
        if (titles.length === 1) {
          await writeDefaultList(action, titles[0]!, t);
        } else if (titles.length > 1) {
          if (!orgId) throw new Error(t('software.softwareInventory.chooseOrganizationToChange'));
          await writeDefaultListBulk(action, titles, orgId, t);
        } else {
          return;
        }
      } catch (err) {
        toastUnlessToasted(err, failedText(action, t));
        return;
      }
      refresh();
    };
    const approveLabel = t('software.softwareInventory.approve');
    const denyLabel = t('software.softwareInventory.deny');
    const clearLabel = t('software.softwareInventory.clearStatus');
    // Only a title on a list has a status to clear.
    const onList = (row: SoftwareTitleRow) => row.policyStatus === 'allowed' || row.policyStatus === 'blocked';
    return [
      {
        id: 'approve',
        label: approveLabel,
        appliesTo: () => true,
        blockedReason,
        maxTargets: SOFTWARE_TITLE_BULK_MAX,
        surfaces: ['row', 'bulk'],
        run: run('approve', approveLabel),
      },
      {
        id: 'deny',
        label: denyLabel,
        appliesTo: () => true,
        blockedReason,
        maxTargets: SOFTWARE_TITLE_BULK_MAX,
        surfaces: ['row', 'bulk'],
        run: run('deny', denyLabel),
      },
      {
        id: 'clear',
        label: clearLabel,
        appliesTo: (row) => (onList(row) ? true : { reason: t('software.softwareInventory.bulk.nothingToClear') }),
        visibleFor: onList,
        blockedReason,
        maxTargets: SOFTWARE_TITLE_BULK_MAX,
        surfaces: ['row', 'bulk'],
        run: run('clear', clearLabel),
      },
    ];
  }, [t, scope, orgId, refresh, resolveMatching]);

  const pendingOrgName = useOrgStore((s) =>
    pending ? (s.organizations.find((o) => o.id === pending.orgId)?.name ?? null) : null,
  );

  const close = () => {
    resolveSeq.current += 1;
    setPending(null);
  };

  const confirm = async () => {
    if (!pending) return;
    const { action, orgId: target, resolution } = pending;
    if (resolution.overCap || resolution.eligibleIds.length === 0) return;
    setSubmitting(true);
    try {
      await writeDefaultListBulk(action, resolution.eligibleIds, target, t);
    } catch (err) {
      toastUnlessToasted(err, failedText(action, t));
      setSubmitting(false);
      setPending(null);
      return;
    }
    setSubmitting(false);
    setPending(null);
    refresh();
  };

  let element: ReactNode = null;
  if (pending) {
    const { resolution } = pending;
    const alreadyApplied = resolution.skipped.alreadyApplied ?? 0;
    const excluded = resolution.skipped.excluded ?? 0;
    const blocked = resolution.overCap || resolution.eligibleIds.length === 0;
    element = (
      <ConfirmDialog
        open
        onClose={close}
        onConfirm={() => void confirm()}
        title={
          pending.action === 'approve'
            ? t('software.softwareInventory.bulk.confirmApproveTitle')
            : pending.action === 'deny'
              ? t('software.softwareInventory.bulk.confirmDenyTitle')
              : t('software.softwareInventory.bulk.confirmClearTitle')
        }
        variant="warning"
        confirmLabel={pending.label}
        confirmDisabled={blocked}
        isLoading={submitting}
        confirmTestId="software-titles-bulk-confirm-submit"
        dialogTestId="software-titles-bulk-confirm"
        message={
          resolution.overCap
            ? t('common:list.bulk.overCap', {
                action: pending.label,
                max: formatNumber(resolution.maxTargets ?? SOFTWARE_TITLE_BULK_MAX),
                eligible: formatNumber(resolution.eligibleCount),
              })
            : resolution.eligibleIds.length === 0
              ? t('software.softwareInventory.bulk.noneToChange')
              : t('software.softwareInventory.bulk.toChange', { formatted: formatNumber(resolution.eligibleCount) })
        }
      >
        <div className="space-y-1 text-sm">
          <p>{t('software.softwareInventory.bulk.organization', { name: pendingOrgName ?? pending.orgId })}</p>
          {alreadyApplied > 0 && (
            <p>{t('software.softwareInventory.bulk.alreadyApplied', { formatted: formatNumber(alreadyApplied) })}</p>
          )}
          {excluded > 0 && <p>{t('software.softwareInventory.bulk.excluded', { formatted: formatNumber(excluded) })}</p>}
          {pending.action === 'approve' && !blocked && (
            <p className="text-muted-foreground">{t('software.softwareInventory.bulk.approveMeaning')}</p>
          )}
        </div>
      </ConfirmDialog>
    );
  }

  return { actions, element };
}
