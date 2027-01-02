import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Layers, Loader2, Pencil, Play, Plus } from 'lucide-react';
import { cn } from '@/lib/utils';
import { runAction, ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { useHashState } from '@/lib/useHashState';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { FilterSelect } from '../shared/FilterSelect';
import CisBaselineDrawer from './CisBaselineDrawer';
import CisBaselineForm from './CisBaselineForm';
import { CisBaselineLink, readOpenCisBaseline, writeOpenCisBaseline, type OpenCisBaseline } from './CisBaselineLink';
import { CIS_ACTIONS_TD, CIS_ACTIONS_TH, CisListSearch, CisListView } from './CisListView';
import { storedSchedule } from './cisSchedule';
import type { Baseline } from './types';
import { CIS_FILTERS, useCisList } from './useCisList';

const levelBadge: Record<string, string> = {
  l1: 'bg-blue-500/20 text-blue-700 border-blue-500/30',
  l2: 'bg-purple-500/20 text-purple-700 border-purple-500/30',
  custom: 'bg-gray-500/20 text-gray-700 border-gray-500/30',
};

interface CisBaselinesTabProps {
  refreshKey: number;
  onMutate: () => void;
}

/** A button of a row. `refusal` says why the server would refuse it, for this row. */
function RowButton({ label, name, refusal, disabled, onClick, testId, children }: {
  label: string;
  name: string;
  refusal?: string;
  disabled: boolean;
  onClick: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    // The hint sits on a wrapper: a disabled button takes no pointer, so its own title is unreliable.
    <span title={refusal ?? label} className={refusal && 'cursor-not-allowed'}>
      <button
        type="button"
        onClick={onClick}
        data-testid={testId}
        disabled={disabled || refusal !== undefined}
        aria-label={refusal ? `${label}: ${name}. ${refusal}` : `${label}: ${name}`}
        className="rounded-md p-1.5 hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
      >
        {children}
      </button>
    </span>
  );
}

export default function CisBaselinesTab({ refreshKey, onMutate }: CisBaselinesTabProps) {
  const { t } = useTranslation(['security', 'common']);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const orgCount = organizations.length;
  // What the routes ask for: a save devices:execute, a scan devices:write. They check it again.
  const { can } = usePermissions();
  const canSave = can('devices', 'execute');
  const canScan = can('devices', 'write');
  // An ORG-OWNED baseline needs a concrete org. In fleet view the API still
  // auto-resolves the org for a partner that manages exactly one, so only a
  // partner with a real choice to make is blocked — gating on `scope === 'org'`
  // alone would lock single-org partners out of a create the server would have
  // accepted. Since #2135 that is no longer the whole story: a partner-scope
  // user can also create a PARTNER-WIDE baseline (org_id NULL), which needs no
  // org at all, so the multi-org fleet block does not apply to them. The form
  // owns the org-vs-partner choice; this gate only decides whether there is a
  // creatable owner at all.
  const scope = useOrgScope();
  const { isPartnerScope: hasPartnerScope } = useDefaultOwnerScope();
  const isPartnerScope = useAuthStore((s) => s.user?.canManagePartnerWide ?? true) && hasPartnerScope;
  const canCreate =
    scope.scope === 'org' || (scope.scope === 'all' && (orgCount === 1 || isPartnerScope));
  // Distinct from the not-yet-resolved and zero-org states, where telling the
  // user to "select an organization" is advice they cannot act on.
  const needsOrgChoice = scope.scope === 'all' && orgCount > 1 && !isPartnerScope;
  const list = useCisList<Baseline, typeof CIS_FILTERS.baselines>({ path: '/cis/baselines', filters: CIS_FILTERS.baselines, refreshKey });
  // The baseline whose drawer is open, and the check in it, from the link.
  const [open, setOpen] = useHashState<OpenCisBaseline>({ baseline: null, check: null }, readOpenCisBaseline);
  const show = (next: OpenCisBaseline) => {
    window.location.hash = writeOpenCisBaseline(window.location.hash, next);
    setOpen(next);
  };
  // Why a scan could not be started.
  const [error, setError] = useState<string>();
  const [editBaseline, setEditBaseline] = useState<Baseline | null | undefined>(undefined);
  const [scanningId, setScanningId] = useState<string | null>(null);
  // A partner-wide baseline scanned with no org selected fans out to every org:
  // confirm that first (#9606).
  const [confirmScanAll, setConfirmScanAll] = useState<Baseline | null>(null);
  useEffect(() => setError(undefined), [currentOrgId, refreshKey]);

  const handleTriggerScan = (baseline: Baseline) => {
    if (baseline.partnerId !== null && !currentOrgId) {
      setConfirmScanAll(baseline);
      return;
    }
    void runScan(baseline);
  };

  const runScan = async (baseline: Baseline) => {
    setScanningId(baseline.id);
    setError(undefined);
    try {
      // The scan is queued for the agents to pick up: nothing on this row
      // changes, and the results land minutes later on the Compliance tab. The
      // spinner stopping is therefore indistinguishable from a no-op, so the
      // toast is the only confirmation the tech ever gets. The server answers 202
      // also when no device was eligible; a job exists only when `jobId` is set.
      const answer = await runAction<{ jobId?: string | null; deviceCount?: unknown } | null>({
        request: () => fetchWithAuth('/cis/scan', {
          method: 'POST',
          // With an org selected the server narrows even a partner-wide
          // baseline to that org's devices; without one it scans all of them.
          body: JSON.stringify({ baselineId: baseline.id, ...(currentOrgId ? { orgId: currentOrgId } : {}) }),
        }),
        errorFallback: t('cisHardeningCisBaselinesTab.messages.triggerScanFailed'),
      });
      if (answer?.jobId) {
        showToast({
          type: 'success',
          // An older API does not send the number of devices.
          message: typeof answer.deviceCount === 'number'
            ? t('cisHardeningCisBaselinesTab.messages.triggerScanQueuedDevices', { name: baseline.name, count: answer.deviceCount })
            : t('cisHardeningCisBaselinesTab.messages.triggerScanQueued', { name: baseline.name }),
        });
      } else if (answer?.jobId !== null) {
        showToast({ type: 'warning', message: t('cisHardeningCisBaselinesTab.messages.scanUnknown', { name: baseline.name }) });
      } else {
        // The API has one reason for this (`no_eligible_devices`); the page words it.
        showToast({ type: 'warning', message: t('cisHardeningCisBaselinesTab.messages.scanNoneEligible', { name: baseline.name }) });
      }
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      // runAction already toasted the failure; mirror it in the tab banner so
      // the reason survives the toast timing out.
      setError(err instanceof Error ? err.message : t('cisHardeningCisBaselinesTab.messages.triggerScanFailed'));
    } finally {
      setScanningId(null);
    }
  };

  const handleSaved = () => {
    setEditBaseline(undefined);
    // The page's refresh bumps `refreshKey`, which reads this list again.
    onMutate();
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="cis-baselines-tab">
      {error && (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {editBaseline !== undefined && (
        <CisBaselineForm
          baseline={editBaseline}
          onClose={() => setEditBaseline(undefined)}
          onSaved={handleSaved}
        />
      )}

      {open.baseline && (
        <CisBaselineDrawer
          baselineId={open.baseline}
          checkId={open.check}
          refreshKey={refreshKey}
          onCheck={(check) => show({ baseline: open.baseline, check })}
          onClose={() => show({ baseline: null, check: null })}
          onMutate={onMutate}
        />
      )}

      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold">{t('cisHardeningCisBaselinesTab.title')}</h3>
        {canSave && <button
          type="button"
          onClick={() => setEditBaseline(null)}
          disabled={!canCreate}
          title={needsOrgChoice ? t('common:layout.orgRequired.title') : undefined}
          className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Plus className="h-4 w-4" />
          {t('cisHardeningCisBaselinesTab.actions.newBaseline')}
        </button>}
      </div>

      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
        <CisListSearch list={list} scope={t('cisHardeningCisBaselinesTab.searchPlaceholder')} testId="cis-baselines" />
        <FilterSelect
          label={t('cisHardeningCisBaselinesTab.table.status')}
          value={list.view.filters.active ?? 'all'}
          onChange={(e) => list.view.setFilter('active', CIS_FILTERS.baselines.active.find((active) => active === e.target.value))}
          data-testid="cis-baselines-filter-active"
        >
          <option value="all">{t('cisHardeningCisBaselinesTab.status.all')}</option>
          <option value="true">{t('cisHardeningCisBaselinesTab.status.active')}</option>
          <option value="false">{t('cisHardeningCisBaselinesTab.status.inactive')}</option>
        </FilterSelect>
      </div>

      <CisListView
        list={list}
        object={t('common:stateParts.objects.baselines')}
        label={t('cisHardeningCisBaselinesTab.title')}
        loadingLabel={t('cisHardeningCisBaselinesTab.loading')}
        emptyText={t('cisHardeningCisBaselinesTab.empty')}
        columnCount={7}
        testId="cis-baselines"
        head={
          <>
            <th className="px-4 py-3">{t('cisHardeningCisBaselinesTab.table.name')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisBaselinesTab.table.os')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisBaselinesTab.table.level')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisBaselinesTab.table.version')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisBaselinesTab.table.schedule')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisBaselinesTab.table.status')}</th>
            <th className={CIS_ACTIONS_TH}>{t('cisHardeningCisBaselinesTab.table.actions')}</th>
          </>
        }
      >
        {(bl) => (
          <tr key={bl.id} className="text-sm" data-testid={`cis-baseline-row-${bl.id}`}>
            <td className="px-4 py-3 font-medium">
              <div className="flex items-center gap-2">
                <CisBaselineLink id={bl.id} name={bl.name} />
                {/* Partner-wide rows carry no org, so the org column the
                    tech is used to reading says nothing about their reach
                    — the badge is the only signal that editing this one
                    changes every organization. */}
                {bl.partnerId !== null && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary"
                    title={t('cisHardeningCisBaselinesTab.badges.partnerWideTitle')}
                    data-testid="cis-baseline-partner-wide-badge"
                  >
                    <Layers className="h-3 w-3" />
                    {t('cisHardeningCisBaselinesTab.badges.allOrgs')}
                  </span>
                )}
              </div>
              {bl.orgId !== null && scope.scope === 'all' && (
                <div className="text-xs font-normal">
                  <EntityLink kind="org" id={bl.orgId} name={organizations.find((org) => org.id === bl.orgId)?.name ?? ''} tone="muted" />
                </div>
              )}
            </td>
            <td className="px-4 py-3 uppercase text-muted-foreground">{bl.osType}</td>
            <td className="px-4 py-3">
              <span
                className={cn(
                  'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold uppercase',
                  levelBadge[bl.level] ?? levelBadge.custom
                )}
              >
                {t(/* i18n-dynamic */ `cisHardeningCisBaselinesTab.levels.${bl.level}`, { defaultValue: bl.level })}
              </span>
            </td>
            <td className="px-4 py-3 text-muted-foreground">{bl.benchmarkVersion}</td>
            <td className="px-4 py-3 text-muted-foreground">
              {storedSchedule(bl).enabled
                ? t('cisHardeningCisBaselinesTab.schedule.everyHours', { hours: storedSchedule(bl).intervalHours })
                : t('cisHardeningCisBaselinesTab.schedule.manual')}
              {bl.scheduleApproval?.status === 'reapproval_required' && (
                <span
                  data-testid="cis-baseline-schedule-reapproval"
                  title={bl.scheduleApproval.reason === 'approver_invalid'
                    ? t('cisHardeningCisBaselinesTab.schedule.approverInvalidTitle', {
                        name: bl.scheduleApproval.approverName
                          ?? t('cisHardeningCisBaselinesTab.schedule.unknownApprover'),
                      })
                    : t('cisHardeningCisBaselinesTab.schedule.reapprovalTitle')}
                  className="ml-2 inline-flex rounded-full border border-amber-500/30 bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-700"
                >
                  {t('cisHardeningCisBaselinesTab.schedule.reapprovalRequired')}
                </span>
              )}
            </td>
            <td className="px-4 py-3">
              <span
                className={cn(
                  'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold',
                  bl.isActive
                    ? 'bg-emerald-500/20 text-emerald-700 border-emerald-500/30'
                    : 'bg-gray-500/20 text-gray-700 border-gray-500/30'
                )}
              >
                {bl.isActive
                  ? t('cisHardeningCisBaselinesTab.status.active')
                  : t('cisHardeningCisBaselinesTab.status.inactive')}
              </span>
            </td>
            <td className={CIS_ACTIONS_TD}>
              <div className="flex items-center justify-end gap-2">
                {canSave && (
                  <RowButton
                    label={t('cisHardeningCisBaselinesTab.actions.edit')}
                    name={bl.name}
                    refusal={bl.partnerId !== null && !isPartnerScope ? t('cisHardeningCisBaselinesTab.actions.editPartnerOnly') : undefined}
                    // While the list is read again the row can be older than the last save.
                    disabled={list.read.loading}
                    onClick={() => setEditBaseline(bl)}
                    testId={`cis-baseline-edit-${bl.id}`}
                  >
                    <Pencil className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  </RowButton>
                )}
                {canScan && (
                  <RowButton
                    label={t('cisHardeningCisBaselinesTab.actions.triggerScan')}
                    name={bl.name}
                    refusal={bl.isActive ? undefined : t('cisHardeningCisBaselinesTab.actions.scanInactive')}
                    disabled={scanningId === bl.id || list.read.loading}
                    onClick={() => handleTriggerScan(bl)}
                    testId={`cis-baseline-scan-${bl.id}`}
                  >
                    {scanningId === bl.id ? (
                      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <Play className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    )}
                  </RowButton>
                )}
              </div>
            </td>
          </tr>
        )}
      </CisListView>

      <ConfirmDialog
        open={confirmScanAll !== null}
        onClose={() => setConfirmScanAll(null)}
        onConfirm={() => {
          const target = confirmScanAll;
          setConfirmScanAll(null);
          if (target) void runScan(target);
        }}
        variant="warning"
        confirmTestId="cis-scan-all-orgs-confirm"
        title={t('cisHardeningCisBaselinesTab.scanAll.title')}
        message={confirmScanAll
          ? t('cisHardeningCisBaselinesTab.scanAll.message', { name: confirmScanAll.name, orgCount })
          : ''}
        confirmLabel={t('cisHardeningCisBaselinesTab.scanAll.confirm')}
      />
    </div>
  );
}
