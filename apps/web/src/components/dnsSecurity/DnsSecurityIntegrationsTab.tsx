import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plug, RefreshCw, Trash2, Plus, Clock } from 'lucide-react';
import { getOrgScope, orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import AddDnsIntegrationModal from './AddDnsIntegrationModal';
import DnsCoverage from './DnsCoverage';
import { DnsListFilter, useDnsListFilter } from './DnsListFilter';
import EditDnsRetentionModal from './EditDnsRetentionModal';
import { usePermissions } from '@/lib/permissions';
import { useCloseWhenSiteLimited, useSiteLimit } from '@/lib/siteLimit';
import { useHashParams } from '@/lib/useHashParams';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useListFocus } from '../shared/list/useListFocus';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { QuestionOrganization } from '../shared/QuestionOrganization';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { DNS_TABS, providerLabel } from './dnsView';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import ReadFailed from '../shared/ReadFailed';
import { LoadErrorState, LoadingState, StateRegion, loadErrorFromThrown, readBody, type LoadError } from '../shared/states';

type Provider =
  | 'umbrella'
  | 'cloudflare'
  | 'dnsfilter'
  | 'pihole'
  | 'opendns'
  | 'quad9'
  | 'adguard_home';

type Integration = {
  id: string;
  orgId: string;
  provider: Provider;
  name: string;
  isActive?: boolean;
  config?: {
    retentionDays?: number;
    storeAllowedTraffic?: boolean;
    piholeVersion?: 'v5' | 'v6';
    // DNSFilter (#12699); accountId is the first version's field, read as the organization id.
    organizationId?: string;
    accountId?: string;
    policyId?: string;
  } | null;
  lastSync: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  totalEventsProcessed: number | null;
  createdAt: string;
};

// #10019 — DELETE marks the row inactive + 'deleting' and answers 202; a
// background job removes its history and then the row itself.
const DELETING_STATUS = 'deleting';

/** A sync that reached the provider but did not fetch everything (#10018, #10047). */
function isWarningSyncStatus(status: string | null): boolean {
  return status === 'partial' || status === 'truncated';
}

function isDeleting(it: Integration): boolean {
  return it.isActive === false && it.lastSyncStatus === DELETING_STATUS;
}

// #10085 — while any row is deleting, the list is refetched so the row drops
// out once the background job removes it: 5 s, then doubling to a 30 s cap.
// The server has no terminal "delete failed" state (a failed job leaves the
// row marked and the nightly sweep re-queues it), so the poll ends when no row
// is deleting or on unmount. After MAX_POLL_FAILURES list requests in a row
// fail it pauses with the error banner up, and resumes on the next successful
// manual refresh (any action on the tab) or when the browser tab is shown
// again. It also sleeps while the browser tab is hidden.
const DELETE_POLL_INITIAL_MS = 5_000;
const DELETE_POLL_MAX_MS = 30_000;
const MAX_POLL_FAILURES = 3;

// 'stale': a newer list request was issued while this one was in flight, so
// its answer (or error) is dropped in favour of the newer one.
type FetchOutcome = 'ok' | 'failed' | 'stale' | 'aborted' | 'unauthorized';

const NO_ROWS: Integration[] = [];

/** A name in full, over as many lines as it needs. */
const READ_WHOLE = '[&_.truncate]:line-clamp-none [&_.truncate]:whitespace-normal [&_.truncate]:[word-break:normal]';

const ROW_BUTTON = 'inline-flex h-7 w-7 items-center justify-center rounded aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

