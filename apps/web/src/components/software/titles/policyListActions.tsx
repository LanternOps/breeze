import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ERROR_CODES,
  SOFTWARE_TITLE_BULK_MAX,
  titleKeyIdentity,
  type BulkItemsResult,
  type SoftwareApproveFacts,
  type SoftwareListConfirm,
  type SoftwareTitleApproval,
  type SoftwareTitleApprovalCounts,
  type SoftwareTitleApproveSkipCode,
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
import type { SettledRows } from '../../shared/list/useListSelection';
import { DEFAULT_ALLOWLIST, DEFAULT_BLOCKLIST, softwarePolicyDisplayName } from '../softwarePolicyName';
import { movedOrganizationLine, noteDefaultListWrite, showApproveAnswer, type DefaultListWriteNotes, type WrittenIn } from './defaultListNotes';
import { useListQuestion } from './ListTakeoverDialog';
import { confirmField, isListQuestion, listRefusalMessage } from './listQuestions';
import type { SoftwareTitleActionContext } from './registry';
import { resolveSoftwareTitleTargets, type SoftwareTitleResolution } from './targets';
import { useSiteLimited } from './useSiteLimited';
import { useTitlesChange } from './useTitlesChange';
import { titleKeyFromRowId, titleRowId, type SoftwareTitleKey, type SoftwareTitleQuery, type SoftwareTitleRow } from './types';

type ListWrite = 'approve' | 'deny' | 'clear';
type TitleAction = ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>;

interface ListWriteResult extends DefaultListWriteNotes, SoftwareApproveFacts {
  /** Clear and Approve: the queued automatic uninstalls it cancelled (#14794). */
  uninstallsCancelled?: number;
}

/** `POST /software-inventory/bulk`: the per-title outcomes plus the row action's notes. */
type BulkWriteCode =
  | SoftwareTitleBulkCode
  | SoftwareTitleApproveSkipCode
  // Deny: the title was skipped, and the others were written.
  | 'SOFTWARE_TITLE_REQUIRED'
  | 'SOFTWARE_MANAGED_BY_POLICY';
type BulkWriteResult = BulkItemsResult<SoftwareTitleKey, BulkWriteCode> &
  ListWriteResult & {
    /** Approve: the titles now allowed, and the ones only taken off the Default Blocklist (#14797). */
    approval?: SoftwareTitleApprovalCounts;
    /** Approve: the titles other rules of the default lists still deny. */
    stillCovered?: SoftwareTitleStillCovered[];
  };

type Translate = (key: string, opts?: Record<string, unknown>) => string;

function failedText(action: ListWrite, t: Translate): string {
  if (action === 'approve') return t('software.softwareInventory.failedToApprove');
  if (action === 'deny') return t('software.softwareInventory.failedToDeny');
  return t('software.softwareInventory.failedToClearStatus');
}

/** Approve says it in its one toast, and Clear has nothing to note. */
function noteListWrite(action: ListWrite, result: ListWriteResult | undefined): void {
  if (action === 'deny') noteDefaultListWrite(DEFAULT_BLOCKLIST, result);
}

/** The refusals with words of their own here; any other shows the text of its code. */
const friendlyFor = (action: ListWrite, orgId: string, t: Translate) => (code: string, _message: string, body?: unknown) => {
  // An Approve that no list can hold: only an organization without a Default Allowlist gets this code.
  if (action === 'approve' && code === ERROR_CODES.SOFTWARE_ANSWER_NOT_STORABLE) {
    // It says to create a list with this name, and the server finds the list by the stored one.
    return [t('software.softwareInventory.noDefaultAllowlist', { policy: DEFAULT_ALLOWLIST }), ...movedOrganizationLine(orgId)].join(' ');
  }
  return listRefusalMessage(code, body, orgId);
};

/** Only a Deny is asked about; its question is shown in a dialog and not as a failure. */
const askable = (action: ListWrite) => (action === 'deny' ? { suppressErrorToast: isListQuestion } : {});

/** #14794: the toast detail for the automatic uninstalls a Clear or an Approve cancelled, or null when it cancelled none. */
function cancelledDetail(result: ListWriteResult | undefined, t: Translate): string | null {
  const cancelled = result?.uninstallsCancelled ?? 0;
  return cancelled > 0 ? t('software.titleRemoval.cancelled', { formatted: formatNumber(cancelled) }) : null;
}

