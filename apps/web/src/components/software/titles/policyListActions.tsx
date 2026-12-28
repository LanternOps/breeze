import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  SOFTWARE_TITLE_BULK_MAX,
  type BulkItemsResult,
  type SoftwareTitleApproval,
  type SoftwareTitleApprovalCounts,
  type SoftwareTitleBulkCode,
  type SoftwareTitleCoveringRule,
  type SoftwareTitleStillCovered,
} from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { usePermissions } from '../../../lib/permissions';
import { ActionError, runAction } from '../../../lib/runAction';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { knownTitleRemovalSummary } from '../removal/TitleRemovalStatus';
import { bulkResultMessage } from '../../shared/list/bulkResultToast';
import type { ActionTargets, ObjectAction } from '../../shared/list/types';
import { SOFTWARE_POLICY_WOULD_NOT_APPLY, wouldNotApplyMessage } from '../softwarePolicyCompetitors';
import { DEFAULT_ALLOWLIST, DEFAULT_BLOCKLIST, softwarePolicyDisplayName } from '../softwarePolicyName';
import { noteDefaultListWrite, type DefaultListWriteNotes } from './defaultListNotes';
import type { SoftwareTitleActionContext } from './registry';
import { resolveSoftwareTitleTargets, type SoftwareTitleResolution } from './targets';
import { useTitlesChange } from './useTitlesChange';
import { titleKeyFromRowId, type SoftwareTitleKey, type SoftwareTitleQuery, type SoftwareTitleRow } from './types';

type ListWrite = 'approve' | 'deny' | 'clear';
type TitleAction = ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>;

interface ListWriteResult extends DefaultListWriteNotes {
  /** Clear and Approve: the queued automatic uninstalls it cancelled (#14794). */
  uninstallsCancelled?: number;
}

/** `POST /software-inventory/bulk`: the per-title outcomes plus the row action's notes. */
type BulkWriteResult = BulkItemsResult<SoftwareTitleKey, SoftwareTitleBulkCode> &
  ListWriteResult & {
    /** Approve: the titles now allowed, and the ones only taken off the Default Blocklist (#14797). */
    approval?: SoftwareTitleApprovalCounts;
    /** Approve: the titles other rules of the Default Blocklist still cover. */
    stillCovered?: SoftwareTitleStillCovered[];
  };

type Translate = (key: string, opts?: Record<string, unknown>) => string;

function failedText(action: ListWrite, t: Translate): string {
  if (action === 'approve') return t('software.softwareInventory.failedToApprove');
  if (action === 'deny') return t('software.softwareInventory.failedToDeny');
  return t('software.softwareInventory.failedToClearStatus');
}

/** Approve and Deny put the title on a list; Clear has nothing to note. */
function noteListWrite(action: ListWrite, result: ListWriteResult | undefined): void {
  if (action !== 'clear') noteDefaultListWrite(action === 'approve' ? DEFAULT_ALLOWLIST : DEFAULT_BLOCKLIST, result);
}

const friendly = (code: string, _message: string, body?: unknown) =>
  code === SOFTWARE_POLICY_WOULD_NOT_APPLY ? wouldNotApplyMessage(body) : undefined;

/** The rules as the toast names them, each once: `Zoom*, Zoom (Zoom Inc)`. */
function ruleNames(rules: SoftwareTitleCoveringRule[]): string {
  return [...new Set(rules.map((rule) => (rule.vendor ? `${rule.name} (${rule.vendor})` : rule.name)))].join(', ');
}

/** The rules that uninstall the title now, and the ones that only mark it as blocked, each with its message. */
function coverMessages(rules: SoftwareTitleCoveringRule[]): Array<['stillCovered' | 'stillBlocked', SoftwareTitleCoveringRule[]]> {
  return [
    ['stillCovered', rules.filter((rule) => rule.removes)],
    ['stillBlocked', rules.filter((rule) => !rule.removes)],
  ];
}

/** #14794: the toast detail for the automatic uninstalls a Clear or an Approve cancelled, or null when it cancelled none. */
function cancelledDetail(result: ListWriteResult | undefined, t: Translate): string | null {
  const cancelled = result?.uninstallsCancelled ?? 0;
  return cancelled > 0 ? t('software.titleRemoval.cancelled', { formatted: formatNumber(cancelled) }) : null;
}