export default function DnsSecurityIntegrationsTab() {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const mayWrite = can('organizations', 'write');
  // Changing an integration holds for the whole organization; reading it again now does not.
  const siteLimited = useSiteLimit() === 'limited';
  const mayChange = mayWrite && !siteLimited;
  const showOrg = useShowRowOrganization();
  // `#integrations&integration=<id>`: the row that a policy links to.
  const address = useHashParams(DNS_TABS);
  const pointedAt = address[0]?.integration?.[0];
  const pointedRow = useRef<HTMLTableRowElement | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Integration | null>(null);
  // The rows with the selection of organization they were read for: under another one they are nobody's.
  const scopeKey = orgScopeKey(useOrgScope());
  const [read, setRead] = useState<{ scope: string; rows: Integration[] } | null>(null);
  const rowsAreHere = read?.scope === scopeKey;
  const integrations = rowsAreHere ? read.rows : NO_ROWS;
  const filter = useDnsListFilter(address, integrations, (row) => row.lastSyncStatus === 'error');
  const [requesting, setLoading] = useState(true);
  // With its selection as well: a late end of the former one's read shows nothing under this one.
  const [failed, setFailed] = useState<{ scope: string; error: LoadError } | null>(null);
  const error = failed?.scope === scopeKey ? failed.error : null;
  // Rows that are here stay while they are read again, so that the place in the list is kept.
  const loading = (requesting && integrations.length === 0) || (!rowsAreHere && !error);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const setBusy = (id: string, busy: boolean) => setBusyIds((prev) => {
    const next = new Set(prev);
    if (busy) next.add(id);
    else next.delete(id);
    return next;
  });
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, t('dnsSecurityDnsSecurityIntegrationsTab.title'));
  const [showAddModal, setShowAddModal] = useState(false);
  const [retentionTarget, setRetentionTarget] = useState<Integration | null>(null);
  useCloseWhenSiteLimited(siteLimited, showAddModal || retentionTarget !== null || deleteTarget !== null, () => {
    setShowAddModal(false);
    setRetentionTarget(null);
    setDeleteTarget(null);
  });
  // Integrations this tab asked to delete, by id → name, so their removal by
  // the background job can be announced. Rows deleted elsewhere drop silently.
  const deletesStartedHere = useRef(new Map<string, string>());
  // Bumped by every successful non-poll fetch so a poll paused by failures
  // starts over (see the poll effect below).
  const [pollEpoch, setPollEpoch] = useState(0);
  // The poll and the post-action refetches overlap; only the newest request's
  // answer is applied, so an older list can never overwrite a newer one.
  const latestRequest = useRef(0);

  // `quiet` is the background poll: it says nothing while it reads. An error
  // banner stays up until a request succeeds, so its Retry keeps the focus.
  const fetchIntegrations = useCallback(async (
    signal?: AbortSignal,
    { quiet = false }: { quiet?: boolean } = {},
  ): Promise<FetchOutcome> => {
    const requestId = ++latestRequest.current;
    // The selection that `fetchWithAuth` sends along.
    const scope = orgScopeKey(getOrgScope());
    if (!quiet) setLoading(true);
    // The session is over: nothing is known, and the login page takes over.
    let ended = false;
    try {
      const res = await fetchWithAuth('/dns-security/integrations', { signal });
      if (!res.ok) {
        if (res.status === 401) {
          void navigateTo('/login', { replace: true });
          ended = true;
          return 'unauthorized';
        }
      }
      const body = await readBody<{ data?: unknown; integrations?: unknown }>(res);
      if (signal?.aborted) return 'aborted';
      if (requestId !== latestRequest.current) return 'stale';
      const payload: unknown = body?.data ?? body?.integrations;
      // A 200 without a list is a failure, not "no integrations": read as an
      // empty list it would announce every pending delete as finished.
      if (!Array.isArray(payload)) throw new Error('[DnsSecurityIntegrationsTab] the answer holds no list');
      const rows = payload as Integration[];
      setRead({ scope, rows });
      setFailed(null);
      if (!quiet) setPollEpoch((n) => n + 1);
      const present = new Set(rows.map((r) => r.id));
      for (const [id, name] of deletesStartedHere.current) {
        if (present.has(id)) continue;
        deletesStartedHere.current.delete(id);
        showToast({
          type: 'success',
          message: t('dnsSecurityDnsSecurityIntegrationsTab.messages.deleteComplete', { name }),
        });
      }
      return 'ok';
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) return 'aborted';
      if (requestId !== latestRequest.current) return 'stale';
      const failure = loadErrorFromThrown(err);
      if (failure === null) {
        ended = true;
        return 'unauthorized';
      }
      setFailed({ scope, error: failure });
      // The rows of an earlier answer stay under the notice, but not after a refusal.
      if (failure.kind === 'forbidden') setRead({ scope, rows: [] });
      return 'failed';
    } finally {
      if (!quiet && !signal?.aborted && !ended) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Rows that are missing under another selection were not deleted.
    deletesStartedHere.current.clear();
    void fetchIntegrations(controller.signal);
    return () => controller.abort();
  }, [fetchIntegrations, scopeKey]);

  const pointedIsHere = integrations.some(({ id }) => id === pointedAt);
  useEffect(() => {
    if (pointedIsHere && pointedRow.current) scrollWithinNearest(pointedRow.current);
  }, [pointedIsHere, pointedAt]);

  const anyDeleting = integrations.some(isDeleting);

  // One poll chain per "some row is deleting" episode, restarted by pollEpoch:
  // it starts when the first deleting row appears and is torn down (timer
  // cleared, request aborted) when none remain or the tab unmounts.
  useEffect(() => {
    if (!anyDeleting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = DELETE_POLL_INITIAL_MS;
    let failures = 0;
    let inFlight = false;
    // The chain stopped itself (browser tab hidden, or too many failures);
    // showing the tab again restarts it from the initial delay.
    let parked = false;

    const schedule = () => {
      if (controller.signal.aborted) return;
      timer = setTimeout(tick, delay);
      delay = Math.min(delay * 2, DELETE_POLL_MAX_MS);
    };

    async function tick() {
      timer = null;
      if (controller.signal.aborted) return;
      if (document.visibilityState === 'hidden') {
        parked = true;
        return;
      }
      inFlight = true;
      const outcome = await fetchIntegrations(controller.signal, { quiet: true });
      inFlight = false;
      if (outcome === 'aborted' || outcome === 'unauthorized') return;
      if (outcome === 'failed') {
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) {
          parked = true;
          return;
        }
      } else {
        failures = 0;
      }
      schedule();
    }

    const onVisibility = () => {
      if (document.visibilityState !== 'visible' || !parked || inFlight || timer !== null) return;
      parked = false;
      failures = 0;
      delay = DELETE_POLL_INITIAL_MS;
      void tick();
    };

    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [anyDeleting, pollEpoch, fetchIntegrations]);

  const handleSync = async (integration: Integration) => {
    setBusy(integration.id, true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/dns-security/integrations/${integration.id}/sync`, {
          method: 'POST',
        }),
        errorFallback: t('dnsSecurityDnsSecurityIntegrationsTab.messages.syncFailed', { name: integration.name }),
        successMessage: t('dnsSecurityDnsSecurityIntegrationsTab.messages.syncQueued', { name: integration.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // Refresh to surface updated lastSync state once the worker runs.
      await fetchIntegrations();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      // runAction already toasted; nothing inline to surface beyond that.
    } finally {
      setBusy(integration.id, false);
    }
  };

  const handleDelete = async (integration: Integration) => {
    const scope = orgScopeKey(getOrgScope());
    setDeleteTarget(null);
    setBusy(integration.id, true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/dns-security/integrations/${integration.id}`, {
          method: 'DELETE',
        }),
        errorFallback: t('dnsSecurityDnsSecurityIntegrationsTab.messages.deleteFailed', { name: integration.name }),
        successMessage: t('dnsSecurityDnsSecurityIntegrationsTab.messages.deleteSuccess', { name: integration.name }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      if (scope === orgScopeKey(getOrgScope())) deletesStartedHere.current.set(integration.id, integration.name);
      await fetchIntegrations();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
    } finally {
      setBusy(integration.id, false);
    }
  };

  return (
    <div ref={rootRef} className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-medium">{t('dnsSecurityDnsSecurityIntegrationsTab.title')}</h2>
        {mayChange && (
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" />
            {t('dnsSecurityDnsSecurityIntegrationsTab.actions.addIntegration')}
          </button>
        )}
      </div>

      <StateRegion label={t('dnsSecurityDnsSecurityIntegrationsTab.title')} className="space-y-4">
      {error && integrations.length > 0 && (
        <ReadFailed
          variant="warning"
          message={t('dnsSecurityDnsSecurityIntegrationsTab.messages.loadFailed')}
          onRetry={() => fetchIntegrations()}
          testId="dns-integrations-stale"
          retryTestId="dns-integrations-stale-retry"
        />
      )}

      {showOrg && !loading && !error && <DnsCoverage integrations={integrations} />}

      {loading ? (
        <LoadingState layout="rows" columns={5} label={t('dnsSecurityDnsSecurityIntegrationsTab.loading')} testId="dns-integrations-loading" />
      ) : error && integrations.length === 0 ? (
        <LoadErrorState
          error={error}
          onRetry={() => void fetchIntegrations()}
          title={t('dnsSecurityDnsSecurityIntegrationsTab.messages.loadFailed')}
          testId={error.kind === 'forbidden' ? 'dns-integrations-denied' : 'dns-integrations-error'}
        />
      ) : integrations.length === 0 ? (
        <div className="rounded-md border border-dashed bg-card px-4 py-8 text-center">
          <Plug className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="mt-2 text-sm font-medium">{t('dnsSecurityDnsSecurityIntegrationsTab.empty.title')}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('dnsSecurityDnsSecurityIntegrationsTab.empty.description')}
          </p>
        </div>
      ) : (
        <>
        <DnsListFilter filter={filter} list="integrations" />
        {filter.found.length > 0 && <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-2 text-left">{t('dnsSecurityDnsSecurityIntegrationsTab.table.name')}</th>
                {showOrg && <th className="px-4 py-2 text-left">{t('common:labels.organization')}</th>}
                <th className="px-4 py-2 text-left">{t('dnsSecurityDnsSecurityIntegrationsTab.table.provider')}</th>
                <th className="px-4 py-2 text-left">{t('dnsSecurityDnsSecurityIntegrationsTab.table.lastSync')}</th>
                <th className="px-4 py-2 text-left">{t('dnsSecurityDnsSecurityIntegrationsTab.table.events')}</th>
                {mayWrite && <th className="px-4 py-2 text-right">{t('dnsSecurityDnsSecurityIntegrationsTab.table.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {filter.found.map((it) => {
                // Not `disabled`, which would drop the focus of the button that was pressed.
                const off = busyIds.has(it.id) || isDeleting(it);
                const named = (action: string) => {
                  const name = `${action}: ${it.name}`;
                  return { title: name, 'aria-label': name };
                };
                return (
                <tr
                  key={it.id}
                  data-focus-row={it.id}
                  ref={it.id === pointedAt ? pointedRow : undefined}
                  aria-current={it.id === pointedAt || undefined}
                  className="border-b last:border-b-0 aria-[current=true]:bg-primary/5"
                >
                  <td className="px-4 py-2 font-medium">{it.name}</td>
                  {/* A long name on one line pushed "Last sync" under the fixed actions. */}
                  {showOrg && <td className={`px-4 py-2 ${READ_WHOLE}`}><RowOrganization orgId={it.orgId} /></td>}
                  <td className="px-4 py-2">{providerLabel(it.provider, t)}</td>
                  <td className="min-w-48 px-4 py-2">
                    {/* 'partial': the last run hit the provider's request budget and the
                        rest resumes next run (#10018).
                        'truncated': some records were past the provider's paging limit and
                        will never be fetched (#10047). The message under it says which. */}
                    {isDeleting(it) ? (
                      <span className="text-muted-foreground">{t('dnsSecurityDnsSecurityIntegrationsTab.deletingInBackground')}</span>
                    ) : it.lastSync ? (
                      <span
                        data-testid={`dns-integration-last-sync-${it.id}`}
                        className={
                          it.lastSyncStatus === 'error'
                            ? 'text-destructive-ink'
                            : isWarningSyncStatus(it.lastSyncStatus)
                              ? 'text-warning-ink'
                              : ''
                        }
                      >
                        {formatDateTime(it.lastSync)}
                        {it.lastSyncStatus === 'error' && t('dnsSecurityDnsSecurityIntegrationsTab.lastSyncFailedSuffix')}
                        {it.lastSyncStatus === 'partial' && t('dnsSecurityDnsSecurityIntegrationsTab.lastSyncPartialSuffix')}
                        {it.lastSyncStatus === 'truncated' && t('dnsSecurityDnsSecurityIntegrationsTab.lastSyncTruncatedSuffix')}
                      </span>
                    ) : (
                      <span
                        data-testid={`dns-integration-last-sync-${it.id}`}
                        className={it.lastSyncStatus === 'error' ? 'text-destructive-ink' : 'text-muted-foreground'}
                      >
                        {t('dnsSecurityDnsSecurityIntegrationsTab.never')}
                        {it.lastSyncStatus === 'error' && t('dnsSecurityDnsSecurityIntegrationsTab.lastSyncFailedSuffix')}
                        {it.lastSyncStatus === 'partial' && t('dnsSecurityDnsSecurityIntegrationsTab.lastSyncPartialSuffix')}
                        {it.lastSyncStatus === 'truncated' && t('dnsSecurityDnsSecurityIntegrationsTab.lastSyncTruncatedSuffix')}
                      </span>
                    )}
                    {/* A failed latest attempt shows the provider's (server-sanitised) message
                        inline, as text only, whether or not an earlier sync succeeded (#12783),
                        and so does a sync that did not fetch everything. */}
                    {!isDeleting(it) && (it.lastSyncStatus === 'error' || isWarningSyncStatus(it.lastSyncStatus)) && it.lastSyncError && (
                      <div
                        data-testid={`dns-integration-last-sync-error-${it.id}`}
                        className={`mt-0.5 max-w-xs break-words text-xs ${it.lastSyncStatus === 'error' ? 'text-destructive-ink' : 'text-muted-foreground'}`}
                      >
                        {it.lastSyncError}
                      </div>
                    )}
                  </td>
                  {/* Of all time: the events tab reaches back 90 days at most, so this is no link to it. */}
                  <td className="px-4 py-2">
                    {t('dnsSecurityDnsSecurityIntegrationsTab.table.eventsTotal', { total: formatNumber(it.totalEventsProcessed ?? 0) })}
                  </td>
                  {mayWrite && (
                    <td className="sm:sticky sm:right-0 bg-card px-4 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        {mayChange && <button
                          type="button"
                          onClick={() => { if (!off) setRetentionTarget(it); }}
                          aria-disabled={off}
                          {...named(t('dnsSecurityDnsSecurityIntegrationsTab.actions.editRetention'))}
                          className={`${ROW_BUTTON} text-muted-foreground hover:bg-muted hover:text-foreground`}
                        >
                          <Clock className="h-4 w-4" />
                        </button>}
                        <button
                          type="button"
                          onClick={() => { if (!off) void handleSync(it); }}
                          aria-disabled={off}
                          {...named(t('dnsSecurityDnsSecurityIntegrationsTab.actions.syncNow'))}
                          className={`${ROW_BUTTON} text-muted-foreground hover:bg-muted hover:text-foreground`}
                        >
                          <RefreshCw className={`h-4 w-4 ${busyIds.has(it.id) ? 'animate-spin' : ''}`} />
                        </button>
                        {mayChange && <button
                          type="button"
                          onClick={() => { if (!off) setDeleteTarget(it); }}
                          aria-disabled={off}
                          {...named(t('dnsSecurityDnsSecurityIntegrationsTab.actions.deleteIntegration'))}
                          className={`${ROW_BUTTON} text-destructive hover:bg-destructive/10`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>}
                      </div>
                    </td>
                  )}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>}
        </>
      )}
      </StateRegion>

      {mayChange && retentionTarget && (
        <EditDnsRetentionModal
          integration={{
            id: retentionTarget.id,
            name: retentionTarget.name,
            retentionDays: retentionTarget.config?.retentionDays ?? null,
            storeAllowedTraffic: retentionTarget.config?.storeAllowedTraffic === true,
            ...(retentionTarget.provider === 'pihole'
              ? { piholeVersion: retentionTarget.config?.piholeVersion === 'v6' ? 'v6' as const : 'v5' as const }
              : {}),
            ...(retentionTarget.provider === 'dnsfilter'
              ? {
                  dnsfilter: {
                    organizationId: retentionTarget.config?.organizationId ?? retentionTarget.config?.accountId ?? null,
                    policyId: retentionTarget.config?.policyId ?? null,
                  },
                }
              : {}),
          }}
          onClose={() => setRetentionTarget(null)}
          onSaved={() => void fetchIntegrations()}
        />
      )}

      <ConfirmDialog
        open={mayChange && deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => { if (deleteTarget) void handleDelete(deleteTarget); }}
        title={t('dnsSecurityDnsSecurityIntegrationsTab.actions.deleteIntegration')}
        message={deleteTarget && (
          <>
            {t('dnsSecurityDnsSecurityIntegrationsTab.messages.deleteConfirm', { name: deleteTarget.name })}
            <QuestionOrganization orgId={deleteTarget.orgId} />
          </>
        )}
        confirmLabel={t('dnsSecurityDnsSecurityIntegrationsTab.actions.deleteIntegration')}
        confirmTestId="dns-integration-delete-confirm"
      />

      {mayChange && showAddModal && (
        <AddDnsIntegrationModal
          onClose={() => setShowAddModal(false)}
          onCreated={() => void fetchIntegrations()}
        />
      )}
    </div>
  );
}
