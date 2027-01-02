import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BULK_ID_LIMIT } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { ListFetchError } from '../../lib/fetchAllSites';
import { organizationName } from '../../lib/organizationName';
import { navigateTo } from '@/lib/navigation';
import '@/lib/i18n';
import { runAction, handleActionError } from '../../lib/runAction';
import {
  listContracts,
  listContractCurrencyMismatches,
  type ContractStatus,
  type ContractSummary,
  type ContractCurrencyMismatchReport,
} from '../../lib/api/contracts';
import { amountsByCode, formatByCurrency } from '../billing/invoiceTypes';
import { StatCard } from '../billing/shared/StatCard';
import { type BillingTotalsBase, type CurrencyAmount, useBillingTotals } from '../billing/shared/useBillingTotals';
import { TotalsUnavailableCard } from '../billing/shared/TotalsUnavailableCard';
import { StateRegion } from '../shared/states/StateRegion';
import { SEARCH_MAX_LENGTH } from '../billing/shared/usePagedBillingList';
import { type CursorRequest, type PagedQuery, useCursorPages } from '../billing/shared/useCursorPages';
import { AskedRecords } from '../billing/shared/AskedRecords';
import { useAskedRows } from '../billing/shared/useAskedRows';
import { useBillingListFilter } from '../billing/shared/useBillingListFilter';
import { legacyStatus, oneStatusOnly, statusChips, statusOf } from '../billing/shared/statusFilter';
import { CONTRACT_COLUMNS, CONTRACT_SORTS, CONTRACT_STATUSES, contractColumns, contractFilterFields, contractStatusLabel } from './contractColumns';
import { FilterBar } from '../shared/filter/FilterBar';
import { ObjectList, type ListQueryState, type ObjectAction } from '../shared/list';
import { EmptyState } from '../shared/states';
import { useListScope } from '../billing/shared/useListScope';
import { ApproximateMoneyLine } from '../billing/shared/ApproximateMoneyLine';
import { usePermissions } from '../../lib/permissions';
import { showToast } from '../shared/Toast';
import { useLegacyOrgIdHashNotice } from '@/hooks/useLegacyOrgIdHashNotice';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import AccessDenied from '../shared/AccessDenied';
import { PageHeader } from '../shared/PageHeader';
import { ActionMenu } from '../shared/ActionMenu';
import { useStableT } from '@/lib/i18n/useStableT';
import HashLink from '@/components/shared/HashLink';

interface ContractTotals extends BillingTotalsBase {
  activeCount: number;
  excludedCount: number;
  monthlyRecurring: CurrencyAmount[];
}

interface Organization {
  id: string;
  name: string;
}

const QUICK_STATUSES: readonly ContractStatus[] = ['draft', 'active', 'paused'];

/**
 * What GET /contracts is asked for, apart from the page. Every choice runs on
 * the server, over every contract. Only the locked organization is named: the
 * header's switcher owns every other scope (fetchWithAuth adds it).
 */
interface ContractQuery { orgId?: string; status?: ContractStatus; search?: string; sort?: 'name' | 'org' | 'status' | 'estimate' | 'start'; dir?: 'asc' | 'desc' }
const readContracts = (request: CursorRequest<ContractQuery>) => listContracts(request);

const NONE: readonly string[] = [];
const getRowId = (contract: ContractSummary) => contract.id;
const sortAllowed = (key: string) => CONTRACT_SORTS.includes(key);
const filterPart = (part: string) => (part === 'search' ? 'contracts-search' : undefined);

/** Tells the page which contracts are ticked: what Delete says depends on how many of them are drafts. */
function TickedRows({ ids, onChange }: { ids: readonly string[]; onChange(ids: readonly string[]): void }) {
  const key = ids.join();
  useEffect(() => { onChange(key ? key.split(',') : []); }, [key, onChange]);
  return null;
}

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  /** When set (e.g. embedded in the org Contracts tab), the list is locked to
   *  this org: the org filter is hidden and the "New contract" CTA pre-selects
   *  it. Its filters are kept under their own names in the address, beside the
   *  host page's tab. */
  lockedOrgId?: string;
  /** Its name, where the host knows it: then the organizations are not read. */
  lockedOrgName?: string;
}

