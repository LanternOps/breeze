import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ScrollText, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { DeviceCell } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { HistoryTable, type HistoryColumn } from '../shared/history/HistoryTable';
import { MissingValue, NoMatchState, ReadRegion, loadErrorFromThrown, useRead } from '../shared/states';
import { readListBody, rowsIn } from '../security/readListBody';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { usePermissions } from '@/lib/permissions';
import { useCloseWhenSiteLimited, useSiteLimit } from '@/lib/siteLimit';
import { useHashParams } from '@/lib/useHashParams';
import DnsEventFilterBar from './DnsEventFilterBar';
import DomainRuleDialog, { type DomainRuleRequest } from './DomainRuleDialog';
import { DNS_TABS, categoryLabel, rangeStart, readEventFilters } from './dnsView';

type Action = 'allowed' | 'blocked' | 'redirected';

interface DnsEvent {
  id: string;
  orgId?: string;
  timestamp: string;
  domain: string;
  queryType: string | null;
  action: Action;
  category: string | null;
  threatType: string | null;
  sourceIp: string | null;
  sourceHostname: string | null;
  deviceId: string | null;
  deviceHostname: string | null;
  deviceDisplayName?: string | null;
  integrationId: string | null;
}

const ACTION_BADGE: Record<Action, string> = {
  allowed: 'bg-muted text-muted-foreground',
  blocked: 'bg-destructive/15 text-destructive-ink',
  redirected: 'bg-warning/15 text-warning-ink',
};

const PAGE_SIZE = 100;

/** Every filter but the period: Clear leaves that one. */
const NO_FILTERS = { domain: null, action: null, category: null, integration: null, device: null };

/** The first page of a question, with what "Load more" needs to go on from it. */
interface EventsPage {
  /** Where the window starts: every page and the count describe the same one. */
  start: string;
  events: DnsEvent[];
  total: number;
  totalCapped: boolean;
  nextCursor: string | null;
}

interface EventsResponse {
  data?: DnsEvent[];
  pagination?: { total?: number | null; totalCapped?: boolean; nextCursor?: string | null };
  window?: { start?: string };
}

