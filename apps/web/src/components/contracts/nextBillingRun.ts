import type { ContractLine, ContractSummary } from '../../lib/api/contracts';

function addMonthsClamped(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return first.toISOString().slice(0, 10);
}

export type BillingRunOutlook =
  | { kind: 'draft' | 'issue'; periodStart: string; periodEnd: string }
  | { kind: 'notDue'; date: string }
  | { kind: 'renewal' | 'expires'; date: string }
  | { kind: 'noLines' }
  | { kind: 'unknown' };

/**
 * What "Generate invoice now" will do, for the question before it. Mirrors the
 * order of checks in the API's `generateDueInvoice` (and `billingRunPeriods`).
 * Only wording: the server decides, and its answer is what the page reports.
 */
export function billingRunOutlook(
  contract: ContractSummary,
  lines: ContractLine[],
  today = new Date().toISOString().slice(0, 10),
): BillingRunOutlook {
  const { nextBillingAt, startDate, endDate, intervalMonths } = contract;
  if (!nextBillingAt || !startDate || !(intervalMonths >= 1)) return { kind: 'unknown' };
  if (nextBillingAt > today) return { kind: 'notDue', date: nextBillingAt };
  let index = 0;
  while (addMonthsClamped(startDate, intervalMonths * (index + 1)) <= nextBillingAt) index += 1;
  if (contract.billingTiming === 'arrears') index = Math.max(0, index - 1);
  const periodStart = addMonthsClamped(startDate, intervalMonths * index);
  const periodEnd = addMonthsClamped(startDate, intervalMonths * (index + 1));
  if (endDate && periodStart >= endDate) {
    const renews = contract.autoRenew && (contract.renewalTermMonths ?? 0) > 0;
    return { kind: renews ? 'renewal' : 'expires', date: endDate };
  }
  if (!lines.some((l) => !(l.lineType === 'hour_block' && l.hourBlockRetiredAt))) return { kind: 'noLines' };
  return { kind: contract.autoIssue ? 'issue' : 'draft', periodStart, periodEnd };
}
