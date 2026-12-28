import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion, loadErrorFromThrown, readBody, type LoadError } from '../shared/states';
import { useDeploymentsScope } from './useDeploymentsScope';

/** Shape of GET /software/deployments/summary → data. */
interface DeploymentSummary {
  active: number;
  scheduled: number;
  completedLast7d: number;
  failedLast7d: number;
}

async function readSummary(): Promise<DeploymentSummary> {
  const payload = await readBody<{ data?: Partial<DeploymentSummary> } | null>(
    await fetchWithAuth('/software/deployments/summary'),
  );
  const data = payload?.data;
  // An answer without the numbers must not read as "no deployments".
  if (typeof data?.active !== 'number') throw new Error('deployment summary: malformed response');
  return {
    active: data.active,
    scheduled: Number(data.scheduled ?? 0),
    completedLast7d: Number(data.completedLast7d ?? 0),
    failedLast7d: Number(data.failedLast7d ?? 0),
  };
}

/**
 * The numbers above the deployment list, for one organization: without one the
 * server has no summary, and nothing is read. The list says why. Mounted with the list, so coming
 * back to it reads them again.
 */
export default function DeploymentSummaryCards() {
  const { t } = useTranslation('policies');
  const { status, key } = useDeploymentsScope();
  const ready = status === 'ready';
  const [answer, setAnswer] = useState<{ key: string; summary: DeploymentSummary | null; error: LoadError | null } | null>(null);
  const seq = useRef(0);
  // The failure stays until the next answer, so that its Retry keeps focus.
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const summary = await readSummary();
      if (mine === seq.current) setAnswer({ key, summary, error: null });
    } catch (err) {
      if (mine === seq.current) setAnswer({ key, summary: null, error: loadErrorFromThrown(err) });
    }
  }, [key]);
  useEffect(() => {
    if (ready) void load();
    return () => { seq.current += 1; };
  }, [load, ready]);

  if (!ready) return null;
  const { summary, error } = answer?.key === key ? answer : { summary: null, error: null };
  const cards = summary
    ? [
        { key: 'active', label: t('software.deploymentList.inProgress'), value: summary.active },
        { key: 'scheduled', label: t('software.deploymentList.scheduled'), value: summary.scheduled },
        { key: 'completed-7d', label: t('software.softwareCatalog.summaryCompleted7d'), value: summary.completedLast7d },
        { key: 'failed-7d', label: t('software.softwareCatalog.summaryFailed7d'), value: summary.failedLast7d },
      ]
    : [];
  return (
    <StateRegion label={t('software.deploymentList.deployments')}>
      {cards.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" data-testid="deployment-summary-cards">
          {cards.map((card) => (
            <div key={card.key} data-testid={`deployment-summary-${card.key}`} className="rounded-lg border bg-card p-4 shadow-xs">
              <p className="text-xs font-medium uppercase text-muted-foreground">{card.label}</p>
              <p className="mt-1 text-2xl font-semibold">{card.value}</p>
            </div>
          ))}
        </div>
      )}
      {error?.kind === 'forbidden' ? (
        <p role="alert" className="text-sm text-muted-foreground" data-testid="deployment-summary-denied">
          {t('software.softwareCatalog.summaryFailedToLoad')} {t('common:shared.accessDenied.message')}
        </p>
      ) : error ? (
        <ReadFailed
          variant="warning"
          message={t('software.softwareCatalog.summaryFailedToLoad')}
          onRetry={load}
          testId="deployment-summary-failed"
        />
      ) : null}
    </StateRegion>
  );
}