export default function DnsSecurityEventsTab() {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const showOrg = useShowRowOrganization();
  // Null until the address was read, so the events are asked for once.
  const [params, setParams] = useHashParams(DNS_TABS);
  const filters = readEventFilters(params ?? {});
  const [rule, setRule] = useState<DomainRuleRequest | null>(null);
  const showAll = filters.action === 'all';
  const narrowed = Boolean(filters.domain || filters.category || filters.integration || filters.device);

  const requestPage = async (start: string, cursor: string | null, signal?: AbortSignal): Promise<EventsResponse> => {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), start });
    if (!showAll) query.set('action', filters.action);
    if (filters.domain) query.set('domain', filters.domain);
    if (filters.category) query.set('category', filters.category);
    if (filters.integration) query.set('integrationId', filters.integration);
    if (filters.device) query.set('deviceId', filters.device);
    if (cursor) query.set('cursor', cursor);
    return readListBody<EventsResponse>(await fetchWithAuth(`/dns-security/events?${query.toString()}`, { signal }));
  };

  const read = useRead<EventsPage>(params && JSON.stringify(filters), async (_key, signal) => {
    const start = rangeStart(filters.range);
    const body = await requestPage(start, null, signal);
    return {
      start: body.window?.start ?? start,
      events: rowsIn(body.data),
      total: Number(body.pagination?.total ?? 0),
      totalCapped: body.pagination?.totalCapped === true,
      nextCursor: body.pagination?.nextCursor ?? null,
    };
  }, { keepOnFailure: (page) => page.events.length > 0 });
  const first = read.data;
  // The later pages belong to the first page they were read after: another
  // range, filter or refresh leaves them behind, also one still on its way.
  const [more, setMore] = useState<{ after: EventsPage; events: DnsEvent[]; nextCursor: string | null } | null>(null);
  const [moreFailed, setMoreFailed] = useState<{ after: EventsPage; denied: boolean } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const firstRef = useRef(first);
  firstRef.current = first;
  const later = more && more.after === first ? more : null;
  const events = first ? [...first.events, ...(later?.events ?? [])] : [];
  const nextCursor = later ? later.nextCursor : first?.nextCursor ?? null;
  const { total = 0, totalCapped = false } = first ?? {};

  const loadMore = async () => {
    if (!nextCursor || !first || loadingMore) return;
    setLoadingMore(true);
    try {
      const body = await requestPage(first.start, nextCursor);
      if (firstRef.current !== first) return;
      setMoreFailed(null);
      setMore({
        after: first,
        events: [...(later?.events ?? []), ...rowsIn(body.data)],
        nextCursor: body.pagination?.nextCursor ?? null,
      });
    } catch (err) {
      // Null: the session ended, and the login page takes over.
      const failure = loadErrorFromThrown(err);
      if (firstRef.current === first && failure) setMoreFailed({ after: first, denied: failure.kind === 'forbidden' });
    } finally {
      setLoadingMore(false);
    }
  };

  const countKey = filters.action === 'blocked'
    ? (totalCapped ? 'dnsSecurityDnsSecurityEventsTab.blockedEventCountCapped' : 'dnsSecurityDnsSecurityEventsTab.blockedEventCount')
    : (totalCapped ? 'dnsSecurityDnsSecurityEventsTab.eventCountCapped' : 'dnsSecurityDnsSecurityEventsTab.eventCount');
  const siteLimited = useSiteLimit() === 'limited';
  useCloseWhenSiteLimited(siteLimited, rule !== null, () => setRule(null));
  const mayChange = can('organizations', 'write') && !siteLimited;
  const columns: HistoryColumn<DnsEvent>[] = [
    {
      id: 'when', label: t('dnsSecurityDnsSecurityEventsTab.table.when'), card: 'subtitle', fixedOrder: 'desc',
      cell: (e) => <span className="whitespace-nowrap text-xs text-muted-foreground">{formatDateTime(e.timestamp)}</span>,
    },
    {
      id: 'device', label: t('dnsSecurityDnsSecurityEventsTab.table.device'),
      cell: (e) => {
        const name = deviceDisplayLabel(e.deviceDisplayName, e.deviceHostname) || (e.sourceHostname ?? e.sourceIp);
        if (e.deviceId && name != null) {
          return <DeviceCell device={{ id: e.deviceId, name, hostname: e.deviceHostname }} showOrg={false} className="max-sm:justify-end" />;
        }
        return name ?? <span className="text-muted-foreground italic">{t('dnsSecurityDnsSecurityEventsTab.unknown')}</span>;
      },
    },
    ...(showOrg ? [{
      id: 'organization', label: t('common:labels.organization'),
      cell: (e: DnsEvent) => <span className="text-xs"><RowOrganization orgId={e.orgId} /></span>,
    }] : []),
    {
      id: 'domain', label: t('dnsSecurityDnsSecurityEventsTab.table.domain'), card: 'title',
      cell: (e) => <span className="break-all font-mono text-xs">{e.domain}</span>,
    },
    {
      id: 'category', label: t('dnsSecurityDnsSecurityEventsTab.table.category'),
      cell: (e) => e.category ? (
        <span className="text-xs">
          <span className="font-medium">{categoryLabel(e.category, t)}</span>
          {e.threatType && <span className="text-muted-foreground"> · {e.threatType}</span>}
        </span>
      ) : <MissingValue reason="notReported" />,
    },
    {
      id: 'action', label: t('dnsSecurityDnsSecurityEventsTab.table.action'),
      cell: (e) => (
        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${ACTION_BADGE[e.action]}`}>
          {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.actions.${e.action}`)}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-medium">{t('dnsSecurityDnsSecurityEventsTab.title')}</h2>
          {(first || !read.error) && (
          <p className="text-xs text-muted-foreground">
            {!first
              ? t('dnsSecurityDnsSecurityEventsTab.loading')
              : t(/* i18n-dynamic */ countKey, {
                  count: total,
                  shown: formatNumber(events.length),
                  total: formatNumber(total),
                })}
          </p>
          )}
        </div>
        <button
          type="button"
          onClick={read.reload}
          disabled={read.loading}
          title={t('dnsSecurityDnsSecurityEventsTab.actions.refresh')}
          aria-label={t('dnsSecurityDnsSecurityEventsTab.actions.refresh')}
          className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${read.loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <DnsEventFilterBar filters={filters} onChange={setParams} />

      <ReadRegion
        read={read}
        label={t('dnsSecurityDnsSecurityEventsTab.title')}
        errorTitle={t('dnsSecurityDnsSecurityEventsTab.messages.loadFailed')}
        layout="rows"
        testId="dns-events"
      >
        {() => events.length === 0 && (narrowed || (!showAll && filters.action !== 'blocked')) ? (
        <NoMatchState
          object={t('common:stateParts.objects.events')}
          onClearFilters={() => setParams(NO_FILTERS)}
          testId="dns-events-no-match"
        />
      ) : events.length === 0 ? (
        <div className="rounded-md border border-dashed bg-card px-4 py-8 text-center">
          <ScrollText className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="mt-2 text-sm font-medium">
            {showAll
              ? t('dnsSecurityDnsSecurityEventsTab.empty.allTitle')
              : t('dnsSecurityDnsSecurityEventsTab.empty.blockedTitle')}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {showAll
              ? t('dnsSecurityDnsSecurityEventsTab.empty.allDescription')
              : t('dnsSecurityDnsSecurityEventsTab.empty.blockedDescription')}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border bg-card">
          <HistoryTable
            label={t('dnsSecurityDnsSecurityEventsTab.title')}
            columns={columns}
            rows={events}
            getRowId={(e) => e.id}
            total={totalCapped ? null : total}
            renderRowActions={mayChange
              ? (e) => e.integrationId && <RuleButton event={e} integrationId={e.integrationId} onAsk={setRule} />
              : undefined}
            className="max-sm:p-3"
            testId="dns-events"
          />
          {nextCursor && (
            <div className="border-t px-3 py-2 text-center">
              {moreFailed?.after === first && moreFailed.denied ? (
              <p role="alert" className="text-xs text-destructive" data-testid="dns-events-more-denied">
                {t('dnsSecurityDnsSecurityEventsTab.messages.loadMoreFailed')} {t('common:shared.accessDenied.message')}
              </p>
              ) : moreFailed?.after === first ? (
              <ReadFailed
                message={t('dnsSecurityDnsSecurityEventsTab.messages.loadMoreFailed')}
                onRetry={loadMore}
                testId="dns-events-more-failed"
                retryTestId="dns-events-more-retry"
              />
              ) : (
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                data-testid="dns-events-load-more"
                className="text-sm font-medium text-primary hover:underline disabled:opacity-50"
              >
                {loadingMore
                  ? t('dnsSecurityDnsSecurityEventsTab.loading')
                  : t('dnsSecurityDnsSecurityEventsTab.loadMore')}
              </button>
              )}
            </div>
          )}
        </div>
        )}
      </ReadRegion>

      {mayChange && rule && <DomainRuleDialog request={rule} onClose={() => setRule(null)} />}
    </div>
  );
}

/** Lets a stopped domain through, or stops one that was let through. */
function RuleButton({ event, integrationId, onAsk }: {
  event: DnsEvent;
  integrationId: string;
  onAsk: (request: DomainRuleRequest) => void;
}) {
  const { t } = useTranslation('security');
  const verdict = event.action === 'allowed' ? 'block' : 'allow';
  return (
    <button
      type="button"
      onClick={() => onAsk({ verdict, domain: event.domain, integrationId })}
      aria-label={t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.${verdict}`, { domain: event.domain })}
      className="whitespace-nowrap rounded-md border bg-background px-2 py-1 text-xs font-medium hover:bg-muted"
      data-testid={`dns-event-rule-${event.id}`}
    >
      {t(/* i18n-dynamic */ `dnsSecurityDnsSecurityEventsTab.rule.button.${verdict}`)}
    </button>
  );
}
