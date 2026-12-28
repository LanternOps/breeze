import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, numeric, char, timestamp, index, uniqueIndex, foreignKey, check } from 'drizzle-orm/pg-core';
import { organizations } from './orgs';
import { invoices } from './invoices';
import { invoiceStripePayments } from './stripePayments';

/**
 * #3792: one row per refund applied to an invoice (migration
 * 2027-02-10-100510-invoice-refunds-terminal-guards.sql). A refund used to be
 * visible only as a reduced or deleted payment; this keeps the history a later
 * credit / credit-note feature builds on.
 *
 * Written by the Stripe reversal path (stripeReversalState.applyStripeFinancialEvent),
 * one row per applied financial event that raised the refunded high-water mark.
 */
export const invoiceRefunds = pgTable('invoice_refunds', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  invoiceId: uuid('invoice_id').notNull(),
  invoiceStripePaymentId: uuid('invoice_stripe_payment_id'),
  /** Principal returned against the invoice (invoice currency, major units). 0 for a fee-only refund. */
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  /** What Stripe refunded for this record, fee included, in minor units. */
  grossAmountMinor: numeric('gross_amount_minor', { precision: 20, scale: 0 }).notNull(),
  currencyCode: char('currency_code', { length: 3 }).notNull(),
  /** Stripe's refund reason when the refund could be identified. */
  reason: text('reason'),
  /** Null when the event's refund could not be attributed to exactly one Stripe refund. */
  stripeRefundId: text('stripe_refund_id'),
  stripeChargeId: text('stripe_charge_id'),
  /** The applied stripe_financial_events row; null only for migration-backfilled history. */
  stripeEventId: text('stripe_event_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('invoice_refunds_invoice_idx').on(t.invoiceId),
  index('invoice_refunds_org_idx').on(t.orgId),
  index('invoice_refunds_mapping_idx').on(t.invoiceStripePaymentId),
  uniqueIndex('invoice_refunds_stripe_event_uq').on(t.stripeEventId).where(sql`${t.stripeEventId} IS NOT NULL`),
  check('invoice_refunds_amount_chk', sql`${t.amount} >= 0`),
  check('invoice_refunds_gross_chk', sql`${t.grossAmountMinor} > 0`),
  foreignKey({ name: 'invoice_refunds_invoice_org_fk', columns: [t.invoiceId, t.orgId], foreignColumns: [invoices.id, invoices.orgId] }).onDelete('cascade'),
  foreignKey({ name: 'invoice_refunds_mapping_org_fk', columns: [t.invoiceStripePaymentId, t.orgId], foreignColumns: [invoiceStripePayments.id, invoiceStripePayments.orgId] }).onDelete('cascade'),
]);
