import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

// Permissions resolve from this table: `${userId}:${orgId}` → grants.
const grantsByMembership = new Map<string, string[] | null>();

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    ORGS_READ: { resource: 'organizations', action: 'read' },
    BACKUP_READ: { resource: 'backup', action: 'read' },
  },
  getUserPermissions: vi.fn(async (userId: string, ctx: { orgId?: string; partnerId?: string }) => {
    const grants = grantsByMembership.get(`${userId}:${ctx.orgId ?? ctx.partnerId ?? ''}`);
    if (!grants) return null;
    return {
      permissions: grants.map((g) => {
        const [resource, action] = g.split(':');
        return { resource, action };
      }),
      partnerId: null,
      orgId: ctx.orgId ?? null,
      roleId: 'role',
      scope: 'organization',
      allowedSiteIds: userId === 'site-user' ? ['site-1'] : undefined,
    };
  }),
}));

// A faithful stand-in for middleware/auth's requirePermission (the real one
// drags in the database and Redis): 401 without auth, 403 for an automation
// principal, 403 'No permissions found' without a role, 403 without the
// grant, else `permissions` is set and the chain continues.
vi.mock('./auth', async () => {
  const { getUserPermissions } = await import('../services/permissions');
  return {
    requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
      const auth = c.get('auth');
      if (!auth) throw new HTTPException(401, { message: 'Not authenticated' });
      if (auth.principal?.kind === 'ai_agent') throw new HTTPException(403, { message: 'automation' });
      const perms = await getUserPermissions(auth.user.id, { orgId: auth.orgId ?? undefined, partnerId: auth.partnerId ?? undefined });
      if (!perms) throw new HTTPException(403, { message: 'No permissions found' });
      if (!perms.permissions.some((p: any) => p.resource === resource && p.action === action)) {
        throw new HTTPException(403, { message: 'Permission denied' });
      }
      c.set('permissions', perms);
      await next();
    },
  };
});

import { isOwnOrgOnlyRead, requireOrgReadOrOwnOrgRead, type OrgReadOrOwnOrgReadOptions } from './orgReadOrOwnOrgRead';

const OWN_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';

type Caller = {
  userId: string;
  scope: 'organization' | 'partner' | 'system';
  orgId?: string | null;
  partnerId?: string | null;
  principal?: { kind: string };
} | null;

function app(caller: Caller, options: OrgReadOrOwnOrgReadOptions = {}) {
  const a = new Hono();
  a.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    throw err;
  });
  a.use('*', async (c, next) => {
    if (caller) {
      c.set('auth', {
        principal: caller.principal ?? { kind: 'user_session' },
        user: { id: caller.userId },
        scope: caller.scope,
        orgId: caller.orgId ?? null,
        partnerId: caller.partnerId ?? null,
      } as never);
    }
    await next();
  });
  const respond = (c: any) => {
    const perms = c.get('permissions') as { allowedSiteIds?: string[] } | undefined;
    return c.json({ ownOrgOnly: isOwnOrgOnlyRead(c), allowedSiteIds: perms?.allowedSiteIds ?? null, permissionsSet: perms !== undefined });
  };
  a.get('/orgs/:id', requireOrgReadOrOwnOrgRead(options), respond);
  a.get('/list', requireOrgReadOrOwnOrgRead(options), respond);
  return a;
}

const orgUser = (userId = 'org-admin'): Caller => ({ userId, scope: 'organization', orgId: OWN_ORG, partnerId: PARTNER });

beforeEach(() => {
  grantsByMembership.clear();
  grantsByMembership.set(`org-admin:${OWN_ORG}`, ['backup:read', 'devices:read']);
  grantsByMembership.set(`org-viewer:${OWN_ORG}`, ['devices:read']);
  grantsByMembership.set(`site-user:${OWN_ORG}`, ['backup:read', 'devices:read']);
  grantsByMembership.set(`custom-org-reader:${OWN_ORG}`, ['organizations:read']);
  grantsByMembership.set(`partner-reader:${PARTNER}`, ['organizations:read']);
  grantsByMembership.set(`partner-tech:${PARTNER}`, ['backup:read', 'devices:read']);
});

