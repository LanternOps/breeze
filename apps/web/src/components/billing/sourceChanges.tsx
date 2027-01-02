import type { TFunction } from 'i18next';
import { formatNumber } from '../../lib/i18n/format';
import { formatMoney } from './invoiceTypes';

/** One line of a draft whose time entry or part says something else now, as GET /invoices/:id/time-changes names it. */
export interface SourceChange {
  lineId: string;
  sourceType: 'time_entry' | 'part';
  /** `gone`: deleted or with another customer. `no_rate`: billable, but without a rate. */
  kind: 'changed' | 'not_billable' | 'no_rate' | 'gone';
  /** False: the invoice cannot be issued with this line, so it can only come off. */
  keepable: boolean;
  description: string | null;
  workDate: string | null;
  lineQuantity: string;
  /** Null from an API that compares hours only. */
  lineUnitPrice: string | null;
  lineTotal: string;
  /** All three null: taking it over removes the line. */
  sourceQuantity: string | null;
  sourceUnitPrice: string | null;
  sourceTotal: string | null;
}

/** A line as the API before `changes` names it: only its hours are compared. */
export interface TimeChange {
  lineId: string;
  description: string | null;
  workDate: string | null;
  lineQuantity: string;
  lineTotal: string;
  entryQuantity: string;
  entryTotal: string;
}

export type ShownSourceChange = Pick<SourceChange, 'lineId' | 'kind' | 'lineQuantity' | 'lineUnitPrice' | 'lineTotal' | 'sourceQuantity' | 'sourceUnitPrice' | 'sourceTotal'>;
/** The answer that goes with the issue: the server issues only when exactly this is still so. */
export interface SourceChangesAnswer { kept: ShownSourceChange[]; taken: ShownSourceChange[] }

export const shownChange = ({ lineId, kind, lineQuantity, lineUnitPrice, lineTotal, sourceQuantity, sourceUnitPrice, sourceTotal }: SourceChange): ShownSourceChange =>
  ({ lineId, kind, lineQuantity, lineUnitPrice, lineTotal, sourceQuantity, sourceUnitPrice, sourceTotal });

export const fromHours = (line: TimeChange): SourceChange => ({
  lineId: line.lineId, sourceType: 'time_entry', kind: 'changed', keepable: true, description: line.description, workDate: line.workDate,
  lineQuantity: line.lineQuantity, lineUnitPrice: null, lineTotal: line.lineTotal,
  sourceQuantity: line.entryQuantity, sourceUnitPrice: null, sourceTotal: line.entryTotal,
});

/** What one side bills: hours or a number of parts with the amount, and the price of one where it is known. */
export function sourceValue(t: TFunction, change: SourceChange, side: 'line' | 'source', currency: string | undefined): { amount: string; price: string | null } {
  const [quantity, unitPrice, total] = side === 'line'
    ? [change.lineQuantity, change.lineUnitPrice, change.lineTotal]
    : [change.sourceQuantity, change.sourceUnitPrice, change.sourceTotal];
  if (quantity === null || total === null) {
    return {
      amount: change.kind === 'gone' ? t('billing:invoiceActions.timeChanges.gone')
        : change.kind === 'no_rate' ? t('billing:invoiceActions.timeChanges.noRate') : t('billing:invoiceActions.timeChanges.notBillable'),
      price: null,
    };
  }
  const money = (value: string) => (currency ? formatMoney(value, currency) : value);
  const count = formatNumber(Number(quantity), { maximumFractionDigits: 2 });
  return {
    amount: change.sourceType === 'part' ? `${count} (${money(total)})` : t('billing:invoiceActions.timeChanges.hours', { hours: count, amount: money(total) }),
    price: unitPrice === null ? null : t('billing:invoiceActions.timeChanges.price', { price: money(unitPrice) }),
  };
}

/** What happens to a line that has nothing to take over; null for one that only changed. */
export function comesOffText(t: TFunction, change: SourceChange): string | null {
  if (!change.keepable) return t('billing:invoiceActions.timeChanges.mustComeOff');
  return change.sourceTotal === null ? t('billing:invoiceActions.timeChanges.comesOff') : null;
}

/** The lines whose tick starts empty: taking them over would raise the price of one, which may be a discount typed on the draft. */
export const startsUnticked = (lines: readonly SourceChange[]): Set<string> => new Set(lines
  .filter((l) => l.lineUnitPrice !== null && l.sourceUnitPrice !== null && Number(l.sourceUnitPrice) > Number(l.lineUnitPrice))
  .map((l) => l.lineId));
