import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { servicePrincipals } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { validateApiKeyScopeDelegation } from '../services/apiKeyScopes';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
import {
  createServicePrincipal,
  rotateServicePrincipalKey,
  disableServicePrincipal,
  migrateHumanKeyToServicePrincipal,
  ServicePrincipalNotFoundError,
  ApiKeyNotFoundError,
  ApiKeyNotMigratableError,
  ServicePrincipalMcpDomainsConflictError,
} from '../services/servicePrincipals';

// SR2-15: service-principal management. Mounted behind `authMiddleware` ONLY
// (never `apiKeyAuthMiddleware`) — these routes are JWT-user-only by design.
// A service-principal key itself has no interactive-login / MFA / recovery
// surface, so it must never be able to reach its own management surface;
// authMiddleware requires a `Bearer` JWT and rejects an X-API-Key-only
// request outright, which is what enforces that here.
export const servicePrincipalRoutes = new Hono();

// ============================================
// Helpers
// ============================================

async function ensureOrgAccess(
  orgId: string,
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }
  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }
  // system scope has access to all
  return true;
}

function getPagination(query: { page?: string; limit?: string }) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

function mapServicePrincipalError(err: unknown): { status: 404 | 400 | 409; error: string } | null {
  if (err instanceof ServicePrincipalMcpDomainsConflictError) {
    return { status: 409, error: err.message };
  }
  if (err instanceof ServicePrincipalNotFoundError) {
    return { status: 404, error: 'Service principal not found' };
  }
  if (err instanceof ApiKeyNotFoundError) {
    return { status: 404, error: 'API key not found' };
  }
  if (err instanceof ApiKeyNotMigratableError) {
    return { status: 400, error: err.message };
  }
  if (err instanceof Error && err.message.includes('different organization')) {
    return { status: 400, error: err.message };
  }
  return null;
}

// ============================================
// Validation schemas
// ============================================

const listServicePrincipalsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

const createServicePrincipalSchema = z.object({
  orgId: z.string().guid(),
  name: z.string().min(1).max(255),
  scopes: z.array(z.string()).default([]),
});

const migrateKeySchema = z.object({
  keyId: z.string().guid(),
});

const principalIdParamSchema = z.object({ id: z.string().guid() });

// ============================================
// Routes
// ============================================

servicePrincipalRoutes.use('*', authMiddleware);

// GET /service-principals - list for org
servicePrincipalRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  zValidator('query', listServicePrincipalsSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    const conditions: ReturnType<typeof eq>[] = [];

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      conditions.push(eq(servicePrincipals.orgId, auth.orgId));
    } else if (auth.scope === 'partner') {
      if (query.orgId) {
        const hasAccess = await ensureOrgAccess(query.orgId, auth);
        if (!hasAccess) {
          return c.json({ error: 'Access to this organization denied' }, 403);
        }
        conditions.push(eq(servicePrincipals.orgId, query.orgId));
      } else {
        const orgIds = auth.accessibleOrgIds ?? [];
        if (orgIds.length === 0) {
          return c.json({ data: [], pagination: { page, limit, total: 0 } });
        }
        conditions.push(inArray(servicePrincipals.orgId, orgIds) as ReturnType<typeof eq>);
      }
    } else if (auth.scope === 'system' && query.orgId) {
      conditions.push(eq(servicePrincipals.orgId, query.orgId));
    }

    if (query.status) {
      conditions.push(eq(servicePrincipals.status, query.status));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(servicePrincipals)
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    const list = await db
      .select()
      .from(servicePrincipals)
      .where(whereCondition)
      .orderBy(desc(servicePrincipals.createdAt), desc(servicePrincipals.id))
      .limit(limit)
      .offset(offset);

    return c.json({ data: list, pagination: { page, limit, total } });
  }
);

// POST /service-principals - create
servicePrincipalRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('json', createServicePrincipalSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      if (data.orgId !== auth.orgId) {
        return c.json({ error: 'Can only create service principals for your organization' }, 403);
      }
    } else if (auth.scope === 'partner') {
      const hasAccess = await ensureOrgAccess(data.orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    }

    // A service principal is standing access to the org; a Breeze-managed org
    // takes none.
    const managedRefusal = await managedOrgRefusal(data.orgId);
    if (managedRefusal) return c.json(managedRefusal, 409);

    const denied = enforceScopeDelegation(c, data.scopes);
    if (denied) return denied;

    const principal = await createServicePrincipal({
      orgId: data.orgId,
      name: data.name,
      scopes: data.scopes,
      createdBy: auth.user.id,
    });

    return c.json(principal, 201);
  }
);

// GET /service-principals/:id
servicePrincipalRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  zValidator('param', principalIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const [principal] = await db
      .select()
      .from(servicePrincipals)
      .where(eq(servicePrincipals.id, id))
      .limit(1);

    if (!principal) {
      return c.json({ error: 'Service principal not found' }, 404);
    }

    const hasAccess = await ensureOrgAccess(principal.orgId, auth);
    if (!hasAccess) {
      return c.json({ error: 'Access denied' }, 403);
    }

    return c.json(principal);
  }
);

