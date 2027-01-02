/**
 * Which invoices the list shows. ONE definition for every read behind the
 * Invoices page, so a filter or an access rule can never apply to one of them
 * and not to another.
 */
import { and, count, eq, exists, gte, ilike, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { invoiceLines, invoices } from '../db/schema';
import { containsPattern, orgNameMatches, type ListSortDirection, type ListSortSpec } from './billingListSql';
import { newestFirst, type CurrencyAmount } from './billingListTotals';
import { requireOrgAccess, type InvoiceActor } from './invoiceTypes';

export interface InvoiceListFilter {
  orgId?: string;
  /** One of INVOICE_LIST_STATUSES. */
  status?: string;
  /** Issue date range, YYYY-MM-DD, both ends included. */
  from?: string;
  to?: string;
  /** Text in the invoice number or the customer's name. */
  search?: string;
}

export type InvoiceListSort = 'issued' | 'due' | 'total' | 'balance';

/** The invoices this caller may see, in the organization in view when one is given. */
export function invoiceAccessConditions(query: { orgId?: string }, actor: InvoiceActor): SQL[] {
  const conds: SQL[] = [];
  if (query.orgId) { requireOrgAccess(actor, query.orgId); conds.push(eq(invoices.orgId, query.orgId)); }
  // Named here and not left to the database context alone, in one shape for the
  // invoice, quote and contract lists. null = a system caller, not limited to organizations.
  if (actor.accessibleOrgIds !== null) conds.push(inArray(invoices.orgId, actor.accessibleOrgIds));
  // Site-restricted callers only see invoices assigned to a site in their allowlist.
  // `siteId IN (...)` is false for NULL, so null-site (org-level) invoices are
  // excluded — consistent with requireSiteAccess denying a restricted caller a null site.
  if (actor.allowedSiteIds) conds.push(inArray(invoices.siteId, actor.allowedSiteIds));
  return conds;
}

/**
 * The invoices that a list value stands for. The ONE condition of a figure above
 * the list and of the list that the figure opens, so the two cannot disagree.
 */
export function invoiceStatusCondition(status: string): SQL {
  switch (status) {
    case 'open': return sql`(${invoices.status} NOT IN ('void', 'refunded', 'draft') AND ${invoices.balance} > 0)`;
    // As the list names a row: "Issued" without an email, "Sent" with one.
    case 'issued_not_emailed': return sql`(${invoices.status} = 'sent' AND ${invoices.sentAt} IS NULL)`;
    case 'issued_emailed': return sql`(${invoices.status} = 'sent' AND ${invoices.sentAt} IS NOT NULL)`;
    default: return eq(invoices.status, status as never);
  }
}

/** Access plus the filters of the page. */
export function invoiceListConditions(filter: InvoiceListFilter, actor: InvoiceActor): SQL[] {
  const conds = invoiceAccessConditions(filter, actor);
  if (filter.status) conds.push(invoiceStatusCondition(filter.status));
  // issue_date is a calendar date, compared as stamped at issue and as shown on
  // the invoice; no time zone conversion. NULL (a draft) fails both comparisons.
  if (filter.from) conds.push(gte(invoices.issueDate, filter.from));
  if (filter.to) conds.push(lte(invoices.issueDate, filter.to));
  const pattern = containsPattern(filter.search);
  if (pattern) conds.push(or(ilike(invoices.invoiceNumber, pattern), orgNameMatches(invoices.orgId, pattern))!);
  return conds;
}

export function invoiceListSort(query: { sort?: InvoiceListSort; dir?: ListSortDirection }): ListSortSpec | null {
  const dir = query.dir ?? 'desc';
  switch (query.sort) {
    case 'issued': return { expr: invoices.issueDate, type: 'date', dir };
    case 'due': return { expr: invoices.dueDate, type: 'date', dir };
    case 'total': return { expr: invoices.total, type: 'numeric', dir };
    case 'balance': return { expr: invoices.balance, type: 'numeric', dir };
    default: return null;
  }
}

/** How many invoices the filters match, over every page. */
export async function countInvoices(filter: InvoiceListFilter, actor: InvoiceActor): Promise<number> {
  const [row] = await db.select({ n: count() }).from(invoices).where(and(...invoiceListConditions(filter, actor)));
  return Number(row?.n ?? 0);
}

/** The drafts among `ids` that the caller may see and that bill time: only their hours can differ from a timesheet. */
export async function draftsWithTimeLines(ids: readonly string[], actor: InvoiceActor): Promise<string[]> {
  const rows = await db.select({ id: invoices.id }).from(invoices).where(and(
    ...invoiceAccessConditions({}, actor), inArray(invoices.id, [...ids]), invoiceStatusCondition('draft'),
    exists(db.select({ one: sql`1` }).from(invoiceLines).where(and(
      eq(invoiceLines.invoiceId, invoices.id), eq(invoiceLines.sourceType, 'time_entry'), eq(invoiceLines.customerVisible, true),
    ))),
  )).orderBy(invoices.createdAt, invoices.id);
  return rows.map((row) => row.id);
}

export interface InvoiceTotals {
  totalCount: number;
  /** Issued, not void or refunded, with a balance left. */
  openCount: number;
  overdueCount: number;
  draftCount: number;
  /** Open balances, one entry per currency, the currency of the newest open invoice first. */
  outstanding: CurrencyAmount[];
  /** Currency of the newest invoice: labels a zero when nothing is open. */
  fallbackCurrencyCode: string | null;
}

/** Totals over every invoice the caller may see in the organization in view; the list's filters do not apply. */
export async function getInvoiceTotals(query: { orgId?: string }, actor: InvoiceActor): Promise<InvoiceTotals> {
  const open = invoiceStatusCondition('open');
  const groups = await db.select({
    currencyCode: invoices.currencyCode,
    totalCount: sql<number>`count(*)::int`,
    openCount: sql<number>`(count(*) FILTER (WHERE ${open}))::int`,
    overdueCount: sql<number>`(count(*) FILTER (WHERE ${invoiceStatusCondition('overdue')}))::int`,
    draftCount: sql<number>`(count(*) FILTER (WHERE ${invoiceStatusCondition('draft')}))::int`,
    outstanding: sql<string>`COALESCE(sum(${invoices.balance}) FILTER (WHERE ${open}), 0)::numeric(20, 2)::text`,
    newest: sql<string>`max(${invoices.createdAt})::text`,
    newestOpen: sql<string | null>`(max(${invoices.createdAt}) FILTER (WHERE ${open}))::text`,
  }).from(invoices).where(and(...invoiceAccessConditions(query, actor))).groupBy(invoices.currencyCode);
  const sum = (key: 'totalCount' | 'openCount' | 'overdueCount' | 'draftCount') => groups.reduce((n, g) => n + g[key], 0);
  return {
    totalCount: sum('totalCount'), openCount: sum('openCount'), overdueCount: sum('overdueCount'), draftCount: sum('draftCount'),
    outstanding: newestFirst(groups, (g) => g.newestOpen).map((g) => ({ currencyCode: g.currencyCode, amount: g.outstanding })),
    fallbackCurrencyCode: newestFirst(groups, (g) => g.newest)[0]?.currencyCode ?? null,
  };
}
