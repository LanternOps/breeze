import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ShieldAlert, ShieldCheck, Activity, AlertTriangle, Plug } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '@/lib/i18n/format';
import { useHashParams } from '@/lib/useHashParams';
import { writeHashKeys } from '@/lib/hashParams';
import { usePermissions } from '@/lib/permissions';
import { useSiteLimit } from '@/lib/siteLimit';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import HashLink from '../shared/HashLink';
import { AccessDenied, EmptyState, ErrorState } from '../shared/states';
import { coverageOf } from './DnsCoverage';
import DnsRangeSelect from './DnsRangeSelect';
import { DEFAULT_RANGE, DNS_TABS, categoryLabel, eventsHash, rangeStart, readRange, type DnsRange } from './dnsView';

/**
 * #10054 — whether the integrations in scope store allowed DNS queries. Sync
 * stores blocked + redirected events by default; allowed traffic is a
 * per-integration opt-in, so an allowed count can be partial or absent.
 */
type AllowedTrafficCoverage = 'all' | 'some' | 'none';

/** `undefined`: not read, shown as a dash. `null`: read, and not stored (#10054). */
type Count = number | null | undefined;

interface DnsStats {
  total: Count;
  blocked: Count;
  /** null when no integration in scope stores allowed traffic. */
  allowed: Count;
  redirected: Count;
  allowedTraffic: AllowedTrafficCoverage;
}

/** A period without events is summed up as null: that is 0. A missing or unreadable field was not read, and is never 0. */
function readCount(value: unknown): number | undefined {
  if (value === null) return 0;
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return undefined;
  const count = Number(value);
  return Number.isFinite(count) ? count : undefined;
}

interface TopBlockedEntry {
  domain: string;
  count: number;
  category?: string | null;
}

/** Nothing of the former organization stays after a switch, and its late answer is dropped. */
export default function DnsSecurityOverviewTab() {
  return <Overview key={orgScopeKey(useOrgScope())} />;
}

const NOTHING_FAILED = { stats: false, top: false, connection: false };

