import type { useTranslation } from 'react-i18next';
import { showToast } from '../shared/Toast';
import { bulkFieldLabel, type BulkField } from './ticketBulkChange';

/** Aggregate outcome of a POST /tickets/bulk call. */
export interface BulkResult { updated: number; skipped: number; failed: number; total: number; skippedReasons?: Record<string, number> }

/** The ticket had the value already: the page did not send it, or the server did not write it. */
export const UNCHANGED = 'UNCHANGED';

/** Tickets of a selection that a bulk change does not send, and why. */
export interface LeftOut { ids: string[]; reason: typeof UNCHANGED | 'TICKET_MERGED' }

/** The answer over the whole selection: what was not sent counts as skipped. */
export const withLeftOut = (result: BulkResult, { ids, reason }: LeftOut): BulkResult => (ids.length === 0 ? result : {
  ...result,
  skipped: result.skipped + ids.length,
  total: result.total + ids.length,
  skippedReasons: { ...result.skippedReasons, [reason]: (result.skippedReasons?.[reason] ?? 0) + ids.length },
});

type TFunction = ReturnType<typeof useTranslation>['t'];

// Human-readable labels for bulk-skip reason codes returned by POST /tickets/bulk.
function skipReasonLabel(code: string, t: TFunction): string {
  const labels: Record<string, string> = {
    OUT_OF_SCOPE: t('tickets:ticketsPage.bulk.reason.outOfScope'),
    INVALID_TRANSITION: t('tickets:ticketsPage.bulk.reason.invalidTransition'),
    ASSIGNEE_NOT_FOUND: t('tickets:ticketsPage.bulk.reason.assigneeNotFound'),
    ASSIGNEE_WRONG_PARTNER: t('tickets:ticketsPage.bulk.reason.assigneeWrongPartner'),
    CONCURRENT_MODIFICATION: t('tickets:ticketsPage.bulk.reason.concurrentModification'),
    TICKET_PARTNER_UNRESOLVABLE: t('tickets:ticketsPage.bulk.reason.ticketPartnerUnresolvable'),
    TICKET_MERGED: t('tickets:ticketsPage.bulk.reason.ticketMerged'),
    ASSIGNEE_NOT_ELIGIBLE: t('tickets:ticketsPage.bulk.reason.assigneeNotEligible'),
    CATEGORY_NOT_FOUND: t('tickets:ticketsPage.bulk.reason.categoryNotFound'),
    CATEGORY_WRONG_PARTNER: t('tickets:ticketsPage.bulk.reason.categoryWrongPartner'),
    [UNCHANGED]: t('tickets:ticketsPage.bulk.reason.unchanged'),
    OTHER: t('tickets:ticketsPage.bulk.reason.other'),
  };
  return labels[code] ?? labels.OTHER!;
}

/** The text for a change refused as a whole because of its category; undefined for any other code. */
export const categoryRefusal = (code: string, t: TFunction): string | undefined =>
  (code === 'CATEGORY_NOT_FOUND' || code === 'CATEGORY_WRONG_PARTNER' ? t('tickets:ticketsPage.bulk.categoryRefused') : undefined);

// Shared toast for a POST /tickets/bulk aggregate result. It names the field
// that was changed, or says "deleted" when `field` is null. Failures are
// reported distinctly from skips: "skipped" implies pre-validation, "failed"
// means the write itself errored.
export function showBulkOutcomeToast(result: BulkResult, field: BulkField | null, t: TFunction): void {
  const { updated, skipped, failed, skippedReasons } = result;
  const verb = field ? t('tickets:ticketsPage.bulk.updatedPast') : t('tickets:ticketsPage.bulk.deletedPast');
  const named = (outcome: string): string =>
    (field ? t('tickets:ticketsPage.bulk.fieldOutcome', { field: bulkFieldLabel(field, t), outcome }) : outcome);
  if (skipped + failed > 0) {
    const reasons = Object.entries(skippedReasons ?? {})
      .map(([code, n]) => t('tickets:ticketsPage.bulk.reasonCount', { count: n, reason: skipReasonLabel(code, t) }))
      .join(', ');
    showToast({
      type: 'warning',
      message: named(t('tickets:ticketsPage.bulk.partialToast', {
        updated,
        verb,
        skipped,
        failedSuffix: failed ? t('tickets:ticketsPage.bulk.failedSuffix', { failed }) : '',
        reasonsSuffix: reasons ? t('tickets:ticketsPage.bulk.reasonsSuffix', { reasons }) : '',
      })),
    });
  } else {
    showToast({ type: 'success', message: named(t('tickets:ticketsPage.bulk.successToast', { updated, verb })) });
  }
}
