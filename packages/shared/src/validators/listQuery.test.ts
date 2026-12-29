import { describe, expect, it } from 'vitest';
import { listContractsQuerySchema } from './contracts';
import { listInvoicesQuerySchema } from './invoices';
import { listQuotesQuerySchema } from './quotes';

describe.each([
  ['invoices', listInvoicesQuerySchema], ['quotes', listQuotesQuerySchema], ['contracts', listContractsQuerySchema],
])('%s list query', (_name, schema) => {
  it('trims the search and keeps its wildcards as typed', () => {
    expect(schema.parse({ search: '  50%_\\ ' })).toMatchObject({ search: '50%_\\' });
  });
  it('refuses a search the database cannot take', () => {
    expect(schema.safeParse({ search: 'a\0b' }).success).toBe(false);
    expect(schema.safeParse({ search: 'x'.repeat(201) }).success).toBe(false);
  });
  it('reads includeTotal=false as false', () => {
    expect(schema.parse({ includeTotal: 'false' })).toMatchObject({ includeTotal: false });
    expect(schema.safeParse({ includeTotal: '1' }).success).toBe(false);
  });
  it('refuses an unknown sort column or direction', () => {
    expect(schema.safeParse({ sort: 'id; drop' }).success).toBe(false);
    expect(schema.safeParse({ dir: 'up' }).success).toBe(false);
  });
});

it('the invoice list refuses a date the database does not know', () => {
  expect(listInvoicesQuerySchema.safeParse({ from: '0000-01-01' }).success).toBe(false);
  expect(listInvoicesQuerySchema.safeParse({ from: '0001-01-01' }).success).toBe(true);
});
