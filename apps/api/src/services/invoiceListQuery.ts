/**
 * Which invoices the list shows. ONE definition for every read behind the
 * Invoices page, so a filter or an access rule can never apply to one of them
 * and not to another.
 */
import { eq, gte, inArray, lte, type SQL } from 'drizzle-orm';
import { invoices } from '../db/schema';
import { requireOrgAccess, type InvoiceActor } from './invoiceTypes';

export interface InvoiceListFilter {
  orgId?: string;
  status?: string;
  /** Issue date range, YYYY-MM-DD, both ends included. */
  from?: string;
  to?: string;
}

/** The invoices this caller may see, in the organization in view when one is given. */
export function invoiceAccessConditions(query: { orgId?: string }, actor: InvoiceActor): SQL[] {
  const conds: SQL[] = [];
  if (query.orgId) { requireOrgAccess(actor, query.orgId); conds.push(eq(invoices.orgId, query.orgId)); }
  // Site-restricted callers only see invoices assigned to a site in their allowlist.
  // `siteId IN (...)` is false for NULL, so null-site (org-level) invoices are
  // excluded — consistent with requireSiteAccess denying a restricted caller a null site.
  if (actor.allowedSiteIds) conds.push(inArray(invoices.siteId, actor.allowedSiteIds));
  return conds;
}

/** Access plus the filters of the page. */
export function invoiceListConditions(filter: InvoiceListFilter, actor: InvoiceActor): SQL[] {
  const conds = invoiceAccessConditions(filter, actor);
  if (filter.status) conds.push(eq(invoices.status, filter.status as never));
  // issue_date is a calendar date, compared as stamped at issue and as shown on
  // the invoice; no time zone conversion. NULL (a draft) fails both comparisons.
  if (filter.from) conds.push(gte(invoices.issueDate, filter.from));
  if (filter.to) conds.push(lte(invoices.issueDate, filter.to));
  return conds;
}
