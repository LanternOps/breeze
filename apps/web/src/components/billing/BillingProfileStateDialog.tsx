import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { BillingProfileUsage, useBillingProfileUsage } from './billingProfileUsage';

interface Props {
  profile: { id: string; name: string; isActive: boolean };
  onClose: () => void;
  onConfirm: () => void;
}

/**
 * Asks before a billing profile is archived, or an archived one restored: an
 * organization keeps its assignment through an archive, so both change its rates.
 */
export default function BillingProfileStateDialog({ profile, onClose, onConfirm }: Props) {
  const { t } = useTranslation('billing');
  const state = useBillingProfileUsage(profile.id);
  const archive = profile.isActive;
  const name = archive ? 'archive' : 'restore';
  const title = archive ? t('rates.archiveTitle') : t('rates.restoreTitle');

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      title={title}
      message={archive ? t('rates.archiveConfirm', { name: profile.name }) : t('rates.restoreConfirm', { name: profile.name })}
      confirmLabel={archive ? t('rates.archive') : t('rates.restore')}
      variant="warning"
      confirmDisabled={state.usage === null}
      confirmTestId={`billing-profile-${name}-confirm`}
      dialogTestId={`billing-profile-${name}-dialog`}
    >
      <BillingProfileUsage
        state={state}
        label={title}
        failedText={archive ? t('rates.archiveUsageFailed') : t('rates.usageFailed')}
        lead={(count) => (archive ? t('rates.archiveUsedBy', { count }) : t('rates.restoreUsedBy', { count }))}
        errorTestId={`billing-profile-${name}-load-error`}
      />
    </ConfirmDialog>
  );
}
