import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { PatchTitles } from './PatchTitles';
import { formatNumber } from '@/lib/i18n/format';

type Props = {
  count: number;
  titles: readonly string[];
  /** How many ticks are gone since they were set; said in the question. */
  lost: number;
  /** The deferred ones among them, by when each deferral ends (ISO; null: no end date). */
  deferredUntil: ReadonlyArray<string | null>;
  /** The selected update ring, or null for the partner-wide approval. Its name can be unknown. */
  ring: { id: string; name: string | null } | null;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
};

/** Asks before a bulk approval and says for whom it counts, as PatchApprovalModal does for one patch. */
export function PatchBulkApproveDialog({ count, titles, lost, deferredUntil, ring, isLoading, onClose, onConfirm }: Props) {
  const { t } = useTranslation('patches');
  const ends = deferredUntil.flatMap((end) => (end ? [Date.parse(end)] : []));
  const deferred = deferredUntil.length;
  return (
    <ConfirmDialog
      open
      variant="warning"
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('patchList.bulkApprove.title', { count, formatted: formatNumber(count) })}
      message={
        ring
          ? t('patchList.bulkApprove.ringMessage', { ring: ring.name ?? t('patchApprovalModal.confirm.selectedRing') })
          : t('patchList.bulkApprove.partnerMessage')
      }
      confirmLabel={t('patchList.actions.approveCount', { count, formatted: formatNumber(count) })}
      confirmTestId="confirm-bulk-approve"
      isLoading={isLoading}
    >
      <PatchTitles titles={titles} lost={lost} />
      {deferred > 0 && (
        <p data-testid="bulk-approve-deferred" className="mt-3 text-sm text-muted-foreground">
          {ends.length < deferred
            ? t('patchList.bulkApprove.deferredUndated', { count: deferred })
            : t('patchList.bulkApprove.deferredUntil', { count: deferred, date: formatDateTime(new Date(Math.max(...ends)).toISOString()) })}
        </p>
      )}
    </ConfirmDialog>
  );
}