function Overview() {
  const { t } = useTranslation('security');
  const [params, setParams] = useHashParams(DNS_TABS);
  const range = params && readRange(params);
  // null: not read. After a failed read the earlier value goes too, so an old
  // number never stands there as a current one.
  const [stats, setStats] = useState<DnsStats | null>(null);
  const [topBlocked, setTopBlocked] = useState<TopBlockedEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(NOTHING_FAILED);
  const [denied, setDenied] = useState(false);
  // Whether an integration covers the organization in view; null when not read, or with several in view.
  const [connected, setConnected] = useState<boolean | null>(null);
  const scope = useOrgScope();
  const onlyOrgId = useOrgStore((s) => (s.organizationsLoaded && s.organizations.length === 1 ? s.organizations[0]!.id : null));
  const orgId = scope.orgId ?? (scope.scope === 'all' ? onlyOrgId : null);
  const siteLimited = useSiteLimit() === 'limited';
  const mayConnect = usePermissions().can('organizations', 'write') && !siteLimited;

  const fetchOverview = useCallback(async (period: DnsRange, signal: AbortSignal) => {
    setLoading(true);
    setFailed(NOTHING_FAILED);
    setDenied(false);
    let signedOut = false;
    let refused = false;
    /** The answer's body, or null when this part could not be read: the other part is shown either way. */
    const read = async (url: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetchWithAuth(url, { signal });
        if (res.status === 401) signedOut = true;
        if (res.status === 403) refused = true;
        return res.ok ? ((await res.json()) as Record<string, unknown> | null) : null;
      } catch (err) {
        if (!signal.aborted) console.error('[DnsSecurityOverviewTab] read failed:', url, err);
        return null;
      }
    };
    const start = encodeURIComponent(rangeStart(period));
    const [statsBody, topBody, integrationsBody] = await Promise.all([
      read(`/dns-security/stats?start=${start}`),
      read(`/dns-security/top-blocked?limit=10&start=${start}`),
      orgId ? read('/dns-security/integrations') : null,
    ]);
    if (signal.aborted) return;
    if (signedOut) {
      void navigateTo('/login', { replace: true });
      return;
    }

    // GET /dns-security/stats answers `{ summary: {...}, allowedTraffic }`.
    const summary = statsBody?.summary as Record<string, unknown> | null | undefined;
    if (statsBody && summary) {
      const allowedTraffic: AllowedTrafficCoverage =
        statsBody.allowedTraffic === 'none' || statsBody.allowedTraffic === 'some' ? statsBody.allowedTraffic : 'all';
      setStats({
        total: readCount(summary.totalQueries),
        blocked: readCount(summary.blockedQueries),
        allowed: allowedTraffic === 'none' ? null : readCount(summary.allowedQueries),
        redirected: readCount(summary.redirectedQueries),
        allowedTraffic,
      });
    } else {
      setStats(null);
    }
    const domains = Array.isArray(topBody?.data) ? (topBody.data as TopBlockedEntry[]) : null;
    setTopBlocked(domains);
    const integrations = Array.isArray(integrationsBody?.data) ? (integrationsBody.data as Parameters<typeof coverageOf>[0]) : null;
    setConnected(orgId && integrations ? coverageOf(integrations)(orgId) : null);
    setFailed({ stats: !summary, top: !domains, connection: orgId !== null && !integrations });
    setDenied(refused);
    setLoading(false);
  }, [orgId]);

  const requestRef = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    requestRef.current?.abort();
    if (!range) return;
    const controller = new AbortController();
    requestRef.current = controller;
    void fetchOverview(range, controller.signal);
  }, [fetchOverview, range]);
  useEffect(() => {
    // The domains of another period are not the answer to this one.
    setTopBlocked([]);
    load();
    return () => requestRef.current?.abort();
  }, [load]);

  if (denied) return <AccessDenied testId="dns-overview-denied" />;

  const notConnected = !loading && connected === false;
  // What an integration counted before it was switched off stays in view.
  const nothingCounted = stats?.total === 0 && topBlocked?.length === 0;

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <DnsRangeSelect value={range ?? DEFAULT_RANGE} onChange={setParams} testId="dns-overview-window" />
      </div>
      {(failed.stats || failed.top || failed.connection) && (
        <ErrorState
          title={
            failed.stats && failed.top
              ? t('dnsSecurityDnsSecurityOverviewTab.messages.loadFailed')
              : failed.stats
                ? t('dnsSecurityDnsSecurityOverviewTab.messages.countsFailed')
                : failed.top
                  ? t('dnsSecurityDnsSecurityOverviewTab.messages.topBlockedFailed')
                  : t('dnsSecurityDnsSecurityOverviewTab.messages.connectionFailed')
          }
          message={failed.connection && (failed.stats || failed.top)
            ? t('dnsSecurityDnsSecurityOverviewTab.messages.connectionFailed')
            : undefined}
          onRetry={load}
          testId="dns-overview-error"
          retryTestId="dns-overview-retry"
        />
      )}

      {notConnected && (
        <EmptyState
          icon={<Plug className="h-7 w-7" />}
          title={t('dnsSecurityDnsSecurityOverviewTab.notConnected.title')}
          description={t('dnsSecurityDnsSecurityOverviewTab.notConnected.description')}
          action={mayConnect && (
            <HashLink
              hash={writeHashKeys('#integrations', { range: range && range !== DEFAULT_RANGE ? [range] : null }, DNS_TABS)}
              className="inline-flex items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {t('dnsSecurityDnsSecurityOverviewTab.notConnected.open')}
            </HashLink>
          )}
          testId="dns-overview-not-connected"
        />
      )}

      {!(notConnected && nothingCounted) && <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label={t('dnsSecurityDnsSecurityOverviewTab.stats.totalQueries')}
          value={stats?.total}
          hash={eventsHash({ range: range ?? undefined, action: 'all' })}
          valueTestId="dns-overview-total-value"
          notStoredLabel={t('dnsSecurityDnsSecurityOverviewTab.stats.notStored')}
          icon={<Activity className="h-4 w-4" />}
          loading={loading}
        />
        <StatCard
          label={t('dnsSecurityDnsSecurityOverviewTab.stats.blocked')}
          value={stats?.blocked}
          hash={eventsHash({ range: range ?? undefined, action: 'blocked' })}
          valueTestId="dns-overview-blocked-value"
          notStoredLabel={t('dnsSecurityDnsSecurityOverviewTab.stats.notStored')}
          icon={<ShieldAlert className="h-4 w-4" />}
          tone="destructive"
          loading={loading}
        />
        <StatCard
          label={t('dnsSecurityDnsSecurityOverviewTab.stats.allowed')}
          value={stats?.allowed}
          hash={eventsHash({ range: range ?? undefined, action: 'allowed' })}
          valueTestId="dns-overview-allowed-value"
          notStoredLabel={t('dnsSecurityDnsSecurityOverviewTab.stats.notStored')}
          icon={<ShieldCheck className="h-4 w-4" />}
          tone="success"
          loading={loading}
        />
        <StatCard
          label={t('dnsSecurityDnsSecurityOverviewTab.stats.redirected')}
          value={stats?.redirected}
          hash={eventsHash({ range: range ?? undefined, action: 'redirected' })}
          valueTestId="dns-overview-redirected-value"
          notStoredLabel={t('dnsSecurityDnsSecurityOverviewTab.stats.notStored')}
          icon={<AlertTriangle className="h-4 w-4" />}
          tone="warning"
          loading={loading}
        />
      </div>

      {stats && stats.allowedTraffic !== 'all' && (
        <p
          data-testid="dns-overview-allowed-traffic-note"
          className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          {stats.allowedTraffic === 'none'
            ? t('dnsSecurityDnsSecurityOverviewTab.allowedTraffic.none')
            : t('dnsSecurityDnsSecurityOverviewTab.allowedTraffic.some')}
        </p>
      )}

      <div className="rounded-lg border bg-card p-4">
        <h3 className="mb-3 text-sm font-semibold">{t('dnsSecurityDnsSecurityOverviewTab.topBlocked.title')}</h3>
        {loading && !topBlocked?.length ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            {t('dnsSecurityDnsSecurityOverviewTab.loading')}
          </div>
        ) : topBlocked === null ? (
          <p className="py-4 text-center text-xs text-muted-foreground">
            {t('dnsSecurityDnsSecurityOverviewTab.messages.topBlockedFailed')}
          </p>
        ) : topBlocked.length === 0 ? (
          <p className="py-4 text-center text-xs text-muted-foreground italic">
            {t('dnsSecurityDnsSecurityOverviewTab.topBlocked.empty')}
          </p>
        ) : (
          <ol className="space-y-1 text-sm">
            {topBlocked.map((entry, idx) => (
              <li
                key={`${entry.domain} ${entry.category ?? ''}`}
                className="flex items-center justify-between rounded px-2 py-1 hover:bg-muted/30"
              >
                <span className="font-mono text-xs">
                  <span className="mr-2 inline-block w-5 text-right text-muted-foreground">{idx + 1}.</span>
                  <HashLink
                    hash={eventsHash({ range: range ?? undefined, domain: entry.domain, category: entry.category ?? undefined })}
                    className="break-all hover:underline"
                    aria-label={t('dnsSecurityDnsSecurityOverviewTab.topBlocked.search', { domain: entry.domain })}
                    // The server's filter means "contains", so there can be more events than the number says.
                    title={t('dnsSecurityDnsSecurityOverviewTab.topBlocked.search', { domain: entry.domain })}
                  >
                    {entry.domain}
                  </HashLink>
                  {entry.category && (
                    <span className="ml-2 font-sans text-muted-foreground">({categoryLabel(entry.category, t)})</span>
                  )}
                </span>
                <span className="font-mono text-xs font-medium">{formatNumber(Number(entry.count))}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      </>}
    </div>
  );
}

function StatCard({
  label,
  value,
  icon,
  hash,
  tone,
  loading,
  valueTestId,
  notStoredLabel,
}: {
  label: string;
  /** null = not stored (see #10054), rendered as `notStoredLabel`; undefined = not read, a dash. Never 0. */
  value: Count;
  icon: React.ReactNode;
  /** The events this number counts. */
  hash: string;
  tone?: 'destructive' | 'success' | 'warning';
  loading: boolean;
  valueTestId?: string;
  notStoredLabel?: string;
}) {
  const toneClass =
    tone === 'destructive'
      ? 'text-destructive-ink'
      : tone === 'success'
        ? 'text-success-ink'
        : tone === 'warning'
          ? 'text-warning-ink'
          : 'text-foreground';
  const content = (
    <>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {icon}
        {label}
      </div>
      <div data-testid={valueTestId} className={`mt-1 text-2xl font-semibold tabular-nums ${toneClass}`}>
        {loading || value === undefined ? (
          <span className="text-muted-foreground">—</span>
        ) : value === null ? (
          <span className="text-base font-medium text-muted-foreground">{notStoredLabel}</span>
        ) : (
          formatNumber(value)
        )}
      </div>
    </>
  );
  if (loading || typeof value !== 'number') return <div className="rounded-lg border bg-card p-4">{content}</div>;
  return (
    <HashLink hash={hash} className="block rounded-lg border bg-card p-4 transition hover:bg-muted/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
      {content}
    </HashLink>
  );
}
