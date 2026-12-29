import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { useUnsavedGuard } from '../../settings/partnerSettings/useUnsavedGuard';

/** The question before unsaved text of a delivery form is lost, also when the person leaves the page. */
export function DiscardQuestion({ title, unsaved, open, onStay, onDiscard, testId }: {
  title: string; unsaved: boolean; open: boolean; onStay: () => void; onDiscard: () => void; testId: string;
}) {
  const { t } = useTranslation('alerts');
  useUnsavedGuard(unsaved, `${title} ${t('deliveryPage.discardMessage')}`);
  return (
    <ConfirmDialog
      open={open} onClose={onStay} onConfirm={onDiscard} variant="warning"
      dialogTestId={`${testId}-dialog`} confirmTestId={`${testId}-confirm`}
      title={title} message={t('deliveryPage.discardMessage')} confirmLabel={t('deliveryPage.discardConfirm')}
    />
  );
}

/** The address names a record that has no form here. */
export function LinkFailed({ message, testId }: { message: string; testId: string }) {
  return <p role="alert" data-testid={testId} className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">{message}</p>;
}
