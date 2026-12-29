/**
 * `GET /orgs/sites/:id/applied-policies` (#14513): the configuration policies
 * that reach a site from the partner, its organization and device groups, each
 * with the number of the site's devices it covers. Mounted under `/orgs`
 * beside `siteSummaryRoutes`. Response: `SiteAppliedPolicies` from
 * `@breeze/shared`; the rows are defined in `services/siteAppliedPolicies.ts`.
 *
 * | Case | Status |
 * |---|---|
 * | ok | 200 `SiteAppliedPolicies` |
 * | scope other than organization, partner, system; no `sites:read`; or no `devices:read` | 403 |
 * | non-uuid id, unknown site, a site RLS hides, or a site of a hidden organization | 404 `NOT_FOUND` |
 * | site outside the caller's organization access | 403 `ACCESS_DENIED` |
 * | site outside the caller's site allowlist, an empty allowlist included | 403 `ACCESS_DENIED` |
 * | a credential pinned to exact devices | 403 `ACCESS_DENIED` |
 * | a read of the devices ran over its time limit | 503 `LIST_QUERY_TIMEOUT` |
 * | any other failure | 500 |
 */
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db } from '../db';
import { sites } from '../db/schema';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { ensureOrgAccess } from '../services/deviceGroupReadAccess';
import { canAccessSite, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { listSiteAppliedPolicies, SiteAppliedPoliciesTimeoutError } from '../services/siteAppliedPolicies';
import { notInHiddenOrgCondition } from '../services/unassignedPool/visibility';
import { PG_UUID_REGEX } from '../utils/uuid';

export const siteAppliedPoliciesRoutes = new Hono();

siteAppliedPoliciesRoutes.use('*', authMiddleware);

const requireSiteRead = requirePermission(PERMISSIONS.SITES_READ.resource, PERMISSIONS.SITES_READ.action);
const requireDevicesRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);

siteAppliedPoliciesRoutes.get(
  '/sites/:id/applied-policies',
  requireScope('organization', 'partner', 'system'),
  requireSiteRead,
  requireDevicesRead,
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const id = c.req.param('id')!;
    const notFound = () => c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
    const denied = () => c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);

    // A malformed id cannot name a site, and would raise 22P02 on the uuid column.
    if (!PG_UUID_REGEX.test(id)) return notFound();
    // Read in the request's DB access context: a site RLS hides is not found.
    // Neither is one of a hidden organization (holding, Quick Support).
    const [site] = await db
      .select({ id: sites.id, orgId: sites.orgId })
      .from(sites)
      .where(and(eq(sites.id, id), notInHiddenOrgCondition(sites.orgId)))
      .limit(1);
    if (!site) return notFound();

    if (!(await ensureOrgAccess(site.orgId, auth))) return denied();
    // Site isolation is app-layer only. Fail closed when the permissions are
    // missing; an empty allowlist admits no site.
    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (!permissions || !canAccessSite(permissions, site.id)) return denied();
    // The counts cover every device at the site, which a caller pinned to
    // exact devices does not.
    if (auth.allowedDeviceIds) return denied();

    try {
      return c.json(await listSiteAppliedPolicies(site, auth, permissions));
    } catch (error) {
      if (error instanceof SiteAppliedPoliciesTimeoutError) {
        return c.json({ error: error.message, code: ERROR_CODES.LIST_QUERY_TIMEOUT }, 503);
      }
      throw error;
    }
  },
);
