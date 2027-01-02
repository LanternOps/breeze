/**
 * What a person is told before an invoice is assembled: the drafts that hold
 * the same work already.
 * Reads only. Nothing here bills, releases or changes a record.
 *
 * An answer names only records that the same person may open (`AssemblyActor`);
 * the others are counted.
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, exists, inArray, ne, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { contractBillingPeriods, invoiceLines, invoices, tickets } from '../db/schema';
import type { DraftLineSpec } from './invoiceAssembly';
import { invoiceAccessConditions } from './invoiceListQuery';
import { InvoiceServiceError, requireOrgAccess, type InvoiceActor, type InvoiceServiceErrorCode } from './invoiceTypes';

/** The caller of an assembly, with what they may open. An absent right names nothing of that kind. */
export interface AssemblyActor extends InvoiceActor {
  readsInvoices?: boolean;
}

/** `draftsSeen` of a page that knows the question and has shown no drafts yet. */
export const NO_DRAFTS_SEEN = 'none';

/**
 * One assembly of an organization at a time, until its transaction ends: the
 * next one then sees the draft of this one and can ask about it. Taken before
 * every other lock of an assembly, and by nothing else, so it cannot deadlock.
 */
export async function lockInvoiceAssembly(orgId: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`invoice-assembly:${orgId}`}, 0))`);
}

export interface WorkOnDrafts {
  drafts: Array<{ id: string; createdAt: Date; currencyCode: string; total: string }>;
  /** Drafts that the caller may not open. */
  hidden: number;
  /** So many of the `of` items to invoice are on these drafts; the others are on none. */
  shared: number;
  of: number;
  /** Stands for exactly these drafts and items: sent back with "make another one". */
  seen: string;
}

/** The other drafts that hold some of this work, newest first, or null. */
export async function findDraftsHolding(
  inv: { id: string; orgId: string }, work: readonly DraftLineSpec[], actor: AssemblyActor,
): Promise<WorkOnDrafts | null> {
  const ids = new Map<DraftLineSpec['sourceType'], string[]>();
  for (const { sourceType, sourceId } of work) if (sourceId) ids.set(sourceType, [...(ids.get(sourceType) ?? []), sourceId]);
  if (ids.size === 0) return null;
  const holding = await db.selectDistinct({ id: invoices.id, sourceId: invoiceLines.sourceId }).from(invoices)
    .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id)).where(and(
      eq(invoices.orgId, inv.orgId), eq(invoices.status, 'draft'), ne(invoices.id, inv.id),
      or(...[...ids].map(([type, sources]) => and(eq(invoiceLines.sourceType, type), inArray(invoiceLines.sourceId, sources)))),
    ));
  if (holding.length === 0) return null;
  const all = [...new Set(holding.map((d) => d.id))].sort();
  const shared = new Set(holding.map((d) => d.sourceId)).size;
  const drafts = actor.readsInvoices
    ? await db.select({ id: invoices.id, createdAt: invoices.createdAt, currencyCode: invoices.currencyCode, total: invoices.total })
        .from(invoices).where(and(inArray(invoices.id, all), ...invoiceAccessConditions({}, actor)))
        .orderBy(desc(invoices.createdAt), desc(invoices.id))
    : [];
  const seen = createHash('sha256').update(holding.map((d) => `${d.id}:${d.sourceId}`).sort().join(',')).digest('hex');
  return { drafts, hidden: all.length - drafts.length, shared, of: work.length, seen };
}

/** 409: the page shows the drafts and asks; the answer comes with `draftsSeen: onDrafts.seen`. */
export const workOnDraftError = (onDrafts: WorkOnDrafts) => new InvoiceServiceError(
  'This work is on a draft invoice already', 409,
  // Not in the union of invoiceTypes.ts yet.
  'WORK_ON_DRAFT' as string as InvoiceServiceErrorCode, { onDrafts },
);

/** The drafts and invoices that bill work of a ticket, newest first. A voided one bills nothing. */
export async function listTicketInvoices(ticketId: string, actor: InvoiceActor) {
  const [ticket] = await db.select({ orgId: tickets.orgId }).from(tickets).where(eq(tickets.id, ticketId)).limit(1);
  if (!ticket) throw new InvoiceServiceError('Ticket not found', 404, 'INVOICE_NOT_FOUND');
  requireOrgAccess(actor, ticket.orgId);
  return db.select({
    id: invoices.id, invoiceNumber: invoices.invoiceNumber, status: invoices.status, sentAt: invoices.sentAt,
    createdAt: invoices.createdAt, issueDate: invoices.issueDate,
  }).from(invoices).where(and(
    eq(invoices.orgId, ticket.orgId), ne(invoices.status, 'void'),
    exists(db.select({ one: sql`1` }).from(invoiceLines).where(and(eq(invoiceLines.invoiceId, invoices.id), eq(invoiceLines.ticketId, ticketId)))),
    ...invoiceAccessConditions({}, actor),
  )).orderBy(desc(invoices.createdAt), desc(invoices.id));
}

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
