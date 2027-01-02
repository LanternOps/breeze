/**
 * Remove one Software Inventory title from devices (feature #14640 W5, spec
 * §4.2 "The removal dialog"). One dialog for every place that removes a
 * title: it asks the server which devices the removal would reach
 * (`useSoftwareRemovalPreview`), states the organizations, the count, ten
 * sample devices, how many are offline and what is skipped and why, and
 * confirms by posting exactly the device ids the preview returned (after any
 * selection filter), so what runs is what was previewed. At ten devices or
 * more the count must be typed.
 *
 * - Without `selection` the removal covers every device in scope that has the
 *   title (the preview's ids, at most the cap).
 * - With `selection` (the drawer's ticked rows or a confirmed "all matching",
 *   at most the removal cap) the preview answers for exactly the selected
 *   devices (#14757), and the dialog says how many it leaves out and why.
 *   Hostnames and the offline count come from the rows the list has shown.
 * - Under a site (`siteId`, the inventory's site scope chip, #14786) the
 *   preview and the removal cover only that site's devices, and keep removing
 *   (an organization setting) is not offered.
 * - A protected title (the Breeze agent, Breeze Assist) is skipped by the
 *   server for every device; the dialog shows the protected-title message (the
 *   code the remove route refuses with) and never offers the removal.
 * - An automatic uninstall that waits for a maintenance window to end does not
 *   stop the removal (#14841): the dialog says on how many devices the removal
 *   replaces one.
 * - The organization the user saw is pinned for the preview and the remove.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  SOFTWARE_REMOVAL_SKIP_REASONS,
  type SoftwareListConfirm,
  type SoftwareRemovalPreview,
  type SoftwareRemovalRunResult,
  type SoftwareRemovalSkipReason,
  type SoftwareRemovalTitleSummary,
} from '@breeze/shared';
import { ActionError, runAction } from '@/lib/runAction';
import { replaceUrl } from '@/lib/replaceUrl';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { useListSetChange } from '../../shared/list/useListSetChange';
import { showToast } from '../../shared/Toast';
import { TypedCountConfirm, typedCountMatches } from '../../shared/TypedCountConfirm';
import { removalProgressHash, SOFTWARE_APP_DEVICES_HASH_PREFIX } from '../softwareDeviceList';
import { useListQuestion } from '../titles/ListTakeoverDialog';
import { confirmField, isListQuestion, listRefusalMessage } from '../titles/listQuestions';
import { keepRemovingState, showKeepRemovingOn } from './keepRemovingResult';
import { ScrollCueList } from './ScrollCueList';
import { useSoftwareRemovalPreview } from './useSoftwareRemovalPreview';

/** The refusal with the titles it is about, as the server listed them. */
function withTitles(message: string, body: unknown): string {
  const titles = (body as { titles?: unknown } | null | undefined)?.titles;
  const names = Array.isArray(titles) ? titles.flatMap((title) => (typeof title?.name === 'string' ? [title.name] : [])) : [];
  return names.length > 0 ? `${message} (${names.join(', ')})` : message;
}

/** What the dialog needs of a selected device row. */
export interface RemovalRowFacts {
  id: string;
  hostname: string;
  status: string;
}

export interface SoftwareRemovalDialogProps {
  open: boolean;
  title: { name: string; vendor: string | null } | null;
  /** The organization the user saw when opening; null = all organizations. */
  orgId: string | null;
  /** The devices the user picked; absent = every device in scope that has the title. */
  selection?: { deviceIds: string[]; rows: RemovalRowFacts[] } | null;
  /** The site in view (the inventory's site scope chip); absent or null = no site. */
  siteId?: string | null;
  /**
   * The title's removal summary the opener last read, or null while unknown:
   * with keep removing already on the dialog says so instead of offering it,
   * and a name the server refuses it for is not offered it (#14796).
   */
  summary?: SoftwareRemovalTitleSummary | null;
  onClose: () => void;
  /** Called after the server accepted the removal. */
  onQueued?: (result: SoftwareRemovalRunResult) => void;
}