/**
 * One title, written in `orgId` whatever the switcher shows by then: Approve /
 * Deny add it to the organization's Default Allowlist / Blocklist; Clear takes
 * it off both. #9635: the API refuses Approve and Deny
 * (409 SOFTWARE_POLICY_WOULD_NOT_APPLY) when that list would govern no device
 * because another software policy wins them; runAction toasts the refusal,
 * naming the winner. Except (#14797): an Approve still takes a denied title
 * off the Default Blocklist, and the toast says that is all it did.
 */
async function writeDefaultList(action: ListWrite, title: SoftwareTitleKey, orgId: string, t: Translate) {
  const result = await runAction<ListWriteResult & { approval?: SoftwareTitleApproval; stillCoveredBy?: SoftwareTitleCoveringRule[] }>({
    request: () =>
      fetchWithAuth(`/software-inventory/${action}`, {
        method: 'POST',
        orgIdOverride: orgId,
        body: JSON.stringify({ softwareName: title.name, vendor: title.vendor || undefined }),
      }),
    errorFallback: failedText(action, t),
    // The success is toasted below: its words depend on the answer.
    friendly,
  });
  const message =
    action === 'approve'
      ? result?.approval === 'taken_off_blocklist'
        ? t('software.softwareInventory.takenOffBlocklist', { name: title.name })
        : t('software.softwareInventory.addedToAllowlist', { name: title.name })
      : action === 'deny'
        ? t('software.softwareInventory.addedToBlocklist', { name: title.name })
        : t('software.softwareInventory.statusCleared', { name: title.name });
  const detail = cancelledDetail(result, t);
  showToast(detail ? { type: 'success', message, detail } : { type: 'success', message });
  noteListWrite(action, result);
  const covering = result?.stillCoveredBy ?? [];
  for (const [key, rules] of coverMessages(covering)) {
    if (rules.length === 0) continue;
    showToast({ type: 'warning', message: t(/* i18n-dynamic */ `software.softwareInventory.${key}`, { name: title.name, rules: ruleNames(rules) }) });
  }
}

