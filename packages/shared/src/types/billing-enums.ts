/**
 * Single source of truth for the invoice-domain enums. Every layer derives
 * from these tuples: the Drizzle pgEnum (spreads the tuple), the API service
 * types (re-export), the Zod validators (z.enum), and the web + portal UIs.
 * The values and ORDER are load-bearing — they mirror the shipped Postgres
 * enums, so changing order is a breaking DB change, not a refactor.
 */
export const INVOICE_STATUSES = [
  'draft', 'sent', 'partially_paid', 'overdue', 'paid', 'void',
  // #3792: terminal — every payment on the invoice was refunded. Never payable
  // again; re-billing is a new invoice. Appended last
  // (2027-02-10-100500-invoice-status-refunded.sql). DB triggers refuse any
  // transition out of it and any payment against it.
  'refunded',
] as const;

export const PAYMENT_METHODS = [
  'cash', 'check', 'bank_transfer', 'card', 'other', 'ach_debit',
] as const;

export const INVOICE_LINE_SOURCE_TYPES = [
  'time_entry', 'part', 'catalog', 'bundle', 'manual', 'contract',
  // AI chargeback W10 (#7608): source_id = ai_usage_charges.id. Appended last
  // (2026-11-26-100410-invoice-line-source-ai-usage.sql).
  'ai_usage',
] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type InvoiceLineSourceType = (typeof INVOICE_LINE_SOURCE_TYPES)[number];

/** #3205 W07: how a device was counted on the invoice line it is evidence for.
 *  `included` = inside the allowance (or no allowance); `overage` = billed on the
 *  sibling overage line; `flagged` = above the allowance under `flag` mode and
 *  therefore NOT billed. Order mirrors the shipped Postgres enum. */
export const INVOICE_LINE_DEVICE_COUNTED_AS = ['included', 'overage', 'flagged'] as const;
export type InvoiceLineDeviceCountedAs = (typeof INVOICE_LINE_DEVICE_COUNTED_AS)[number];