const SAMPLE_SIZE = 10;

interface OrgLine {
  orgId: string;
  orgName: string;
  deviceIds: string[];
}

interface RemovalPlan {
  orgs: OrgLine[];
  deviceIds: string[];
  samples: Array<{ deviceId: string; hostname: string }>;
  /** Null when some selected device was never shown in the list, so its status is unknown here. */
  offline: number | null;
  skipped: Array<[SoftwareRemovalSkipReason, number]>;
  protectedTitle: boolean;
  notInRun: number;
  /** Devices whose waiting automatic uninstall the removal replaces. */
  replacesWaiting: number;
}

/** What the dialog shows and posts, from the server's preview and the user's selection. Pure. */
export function planRemoval(
  preview: SoftwareRemovalPreview,
  selection: SoftwareRemovalDialogProps['selection'],
): RemovalPlan {
  const picked = selection ? new Set(selection.deviceIds) : null;
  const orgs: OrgLine[] = preview.orgs
    .map((o) => ({ orgId: o.orgId, orgName: o.orgName, deviceIds: picked ? o.deviceIds.filter((id) => picked.has(id)) : o.deviceIds }))
    .filter((o) => o.deviceIds.length > 0);
  const deviceIds = orgs.flatMap((o) => o.deviceIds);

  const skippedTotals = new Map<SoftwareRemovalSkipReason, number>();
  // With a selection, the posted ids no organization lists are skipped too (outside the caller's sites).
  for (const skipped of [...preview.orgs.map((o) => o.skipped), ...(preview.selection ? [preview.selection.skipped] : [])]) {
    for (const reason of SOFTWARE_REMOVAL_SKIP_REASONS) {
      const n = skipped[reason] ?? 0;
      if (n > 0) skippedTotals.set(reason, (skippedTotals.get(reason) ?? 0) + n);
    }
  }
  const skipped = SOFTWARE_REMOVAL_SKIP_REASONS
    .filter((reason) => skippedTotals.has(reason))
    .map((reason): [SoftwareRemovalSkipReason, number] => [reason, skippedTotals.get(reason)!]);

  let samples: RemovalPlan['samples'];
  let offline: number | null;
  if (selection) {
    const rows = new Map(selection.rows.map((r) => [r.id, r]));
    const hostnames = new Map(preview.orgs.flatMap((o) => o.samples.map((s) => [s.deviceId, s.hostname] as const)));
    // Only names this list or the preview has; the rest count under "and N more".
    samples = deviceIds
      .map((id) => ({ deviceId: id, hostname: rows.get(id)?.hostname ?? hostnames.get(id) }))
      .filter((s): s is { deviceId: string; hostname: string } => !!s.hostname)
      .slice(0, SAMPLE_SIZE);
    offline = deviceIds.every((id) => rows.has(id))
      ? deviceIds.filter((id) => rows.get(id)?.status === 'offline').length
      : null;
  } else {
    samples = orgs.length === 1
      ? preview.orgs.find((o) => o.orgId === orgs[0]!.orgId)!.samples.slice(0, SAMPLE_SIZE)
      : preview.orgs.flatMap((o) => o.samples).slice(0, SAMPLE_SIZE);
    offline = preview.orgs.reduce((n, o) => n + o.offlineCount, 0);
  }

  const notInRun = selection ? selection.deviceIds.length - deviceIds.length : 0;
  return {
    orgs,
    deviceIds,
    samples,
    offline,
    skipped,
    protectedTitle: skippedTotals.has('protected'),
    notInRun,
    // An API from before #14841 sends no count.
    replacesWaiting: preview.orgs.reduce((n, o) => n + (o.replacesWaiting ?? 0), 0),
  };
}

