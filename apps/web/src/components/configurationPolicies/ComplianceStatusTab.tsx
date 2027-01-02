import type { JSX, ReactNode } from 'react';
import { ClipboardCheck, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { ListPageSize } from '@breeze/shared';
import { orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { hasProbeLimitNotCollected } from '@/lib/complianceProbeLimit';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useListUrlState } from '@/lib/useListUrlState';
import { cn } from '@/lib/utils';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { deviceRowChanged } from './deviceRowChanged';
import { DeviceMenuOnDemand } from '../devices/DeviceMenu';
import { DeviceCell, ListPager } from '../shared/list';
import { isCount, parsePagedAnswer, shownPage, usePagedRead } from '../shared/list/usePagedRead';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion } from '../shared/states';
import { STATE_BUTTON } from '../shared/states/stateButton';
import { STICKY_TABLE_HEAD } from '@/components/shared/stickyTableHead';
import { STICKY_HEAD_SHADE } from '../shared/list/parts';

const STATUSES = ['compliant', 'non_compliant', 'pending', 'error'] as const;
type Status = (typeof STATUSES)[number];

type ComplianceRow = {
  id: string;
  configItemName: string | null;
  deviceId: string;
  status: Status | (string & {});
  details?: unknown;
  lastCheckedAt: string | null;
  updatedAt: string | null;
  deviceHostname: string | null;
  deviceDisplayName?: string | null;
  /** Of a policy managed by the MSP only. */
  deviceOrgId?: string | null;
  deviceOrgName?: string | null;
};

type ComplianceResponse = {
  data: ComplianceRow[];
  /** Of all results, whatever status is asked for. */
  totals?: { total: number; compliant: number; nonCompliant: number; pending: number; error: number };
  hasRules?: boolean;
  /** Of a policy managed by the MSP only: whose devices the results are of. */
  coverage?: { organizations: 'partner'; rulesFrom: 'policy' | 'parent' };
  pagination: { page: number; limit: number; total: number };
};

function parseAnswer(body: unknown): ComplianceResponse | null {
  const answer = parsePagedAnswer<ComplianceResponse>(body);
  return answer && (!answer.totals || CARDS.every((card) => isCount(answer.totals![card.count]))) ? answer : null;
}

type ComplianceStatusTabProps = {
  policyId: string;
  timezone?: string;
};

const TABS = ['compliance_status'];
export const COMPLIANCE_STATUS_FILTERS = { status: STATUSES };
/** The route gives at most 100 rows. */
const PAGE_SIZES: readonly ListPageSize[] = [10, 25, 50, 100];

const STATUS_STYLES: Record<string, string> = {
  compliant: 'bg-success/15 text-success border-success/30',
  non_compliant: 'bg-destructive/15 text-destructive border-destructive/30',
  pending: 'bg-warning/15 text-warning border-warning/30',
  error: 'bg-destructive/15 text-destructive border-destructive/30',
};

const CARDS: { status: Status | undefined; count: 'total' | 'compliant' | 'nonCompliant' | 'pending' | 'error'; tone: string }[] = [
  { status: undefined, count: 'total', tone: '' },
  { status: 'compliant', count: 'compliant', tone: 'text-success' },
  { status: 'non_compliant', count: 'nonCompliant', tone: 'text-destructive' },
  { status: 'pending', count: 'pending', tone: 'text-warning' },
  { status: 'error', count: 'error', tone: 'text-destructive' },
];