async function requirePrincipalOrgAccess(c: any, id: string) {
  const auth = c.get('auth') as AuthContext;
  const [principal] = await db
    .select()
    .from(servicePrincipals)
    .where(eq(servicePrincipals.id, id))
    .limit(1);

  if (!principal) {
    return { response: c.json({ error: 'Service principal not found' }, 404) };
  }

  const hasAccess = await ensureOrgAccess(principal.orgId, auth);
  if (!hasAccess) {
    return { response: c.json({ error: 'Access denied' }, 403) };
  }

  return { principal, auth };
}

// A service principal has no site axis and is therefore organization-wide.
// Keep this gate separate from scope delegation: every mutation must respect
// the caller's site ceiling, while authority-reducing disable must remain
// available to an unrestricted org admin even if the principal carries scopes
// that admin cannot delegate onto a new credential.
function enforceOrgWidePrincipalManagement(c: any) {
  const permissions = c.get('permissions') as UserPermissions | undefined;
  if (permissions?.allowedSiteIds) {
    return c.json(
      { error: 'Site-restricted users cannot manage service principals, which are organization-wide' },
      403,
    );
  }

  return null;
}

// SR2-15 delegation ceiling. A service-principal key must never carry a scope
// its human actor does not currently hold. Enforced on create AND on every path
// that hands out or re-points a live key (rotate, migrate-key) — guarding create
// alone is a front-door-only check: rotate would still let a sub-ceiling actor
// capture a full-scope credential from an over-scoped principal. Returns a 403
// Response to short-circuit, or null when the actor is within their ceiling.
function enforceScopeDelegation(c: any, scopes: string[]) {
  const orgWideDenied = enforceOrgWidePrincipalManagement(c);
  if (orgWideDenied) return orgWideDenied;

  const permissions = c.get('permissions') as UserPermissions | undefined;

  const delegation = validateApiKeyScopeDelegation(scopes, permissions);
  if (!delegation.ok) {
    return c.json(
      { error: delegation.error, ...(delegation.details ? { details: delegation.details } : {}) },
      delegation.status,
    );
  }

  return null;
}

// POST /service-principals/:id/rotate - mint a new key, revoke the prior one
servicePrincipalRoutes.post(
  '/:id/rotate',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', principalIdParamSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const gate = await requirePrincipalOrgAccess(c, id);
    if ('response' in gate) return gate.response;
    const managedRefusal = await managedOrgRefusal(gate.principal.orgId);
    if (managedRefusal) return c.json(managedRefusal, 409);

    // Rotate hands the caller a fresh live key carrying the principal's scopes,
    // so the actor must currently hold every one of them — otherwise a
    // sub-ceiling actor could capture a full-scope credential from a principal
    // an over-privileged colleague created.
    const denied = enforceScopeDelegation(c, gate.principal.scopes ?? []);
    if (denied) return denied;

    try {
      const rotated = await rotateServicePrincipalKey(id, gate.auth.user.id);
      return c.json({
        ...rotated,
        warning: 'Store this new API key securely. The old key has been revoked and this new key will not be shown again.',
      });
    } catch (err) {
      const mapped = mapServicePrincipalError(err);
      if (mapped) return c.json({ error: mapped.error }, mapped.status);
      throw err;
    }
  }
);

// POST /service-principals/:id/disable - disable and cascade-revoke keys
servicePrincipalRoutes.post(
  '/:id/disable',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', principalIdParamSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const gate = await requirePrincipalOrgAccess(c, id);
    if ('response' in gate) return gate.response;

    const denied = enforceOrgWidePrincipalManagement(c);
    if (denied) return denied;

    try {
      const disabled = await disableServicePrincipal(id, gate.auth.user.id);
      return c.json(disabled);
    } catch (err) {
      const mapped = mapServicePrincipalError(err);
      if (mapped) return c.json({ error: mapped.error }, mapped.status);
      throw err;
    }
  }
);

// POST /service-principals/:id/migrate-key - re-point an existing human key
// onto this principal. The ONLY path that flips api_keys.principal_type.
servicePrincipalRoutes.post(
  '/:id/migrate-key',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', principalIdParamSchema),
  zValidator('json', migrateKeySchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const { keyId } = c.req.valid('json');
    const gate = await requirePrincipalOrgAccess(c, id);
    if ('response' in gate) return gate.response;
    const managedRefusal = await managedOrgRefusal(gate.principal.orgId);
    if (managedRefusal) return c.json(managedRefusal, 409);

    // Re-pointing a human key onto this principal makes it outlive its human
    // creator's off-boarding gate, so the actor must hold the principal's
    // scopes — the same ceiling as create/rotate.
    const denied = enforceScopeDelegation(c, gate.principal.scopes ?? []);
    if (denied) return denied;

    try {
      const migrated = await migrateHumanKeyToServicePrincipal(keyId, id, gate.auth.user.id);
      return c.json(migrated);
    } catch (err) {
      const mapped = mapServicePrincipalError(err);
      if (mapped) return c.json({ error: mapped.error }, mapped.status);
      throw err;
    }
  }
);
