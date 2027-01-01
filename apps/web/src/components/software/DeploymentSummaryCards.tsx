import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { useHashState } from '@/lib/useHashState';
import { URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion, loadErrorFromThrown, readBody, type LoadError } from '../shared/states';
import {
  FIRST_DEPLOYMENT_LIST_VIEW,
  dayBefore,
  deploymentListHash,
  deploymentListQuery,
  type DeploymentListView,
} from './deploymentLinks';
import { parseListView } from './deploymentPolicyWindow';
import { useFleetDeploymentMode } from './fleetDeployment/useFleetDeploymentMode';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useDeploymentsScope } from './useDeploymentsScope';

/** What each number counts: the state as the list's filter means it. Finished ones pile up, so those are of the last days. */
const CARDS = [
  { status: 'in_progress', recent: false },
  { status: 'pending', recent: false },
  { status: 'completed', recent: true },
  { status: 'completed_with_errors', recent: true },
  { status: 'failed', recent: true },
] as const;
type CardStatus = (typeof CARDS)[number]['status'];
/** Today is one of them. */
const RECENT_DAYS = 7;

/** The list a number opens. */
const viewOf = ({ status, recent }: (typeof CARDS)[number], firstDay: string): DeploymentListView => ({
  ...FIRST_DEPLOYMENT_LIST_VIEW,
  status,
  from: recent ? firstDay : '',
});

/** How many deployments that list has: the list's own total, so the two cannot differ in what they count. */
async function readTotal(view: DeploymentListView): Promise<number> {
  const params = new URLSearchParams({ page: '1', limit: '1', ...deploymentListQuery(view) });
  const body = await readBody<{ pagination?: { total?: unknown } } | null>(
    await fetchWithAuth(`/software/deployments?${params}`),
  );
  const total = body?.pagination?.total;
  // An answer without the number must not read as "no deployments".
  if (typeof total !== 'number') throw new Error('deployment numbers: malformed response');
  return total;
}

/**
 * The numbers above the deployment list, for one organization: without one the
 * server has no list, and nothing is read. The list says why. Mounted with the list, so coming
 * back to it reads them again; so does a new `refreshToken`.
 */
export default function DeploymentSummaryCards({ refreshToken = 0 }: { refreshToken?: number }) {
  const { t } = useTranslation(['policies', 'common']);
  const { status, key: scopeKey } = useDeploymentsScope();
  // The list of requests to several organizations has one row for each request:
  // these numbers count single deployments, so they are not shown above it.
  const fleet = useFleetDeploymentMode();
  // With one organization chosen there is no such list, whoever signed in.
  const fleetPossible = useOrgScope().scope === 'all' && Boolean(fleet.pending);
  const ready = status === 'ready' && !fleet.active && !fleetPossible;
  const firstDay = dayBefore(RECENT_DAYS - 1);
  const key = `${scopeKey}|${firstDay}`;
  const [answer, setAnswer] = useState<{ key: string; totals: Record<CardStatus, number> | null; error: LoadError | null } | null>(null);
  const [shown, setShown] = useHashState<DeploymentListView>(FIRST_DEPLOYMENT_LIST_VIEW, parseListView);
  // The list writes a changed filter with replaceUrl, which is no hashchange.
  useEffect(() => {
    const read = () => setShown(parseListView(window.location.hash.replace(/^#/, '')));
    window.addEventListener(URL_CHANGE_EVENT, read);
    return () => window.removeEventListener(URL_CHANGE_EVENT, read);
  }, [setShown]);
  const seq = useRef(0);
  // The failure stays until the next answer, so that its Retry keeps focus.
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const totals = await Promise.all(CARDS.map(async (card) => [card.status, await readTotal(viewOf(card, firstDay))] as const));
      if (mine === seq.current) setAnswer({ key, totals: Object.fromEntries(totals) as Record<CardStatus, number>, error: null });
    } catch (err) {
      if (mine === seq.current) setAnswer({ key, totals: null, error: loadErrorFromThrown(err) });
    }
  }, [key, firstDay]);
  useEffect(() => {
    if (ready) void load();
    return () => { seq.current += 1; };
  }, [load, ready, refreshToken]);

  if (!ready) return null;
  const { totals, error } = answer?.key === key ? answer : { totals: null, error: null };
  const labels: Record<CardStatus, string> = {
    in_progress: t('software.deploymentList.inProgress'),
    pending: t('common:states.pending'),
    completed: t('software.deploymentList.completed2'),
    completed_with_errors: t('software.deploymentList.completedWithErrors'),
    failed: t('software.deploymentList.failed2'),
  };
  const shownHash = deploymentListHash({ ...shown, page: 1 });
  return (
    <StateRegion label={t('software.deploymentList.deployments')}>
      {totals && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5" data-testid="deployment-summary-cards">
          {CARDS.map((card) => {
            const hash = deploymentListHash(viewOf(card, firstDay));
            const current = hash === shownHash;
            return (
              <a
                key={card.status}
                href={`/software${hash}`}
                onClick={(event) => claimSamePageHashClick(event)}
                aria-current={current ? 'true' : undefined}
                data-testid={`deployment-summary-${card.status}`}
                className={cn(
                  'block rounded-lg border bg-card p-4 shadow-xs hover:border-primary/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                  current && 'border-primary',
                )}
              >
                <span className="block text-xs font-medium uppercase text-muted-foreground">{labels[card.status]}</span>
                <span className="mt-1 block text-2xl font-semibold">{formatNumber(totals[card.status])}</span>
                {card.recent && (
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {t('software.deploymentList.createdLastDays', { count: RECENT_DAYS })}
                  </span>
                )}
              </a>
            );
          })}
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
          testId="deployment-summary-failed-read"
        />
      ) : null}
    </StateRegion>
  );
}
