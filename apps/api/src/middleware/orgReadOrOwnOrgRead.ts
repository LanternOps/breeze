import type { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { requirePermission, type AuthContext } from './auth';
import { isAutomationPrincipal } from './principalKind';
import { markPermissionGate } from './permissionGate';
// The grant registry comes from @breeze/shared directly (services/permissions
// re-exports it as PERMISSIONS), so route tests that mock services/permissions
// with a partial PERMISSIONS map still load this module.
import { PERMISSION_GRANTS } from '@breeze/shared';
import { getUserPermissions } from '../services/permissions';

/**
 * Read gate: `organizations:read`, OR an organization-scope user reading ITS OWN
 * organization (#13578).
 *
 * The built-in organization roles (Org Admin, Org Technician, Org Viewer) do not
 * hold `organizations:read`, so a read route gated on it alone refused them even
 * for their own organization (the shell's idle timeout, Backup pages). The
 * maintainer decision was NOT to grant them the permission but to let the named
 * read routes admit their own-organization reads, which this gate does:
 *
 *  - partner and system scope, automation principals, and an organization token
 *    with no orgId: exactly `requirePermission('organizations', 'read')`, unchanged;
 *  - an organization-scope user whose request NAMES an organization (path param
 *    or query, see `orgIdFrom`) other than its own: exactly the same strict gate,
 *    so a cross-organization read is refused as before;
 *  - an organization-scope user holding `organizations:read`: admitted as before;
 *  - otherwise, an organization-scope user reading its own organization is
 *    admitted when it holds `orgScopeGrant` (for example `backup:read` on the
 *    Backup reads), or, where no grant is named, when it has any role in the
 *    organization. The route handler is then told (`isOwnOrgOnlyRead`) so it can
 *    narrow what it returns.
 *
 * The gate sets `c.get('permissions')` on every admitted path, as
 * `requirePermission` does, so handlers that apply the site restriction from it
 * keep doing so. Use it on GET routes only, and only where the handler already
 * pins an organization-scope caller to `auth.orgId`.
 */
export interface OrgReadOrOwnOrgReadOptions {
  /** Where the request names the organization it reads. Omit when the handler takes it from the token alone. */
  orgIdFrom?: { param: string } | { query: string };
  /** Grant an organization-scope caller must hold instead of `organizations:read`. */
  orgScopeGrant?: { resource: string; action: string };
}

const ownOrgOnlyReads = new WeakSet<Context>();

/**
 * True when this request was admitted only as an organization-scope caller's
 * own-organization read, without `organizations:read`. A handler narrows its
 * response on it.
 */
export function isOwnOrgOnlyRead(c: Context): boolean {
  return ownOrgOnlyReads.has(c);
}

function namedOrgId(c: Context, from: OrgReadOrOwnOrgReadOptions['orgIdFrom']): string | undefined {
  if (!from) return undefined;
  const value = 'param' in from ? c.req.param(from.param) : c.req.query(from.query);
  return value === undefined || value === '' ? undefined : value;
}

const requireOrgRead = requirePermission(PERMISSION_GRANTS.ORGS_READ.resource, PERMISSION_GRANTS.ORGS_READ.action);

export function requireOrgReadOrOwnOrgRead(options: OrgReadOrOwnOrgReadOptions = {}) {
  const grant = options.orgScopeGrant;
  const requireGrant = grant ? requirePermission(grant.resource, grant.action) : null;

  return markPermissionGate(async (c: Context, next: Next) => {
    const auth = c.get('auth') as AuthContext | undefined;
    if (!auth) throw new HTTPException(401, { message: 'Not authenticated' });

    if (auth.scope !== 'organization' || !auth.orgId || isAutomationPrincipal(auth)) {
      return requireOrgRead(c, next);
    }
    const named = namedOrgId(c, options.orgIdFrom);
    if (named !== undefined && named !== auth.orgId) {
      return requireOrgRead(c, next);
    }

    // organizations:read keeps its full meaning for an organization user who holds it.
    let granted = false;
    try {
      await requireOrgRead(c, async () => { granted = true; });
    } catch (err) {
      if (!(err instanceof HTTPException) || err.status !== 403) throw err;
    }
    if (granted) return next();

    if (requireGrant) {
      return requireGrant(c, async () => {
        ownOrgOnlyReads.add(c);
        await next();
      });
    }

    const userPerms = await getUserPermissions(auth.user.id, {
      partnerId: auth.partnerId || undefined,
      orgId: auth.orgId,
      scope: auth.scope,
    });
    if (!userPerms) throw new HTTPException(403, { message: 'No permissions found' });
    c.set('permissions', userPerms);
    ownOrgOnlyReads.add(c);
    return next();
  }, gateLabel(options));
}

/**
 * The gate's label names where it reads the organization and which grant an
 * organization user needs, so a registration test fails if a route drops
 * either (for example `organizations:read|own-org@query:orgId+backup:read`).
 */
function gateLabel(options: OrgReadOrOwnOrgReadOptions): string {
  const from = options.orgIdFrom
    ? 'param' in options.orgIdFrom ? `@param:${options.orgIdFrom.param}` : `@query:${options.orgIdFrom.query}`
    : '';
  const grant = options.orgScopeGrant ? `+${options.orgScopeGrant.resource}:${options.orgScopeGrant.action}` : '';
  return `organizations:read|own-org${from}${grant}`;
}
