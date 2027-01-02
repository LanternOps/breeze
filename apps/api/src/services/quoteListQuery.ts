/**
 * Which quotes the list shows. ONE definition for every read behind the Quotes
 * page, so a filter or an access rule can never apply to one of them and not to
 * another.
 */
import { and, count, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { quotes } from '../db/schema';
import { containsPattern, orgNameMatches, type ListSortDirection, type ListSortSpec } from './billingListSql';
import { newestFirst, type CurrencyAmount } from './billingListTotals';
import { assertOrg, type QuoteActor } from './quoteTypes';

export interface QuoteListFilter {
  orgId?: string;
  /** One of QUOTE_LIST_STATUSES. */
  status?: string;
  /** Text in the quote number, the title or the customer's name. */
  search?: string;
}

export type QuoteListSort = 'total' | 'created';

/** The quotes this caller may see, in the organization in view when one is given. */
export function quoteAccessConditions(query: { orgId?: string }, actor: QuoteActor): SQL[] {
  const conds: SQL[] = [];
  if (query.orgId) { assertOrg(actor, query.orgId); conds.push(eq(quotes.orgId, query.orgId)); }
  // Named here and not left to the database context alone, in one shape for the
  // invoice, quote and contract lists. null = a system caller, not limited to organizations.
  if (actor.accessibleOrgIds !== null) conds.push(inArray(quotes.orgId, actor.accessibleOrgIds));
  // Site-restricted callers only see quotes assigned to a site in their allowlist.
  // `siteId IN (...)` is false for NULL, so null-site (org-level) quotes are
  // excluded — consistent with assertSite denying a restricted caller a null site.
  if (actor.allowedSiteIds) conds.push(inArray(quotes.siteId, actor.allowedSiteIds));
  return conds;
}

/**
 * The quotes that a list value stands for. The ONE condition of a figure above
 * the list and of the list that the figure opens, so the two cannot disagree.
 */
export function quoteStatusCondition(status: string): SQL {
  return status === 'awaiting' ? sql`${quotes.status} IN ('sent', 'viewed')` : eq(quotes.status, status as never);
}

/** Access plus the filters of the page. */
export function quoteListConditions(filter: QuoteListFilter, actor: QuoteActor): SQL[] {
  const conds = quoteAccessConditions(filter, actor);
  if (filter.status) conds.push(quoteStatusCondition(filter.status));
  const pattern = containsPattern(filter.search);
  if (pattern) {
    conds.push(or(ilike(quotes.quoteNumber, pattern), ilike(quotes.title, pattern), orgNameMatches(quotes.orgId, pattern))!);
  }
  return conds;
}

export function quoteListSort(query: { sort?: QuoteListSort; dir?: ListSortDirection }): ListSortSpec | null {
  const dir = query.dir ?? 'desc';
  switch (query.sort) {
    case 'total': return { expr: quotes.total, type: 'numeric', dir };
    case 'created': return { expr: quotes.createdAt, type: 'timestamp', dir };
    default: return null;
  }
}

/** How many quotes the filters match, over every page. */
export async function countQuotes(filter: QuoteListFilter, actor: QuoteActor): Promise<number> {
  const [row] = await db.select({ n: count() }).from(quotes).where(and(...quoteListConditions(filter, actor)));
  return Number(row?.n ?? 0);
}

export interface QuoteTotals {
  totalCount: number;
  /** Sent or viewed: with the customer, not yet answered. */
  awaitingCount: number;
  draftCount: number;
  /** Value of the awaiting quotes, one entry per currency, the currency of the newest awaiting quote first. */
  outForSignature: CurrencyAmount[];
  /** Currency of the newest quote: labels a zero when nothing is awaiting. */
  fallbackCurrencyCode: string | null;
}

/** Totals over every quote the caller may see in the organization in view; the list's filters do not apply. */
export async function getQuoteTotals(query: { orgId?: string }, actor: QuoteActor): Promise<QuoteTotals> {
  const awaiting = quoteStatusCondition('awaiting');
  const groups = await db.select({
    currencyCode: quotes.currencyCode,
    totalCount: sql<number>`count(*)::int`,
    awaitingCount: sql<number>`(count(*) FILTER (WHERE ${awaiting}))::int`,
    draftCount: sql<number>`(count(*) FILTER (WHERE ${quoteStatusCondition('draft')}))::int`,
    outForSignature: sql<string>`COALESCE(sum(${quotes.total}) FILTER (WHERE ${awaiting}), 0)::numeric(20, 2)::text`,
    newest: sql<string>`max(${quotes.createdAt})::text`,
    newestAwaiting: sql<string | null>`(max(${quotes.createdAt}) FILTER (WHERE ${awaiting}))::text`,
  }).from(quotes).where(and(...quoteAccessConditions(query, actor))).groupBy(quotes.currencyCode);
  const sum = (key: 'totalCount' | 'awaitingCount' | 'draftCount') => groups.reduce((n, g) => n + g[key], 0);
  return {
    totalCount: sum('totalCount'), awaitingCount: sum('awaitingCount'), draftCount: sum('draftCount'),
    outForSignature: newestFirst(groups, (g) => g.newestAwaiting).map((g) => ({ currencyCode: g.currencyCode, amount: g.outForSignature })),
    fallbackCurrencyCode: newestFirst(groups, (g) => g.newest)[0]?.currencyCode ?? null,
  };
}
