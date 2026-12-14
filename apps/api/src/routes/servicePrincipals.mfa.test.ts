/**
 * Moving a key onto a service principal runs through the real `requireMfa`
 * gate: the sibling route suite mocks it out, so this file keeps the real one
 * and mocks only what sits before it (session, permission) and the service.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PRINCIPAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

vi.mock('../services', () => ({}));

vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([{ id: PRINCIPAL_ID, orgId: ORG_ID, scopes: ['ai:read'] }])),
        })),
      })),
    })),
  },
}));

vi.mock('../db/schema', () => ({
  servicePrincipals: { id: 'id', orgId: 'orgId', status: 'status', createdAt: 'createdAt' },
}));

vi.mock('../services/servicePrincipals', () => {
  class ServicePrincipalNotFoundError extends Error {}
  class ApiKeyNotFoundError extends Error {}
  class ServicePrincipalMcpDomainsConflictError extends Error {}
  class ApiKeyNotMigratableError extends Error {}
  return {
    createServicePrincipal: vi.fn(),
    rotateServicePrincipalKey: vi.fn(),
    disableServicePrincipal: vi.fn(),
    migrateHumanKeyToServicePrincipal: vi.fn(),
    ServicePrincipalNotFoundError,
    ApiKeyNotFoundError,
    ServicePrincipalMcpDomainsConflictError,
    ApiKeyNotMigratableError,
  };
});

const session = vi.hoisted(() => ({ mfa: false }));

vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: vi.fn((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        partnerId: null,
        orgId: ORG_ID,
        user: { id: 'admin-1', email: 'admin@example.com' },
        token: { mfa: session.mfa },
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
      });
      return next();
    }),
    // An administrator who holds organizations:write.
    requirePermission: vi.fn(() => async (c: any, next: any) => {
      c.set('permissions', {
        permissions: [{ resource: '*', action: '*' }],
        partnerId: null,
        orgId: ORG_ID,
        roleId: 'role-1',
        scope: 'organization',
        allowedSiteIds: undefined,
      });
      return next();
    }),
  };
});

import { requireMfa } from '../middleware/auth';
import { migrateHumanKeyToServicePrincipal } from '../services/servicePrincipals';
import { servicePrincipalRoutes } from './servicePrincipals';

describe('POST /service-principals/:id/migrate-key and the MFA gate', () => {
  let app: Hono;

  beforeEach(() => {
    vi.mocked(migrateHumanKeyToServicePrincipal).mockReset();
    app = new Hono();
    app.route('/service-principals', servicePrincipalRoutes);
  });

  const migrate = () =>
    app.request(`/service-principals/${PRINCIPAL_ID}/migrate-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyId: KEY_ID }),
    });

  it('runs the real MFA gate, not a stand-in', () => {
    expect(vi.isMockFunction(requireMfa)).toBe(false);
  });

  it('refuses an administrator session without MFA with 403 MFA_REQUIRED and never calls the service', async () => {
    session.mfa = false;

    const res = await migrate();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(migrateHumanKeyToServicePrincipal).not.toHaveBeenCalled();
  });

  it('lets an administrator session with MFA through to the service', async () => {
    session.mfa = true;
    vi.mocked(migrateHumanKeyToServicePrincipal).mockResolvedValue({
      id: KEY_ID,
      orgId: ORG_ID,
      principalType: 'service',
      principalId: PRINCIPAL_ID,
      scopes: ['ai:read'],
    } as any);

    const res = await migrate();

    expect(res.status).toBe(200);
    expect(migrateHumanKeyToServicePrincipal).toHaveBeenCalledWith(KEY_ID, PRINCIPAL_ID, 'admin-1');
  });
});
