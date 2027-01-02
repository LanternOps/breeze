import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { PatchTitles } from './PatchTitles';
import { formatNumber } from '@/lib/i18n/format';

/** The body of the decline request: every ring, one ring, or (empty) the partner-wide decision. */
export type DeclineScope = { allRings: true } | { ringId?: string };

type Props = {
  count: number;
  titles: readonly string[];
  /** How many ticks are gone since they were set; said in the question. */
  lost: number;
  /** How many of them are approved now: their approvals are what a decline clears. */
  approvedCount: number;
  /** The selected update ring, or null for the partner-wide decision. Its name can be unknown. */
  ring: { id: string; name: string | null } | null;
  isLoading: boolean;
  onClose: () => void;
  onConfirm: (scope: DeclineScope) => void;
};

/**
 * Asks before a bulk decline, with the choice PatchApprovalModal gives for one
 * patch: this scope, or every ring (#5585). Mount it when it opens, so that the
 * choice starts from the ticked patches: every ring as soon as one is approved,
 * because a decline in one ring leaves the approvals of the others in force.
 * The newest decision wins (`patchManualDecisions.ts`): a partner-wide decline
 * overrides older ring approvals, and any decline blocks installing by hand.
 */
export function PatchBulkDeclineDialog({ count, titles, lost, approvedCount, ring, isLoading, onClose, onConfirm }: Props) {
  const { t } = useTranslation('patches');
  const [allRings, setAllRings] = useState(approvedCount > 0);
  // The text and the request come from this one value.
  const scope: DeclineScope = allRings ? { allRings: true } : ring ? { ringId: ring.id } : {};
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={() => onConfirm(scope)}
      title={count === 1 ? t('patchList.bulkDecline.titleOne', { count }) : t('patchList.bulkDecline.titleMany', { count, formatted: formatNumber(count) })}
      message={
        'allRings' in scope
          ? t('patchList.bulkDecline.allRingsMessage')
          : scope.ringId !== undefined
            ? t('patchList.bulkDecline.ringMessage', { ring: ring?.name ?? t('patchApprovalModal.confirm.selectedRing') })
            : t('patchList.bulkDecline.partnerMessage')
      }
      confirmLabel={t('patchList.actions.declineCount', { count, formatted: formatNumber(count) })}
      confirmTestId="confirm-bulk-decline"
      isLoading={isLoading}
    >
      <PatchTitles titles={titles} lost={lost} />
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