export default function SoftwareRemovalDialog({ open, title, orgId, selection, siteId = null, summary = null, onClose, onQueued }: SoftwareRemovalDialogProps) {
  const { t } = useTranslation(['policies', 'common', 'errors']);
  const name = title?.name ?? '';
  const vendor = title?.vendor ?? null;
  const { state, retry } = useSoftwareRemovalPreview({
    open: open && !!title,
    name,
    vendor,
    orgId,
    siteId,
    deviceIds: selection?.deviceIds ?? null,
  });
  const [typedCount, setTypedCount] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [keepRemoving, setKeepRemoving] = useState(false);
  const [keepRefused, setKeepRefused] = useState(false);
  const { can } = usePermissions();

  // A count typed for one preview never arms the button for another.
  const selectionKey = selection ? selection.deviceIds.join(',') : '';
  // Keep removing may come back with a question; it belongs to this title, scope and selection,
  // and goes away with another organization in the header or another filter of the devices.
  const shownOrg = useOrgStore((s) => s.currentOrgId);
  const { start, drop, element: questionDialog } = useListQuestion(JSON.stringify([open, name, vendor, orgId, siteId, selectionKey, shownOrg]));
  useListSetChange(drop, { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX });
  useEffect(() => {
    setTypedCount('');
    setKeepRemoving(false);
    setKeepRefused(false);
  }, [open, name, vendor, orgId, siteId, selectionKey]);

  const preview = state.status === 'ready' ? state.preview : null;
  const plan = useMemo(() => (preview ? planRemoval(preview, selection) : null), [preview, selection]);

  if (!title) return null;

  const count = plan?.deviceIds.length ?? 0;
  const removable = !!plan && !plan.protectedTitle && count > 0;
  // Keep removing arms the Default Blocklist rule for one pinned organization, so it needs exactly
  // that, and no site: it is an organization setting (the server sends no coverage under a site).
  const keepOrg = orgId && !siteId && plan?.orgs.length === 1 ? preview?.orgs.find((o) => o.orgId === plan.orgs[0]!.orgId) : undefined;
  const keepCoverage = keepOrg?.keepRemovingCoverage;
  const keepOffered =
    removable && !!keepOrg && !!keepCoverage && keepCoverage.governedByDefaultBlocklist > 0 &&
    !summary?.refusal &&
    can('devices', 'write') && can('devices', 'execute');
  const keepOn = summary?.keepRemoving === true;
  const keepPosted = keepOffered && !keepOn && keepRemoving;

  const handleConfirm = async () => {
    if (!plan || !removable) return;
    const deviceIds = plan.deviceIds;
    const offline = plan.offline ?? 0;
    setSubmitting(true);
    setKeepRefused(false);
    // All of it is as it was when Confirm was pressed: a yes to a question repeats the same removal.
    const send = async (confirm?: SoftwareListConfirm) => {
      const result = await runAction<SoftwareRemovalRunResult>({
        request: () =>
          fetchWithAuth('/software-inventory/remove', {
            method: 'POST',
            orgIdOverride: orgId,
            body: JSON.stringify({
              name,
              ...(vendor ? { vendor } : {}),
              ...(orgId ? { orgId } : {}),
              ...(siteId ? { siteId } : {}),
              deviceIds,
              ...(keepPosted ? { keepRemoving: true } : {}),
              ...confirmField(confirm),
            }),
          }),
        errorFallback: t('policies:software.removal.failed'),
        friendly: (code, _message, data) => {
          switch (code) {
            case 'ARM_REMOVE_EXECUTE_DENIED': return t('errors:ARM_REMOVE_EXECUTE_DENIED');
            case 'KEEP_REMOVING_WOULD_ARM_LIST': return withTitles(t('errors:KEEP_REMOVING_WOULD_ARM_LIST'), data);
            case 'KEEP_REMOVING_APPROVED': return t('errors:KEEP_REMOVING_APPROVED');
            case 'SOFTWARE_POLICY_CHANGED': return t('policies:software.removal.keepRemovingListChanged');
            default: return keepPosted ? listRefusalMessage(code, data, orgId) : undefined;
          }
        },
        ...(keepPosted ? { suppressErrorToast: isListQuestion } : {}),
      });
      const runs = Array.isArray(result?.runs) ? result.runs : [];
      const queued = runs.reduce((n, r) => n + (r.queued ?? 0), 0);
      const notQueued = deviceIds.length - queued;
      const showDevices = {
        label: t('policies:software.removal.showDevices'),
        onClick: () => {
          const hash = removalProgressHash(window.location.hash, { name, vendor });
          replaceUrl(window.location.pathname + window.location.search + hash);
        },
      };
      if (queued === 0) {
        showToast({ type: 'warning', message: t('policies:software.removal.queuedNone'), action: showDevices });
      } else {
        const waiting = Math.min(offline, queued);
        const parts = [
          t('policies:software.removal.queued', { count: queued, formatted: formatNumber(queued) }),
          waiting > 0 ? t('policies:software.removal.queuedWaiting', { count: waiting }) : null,
          notQueued > 0 ? t('policies:software.removal.notQueued', { count: notQueued }) : null,
        ].filter(Boolean);
        showToast({ type: notQueued > 0 ? 'warning' : 'success', message: parts.join(' '), action: showDevices });
      }
      if (keepPosted && result?.keepRemoving) showKeepRemovingOn([name], result.keepRemoving);
      onQueued?.(result);
      onClose();
    };
    const onFailed = (err: unknown) => {
      if (err instanceof ActionError && err.status === 401) return;
      // The server arms the rule before queueing, so a refusal of keep removing
      // means nothing was removed; say that unticking it lets the removal run.
      if (err instanceof ActionError && keepPosted && isKeepRemovingRefusal(err)) setKeepRefused(true);
      if (!(err instanceof ActionError)) {
        console.error('[SoftwareRemovalDialog] the removal failed', err);
        showToast({ type: 'error', message: t('policies:software.removal.failed') });
      }
    };
    await start({
      action: 'keep',
      askable: keepPosted,
      lateMessage: t('policies:software.softwareInventory.listQuestion.lateRemoval', {
        name, organization: plan.orgs[0]?.orgName ?? '',
      }),
      titles: [{ name, vendor }],
      // Only keep removing is asked about, and it needs one organization.
      orgId: orgId ?? '',
      confirmLabel: t('policies:software.removal.confirm', { count: deviceIds.length }),
      also: t('policies:software.softwareInventory.listQuestion.alsoRemoves', {
        name, count: deviceIds.length, formatted: formatNumber(deviceIds.length),
      }),
      send,
      onSaved: () => {},
      onFailed,
    }, () => setSubmitting(false));
  };

  // One line says where the dialog stands; the states that end here carry their testid on it.
  let message: ReactNode;
  if (state.status === 'loading') message = t('policies:software.removal.loading');
  else if (state.status === 'error') {
    message = (
      <span data-testid="software-removal-error-message" className="text-destructive">
        {state.reason
          ? t('policies:software.removal.previewFailedWithReason', { reason: state.reason })
          : t('policies:software.removal.previewFailed')}
      </span>
    );
  } else if (plan?.protectedTitle) {
    message = (
      <span data-testid="software-removal-protected" className="text-destructive">
        {t('errors:SOFTWARE_REMOVAL_PROTECTED_TITLE')}
      </span>
    );
  } else if (count === 0) {
    message = (
      <span data-testid="software-removal-empty">
        {selection
          ? t('policies:software.removal.nothingSelected')
          : (plan?.skipped.length ?? 0) > 0
            ? t('policies:software.removal.allSkipped')
            : t('policies:software.removal.nothingToRemove')}
      </span>
    );
  } else message = t('policies:software.removal.message', { count });

  const moreDevices = count - (plan?.samples.length ?? 0);

  const removalDialog = (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      onConfirm={() => void handleConfirm()}
      title={t('policies:software.removal.dialogTitle', { name })}
      message={message}
      confirmLabel={removable ? t('policies:software.removal.confirm', { count }) : t('policies:software.removal.action')}
      variant="destructive"
      isLoading={submitting}
      confirmDisabled={!removable || !typedCountMatches(count, typedCount)}
      confirmTestId="software-removal-confirm"
      dialogTestId="software-removal-dialog"
    >
      {state.status === 'error' && (
        <div data-testid="software-removal-error" className="text-sm">
          <button
            type="button"
            onClick={retry}
            data-testid="software-removal-retry"
            className="rounded-md border px-3 py-1 text-sm hover:bg-muted"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {plan && !plan.protectedTitle && (
        <div data-testid="software-removal-preview" className="space-y-3 text-sm">
          {vendor && (
            <p className="text-muted-foreground">{t('policies:software.deviceDrawer.by', { vendor })}</p>
          )}

          {plan.orgs.length > 0 && (
            <div>
              <p className="text-xs font-medium uppercase text-muted-foreground">
                {t('policies:software.removal.organizationsHeading')}
              </p>
              <ScrollCueList testId="software-removal-orgs">
                {plan.orgs.map((o) => (
                  <li key={o.orgId} data-testid={`software-removal-org-${o.orgId}`} className="flex justify-between gap-2">
                    <span className="truncate">{o.orgName}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {t('policies:software.remediateConfirm.onDevices', { count: o.deviceIds.length })}
                    </span>
                  </li>
                ))}
              </ScrollCueList>
            </div>
          )}

          {preview?.capped && !selection && (
            <p data-testid="software-removal-capped" className="text-warning">
              {t('policies:software.removal.capped', {
                total: formatNumber(preview.totalDevices),
                max: formatNumber(count),
              })}
              {keepOffered && ` ${t('policies:software.removal.cappedKeepRemoving')}`}
            </p>
          )}

          {plan.samples.length > 0 && (
            <div>
              <p className="text-xs font-medium uppercase text-muted-foreground">
                {t('policies:software.remediateConfirm.devicesHeading')}
              </p>
              <ScrollCueList testId="software-removal-samples">
                {plan.samples.map((s) => (
                  <li key={s.deviceId} data-testid="software-removal-sample" className="truncate font-mono text-xs">
                    {s.hostname}
                  </li>
                ))}
              </ScrollCueList>
              {/* Outside the scrolling list, so a list cut by its height never looks complete. */}
              {moreDevices > 0 && (
                <p data-testid="software-removal-more" className="mt-1 text-xs text-muted-foreground">
                  {t('policies:software.remediateConfirm.moreDevices', { count: moreDevices })}
                </p>
              )}
            </div>
          )}

          {count > 0 && plan.offline !== null && plan.offline > 0 && (
            <p data-testid="software-removal-offline" className="text-muted-foreground">
              {t('policies:software.removal.offline', { count: plan.offline })}
            </p>
          )}

          {count > 0 && plan.replacesWaiting > 0 && (
            <p data-testid="software-removal-replaces-waiting" className="text-muted-foreground">
              {t('policies:software.removal.replacesWaiting', { count: plan.replacesWaiting })}
            </p>
          )}

          {count > 0 && plan.notInRun > 0 && (
            <p data-testid="software-removal-not-in-run" className="text-muted-foreground">
              {t('policies:software.removal.notInRun', { count: plan.notInRun })}
            </p>
          )}

          {plan.skipped.length > 0 && (
            <div data-testid="software-removal-skipped">
              <p className="text-xs font-medium uppercase text-muted-foreground">
                {t('policies:software.removal.skippedHeading')}
              </p>
              <ul className="mt-1 space-y-0.5">
                {plan.skipped.map(([reason, n]) => (
                  <li key={reason} data-testid={`software-removal-skip-${reason}`} className="flex justify-between gap-2">
                    <span>{skipReasonLabel(t, reason)}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {t('policies:software.remediateConfirm.onDevices', { count: n })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {keepOffered && keepOrg && keepCoverage && (
            <div className="space-y-1">
              {keepOn ? (
                <p data-testid="software-removal-keep-on">{keepRemovingState(summary!)}</p>
              ) : (
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={keepRemoving}
                    onChange={(e) => {
                      setKeepRemoving(e.target.checked);
                      setKeepRefused(false);
                    }}
                    disabled={submitting}
                    data-testid="software-removal-keep-removing"
                    className="mt-0.5 h-4 w-4"
                  />
                  <span>
                    <span className="font-medium">{t('policies:software.removal.keepRemoving')}</span>
                    <span className="block text-xs text-muted-foreground">{t('policies:software.removal.keepRemovingHelp')}</span>
                  </span>
                </label>
              )}
              {keepCoverage.governedByDefaultBlocklist < keepOrg.totalDevices && (
                <p data-testid="software-removal-keep-partial" className="text-xs text-muted-foreground">
                  {t('policies:software.removal.keepRemovingPartial', {
                    count: keepOrg.totalDevices,
                    governed: formatNumber(keepCoverage.governedByDefaultBlocklist),
                  })}
                  {keepCoverage.otherPolicies.length > 0 && (
                    <span data-testid="software-removal-keep-other">
                      {' '}
                      {t('policies:software.removal.keepRemovingOtherPolicies', {
                        policies: keepCoverage.otherPolicies.map((p) => p.name).join(', '),
                      })}
                    </span>
                  )}
                </p>
              )}
              {keepCoverage.autoUninstallAlreadyOn && (
                <p data-testid="software-removal-keep-already-on" className="text-xs text-muted-foreground">
                  {t('policies:software.removal.keepRemovingAlreadyOn')}
                </p>
              )}
              {keepRefused && (
                <p data-testid="software-removal-keep-refused" className="text-xs text-destructive">
                  {t('policies:software.removal.keepRemovingRefused')}
                </p>
              )}
            </div>
          )}

          {removable && (
            <TypedCountConfirm
              count={count}
              value={typedCount}
              onChange={setTypedCount}
              label={t('policies:software.remediateConfirm.typeCount', { count })}
              testId="software-removal-count"
            />
          )}
        </div>
      )}
    </ConfirmDialog>
  );
  return <>{removalDialog}{questionDialog}</>;
}

/**
 * Refusals of the keep-removing step that unticking the box gets past: the
 * removal alone would still run. Anything else (the removal's own refusals,
 * MFA, a raced list edit that a retry fixes, uncoded refusals that the
 * removal shares) shows only the server's message.
 */
const KEEP_REMOVING_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'ARM_REMOVE_EXECUTE_DENIED',
  'KEEP_REMOVING_WOULD_ARM_LIST',
  'KEEP_REMOVING_APPROVED',
  'KEEP_REMOVING_WILDCARD',
  'SOFTWARE_POLICY_WOULD_NOT_APPLY',
  'SOFTWARE_DEFAULT_LIST_OFF',
  'SOFTWARE_MANAGED_BY_POLICY',
  'SOFTWARE_TITLE_REQUIRED',
  'SOFTWARE_ANSWER_NOT_STORABLE',
  'SOFTWARE_LIST_ANSWERS_NOT_READY',
]);

function isKeepRemovingRefusal(err: ActionError): boolean {
  return !!err.code && KEEP_REMOVING_REFUSAL_CODES.has(err.code);
}

type T = ReturnType<typeof useTranslation<['policies', 'common', 'errors']>>['t'];

function skipReasonLabel(t: T, reason: SoftwareRemovalSkipReason): string {
  switch (reason) {
    case 'outside_sites': return t('policies:software.removal.skipReasons.outside_sites');
    case 'protected': return t('policies:software.removal.skipReasons.protected');
    case 'managed': return t('policies:software.removal.skipReasons.managed');
    case 'approved': return t('policies:software.removal.skipReasons.approved');
    case 'installed_by_policy': return t('policies:software.removal.skipReasons.installed_by_policy');
    case 'ambiguous': return t('policies:software.removal.skipReasons.ambiguous');
    case 'already_queued': return t('policies:software.removal.skipReasons.already_queued');
    case 'decommissioned': return t('policies:software.removal.skipReasons.decommissioned');
  }
}
