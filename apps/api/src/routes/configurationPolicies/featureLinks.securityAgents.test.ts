import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

/**
 * Security agents: deleting a policy's own security_agents link reverts it to
 * the link it inherits. When the inherited link enables a vendor the override
 * did not, the delete starts installs, so it needs devices:execute + MFA.
 */
const {
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  removeFeatureLinkMock,
  state,
  gates,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  removeFeatureLinkMock: vi.fn(),
  state: {
    permissions: [] as Array<{ resource: string; action: string }>,
    mfa: true,
    auth: {} as Record<string, unknown>,
  },
  // Which lane:category gates are open in this test's manifest.
  gates: { open: new Set<string>(['dell:driver', 'dell:application']) },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    addFeatureLink: addFeatureLinkMock,
    updateFeatureLink: updateFeatureLinkMock,
    removeFeatureLink: removeFeatureLinkMock,
    listFeatureLinks: vi.fn(),
    validateFeaturePolicyExists: vi.fn(async () => ({ valid: true })),
  };
});

vi.mock('../../services/oemUpdates/toolManifest', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/oemUpdates/toolManifest')>();
  return { ...original, isCategoryOpen: (lane: string, category: string) => gates.open.has(`${lane}:${category}`) };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

import { featureLinkRoutes } from './featureLinks';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARENT_ID = '55555555-5555-5555-5555-555555555555';
const LINK_ID = '44444444-4444-4444-4444-444444444444';
const PARTNER_ID = '99999999-9999-9999-9999-999999999999';

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      token: { scope: 'organization', mfa: state.mfa },
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (orgId: string) => orgId === ORG_ID,
      orgCondition: () => undefined,
      ...state.auth,
    } as any);
    c.set('permissions', { permissions: state.permissions, partnerId: null, orgId: ORG_ID, roleId: 'role-1', scope: 'organization' } as any);
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const ENABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: true }] };
const ENABLED_WINDOWS = { version: 1, agents: [{ vendor: 'huntress', enabled: true, platforms: ['windows'] }] };
const BOTH = { version: 1, agents: [{ vendor: 'huntress', enabled: true }, { vendor: 'controld', enabled: true }] };
const OPT_OUT = { version: 1, agents: [] };

const POLICY = { id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy', parentPolicyId: null, featureLinks: [] as any[] };
const OWN = (inlineSettings: unknown) => ({ id: LINK_ID, featureType: 'security_agents', featurePolicyId: null, inlineSettings });
const child = (parentSettings: unknown | undefined, ownSettings: unknown) => ({
  ...POLICY,
  parentPolicyId: PARENT_ID,
  featureLinks: [OWN(ownSettings)],
  parentPolicy: {
    id: PARENT_ID,
    featureLinks: parentSettings === undefined ? [] : [{ id: 'parent-link', featureType: 'security_agents', inlineSettings: parentSettings }],
  },
});

function del(app: Hono) {
  return app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
}

const WRITE_ONLY = [{ resource: 'devices', action: 'write' }];
const WRITE_AND_EXECUTE = [...WRITE_ONLY, { resource: 'devices', action: 'execute' }];

describe('DELETE /:id/features/:linkId — security agents override revert', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = WRITE_ONLY;
    state.mfa = true;
    state.auth = {};
    app = buildApp();
    removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'security_agents' });
  });

  it('deleting an opt-out override under a parent that enables a vendor needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(child(ENABLED, OPT_OUT));
    const res = await del(app);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('security_agents_execute_required');
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('a revert that adds a vendor or widens platforms needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(child(BOTH, ENABLED));
    expect((await del(app)).status).toBe(403);
    getConfigPolicyMock.mockResolvedValue(child(ENABLED, ENABLED_WINDOWS));
    expect((await del(app)).status).toBe(403);
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('an unresolvable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...child(undefined, OPT_OUT), parentPolicy: null });
    expect((await del(app)).status).toBe(403);
  });

  it('with execute and MFA the revert goes through', async () => {
    state.permissions = WRITE_AND_EXECUTE;
    getConfigPolicyMock.mockResolvedValue(child(ENABLED, OPT_OUT));
    expect((await del(app)).status).toBe(200);
  });

  it('with execute but no MFA the gate itself refuses', async () => {
    state.permissions = WRITE_AND_EXECUTE;
    state.mfa = false;
    getConfigPolicyMock.mockResolvedValue(child(ENABLED, OPT_OUT));
    const res = await del(app);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MFA_REQUIRED');
  });

  it('a delete that starts nothing new needs only devices.write', async () => {
    for (const policy of [
      { ...POLICY, featureLinks: [OWN(ENABLED)] },
      child(undefined, ENABLED),
      child(OPT_OUT, ENABLED),
      child(ENABLED, BOTH),
      child(ENABLED_WINDOWS, ENABLED),
    ]) {
      getConfigPolicyMock.mockResolvedValue(policy);
      expect((await del(app)).status).toBe(200);
    }
  });
});
