/**
 * The unattended block on the pilot row (#12956 W03b, plan D12): why Wisp is or
 * is not acting on its own here, the counts that describe what it did, and the
 * canary numbers.
 *
 * - A number the server could not measure is shown as "not available", never 0
 *   or blank. An older API that sends no `acting` line and no canary route reads
 *   the same way (treated as unavailable, not as zero).
 * - A site-restricted reader sees the withheld sentence, not numbers.
 * - No code, key or id reaches a person: every reason and label is a sentence.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';
import { parseWispCanaryReport, type ParsedWispCanaryReport } from '@/lib/wispTrustReport';
import type { WispCanaryNumber, WispTrustCounts, WispTrustPromotionDto } from '@breeze/shared';

type CanaryState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; report: ParsedWispCanaryReport };

/** The numbers shown, in the plan's order; each key has a sentence label. */
const CANARY_ROWS = [
  'authorized', 'claimed', 'deviceResult', 'provenHold', 'failedResults', 'didNotHold', 'socketAccepted', 'notSent', 'couldNotConfirm', 'withdrawn',
  'deviceTimeouts', 'handedToPerson', 'lateFailureRevocations', 'proposedAnyway', 'exposureUsed', 'auditComplete',
] as const;

export interface WispTrustUnattendedProps {
  orgId: string;
  /** The kind of fix this row is (the canary is read for one organization, kind of fix and grant). */
  opKey: string;
  /** The window shown (days); the canary covers the same period, ending now. */
  windowDays: number;
  promotion: WispTrustPromotionDto;
  counts: WispTrustCounts;
}