/** The compliance results of a configuration policy: numbers over all of them, and the results page by page. */
export default function ComplianceStatusTab({ policyId, timezone }: ComplianceStatusTabProps): JSX.Element {
  const { t } = useTranslation(['policies', 'common']);
  const org = useOrgScope();
  const view = useListUrlState({
    tabs: TABS,
    filters: COMPLIANCE_STATUS_FILTERS,
    scope: org.status === 'resolved' ? orgScopeKey(org) : null,
    pageSizes: PAGE_SIZES,
  });
  const { status } = view.filters;

  const params = new URLSearchParams({ page: String(view.page), limit: String(view.pageSize) });
  if (status) params.set('status', status);
  // The selected organization joins the request in `fetchWithAuth`.
  const read = usePagedRead<ComplianceResponse>(
    view.ready ? `/policies/${policyId}/compliance?${params.toString()}` : null,
    { scope: `${policyId}|${org.orgId ?? ''}`, parse: parseAnswer },
  );
  const { answer } = read;
  const rows = answer?.data ?? [];
  const total = answer?.pagination.total ?? null;

  const statusText = (value: string) =>
    t(/* i18n-dynamic */ `configurationPolicies.complianceStatusTab.statuses.${value}`, { defaultValue: value });

  let coverage = t('configurationPolicies.complianceStatusTab.coverageNote');
  if (answer?.coverage) {
    coverage += ` ${answer.coverage.rulesFrom === 'parent'
      ? t('configurationPolicies.complianceStatusTab.coverageMspInheritedRules')
      : t('configurationPolicies.complianceStatusTab.coverageMspOwnRules')}`;
  }

  let content: ReactNode;
  if (read.error) {
    content = (
      <div className="space-y-3">
        <LoadErrorState
          error={read.error}
          onRetry={read.reload}
          title={t('configurationPolicies.complianceStatusTab.failedToLoadComplianceStatus')}
          testId="compliance-status-error"
        />
        {/* The numbers that set the filter come with the answer, so they are not there to leave it. */}
        {status && (
          <button type="button" className={STATE_BUTTON} onClick={view.clear} data-testid="compliance-status-error-clear-filters">
            {t('common:stateParts.noMatch.clearFilters')}
          </button>
        )}
      </div>
    );
  } else if (!answer || (read.loading && total === 0)) {
    content = (
      <LoadingState
        layout="rows"
        label={t('configurationPolicies.complianceStatusTab.loadingComplianceStatus')}
        testId="compliance-status-loading"
      />
    );
  } else if (rows.length === 0 && total === 0) {
    if (answer.hasRules === false) {
      content = (
        <EmptyState
          title={t('configurationPolicies.complianceStatusTab.noRulesTitle')}
          description={t('configurationPolicies.complianceStatusTab.noRulesDescription')}
          testId="compliance-status-no-rules"
        />
      );
    } else if (status && answer.totals?.total !== 0) {
      content = <NoMatchState object={t('common:stateParts.objects.checks')} onClearFilters={view.clear} testId="compliance-status-no-match" />;
    } else if (answer.coverage) {
      // The policy can have results on devices this person, or the selected organization, does not have.
      content = (
        <EmptyState
          title={t('configurationPolicies.complianceStatusTab.noneHereTitle')}
          description={t('configurationPolicies.complianceStatusTab.noneHereDescription')}
          testId="compliance-status-none-here"
        />
      );
    } else {
      content = (
        <EmptyState
          title={t('configurationPolicies.complianceStatusTab.notEvaluatedTitle')}
          description={t('configurationPolicies.complianceStatusTab.notEvaluatedDescription')}
          testId="compliance-status-empty"
        />
      );
    }
  } else {
    content = (
      <div className="overflow-hidden rounded-lg border bg-card shadow-xs" aria-busy={read.loading}>
        <div className={cn('max-h-[500px] overflow-auto', read.loading && 'opacity-60')}>
          <table className="min-w-full divide-y">
            <thead className={STICKY_TABLE_HEAD}>
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('common:labels.device')}</th>
                <th className="px-4 py-3">{t('configurationPolicies.complianceStatusTab.check')}</th>
                <th className="px-4 py-3">{t('common:labels.status')}</th>
                <th className="px-4 py-3">{t('configurationPolicies.complianceStatusTab.lastChecked')}</th>
                <th className={`sticky right-0 px-4 py-3 ${STICKY_HEAD_SHADE}`}><span className="sr-only">{t('common:labels.actions')}</span></th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((row) => {
                const probeLimit = hasProbeLimitNotCollected(row.details);
                const checkedAt = row.lastCheckedAt ?? row.updatedAt;
                const deviceName = deviceDisplayLabel(row.deviceDisplayName, row.deviceHostname, row.deviceId);
                return (
                  <tr key={row.id} data-testid="compliance-status-row" className="text-sm hover:bg-muted/30">
                    <td className="px-4 py-3 font-medium">
                      <DeviceCell
                        device={{
                          id: row.deviceId,
                          name: deviceName,
                          hostname: row.deviceHostname,
                          orgId: row.deviceOrgId,
                          orgName: row.deviceOrgName,
                        }}
                        showOrg={answer.coverage !== undefined}
                      />
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{row.configItemName ?? '—'}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {/* A probe-limit `pending` is not "not evaluated yet". */}
                        {probeLimit && row.status === 'pending' ? null : (
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[row.status] ?? 'bg-muted text-muted-foreground border-border'}`}
                          >
                            {statusText(row.status)}
                          </span>
                        )}
                        {probeLimit ? (
                          <span
                            data-testid="compliance-status-probe-limit"
                            title={t('configurationPolicies.complianceStatusTab.notCollectedProbeLimitHint')}
                            className="inline-flex items-center rounded-full border border-dashed border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning"
                          >
                            {t('configurationPolicies.complianceStatusTab.notCollectedProbeLimit')}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                      {checkedAt ? formatDateTime(checkedAt, { timeZone: timezone }) : '—'}
                    </td>
                    <td className="sticky right-0 bg-card px-4 py-3 text-right">
                      <DeviceMenuOnDemand
                        deviceId={row.deviceId}
                        name={deviceName}
                        testId={`compliance-status-menu-${row.id}`}
                        nameOrganization={answer.coverage !== undefined}
                        onRead={(device, _asked, before) => { if (deviceRowChanged(device, before)) read.reload(); }}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <ListPager
          page={shownPage(view.page, view.pageSize, total, read.loading)}
          pageSize={view.pageSize}
          pageSizes={PAGE_SIZES}
          total={total}
          pageRowCount={rows.length}
          onPageChange={view.setPage}
          onPageSizeChange={view.setPageSize}
          testId="compliance-status-pager"
        />
      </div>
    );
  }

  return (
    <div data-testid="compliance-status-tab" className="space-y-4">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-lg font-semibold">{t('configurationPolicies.complianceStatusTab.complianceStatus')}</h3>
          </div>
          <button
            type="button"
            onClick={read.reload}
            className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('common:actions.refresh')}
          </button>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('configurationPolicies.complianceStatusTab.perDeviceEvaluationOfThisPolicyS')}
        </p>

        {answer?.totals && answer.hasRules !== false && (
          <>
            <p data-testid="compliance-status-coverage" className="mt-1 text-xs text-muted-foreground">{coverage}</p>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
              {CARDS.map((card) => (
                <button
                  key={card.count}
                  type="button"
                  aria-pressed={status === card.status}
                  onClick={() => view.setFilter('status', card.status)}
                  data-testid={`compliance-status-count-${card.count}`}
                  className={cn(
                    'rounded-md border bg-background px-4 py-3 text-left hover:bg-muted/50',
                    status === card.status && 'border-primary ring-1 ring-primary',
                  )}
                >
                  <span className="block text-xs text-muted-foreground">
                    {card.status ? statusText(card.status) : t('configurationPolicies.complianceStatusTab.total')}
                  </span>{' '}
                  <span className={cn('mt-1 block text-xl font-semibold tabular-nums', card.tone)}>
                    {formatNumber(answer.totals![card.count])}
                  </span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      <StateRegion label={t('configurationPolicies.complianceStatusTab.complianceStatus')}>{content}</StateRegion>
    </div>
  );
}