/** The bulk answer as one toast: counts, each skip reason, and the titles another policy still governs. */
function showBulkWriteResult(action: ListWrite, result: BulkWriteResult, t: Translate): void {
  const labels: Record<SoftwareTitleBulkCode, string> = {
    NOT_FOUND: t('software.softwareInventory.bulk.codeNotFound'),
    GOVERNED_BY_OTHER_POLICY: t('software.softwareInventory.bulk.codeGovernedByOtherPolicy'),
    MOVED_FROM_OTHER_LIST: t('software.softwareInventory.bulk.codeMovedFromOtherList'),
    TAKEN_OFF_BLOCKLIST: t('software.softwareInventory.bulk.codeTakenOffBlocklist'),
    ALLOWLIST_WOULD_NOT_APPLY: t('software.softwareInventory.bulk.codeAllowlistWouldNotApply'),
  };
  const { type, message, details } = bulkResultMessage(result, labels);
  // These codes ride on titles that changed or were already set: they are
  // not skips, so the shared message does not list them.
  const results = Array.isArray(result.results) ? result.results : [];
  const changedWith = (code: SoftwareTitleBulkCode) =>
    results.filter((r) => r.code === code && (r.outcome === 'succeeded' || r.outcome === 'unchanged')).length;
  const { allowed = 0, takenOffBlocklist = 0 } = result.approval ?? {};
  if (allowed > 0) {
    details.push(t('software.softwareInventory.bulk.allowedDetail', { formatted: formatNumber(allowed) }));
  }
  if (takenOffBlocklist > 0) {
    details.push(t('software.softwareInventory.bulk.takenOffBlocklistDetail', { formatted: formatNumber(takenOffBlocklist) }));
  }
  const governed = changedWith('GOVERNED_BY_OTHER_POLICY');
  if (governed > 0) {
    details.push(t('software.softwareInventory.bulk.governedDetail', { formatted: formatNumber(governed) }));
  }
  const cancelled = cancelledDetail(result, t);
  if (cancelled) details.push(cancelled);
  const moved = changedWith('MOVED_FROM_OTHER_LIST');
  if (moved > 0) {
    details.push(
      t('software.softwareInventory.bulk.movedDetail', {
        formatted: formatNumber(moved),
        policy: softwarePolicyDisplayName(action === 'approve' ? DEFAULT_BLOCKLIST : DEFAULT_ALLOWLIST),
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
    noteListWrite(action, result);
    const covered = result.stillCovered ?? [];
    for (const [key, rules] of coverMessages(covered.flatMap((title) => title.rules))) {
      if (rules.length === 0) continue;
      const titles = covered.filter((title) => title.rules.some((rule) => rules.includes(rule))).length;
      showToast({
        type: 'warning',
        message: t(/* i18n-dynamic */ `software.softwareInventory.bulk.${key}`, { formatted: formatNumber(titles), rules: ruleNames(rules) }),
      });
    }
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

/**
 * Named titles waiting for a confirm: Approve or Deny of several, or (#14794) a
 * Clear of which at least one keeps removing.
 */
interface PendingTitles {
  action: ListWrite;
  label: string;
  titles: SoftwareTitleKey[];
  /** The organization the titles were chosen in: the write goes there. */
  orgId: string | null;
}

/** The titles a question names; it counts the others. */
const TITLES_NAMED = 10;

/** A Clear ends keep removing for the title, as its status line read it in that organization and site. It leaves a deactivated list as it is. */
function clearEnds(orgId: string | null, siteId: string | null, title: SoftwareTitleKey): boolean {
  const summary = knownTitleRemovalSummary(orgId, title, siteId);
  return summary?.keepRemoving === true && !summary.keepRemovingInactive;
}

interface PendingMatching {
  action: ListWrite;
  label: string;
  /** The organization the selection was captured in: the write goes there. */
  orgId: string;
  /** The site it was captured on, or null. */
  siteId: string | null;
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
  const { scope, orgId, siteId, refresh } = ctx;
  // Each of these writes asks for it (`/software-inventory/approve|deny|clear|bulk`).
  const canWrite = usePermissions().can('devices', 'write');
  const [pending, setPending] = useState<PendingMatching | null>(null);
  const [pendingTitles, setPendingTitles] = useState<PendingTitles | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const resolveSeq = useRef(0);
  // Another filter, search or site: what was chosen before it is dropped, asked or not.
  useTitlesChange(siteId, () => {
    resolveSeq.current += 1;
    setPending(null);
    setPendingTitles(null);
  });

  /** One title by the row route, several in one bulk request; whether the write landed. */
  const writeTitles = useCallback(
    async (action: ListWrite, titles: SoftwareTitleKey[], target: string | null): Promise<boolean> => {
      if (titles.length === 0) return false;
      try {
        if (!target) throw new Error(t('software.softwareInventory.chooseOrganizationToChange'));
        if (titles.length === 1) await writeDefaultList(action, titles[0]!, target, t);
        else await writeDefaultListBulk(action, titles, target, t);
      } catch (err) {
        toastUnlessToasted(err, failedText(action, t));
        return false;
      }
      return true;
    },
    [t],
  );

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
      setPending({ action, label, orgId: capturedOrg, siteId: targets.query.siteId ?? null, resolution });
    },
    [t],
  );

  const actions = useMemo<TitleAction[]>(() => {
    if (!canWrite) return [];
    // The default lists belong to one organization (OD-5); the API refuses a
    // write with none chosen.
    const blockedReason = scope === 'all' ? t('software.softwareInventory.chooseOrganizationToChange') : undefined;
    const run = (action: ListWrite, label: string) => async (targets: ActionTargets<SoftwareTitleQuery>) => {
      if (targets.mode === 'matching') {
        await resolveMatching(action, label, targets);
        return;
      }
      const titles = targets.ids.map(titleKeyFromRowId);
      // #14794: Clear ends keep removing and cancels the queued automatic
      // uninstalls, so on a title that keeps removing (as its status line read
      // it) it asks first, once for the batch. Any other Clear runs at once.
      // Approve and Deny of several titles say first what they do, as for "all matching".
      const asks = action === 'clear' ? titles.some((title) => clearEnds(orgId, siteId, title)) : orgId !== null && titles.length > 1;
      if (asks) {
        setPendingTitles({ action, label, titles, orgId });
        return;
      }
      if (await writeTitles(action, titles, orgId)) refresh();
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
  }, [t, canWrite, scope, orgId, siteId, refresh, resolveMatching, writeTitles]);

  const askedOrgId = pending?.orgId ?? pendingTitles?.orgId ?? null;
  const pendingOrgName = useOrgStore((s) =>
    askedOrgId ? (s.organizations.find((o) => o.id === askedOrgId)?.name ?? null) : null,
  );

  const close = () => {
    resolveSeq.current += 1;
    setPending(null);
  };

  /** Closes the question that was answered, never one that was asked after it. */
  const closeTitles = (answered: PendingTitles) => setPendingTitles((open) => (open === answered ? null : open));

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
      setPending((open) => (open === pending ? null : open));
      return;
    }
    setSubmitting(false);
    setPending((open) => (open === pending ? null : open));
    refresh();
  };

  const confirmTitles = async () => {
    if (!pendingTitles) return;
    setSubmitting(true);
    const written = await writeTitles(pendingTitles.action, pendingTitles.titles, pendingTitles.orgId);
    setSubmitting(false);
    closeTitles(pendingTitles);
    if (written) refresh();
  };

  let element: ReactNode = null;
  if (pendingTitles?.action === 'clear') {
    element = (
      <ConfirmDialog
        open
        onClose={() => setPendingTitles(null)}
        onConfirm={() => void confirmTitles()}
        title={
          pendingTitles.titles.length === 1
            ? t('software.softwareInventory.clearKeepRemovingTitleOne', { name: pendingTitles.titles[0]!.name })
            : t('software.softwareInventory.clearKeepRemovingTitleMany', {
                formatted: formatNumber(pendingTitles.titles.length),
              })
        }
        message={t('software.softwareInventory.clearKeepRemovingMessage')}
        variant="warning"
        confirmLabel={t('software.softwareInventory.clearStatus')}
        isLoading={submitting}
        confirmTestId="software-clear-keep-removing-confirm-submit"
        dialogTestId="software-clear-keep-removing-confirm"
      />
    );
  }
  if (pendingTitles && pendingTitles.action !== 'clear') {
    const { action, titles } = pendingTitles;
    const formatted = formatNumber(titles.length);
    const others = titles.length - TITLES_NAMED;
    element = (
      <ConfirmDialog
        open
        onClose={() => setPendingTitles(null)}
        onConfirm={() => void confirmTitles()}
        title={
          action === 'approve'
            ? t('software.softwareInventory.bulk.confirmApproveTickedTitle', { formatted })
            : t('software.softwareInventory.bulk.confirmDenyTickedTitle', { formatted })
        }
        variant="warning"
        confirmLabel={pendingTitles.label}
        isLoading={submitting}
        confirmTestId="software-titles-ticked-confirm-submit"
        dialogTestId="software-titles-ticked-confirm"
        message={
          action === 'approve'
            ? t('software.softwareInventory.bulk.approveMeaning')
            : t('software.softwareInventory.bulk.denyMeaning')
        }
      >
        <div className="space-y-1 text-sm">
          <p>{t('software.softwareInventory.bulk.organization', { name: pendingOrgName ?? pendingTitles.orgId ?? '' })}</p>
          <ul className="list-disc break-words pl-5">
            {titles.slice(0, TITLES_NAMED).map((title) => (
              <li key={JSON.stringify([title.name, title.vendor])}>{title.name}</li>
            ))}
          </ul>
          {others > 0 && <p>{t('software.softwareInventory.bulk.andMore', { formatted: formatNumber(others) })}</p>}
        </div>
      </ConfirmDialog>
    );
  }
  if (pending) {
    const { resolution } = pending;
    const alreadyApplied = resolution.skipped.alreadyApplied ?? 0;
    const excluded = resolution.skipped.excluded ?? 0;
    const blocked = resolution.overCap || resolution.eligibleIds.length === 0;
    // The server counts them over every page. An API without the count: the
    // titles whose status lines were read.
    const clearEndsKeepRemoving =
      typeof resolution.keepRemovingCount === 'number'
        ? resolution.keepRemovingCount > 0
        : resolution.eligibleIds.some((title) => clearEnds(pending.orgId, pending.siteId, title));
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
          {pending.action === 'clear' && !blocked && clearEndsKeepRemoving && (
            <p className="text-muted-foreground">{t('software.softwareInventory.clearKeepRemovingMessage')}</p>
          )}
        </div>
      </ConfirmDialog>
    );
  }

  return { actions, element };
}
