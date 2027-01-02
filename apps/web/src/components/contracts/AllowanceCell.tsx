import { useTranslation } from 'react-i18next';
import type { ContractEstimateLine, ContractLine, OverageSummary } from '../../lib/api/contracts';
import { quantityText } from '../billing/shared/format';
import { AUTO_QTY_TYPES } from './lineTypes';

/**
 * #3205 W04 (#4607): the quantity cell body for both contract tables. Five
 * states, so the operator can always tell an allowance from a raw count:
 *   no allowance          -> exactly as before (live count, manual qty, or 1)
 *   allowance, no estimate-> "25 included" from the row alone (never blank)
 *   within the allowance  -> "18 of 25 included"
 *   over, bill            -> "25 included · 3 over (billed)"
 *   over, flag            -> the same, amber, "(flagged)"
 */
export default function AllowanceCell(
  { line, estimate }: { line: ContractLine; estimate?: ContractEstimateLine },
) {
  const { t } = useTranslation('billing');
  // W02: a group line whose group was deleted has no resolvable quantity at all.
  if (estimate?.unresolved === 'group_deleted') {
    return <span data-testid="allowance-group-deleted">{t('contracts.shared.values.groupDeleted')}</span>;
  }
  // #4693: a missing stamped site is equally unresolved. Naming the scope is
  // what keeps this state visibly distinct from a deliberately org-wide line.
  if (estimate?.unresolved === 'site_deleted') {
    return (
      <span data-testid="allowance-site-deleted">
        {t('contracts.shared.values.siteDeletedNamed', { name: line.siteName ?? '' })}
      </span>
    );
  }

  // #9664: a manual line with no quantity is unresolved — generation refuses
  // it, so the cell must not read as a billable "0".
  if (estimate?.unresolved === 'manual_quantity_missing') {
    return <span data-testid="allowance-manual-quantity-missing">{t('contracts.shared.values.manualQuantityMissing')}</span>;
  }

  // #4547: a block's quantity cell is its entitlement, not a counted-vs-included figure
  // (the live balance lives in the estimate's hourBlock and the detail panel).
  if (line.lineType === 'hour_block') {
    return <span data-testid="allowance-hour-block">{t('contracts.hourBlock.row.perPeriod', { hours: quantityText(line.includedQuantity ?? 0) })}</span>;
  }

  const base = AUTO_QTY_TYPES.has(line.lineType)
    ? (estimate ? quantityText(estimate.quantity) : <span className="text-muted-foreground">{t('contracts.shared.values.auto')}</span>)
    : (line.lineType === 'manual' ? quantityText(line.manualQuantity ?? '0') : '1');

  if (line.includedQuantity == null) return <>{base}</>;
  const included = quantityText(line.includedQuantity);

  if (!estimate) {
    return <span data-testid="allowance-included-only">{t('contracts.shared.allowance.includedOnly', { included })}</span>;
  }
  if (estimate.overage <= 0) {
    return (
      <span data-testid="allowance-within">
        {t('contracts.shared.allowance.includedOf', { counted: quantityText(estimate.counted), included })}
      </span>
    );
  }
  const flagged = estimate.overageMode === 'flag';
  return (
    <span
      data-testid={flagged ? 'allowance-over-flagged' : 'allowance-over-billed'}
      className={flagged ? 'text-warning-ink' : undefined}
    >
      {t(/* i18n-dynamic */ flagged ? 'contracts.shared.allowance.overFlagged' : 'contracts.shared.allowance.overBilled',
        { included, overage: quantityText(estimate.overage) })}
    </span>
  );
}

/**
 * The contract-level digest, rendered directly under <DeviceCoverageNotice /> in
 * both estimate panels. Flagged entries are amber (money left on the table that
 * only a human can act on); billed entries are muted (already on the invoice).
 */
export function OverageNotice({ overages }: { overages: OverageSummary[] | undefined }) {
  const { t } = useTranslation('billing');
  if (!overages || overages.length === 0) return null;
  return (
    <div className="mt-2 space-y-1">
      {overages.map((o) => (
        <p
          key={o.contractLineId}
          data-testid={o.mode === 'flag' ? 'contract-overage-flagged' : 'contract-overage-billed'}
          className={o.mode === 'flag'
            ? 'rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
            : 'text-xs text-muted-foreground'}
        >
          {t(/* i18n-dynamic */ o.mode === 'flag' ? 'contracts.shared.overage.flagged' : 'contracts.shared.overage.billed',
            { description: o.description, included: o.included, overage: o.overage })}
        </p>
      ))}
    </div>
  );
}