describe('requireOrgReadOrOwnOrgRead — path-param own-org reads', () => {
  const opts: OrgReadOrOwnOrgReadOptions = { orgIdFrom: { param: 'id' } };

  it('admits an organization user without organizations:read reading its own org, flagged own-org-only', async () => {
    const res = await app(orgUser(), opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ownOrgOnly: true, allowedSiteIds: null, permissionsSet: true });
  });

  it('refuses the same user naming another org exactly as the strict gate does (403 Permission denied)', async () => {
    const res = await app(orgUser(), opts).request(`/orgs/${OTHER_ORG}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Permission denied' });
  });

  it('an organization user holding organizations:read is admitted as before, not flagged', async () => {
    const res = await app(orgUser('custom-org-reader'), opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(200);
    expect((await res.json()).ownOrgOnly).toBe(false);
  });

  it('a site-restricted organization user keeps its site restriction in permissions', async () => {
    const res = await app(orgUser('site-user'), opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ownOrgOnly: true, allowedSiteIds: ['site-1'], permissionsSet: true });
  });

  it('refuses an organization user with no role in the org', async () => {
    const res = await app(orgUser('stranger'), opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'No permissions found' });
  });

  it('partner scope is unchanged: organizations:read admits, its absence refuses', async () => {
    const reader = await app({ userId: 'partner-reader', scope: 'partner', partnerId: PARTNER }, opts).request(`/orgs/${OWN_ORG}`);
    expect(reader.status).toBe(200);
    expect((await reader.json()).ownOrgOnly).toBe(false);
    const tech = await app({ userId: 'partner-tech', scope: 'partner', partnerId: PARTNER }, opts).request(`/orgs/${OWN_ORG}`);
    expect(tech.status).toBe(403);
  });

  it('an organization token with no orgId gets the strict gate', async () => {
    const res = await app({ userId: 'org-admin', scope: 'organization', orgId: null, partnerId: PARTNER }, opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(403);
  });

  it('an automation principal in organization scope gets the strict gate (refused)', async () => {
    const res = await app({ ...orgUser()!, principal: { kind: 'ai_agent' } }, opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'automation' });
  });

  it('unauthenticated is 401', async () => {
    const res = await app(null, opts).request(`/orgs/${OWN_ORG}`);
    expect(res.status).toBe(401);
  });
});

describe('requireOrgReadOrOwnOrgRead — query-named org with a domain grant', () => {
  const opts: OrgReadOrOwnOrgReadOptions = { orgIdFrom: { query: 'orgId' }, orgScopeGrant: { resource: 'backup', action: 'read' } };

  it('admits an org user with backup:read and no orgId named', async () => {
    const res = await app(orgUser(), opts).request('/list');
    expect(res.status).toBe(200);
    expect((await res.json()).ownOrgOnly).toBe(true);
  });

  it('admits an org user with backup:read naming its own org', async () => {
    const res = await app(orgUser(), opts).request(`/list?orgId=${OWN_ORG}`);
    expect(res.status).toBe(200);
  });

  it('refuses an org user naming another org (strict gate)', async () => {
    const res = await app(orgUser(), opts).request(`/list?orgId=${OTHER_ORG}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Permission denied' });
  });

  it('refuses an org user without the domain grant', async () => {
    const res = await app(orgUser('org-viewer'), opts).request('/list');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Permission denied' });
  });

  it('keeps the site restriction for a site-restricted org user', async () => {
    const res = await app(orgUser('site-user'), opts).request('/list');
    expect(res.status).toBe(200);
    expect((await res.json()).allowedSiteIds).toEqual(['site-1']);
  });

  it('a partner user holding backup:read but not organizations:read stays refused', async () => {
    const res = await app({ userId: 'partner-tech', scope: 'partner', partnerId: PARTNER }, opts).request('/list');
    expect(res.status).toBe(403);
  });
});