export function ContractsList({ lockedOrgId, lockedOrgName }: Props = {}) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const [readOrgs, setOrgs] = useState<Organization[]>([]);
  const [orgsSettled, setOrgsSettled] = useState(false);
  // The host that knows its organization spares the read of them all.
  const orgNamed = Boolean(lockedOrgId && lockedOrgName);
  const orgs = useMemo(() => (lockedOrgId && lockedOrgName ? [{ id: lockedOrgId, name: lockedOrgName }] : readOrgs), [lockedOrgId, lockedOrgName, readOrgs]);
  // Surface (and strip) a leftover `#orgId=` from a pre-header-scoping bookmark
  // — but NOT in the locked embed, where `#orgId=` is the host's own pin.
  useLegacyOrgIdHashNotice(t('common:layout.org.legacyFilterNotice'), !lockedOrgId);
  const scope = useListScope(lockedOrgId);

  const hashPrefix = lockedOrgId ? 'contracts' : undefined;
  const legacyKeys = useMemo(() => ({ [hashPrefix ? `${hashPrefix}.status` : 'status']: legacyStatus(CONTRACT_STATUSES) }), [hashPrefix]);
  const supports = useMemo(() => oneStatusOnly(CONTRACT_STATUSES, t('billingUi.listFilter.oneStatus')), [t]);
  const filterState = useBillingListFilter({ hashPrefix, legacyKeys, supports });

  const pages = useCursorPages<ContractSummary, ContractQuery>(readContracts, scope);
  const toServerQuery = useCallback(({ filter, search, sort, page, pageSize }: ListQueryState): PagedQuery<ContractQuery> => ({
    params: {
      orgId: lockedOrgId,
      status: statusOf(filter) as ContractStatus | undefined,
      search: search.trim().slice(0, SEARCH_MAX_LENGTH) || undefined,
      sort: sort?.key as ContractQuery['sort'],
      dir: sort?.dir,
    },
    page,
    pageSize,
  }), [lockedOrgId]);

  // A 403 is a permission denial, not a load failure: the page then shows only that.
  const [forbidden, setForbidden] = useState(false);
  const { totals, failed: totalsFailed, loading: totalsLoading, reload: reloadTotals } = useBillingTotals<ContractTotals>('contracts', lockedOrgId, scope);
  const [refreshToken, setRefreshToken] = useState(0);
  // After a change: the rows and the totals above them.
  const refresh = useCallback(() => {
    pages.forget();
    setRefreshToken((n) => n + 1);
    reloadTotals();
  }, [pages, reloadTotals]);

  const { asked, ask, close, settled, untick } = useAskedRows<'cancel' | 'delete', ContractSummary>(scope, pages.rowsOf);
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const bulkRunning = useRef(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const orgName = useCallback(
    (id: string) => organizationName(orgs, id, orgsSettled),
    [orgs, orgsSettled],
  );

  const loadOrgs = useCallback(async () => {
    try {
      setOrgs(await fetchAllOrganizationsFrom<Organization>('/orgs/organizations'));
    } catch (err) {
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      const messageNow = () => stableT('contracts.contractsList.errors.loadOrganizations');
      showToast({ type: 'error', message: messageNow(), messageNow });
    }
    setOrgsSettled(true);
  }, [stableT]);

  useEffect(() => { if (!orgNamed) void loadOrgs(); }, [loadOrgs, orgNamed]);

  const newContractHref = lockedOrgId ? `/contracts/new#orgId=${lockedOrgId}` : '/contracts/new';

  // Only DRAFT contracts can be bulk-deleted, so the action is offered only when
  // the selection actually contains one — otherwise it's a confusing no-op.
  const draftsIn = (rows: readonly ContractSummary[]) => rows.filter((c) => c.status === 'draft').length;
  const tickedDrafts = draftsIn(pages.rowsOf(ticked));
  const askedDrafts = draftsIn(asked?.rows ?? []);

  // ---- monthly recurring: the server's totals of the whole book -----------
  const monthlyRecurring = useMemo(() => amountsByCode(totals?.monthlyRecurring), [totals]);

  const runBulkContracts = useCallback(
    async (path: string, verb: string, ids: string[]) => {
      if (ids.length === 0 || bulkRunning.current) return;
      bulkRunning.current = true;
      setBulkBusy(true);
      try {
        const result = await runAction<{ data: { succeeded: number; skipped: number; failed: number; skippedReasons?: Record<string, number> } }>({
          request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify({ ids }) }),
          errorFallback: t('contracts.contractsList.toast.bulkFailed', { verb }),
          onUnauthorized: UNAUTHORIZED,
        });
        const { succeeded, skipped, failed } = result.data;
        showToast(
          skipped + failed > 0
            ? {
                type: 'warning',
                message: t('contracts.contractsList.toast.bulkPartial', {
                  succeeded,
                  verb,
                  skipped,
                  failedText: failed ? t('contracts.contractsList.toast.failedSuffix', { failed }) : '',
                }),
              }
            : { type: 'success', message: t('contracts.contractsList.toast.bulkSuccess', { succeeded, verb }) }
        );
        untick(ids);
        refresh();
      } catch (err) {
        handleActionError(err, t('contracts.contractsList.toast.bulkFailed', { verb }));
      } finally {
        bulkRunning.current = false;
        setBulkBusy(false);
      }
    },
    [untick, refresh, t],
  );

  // Spec §6: the currency-mismatch report stops being a tab and becomes a banner
  // here. The report endpoint is cursor-paged with no total, so the banner asks
  // for one page and says "50+" when there is a next cursor rather than
  // inventing a number. A failed probe renders nothing — this is an affordance,
  // not data. Skipped inside the org-record embed, where `#tab=…` means nothing.
  const [mismatches, setMismatches] = useState<{ count: number; more: boolean } | null>(null);
  useEffect(() => {
    if (lockedOrgId) return;
    let cancelled = false;
    // try/catch around the whole body: a synchronously-throwing (or stubbed)
    // client must not produce an unhandled rejection from a decorative probe.
    void (async () => {
      try {
        const res = await listContractCurrencyMismatches({ limit: 50 });
        if (!res?.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: ContractCurrencyMismatchReport } | null;
        // `items` is optional-chained too: a partial payload must not throw.
        const items = body?.data?.items;
        if (!cancelled && items?.length) {
          setMismatches({ count: items.length, more: body?.data?.nextCursor != null });
        }
      } catch {
        // no banner; this is an affordance, not data
      }
    })();
    return () => { cancelled = true; };
  }, [lockedOrgId]);

  const columns = useMemo(() => contractColumns(t, orgName, !lockedOrgId), [t, orgName, lockedOrgId]);
  const fields = useMemo(() => contractFilterFields(t), [t]);
  const quickFilters = useMemo(() => statusChips(QUICK_STATUSES, (status) => contractStatusLabel(t, status)), [t]);

  // Every ticked contract is sent: the server decides which ones it can act on, and the answer counts the others.
  const bulkAction = (kind: 'cancel' | 'delete', label: string): ObjectAction<ContractSummary, PagedQuery<ContractQuery>> => ({
    id: kind,
    label,
    appliesTo: () => true,
    maxTargets: BULK_ID_LIMIT,
    overCapReason: t('contracts.contractsList.toast.bulkLimit', { limit: BULK_ID_LIMIT }),
    blockedReason: bulkBusy ? t('invoicesPage.dialog.working') : undefined,
    confirm: 'destructive',
    surfaces: ['bulk'],
    run: async (targets) => { if (targets.mode === 'ids') ask(kind, targets.ids); },
  });
  const actions = [
    ...(can('contracts', 'manage') ? [bulkAction('cancel', t('contracts.contractsList.cancelConfirm.confirm'))] : []),
    ...(can('contracts', 'write') && tickedDrafts > 0 ? [bulkAction('delete', t('contracts.contractsList.bulk.deleteDrafts', { count: tickedDrafts }))] : []),
  ];
  // What the open question is about: each contract by its name and customer, with its state.
  const askedRecords = asked && (
    <AskedRecords
      testId="contracts-bulk-review"
      records={asked.rows.map((contract) => ({ id: contract.id, name: contract.name, org: orgName(contract.orgId), detail: contractStatusLabel(t, contract.status) }))}
    />
  );

  const headerActions = (
    <>
      {can('contracts', 'write') && (
        <a
          href={newContractHref}
          data-testid="new-contract-btn"
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('contracts.contractsList.newContract')}
        </a>
      )}
      {/* Inside an organization's record the host owns the hash that opens the report. */}
      {!lockedOrgId && (
        <ActionMenu
          label={t('common:recordPage.moreActions')}
          testId="contracts-menu"
          items={[{
            id: 'currency-mismatches',
            label: t('contracts.currencyMismatches.title'),
            testId: 'contracts-menu-currency-mismatches',
            onSelect: () => { window.location.hash = 'tab=currency-mismatches'; },
          }]}
        />
      )}
    </>
  );

  return (
    <div className="space-y-6" data-testid="contracts-page">
      {!forbidden && (lockedOrgId ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{t('contracts.contractsList.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('contracts.contractsList.description')}</p>
          </div>
          <div className="flex items-center gap-2">{headerActions}</div>
        </div>
      ) : (
        <PageHeader title={t('contracts.contractsList.title')} description={t('contracts.contractsList.description')} actions={headerActions} headingTestId="contracts-heading" />
      ))}

      {!forbidden && mismatches && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
             data-testid="contracts-currency-mismatch-banner">
          <span>
            {mismatches.more
              ? t('contracts.contractsList.currencyBanner.countPlus', { count: mismatches.count })
              : t('contracts.contractsList.currencyBanner.count', { count: mismatches.count })}
          </span>
          {/* A plain hash link is enough: ContractsTabs' useHashState already
              subscribes to hashchange, so this swaps the view with no navigation. */}
          <HashLink hash="tab=currency-mismatches" data-testid="contracts-currency-mismatch-open"
             className="font-medium text-primary hover:underline">
            {t('contracts.contractsList.currencyBanner.review')}
          </HashLink>
        </div>
      )}

      {/* Estimated monthly recurring */}
      {!forbidden && (
      <StateRegion label={t('contracts.contractsList.stats.estimatedMonthlyRecurring')} className="empty:hidden">
      {totals !== null && totals.totalCount > 0 && (
        <StatCard
          label={t('contracts.contractsList.stats.estimatedMonthlyRecurring')}
          value={(
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span>{formatByCurrency(monthlyRecurring, totals.fallbackCurrencyCode)}</span>
              {totals.excludedCount > 0 && (
                <span className="text-xs font-normal text-muted-foreground" data-testid="contracts-summary-excluded">
                  {t('contracts.list.estimateExcluded', { count: totals.excludedCount })}
                </span>
              )}
            </span>
          )}
          hint={t('contracts.contractsList.stats.activeContractCount', { count: totals.activeCount })}
          detail={<ApproximateMoneyLine byCurrency={monthlyRecurring} testId="contracts-mrr-approx" />}
          className="inline-flex flex-col"
          testId="contracts-mrr-strip"
        />
      )}
      {totalsFailed && (
        <TotalsUnavailableCard label={t('contracts.contractsList.stats.estimatedMonthlyRecurring')} loading={totalsLoading} onRetry={reloadTotals} testIdPrefix="contracts" />
      )}
      </StateRegion>
      )}

      <ObjectList<ContractSummary, PagedQuery<ContractQuery>>
        listId="billing.contracts"
        hashPrefix={hashPrefix}
        label={t('contracts.contractsList.title')}
        object={t('billingUi.listObject.contracts')}
        columns={columns}
        defaultColumns={CONTRACT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load: pages.load, supports }}
        sourceKey={lockedOrgId}
        filterState={filterState}
        refreshToken={refreshToken}
        settledRows={settled}
        sortAllowed={sortAllowed}
        getRowId={getRowId}
        getRowLabel={(contract) => contract.name}
        openRowOnEnter
        allMatching={false}
        actions={actions}
        bulkBarInList={!!lockedOrgId}
        onForbiddenChange={setForbidden}
        toolbar={(api) => (
          <>
            <TickedRows ids={api.selection.mode === 'ids' ? api.selection.rowIds : NONE} onChange={setTicked} />
            <FilterBar
              state={api}
              fields={fields}
              quickFilters={quickFilters}
              supports={supports}
              advanced={false}
              search={{ scope: t('contracts.contractsList.filters.searchPlaceholder'), wait: false, maxLength: SEARCH_MAX_LENGTH }}
              testId="contracts-filter"
              testIds={filterPart}
            />
          </>
        )}
        states={{
          forbidden: <AccessDenied message={t('contracts.contractsList.accessDenied')} />,
          empty: (
            <EmptyState
              title={t('contracts.contractsList.empty.title')}
              description={t('contracts.contractsList.empty.description')}
              testId="contracts-empty"
              action={can('contracts', 'write') ? (
                <a
                  href={newContractHref}
                  data-testid="contracts-empty-cta"
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                >
                  {t('contracts.contractsList.empty.createFirst')}
                </a>
              ) : undefined}
            />
          ),
        }}
        testId="contracts"
      />

      <ConfirmDialog
        open={asked?.kind === 'cancel'}
        onClose={close}
        onConfirm={() => { close(); void runBulkContracts('/contracts/bulk-cancel', t('contracts.contractsList.toast.cancelledVerb'), asked?.ids ?? []); }}
        title={t('contracts.contractsList.cancelConfirm.title')}
        message={t('contracts.contractsList.cancelConfirm.message', { count: asked?.ids.length ?? 0 })}
        confirmLabel={t('contracts.contractsList.cancelConfirm.confirm')}
        confirmTestId="contracts-bulk-cancel-confirm"
      >
        {askedRecords}
      </ConfirmDialog>

      <ConfirmDialog
        open={asked?.kind === 'delete'}
        onClose={close}
        onConfirm={() => { close(); void runBulkContracts('/contracts/bulk-delete', t('contracts.contractsList.toast.deletedVerb'), asked?.ids ?? []); }}
        title={t('contracts.contractsList.deleteConfirm.title')}
        message={t('contracts.contractsList.deleteConfirm.message', {
          count: askedDrafts,
          untouched: asked && asked.ids.length > askedDrafts ? t('contracts.contractsList.deleteConfirm.untouchedSuffix') : '',
        })}
        confirmLabel={t('contracts.contractsList.deleteConfirm.confirm')}
        confirmTestId="contracts-bulk-delete-confirm"
      >
        {askedRecords}
      </ConfirmDialog>
    </div>
  );
}

export default ContractsList;
