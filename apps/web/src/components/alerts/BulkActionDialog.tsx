import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import type { Alert } from './AlertList';
import SuppressAlertDialog from './SuppressAlertDialog';

type BulkActionDialogProps = {
  action: string;
  /** The alerts as they were when the question was asked. */
  asked: Alert[];
  /** The alerts of the list now; it can be read again behind the question. */
  listed: Alert[];
  /** The alerts on screen; the question says how many of its alerts are not among them. */
  onPage: Alert[];
  disabled?: boolean;
  /** Resolve only the alerts whose device is still offline at the write. */
  onlyIfStale?: boolean;
  onCancel: () => void;
  /** Receives only the alerts that are still as they were. */
  onConfirm: (unchanged: Alert[], until?: Date | null) => void;
};

/**
 * The question before a bulk action. It is a modal dialog, so the selection
 * cannot change behind it, and an alert that left the list or has another
 * status than when it was asked about is left out: Dismiss is permanent, and
 * the server accepts it from any status.
 */
export default function BulkActionDialog({ action, asked, listed, onPage, disabled = false, onlyIfStale = false, onCancel, onConfirm }: BulkActionDialogProps) {
  const { t } = useTranslation('alerts');
  const unchanged = asked.filter((alert) => listed.some((row) => row.id === alert.id && row.status === alert.status));
  const leftOut = asked.length - unchanged.length;
  const elsewhere = unchanged.filter((alert) => !onPage.some((row) => row.id === alert.id)).length;
  const notice = (
    <>
      {elsewhere > 0 && (
        <span data-testid="bulk-other-pages" className="mt-2 block font-medium">
          {t('alertsPage.bulkOtherPages', { count: elsewhere })}
        </span>
      )}
      {leftOut > 0 && (
        <span role="status" data-testid="bulk-left-out" className="mt-2 block font-medium text-warning-ink">
          {unchanged.length === 0 ? t('alertsPage.bulkNoneLeft') : t('alertsPage.bulkLeftOut', { count: leftOut })}
        </span>
      )}
    </>
  );
  const nothingToConfirm = unchanged.length === 0;

  if (action === 'suppress') {
    return (
      <SuppressAlertDialog
        alertTitle={(unchanged[0] ?? asked[0])?.title}
        count={unchanged.length || asked.length}
        notice={notice}
        disabled={disabled || nothingToConfirm}
        onCancel={onCancel}
        onConfirm={(until) => onConfirm(unchanged, until)}
      />
    );
  }

  const label = t(/* i18n-dynamic */ `alertsPage.bulkAction.${action}`);
  return (
    <ConfirmDialog
      open
      onClose={onCancel}
      onConfirm={() => onConfirm(unchanged)}
      variant={action === 'dismiss' ? 'destructive' : 'warning'}
      title={t('alertsPage.bulkConfirmQuestion', { action: label, count: unchanged.length || asked.length })}
      message={(
        <>
          {action === 'dismiss' && t('alertsPage.dismissedAlertsAreHiddenWarranty')}
          {action === 'resolve' && t('alertActions.resolvedStaysResolved')}
          {action === 'resolve' && onlyIfStale && (
            <span data-testid="bulk-stale-note" className="mt-2 block">{t('alertStale.bulkResolve')}</span>
          )}
          {notice}
        </>
      )}
      confirmLabel={label}
      confirmDisabled={disabled || nothingToConfirm}
      confirmTestId="bulk-confirm"
    />
  );
}