export default function WispTrustUnattended({ orgId, opKey, windowDays, promotion, counts }: WispTrustUnattendedProps) {
  const { t } = useTranslation('settings');
  const [canary, setCanary] = useState<CanaryState>({ status: 'loading' });

  const acting = promotion.acting;
  // The grant that is current authority here; without one (or with acting off) there is nothing to measure.
  const canaryGrantId = acting?.available ? acting.grantId : null;

  useEffect(() => {
    if (!canaryGrantId) {
      setCanary({ status: 'unavailable' });
      return;
    }
    let live = true;
    setCanary({ status: 'loading' });
    (async () => {
      try {
        const to = new Date();
        const from = new Date(to.getTime() - windowDays * 24 * 3600_000);
        const query = new URLSearchParams({ orgId, opKey, grantId: canaryGrantId, from: from.toISOString(), to: to.toISOString() });
        const response = await fetchWithAuth(`/ai/agents/wisp-trust/canary?${query.toString()}`);
        if (!response.ok) throw new Error(`canary_${response.status}`);
        const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
        const report = parseWispCanaryReport(body?.data);
        if (!report) throw new Error('canary_malformed');
        if (live) setCanary({ status: 'ready', report });
      } catch (err) {
        // An older API has no such route (404), and a window or grant it refuses reads the same: not available, never 0.
        if (live) {
          console.error('[wisp-trust] canary report unavailable', err);
          setCanary({ status: 'unavailable' });
        }
      }
    })();
    return () => { live = false; };
  }, [orgId, opKey, windowDays, canaryGrantId]);

  const actingReasons: string[] = [];
  let actingHeadline: string;
  if (!acting || !acting.available) {
    actingHeadline = t('aiAgentsPage.wispTrust.unattended.notAvailable');
  } else if (acting.blocked) {
    actingHeadline = t('aiAgentsPage.wispTrust.unattended.blocked');
  } else if (acting.policyOptIn && acting.promotionValid && acting.grantLevel === 'act_within_policy') {
    actingHeadline = t('aiAgentsPage.wispTrust.unattended.on');
  } else {
    actingHeadline = t('aiAgentsPage.wispTrust.unattended.off');
    if (!acting.policyOptIn) actingReasons.push(t('aiAgentsPage.wispTrust.unattended.needPolicy'));
    if (!acting.promotionValid) actingReasons.push(t('aiAgentsPage.wispTrust.unattended.needPromotion'));
    if (acting.grantLevel !== 'act_within_policy') actingReasons.push(t('aiAgentsPage.wispTrust.unattended.needLevel'));
  }

  const numberText = (n: WispCanaryNumber): string => {
    if (n.value === null) return t('aiAgentsPage.wispTrust.unattended.numberUnavailable');
    return n.denominator === null
      ? formatNumber(n.value)
      : t('aiAgentsPage.wispTrust.unattended.ofTotal', { value: formatNumber(n.value), total: formatNumber(n.denominator) });
  };

  const renderNumber = (key: string, n: WispCanaryNumber, label: string) => (
    <div key={key} className="flex flex-wrap justify-between gap-x-3" data-testid={`wisp-trust-canary-${key}`} data-available={n.value === null ? 'false' : 'true'}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">
        {numberText(n)}
        {n.value === null && n.unavailable && (
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            ({t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.unattended.unavailable.${n.unavailable}`)})
          </span>
        )}
        {n.label && (
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            ({t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.unattended.caveat.${n.label}`)})
          </span>
        )}
        {n.missing > 0 && (
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            {t('aiAgentsPage.wispTrust.unattended.missing', { n: formatNumber(n.missing) })}
          </span>
        )}
      </dd>
    </div>
  );

  const renderCanary = () => {
    if (canary.status === 'loading') {
      return <p className="text-xs text-muted-foreground" data-testid="wisp-trust-canary-loading">{t('aiAgentsPage.wispTrust.loading')}</p>;
    }
    if (canary.status === 'unavailable') {
      return <p className="text-xs text-muted-foreground" data-testid="wisp-trust-canary-unavailable">{t('aiAgentsPage.wispTrust.unattended.canaryUnavailable')}</p>;
    }
    const report = canary.report;
    if ('withheld' in report) {
      return <p className="text-xs text-muted-foreground" data-testid="wisp-trust-canary-withheld">{t('aiAgentsPage.wispTrust.withheld')}</p>;
    }
    return (
      <div data-testid="wisp-trust-canary">
        <p className="text-xs text-muted-foreground">{t('aiAgentsPage.wispTrust.unattended.canaryIntro', { n: formatNumber(report.cohort) })}</p>
        <dl className="mt-1 space-y-0.5 text-sm">
          {renderNumber('provenHolds', report.provenHolds, t('aiAgentsPage.wispTrust.unattended.rows.provenHolds', { bar: formatNumber(report.provenHolds.bar) }))}
          {CANARY_ROWS.map((key) => renderNumber(key, report[key], t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.unattended.rows.${key}`)))}
        </dl>
        <p className="mt-1 text-xs text-muted-foreground" data-testid="wisp-trust-canary-suspensions">
          {t('aiAgentsPage.wispTrust.unattended.suspensions', { open: formatNumber(report.suspensions.items.filter((i) => i.acknowledgedAt === null).length), breaches: formatNumber(report.suspensions.breaches) })}
          {report.suspensions.label && <> ({t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.unattended.caveat.${report.suspensions.label}`)})</>}
        </p>
        <p className="mt-1 text-xs text-muted-foreground" data-testid="wisp-trust-canary-unattributed">
          {t('aiAgentsPage.wispTrust.unattended.unattributed', {
            proposals: formatNumber(report.unattributed.proposals),
            candidates: formatNumber(report.unattributed.candidates),
            askRows: formatNumber(report.unattributed.askRows),
          })}
        </p>
      </div>
    );
  };

  return (
    <div className="mt-3 space-y-2 border-t pt-3" data-testid="wisp-trust-unattended">
      <p className="text-sm font-medium">{t('aiAgentsPage.wispTrust.unattended.heading')}</p>
      <p className="text-sm" data-testid="wisp-trust-acting-line" data-available={acting?.available ? 'true' : 'false'}>{actingHeadline}</p>
      {actingReasons.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground" data-testid="wisp-trust-acting-reasons">
          {actingReasons.map((r) => <li key={r}>{r}</li>)}
        </ul>
      )}
      <dl className="space-y-0.5 text-sm" data-testid="wisp-trust-unattended-counts">
        {([
          ['acceptedByPolicy', 'acceptedByPolicy'],
          ['notRunWithdrawn', 'notRunWithdrawn'],
          ['notRunNotDelivered', 'notRunNotDelivered'],
          ['indeterminate', 'indeterminate'],
        ] as const).map(([key]) => (
          <div key={key} className="flex justify-between gap-3" data-testid={`wisp-trust-unattended-count-${key}`}>
            <dt className="text-muted-foreground">{t(/* i18n-dynamic */ `aiAgentsPage.wispTrust.columns.${key}`)}</dt>
            <dd className="font-medium tabular-nums">{formatNumber(counts[key])}</dd>
          </div>
        ))}
      </dl>
      {renderCanary()}
    </div>
  );
}
