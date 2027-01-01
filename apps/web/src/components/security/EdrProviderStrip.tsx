import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { EdrStatusProviderSummary, EdrStatusSummary } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import ReadFailed from '../shared/ReadFailed';
import { LoadingState, type Read } from '../shared/states';
import { filterOf } from './threats/findingFilters';
import { isKnownFindingSource } from './threats/findingLabels';
import { findingsHref } from './threats/findingLinks';

function ProviderCard({ provider: p }: { provider: EdrStatusProviderSummary }) {
  const { t } = useTranslation('edrOverview');
  // The connection is only told to people who manage the whole partner. Without it an
  // absent sync means "not told", never "none yet".
  const connected = p.connectionStatus !== undefined;
  const facts: { label: string; value: string; warn?: boolean }[] = [
    { label: t('endpoints'), value: formatNumber(p.endpoints) },
    { label: t('unhealthy'), value: formatNumber(p.unhealthyEndpoints), warn: p.unhealthyEndpoints > 0 },
  ];
  if (p.tenantsUnmapped !== undefined) facts.push({ label: t('unmapped'), value: formatNumber(p.tenantsUnmapped), warn: p.tenantsUnmapped > 0 });
  if (p.tenantsStale) facts.push({ label: t('stale'), value: formatNumber(p.tenantsStale), warn: true });
  if (p.tenantsFailed) facts.push({ label: t('failed'), value: formatNumber(p.tenantsFailed), warn: true });
  if (p.tenantsPending) facts.push({ label: t('pending'), value: formatNumber(p.tenantsPending), warn: true });
  if (connected || p.lastDetectionSyncAt) facts.push({ label: t('lastSync'), value: formatDateTime(p.lastDetectionSyncAt, { fallback: t('never') }) });

  return (
    <div className="min-w-0 rounded-lg border bg-card p-4 shadow-xs" data-testid={`edr-provider-${p.provider}-${p.connectionId ?? 'org'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 wrap-break-word text-sm font-semibold">{p.label}</span>
        {connected && (
          <span
            className={cn(
              'inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold',
              p.connectionStatus === 'connected'
                ? 'border-success/40 bg-success/15 text-success-ink'
                : 'border-destructive/30 bg-destructive/15 text-destructive-ink',
            )}
          >
            {t(/* i18n-dynamic */ `connection.${p.connectionStatus}`)}
          </span>
        )}
      </div>
      <dl className="mt-3 space-y-1 text-sm">
        {facts.map(({ label, value, warn }) => (
          <div key={label} className="flex items-baseline justify-between gap-3">
            <dt className="min-w-0 text-muted-foreground">{label}</dt>
            <dd className={cn('text-right font-medium tabular-nums', warn && 'text-warning-ink')}>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The state of every provider of the EDR framework, or why it is not there. Without a provider it is nothing. */
export default function EdrProviderStrip({ read, className }: { read: Read<EdrStatusSummary>; className?: string }) {
  const { t } = useTranslation('edrOverview');
  if (read.error?.kind === 'forbidden')
    return <p className={cn('text-sm text-muted-foreground', className)} data-testid="edr-framework-denied">{t('denied')}</p>;
  if (read.error)
    return (
      <div className={className}>
        <ReadFailed variant="warning" message={t('loadFailed')} onRetry={read.reload} testId="edr-framework-failed" retryTestId="edr-framework-retry" />
      </div>
    );
  if (read.data === null)
    return read.loading ? <div className={className}><LoadingState layout="block" rows={2} label={t('title')} testId="edr-framework-loading" /></div> : null;
  const { providers, coverage } = read.data;
  if (providers.length === 0) return null;
  // Each once: a provider can have several connections. The threat list holds on a source that it does not know.
  const sources = [...new Set(providers.map((p) => p.provider))].filter(isKnownFindingSource);
  return (
    <section className={cn('space-y-3', className)} aria-label={t('title')} data-testid="edr-providers">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {providers.map((provider) => <ProviderCard key={`${provider.provider}-${provider.connectionId ?? 'org'}`} provider={provider} />)}
      </div>
      {coverage.partial && <p className="text-sm text-muted-foreground" data-testid="edr-providers-partial">{t('partial')}</p>}
      {sources.length > 0 && (
        <p className="text-sm">
          <a href={findingsHref(filterOf({ source: sources }))} onClick={claimSamePageHashClick} className="text-primary hover:underline">{t('open')}</a>
        </p>
      )}
    </section>
  );
}
