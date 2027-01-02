import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { contractBillingPeriods, contractHourPeriods, contracts, invoiceLines, invoices, quotes } from '../db/schema';

type InvoiceRow = typeof invoices.$inferSelect;
/** The ambient handle or a transaction that holds the invoice row. */
type Reader = Pick<typeof db, 'select'>;

/** A void → reissue chain longer than this is not followed (as in contractBilledFinalTerm.ts). */
const MAX_REISSUE_HOPS = 10;

/** The invoice and those it was reissued from, newest first. Another organization ends the chain. */
async function reissuedFrom(dbc: Reader, invoice: Pick<InvoiceRow, 'id' | 'orgId' | 'replacesInvoiceId'>): Promise<string[]> {
  const ids = [invoice.id];
  let next = invoice.replacesInvoiceId;
  while (next && !ids.includes(next) && ids.length <= MAX_REISSUE_HOPS) {
    const [row] = await dbc.select({ id: invoices.id, replacesInvoiceId: invoices.replacesInvoiceId }).from(invoices)
      .where(and(eq(invoices.id, next), eq(invoices.orgId, invoice.orgId))).limit(1);
    if (!row) break;
    ids.push(row.id);
    next = row.replacesInvoiceId;
  }
  return ids;
}

/** Whether an accepted quote was converted to this invoice, or to one that it was reissued from. */
export async function cameFromQuote(
  dbc: Reader, invoice: Pick<InvoiceRow, 'id' | 'orgId' | 'replacesInvoiceId'>, chain?: string[],
): Promise<boolean> {
  const ids = chain ?? await reissuedFrom(dbc, invoice);
  const [quote] = await dbc.select({ id: quotes.id }).from(quotes)
    .where(and(inArray(quotes.convertedInvoiceId, ids), eq(quotes.orgId, invoice.orgId))).limit(1);
  return !!quote;
}

/**
 * What the customer signed, for the draft of a reissued quote invoice: it
 * replaces the rate, the exemption and the footer of today. Null for every
 * other invoice. Only the reissue puts `terms` on a draft (voidInvoice never
 * leaves it null there): a draft without them was reissued before the values
 * were kept. It goes on as it was, so that no amount moves by an upgrade.
 */
export async function signedValuesOf(
  dbc: Reader, draft: Pick<InvoiceRow, 'id' | 'orgId' | 'replacesInvoiceId' | 'terms'>,
): Promise<Pick<InvoiceRow, 'taxRate' | 'billToTaxExempt'> | null> {
  if (!draft.replacesInvoiceId || draft.terms === null) return null;
  const [replaced] = await dbc.select({ taxRate: invoices.taxRate, billToTaxExempt: invoices.billToTaxExempt }).from(invoices)
    .where(and(eq(invoices.id, draft.replacesInvoiceId), eq(invoices.orgId, draft.orgId))).limit(1);
  return replaced && await cameFromQuote(dbc, draft) ? replaced : null;
}

type LiveInvoice = Pick<InvoiceRow, 'id' | 'invoiceNumber' | 'status' | 'siteId'>;

/**
 * The invoice that counts now: a void one that was reissued leads to its
 * replacement, which may still be a draft. A void invoice without a
 * replacement is its own answer. Null when it is not in this organization.
 */
export async function resolveLiveInvoice(
  invoiceId: string, orgId: string, dbc: Reader = db,
): Promise<LiveInvoice | null> {
  let live: LiveInvoice | null = null;
  let next: string | null = invoiceId;
  for (let hop = 0; next && hop <= MAX_REISSUE_HOPS; hop++) {
    const [row]: (LiveInvoice & { replacedBy: string | null })[] = await dbc.select({
      id: invoices.id, invoiceNumber: invoices.invoiceNumber, status: invoices.status, siteId: invoices.siteId,
      replacedBy: invoices.replacedByInvoiceId,
    }).from(invoices).where(and(eq(invoices.id, next), eq(invoices.orgId, orgId))).limit(1);
    if (!row) break;
    live = { id: row.id, invoiceNumber: row.invoiceNumber, status: row.status, siteId: row.siteId };
    next = row.status === 'void' ? row.replacedBy : null;
  }
  return live;
}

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
  /** Says that a quote is behind it, also to a reader who may not open that quote. */
  fromQuote: boolean;
  /** A contract's billing period, or the overage of a block of hours, is claimed by it, directly or through the reissue: a contract line alone does not say so. */
  billsPeriod: boolean;
  /** The void invoice that this one was reissued from, and the one that replaced it. */
  replaces: ReissuedInvoice | null;
  replacedBy: ReissuedInvoice | null;
}
export interface ReissuedInvoice { id: string; invoiceNumber: string | null }

/**
 * Is a period recorded as billed by one of these invoices? A billing run records
 * its invoice with the period. The hours over a block that ended are recorded
 * only with the period of the block (contractHourBlockClose.ts). Neither is
 * released by a void or a delete.
 */
async function claimsPeriod(orgId: string, chain: string[]): Promise<boolean> {
  const [period] = await db.select({ id: contractBillingPeriods.id }).from(contractBillingPeriods)
    .where(and(inArray(contractBillingPeriods.invoiceId, chain), eq(contractBillingPeriods.orgId, orgId))).limit(1);
  if (period) return true;
  const [hours] = await db.select({ id: contractHourPeriods.id }).from(contractHourPeriods)
    .where(and(inArray(contractHourPeriods.overageInvoiceId, chain), eq(contractHourPeriods.orgId, orgId))).limit(1);
  return !!hours;
}

/**
 * The contracts that an invoice bills and the quote that was converted to it.
 * Decoration of an invoice the caller already got: nothing here grants or
 * refuses access to the invoice, and a record the caller may not open is left
 * out. The site rule of a quote is `assertQuoteAccess`: a quote without a site
 * is not for a site-restricted caller.
 */
export async function readInvoiceSource(
  invoice: Pick<InvoiceRow, 'id' | 'orgId' | 'replacesInvoiceId' | 'replacedByInvoiceId'>, reader: InvoiceSourceReader,
): Promise<InvoiceSource> {
  const from: InvoiceSource = { contracts: [], quote: null, fromQuote: false, billsPeriod: false, replaces: null, replacedBy: null };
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
  const chain = await reissuedFrom(db, invoice);
  const linked = [invoice.replacesInvoiceId, invoice.replacedByInvoiceId].filter((id): id is string => !!id);
  if (linked.length && sites?.length !== 0) {
    const rows = await db.select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber }).from(invoices)
      .where(and(inArray(invoices.id, linked), eq(invoices.orgId, invoice.orgId), sites ? inArray(invoices.siteId, sites) : undefined));
    from.replaces = rows.find((r) => r.id === invoice.replacesInvoiceId) ?? null;
    from.replacedBy = rows.find((r) => r.id === invoice.replacedByInvoiceId) ?? null;
  }
  if (reader.canReadQuotes && sites?.length !== 0) {
    const [quote] = await db.select({ id: quotes.id, quoteNumber: quotes.quoteNumber }).from(quotes)
      .where(and(
        inArray(quotes.convertedInvoiceId, chain),
        eq(quotes.orgId, invoice.orgId),
        sites ? inArray(quotes.siteId, sites) : undefined,
      ))
      .limit(1);
    from.quote = quote ?? null;
  }
  from.billsPeriod = await claimsPeriod(invoice.orgId, chain);
  from.fromQuote = !!from.quote || await cameFromQuote(db, invoice, chain);
  return from;
}
