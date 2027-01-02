import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { FLOW_RUN_STATUSES } from '@breeze/shared';
import type { FlowRunStatus, FlowRunSummaryDto } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useOrgStore } from '../../stores/orgStore';
import { OrgName } from '../scripts/ScriptScope';
import { ListShownFooter } from '../billing/shared/ListShownFooter';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import { ResponsiveTable, DataCard } from '../shared/ResponsiveTable';
import { ErrorState, LoadErrorState, LoadingState, MissingValue, StateRegion } from '../shared/states';
import { useStateRegion } from '../shared/states/StateRegion';
import { formatDurationMs, runDurationMs, statusChipClass } from './flowRunFormat';
import { useFlowRunsHash } from './flowRunsHash';
import { useFlowRunPages } from './useFlowRunPages';

const LINK_BUTTON = 'font-medium text-foreground underline underline-offset-4 decoration-border hover:decoration-current';
const UNKNOWN_STATUS = 'unknown';

/** Above the rows when runs came in that the pages on screen do not show. */
function NewerRuns({ count, onShow }: { count: number; onShow: () => void }) {
  const { t } = useTranslation('flows');
  const region = useStateRegion();
  return (
    <p role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="flow-runs-newer">
      {t('runs.newer', { count })}
      <button
        type="button"
        className={LINK_BUTTON}
        data-testid="flow-runs-show-newest"
        onClick={(event) => {
          region?.retryStarted(event.currentTarget);
          onShow();
        }}
      >
        {t('runs.showNewest')}
      </button>
    </p>
  );
}

/**
 * Runs tab of the flow detail page (#5219 W4): a history, so its pages are
 * loaded one after the other. The filter and the number of pages are in the
 * address (`#runs&status=failed&page=2`).
 */
