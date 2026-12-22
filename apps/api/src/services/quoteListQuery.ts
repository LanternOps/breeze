/**
 * Which quotes the list shows. ONE definition for every read behind the Quotes
 * page, so a filter or an access rule can never apply to one of them and not to
 * another.
 */
import { and, count, eq, ilike, inArray, or, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { quotes } from '../db/schema';
import { containsPattern, orgNameMatches, type ListSortDirection, type ListSortSpec } from './billingListSql';
import { assertOrg, type QuoteActor } from './quoteTypes';

export interface QuoteListFilter {
  orgId?: string;
  status?: string;
  /** Text in the quote number, the title or the customer's name. */
  search?: string;
}

export type QuoteListSort = 'total' | 'created';

/** The quotes this caller may see, in the organization in view when one is given. */
export function quoteAccessConditions(query: { orgId?: string }, actor: QuoteActor): SQL[] {
  const conds: SQL[] = [];
  if (query.orgId) { assertOrg(actor, query.orgId); conds.push(eq(quotes.orgId, query.orgId)); }
  // Site-restricted callers only see quotes assigned to a site in their allowlist.
  // `siteId IN (...)` is false for NULL, so null-site (org-level) quotes are
  // excluded — consistent with assertSite denying a restricted caller a null site.
  if (actor.allowedSiteIds) conds.push(inArray(quotes.siteId, actor.allowedSiteIds));
  return conds;
}

/** Access plus the filters of the page. */
export function quoteListConditions(filter: QuoteListFilter, actor: QuoteActor): SQL[] {
  const conds = quoteAccessConditions(filter, actor);
  if (filter.status) conds.push(eq(quotes.status, filter.status as never));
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
