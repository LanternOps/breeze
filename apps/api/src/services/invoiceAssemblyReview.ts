/** Reads about an invoice before a person decides about it. Nothing here bills, releases or changes a record. */
import { and, asc, eq, exists, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { contractBillingPeriods, invoiceLines, invoices } from '../db/schema';
import { invoiceAccessConditions } from './invoiceListQuery';
import type { InvoiceActor } from './invoiceTypes';

/**
 * Which of these invoices are drafts of a contract: deleting one leaves its
 * period billed. Told by their contract lines, since the draft that replaces a
 * voided invoice and the one for hours over a block hold no billing period; the
 * period counts for a draft whose contract lines were removed.
 */
export async function draftsOfContracts(ids: readonly string[], actor: InvoiceActor): Promise<string[]> {
  const rows = await db.select({ id: invoices.id }).from(invoices).where(and(
    inArray(invoices.id, [...ids]), eq(invoices.status, 'draft'), ...invoiceAccessConditions({}, actor),
    or(
      exists(db.select({ one: sql`1` }).from(invoiceLines).where(and(eq(invoiceLines.invoiceId, invoices.id), eq(invoiceLines.sourceType, 'contract')))),
      exists(db.select({ one: sql`1` }).from(contractBillingPeriods).where(eq(contractBillingPeriods.invoiceId, invoices.id))),
    ),
  )).orderBy(asc(invoices.id));
  return rows.map((r) => r.id);
}