/** What the title's status line last counted as queued; 0 when it was not read. */
const queuedOn = ({ orgId, siteId }: WrittenIn) => (title: SoftwareTitleKey): number =>
  knownTitleRemovalSummary(orgId, title, siteId)?.counts?.queued ?? 0;

/** The write landed: a fault while describing it must not read as a failed write. */
function describeSaved(action: ListWrite, t: Translate, describe: () => void): void {
  try {
    describe();
  } catch (err) {
    console.error(`[software] the "${action}" result could not be shown`, err);
    showToast({ type: 'success', message: t('software.softwareInventory.bulk.savedNoSummary') });
  }
}

/** From a server that recorded no approval. With another rule left, only the title's own denial is gone. */
function takenOffText(name: string, stillDenied: boolean, t: Translate): string {
  const lists = { name, policy: softwarePolicyDisplayName(DEFAULT_BLOCKLIST), allowlist: softwarePolicyDisplayName(DEFAULT_ALLOWLIST) };
  return stillDenied
    ? t('software.softwareInventory.ownDenialTakenOff', lists)
    : t('software.softwareInventory.takenOffBlocklist', lists);
}

/**
 * One title, written in `orgId` whatever the switcher shows by then: Approve /
 * Deny record the answer on the organization's default lists (the server picks
 * the list, and a list of either kind can hold either answer); Clear takes it
 * off them. #9635: the API refuses a Deny
 * (409 SOFTWARE_POLICY_WOULD_NOT_APPLY) when that list would govern no device
 * because another software policy wins them; runAction toasts the refusal,
 * naming the winner. An Approve without an active Default Allowlist still takes
 * a denied title off the Default Blocklist, and the toast says why that is all.
 */
async function writeDefaultList(action: ListWrite, title: SoftwareTitleKey, where: WrittenIn, t: Translate, confirm?: SoftwareListConfirm) {
  const { orgId } = where;
  const result = await runAction<ListWriteResult & { approval?: SoftwareTitleApproval; stillCoveredBy?: SoftwareTitleCoveringRule[] }>({
    request: () =>
      fetchWithAuth(`/software-inventory/${action}`, {
        method: 'POST',
        orgIdOverride: orgId,
        body: JSON.stringify({ softwareName: title.name, vendor: title.vendor || undefined, ...confirmField(confirm) }),
      }),
    errorFallback: failedText(action, t),
    // The success is toasted below: its words depend on the answer.
    friendly: friendlyFor(action, orgId, t),
    ...askable(action),
  });
  const stillDenied = (result?.stillCoveredBy ?? []).length > 0;
  const required = action === 'approve' && result?.approval !== 'taken_off_blocklist' && !stillDenied && (result?.alreadyRequired ?? 0) > 0;
  const message =
    action === 'approve'
      ? result?.approval === 'taken_off_blocklist'
        ? takenOffText(title.name, stillDenied, t)
        : stillDenied
          ? t('software.softwareInventory.approved.recorded', { name: title.name })
          : required
            ? t('software.softwareInventory.approved.required', { name: title.name })
            : t('software.softwareInventory.addedToAllowlist', { name: title.name })
      : action === 'deny'
        ? t('software.softwareInventory.denied', { name: title.name })
        : t('software.softwareInventory.statusCleared', { name: title.name });
  const detail = cancelledDetail(result, t);
  if (action === 'approve') {
    const details = detail ? [detail] : [];
    describeSaved(action, t, () =>
      showApproveAnswer({ type: 'success', message, details }, [title], {
        ...result,
        // Said in `message`.
        ...(required ? { alreadyRequired: 0 } : {}),
        covered: [result?.stillCoveredBy ?? []],
        answered: [title],
        queuedOn: queuedOn(where),
      }, where));
  } else {
    showToast(detail ? { type: 'success', message, detail } : { type: 'success', message });
  }
  noteListWrite(action, result);
}

/** What a Deny does, as its confirms say it. */
const denyMeaning = (t: Translate) => t('software.softwareInventory.bulk.denyMeaning', {
  blocklist: softwarePolicyDisplayName(DEFAULT_BLOCKLIST),
  allowlist: softwarePolicyDisplayName(DEFAULT_ALLOWLIST),
});

