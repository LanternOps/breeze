import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ShieldAlert, ShieldCheck, Activity, AlertTriangle } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '@/lib/i18n/format';
import { useHashParams } from '@/lib/useHashParams';
import HashLink from '../shared/HashLink';
import { ErrorState } from '../shared/states/ErrorState';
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

export default function DnsSecurityOverviewTab() {
  const { t } = useTranslation('security');
  const [params, setParams] = useHashParams(DNS_TABS);
  const range = params && readRange(params);
  // null: not read. After a failed read the earlier value goes too, so an old
  // number never stands there as a current one.
  const [stats, setStats] = useState<DnsStats | null>(null);
  const [topBlocked, setTopBlocked] = useState<TopBlockedEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<{ stats: boolean; top: boolean }>({ stats: false, top: false });

  const fetchOverview = useCallback(async (period: DnsRange, signal: AbortSignal) => {
    setLoading(true);
    setFailed({ stats: false, top: false });
    let signedOut = false;
    /** The answer's body, or null when this part could not be read: the other part is shown either way. */
    const read = async (url: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetchWithAuth(url, { signal });
        if (res.status === 401) signedOut = true;
        return res.ok ? ((await res.json()) as Record<string, unknown> | null) : null;
      } catch (err) {
        if (!signal.aborted) console.error('[DnsSecurityOverviewTab] read failed:', url, err);
        return null;
      }
    };
    const start = encodeURIComponent(rangeStart(period));
    const [statsBody, topBody] = await Promise.all([
      read(`/dns-security/stats?start=${start}`),
      read(`/dns-security/top-blocked?limit=10&start=${start}`),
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
    setFailed({ stats: !summary, top: !domains });
    setLoading(false);
  }, []);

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

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <DnsRangeSelect value={range ?? DEFAULT_RANGE} onChange={setParams} testId="dns-overview-window" />
      </div>
      {(failed.stats || failed.top) && (
        <ErrorState
          title={
            failed.stats && failed.top
              ? t('dnsSecurityDnsSecurityOverviewTab.messages.loadFailed')
              : failed.stats
                ? t('dnsSecurityDnsSecurityOverviewTab.messages.countsFailed')
                : t('dnsSecurityDnsSecurityOverviewTab.messages.topBlockedFailed')
          }
          onRetry={load}
          testId="dns-overview-error"
          retryTestId="dns-overview-retry"
        />
      )}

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
