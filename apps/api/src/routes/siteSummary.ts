/**
 * `GET /orgs/sites/:id/summary` (#14514 W08): the counts on a site record's
 * Overview, each equal to the row total of the list its link opens. Mounted
 * under `/orgs` beside `orgSummaryRoutes`. Response: `SiteSummary` from
 * `@breeze/shared`; the sections and their lists are in
 * `services/siteSummary.ts`.
 *
 * | Case | Status |
 * |---|---|
 * | ok | 200 `SiteSummary` |
 * | scope other than organization, partner, system; or no `sites:read` | 403 |
 * | non-uuid id, unknown site, or a site RLS hides | 404 `NOT_FOUND` |
 * | site outside the caller's organization access | 403 `ACCESS_DENIED` |
 * | site outside the caller's site allowlist, an empty allowlist included | 403 `ACCESS_DENIED` |
 * | the device count over the device list's time budget | 503 `LIST_QUERY_TIMEOUT` |
 * | any other failure in any section | 500 |
 *
 * The 404 and 403 cases answer as `GET /orgs/sites/:id` does. A section the
 * caller lacks the permission for is absent from the 200 body; a section that
 * fails fails the whole read, so the client can always tell "no permission"
 * (absent key in a 200) from "could not load" (non-2xx).
 */
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db } from '../db';
import { sites } from '../db/schema';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { ensureOrgAccess } from '../services/deviceGroupReadAccess';
import { DeviceListQueryError } from '../services/deviceListQuery/errors';
import { canAccessSite, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { buildSiteSummary } from '../services/siteSummary';
import { PG_UUID_REGEX } from '../utils/uuid';

export const siteSummaryRoutes = new Hono();

siteSummaryRoutes.use('*', authMiddleware);

const requireSiteRead = requirePermission(PERMISSIONS.SITES_READ.resource, PERMISSIONS.SITES_READ.action);

siteSummaryRoutes.get(
  '/sites/:id/summary',
  requireScope('organization', 'partner', 'system'),
  requireSiteRead,
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const id = c.req.param('id')!;

    // A malformed id cannot name a site, and would raise 22P02 on the uuid column.
    if (!PG_UUID_REGEX.test(id)) {
      return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }
    // Read in the request's DB access context: a site RLS hides is not found.
    const [site] = await db
      .select({ id: sites.id, orgId: sites.orgId })
      .from(sites)
      .where(eq(sites.id, id))
      .limit(1);
    if (!site) {
      return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }

    if (!(await ensureOrgAccess(site.orgId, auth))) {
      return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    // Site isolation is app-layer only. Fail closed when the permissions are
    // missing; an empty allowlist admits no site.
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (!permissions || !canAccessSite(permissions, site.id)) {
      return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    try {
      return c.json(await buildSiteSummary(site, auth, permissions));
    } catch (error) {
      // The device list's time budget is its own 503 (its read ran in a
      // savepoint that has rolled back). Anything else is the global 500.
      if (error instanceof DeviceListQueryError && error.status === 503) {
        return c.json({ error: error.message, code: error.errorCode }, 503);
      }
      throw error;
    }
  },
);
