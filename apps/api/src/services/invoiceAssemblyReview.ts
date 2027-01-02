/**
 * What a person is told before and after an invoice is assembled: the drafts
 * that hold the same work already, and the time that the invoice leaves out.
 * Reads only. Nothing here bills, releases or changes a record.
 *
 * An answer names only records that the same person may open (`AssemblyActor`);
 * the others are counted.
 */
import { createHash } from 'node:crypto';
import { and, asc, count, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, lte, ne, not, notExists, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { contractBillingPeriods, contractHourPeriods, invoiceLines, invoices, tickets, timeEntries, users } from '../db/schema';
import { billedLaborMinutes, laborHours } from '@breeze/shared';
import { hourBlockHoldWindows } from './contractHourBlockHolds';
import type { DraftLineSpec } from './invoiceAssembly';
import { invoiceAccessConditions } from './invoiceListQuery';
import { toPartnerLocalDate } from './invoiceWorkDate';
import { InvoiceServiceError, requireOrgAccess, type InvoiceActor } from './invoiceTypes';

/** The caller of an assembly, with what they may open. An absent right names nothing of that kind. */
export interface AssemblyActor extends InvoiceActor {
  /** As in InvoiceActor; the contract test of the actor types reads each declaration by itself. */
  allowedSiteIds?: string[];
  readsInvoices?: boolean;
  readsTime?: boolean;
  readsTickets?: boolean;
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
  'WORK_ON_DRAFT', { onDrafts },
);

export interface LeftOutEntry {
  timeEntryId: string; ticketId: string | null; description: string;
  /** The day the timesheet lists the entry under (`YYYY-MM-DD`, UTC day of its start). */
  day: string;
  /** Hours it would bill; absent while the timer runs. */
  hours?: string;
  /** Whose timesheet it is on. Absent: the caller may see it on its ticket only. */
  technicianId?: string; technicianName?: string;
}
export interface LeftOutGroup { /** All of them, named or not. */ count: number; entries: LeftOutEntry[] }
export interface LeftOutWork {
  /** Ended before the period that was asked for, unbilled and on no draft. */
  older: LeftOutGroup;
  /** Held for the customer's approval. */
  waiting: LeftOutGroup;
  /** The timer still runs. */
  running: LeftOutGroup;
}

/** So many of a group are named, the oldest first; the count is of all. */
const MOST_NAMED = 50;

const leftOutColumns = () => ({
  id: timeEntries.id, ticketId: timeEntries.ticketId, description: timeEntries.description, userId: timeEntries.userId,
  technicianName: users.name, startedAt: timeEntries.startedAt, endedAt: timeEntries.endedAt,
  durationMinutes: timeEntries.durationMinutes, billableMinutes: timeEntries.billableMinutes,
});

/**
 * Counts all, and reads only those it names. The time of others is for who sees
 * everybody's time, as in the time list. On its ticket it is listed for everyone
 * who reads the ticket and time entries: then the entry is named, and the person
 * it belongs to is not.
 */
async function groupOf(of: SQL, kind: SQL, actor: AssemblyActor): Promise<LeftOutGroup> {
  const all = and(of, eq(timeEntries.isBillable, true), kind)!;
  const [counted] = await db.select({ n: count() }).from(timeEntries).where(all);
  if (!counted || counted.n === 0) return { count: 0, entries: [] };
  if (!actor.readsTime) return { count: counted.n, entries: [] };
  const onTicket = actor.readsTickets === true && !actor.allowedSiteIds;
  const mayOpen = actor.seesAllTime ? undefined
    : or(actor.userId ? eq(timeEntries.userId, actor.userId) : sql`false`, onTicket ? isNotNull(timeEntries.ticketId) : undefined);
  const rows = await db.select(leftOutColumns()).from(timeEntries).leftJoin(users, eq(users.id, timeEntries.userId))
    .where(and(all, mayOpen)).orderBy(asc(timeEntries.startedAt), asc(timeEntries.id)).limit(MOST_NAMED);
  return {
    count: counted.n,
    entries: rows.map((r) => ({
      timeEntryId: r.id, ticketId: r.ticketId, description: r.description?.trim() || 'Labor',
      day: r.startedAt.toISOString().slice(0, 10),
      ...(r.endedAt ? { hours: laborHours(billedLaborMinutes(r)) } : {}),
      ...(actor.seesAllTime || r.userId === actor.userId ? { technicianId: r.userId } : {}),
      ...(actor.seesAllTime && r.technicianName ? { technicianName: r.technicianName } : {}),
    })),
  };
}

const isWaiting = () => and(eq(timeEntries.billingStatus, 'awaiting_approval'), isNotNull(timeEntries.endedAt))!;
// A timer that would be billable once it is stopped.
const isRunning = () => and(isNull(timeEntries.endedAt), inArray(timeEntries.billingStatus, ['not_billed', 'awaiting_approval']))!;

/** The time of an organization that an invoice for these days (`YYYY-MM-DD`) does not take. */
export async function leftOutOfOrg(
  orgId: string, period: { from: string; to: string; timeZone: string }, actor: AssemblyActor, asOf: Date = new Date(),
): Promise<LeftOutWork> {
  const ofOrg = eq(timeEntries.orgId, orgId);
  // Up to today is up to now: west of UTC an evening is the next UTC day already.
  const to = period.to >= toPartnerLocalDate(asOf, period.timeZone) ? null : new Date(`${period.to}T23:59:59Z`);
  // A block of hours bills these at its period close (`isHeldForHourBlock`, in SQL).
  const held = (await hourBlockHoldWindows(orgId, asOf)).map((w) =>
    not(and(gte(timeEntries.endedAt, w.start), w.end ? lt(timeEntries.endedAt, w.end) : undefined)!));
  return {
    older: await groupOf(ofOrg, and(
      eq(timeEntries.billingStatus, 'not_billed'), lt(timeEntries.endedAt, new Date(`${period.from}T00:00:00Z`)), ...held,
      // Work on an older draft is not forgotten: it waits there to be issued.
      notExists(db.select({ one: sql`1` }).from(invoiceLines).innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId)).where(and(
        eq(invoiceLines.sourceType, 'time_entry'), eq(invoiceLines.sourceId, timeEntries.id), eq(invoices.status, 'draft'),
      ))),
    )!, actor),
    waiting: await groupOf(ofOrg, and(isWaiting(), to ? lte(timeEntries.endedAt, to) : undefined)!, actor),
    running: await groupOf(ofOrg, and(isRunning(), to ? lte(timeEntries.startedAt, to) : undefined)!, actor),
  };
}