/** The titles the server recorded an answer for, or undefined when `results` does not tell for every title. */
function answeredTitles(titles: SoftwareTitleKey[], results: BulkWriteResult['results']): SoftwareTitleKey[] | undefined {
  // The server's own idea of one title: it trims the names and answers two spellings once.
  const outcomes = new Map(results.flatMap(({ id, outcome }) => (id ? [[titleKeyIdentity(id), outcome] as const] : [])));
  if (!titles.every((title) => outcomes.has(titleKeyIdentity(title)))) return undefined;
  return titles.filter((title) => outcomes.get(titleKeyIdentity(title)) !== 'skipped');
}

/** The bulk answer as one toast: counts, each skip reason, and the titles another policy still governs. */
function showBulkWriteResult(action: ListWrite, titles: SoftwareTitleKey[], result: BulkWriteResult, where: WrittenIn, t: Translate): void {
  const labels: Record<BulkWriteCode, string> = {
    NOT_FOUND: t('software.softwareInventory.bulk.codeNotFound'),
    GOVERNED_BY_OTHER_POLICY: t('software.softwareInventory.bulk.codeGovernedByOtherPolicy'),
    MOVED_FROM_OTHER_LIST: t('software.softwareInventory.bulk.codeMovedFromOtherList'),
    TAKEN_OFF_BLOCKLIST: t('software.softwareInventory.bulk.codeTakenOffBlocklist', { policy: softwarePolicyDisplayName(DEFAULT_BLOCKLIST) }),
    ALLOWLIST_WOULD_NOT_APPLY: t('software.softwareInventory.bulk.codeAllowlistWouldNotApply', { policy: softwarePolicyDisplayName(DEFAULT_ALLOWLIST) }),
    SOFTWARE_ANSWER_NOT_STORABLE: t('software.softwareInventory.approved.codeNoList', { policy: DEFAULT_ALLOWLIST }),
    SOFTWARE_DEFAULT_LIST_OFF: t('software.softwareInventory.approved.codeListOff'),
    SOFTWARE_TITLE_REQUIRED: t('software.softwareInventory.listQuestion.codeRequired'),
    SOFTWARE_MANAGED_BY_POLICY: t('software.softwareInventory.listQuestion.codeManaged'),
  };
  const { type, message, details: counts } = bulkResultMessage(result, labels);
  const details = action === 'approve' ? [] : counts;
  // These codes ride on titles that changed or were already set: they are
  // not skips, so the shared message does not list them.
  const results = Array.isArray(result.results) ? result.results : [];
  const changedWith = (code: SoftwareTitleBulkCode) =>
    results.filter((r) => r.code === code && (r.outcome === 'succeeded' || r.outcome === 'unchanged')).length;
  const covered = (result.stillCovered ?? []).map((title) => title.rules);
  const coveredTitles = new Set((result.stillCovered ?? []).filter(({ rules }) => rules.length > 0).map(({ title }) => titleKeyIdentity(title)));
  /**
   * Of `count` titles that left the Default Blocklist with `code`: those that another rule still denies, and those that
   * nothing denies any more. Where the answer does not tell them apart, all count as the first, whose words are true for both.
   */
  const leftBlocklist = (code: SoftwareTitleBulkCode, count: number): { own: number; free: number } => {
    const titlesWith = results.flatMap((r) => (r.code === code && r.id && (r.outcome === 'succeeded' || r.outcome === 'unchanged') ? [r.id] : []));
    if (titlesWith.length !== count) return coveredTitles.size > 0 ? { own: count, free: 0 } : { own: 0, free: count };
    const own = titlesWith.filter((id) => coveredTitles.has(titleKeyIdentity(id))).length;
    return { own, free: count - own };
  };
  const { allowed = 0, takenOffBlocklist = 0 } = result.approval ?? {};
  if (allowed > 0) {
    // With a title that a rule still denies among them, they are not all allowed.
    details.push(covered.some((rules) => rules.length > 0)
      ? t('software.softwareInventory.approved.recordedMany', { count: allowed, formatted: formatNumber(allowed) })
      : t('software.softwareInventory.bulk.allowedDetail', { formatted: formatNumber(allowed) }));
  }
  if (takenOffBlocklist > 0) {
    const policy = softwarePolicyDisplayName(DEFAULT_BLOCKLIST);
    const { own, free } = leftBlocklist('TAKEN_OFF_BLOCKLIST', takenOffBlocklist);
    if (own > 0) details.push(t('software.softwareInventory.bulk.ownDenialOffDetail', { formatted: formatNumber(own), policy }));
    if (free > 0) details.push(t('software.softwareInventory.bulk.takenOffBlocklistDetail', { formatted: formatNumber(free), policy }));
  }
  const governed = changedWith('GOVERNED_BY_OTHER_POLICY');
  if (governed > 0) {
    details.push(t('software.softwareInventory.bulk.governedDetail', { formatted: formatNumber(governed) }));
  }
  const cancelled = cancelledDetail(result, t);
  if (cancelled) details.push(cancelled);
  const moved = changedWith('MOVED_FROM_OTHER_LIST');
  if (moved > 0 && action === 'approve') {
    const policy = softwarePolicyDisplayName(DEFAULT_BLOCKLIST);
    const { own, free } = leftBlocklist('MOVED_FROM_OTHER_LIST', moved);
    if (own > 0) details.push(t('software.softwareInventory.bulk.ownDenialOff', { formatted: formatNumber(own), policy }));
    if (free > 0) details.push(t('software.softwareInventory.bulk.noLongerDenied', { formatted: formatNumber(free), policy }));
  } else if (moved > 0) {
    details.push(t('software.softwareInventory.bulk.noLongerAllowed', { formatted: formatNumber(moved), policy: softwarePolicyDisplayName(DEFAULT_ALLOWLIST) }));
  }
  if (action === 'approve') {
    const listMissing = [labels.SOFTWARE_ANSWER_NOT_STORABLE, labels.SOFTWARE_DEFAULT_LIST_OFF];
    const isNotSaved = (line: string) => listMissing.some((label) => line.includes(label));
    const notSaved = counts.filter(isNotSaved);
    const lead = counts.filter((line) => !isNotSaved(line));
    showApproveAnswer({ type, message, notSaved, lead, details }, titles, { ...result, covered, answered: answeredTitles(titles, results), queuedOn: queuedOn(where) }, where);
    return;
  }
  showToast(details.length > 0 ? { type, message, detail: details.join(' · ') } : { type, message });
}

