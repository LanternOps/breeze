import '@/lib/i18n';
import { useState, useEffect, useCallback, useMemo } from 'react';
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
import { EntityLink } from '../shared/EntityLink';
import RemediationModal from './RemediationModal';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';
import { formatPercent } from '@/lib/i18n/format';

type Finding = {
  id: string;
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

export default function FindingsTab() {
  const { t } = useTranslation('security');
  const { riskLabel, findingStatusLabel, dataTypeLabel } = useSensitiveDataLabels();
  const [findings, setFindings] = useState<Finding[]>([]);
  const [pagination, setPagination] = useState<Pagination>({ page: 1, limit: 25, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [forbidden, setForbidden] = useState(false);

  // Filters
  const [dataType, setDataType] = useState('');
  const [risk, setRisk] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');

  // Remediation
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showRemediation, setShowRemediation] = useState(false);

  // `keepTicked`: the ticks that outlive the read, where the page still lists the finding.
  const fetchFindings = useCallback(async (page = 1, keepTicked?: ReadonlySet<string>) => {
    try {
      setLoading(true);
      setError(undefined);
      setForbidden(false);
      const params = new URLSearchParams({ page: String(page), limit: String(pagination.limit) });
      if (dataType) params.set('dataType', dataType);
      if (risk) params.set('risk', risk);
      if (status) params.set('status', status);

      const res = await fetchWithAuth(`/sensitive-data/report?${params}`);
      if (res.status === 403) {
        // Stale org selection (#9697): never keep the previous org's rows.
        setFindings([]);
        setSelectedIds(new Set());
        setForbidden(true);
        return;
      }
      if (!res.ok) {
        throw new Error(
          t('sensitiveDataFindingsTab.errors.fetchFindings', {
            defaultValue: 'Failed to fetch findings',
          }),
        );
      }
      const json = await res.json();
      const rows: Finding[] = json.data ?? [];
      setFindings(rows);
      setPagination(json.pagination ?? { page: 1, limit: 25, total: 0, totalPages: 1 });
      setSelectedIds(new Set(rows.map((f) => f.id).filter((id) => keepTicked?.has(id))));
    } catch (err) {
      setFindings([]);
      setSelectedIds(new Set());
      setError(
        err instanceof Error
          ? err.message
          : t('sensitiveDataFindingsTab.errors.generic', { defaultValue: 'An error occurred' }),
      );
    } finally {
      setLoading(false);
    }
  }, [dataType, risk, status, pagination.limit, t]);

  useEffect(() => {
    fetchFindings(1);
  }, [dataType, risk, status]);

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
      await fetchFindings(pagination.page);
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
    fetchFindings(pagination.page, left);
  };

  if (forbidden) return <SensitiveDataAccessDenied />;

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <select value={dataType} onChange={(e) => setDataType(e.target.value)} className="h-9 rounded-md border bg-background px-3 text-sm">
          <option value="">{t('sensitiveDataFindingsTab.filters.allTypes', { defaultValue: 'All Types' })}</option>
          {DETECTION_CLASSES.map((c) => <option key={c.value} value={c.value}>{dataTypeLabel(c.value)}</option>)}
        </select>
        <select value={risk} onChange={(e) => setRisk(e.target.value)} className="h-9 rounded-md border bg-background px-3 text-sm">
          <option value="">{t('sensitiveDataFindingsTab.filters.allRisks', { defaultValue: 'All Risks' })}</option>
          {RISK_LEVELS.map((r) => <option key={r} value={r}>{riskLabel(r)}</option>)}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 rounded-md border bg-background px-3 text-sm">
          <option value="">{t('sensitiveDataFindingsTab.filters.allStatuses', { defaultValue: 'All Statuses' })}</option>
          {FINDING_STATUSES.map((s) => <option key={s} value={s}>{findingStatusLabel(s)}</option>)}
        </select>
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('sensitiveDataFindingsTab.filters.searchPlaceholder', {
              defaultValue: 'Search file paths...',
            })}
            className="h-9 rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        {selectedIds.size > 0 && (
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

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">
                <input
                  type="checkbox"
                  checked={visibleFindings.length > 0 && selectedIds.size === visibleFindings.length}
                  onChange={toggleAll}
                  className="rounded border-border"
                />
              </th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.filePath', { defaultValue: 'File Path' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.type', { defaultValue: 'Type' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.pattern', { defaultValue: 'Pattern' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.risk', { defaultValue: 'Risk' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.confidence', { defaultValue: 'Confidence' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.status', { defaultValue: 'Status' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.device', { defaultValue: 'Device' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataFindingsTab.table.found', { defaultValue: 'Found' })}</th>
              <th className="px-4 py-3 text-right">{t('sensitiveDataFindingsTab.table.actions', { defaultValue: 'Actions' })}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {loading && (
              <tr>
                <td colSpan={10} className="px-4 py-8 text-center">
                  <div className="mx-auto h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
                </td>
              </tr>
            )}
            {!loading && visibleFindings.length === 0 && (
              <tr>
                <td colSpan={10} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {findings.length === 0
                    ? t('sensitiveDataFindingsTab.empty.noFilterMatches', {
                        defaultValue: 'No findings match the current filters.',
                      })
                    : t('sensitiveDataFindingsTab.empty.noSearchMatches', {
                        defaultValue: 'No findings on this page match your search.',
                      })}
                </td>
              </tr>
            )}
            {!loading && visibleFindings.map((f) => (
                <tr key={f.id} className="text-sm hover:bg-muted/20">
                  <td className="px-4 py-3">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(f.id)}
                      onChange={() => toggleSelect(f.id)}
                      className="rounded border-border"
                    />
                  </td>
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
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    <EntityLink kind="device" id={f.deviceId} name={f.deviceName || f.deviceId.slice(0, 8)} tone="muted" />
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {f.lastSeenAt ? new Date(f.lastSeenAt).toLocaleDateString() : '-'}
                  </td>
                  <td className="px-4 py-3">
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
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      <div className="flex items-center justify-between text-sm">
        <span className="text-muted-foreground">
          {search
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
            disabled={pagination.page <= 1}
            onClick={() => fetchFindings(pagination.page - 1)}
            aria-label={t('common:actions.previousPage')}
            title={t('common:actions.previousPage')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50 hover:bg-muted"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span>
            {t('sensitiveDataFindingsTab.pagination.pageOf', {
              defaultValue: 'Page {{page}} of {{totalPages}}',
              page: pagination.page,
              totalPages: pagination.totalPages,
            })}
          </span>
          <button
            type="button"
            disabled={pagination.page >= pagination.totalPages}
            onClick={() => fetchFindings(pagination.page + 1)}
            aria-label={t('common:actions.nextPage')}
            title={t('common:actions.nextPage')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50 hover:bg-muted"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>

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
