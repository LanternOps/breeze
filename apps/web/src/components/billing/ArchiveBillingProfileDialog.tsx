import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';

interface Props {
  profile: { id: string; name: string };
  onClose: () => void;
  onConfirm: () => void;
}

/**
 * Asks before a billing profile is archived and names the organizations that
 * lose it. Mounted while it is open, so each opening reads them anew.
 */
export default function ArchiveBillingProfileDialog({ profile, onClose, onConfirm }: Props) {
  const { t } = useTranslation('billing');
  const [organizations, setOrganizations] = useState<{ id: string; name: string }[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    setOrganizations(null);
    try {
      const response = await fetchWithAuth(`/billing-profiles/${profile.id}/organizations`);
      const body = response.ok ? await response.json() : null;
      if (!Array.isArray(body?.organizations)) throw new Error('Organizations unavailable');
      setOrganizations(body.organizations);
    } catch {
      setFailed(true);
    }
  }, [profile.id]);
  useEffect(() => { void load(); }, [load]);

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('rates.archiveTitle')}
      message={t('rates.archiveConfirm', { name: profile.name })}
      confirmLabel={t('rates.archive')}
      variant="warning"
      confirmDisabled={organizations === null}
      confirmTestId="billing-profile-archive-confirm"
      dialogTestId="billing-profile-archive-dialog"
    >
      <StateRegion label={t('rates.archiveTitle')} className="text-sm">
        {failed ? (
          <ErrorState
            size="sm"
            message={t('rates.archiveUsageFailed')}
            onRetry={() => void load()}
            testId="billing-profile-archive-load-error"
          />
        ) : organizations === null ? (
          <p data-state-loading="" className="text-muted-foreground">{t('common:states.loading')}</p>
        ) : organizations.length === 0 ? (
          <p>{t('rates.archiveUnused')}</p>
        ) : (
          <>
            <p className="font-medium">{t('rates.archiveUsedBy', { count: organizations.length })}</p>
            <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5">
              {organizations.map((org) => <li key={org.id}>{org.name}</li>)}
            </ul>
          </>
        )}
      </StateRegion>
    </ConfirmDialog>
  );
}
