/**
 * Which contracts the list shows. ONE definition for every read behind the
 * Contracts page, so a filter or an access rule can never apply to one of them
 * and not to another.
 */
import { and, count, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { contracts } from '../db/schema';
import { containsPattern, orgNameMatches, orgNameSql, type ListSortDirection, type ListSortSpec } from './billingListSql';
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