/** The time of a ticket that its invoice does not take. No period is asked, so nothing is too old. */
export async function leftOutOfTicket(ticketId: string, actor: AssemblyActor): Promise<LeftOutWork> {
  const ofTicket = eq(timeEntries.ticketId, ticketId);
  return {
    older: { count: 0, entries: [] },
    waiting: await groupOf(ofTicket, isWaiting(), actor),
    running: await groupOf(ofTicket, isRunning(), actor),
  };
}

export const countLeftOut = ({ older, waiting, running }: LeftOutWork): number => older.count + waiting.count + running.count;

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

/** As in invoiceSource.ts, which answers the same for one invoice. */
const MAX_REISSUE_HOPS = 10;

/**
 * The invoice of the query around it and those it was reissued from, which hold
 * its period (`claimsPeriod` in invoiceSource.ts). Another organization ends the chain.
 */
const reissuedFrom = () => sql`(
  WITH RECURSIVE chain (id, replaces, hops) AS (
    SELECT ${invoices.id}, ${invoices.replacesInvoiceId}, 0
    UNION ALL
    SELECT older.id, older.replaces_invoice_id, chain.hops + 1 FROM chain
    JOIN invoices older ON older.id = chain.replaces AND older.org_id = ${invoices.orgId}
    WHERE chain.hops < ${MAX_REISSUE_HOPS}
  ) SELECT id FROM chain)`;

/**
 * Which of these invoices are drafts of a contract: where one billed a period,
 * deleting it leaves the period billed. Told by their contract lines, since the
 * draft that replaces a voided invoice and the one for hours over a block hold no
 * billing period; the period, or the closed hours of a block, counts for a draft
 * whose contract lines were removed, also when an invoice that it was reissued
 * from holds them.
 * A contract's line that somebody added by hand counts too, and bills no period,
 * so the question says it with "if".
 */
export async function draftsOfContracts(ids: readonly string[], actor: InvoiceActor): Promise<string[]> {
  const rows = await db.select({ id: invoices.id }).from(invoices).where(and(
    inArray(invoices.id, [...ids]), eq(invoices.status, 'draft'), ...invoiceAccessConditions({}, actor),
    or(
      exists(db.select({ one: sql`1` }).from(invoiceLines).where(and(eq(invoiceLines.invoiceId, invoices.id), eq(invoiceLines.sourceType, 'contract')))),
      exists(db.select({ one: sql`1` }).from(contractBillingPeriods).where(and(eq(contractBillingPeriods.orgId, invoices.orgId), sql`${contractBillingPeriods.invoiceId} IN ${reissuedFrom()}`))),
      exists(db.select({ one: sql`1` }).from(contractHourPeriods).where(and(eq(contractHourPeriods.orgId, invoices.orgId), sql`${contractHourPeriods.overageInvoiceId} IN ${reissuedFrom()}`))),
    ),
  )).orderBy(asc(invoices.id));
  return rows.map((r) => r.id);
}
