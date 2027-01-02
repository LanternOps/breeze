import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import type { FleetFindingKind, FleetFindingMember } from '@/services/fleetFindings';
import { familyLabel, formatMetricValue } from '../devices/anomalyEpisodeSentence';
import { EntityLink } from '../shared/EntityLink';
import { anomalyKindLabel } from '../devices/AnomalyEpisodeCard';

// The evidence of a finding is written by the job that found it (`producers.ts`
// in the API's fleetFindings), one form for each kind. A known form is shown as
// values with their names; the raw text stays one click away, whole.

type Values = Record<string, unknown>;

const isObject = (value: unknown): value is Values => value !== null && typeof value === 'object' && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const score = (value: number): string => formatNumber(value, { maximumFractionDigits: 2 });

interface Props {
  kind: FleetFindingKind;
  evidence: unknown;
  /** The devices of the finding, for the names of those that the evidence gives by id only. */
  members: readonly FleetFindingMember[];
}

export function FindingEvidence({ kind, evidence, members }: Props) {
  const { t } = useTranslation('common');
  const values = isObject(evidence) ? evidence : {};
  const samples = Array.isArray(values.samples) ? values.samples.filter(isObject) : [];
  const total = num(values.totalDevices);

  const facts: Array<{ label: string; value: string }> = [];
  const fact = (label: string, value: string | null) => {
    if (value !== null) facts.push({ label, value });
  };
  const count = (value: unknown): string | null => {
    const n = num(value);
    return n === null ? null : formatNumber(n);
  };

  fact(t('longTail.fleet.FindingEvidence.devices'), count(total));
  if (kind === 'metric_anomaly_pattern') {
    const family = text(values.metricFamily);
    const max = num(values.maxScore);
    const anomalyKind = text(values.anomalyType);
    fact(t('longTail.fleet.FindingEvidence.metric'), family && familyLabel(family, t));
    fact(t('longTail.fleet.FindingEvidence.pattern'), anomalyKind === null ? null : anomalyKindLabel(anomalyKind, t));
    fact(t('longTail.fleet.FindingEvidence.highestScore'), max === null ? null : score(max));
  } else if (kind === 'log_correlation') {
    fact(t('longTail.fleet.FindingEvidence.occurrences'), count(values.totalOccurrences));
  } else if (kind === 'reliability_offenders') {
    fact(t('longTail.fleet.FindingEvidence.belowScore'), count(values.threshold));
  }

  const sampleText = (sample: Values): string | null => {
    if (kind === 'log_correlation') {
      const n = num(sample.count);
      return n === null ? null : t('longTail.fleet.FindingEvidence.sampleOccurrences', { count: n, formatted: formatNumber(n) });
    }
    const points = num(kind === 'reliability_offenders' ? sample.reliabilityScore : sample.score);
    const scored = points === null ? null : t('longTail.fleet.FindingEvidence.sampleScore', { score: score(points) });
    const metric = text(sample.metricName);
    const observed = num(sample.observedValue);
    if (kind !== 'metric_anomaly_pattern' || metric === null || observed === null) return scored;
    const usual = num(sample.baselineValue);
    const measured = usual === null
      ? formatMetricValue(metric, observed)
      : t('longTail.fleet.FindingEvidence.sampleObserved', {
          observed: formatMetricValue(metric, observed), usual: formatMetricValue(metric, usual),
        });
    return [measured, scored].filter(Boolean).join(', ');
  };

  const raw = (
    <pre
      data-testid="finding-evidence"
      // Scrolls on its own, so the keyboard has to reach it.
      tabIndex={0}
      className="max-h-64 overflow-auto rounded-md border bg-muted/40 p-3 text-xs whitespace-pre-wrap break-words text-muted-foreground"
    >
      {JSON.stringify(evidence, null, 2)}
    </pre>
  );
  if (facts.length === 0) return raw;

  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="finding-evidence-values">
        {facts.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="break-words text-sm font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {samples.length > 0 && (
        <div>
          {total !== null && samples.length < total && (
            <p className="mb-1 text-xs text-muted-foreground">
              {t('longTail.fleet.FindingEvidence.examples', { shown: formatNumber(samples.length), total: formatNumber(total) })}
            </p>
          )}
          <ul className="divide-y rounded-md border text-sm">
            {samples.map((sample, index) => {
              const id = text(sample.deviceId);
              const member = members.find((m) => m.deviceId === id);
              const name = member?.displayName || member?.hostname || text(sample.hostname) || id || '';
              return (
                <li key={id ?? index} className="flex flex-wrap items-center justify-between gap-x-3 px-3 py-1.5">
                  <span className="min-w-0 max-w-full truncate">
                    {member ? <EntityLink kind="device" id={member.deviceId} name={name} /> : name}
                  </span>
                  <span className="text-muted-foreground">{sampleText(sample)}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <details data-testid="finding-evidence-raw">
        <summary className="cursor-pointer text-xs text-muted-foreground">{t('longTail.fleet.FindingEvidence.showRaw')}</summary>
        <div className="mt-2">{raw}</div>
      </details>
    </div>
  );
}
