import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { invoiceFilterParams, invoiceFilterSupports, invoiceLegacyKeys } from './invoiceListFilter';

const all = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const status = (value: string): FilterCondition => ({ field: 'status', operator: 'equals', value });
const issued = (operator: FilterCondition['operator'], value: FilterCondition['value']): FilterCondition => ({ field: 'issueDate', operator, value });
const supports = invoiceFilterSupports('no');

describe('the filter of the invoice list', () => {
  it.each<[string, FilterConditionGroup, object]>([
    ['a status', all(status('overdue')), { status: 'overdue' }],
    ['what is outstanding', all(status('open')), { status: 'open' }],
    ['issued and not emailed', all(status('issued_not_emailed')), { status: 'issued_not_emailed' }],
    ['"Sent", the rows that say so', all(status('sent')), { status: 'issued_emailed' }],
    ['a first day', all(issued('greaterThanOrEquals', '2026-03-01')), { from: '2026-03-01' }],
    ['a last day', all(issued('lessThanOrEquals', '2026-03-31')), { to: '2026-03-31' }],
    ['a status and both days', all(status('sent'), issued('greaterThanOrEquals', '2026-03-01'), issued('lessThanOrEquals', '2026-03-31')), { status: 'issued_emailed', from: '2026-03-01', to: '2026-03-31' }],
    ['a range', all(issued('between', { from: '2026-03-01', to: '2026-03-31' })), { from: '2026-03-01', to: '2026-03-31' }],
  ])('%s is what the server is asked for', (_what, filter, params) => {
    expect(supports(filter)).toEqual({ ok: true });
    expect(invoiceFilterParams(filter)).toEqual(params);
  });

  it.each<[string, FilterConditionGroup]>([
    ['two statuses', all(status('sent'), status('paid'))],
    ['either of two', { operator: 'OR', conditions: [status('sent'), issued('lessThanOrEquals', '2026-03-31')] }],
    ['not a status', all({ field: 'status', operator: 'notEquals', value: 'sent' })],
    ['a status that does not exist', all(status('nope'))],
    ['two first days', all(issued('greaterThanOrEquals', '2026-03-01'), issued('greaterThanOrEquals', '2026-04-01'))],
    ['a first day beside a range', all(issued('greaterThanOrEquals', '2026-03-01'), issued('between', { from: '2026-03-01', to: '2026-03-31' }))],
    ['a day that does not exist', all(issued('lessThanOrEquals', '2026-02-30'))],
    ['a field the server does not filter', all({ field: 'total', operator: 'equals', value: '1' })],
    ['a group', all(all(status('sent')))],
  ])('%s is refused, never left out', (_what, filter) => {
    expect(supports(filter).ok).toBe(false);
  });
});

it('a day that is none: unreadable on the own page, left out inside a record', () => {
  expect(invoiceLegacyKeys('').from!(['2026-02-30'])).toBeNull();
  expect(invoiceLegacyKeys('invoices.')['invoices.from']!(['2026-02-30'])).toBeUndefined();
});

describe('the words for an issued invoice', () => {
  const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'];
  // "Sent" means that sending was started; it can be without an email (no billing contact), so neither word speaks of one.
  it.each(LOCALES)('%s: the filter names the rows by the word they show, and promises no email', (locale) => {
    const billing = JSON.parse(readFileSync(resolve(process.cwd(), `src/locales/${locale}/billing.json`), 'utf8'));
    const label: string = billing.invoicesPage.filters.issuedNotSent;
    expect(label.startsWith(`${billing.invoice.status.issued}, `)).toBe(true);
    expect(label.toLowerCase()).toContain(billing.invoice.status.sent.toLowerCase().slice(0, 5));
    expect(label).not.toMatch(/mail|correo|courriel|posta/i);
  });
});
