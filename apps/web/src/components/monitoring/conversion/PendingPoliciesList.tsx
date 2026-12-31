import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { loadErrorFromThrown, type LoadError } from '../../shared/states/loadError';
import { LoadErrorState } from '../../shared/states/LoadErrorState';
import { StateRegion } from '../../shared/states/StateRegion';
import { fetchPendingCounts, type PendingCounts } from './conversionApi';

/**
 * The policies that still hold unretired legacy rows. Reads the same
 * org-scoped `/conversion/pending` endpoint as the banner, whose list and count
 * come from one query (countPendingConversions), so the two always agree.
 */
export default function PendingPoliciesList({ orgId, revision }: { orgId: string | null; revision?: number }) {
  const { t } = useTranslation(['monitoring']);
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; error: LoadError } | { status: 'ready'; data: PendingCounts }>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    fetchPendingCounts(orgId)
      .then((data) => {
        // Never "no policy" for an answer without the list.
        if (!Array.isArray(data?.pendingPolicies)) throw new Error('conversion pending: malformed answer');
        if (!cancelled) setState({ status: 'ready', data });
      })
      .catch((err: unknown) => {
        const error = loadErrorFromThrown(err);
        // Null: the session ended and the auth redirect takes over.
        if (!cancelled && error) setState({ status: 'error', error });
      });
    return () => { cancelled = true; };
  }, [orgId, revision, attempt]);
  const region = (content: ReactNode) => <StateRegion label={t('monitoring:conversion.pendingPolicies.title')}>{content}</StateRegion>;
  if (state.status === 'loading') return region(<p data-state-loading="" className="text-sm text-muted-foreground">{t('monitoring:conversion.pendingPolicies.loading')}</p>);
  if (state.status === 'error') return region(
    <LoadErrorState
      error={state.error}
      onRetry={() => setAttempt((n) => n + 1)}
      title={t('monitoring:conversion.pendingPolicies.error')}
      size="sm"
      testId="pending-policies-error"
    />,
  );
  const pending = state.data.pendingPolicies ?? [];
  if (pending.length === 0) return region(<p className="text-sm text-muted-foreground" data-testid="pending-policies-empty">{t('monitoring:conversion.pendingPolicies.empty')}</p>);
  return region(
    <section className="space-y-2">
      <h2 className="text-sm font-semibold">{t('monitoring:conversion.pendingPolicies.title')}</h2>
      <ul className="divide-y rounded-md border bg-card">
        {pending.map((p) => (
          <li key={p.id} data-testid={`pending-policy-${p.id}`} className="px-4 py-3 text-sm">
            <a href={`/configuration-policies/${p.id}#monitors`} className="font-medium underline-offset-2 hover:underline">{p.name}</a>
          </li>
        ))}
      </ul>
    </section>,
  );
}
