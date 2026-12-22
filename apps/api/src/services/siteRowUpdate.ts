import { and, eq } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { db } from '../db';
import { sites } from '../db/schema/orgs';

/** The request `db` or a transaction handle; only `update` is needed. */
export type SiteRowExecutor = Pick<typeof db, 'update'>;

/**
 * The UPDATE of a site row's own columns (including the legacy `sites.contact`
 * blob), shared by the site update route and the site contact helper
 * (services/contacts/compat.ts).
 *
 * Keyed by the site id AND the org the caller resolved the site under, so the
 * statement cannot write a site of another org even when the connection's
 * row-level policy would allow it (a partner context sees several orgs, and an
 * org merge can move a site between the caller's read and this write). A
 * write that matches no row is the caller's to report.
 *
 * Returns the builder so a caller can add `.returning()`.
 */
export function updateSiteInOrg(
  exec: SiteRowExecutor,
  orgId: string,
  siteId: string,
  values: PgUpdateSetSource<typeof sites>,
) {
  return exec
    .update(sites)
    .set(values)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
}
