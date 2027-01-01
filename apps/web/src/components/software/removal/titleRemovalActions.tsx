/**
 * Remove from devices, Keep removing and Stop removing on the Software
 * Inventory titles list (feature #14640 W6, spec §4.2 "Inventory row"), on a
 * row and on the bulk bar, through the titles registry.
 *
 * - Remove from devices opens the removal dialog for one title. It is not
 *   blocked with all organizations selected: the removal spans them, one line
 *   per organization in the dialog. The bulk bar takes one ticked title.
 * - Keep removing and Stop removing write the selected organization's default
 *   lists (up to KEEP_REMOVING_MAX_TITLES titles per request), so they are
 *   blocked with all organizations selected. Under a site they still act on
 *   the organization, and Keep removing's confirm names it.
 * - Under a site (the inventory's site scope chip, #14786) Remove from devices
 *   covers only that site's devices.
 * - Keep and Stop removing are hidden once the status lines' summary says the
 *   caller may not change keep removing (limited to some sites or to exact
 *   devices, `keepRemovingAllowed`); until it answers they show as before.
 * - A title the server refuses by its name (the summary's `refusal`, #14796)
 *   has the action disabled with the reason: Remove and Keep removing for the
 *   Breeze agent and Breeze Assist, Keep removing for a name with `*`. Until
 *   the summary answers they show as before.
 * - Stop removing is offered only for a title the summary says keeps removing,
 *   and on the bulk bar only those of the ticked titles are counted and sent.
 * - Gating mirrors the routes (`routes/softwareInventoryRemoval.ts`): Remove
 *   needs devices.execute; Keep and Stop need devices.write and
 *   devices.execute. Every other refusal is the server's, shown by runAction.
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { KEEP_REMOVING_MAX_TITLES, type KeepRemovingResult, type SoftwareListConfirm } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { usePermissions } from '../../../lib/permissions';
import { ActionError, runAction } from '../../../lib/runAction';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import type { ActionTargets, ObjectAction } from '../../shared/list/types';
import { useListQuestion } from '../titles/ListTakeoverDialog';
import { confirmField, isListQuestion, listRefusalMessage } from '../titles/listQuestions';
import type { SoftwareTitleActionContext } from '../titles/registry';
import { useTitlesChange } from '../titles/useTitlesChange';
import { titleKeyFromRowId, type SoftwareTitleKey, type SoftwareTitleQuery, type SoftwareTitleRow } from '../titles/types';
import { DEFAULT_ALLOWLIST, DEFAULT_BLOCKLIST, namedDefaultLists, softwarePolicyDisplayName } from '../softwarePolicyName';
import { answerToldOrToasted, autoUninstallNote, showKeepRemovingOn } from './keepRemovingResult';
import SoftwareRemovalDialog from './SoftwareRemovalDialog';
import { knownKeepRemovingAllowed, knownTitleRemovalSummary, useTitleRemovalSummaryVersion } from './TitleRemovalStatus';

type TitleAction = ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>;
type KeepWrite = 'keep' | 'stop';
type Translate = ReturnType<typeof useTranslation<['policies', 'errors']>>['t'];

/** Keep or stop removing `titles` in `orgId`; toasts the outcome. Throws what runAction throws. */
async function writeKeepRemoving(write: KeepWrite, titles: SoftwareTitleKey[], orgId: string, t: Translate, confirm?: SoftwareListConfirm) {
  const result = await runAction<KeepRemovingResult>({
    request: () =>
      fetchWithAuth(write === 'keep' ? '/software-inventory/keep-removing' : '/software-inventory/stop-removing', {
        method: 'POST',
        orgIdOverride: orgId,
        body: JSON.stringify({
          orgId,
          titles: titles.map((title) => ({ name: title.name, ...(title.vendor ? { vendor: title.vendor } : {}) })),
          ...confirmField(confirm),
        }),
      }),
    errorFallback: write === 'keep' ? t('software.titleRemoval.keepFailed') : t('software.titleRemoval.stopFailed'),
    friendly: (code, _message, body) => listRefusalMessage(code, body, orgId),
    // Only Keep removing is asked about; its question is shown in a dialog and not as a failure.
    ...(write === 'keep' ? { suppressErrorToast: isListQuestion } : {}),
  });
  if (write === 'keep') {
    showKeepRemovingOn(titles.map((title) => title.name), result);
    return;
  }
  if (!answerToldOrToasted(result)) return;
  const message =
    titles.length === 1
      ? t('software.titleRemoval.keepOffOne', { name: titles[0]!.name })
      : t('software.titleRemoval.keepOffMany', { formatted: formatNumber(titles.length) });
  const details: string[] = [];
  // The answer carries the id of a list also when it changed none, so the id alone names nothing.
  const changedAny = (result?.cancelled ?? 0) > 0 || (result?.titles ?? []).some((title) => title.outcome === 'changed');
  if (result?.lists || changedAny) {
    const { count, lists } = namedDefaultLists(result?.lists);
    details.push(t('software.titleRemoval.onLists', { count, lists }));
  }
  if ((result?.cancelled ?? 0) > 0) {
    details.push(t('software.titleRemoval.cancelled', { formatted: formatNumber(result!.cancelled!) }));
  }
  // A list that uninstalls everything it denies goes on with the titles too.
  const stillOn = result?.autoUninstallAlreadyOn === true;
  if (stillOn) details.push(autoUninstallNote(result?.autoUninstallLists, true));
  if (result?.warning) details.push(result.warning);
  showToast(
    details.length > 0
      ? { type: stillOn || result?.warning ? 'warning' : 'success', message, detail: details.join(' ') }
      : { type: 'success', message },
  );
}

