import '@/lib/i18n';
import { useRef, useState } from 'react';
import { Download, ScrollText } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { csvRow } from '@/lib/csvExport';
import {
  type ElevationFlowType,
  type ElevationRequest,
  type ElevationStatus,
  FLOW_KEYS,
  STATUS_KEYS,
  decisionAttribution,
} from './types';
import { plainRequestTarget, requestTarget } from './requestTarget';
import {
  EmptyState,
  ErrorAlert,
  FlowCell,
  Pager,
  RequestDevice,
  RiskTierBadge,
  RowCard,
  RowCards,
  StatusBadge,
  btnGhostClass,
  selectClass,
  tableClass,
  tbodyClass,
  tdClass,
  tdDeviceClass,
  tdUserClass,
  thClass,
  theadClass,
  theadRowClass,
  rowClass,
  useSeveralOrganizations,
} from './ui';
import { DEFAULT_AUDIT_FILTERS, parseAuditHash, readDay, writeAuditHash, type AuditFilters } from './requestsHash';
import { useHashState } from '@/lib/useHashState';
import { pushUrl, replaceUrl } from '@/lib/replaceUrl';
import ReadFailed from '../shared/ReadFailed';
import { CardField, ResponsiveTable } from '../shared/ResponsiveTable';
import { NoMatchState, ReadRegion } from '../shared/states';
import { useElevationRequests, type OnRead } from './useLiveRead';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { endOfLocalDayIso, localDateInputValue } from '../../lib/localDate';
import { formatNumber } from '../../lib/utils';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';
import { useFirstPageOfNextOrg } from './useFirstPageOfNextOrg';

const STATUS_OPTIONS: Array<ElevationStatus | ''> = [
  '',
  'pending',
  'approved',
  'auto_approved',
  'actuating',
  'denied',
  'expired',
  'revoked',
  'withdrawn',
];
const FLOW_OPTIONS: Array<ElevationFlowType | ''> = ['', 'uac_intercept', 'tech_jit_admin', 'ai_tool_action'];

/** Hard cap on rows fetched for CSV export (10 pages of 100). */
const EXPORT_MAX_ROWS = 1000;

/**
 * Neutralize spreadsheet-formula injection then RFC-4180-quote an audit cell.
 * `organizations` gives the names of those the person can see; an entry carries only the id.
 */
export function buildAuditCsv(rows: ElevationRequest[], organizations: readonly { id: string; name: string }[] = []): string {
  const organizationNames = new Map(organizations.map((org) => [org.id, org.name]));
  const header = [
    'id',
    'requestedAt',
    'status',
    'flowType',
    'device',
    'site',
    'user',
    'target',
    'signer',
    'hash',
    'toolName',
    'riskTier',
    'reason',
    'denialReason',
    'revokedReason',
    'approvedBy',
    'deniedBy',
    'revokedBy',
    'approvedAt',
    'expiresAt',
    'decisionSource',
    'matchedPolicyName',
    'pamRuleName',
    // #8971: cause of a device-side withdraw (appended, so existing column
    // positions are unchanged for consumers of earlier exports).
    'withdrawnAt',
    'withdrawnReason',
    // #14760: the name the console shows ('device' stays the hostname).
    'deviceName',
    // Whose the entry is: the file travels without the page. New columns go after it.
    'Organization',
  ];
  const lines = [csvRow(header)];
  for (const r of rows) {
    lines.push(
      csvRow([
        r.id,
        r.requestedAt,
        r.status,
        r.flowType,
        r.deviceHostname ?? r.deviceId,
        r.siteName ?? '',
        r.subjectUsername,
        plainRequestTarget(r),
        r.targetExecutableSigner ?? '',
        r.targetExecutableHash ?? '',
        r.toolName ?? '',
        r.riskTier ?? '',
        r.reason ?? '',
        r.denialReason ?? '',
        r.revokedReason ?? '',
        // Prefer the joined display name; fall back to the full user id
        // (audit-grade — no truncation in exports).
        r.approvedByName ?? r.approvedByUserId ?? '',
        r.deniedByName ?? r.deniedByUserId ?? '',
        r.revokedByName ?? r.revokedByUserId ?? '',
        r.approvedAt ?? '',
        r.expiresAt ?? '',
        r.decisionSource ?? '',
        r.matchedPolicyName ?? '',
        r.pamRuleName ?? '',
        r.withdrawnAt ?? '',
        r.withdrawnReason ?? '',
        deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId),
        organizationNames.get(r.orgId) ?? '',
      ]),
    );
  }
  return lines.join('\n');
}

