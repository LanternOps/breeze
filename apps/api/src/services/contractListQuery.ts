/**
 * Which contracts the list shows. ONE definition for every read behind the
 * Contracts page, so a filter or an access rule can never apply to one of them
 * and not to another.
 */
import { and, count, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { contracts } from '../db/schema';
import { containsPattern, orgNameMatches, orgNameSql, type ListSortDirection, type ListSortSpec } from './billingListSql';
import { decimalToCents, monthlyAmount, newestFirst, type CurrencyAmount } from './billingListTotals';
import { contractEstimateJoin } from './contractEstimateSql';
import { requireOrgAccess, type ContractActor } from './contractTypes';

export interface ContractListFilter {
  orgId?: string;
  status?: string;
  /** #10361: only the contracts a given quote's accept created (quote detail). */
  sourceQuoteId?: string;
  /** Text in the contract name or the customer's name. */
  search?: string;
}

export type ContractListSort = 'name' | 'org' | 'status' | 'estimate' | 'start';

/** The contracts this caller may see, in the organization in view when one is given. */
export function contractAccessConditions(query: { orgId?: string }, actor: ContractActor): SQL[] {
  const conds: SQL[] = [];
  if (query.orgId) { requireOrgAccess(actor, query.orgId); conds.push(eq(contracts.orgId, query.orgId)); }
  // Defense-in-depth: when the actor has a restricted org list, add an explicit app-level filter
  // so the query never depends solely on RLS (consistent with other billing list endpoints).
  // null accessibleOrgIds = system/admin context — no extra filter needed.
  if (actor.accessibleOrgIds !== null) conds.push(inArray(contracts.orgId, actor.accessibleOrgIds));
  // Site axis in SQL, NOT after the fetch (#6110 finding 2): a contract is
  // visible to a restricted actor when at least one of its lines is at an
  // allowed site. Narrowing here makes ordering, limit, count and totals apply
  // to the rows the actor can actually see.
  if (actor.allowedSiteIds) {
    // Empty allowlist = no site is reachable = no contract is (`IN ()` is not valid SQL).
    if (actor.allowedSiteIds.length === 0) return [sql`false`];
    const siteList = sql.join(actor.allowedSiteIds.map((s) => sql`${s}`), sql`, `);
    conds.push(sql`EXISTS (SELECT 1 FROM contract_lines cl WHERE cl.contract_id = ${contracts.id} AND cl.site_id IN (${siteList}))`);
  }
  return conds;
}

/** Access plus the filters of the page. */
export function contractListConditions(filter: ContractListFilter, actor: ContractActor): SQL[] {
  const conds = contractAccessConditions(filter, actor);
  if (filter.status) conds.push(eq(contracts.status, filter.status as never));
  if (filter.sourceQuoteId) conds.push(eq(contracts.sourceQuoteId, filter.sourceQuoteId));
  const pattern = containsPattern(filter.search);
  if (pattern) conds.push(or(ilike(contracts.name, pattern), orgNameMatches(contracts.orgId, pattern))!);
  return conds;
}

/** `estimate` sorts by the value of the joined estimate (`contractEstimateJoin`), as the page did: no value counts as 0. */
export function contractListSort(query: { sort?: ContractListSort; dir?: ListSortDirection }): ListSortSpec | null {
  const dir = query.dir ?? 'desc';
  switch (query.sort) {
    case 'name': return { expr: sql`lower(${contracts.name})`, type: 'text', dir };
    case 'org': return { expr: sql`lower(${orgNameSql(contracts.orgId)})`, type: 'text', dir };
    case 'status': return { expr: sql`${contracts.status}::text`, type: 'text', dir };
    case 'start': return { expr: contracts.startDate, type: 'date', dir };
    case 'estimate': return { expr: sql`COALESCE(contract_estimate.value, 0)`, type: 'numeric', dir };
    default: return null;
  }
}

/** How many contracts the filters match, over every page. */
export async function countContracts(filter: ContractListFilter, actor: ContractActor): Promise<number> {
  const [row] = await db.select({ n: count() }).from(contracts).where(and(...contractListConditions(filter, actor)));
  return Number(row?.n ?? 0);
}

export interface ContractTotals {
  totalCount: number;
  activeCount: number;
  /** Active contracts without an estimate; the monthly amount leaves them out. */
  excludedCount: number;
  /** Estimate of the active contracts spread over their billing interval, one entry per currency,
   *  the currency of the newest estimated contract first. */
  monthlyRecurring: CurrencyAmount[];
  /** Currency of the newest estimated, else active, else any contract: labels a zero. */
  fallbackCurrencyCode: string | null;
}

/** Totals over every contract the caller may see in the organization in view; the list's filters do not apply. */
export async function getContractTotals(query: { orgId?: string }, actor: ContractActor): Promise<ContractTotals> {
  const access = and(...contractAccessConditions(query, actor)) ?? sql`true`;
  const active = sql`${contracts.status} = 'active'`;
  // Only active contracts are estimated, so NULL there means "no estimate".
  const estimated = sql`${active} AND contract_estimate.value IS NOT NULL`;
  const groups = await db.select({
    currencyCode: contracts.currencyCode,
    intervalMonths: contracts.intervalMonths,
    totalCount: sql<number>`count(*)::int`,
    activeCount: sql<number>`(count(*) FILTER (WHERE ${active}))::int`,
    estimatedCount: sql<number>`(count(*) FILTER (WHERE ${estimated}))::int`,
    value: sql<string>`COALESCE(sum(contract_estimate.value) FILTER (WHERE ${estimated}), 0)::numeric(20, 2)::text`,
    newest: sql<string>`max(${contracts.createdAt})::text`,
    newestActive: sql<string | null>`(max(${contracts.createdAt}) FILTER (WHERE ${active}))::text`,
    newestEstimated: sql<string | null>`(max(${contracts.createdAt}) FILTER (WHERE ${estimated}))::text`,
  }).from(contracts)
    .leftJoin(...await contractEstimateJoin(sql`(${access}) AND ${active}`, actor))
    .where(access).groupBy(contracts.currencyCode, contracts.intervalMonths);
  const sum = (key: 'totalCount' | 'activeCount' | 'estimatedCount') => groups.reduce((n, g) => n + g[key], 0);
  const byEstimated = newestFirst(groups, (g) => g.newestEstimated);
  const fallback = byEstimated[0] ?? newestFirst(groups, (g) => g.newestActive)[0] ?? newestFirst(groups, (g) => g.newest)[0];
  return {
    totalCount: sum('totalCount'), activeCount: sum('activeCount'), excludedCount: sum('activeCount') - sum('estimatedCount'),
    monthlyRecurring: [...new Set(byEstimated.map((g) => g.currencyCode))].map((currencyCode) => ({
      currencyCode,
      amount: monthlyAmount(
        byEstimated.filter((g) => g.currencyCode === currencyCode)
          .map((g) => ({ cents: decimalToCents(g.value), months: g.intervalMonths })),
        currencyCode,
      ),
    })),
    fallbackCurrencyCode: fallback?.currencyCode ?? null,
  };
}
