import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { AlertTriangle, Network } from 'lucide-react';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { codeLabel } from './serverCodeLabels';

type T = TFunction<'admin'>;

export type OfflineSourceStatus = {
  source: 'snapshot' | 'download' | 'disk' | 'unavailable' | string;
  entries: number;
  updatedAt: string | null;
  lastError: string | null;
};

export type TrustQueueClassifier = {
  active: 'offline' | 'ipinfo' | 'ipdata' | string;
  offline: {
    tor: OfflineSourceStatus;
    hosting: OfflineSourceStatus;
    asn: OfflineSourceStatus;
    /** Every source is a fresh download, so lookups can clear the promotion gate. */
    current?: boolean;
    reportedAt: string;
  } | null;
};

export type RecordedPromotionBlockers = {
  blockers: string[];
  evaluatedAt: string;
};

/** How the stored signup class was produced, for the page of a signed link. The queue has it translated. */
export function signupSourceLabel(ipClass: string, source: string | null | undefined): string {
  if (!source) return 'not recorded';
  if (source === 'offline') return ipClass === 'unknown' ? 'offline: nothing found' : 'offline baseline';
  if (source === 'offline-partial') return 'offline: Tor list only';
  if (source === 'none') return 'private address, not checked';
  return source;
}

type Source = 'tor' | 'hosting' | 'asn';

function sourceText(t: T, name: Source, { source: origin, entries, updatedAt, lastError }: OfflineSourceStatus): string {
  const source = {
    tor: t('admin.trustQueue.classifier.names.tor'),
    hosting: t('admin.trustQueue.classifier.names.hosting'),
    asn: t('admin.trustQueue.classifier.names.asn'),
  }[name];
  if (origin === 'unavailable') return t('admin.trustQueue.classifier.unavailable', { source });
  const number = formatNumber(entries);
  const counted = {
    tor: t('admin.trustQueue.classifier.entries.tor', { entries: number }),
    hosting: t('admin.trustQueue.classifier.entries.hosting', { entries: number }),
    asn: t('admin.trustQueue.classifier.entries.asn', { entries: number }),
  }[name];
  let state = codeLabel(t, 'classifierOrigin', origin);
  // The sources are dated by day, in UTC.
  if (updatedAt) state = t('admin.trustQueue.classifier.dated', { origin: state, date: formatDate(updatedAt, { timeZone: 'UTC' }) });
  if (lastError) state = t('admin.trustQueue.classifier.refreshFailed', { state, error: lastError });
  return t('admin.trustQueue.classifier.loaded', { source, entries: counted, state });
}

const BOLD = { strong: <span className="font-medium" /> };

/**
 * Which IP classifier the trust gate is using (#11698). The offline baseline
 * clears a signup only when all three sources are fresh downloads; on bundled
 * snapshots, stale data, or no ASN database, signups stay unclassified and
 * block auto-promotion. Say so, rather than look healthy.
 */
export function TrustClassifierBanner({ classifier }: { classifier: TrustQueueClassifier | undefined }) {
  const { t } = useTranslation('admin');
  if (!classifier) return null;
  if (classifier.active !== 'offline') {
    return (
      <div className="flex items-start gap-2 rounded-lg border bg-card p-4 text-sm" data-testid="trust-queue-classifier">
        <Network className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <p>
          <Trans t={t} i18nKey="admin.trustQueue.classifier.provider" values={{ provider: classifier.active }} components={BOLD} />
        </p>
      </div>
    );
  }

  const offline = classifier.offline;
  const current = offline ? (offline.current ?? offline.asn.source !== 'unavailable') : false;
  return (
    <div className="space-y-2 rounded-lg border bg-card p-4 text-sm" data-testid="trust-queue-classifier">
      <div className="flex items-start gap-2">
        <Network className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div>
          <p>
            <Trans t={t} i18nKey="admin.trustQueue.classifier.offline" components={BOLD} />
          </p>
          {offline ? (
            <p className="mt-1 text-muted-foreground">
              {[
                sourceText(t, 'tor', offline.tor),
                sourceText(t, 'hosting', offline.hosting),
                sourceText(t, 'asn', offline.asn),
              ].join(' · ')}
            </p>
          ) : (
            <p className="mt-1 text-muted-foreground">{t('admin.trustQueue.classifier.noRun')}</p>
          )}
        </div>
      </div>
      {!current && (
        <p className="flex items-start gap-2 text-amber-700 dark:text-amber-400" data-testid="trust-queue-classifier-degraded">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {!offline
            ? t('admin.trustQueue.classifier.degraded.noStatus')
            : offline.asn.source === 'unavailable'
              ? t('admin.trustQueue.classifier.degraded.noAsn')
              : t('admin.trustQueue.classifier.degraded.notCurrent')}
        </p>
      )}
    </div>
  );
}