export default function PamAuditTab({ liveTick, onRead }: { liveTick: number; onRead?: OnRead }) {
  const { t } = useTranslation('security');
  const showOrg = useSeveralOrganizations();
  const [chosen, setChosen] = useHashState<AuditFilters>(DEFAULT_AUDIT_FILTERS, parseAuditHash);
  const { status, flowType, from, to, page } = chosen;
  const latest = useRef(chosen);
  latest.current = chosen;
  /** Another filter starts at its first page, and Back leads to the former one. */
  const change = (next: Partial<AuditFilters>, inPlace = false) => {
    const all = { ...latest.current, page: 1, ...next };
    latest.current = all;
    setChosen(all);
    const held = parseAuditHash(window.location.hash);
    // While a year is typed the address keeps the last date that was one.
    const day = (key: 'from' | 'to') => (all[key] && !readDay(all[key]) ? held[key] : all[key]);
    const hash = writeAuditHash(window.location.hash, { ...all, from: day('from'), to: day('to') });
    if (hash === window.location.hash) return;
    // A date is one step, however often it changes while it is typed.
    const [key] = Object.keys(next);
    const typing = (key === 'from' || key === 'to') && held[key] !== '' && all[key] !== '';
    (inPlace || typing ? replaceUrl : pushUrl)(`${window.location.pathname}${window.location.search}${hash}`);
  };
  const goToPage = (next: number) => change({ page: next }, true);
  useFirstPageOfNextOrg((hash) => parseAuditHash(hash).page, () => goToPage(1));
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const filters = new URLSearchParams();
  if (status) filters.set('status', status);
  if (flowType) filters.set('flowType', flowType);
  // Whole days where the user is. A bare `new Date('YYYY-MM-DD')` is midnight
  // UTC, which left the chosen "To" day out.
  // A date still being typed can be one that no calendar has.
  const fromStart = from ? new Date(`${from}T00:00:00`) : null;
  if (fromStart && !Number.isNaN(fromStart.getTime())) filters.set('from', fromStart.toISOString());
  const toEnd = to ? endOfLocalDayIso(to) : null;
  if (toEnd) filters.set('to', toEnd);
  const query = filters.toString();
  const { read, totalPages } = useElevationRequests(query, page, goToPage, liveTick, onRead);
  const matching = read.data?.pagination.total ?? 0;
  const clearFilters = () => change(DEFAULT_AUDIT_FILTERS);

  const exportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const all: ElevationRequest[] = [];
      let exportPage = 1;
      let total = 0;
      for (;;) {
        const res = await fetchWithAuth(
          `/pam/elevation-requests?${query}${query ? '&' : ''}page=${exportPage}&limit=100`,
        );
        if (!res.ok) {
          throw new Error(
            t('pamPamAuditTab.errors.exportWithStatus', {
              defaultValue: 'Export failed (HTTP {{status}})',
              status: res.status,
            }),
          );
        }
        const body = await res.json();
        const batch = (body.requests ?? []) as ElevationRequest[];
        all.push(...batch);
        total = Number(body.pagination?.total ?? all.length);
        if (batch.length === 0 || all.length >= Math.min(total, EXPORT_MAX_ROWS)) break;
        exportPage += 1;
      }
      const exported = all.slice(0, EXPORT_MAX_ROWS);
      const isPartial = exported.length < total;
      const csv = buildAuditCsv(exported, useOrgStore.getState().organizations);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      // The file travels without this page, so its name says that it is a part.
      link.download = `pam-audit-${localDateInputValue()}${isPartial ? `-newest-${exported.length}` : ''}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      if (isPartial) {
        showToast({
          type: 'warning',
          message: t('pamPamAuditTab.export.partial', {
            exported: formatNumber(exported.length),
            total: formatNumber(total),
          }),
        });
      }
    } catch (err) {
      setExportError(
        err instanceof Error
          ? err.message
          : t('pamPamAuditTab.errors.export', { defaultValue: 'Export failed' }),
      );
    } finally {
      setExporting(false);
    }
  };

  // In the table and in a card the same parts have test ids of their own.
  const target = (r: ElevationRequest, testId: string) => (
    <div className="flex items-center gap-1.5 max-sm:justify-end">
      <span className="truncate" title={requestTarget(t, r)}>
        {requestTarget(t, r)}
      </span>
      {r.flowType === 'ai_tool_action' && r.riskTier != null && (
        <RiskTierBadge
          tier={r.riskTier}
          testId={`${testId}-risk-tier-${r.id}`}
          title={t('pamPamAuditTab.table.riskTierTitle', {
            defaultValue: 'Risk tier {{tier}}',
            tier: r.riskTier,
          })}
        />
      )}
    </div>
  );
  const state = (r: ElevationRequest, testId: string) => {
    const attribution = decisionAttribution(t, r);
    return (
      <>
        <StatusBadge status={r.status} />
        {attribution && (
          <div
            className="mt-0.5 max-w-[180px] truncate text-xs text-muted-foreground"
            data-testid={`${testId}-decided-by-${r.id}`}
            title={attribution}
          >
            {attribution}
          </div>
        )}
      </>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="font-medium text-muted-foreground">
            {t('pamPamAuditTab.filters.status', { defaultValue: 'Status' })}
          </span>
          <select
            value={status}
            onChange={(e) => change({ status: e.target.value as ElevationStatus | '' })}
            data-testid="pam-audit-filter-status"
            className={selectClass}
          >
            {STATUS_OPTIONS.map((s) => (
              <option key={s || 'all'} value={s}>
                {s ? t(/* i18n-dynamic */ STATUS_KEYS[s]) : t('pamPamAuditTab.filters.allStatuses', { defaultValue: 'All statuses' })}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <span className="font-medium text-muted-foreground">
            {t('pamPamAuditTab.filters.flow', { defaultValue: 'Flow' })}
          </span>
          <select
            value={flowType}
            onChange={(e) => change({ flowType: e.target.value as ElevationFlowType | '' })}
            data-testid="pam-audit-filter-flow"
            className={selectClass}
          >
            {FLOW_OPTIONS.map((f) => (
              <option key={f || 'all'} value={f}>
                {f ? t(/* i18n-dynamic */ FLOW_KEYS[f]) : t('pamPamAuditTab.filters.allFlows', { defaultValue: 'All flows' })}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <span className="font-medium text-muted-foreground">
            {t('pamPamAuditTab.filters.from', { defaultValue: 'From' })}
          </span>
          <input
            type="date"
            value={from}
            onChange={(e) => change({ from: e.target.value })}
            data-testid="pam-audit-filter-from"
            className={selectClass}
          />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <span className="font-medium text-muted-foreground">
            {t('pamPamAuditTab.filters.to', { defaultValue: 'To' })}
          </span>
          <input
            type="date"
            value={to}
            onChange={(e) => change({ to: e.target.value })}
            data-testid="pam-audit-filter-to"
            className={selectClass}
          />
        </label>
        <button
          type="button"
          onClick={() => void exportCsv()}
          disabled={exporting || matching === 0}
          data-testid="pam-audit-export-btn"
          className={`ml-auto ${btnGhostClass}`}
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          {exporting
            ? t('pamPamAuditTab.actions.exporting', { defaultValue: 'Exporting…' })
            : t('pamPamAuditTab.actions.exportCsv', { defaultValue: 'Export CSV' })}
        </button>
      </div>

      {matching > EXPORT_MAX_ROWS && (
        <p className="text-right text-xs text-muted-foreground" data-testid="pam-audit-export-limit">
          {t('pamPamAuditTab.export.limit', {
            limit: formatNumber(EXPORT_MAX_ROWS),
            total: formatNumber(matching),
          })}
        </p>
      )}

      {exportError && <ErrorAlert>{exportError}</ErrorAlert>}

      <ReadRegion
        read={read}
        label={t('pamPamPage.tabs.audit')}
        errorTitle={t('pamPamAuditTab.errors.load')}
        layout="rows"
        testId="pam-audit"
      >
        {({ requests: rows }) => (
      <div className="space-y-4">
      {read.stale && (
        <ReadFailed
          variant="warning"
          message={t('pamPamAuditTab.errors.load')}
          onRetry={read.reload}
          retrying={read.loading}
          testId="pam-audit-stale"
          retryTestId="pam-audit-stale-retry"
        />
      )}

      {rows.length === 0 && query ? (
        <NoMatchState object={t('common:stateParts.objects.events')} onClearFilters={clearFilters} testId="pam-audit-no-match" />
      ) : rows.length === 0 ? (
        <EmptyState icon={ScrollText} title={t('pamPamRequestsTab.empty.title')} testId="pam-audit-none" />
      ) : (
        <ResponsiveTable
          table={(
          <table className={tableClass}>
            <thead className={theadClass}>
              <tr className={theadRowClass}>
                <th className={thClass}>{t('pamPamAuditTab.table.requested', { defaultValue: 'Requested' })}</th>
                <th className={thClass}>{t('pamPamAuditTab.table.device', { defaultValue: 'Device' })}</th>
                <th className={thClass}>{t('pamPamAuditTab.table.user', { defaultValue: 'User' })}</th>
                <th className={thClass}>{t('pamPamAuditTab.table.target', { defaultValue: 'Target' })}</th>
                <th className={thClass}>{t('pamPamAuditTab.table.status', { defaultValue: 'Status' })}</th>
                <th className={thClass}>{t('pamPamAuditTab.table.flow', { defaultValue: 'Flow' })}</th>
              </tr>
            </thead>
            <tbody className={tbodyClass}>
              {rows.map((r) => (
                <tr key={r.id} className={rowClass} data-testid={`pam-audit-row-${r.id}`}>
                  <td className={`${tdClass} min-w-28 tabular-nums text-muted-foreground`}>
                    {formatDateTime(r.requestedAt)}
                  </td>
                  <td className={tdDeviceClass}>
                    <RequestDevice request={r} showOrg={showOrg} />
                  </td>
                  <td className={tdUserClass}>{r.subjectUsername}</td>
                  <td className={`${tdClass} max-w-[160px] 2xl:max-w-[280px]`}>
                    {target(r, 'pam-audit')}
                  </td>
                  <td className={tdClass}>
                    {state(r, 'pam-audit')}
                  </td>
                  <td className={`${tdClass} whitespace-nowrap`}>
                    <FlowCell flowType={r.flowType} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          )}
          cards={(
            <RowCards>
              {rows.map((r) => (
                <RowCard key={r.id} id={r.id} testId={`pam-audit-card-${r.id}`} title={<RequestDevice request={r} showOrg={showOrg} />}>
                  <CardField label={t('pamPamAuditTab.table.user')}>{r.subjectUsername}</CardField>
                  <CardField label={t('pamPamAuditTab.table.target')}>{target(r, 'pam-card-audit')}</CardField>
                  <CardField label={t('pamPamAuditTab.table.requested')}>{formatDateTime(r.requestedAt)}</CardField>
                  <CardField label={t('pamPamAuditTab.table.status')}>{state(r, 'pam-card-audit')}</CardField>
                  <CardField label={t('pamPamAuditTab.table.flow')}><FlowCell flowType={r.flowType} /></CardField>
                </RowCard>
              ))}
            </RowCards>
          )}
        />
      )}
      </div>
        )}
      </ReadRegion>

      <Pager
        page={page}
        totalPages={totalPages}
        onPrev={() => goToPage(page - 1)}
        onNext={() => goToPage(page + 1)}
        prevLabel={t('pamPamAuditTab.pagination.previous', { defaultValue: 'Previous' })}
        nextLabel={t('common:actions.next', { defaultValue: 'Next' })}
        pageLabel={t('pamPamAuditTab.pagination.pageOf', {
          defaultValue: 'Page {{page}} of {{totalPages}}',
          page,
          totalPages,
        })}
      />
    </div>
  );
}
