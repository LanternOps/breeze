import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { contracts, invoiceLines, quotes } from '../db/schema';

/** Who reads the records behind an invoice. An absent right names no record of that kind. */
export interface InvoiceSourceReader {
  /** The access rules of the contracts list for this caller; undefined without contracts:read. */
  contractReadable?: SQL[];
  canReadQuotes: boolean;
  allowedSiteIds?: string[];
}

export interface InvoiceSource {
  contracts: { id: string; name: string }[];
  quote: { id: string; quoteNumber: string | null } | null;
}

/**
 * The contracts that an invoice bills and the quote that was converted to it.
 * Decoration of an invoice the caller already got: nothing here grants or
 * refuses access to the invoice, and a record the caller may not open is left
 * out. The site rule of a quote is `assertQuoteAccess`: a quote without a site
 * is not for a site-restricted caller.
 */
export async function readInvoiceSource(
  invoice: { id: string; orgId: string }, reader: InvoiceSourceReader,
): Promise<InvoiceSource> {
  const from: InvoiceSource = { contracts: [], quote: null };
  if (reader.contractReadable) {
    from.contracts = await db.select({ id: contracts.id, name: contracts.name }).from(contracts)
      .where(and(
        eq(contracts.orgId, invoice.orgId),
        inArray(contracts.id, db.select({ id: invoiceLines.sourceContractId }).from(invoiceLines)
          .where(eq(invoiceLines.invoiceId, invoice.id))),
        ...reader.contractReadable,
      ))
      .orderBy(asc(contracts.name), asc(contracts.id));
  }
  const sites = reader.allowedSiteIds;
  if (reader.canReadQuotes && sites?.length !== 0) {
    const [quote] = await db.select({ id: quotes.id, quoteNumber: quotes.quoteNumber }).from(quotes)
      .where(and(
        eq(quotes.convertedInvoiceId, invoice.id),
        eq(quotes.orgId, invoice.orgId),
        sites ? inArray(quotes.siteId, sites) : undefined,
      ))
      .limit(1);
    from.quote = quote ?? null;
  }
  return from;
}
