import '@/lib/i18n';
import { useState, useEffect, useMemo } from 'react';
import { Search, ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '@/lib/runAction';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import {
  DETECTION_CLASSES,
  RISK_LEVELS,
  FINDING_STATUSES,
  RISK_COLORS,
  DATA_TYPE_COLORS,
  STATUS_COLORS,
} from './constants';
import { FilterSelect } from '../shared/FilterSelect';
import { RowDevice } from '../security/RowDevice';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { useDeviceFacts } from '../incidents/useDeviceNames';
import { useDeviceConnect } from '../remote/useDeviceConnect';
import { readChoice, readId, useHashParams } from '@/lib/useHashParams';
import { MissingValue, ReadRegion, readBody, useRead } from '../shared/states';
import FindingsEmpty from './FindingsEmpty';
import RemediationModal from './RemediationModal';
import { SENSITIVE_TABS, shortScanId, useMayRunActions } from './sensitiveDataView';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatPercent } from '@/lib/i18n/format';
import { rowsIn } from '../security/readListBody';
import { useListPaging } from '../security/useListPaging';

type Finding = {
  id: string;
  orgId?: string;
  deviceId: string;
  deviceName: string;
  filePath: string;
  dataType: string;
  patternId: string;
  risk: string;
  confidence: number;
  status: string;
  lastSeenAt: string | null;
  createdAt: string | null;
};

type Pagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};

const PAGE_SIZE = 25;
const DATA_TYPES = DETECTION_CLASSES.map((c) => c.value);
const NO_FINDINGS: Finding[] = [];

interface FindingsPage { rows: Finding[]; pagination: Pagination }