/** Many titles in one request, written in `orgId` whatever the switcher shows by then. */
async function writeDefaultListBulk(action: ListWrite, titles: SoftwareTitleKey[], where: WrittenIn, t: Translate, confirm?: SoftwareListConfirm) {
  const { orgId } = where;
  const result = await runAction<BulkWriteResult>({
    request: () =>
      fetchWithAuth('/software-inventory/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, titles, ...confirmField(confirm) }),
        orgIdOverride: orgId,
      }),
    errorFallback: failedText(action, t),
    friendly: friendlyFor(action, orgId, t),
    ...askable(action),
  });
  describeSaved(action, t, () => {
    showBulkWriteResult(action, titles, result, where, t);
    noteListWrite(action, result);
  });
  return notRefused(titles, result);
}

/** The titles of a bulk change that now are as asked, changed or already so; the others were refused. */
function notRefused(titles: SoftwareTitleKey[], result: BulkWriteResult): SoftwareTitleKey[] {
  const results = Array.isArray(result?.results) ? result.results : [];
  const refused = new Set(
    results.flatMap(({ id, outcome }) => (id && (outcome === 'skipped' || outcome === 'failed') ? [titleKeyIdentity(id)] : [])),
  );
  return titles.filter((title) => !refused.has(titleKeyIdentity(title)));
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

/**
 * What Approve or Deny of these titles reaches: each with its publisher, or
 * every publisher when it has none, in all versions, and the organization it
 * holds for. The ones without a publisher reach furthest and come first.
 */
function TitlesReach({ titles, organization }: { titles: SoftwareTitleKey[]; organization: string }) {
  const { t } = useTranslation('policies');
  const named = [...titles.filter((title) => !title.vendor), ...titles.filter((title) => title.vendor)].slice(0, TITLES_NAMED);
  const others = titles.length - named.length;
  return (
    <>
      <ul className="list-disc break-words pl-5">
        {named.map((title) => (
          <li key={titleRowId(title)}>
            {t('software.softwareInventory.bulk.publisherAndVersions', {
              name: title.name,
              publisher: title.vendor || t('software.softwareInventory.bulk.everyPublisher'),
              interpolation: { escapeValue: false },
            })}
          </li>
        ))}
      </ul>
      {others > 0 && <p>{t('software.softwareInventory.bulk.andMore', { formatted: formatNumber(others) })}</p>}
      <p>{t('software.softwareInventory.bulk.wholeOrganization', { name: organization, interpolation: { escapeValue: false } })}</p>
    </>
  );
}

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
  /** The captured query, which names the selection it came from. */
  query: SoftwareTitleQuery;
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
  const { scope, orgId, siteId, refresh, written: takeAway } = ctx;
  const written = useCallback(
    (done: SettledRows<SoftwareTitleQuery>) => (takeAway ? takeAway(done) : refresh()),
    [takeAway, refresh],
  );
  const writtenTitles = useCallback((done: SoftwareTitleKey[]) => written({ rowIds: done.map(titleRowId) }), [written]);
  // Each of these writes asks for it (`/software-inventory/approve|deny|clear|bulk`).
  const mayWrite = usePermissions().can('devices', 'write');
  const siteLimited = useSiteLimited(orgId, siteId);
  const canWrite = mayWrite && !siteLimited;
  const [pending, setPending] = useState<PendingMatching | null>(null);
  const [pendingTitles, setPendingTitles] = useState<PendingTitles | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const resolveSeq = useRef(0);
  const { start: startDeny, drop: dropQuestion, giveWay, element: questionDialog } = useListQuestion(`${orgId}|${siteId}`);
  // Another filter, search or site: what was chosen before it is dropped, asked or not.
  useTitlesChange(siteId, () => {
    resolveSeq.current += 1;
    setPending(null);
    setPendingTitles(null);
    dropQuestion();
  });

  /** One title by the row route, several in one bulk request: the ones that now are as asked, or null when nothing was written. */
  const writeTitles = useCallback(
    async (action: ListWrite, titles: SoftwareTitleKey[], target: string | null): Promise<SoftwareTitleKey[] | null> => {
      if (titles.length === 0) return null;
      try {
        if (!target) throw new Error(t('software.softwareInventory.chooseOrganizationToChange'));
        const where = { orgId: target, siteId };
        if (titles.length > 1) return await writeDefaultListBulk(action, titles, where, t);
        await writeDefaultList(action, titles[0]!, where, t);
      } catch (err) {
        toastUnlessToasted(err, failedText(action, t));
        return null;
      }
      return titles;
    },
    [t, siteId],
  );

  const deniesSent = useRef(new Set<string>());
  /**
   * A Deny, which the server may ask about first. What it sends is fixed here:
   * one title by the row route, or `bulk`. `onSaved` gets the titles that now are denied.
   */
  const deny = useCallback(
    async (titles: SoftwareTitleKey[], where: WrittenIn, bulk: boolean, onSaved: (done: SoftwareTitleKey[]) => void, onAnswer?: () => void) => {
      // A second press on the same titles before the first answer: that answer speaks for both.
      const sent = JSON.stringify([where.orgId, titles]);
      if (deniesSent.current.has(sent)) {
        onAnswer?.();
        return;
      }
      deniesSent.current.add(sent);
      let done = titles;
      await startDeny({
        action: 'deny',
        askable: true,
        titles,
        orgId: where.orgId,
        confirmLabel: t('software.softwareInventory.deny'),
        send: async (confirm) => {
          if (bulk) done = await writeDefaultListBulk('deny', titles, where, t, confirm);
          else await writeDefaultList('deny', titles[0]!, where, t, confirm);
        },
        onSaved: () => onSaved(done),
        onFailed: (err) => toastUnlessToasted(err, failedText('deny', t)),
      }, () => {
        deniesSent.current.delete(sent);
        onAnswer?.();
      });
    },
    [t, startDeny],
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
      giveWay();
      setPending({ action, label, orgId: capturedOrg, siteId: targets.query.siteId ?? null, query: targets.query, resolution });
    },
    [t, giveWay],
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
      // Approve and Deny of several titles say first what they do, as for "all
      // matching"; so does Approve of one title without a publisher, which takes
      // every title of that name. Before such a Deny the server asks, and names them.
      const asks = action === 'clear'
        ? titles.some((title) => clearEnds(orgId, siteId, title))
        : orgId !== null && (titles.length > 1 || (action === 'approve' && titles.some((title) => !title.vendor)));
      if (asks) {
        // The question of a Deny that is still on its way does not come up over this confirm.
        giveWay();
        setPendingTitles({ action, label, titles, orgId });
        return;
      }
      if (action === 'deny' && orgId && titles.length > 0) {
        await deny(titles, { orgId, siteId }, false, writtenTitles);
        return;
      }
      const done = await writeTitles(action, titles, orgId);
      if (done) writtenTitles(done);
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
  }, [t, canWrite, scope, orgId, siteId, writtenTitles, resolveMatching, writeTitles, deny, giveWay]);

  const askedOrgId = pending?.orgId ?? pendingTitles?.orgId ?? null;
  const pendingOrgName = useOrgStore((s) =>
    askedOrgId ? (s.organizations.find((o) => o.id === askedOrgId)?.name ?? null) : null,
  );

  const close = () => {
    resolveSeq.current += 1;
    setPending(null);
    // Closed while its request runs: a question does not come back over the page.
    if (submitting) dropQuestion();
  };

  const closeTicked = () => {
    setPendingTitles(null);
    if (submitting) dropQuestion();
  };

  /** Closes the question that was answered, never one that was asked after it. */
  const closeTitles = (answered: PendingTitles) => setPendingTitles((open) => (open === answered ? null : open));

  const confirm = async () => {
    if (!pending) return;
    const { action, orgId: target, siteId: site, query, resolution } = pending;
    if (resolution.overCap || resolution.eligibleIds.length === 0) return;
    setSubmitting(true);
    const writtenMatching = (done: SoftwareTitleKey[]) =>
      written({ rowIds: done.map(titleRowId), matching: { query, whole: done.length === resolution.eligibleIds.length } });
    if (action === 'deny') {
      // A question takes the place of this confirm.
      await deny(resolution.eligibleIds, { orgId: target, siteId: site }, true, writtenMatching, () => {
        setSubmitting(false);
        setPending((open) => (open === pending ? null : open));
      });
      return;
    }
    let done: SoftwareTitleKey[];
    try {
      done = await writeDefaultListBulk(action, resolution.eligibleIds, { orgId: target, siteId: site }, t);
    } catch (err) {
      toastUnlessToasted(err, failedText(action, t));
      setSubmitting(false);
      setPending((open) => (open === pending ? null : open));
      return;
    }
    setSubmitting(false);
    setPending((open) => (open === pending ? null : open));
    writtenMatching(done);
  };

  const confirmTitles = async () => {
    if (!pendingTitles) return;
    const { action, titles, orgId: target } = pendingTitles;
    setSubmitting(true);
    if (action === 'deny' && target) {
      // A question takes the place of this confirm.
      await deny(titles, { orgId: target, siteId }, titles.length > 1, writtenTitles, () => {
        setSubmitting(false);
        closeTitles(pendingTitles);
      });
      return;
    }
    const done = await writeTitles(action, titles, target);
    setSubmitting(false);
    closeTitles(pendingTitles);
    if (done) writtenTitles(done);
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
    const one = titles.length === 1 ? { name: titles[0]!.name, interpolation: { escapeValue: false } } : null;
    const organization = pendingOrgName ?? pendingTitles.orgId ?? '';
    element = (
      <ConfirmDialog
        open
        onClose={closeTicked}
        onConfirm={() => void confirmTitles()}
        title={
          action === 'approve'
            ? one
              ? t('software.softwareInventory.bulk.confirmApproveOneTitle', one)
              : t('software.softwareInventory.bulk.confirmApproveTickedTitle', { formatted })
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
            : denyMeaning(t)
        }
      >
        <div className="space-y-1 text-sm">
          <p>{t('software.softwareInventory.bulk.organization', { name: organization })}</p>
          <TitlesReach titles={titles} organization={organization} />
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
          {pending.action !== 'clear' && !blocked && (
            <>
              <TitlesReach titles={resolution.eligibleIds} organization={pendingOrgName ?? pending.orgId} />
              <p className="text-muted-foreground">
                {pending.action === 'approve'
                  ? t('software.softwareInventory.bulk.approveMeaning')
                  : denyMeaning(t)}
              </p>
            </>
          )}
          {pending.action === 'clear' && !blocked && clearEndsKeepRemoving && (
            <p className="text-muted-foreground">{t('software.softwareInventory.clearKeepRemovingMessage')}</p>
          )}
        </div>
      </ConfirmDialog>
    );
  }

  return { actions, element: <>{element}{questionDialog}</> };
}
