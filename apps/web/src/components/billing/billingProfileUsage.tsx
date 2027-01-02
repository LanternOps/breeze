import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { OrgName } from '../settings/OrgName';

/** `total` counts every organization of the profile, also those the caller cannot see and so not by name. */
type Usage = { organizations: { id: string; name: string }[]; total: number };

/** The organizations that have a billing profile assigned, read anew at each mount. */
export function useBillingProfileUsage(profileId: string) {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    setUsage(null);
    try {
      const response = await fetchWithAuth(`/billing-profiles/${profileId}/organizations`);
      const body = response.ok ? await response.json() : null;
      if (!Array.isArray(body?.organizations) || typeof body.total !== 'number') throw new Error('Organizations unavailable');
      setUsage({ organizations: body.organizations, total: body.total });
    } catch {
      setFailed(true);
    }
  }, [profileId]);
  useEffect(() => { void load(); }, [load]);

  return { usage, failed, load };
}

export function BillingProfileUsage({ state: { usage, failed, load }, label, failedText, lead, errorTestId }: {
  state: ReturnType<typeof useBillingProfileUsage>;
  label: string;
  failedText: string;
  /** The sentence above the names, for a count of at least one. */
  lead: (count: number) => ReactNode;
  errorTestId: string;
}) {
  const { t } = useTranslation('billing');
  return (
    <StateRegion label={label} className="text-sm">
      {failed ? (
        <ErrorState size="sm" message={failedText} onRetry={() => void load()} testId={errorTestId} />
      ) : usage === null ? (
        <p data-state-loading="" className="text-muted-foreground">{t('common:states.loading')}</p>
      ) : usage.total === 0 ? (
        <p>{t('rates.archiveUnused')}</p>
      ) : (
        <>
          <p className="font-medium">{lead(usage.total)}</p>
          <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5">
            {usage.organizations.map((org) => <li key={org.id}><OrgName id={org.id} name={org.name} /></li>)}
            {usage.total > usage.organizations.length && (
              <li>{t('rates.archiveUnnamed', { count: usage.total - usage.organizations.length })}</li>
            )}
          </ul>
        </>
      )}
    </StateRegion>
  );
}
