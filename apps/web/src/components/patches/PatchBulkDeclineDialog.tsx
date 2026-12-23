import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type Props = {
  count: number;
  /** How many of them are approved now: their approvals are what a decline clears. */
  approvedCount: number;
  /** The selected update ring, or null for the partner-wide decision. */
  ringName: string | null;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: (options: { allRings: boolean }) => void;
};

/**
 * Asks before a bulk decline, with the choice PatchApprovalModal gives for one
 * patch: this scope, or every ring (#5585). Mount it when it opens, so that the
 * choice starts from the ticked patches: every ring as soon as one is approved,
 * because a decline in one ring leaves the approvals of the others in force.
 * The newest decision wins (`patchManualDecisions.ts`): a partner-wide decline
 * overrides older ring approvals, and any decline blocks installing by hand.
 */
export function PatchBulkDeclineDialog({ count, approvedCount, ringName, isLoading, onClose, onConfirm }: Props) {
  const { t } = useTranslation('patches');
  const [allRings, setAllRings] = useState(approvedCount > 0);
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={() => onConfirm({ allRings })}
      title={count === 1 ? t('patchList.bulkDecline.titleOne', { count }) : t('patchList.bulkDecline.titleMany', { count })}
      message={
        allRings
          ? t('patchList.bulkDecline.allRingsMessage')
          : ringName !== null
            ? t('patchList.bulkDecline.ringMessage', { ring: ringName })
            : t('patchList.bulkDecline.partnerMessage')
      }
      confirmLabel={t('patchList.actions.declineCount', { count })}
      confirmTestId="confirm-bulk-decline"
      isLoading={isLoading}
    >
      <label htmlFor="patch-bulk-decline-all-rings" className="mt-4 flex items-start gap-2 text-sm">
        <input
          id="patch-bulk-decline-all-rings"
          data-testid="patch-bulk-decline-all-rings"
          type="checkbox"
          checked={allRings}
          onChange={(event) => setAllRings(event.target.checked)}
          disabled={isLoading}
          className="mt-0.5 h-4 w-4 rounded border-muted-foreground/40"
        />
        <span className="font-medium">{t('patchApprovalModal.allRings.label')}</span>
      </label>
    </ConfirmDialog>
  );
}