/** Toasts a failure runAction has not already toasted; a 401 is the sign-in redirect's. */
function toastUnlessToasted(err: unknown, fallback: string): void {
  if (err instanceof ActionError) return;
  console.error('[software] keep removing failed', err);
  showToast({ type: 'error', message: fallback });
}

interface PendingKeep {
  titles: SoftwareTitleKey[];
  /** The organization the titles were ticked in: the write goes there. */
  orgId: string;
}

export function useTitleRemovalActions(ctx: SoftwareTitleActionContext): {
  actions: TitleAction[];
  element: ReactNode;
} {
  const { t } = useTranslation(['policies', 'errors']);
  const { scope, orgId, siteId, refresh } = ctx;
  const { can } = usePermissions();
  const canExecute = can('devices', 'execute');
  const canKeep = canExecute && can('devices', 'write');
  // `visibleFor` reads the status lines' answers: a new answer rebuilds the actions so the row menus follow.
  const summaryVersion = useTitleRemovalSummaryVersion();

  // The title being removed, with the organization (null = all) and site (null = none) the user saw.
  const [removal, setRemoval] = useState<{ title: SoftwareTitleKey; orgId: string | null; siteId: string | null } | null>(null);
  const [pendingKeep, setPendingKeep] = useState<PendingKeep | null>(null);
  const { start: startKeep, drop: dropQuestion, element: questionDialog } = useListQuestion(`${orgId}|${siteId}`);
  // Another filter, search or site: a question about a title of the list before goes away.
  useTitlesChange(siteId, () => {
    setRemoval(null);
    setPendingKeep(null);
    dropQuestion();
  });
  const [submitting, setSubmitting] = useState(false);

  const stopRemoving = useCallback(
    async (titles: SoftwareTitleKey[], target: string) => {
      try {
        await writeKeepRemoving('stop', titles, target, t);
      } catch (err) {
        toastUnlessToasted(err, t('software.titleRemoval.stopFailed'));
        return;
      }
      refresh();
    },
    [t, refresh],
  );

  const actions = useMemo<TitleAction[]>(() => {
    if (!canExecute) return [];
    const summaryOf = (title: SoftwareTitleKey) => knownTitleRemovalSummary(orgId, { name: title.name, vendor: title.vendor }, siteId);
    const refusals = {
      protected: { reason: t('errors:SOFTWARE_REMOVAL_PROTECTED_TITLE') },
      wildcard: { reason: t('errors:KEEP_REMOVING_WILDCARD') },
      notKept: { reason: t('software.titleRemoval.notKept') },
    };
    const canRemove = (title: SoftwareTitleKey) =>
      summaryOf(title)?.refusal === 'protected' ? refusals.protected : true;
    const canKeepRemoving = (title: SoftwareTitleKey) => {
      const refusal = summaryOf(title)?.refusal;
      return refusal ? refusals[refusal] : true;
    };
    const canStopRemoving = (title: SoftwareTitleKey) => {
      return summaryOf(title)?.keepRemoving === true ? true : refusals.notKept;
    };
    /** The ticked titles the action applies to: what the bulk bar counted. */
    const titlesOf = (targets: ActionTargets<SoftwareTitleQuery>, applies: (title: SoftwareTitleKey) => true | { reason: string }) =>
      targets.mode === 'ids' ? targets.ids.map(titleKeyFromRowId).filter((title) => applies(title) === true) : [];
    const list: TitleAction[] = [
      {
        id: 'software-remove',
        label: t('software.removal.action'),
        permission: 'devices:execute',
        appliesTo: canRemove,
        explainIneligible: true,
        maxTargets: 1,
        overCapReason: t('software.titleRemoval.oneAtATime'),
        matching: false,
        confirm: 'destructive',
        surfaces: ['row', 'bulk'],
        run: async (targets) => {
          const titles = titlesOf(targets, canRemove);
          if (titles.length !== 1) return;
          setRemoval({ title: titles[0]!, orgId, siteId });
        },
      },
    ];
    if (!canKeep || knownKeepRemovingAllowed(orgId, siteId) === false) return list;
    // The default lists belong to one organization; the API refuses a write with none chosen.
    const blockedReason = scope === 'all' ? t('software.softwareInventory.chooseOrganizationToChange') : undefined;
    list.push(
      {
        id: 'keep-removing',
        label: t('software.titleRemoval.keepRemoving'),
        permission: 'devices:execute',
        appliesTo: canKeepRemoving,
        explainIneligible: true,
        // The row's status line read whether the title already keeps removing; while unknown it shows.
        visibleFor: (row) => summaryOf(row)?.keepRemoving !== true,
        blockedReason,
        maxTargets: KEEP_REMOVING_MAX_TITLES,
        matching: false,
        surfaces: ['row', 'bulk'],
        run: async (targets) => {
          const titles = titlesOf(targets, canKeepRemoving);
          if (titles.length === 0 || !orgId) return;
          setPendingKeep({ titles, orgId });
        },
      },
      {
        id: 'stop-removing',
        label: t('software.titleRemoval.stopRemoving'),
        permission: 'devices:execute',
        appliesTo: canStopRemoving,
        explainIneligible: true,
        visibleFor: (row) => summaryOf(row)?.keepRemoving === true,
        blockedReason,
        maxTargets: KEEP_REMOVING_MAX_TITLES,
        matching: false,
        surfaces: ['row', 'bulk'],
        run: async (targets) => {
          const titles = titlesOf(targets, canStopRemoving);
          if (titles.length === 0 || !orgId) return;
          await stopRemoving(titles, orgId);
        },
      },
    );
    return list;
  }, [t, scope, orgId, siteId, canExecute, canKeep, stopRemoving, summaryVersion]);

  const pendingOrgName = useOrgStore((s) =>
    pendingKeep ? (s.organizations.find((o) => o.id === pendingKeep.orgId)?.name ?? null) : null,
  );

  const confirmKeep = async () => {
    if (!pendingKeep) return;
    const { titles, orgId: target } = pendingKeep;
    setSubmitting(true);
    // A question opens over this confirm: its Cancel comes back to the chosen titles.
    await startKeep({
      action: 'keep',
      askable: true,
      titles,
      orgId: target,
      confirmLabel: t('software.titleRemoval.keepRemoving'),
      send: (confirm) => writeKeepRemoving('keep', titles, target, t, confirm),
      onSaved: () => {
        setPendingKeep(null);
        refresh();
      },
      onFailed: (err) => {
        toastUnlessToasted(err, t('software.titleRemoval.keepFailed'));
        setPendingKeep(null);
      },
    }, () => setSubmitting(false));
  };

  const element = (
    <>
      <SoftwareRemovalDialog
        open={removal !== null}
        title={removal?.title ?? null}
        orgId={removal?.orgId ?? null}
        siteId={removal?.siteId ?? null}
        summary={removal ? knownTitleRemovalSummary(removal.orgId, removal.title, removal.siteId) ?? null : null}
        onClose={() => setRemoval(null)}
        onQueued={refresh}
      />
      {pendingKeep && (
        <ConfirmDialog
          open
          onClose={() => {
            setPendingKeep(null);
            // Closed while its request runs: a question does not come back over the page.
            if (submitting) dropQuestion();
          }}
          onConfirm={() => void confirmKeep()}
          title={
            pendingKeep.titles.length === 1
              ? t('software.titleRemoval.keepConfirmTitleOne', { name: pendingKeep.titles[0]!.name })
              : t('software.titleRemoval.keepConfirmTitleMany', { formatted: formatNumber(pendingKeep.titles.length) })
          }
          message={t('software.titleRemoval.keepConfirmMessage', {
            blocklist: softwarePolicyDisplayName(DEFAULT_BLOCKLIST),
            allowlist: softwarePolicyDisplayName(DEFAULT_ALLOWLIST),
          })}
          variant="destructive"
          confirmLabel={t('software.titleRemoval.keepRemoving')}
          isLoading={submitting}
          confirmTestId="software-keep-removing-confirm-submit"
          dialogTestId="software-keep-removing-confirm"
        >
          <p className="text-sm">
            {t('software.softwareInventory.bulk.organization', { name: pendingOrgName ?? pendingKeep.orgId })}
          </p>
        </ConfirmDialog>
      )}
      {questionDialog}
    </>
  );

  return { actions, element };
}
