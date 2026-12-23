import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type Props = {
  count: number;
  /** The selected update ring, or null for the partner-wide approval. Its name can be unknown. */
  ring: { id: string; name: string | null } | null;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: () => void;
};

/** Asks before a bulk approval and says for whom it counts, as PatchApprovalModal does for one patch. */
export function PatchBulkApproveDialog({ count, ring, isLoading, onClose, onConfirm }: Props) {
  const { t } = useTranslation('patches');
  return (
    <ConfirmDialog
      open
      variant="warning"
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('patchList.bulkApprove.title', { count })}
      message={
        ring
          ? t('patchList.bulkApprove.ringMessage', { ring: ring.name ?? t('patchApprovalModal.confirm.selectedRing') })
          : t('patchList.bulkApprove.partnerMessage')
      }
      confirmLabel={t('patchList.actions.approveCount', { count })}
      confirmTestId="confirm-bulk-approve"
      isLoading={isLoading}
    />
  );
}