export default function FindingsTab() {
  const { t } = useTranslation('security');
  const { riskLabel, findingStatusLabel, dataTypeLabel } = useSensitiveDataLabels();
  // Why the last change was refused; a failed read is said in the list's place.
  const [error, setError] = useState<string>();

  const showOrg = useShowRowOrganization();
  const connect = useDeviceConnect();
  const { mayRun, refused } = useMayRunActions();

  // The filters are in the address: `#findings&risk=critical&scan=<id>`. The search is not
  // one of them: it looks only through the page on screen.
  const [params, setParams] = useHashParams(SENSITIVE_TABS);
  const dataType = readChoice(params, 'type', DATA_TYPES) ?? '';
  const risk = readChoice(params, 'risk', RISK_LEVELS) ?? '';
  const status = readChoice(params, 'status', FINDING_STATUSES) ?? '';
  const scanId = readId(params, 'scan') ?? '';
  const [search, setSearch] = useState('');

  // Remediation
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showRemediation, setShowRemediation] = useState(false);

  const filters = new URLSearchParams();
  if (dataType) filters.set('dataType', dataType);
  if (risk) filters.set('risk', risk);
  if (status) filters.set('status', status);
  if (scanId) filters.set('scanId', scanId);
  const filterKey = filters.toString();
  // Another filter is another list, and it starts at page 1.
  const [pageOf, setPageOf] = useState({ filterKey, page: 1 });
  const page = pageOf.filterKey === filterKey ? pageOf.page : 1;
  // The former filter's page is forgotten, so coming back to that filter starts at page 1 as well.
  if (pageOf.filterKey !== filterKey) setPageOf({ filterKey, page: 1 });
  const goToPage = (next: number) => setPageOf({ filterKey, page: next });
  const listUrl = `/sensitive-data/report?${new URLSearchParams([['page', String(page)], ['limit', String(PAGE_SIZE)], ...filters])}`;
  const answer = useRead<FindingsPage>(
    params && listUrl,
    async (url, signal) => {
      const json = await readBody<{ data?: Finding[]; pagination?: Pagination }>(await fetchWithAuth(url, { signal }));
      return { rows: rowsIn(json.data), pagination: json.pagination ?? { page: 1, limit: PAGE_SIZE, total: 0, totalPages: 1 } };
    },
    { keepOnFailure: (data) => data.rows.length > 0 },
  );
  const { read, totalPages } = useListPaging(answer, {
    listKey: filterKey,
    page,
    goToPage,
    rowsOf: (data: FindingsPage) => data.rows.length,
    pagesOf: (data: FindingsPage) => data.pagination.totalPages,
  });
  const findings = read.data?.rows ?? NO_FINDINGS;
  const pagination = read.data?.pagination ?? null;
  const factsOf = useDeviceFacts(findings.map((f) => f.deviceId), null, read.data, true);

  // Ticks never outlive the list they were set on, nor a finding that has left it.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [listUrl]);
  useEffect(() => {
    setSelectedIds((prev) => {
      const left = findings.filter((f) => prev.has(f.id)).map((f) => f.id);
      return left.length === prev.size ? prev : new Set(left);
    });
  }, [findings]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // The `search` filter is client-side only (dataType/risk/status refetch
  // server-side). Select-all must operate on the visible rows, not the raw
  // page-result, otherwise typing `.npm` and clicking the header checkbox
  // selects findings the user can't see (#809). Memoized so toggle handlers
  // identity-compare cleanly and don't re-run on unrelated state changes.
  const visibleFindings = useMemo(
    () => findings.filter(
      (f) => !search || f.filePath.toLowerCase().includes(search.toLowerCase())
    ),
    [findings, search]
  );

  // Drop the current selection whenever the search term changes. Without
  // this, a user can filter, select, change the filter, and then bulk-remediate
  // items they never saw on screen — quiet footgun the header checkbox
  // alone can't prevent. Behaviour adopted from saracmert@'s #811.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [search]);

  const toggleAll = () => {
    if (visibleFindings.length > 0 && selectedIds.size === visibleFindings.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleFindings.map((f) => f.id)));
    }
  };

  const handleQuickAction = async (findingId: string, action: 'accept_risk' | 'false_positive') => {
    const fallback = t('sensitiveDataFindingsTab.errors.updateFinding', {
      defaultValue: 'Failed to update finding',
    });
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/sensitive-data/remediate', {
            method: 'POST',
            body: JSON.stringify({ findingIds: [findingId], action }),
          }),
        errorFallback: fallback,
        successMessage:
          action === 'accept_risk'
            ? t('sensitiveDataFindingsTab.toasts.riskAccepted', { defaultValue: 'Risk accepted' })
            : t('sensitiveDataFindingsTab.toasts.markedFalsePositive', {
                defaultValue: 'Marked as false positive',
              }),
        onUnauthorized: handleSessionExpired,
      });
      setError(undefined);
      setSelectedIds(new Set());
      read.reload();
    } catch (err) {
      // ActionError already toasted (401 is handled by the auth redirect).
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) handleActionError(err, fallback);
      setError(err instanceof Error ? err.message : fallback);
    }
  };

  // Files that went through lose their tick, or the next removal would queue
  // them a second time; those that failed keep it.
  const handleRemediationComplete = (doneIds: string[]) => {
    const done = new Set(doneIds);
    const left = new Set([...selectedIds].filter((id) => !done.has(id)));
    setShowRemediation(false);
    setSelectedIds(left);
    read.reload();
  };

  if (read.error?.kind === 'forbidden') return <SensitiveDataAccessDenied />;

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <FilterSelect label={t('sensitiveDataFindingsTab.table.type')} value={dataType} onChange={(e) => setParams({ type: e.target.value || null })} className="h-9">
          <option value="">{t('sensitiveDataFindingsTab.filters.allTypes', { defaultValue: 'All Types' })}</option>
          {DETECTION_CLASSES.map((c) => <option key={c.value} value={c.value}>{dataTypeLabel(c.value)}</option>)}
        </FilterSelect>
        <FilterSelect label={t('sensitiveDataFindingsTab.table.risk')} value={risk} onChange={(e) => setParams({ risk: e.target.value || null })} className="h-9">
          <option value="">{t('sensitiveDataFindingsTab.filters.allRisks', { defaultValue: 'All Risks' })}</option>
          {RISK_LEVELS.map((r) => <option key={r} value={r}>{riskLabel(r)}</option>)}
        </FilterSelect>
        <FilterSelect label={t('sensitiveDataFindingsTab.table.status')} value={status} onChange={(e) => setParams({ status: e.target.value || null })} className="h-9">
          <option value="">{t('sensitiveDataFindingsTab.filters.allStatuses', { defaultValue: 'All Statuses' })}</option>
          {FINDING_STATUSES.map((s) => <option key={s} value={s}>{findingStatusLabel(s)}</option>)}
        </FilterSelect>
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('sensitiveDataFindingsTab.filters.searchPage')}
            aria-label={t('sensitiveDataFindingsTab.filters.searchPage')}
            className="h-9 w-72 max-w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        {mayRun && selectedIds.size > 0 && (
          <button
            type="button"
            onClick={() => setShowRemediation(true)}
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('sensitiveDataFindingsTab.actions.remediateSelected', {
              defaultValue: 'Remediate ({{count}})',
              count: selectedIds.size,
            })}
          </button>
        )}
      </div>

      {refused && <p className="text-sm text-muted-foreground">{t('sensitiveDataFindingsTab.mayNotRun')}</p>}

      {scanId && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span className="text-muted-foreground">{t('sensitiveDataFindingsTab.filters.ofScan', { scan: shortScanId(scanId) })}</span>
          <button type="button" onClick={() => setParams({ scan: null })} className="font-medium text-primary hover:underline">
            {t('sensitiveDataFindingsTab.filters.allScans')}
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      {/* Table */}
      <ReadRegion
        read={read}
        label={t('sensitiveDataSensitiveDataPage.tabs.findings')}
        errorTitle={t('sensitiveDataFindingsTab.errors.fetchFindings', { defaultValue: 'Failed to fetch findings' })}
        layout="rows"
        testId="sensitive-findings"
      >
        {() => (findings.length === 0 ? (
          <FindingsEmpty
            filtered={filterKey !== ''}
            onClearFilters={() => {
              setParams({ type: null, risk: null, status: null, scan: null });
              setSearch('');
            }}
          />
        ) : (
      <div className="overflow-x-auto rounded-lg border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {mayRun && (
                <th className="px-4 py-3">
                  <input
                    type="checkbox"
                    checked={visibleFindings.length > 0 && selectedIds.size === visibleFindings.length}
                    onChange={toggleAll}
                    className="rounded border-border"
                  />
                </th>
              )}
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.filePath', { defaultValue: 'File Path' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.type', { defaultValue: 'Type' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.pattern', { defaultValue: 'Pattern' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.risk', { defaultValue: 'Risk' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.confidence', { defaultValue: 'Confidence' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.status', { defaultValue: 'Status' })}</th>
              {showOrg && <th className="px-4 py-3">{t('common:labels.organization')}</th>}
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.device', { defaultValue: 'Device' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.lastSeen')}</th>
              {mayRun && <th className="sticky right-0 bg-muted px-4 py-3 text-right">{t('sensitiveDataFindingsTab.table.actions', { defaultValue: 'Actions' })}</th>}
            </tr>
          </thead>
          <tbody className="divide-y">
            {visibleFindings.length === 0 && (
              <tr>
                <td colSpan={8 + (showOrg ? 1 : 0) + (mayRun ? 2 : 0)} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('sensitiveDataFindingsTab.empty.noSearchMatches', {
                        defaultValue: 'No findings on this page match your search.',
                  })}
                </td>
              </tr>
            )}
            {visibleFindings.map((f) => (
                <tr key={f.id} className="text-sm hover:bg-muted/20">
                  {mayRun && (
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(f.id)}
                        onChange={() => toggleSelect(f.id)}
                        className="rounded border-border"
                      />
                    </td>
                  )}
                  <td className="max-w-[200px] truncate px-4 py-3 font-mono text-xs" title={f.filePath}>
                    {f.filePath}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${DATA_TYPE_COLORS[f.dataType] ?? ''}`}>
                      {dataTypeLabel(f.dataType)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">{f.patternId}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${RISK_COLORS[f.risk] ?? ''}`}>
                      {riskLabel(f.risk)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs">{formatPercent(f.confidence, { maximumFractionDigits: 0 })}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_COLORS[f.status] ?? ''}`}>
                      {findingStatusLabel(f.status)}
                    </span>
                  </td>
                  {showOrg && <td className="px-4 py-3 text-xs"><RowOrganization orgId={f.orgId} /></td>}
                  <td className="px-4 py-3 text-xs">
                    <RowDevice
                      deviceId={f.deviceId}
                      name={f.deviceName || f.deviceId.slice(0, 8)}
                      facts={factsOf(f.deviceId)}
                      onConnect={connect.open}
                    />
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {f.lastSeenAt ? formatDate(f.lastSeenAt) : <MissingValue reason="unknown" />}
                  </td>
                  {mayRun && <td className="sticky right-0 bg-card px-4 py-3">
                    <div className="flex justify-end gap-1">
                      {f.status === 'open' && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleQuickAction(f.id, 'accept_risk')}
                            className="rounded border px-2 py-1 text-xs hover:bg-muted"
                            title={t('sensitiveDataFindingsTab.actions.acceptRiskTitle', {
                              defaultValue: 'Accept Risk',
                            })}
                          >
                            {t('sensitiveDataFindingsTab.actions.accept', { defaultValue: 'Accept' })}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleQuickAction(f.id, 'false_positive')}
                            className="rounded border px-2 py-1 text-xs hover:bg-muted"
                            title={t('sensitiveDataFindingsTab.actions.markFalsePositiveTitle', {
                              defaultValue: 'Mark False Positive',
                            })}
                          >
                            {t('sensitiveDataFindingsTab.actions.fp', { defaultValue: 'FP' })}
                          </button>
                        </>
                      )}
                    </div>
                  </td>}
                </tr>
              ))}
          </tbody>
        </table>
      </div>
        ))}
      </ReadRegion>

      {/* Pagination */}
      {(findings.length > 0 || totalPages > 1) && (
      <div className="flex items-center justify-between text-sm">
        <span className="text-muted-foreground">
          {pagination === null ? null : search
            ? t('sensitiveDataFindingsTab.pagination.showingSearch', {
                defaultValue:
                  'Showing {{visible}} of {{pageCount}} on this page ({{total}} total)',
                visible: visibleFindings.length,
                pageCount: findings.length,
                total: pagination.total,
              })
            : t('sensitiveDataFindingsTab.pagination.showingTotal', {
                defaultValue: 'Showing {{visible}} of {{total}} findings',
                visible: visibleFindings.length,
                total: pagination.total,
              })}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => goToPage(page - 1)}
            aria-label={t('common:actions.previousPage')}
            title={t('common:actions.previousPage')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50 hover:bg-muted"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span>
            {t('sensitiveDataFindingsTab.pagination.pageOf', {
              defaultValue: 'Page {{page}} of {{totalPages}}',
              page,
              totalPages,
            })}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => goToPage(page + 1)}
            aria-label={t('common:actions.nextPage')}
            title={t('common:actions.nextPage')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50 hover:bg-muted"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>
      )}

      {connect.dialog}
      {showRemediation && (
        <RemediationModal
          findingIds={Array.from(selectedIds)}
          findingLabels={Object.fromEntries(findings.map((f) => [f.id, f.filePath]))}
          onClose={() => setShowRemediation(false)}
          onComplete={handleRemediationComplete}
        />
      )}
    </div>
  );
}