export function FlowRunsTab({ flowId, ownerScope }: { flowId: string; ownerScope: 'organization' | 'partner' | string }) {
  const { t } = useTranslation('flows');
  const organizations = useOrgStore((s) => s.organizations) ?? [];
  const headerOrgId = useOrgStore((s) => s.currentOrgId);
  // Not read yet, as opposed to a list that failed or that lacks the organization.
  const orgsPending = useOrgStore((s) => s.organizationsLoaded === false && !s.error);
  const jwt = useJwtClaims();
  const [address, update] = useFlowRunsHash();
  const { status, page, allOrgs } = address ?? { status: null, page: 1, allOrgs: false };
  const showOrg = ownerScope === 'partner';
  const list = useFlowRunPages(
    // An organization's own flow runs only there, whichever organization the header shows.
    { flowId, status, allOrgs: allOrgs || !showOrg, headerOrgId },
    page,
    (loaded) => update({ page: loaded }),
  );
  const rows = list.runs;
  // The server gives an organization's own user that organization's runs, whatever is asked.
  const ownOrgOnly = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  const showingAll = allOrgs && !ownOrgOnly;
  const canSwitch = showingAll || (jwt.status === 'resolved' && !ownOrgOnly && organizations.length > 1);
  const knownOrg = (id: string | null) => organizations.find((o) => o.id === id)?.name;
  const orgName = (id: string) => {
    const name = knownOrg(id);
    if (name) return <OrgName orgId={id} name={name} />;
    return orgsPending ? <MissingValue reason="unknown" /> : id;
  };
  const headerOrg = knownOrg(headerOrgId);
  const chip = (r: FlowRunSummaryDto, testId = true) => (
    <span className={statusChipClass(r.status)} data-testid={testId ? `flow-run-status-${r.id}` : undefined}>
      {t(/* i18n-dynamic */ `runs.status.${r.status}`)}
    </span>
  );
  const trigger = (r: FlowRunSummaryDto) =>
    `${t(/* i18n-dynamic */ `runs.trigger.${r.triggerKind}`, { defaultValue: r.triggerKind })} · ${t(/* i18n-dynamic */ `runs.via.${r.triggeredVia}`, { defaultValue: r.triggeredVia })}`;
  const started = (r: FlowRunSummaryDto) => formatDateTime(r.startedAt ?? r.createdAt);
  const startedLink = (r: FlowRunSummaryDto, testId = true) => (
    <a className="font-medium hover:underline" href={`/flows/runs/${r.id}`} data-testid={testId ? `flow-run-link-${r.id}` : undefined}>
      {started(r)}
    </a>
  );
  const duration = (r: FlowRunSummaryDto) => formatDurationMs(runDurationMs(r));

  const body = () => {
    if (address && status === null) {
      return <UnreadableFilterState onClear={() => update({ status: '' })} testId="flow-runs-unreadable" />;
    }
    if (list.error) {
      return <LoadErrorState error={list.error} title={t('runs.loadFailed')} onRetry={list.retry} testId="flow-runs-error" />;
    }
    if (list.loading) return <LoadingState layout="rows" columns={showOrg ? 5 : 4} testId="flow-runs-loading" />;
    return (
      <>
        {list.refreshError && (
          <ErrorState size="sm" title={t('runs.refreshFailed')} onRetry={list.refreshError.retryable ? list.retry : undefined} busy={list.retrying} testId="flow-runs-refresh-error" />
        )}
        {list.newer > 0 && <NewerRuns count={list.newer} onShow={list.showNewest} />}
        {rows.length === 0 ? (
          <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground" data-testid="flow-runs-empty">
            {status ? t('runs.emptyFiltered') : t('runs.empty')}
          </p>
        ) : (
          <>
            <ResponsiveTable
              table={
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="p-2">{t('runs.columns.started')}</th>
                      <th className="p-2">{t('runs.columns.status')}</th>
                      <th className="p-2">{t('runs.columns.trigger')}</th>
                      <th className="p-2">{t('runs.columns.duration')}</th>
                      {showOrg && <th className="p-2">{t('runs.columns.org')}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id} className="border-t" data-testid={`flow-run-row-${r.id}`}>
                        <td className="p-2">{startedLink(r)}</td>
                        <td className="p-2">{chip(r)}</td>
                        <td className="p-2">{trigger(r)}</td>
                        <td className="p-2">{duration(r)}</td>
                        {showOrg && <td className="p-2">{orgName(r.orgId)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              }
              cards={
                <>
                  {rows.map((r) => (
                    <DataCard key={r.id}>
                      {startedLink(r, false)}
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {chip(r, false)}
                        <span>{trigger(r)}</span>
                        <span>{duration(r)}</span>
                        {showOrg && <span>{orgName(r.orgId)}</span>}
                      </div>
                    </DataCard>
                  ))}
                </>
              }
            />
            <ListShownFooter list={{ ...list, rows, loading: false }} testIdPrefix="flow-runs" />
          </>
        )}
      </>
    );
  };

  return (
    <div className="space-y-3" data-testid="flow-runs-tab">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-sm text-muted-foreground" htmlFor="flow-runs-status-filter">{t('runs.filter.label')}</label>
        <select
          id="flow-runs-status-filter"
          data-testid="flow-runs-status-filter"
          className="rounded border bg-background px-2 py-1 text-sm"
          value={address ? status ?? UNKNOWN_STATUS : ''}
          onChange={(e) => update({ status: e.target.value as FlowRunStatus | '' })}
        >
          {address && status === null && <option value={UNKNOWN_STATUS} disabled>{t('runs.filter.unknown')}</option>}
          <option value="">{t('runs.filter.all')}</option>
          {FLOW_RUN_STATUSES.map((s) => (
            <option key={s} value={s}>{t(/* i18n-dynamic */ `runs.status.${s}`)}</option>
          ))}
        </select>
      </div>

      {showOrg && headerOrgId && (
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="flow-runs-scope">
          {showingAll
            ? t('runs.scope.all')
            : headerOrg ? t('runs.scope.limited', { org: headerOrg }) : t('runs.scope.limitedUnnamed')}
          {canSwitch && (
            <button type="button" className={LINK_BUTTON} onClick={() => update({ allOrgs: !allOrgs })} data-testid="flow-runs-scope-toggle">
              {!showingAll
                ? t('runs.scope.showAll')
                : headerOrg ? t('runs.scope.showOne', { org: headerOrg }) : t('runs.scope.showOneUnnamed')}
            </button>
          )}
        </p>
      )}

      <StateRegion label={t('tabs.runs')} className="space-y-3">{body()}</StateRegion>
    </div>
  );
}
