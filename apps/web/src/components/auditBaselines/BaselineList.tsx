import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Pencil } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { runAction, handleActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { FilterSelect } from '../shared/FilterSelect';
import type { ListColumn } from '../shared/list';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion, useRead } from '../shared/states';
import { useOrgStore } from '../../stores/orgStore';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import BaselineFormModal, { type Baseline } from './BaselineFormModal';
import { BASELINE_FILTERS, BaselineListTools, BaselineTable, useBaselineListView } from './baselineListView';
import { loadBaselines, switchedOffBy, useBaselineLimit } from './baselineShared';
import { CHIP_TONE } from '../shared/chipTones';

const osLabelKey: Record<string, string> = { windows: 'windows', macos: 'macos', linux: 'linux' };
const profileLabelKey: Record<string, string> = { cis_l1: 'cisL1', cis_l2: 'cisL2', custom: 'custom' };
const osBadge: Record<string, string> = {
  windows: CHIP_TONE.neutral,
  macos: CHIP_TONE.neutral,
  linux: CHIP_TONE.neutral,
};

const NO_BASELINES: Baseline[] = [];

export default function BaselineList() {
  const { t } = useTranslation(['security', 'flows', 'common']);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  // A baseline whose activation switches another one off, while the user is asked.
  const [activating, setActivating] = useState<{ baseline: Baseline; others: string } | null>(null);
  // The baseline this person saved or switched last. When the search and filters of that moment leave it out, the list says so.
  const [changed, setChanged] = useState<{ id: string; narrowed: string } | null>(null);
  const [modalBaseline, setModalBaseline] = useState<Baseline | null | undefined>(undefined);
  const read = useRead(`/audit-baselines?${new URLSearchParams(currentOrgId ? { orgId: currentOrgId } : {})}`, (url, signal) => loadBaselines(url, { signal }), {
    keepOnFailure: (data) => data.baselines.length > 0,
  });

  const orgName = (id: string | null) => organizations.find((org) => org.id === id)?.name ?? id ?? '';
  const osName = (os: string) => (osLabelKey[os] ? t(/* i18n-dynamic */ `auditBaselinesBaselineList.os.${osLabelKey[os]}`) : os);
  const profileName = (profile: string) => (profileLabelKey[profile] ? t(/* i18n-dynamic */ `auditBaselinesBaselineList.profiles.${profileLabelKey[profile]}`) : profile);
  const view = useBaselineListView(read.data?.baselines ?? NO_BASELINES, {
    filters: BASELINE_FILTERS,
    has: (bl, filter, value) => (filter === 'os' ? bl.osType === value : bl.isActive === (value === 'active')),
    words: (bl) => [bl.name, currentOrgId ? null : orgName(bl.orgId)],
    sortBy: {
      name: (bl) => bl.name,
      org: (bl) => orgName(bl.orgId),
      os: (bl) => osName(bl.osType),
      profile: (bl) => profileName(bl.profile),
      active: (bl) => (bl.isActive ? 0 : 1),
      updated: (bl) => Date.parse(bl.updatedAt) || 0,
    },
  });

  const narrowed = JSON.stringify([view.search, view.filters]);

  const limit = useBaselineLimit(read.data?.canManage ?? true);

  const handleToggleActive = async (baseline: Baseline) => {
    // Only the new value: the route keeps every field an update leaves out, and
    // this row may be older than someone else's saved edit.
    const body: Record<string, unknown> = {
      id: baseline.id,
      isActive: !baseline.isActive,
    };
    // Toggling always takes the update path (`id` is set), and that path
    // matches on (id, orgId) — so send the baseline's own org, not whatever
    // the header currently has selected.
    const targetOrgId = baseline.orgId ?? currentOrgId;
    if (targetOrgId) body.orgId = targetOrgId;

    try {
      await runAction({
        request: () =>
          fetchWithAuth('/audit-baselines', {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        errorFallback: t('auditBaselinesBaselineList.messages.toggleFailed'),
        successMessage: baseline.isActive
          ? t('auditBaselinesBaselineList.messages.deactivated', { name: baseline.name })
          : t('auditBaselinesBaselineList.messages.activated', { name: baseline.name }),
        onUnauthorized: handleSessionExpired,
      });
      setChanged({ id: baseline.id, narrowed });
      read.reload();
    } catch (err) {
      handleActionError(err, t('auditBaselinesBaselineList.messages.toggleFailed'));
    }
  };

  const askOrToggle = (baseline: Baseline) => {
    const others = baseline.isActive ? '' : switchedOffBy(read.data?.baselines ?? [], baseline);
    if (others) setActivating({ baseline, others });
    else void handleToggleActive(baseline);
  };

  if (!read.data) {
    return (
      <StateRegion label={t('auditBaselinesAuditBaselinesPage.tabs.baselines')}>
        {read.error ? (
          <LoadErrorState
            error={read.error}
            onRetry={read.reload}
            title={t('auditBaselinesBaselineList.messages.fetchFailed')}
            testId="audit-baselines-failed"
          />
        ) : (
          <LoadingState layout="rows" label={t('auditBaselinesBaselineList.loading')} testId="audit-baselines-loading" />
        )}
      </StateRegion>
    );
  }
  const { baselines } = read.data;
  const hidden = changed?.narrowed === narrowed && baselines.find((bl) => bl.id === changed.id && !view.shown.includes(bl));
  const canManage = limit === null;

  const newButton = (
    <button
      type="button"
      onClick={() => setModalBaseline(null)}
      className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
    >
      <Plus className="h-4 w-4" />
      {t('auditBaselinesBaselineList.actions.newBaseline')}
    </button>
  );

  const columns: ListColumn<Baseline>[] = [
    {
      id: 'name',
      label: t('auditBaselinesBaselineList.table.name'),
      sortKey: 'name',
      card: 'title',
      cell: (bl) => (
        <a href={`/audit-baselines/${bl.id}`} className="font-medium text-primary hover:underline">
          {bl.name}
        </a>
      ),
    },
    ...(currentOrgId ? [] : [{
      id: 'org',
      label: t('common:labels.organization'),
      sortKey: 'org',
      cell: (bl: Baseline) => <EntityLink kind="org" id={bl.orgId} name={orgName(bl.orgId)} tone="muted" />,
    }]),
    {
      id: 'os',
      label: t('auditBaselinesBaselineList.table.os'),
      sortKey: 'os',
      cell: (bl) => (
        <span className={cn('inline-flex rounded-full border px-2.5 py-0.5 text-xs font-medium', osBadge[bl.osType] ?? '')}>
          {osName(bl.osType)}
        </span>
      ),
    },
    {
      id: 'profile',
      label: t('auditBaselinesBaselineList.table.profile'),
      sortKey: 'profile',
      cell: (bl) => (
        <span className="inline-flex rounded-full border bg-muted/30 px-2.5 py-0.5 text-xs font-medium">
          {profileName(bl.profile)}
        </span>
      ),
    },
    {
      id: 'active',
      label: t('auditBaselinesBaselineList.table.active'),
      sortKey: 'active',
      cell: (bl) => (
        <button
          type="button"
          data-print="keep"
          onClick={() => askOrToggle(bl)}
          disabled={!canManage}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition',
            bl.isActive
              ? 'bg-success/15 text-success-ink border-success/30'
              : 'bg-muted text-foreground/70 dark:text-muted-foreground border-border'
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              bl.isActive ? 'bg-green-500' : 'bg-gray-400'
            )}
          />
          {bl.isActive
            ? t('auditBaselinesBaselineList.status.active')
            : t('auditBaselinesBaselineList.status.inactive')}
        </button>
      ),
    },
    {
      id: 'updated',
      label: t('auditBaselinesBaselineList.table.updated'),
      sortKey: 'updated',
      cell: (bl) => <span className="text-muted-foreground">{formatDate(bl.updatedAt)}</span>,
    },
  ];
  const rowActions = (bl: Baseline) =>
    canManage ? (
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => setModalBaseline(bl)}
          className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
          title={t('auditBaselinesBaselineList.actions.edit')}
          aria-label={`${t('auditBaselinesBaselineList.actions.edit')}: ${bl.name}`}
        >
          <Pencil className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    ) : null;

  return (
    <StateRegion label={t('auditBaselinesAuditBaselinesPage.tabs.baselines')} className="space-y-4">
      {read.error && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={read.reload}
          retrying={read.loading}
          testId="audit-baselines-stale"
          retryTestId="audit-baselines-stale-retry"
        />
      )}
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {view.shown.length === baselines.length
            ? t('auditBaselinesBaselineList.baselineCount', { count: baselines.length })
            : t('auditBaselinesBaselineList.shownOfTotal', { shown: formatNumber(view.shown.length), total: formatNumber(baselines.length) })}
        </p>
        {canManage ? (
          baselines.length > 0 && newButton
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="audit-baselines-read-only">
            {limit}
          </p>
        )}
      </div>

      {baselines.length === 0 ? (
        <EmptyState
          title={t('cisHardeningCisBaselinesTab.empty')}
          description={canManage ? t('auditBaselinesBaselineList.emptyHint') : undefined}
          action={canManage ? newButton : undefined}
          testId="audit-baselines-empty"
        />
      ) : (
      <>
      <BaselineListTools view={view} scope={currentOrgId ? t('auditBaselinesBaselineList.filters.searchName') : t('auditBaselinesBaselineList.filters.search')} testId="audit-baselines-search">
        <FilterSelect
          label={t('auditBaselinesBaselineList.filters.os')}
          value={view.filters.os ?? ''}
          onChange={(e) => view.setFilter('os', BASELINE_FILTERS.os.find((os) => os === e.target.value))}
          data-testid="audit-baselines-filter-os"
        >
          <option value="">{t('auditBaselinesBaselineList.filters.allOs')}</option>
          {BASELINE_FILTERS.os.map((os) => <option key={os} value={os}>{osName(os)}</option>)}
        </FilterSelect>
        <FilterSelect
          label={t('auditBaselinesBaselineList.filters.state')}
          value={view.filters.state ?? ''}
          onChange={(e) => view.setFilter('state', BASELINE_FILTERS.state.find((state) => state === e.target.value))}
          data-testid="audit-baselines-filter-state"
        >
          <option value="">{t('auditBaselinesBaselineList.filters.allStates')}</option>
          <option value="active">{t('auditBaselinesBaselineList.status.active')}</option>
          <option value="inactive">{t('auditBaselinesBaselineList.status.inactive')}</option>
        </FilterSelect>
      </BaselineListTools>
      {hidden && (
        <div role="status" data-testid="audit-baselines-hidden" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
          {t('auditBaselinesBaselineList.hiddenByFilter', { name: hidden.name })}{' '}
          <button type="button" onClick={view.clear} className="font-medium underline" data-testid="audit-baselines-hidden-clear">
            {t('common:stateParts.noMatch.clearFilters')}
          </button>
        </div>
      )}
      {view.shown.length === 0 ? (
        <NoMatchState object={t('common:stateParts.objects.baselines')} onClearFilters={view.clear} testId="audit-baselines-no-match" />
      ) : (
        <BaselineTable
          view={view}
          label={t('auditBaselinesAuditBaselinesPage.tabs.baselines')}
          columns={columns}
          rows={view.shown}
          getRowId={(bl) => bl.id}
          renderRowActions={rowActions}
          testId="audit-baselines"
        />
      )}
      </>
      )}

      {activating && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={() => setActivating(null)}
          onConfirm={() => {
            setActivating(null);
            void handleToggleActive(activating.baseline);
          }}
          title={t('auditBaselinesBaselineList.activate.title', { name: activating.baseline.name })}
          message={t('auditBaselinesBaselineList.activate.message', { others: activating.others })}
          confirmLabel={t('auditBaselinesBaselineList.activate.confirm')}
          confirmTestId="audit-baseline-activate-confirm"
        />
      )}

      {modalBaseline !== undefined && (
        <BaselineFormModal
          baseline={modalBaseline}
          baselines={baselines}
          onClose={() => setModalBaseline(undefined)}
          onSaved={(id) => {
            const saved = modalBaseline?.id ?? id;
            setChanged(saved ? { id: saved, narrowed } : null);
            setModalBaseline(undefined);
            read.reload();
          }}
        />
      )}
    </StateRegion>
  );
}
