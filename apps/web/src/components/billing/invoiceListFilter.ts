// What the filter of the invoice list means to GET /invoices: one status, and
// one first and one last day of issue (both included).
import type { TFunction } from 'i18next';
import { INVOICE_STATUSES, type FilterCondition, type FilterConditionGroup, type FilterFieldDefinition } from '@breeze/shared';
import { dateInputValue } from '../../lib/filterDateTime';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey, LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports } from '../shared/filter/types';
import { legacyStatus, statusField } from './shared/statusFilter';

export interface InvoiceFilterParams { status?: string; from?: string; to?: string }

export const invoiceStatusLabel = (t: TFunction<'billing'>, status: string): string => t(/* i18n-dynamic */ `billing:invoice.status.${status}`);

/** The state as the list names it: "Sent" only once it went out; issued without an email it is "Issued". */
export const invoiceStateLabel = (t: TFunction<'billing'>, invoice: { status: string; sentAt?: string | null }): string => (
  invoice.status === 'sent' && !invoice.sentAt ? t('billing:invoice.status.issued') : invoiceStatusLabel(t, invoice.status)
);

/** An invoice where its name stands alone: a draft without a number by the start of its id, so that two can be told apart. */
export const invoiceName = (t: TFunction<'billing'>, invoice: { id: string; invoiceNumber?: string | null }): string =>
  invoice.invoiceNumber ?? `${t('billing:invoicesPage.table.draftInvoice')} ${invoice.id.slice(0, 8)}`;

export function invoiceFilterFields(t: TFunction<'billing'>): FilterFieldDefinition[] {
  return [
    statusField(INVOICE_STATUSES, (status) => invoiceStatusLabel(t, status), t('common:labels.status'), t('billing:invoicesPage.title')),
    {
      key: 'issueDate', label: t('billing:invoicesPage.table.issued'), category: 'billing', categoryLabel: t('billing:invoicesPage.title'),
      type: 'date', operators: ['greaterThanOrEquals', 'lessThanOrEquals', 'between'],
    },
  ];
}

/** The parameters one condition stands for; null when the endpoint has none for it. */
function paramsOf({ field, operator, value }: FilterCondition): InvoiceFilterParams | null {
  if (field === 'status') return operator === 'equals' && (INVOICE_STATUSES as readonly unknown[]).includes(value) ? { status: String(value) } : null;
  if (field !== 'issueDate') return null;
  if (operator === 'between') {
    const range = (typeof value === 'object' && value !== null ? value : {}) as { from?: unknown; to?: unknown };
    const [from, to] = [dateInputValue(range.from), dateInputValue(range.to)];
    return from && to ? { from, to } : null;
  }
  const day = dateInputValue(value);
  if (day && operator === 'greaterThanOrEquals') return { from: day };
  if (day && operator === 'lessThanOrEquals') return { to: day };
  return null;
}

/** One rule for what the bar offers and what the list accepts. `reason` is translated. */
export const invoiceFilterSupports = (reason: string): FilterSupports => (filter) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  if (isAnyOf(filter)) unsupported.push({ path: [], reason });
  const taken = new Set<string>();
  filter.conditions.forEach((condition, index) => {
    const params = isGroup(condition) ? null : paramsOf(condition);
    const names = Object.keys(params ?? {});
    if (params === null || names.some((name) => taken.has(name))) unsupported.push({ path: [index], reason });
    names.forEach((name) => taken.add(name));
  });
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** The parameters of a filter that `invoiceFilterSupports` takes. */
export const invoiceFilterParams = (filter: FilterConditionGroup | null): InvoiceFilterParams =>
  Object.assign({}, ...(filter?.conditions ?? []).map((c) => (isGroup(c) ? {} : paramsOf(c) ?? {})));

/**
 * The list's links from before `filters`. A day that is none: the list's own
 * page sent it and showed the server's refusal, so the list holds; inside an
 * organization's record it was left out.
 */
export function invoiceLegacyKeys(prefix: string): LegacyFilterKeys {
  const day = (operator: 'greaterThanOrEquals' | 'lessThanOrEquals'): LegacyFilterKey => ([value]) => {
    if (value === undefined) return undefined;
    if (dateInputValue(value) !== value) return prefix ? undefined : null;
    return { field: 'issueDate', operator, value };
  };
  return {
    [`${prefix}status`]: legacyStatus(INVOICE_STATUSES),
    [`${prefix}from`]: day('greaterThanOrEquals'),
    [`${prefix}to`]: day('lessThanOrEquals'),
  };
}
