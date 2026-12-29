import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { onedriveHelperInlineSettingsSchema } from '@breeze/shared/validators';
import { writeRouteAudit } from '../../services/auditEvents';

// Hoist mock values so they're available in vi.mock factories
const {
  getRetiredFeatureLinkMock,
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  removeFeatureLinkMock,
  listFeatureLinksMock,
  validateFeaturePolicyExistsMock,
  isBackupProfileReferenceMock,
} = vi.hoisted(() => ({
  getRetiredFeatureLinkMock: vi.fn(),
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  removeFeatureLinkMock: vi.fn(),
  listFeatureLinksMock: vi.fn(),
  validateFeaturePolicyExistsMock: vi.fn(),
  isBackupProfileReferenceMock: vi.fn(),
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getRetiredFeatureLink: getRetiredFeatureLinkMock,
    getConfigPolicy: getConfigPolicyMock,
    addFeatureLink: addFeatureLinkMock,
    updateFeatureLink: updateFeatureLinkMock,
    removeFeatureLink: removeFeatureLinkMock,
    listFeatureLinks: listFeatureLinksMock,
    validateFeaturePolicyExists: validateFeaturePolicyExistsMock,
    isBackupProfileReference: isBackupProfileReferenceMock,
  };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  // See featureLinks.siteScope.test.ts for why this export is required now
  // that the route imports services/monitors/monitorService.
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

// The MFA answer is per-test controllable, DEFAULTING TO TRUE so every
// pre-existing case in this file keeps exactly its current meaning (they are
// about inline-settings validation and partner-wide scope, not MFA).
// This is an ORDERING stand-in: it proves `requireMfa()` runs ahead of every
// handler body. What the real gate ACCEPTS is asserted in `crud.test.ts`,
// which mounts the genuine middleware via `importOriginal`.
const { mfaState, permState } = vi.hoisted(() => ({
  mfaState: { satisfied: true },
  // #5511 W02: resolved permissions, as requirePermission would set them.
  // Default to the strongest grant so every pre-existing case in this file
  // keeps its current meaning; the hpCmsl cases narrow it per test.
  permState: { permissions: { permissions: [{ resource: '*', action: '*' }] } as any },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (!mfaState.satisfied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    await next();
  }),
  // hpCmslGate.ts re-checks MFA itself (a belt to the route-level requireMfa).
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

// Whether a linked software policy's executable rules are in force (a DB read)
// is covered in featureLinks.executableRules.test.ts.
vi.mock('../../services/configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: vi.fn(async () => false),
}));
vi.mock('../../services/configPolicyAutomaticUninstall', () => ({
  softwarePolicyUninstallsInForce: vi.fn(async () => false),
  parentPolicyBringsAutomaticUninstall: vi.fn(async () => false),
  defaultListLinkBringsAutomaticUninstall: vi.fn(async () => false),
}));

import { featureLinkRoutes } from './featureLinks';


const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const LINK_ID = '33333333-3333-3333-3333-333333333333';

function makeAuth(overrides: Record<string, unknown> = {}): any {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    partnerId: null,
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: { scope: 'organization' },
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: () => undefined,
    ...overrides,
  };
}

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', makeAuth());
    c.set('permissions', permState.permissions);
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const STUB_POLICY = {
  id: POLICY_ID,
  orgId: ORG_ID,
  name: 'Test Policy',
  featureLinks: [],
};

const PARENT_POLICY_ID = '55555555-5555-5555-5555-555555555555';

const STUB_POLICY_WITH_PATCH_LINK = {
  ...STUB_POLICY,
  featureLinks: [{ id: LINK_ID, featureType: 'patch' }],
};

const STUB_POLICY_WITH_PAM_LINK = {
  ...STUB_POLICY,
  featureLinks: [{ id: LINK_ID, featureType: 'pam' }],
};

describe('featureLinks routes', () => {
  // Most cases here exercise the permission/MFA rules of enabling collection, which the hidden feature
  // would refuse first; the hidden-feature cases below switch preview off themselves.
  beforeEach(() => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'hp_warranty_collection');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('reader per route (W03a)', () => {
    it('GET /:id/features reads with the read predicate; the link writes keep the write-side reader', async () => {
      vi.clearAllMocks();
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      listFeatureLinksMock.mockResolvedValue([]);
      const app = buildApp();
      const res = await app.request(`/${POLICY_ID}/features`);
      expect(res.status).toBe(200);
      expect(getConfigPolicyMock).toHaveBeenCalledWith(POLICY_ID, expect.anything(), { access: 'read' });

      getConfigPolicyMock.mockClear();
      getConfigPolicyMock.mockResolvedValue(null);
      await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
      for (const call of getConfigPolicyMock.mock.calls) expect(call).toHaveLength(2);
    });

    it("GET /:id/features returns a partner-wide policy's links display-safe to organization scope", async () => {
      vi.clearAllMocks();
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, orgId: null, partnerId: 'partner-1' });
      listFeatureLinksMock.mockResolvedValue([{
        id: LINK_ID, featureType: 'automation',
        inlineSettings: { items: [{ name: 'Nightly', actions: [{ type: 'execute_command', command: 'net user svc value /add' }] }] },
      }]);
      const res = await buildApp().request(`/${POLICY_ID}/features`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].inlineSettings.items[0].actions[0]).toEqual({ type: 'execute_command' });
    });
  });

  describe('MFA boundary for every feature-link mutation', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mfaState.satisfied = false;
    });

    it.each([
      ['add', `/${POLICY_ID}/features`, 'POST', { featureType: 'pam', inlineSettings: {} }, addFeatureLinkMock],
      ['update', `/${POLICY_ID}/features/${LINK_ID}`, 'PATCH', { inlineSettings: {} }, updateFeatureLinkMock],
      ['remove', `/${POLICY_ID}/features/${LINK_ID}`, 'DELETE', undefined, removeFeatureLinkMock],
    ] as const)('denies %s before policy lookup, mutation, or audit', async (_name, path, method, body, sink) => {
      const app = buildApp();
      const res = await app.request(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ code: 'MFA_REQUIRED' });
      expect(getConfigPolicyMock).not.toHaveBeenCalled();
      expect(sink).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  let app: Hono;

  beforeEach(() => {
    // A case that flips the MFA answer must not leak into the next one.
    mfaState.satisfied = true;
    permState.permissions = { permissions: [{ resource: '*', action: '*' }] } as any;
    vi.clearAllMocks();
    app = buildApp();
  });

  it.each(['alert_rule', 'monitoring'])('PATCH on retired %s returns 410 before writes', async featureType => {
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType }] });
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inlineSettings: {} }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ retiredFeatureType: featureType });
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('PATCH finds a retired link omitted from the public policy listing', async () => {
    getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    getRetiredFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'monitoring' });
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inlineSettings: {} }),
    });
    expect(res.status).toBe(410);
    expect(getRetiredFeatureLinkMock).toHaveBeenCalledWith(POLICY_ID, LINK_ID);
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    getRetiredFeatureLinkMock.mockReset();
  });

  it('does not look up a retired link when the policy is inaccessible', async () => {
    getConfigPolicyMock.mockResolvedValue(null);
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inlineSettings: {} }),
    });
    expect(res.status).toBe(404);
    expect(getRetiredFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PATCH'])('validates hardware bounds on %s before mutation', async method => {
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'hardware_monitoring' }] });
    validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
    addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'hardware_monitoring' });
    updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'hardware_monitoring' });
    const res = await app.request(`/${POLICY_ID}/features${method === 'PATCH' ? '/' + LINK_ID : ''}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(method === 'POST' ? { featureType: 'hardware_monitoring' } : {}),
        inlineSettings: { pollIntervalMinutes: 1 },
      }),
    });
    expect(res.status).toBe(400);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PATCH'])(
    'validates time settings on %s before mutation',
    async (method) => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'time_sync' }],
      });
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      const res = await app.request(
        `/${POLICY_ID}/features${method === 'PATCH' ? '/' + LINK_ID : ''}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(method === 'POST' ? { featureType: 'time_sync' } : {}),
            inlineSettings: { enforceNtp: true },
          }),
        },
      );
      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    },
  );

  it.each(['POST', 'PATCH'])(
    'validates workload inventory settings on %s before mutation',
    async (method) => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'workload_inventory' }],
      });
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      const res = await app.request(
        `/${POLICY_ID}/features${method === 'PATCH' ? '/' + LINK_ID : ''}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(method === 'POST' ? { featureType: 'workload_inventory' } : {}),
            inlineSettings: { intervalMinutes: 5 },
          }),
        },
      );
      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    },
  );

  // ============================================================
  // POST /:id/features — pam inlineSettings validation (Fix A)
  // ============================================================

  describe('POST /:id/features — pam inlineSettings validation', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      isBackupProfileReferenceMock.mockResolvedValue(false);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'pam' });
    });

    it('rejects pam inlineSettings with uacInterceptionEnabled as string "false" → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          inlineSettings: { uacInterceptionEnabled: 'false' },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toMatch(/pam/i);
      // Must name the field
      const details = body.details as any;
      expect(details?.fieldErrors?.uacInterceptionEnabled ?? body.issues).toBeTruthy();
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects pam inlineSettings with uacInterceptionEnabled as number 0 → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          inlineSettings: { uacInterceptionEnabled: 0 },
        }),
      });

      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts pam inlineSettings with uacInterceptionEnabled: false (boolean) → 201', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          inlineSettings: { uacInterceptionEnabled: false },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('accepts pam inlineSettings: {} (omitted key treated as default) → 201', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          inlineSettings: {},
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('accepts pam link with only featurePolicyId (no inlineSettings) → 201', async () => {
      // addFeatureLinkSchema requires at least one of featurePolicyId or inlineSettings;
      // providing featurePolicyId alone skips the pam inlineSettings validation branch.
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          featurePolicyId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('returns 409 (not 500) when the feature type is already linked to this policy', async () => {
      // addFeatureLink uses .onConflictDoNothing().returning() rather than
      // raising a 23505: withDbAccessContext wraps the request in a postgres.js
      // transaction that re-throws the original error at commit time even
      // after it's caught, turning a mapped 409 back into a raw 500 (see
      // createCatalogItem in catalogService.ts). A null return from the
      // mocked service is how the route detects the duplicate feature link.
      addFeatureLinkMock.mockResolvedValue(null);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          inlineSettings: {},
        }),
      });

      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual({
        error: 'Feature type "pam" already linked to this policy',
      });
    });

    it('rejects pam inlineSettings with unknown extra key (strict passthrough behavior)', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'pam',
          inlineSettings: { uacInterceptionEnabled: true, unknownKey: 'extra' },
        }),
      });

      // strict() rejects unknown keys → 400
      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // PATCH /:id/features/:linkId — pam inlineSettings validation (Fix A)
  // ============================================================

  describe('automation and compliance links carry the writer\'s script authority', () => {
    const SCRIPT_ID = '44444444-4444-4444-8444-444444444444';
    const runScriptSettings = {
      items: [{ name: 'Nightly fix', triggerType: 'manual', actions: [{ type: 'run_script', scriptId: SCRIPT_ID }] }],
    };

    // A run_script automation also needs devices:execute + MFA (its own gate,
    // which answers first), so these writers hold it.
    it('POST passes scriptsExecute=false for a writer without scripts:execute', async () => {
      permState.permissions = { permissions: [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }] } as any;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'automation' });
      await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'automation', inlineSettings: runScriptSettings }),
      });
      const options = addFeatureLinkMock.mock.calls[0]?.[6];
      expect(options?.codeAuthority?.scriptsExecute).toBe(false);
      expect(options?.codeAuthority?.canAccessOrg(ORG_ID)).toBe(true);
    });

    it('POST maps the shared refusal to its status and code', async () => {
      const { ConfigPolicyCodeAuthoringError } = await import('../../services/configPolicyCodeAuthoring');
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockRejectedValue(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'compliance', inlineSettings: { items: [{ name: 'Firewall', remediationScriptId: SCRIPT_ID, rules: [] }] } }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Record<string, unknown>).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
    });

    it('PATCH of an automation link passes scriptsExecute=true for a writer that holds it', async () => {
      permState.permissions = { permissions: [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }, { resource: 'scripts', action: 'execute' }] } as any;
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'automation' }] });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'automation' });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: runScriptSettings }),
      });
      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock.mock.calls[0]?.[5]?.codeAuthority?.scriptsExecute).toBe(true);
    });

    it('DELETE passes the caller\'s authority, since a child then follows its parent\'s link', async () => {
      permState.permissions = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'automation' }] });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'automation', kept: false });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(removeFeatureLinkMock.mock.calls[0]?.[2]?.codeAuthority?.scriptsExecute).toBe(false);
    });

    it('DELETE maps the shared refusal to its status and code', async () => {
      const { ConfigPolicyCodeAuthoringError } = await import('../../services/configPolicyCodeAuthoring');
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'automation' }] });
      removeFeatureLinkMock.mockRejectedValue(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Record<string, unknown>).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
    });
  });

  describe('PATCH /:id/features/:linkId — pam inlineSettings validation', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_PAM_LINK);
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'pam' });
    });

    it('rejects update pam inlineSettings with uacInterceptionEnabled as string "false" → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { uacInterceptionEnabled: 'false' },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toMatch(/pam/i);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts update pam inlineSettings with uacInterceptionEnabled: true (boolean) → 200', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { uacInterceptionEnabled: true },
        }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalled();
    });
  });

  // ============================================================
  // Sanity: patch feature type validation still works
  // ============================================================

  describe('POST /:id/features — patch inlineSettings validation (regression guard)', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });
    });

    it('rejects patch inlineSettings with invalid scheduleTime → 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'patch',
          inlineSettings: { scheduleTime: '99:99' },
        }),
      });

      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });
  });

  // #8188: policy-level approval keys are retired. A stale tab still sends them
  // and the route must accept the write (no refusal code any more). The service
  // is mocked here, so stripping itself is proven in configurationPolicy.test.ts
  // ("patch feature link writes strip retired approval keys").
  describe('patch writes carrying retired approval keys (#8188)', () => {
    const RING_ID = '44444444-4444-4444-8444-444444444444';
    const STALE_INLINE = {
      scheduleTime: '04:00',
      autoApprove: true,
      autoApproveSeverities: ['critical'],
      autoApproveDeferralDays: 3,
      apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
    };

    beforeEach(() => {
      vi.clearAllMocks();
      mfaState.satisfied = true;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_PATCH_LINK);
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });
    });

    it('PATCH with the retired keys (and a ring change) is accepted, not refused', async () => {
      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featurePolicyId: RING_ID, inlineSettings: STALE_INLINE }),
      });
      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalledTimes(1);
      expect(updateFeatureLinkMock.mock.calls[0]![1].featurePolicyId).toBe(RING_ID);
      expect(updateFeatureLinkMock.mock.calls[0]![1].inlineSettings).toMatchObject({ scheduleTime: '04:00' });
    });

    it('POST with the retired keys is accepted, not refused', async () => {
      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'patch', inlineSettings: STALE_INLINE }),
      });
      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('feature link reserved export material validation', () => {
    it.each([
      'security', 'software_policy', 'peripheral_control',
      'warranty', 'helper', 'vulnerability',
    ] as const)('rejects nested reserved material on POST for %s before service work', async (featureType) => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType,
          inlineSettings: {
            nested: { __breezePatchInlineMirror: 'attacker-value' },
          },
        }),
      });

      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
      expect(await res.text()).not.toMatch(/__breezePatchInlineMirror|attacker-value/u);
    });

    it('rejects nested reserved material on PATCH before service work', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: {
            nested: [{ __breezePatchInlineMirror: 'attacker-value' }],
          },
        }),
      });

      expect(res.status).toBe(400);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
      expect(await res.text()).not.toMatch(/__breezePatchInlineMirror|attacker-value/u);
    });
  });

  // ============================================================
  // POST /:id/features — org-scoped features rejected on partner-wide (#1724)
  // ============================================================
  describe('POST /:id/features — org-scoped features rejected on partner-wide policy', () => {
    const PARTNER_POLICY = {
      id: POLICY_ID,
      orgId: null,
      partnerId: '99999999-9999-9999-9999-999999999999',
      name: 'Partner-wide',
      featureLinks: [],
    };

    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(PARTNER_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'backup' });
      // Writes on a partner-wide policy require the partner-wide capability —
      // rebuild the app with a full-partner-admin auth so the tests below
      // exercise the per-feature-type behavior, not the capability gate.
      app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_POLICY.partnerId,
          partnerOrgAccess: 'all',
        }));
        // A security link with auto-quarantine on (the default) checks
        // devices:execute from the resolved permissions.
        c.set('permissions', permState.permissions);
        await next();
      });
      app.route('/', featureLinkRoutes);
    });

    it('denies ANY feature-link write on a partner-wide policy without full partner org access → 403', async () => {
      // A 'selected'-access partner user can SEE the partner-wide policy but
      // must not edit its feature links (all-orgs blast radius, same rationale
      // as the create/assign guards).
      const appSelected = new Hono();
      appSelected.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_POLICY.partnerId,
          partnerOrgAccess: 'selected',
        }));
        await next();
      });
      appSelected.route('/', featureLinkRoutes);

      const res = await appSelected.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'patch', inlineSettings: { scheduleTime: '02:00' } }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(String(body.error)).toMatch(/full partner org access/);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('ALLOWS the system_protection feature on a partner-owned policy → 201, storing the parsed settings (#4754)', async () => {
      // Inline-only feature: not in ORG_SCOPED_ONLY_FEATURE_TYPES, and
      // deliberately NOT in PARTNER_LINKABLE_FEATURE_TYPES (that set governs
      // featurePolicyId links to standalone tables; system_protection has none).
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'system_protection' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'system_protection', inlineSettings: { beforeScripts: true } }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledWith(
        POLICY_ID,
        'system_protection',
        undefined,
        { beforePatching: true, beforeScripts: true, beforeSoftwareInstall: false, labelPrefix: 'Breeze' },
        expect.anything(),
      );
    });

    it('still denies a system_protection write on a partner-wide policy without full partner org access → 403 (#4754)', async () => {
      const appSelected = new Hono();
      appSelected.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_POLICY.partnerId,
          partnerOrgAccess: 'selected',
        }));
        await next();
      });
      appSelected.route('/', featureLinkRoutes);

      const res = await appSelected.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'system_protection', inlineSettings: { beforeScripts: true } }),
      });

      expect(res.status).toBe(403);
      expect(String((await res.json()).error)).toMatch(/full partner org access/);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('denies feature-link DELETE on a partner-wide policy without full partner org access → 403', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...PARTNER_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'patch' }],
      });
      const appSelected = new Hono();
      appSelected.use('*', async (c, next) => {
        c.set('auth', makeAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_POLICY.partnerId,
          partnerOrgAccess: 'selected',
        }));
        await next();
      });
      appSelected.route('/', featureLinkRoutes);

      const res = await appSelected.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    // onedrive_helper is in ORG_SCOPED_ONLY_FEATURES and is covered by its
    // own test below. patch is deliberately NOT rejected: rings are
    // partner-axis and the scheduler groups by device org (#1724 follow-up).
    it('accepts the backup feature on a partner-owned policy (profiles, spec 2026-07-13)', async () => {
      // backup left ORG_SCOPED_ONLY_FEATURE_TYPES with the profiles model:
      // settings are dual-axis and partner-wide links resolve each device
      // org's default destination at job time.
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'backup' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'backup',
          inlineSettings: { backupMode: 'file', targets: { paths: ['C:\\Data'] } },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('rejects the onedrive_helper feature on a partner-owned policy → 400 via ORG_SCOPED_ONLY_FEATURES (no insert)', async () => {
      // onedrive_helper carries a concrete org_id FK (library mappings are
      // org-owned), so it's in ORG_SCOPED_ONLY_FEATURE_TYPES alongside backup —
      // this must 400 through the same partner-wide gate, before ever reaching
      // the onedrive_helper inlineSettings schema validation.
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'onedrive_helper', inlineSettings: {} }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(String(body.error)).toContain('not supported on partner-wide policies');
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('ALLOWS the patch feature on a partner-owned policy → 201 (rings are partner-axis)', async () => {
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Minimal valid patch inline settings (defaults fill the rest).
        body: JSON.stringify({ featureType: 'patch', inlineSettings: { scheduleTime: '02:00' } }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('ALLOWS linking a patch update ring (featurePolicyId) on a partner-owned policy → 201', async () => {
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'patch',
          featurePolicyId: '44444444-4444-4444-4444-444444444444',
          inlineSettings: { scheduleTime: '02:00' },
        }),
      });

      expect(res.status).toBe(201);
      // Validation must receive the policy's partnerId so it resolves the
      // partner-axis ring without an owning org.
      expect(validateFeaturePolicyExistsMock).toHaveBeenCalledWith(
        'patch',
        '44444444-4444-4444-4444-444444444444',
        expect.objectContaining({ orgId: null, partnerId: PARTNER_POLICY.partnerId })
      );
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('ALLOWS linking a partner-owned SOFTWARE POLICY template on a partner-owned policy → 201 (#2126)', async () => {
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'software_policy' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'software_policy',
          featurePolicyId: '55555555-5555-4555-8555-555555555555',
        }),
      });

      expect(res.status).toBe(201);
      expect(validateFeaturePolicyExistsMock).toHaveBeenCalledWith(
        'software_policy',
        '55555555-5555-4555-8555-555555555555',
        expect.objectContaining({ orgId: null, partnerId: PARTNER_POLICY.partnerId })
      );
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('ALLOWS linking a partner-owned SECURITY policy template on a partner-owned policy → 201 (#2127)', async () => {
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'security' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'security',
          featurePolicyId: '66666666-6666-4666-8666-666666666666',
        }),
      });

      expect(res.status).toBe(201);
      expect(validateFeaturePolicyExistsMock).toHaveBeenCalledWith(
        'security',
        '66666666-6666-4666-8666-666666666666',
        expect.objectContaining({ orgId: null, partnerId: PARTNER_POLICY.partnerId })
      );
    });

    it('allows linking a partner-wide backup profile on a partner-owned policy (spec 2026-07-13)', async () => {
      // backup graduated to PARTNER_LINKABLE with the profiles model —
      // featurePolicyId references a dual-ownership backup_profiles row and
      // validateFeaturePolicyExists enforces the ownership axes.
      isBackupProfileReferenceMock.mockResolvedValue(true);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'backup' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'backup',
          featurePolicyId: '44444444-4444-4444-4444-444444444444',
          inlineSettings: { schedule: { frequency: 'daily', time: '03:00' } },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
      expect(validateFeaturePolicyExistsMock).toHaveBeenCalled();
    });

    it('still allows an org-derived feature (security) on a partner-owned policy', async () => {
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'security' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'security', inlineSettings: { enabled: true } }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });
  });

  // ============================================================
  // POST/PATCH — onedrive_helper inlineSettings validation
  // ============================================================

  describe('onedrive_helper inline settings validation', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'onedrive_helper' });
    });

    it('POST rejects invalid onedrive settings with 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'onedrive_helper',
          inlineSettings: {
            libraries: [{ libraryId: 'x', displayName: 'X', targetingMode: 'graph_group' }], // no groupId/groupName
          },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toBe('Invalid onedrive_helper settings');
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST accepts valid onedrive settings (defaults applied)', async () => {
      const rawInlineSettings = {
        libraries: [{ libraryId: 'lib-1', displayName: 'Docs', targetingMode: 'everyone' }],
      };
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'onedrive_helper',
          inlineSettings: rawInlineSettings,
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);

      // Schema-derive the expected (defaulted) shape rather than hand-encoding
      // every field, so this can't silently drift from
      // onedriveHelperInlineSettingsSchema. Sanity-check the specific defaults
      // the finding called out, then assert the route actually reassigns
      // `data.inlineSettings = parsed.data` before calling addFeatureLink —
      // this fails if that reassignment is removed, since the raw request body
      // (no defaults filled in) would be passed instead.
      const expectedSettings = onedriveHelperInlineSettingsSchema.parse(rawInlineSettings);
      expect(expectedSettings.silentAccountConfig).toBe(true);
      expect(expectedSettings.filesOnDemand).toBe(true);
      expect(expectedSettings.restartOnChange).toBe(true);
      expect(expectedSettings.libraries[0]).toMatchObject({ hiveScope: 'hkcu', enabled: true });

      const [, , , inlineSettingsArg] = addFeatureLinkMock.mock.calls[0]!;
      expect(inlineSettingsArg).toEqual(expectedSettings);
    });

    it('PATCH rejects invalid onedrive settings with 400', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'onedrive_helper' }],
      });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { kfmFolders: ['Downloads'] },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.error).toBe('Invalid onedrive_helper settings');
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });
  });

  describe('helper inline settings validation (#13240 W02)', () => {
    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'helper' });
    });

    const post = (inlineSettings: unknown) => app.request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureType: 'helper', inlineSettings }),
    });

    it('featureLinks rejects helper inline settings with a javascript: link', async () => {
      const res = await post({ enabled: true, customLinks: [{ label: 'Bad', url: 'javascript:alert(1)' }] });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Record<string, unknown>).error).toBe('Invalid helper settings');
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects an unknown first tab', async () => {
      const res = await post({ enabled: true, firstTab: 'files' });
      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts today\'s settings and the Assist fields, storing them as sent', async () => {
      const inlineSettings = {
        enabled: true,
        showDeviceInfo: false,
        portalUrl: 'https://portal.example.test',
        assistantEnabled: false,
        firstTab: 'requests',
        firstRunNotice: true,
        customLinks: [{ label: 'Status', url: 'https://status.example.test' }],
      };
      const res = await post(inlineSettings);
      expect(res.status).toBe(201);
      const [, , , inlineSettingsArg] = addFeatureLinkMock.mock.calls[0]!;
      expect(inlineSettingsArg).toEqual(inlineSettings);
    });

    it('PATCH rejects an http custom link with 400', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'helper' }],
      });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { enabled: true, customLinks: [{ label: 'Old', url: 'http://example.test' }] } }),
      });
      expect(res.status).toBe(400);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // alert_rule offline-duration cap vs the re-eval horizon (issue #1982)
  // ============================================================

  describe('alert_rule offline-duration validation (issue #1982)', () => {
    beforeEach(() => {
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'alert_rule' });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'alert_rule' });
    });

    it('POST rejects an offline rule whose duration exceeds the horizon → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'alert_rule',
          inlineSettings: { items: [{ name: 'Weekly offline', conditions: [{ type: 'offline', durationMinutes: 10080 }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'alert_rule', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST refuses an offline rule within the horizon → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'alert_rule',
          inlineSettings: { items: [{ name: 'Offline 1h', conditions: [{ type: 'offline', durationMinutes: 60 }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'alert_rule', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('PATCH rejects updating an alert_rule link to an oversized offline duration → 410', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'alert_rule' }],
      });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { items: [{ name: 'Too long', conditions: [{ type: 'offline', durationMinutes: 4320 }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // Retired links refuse even formerly valid legacy settings.
  describe('alert_rule / monitoring inlineSettings retirement', () => {
    beforeEach(() => {
      validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'alert_rule' });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'alert_rule' });
    });

    it('POST alert_rule with a `custom` condition → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'alert_rule',
          inlineSettings: { items: [{ name: 'Custom', conditions: [{ type: 'custom', customCondition: 'x' }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'alert_rule', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST alert_rule refuses an aliased metric name + durationMinutes → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'alert_rule',
          inlineSettings: {
            items: [{ name: 'Sustained CPU', conditions: [{ type: 'metric', metric: 'cpuPercent', operator: 'gt', value: 90, durationMinutes: 15 }] }],
          },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'alert_rule', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST monitoring with non-empty alertRules → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'monitoring' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'monitoring',
          inlineSettings: {
            checkIntervalSeconds: 60,
            watches: [],
            alertRules: [{ name: 'High CPU', conditions: [{ type: 'metric', metric: 'cpu', operator: 'gt', value: 80 }] }],
          },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'monitoring', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST monitoring with only watches → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'monitoring' });
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'monitoring',
          inlineSettings: { checkIntervalSeconds: 60, watches: [{ watchType: 'service', name: 'Spooler' }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'monitoring', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('PATCH alert_rule with a `custom` condition → 410', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'alert_rule' }],
      });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { items: [{ name: 'Custom', conditions: [{ type: 'custom', customCondition: 'x' }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ hint: expect.stringContaining('/monitor-definitions') });
    });

    // Union flattening (lib/zodIssues.ts). Conditions are a union nested inside
    // items[], so Zod's own report is a single `invalid_union` whose message is
    // the useless string "Invalid input" — the tech saw that in a toast with no
    // hint which field was wrong.
    it('POST alert_rule with an unknown metric → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'alert_rule',
          inlineSettings: { items: [{ name: 'Bogus', conditions: [{ type: 'metric', metric: 'bogus', operator: 'gt', value: 80 }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'alert_rule', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('PATCH alert_rule with an unknown metric → 410', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'alert_rule' }],
      });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: { items: [{ name: 'Bogus', conditions: [{ type: 'metric', metric: 'bogus', operator: 'gt', value: 80 }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ hint: expect.stringContaining('/monitor-definitions') });
    });

    it('POST alert_rule refuses `threshold` as a type alias and canonicalizes it to metric → 410', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'alert_rule',
          inlineSettings: { items: [{ name: 'Legacy threshold', conditions: [{ type: 'threshold', metric: 'cpu', operator: 'gt', value: 90 }] }] },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toEqual(expect.objectContaining({
        retiredFeatureType: 'alert_rule', hint: expect.stringContaining('/monitor-definitions'),
      }));
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('PATCH monitoring with non-empty alertRules → 410', async () => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'monitoring' }],
      });
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inlineSettings: {
            watches: [],
            alertRules: [{ name: 'High CPU', conditions: [{ type: 'metric', metric: 'cpu', operator: 'gt', value: 80 }] }],
          },
        }),
      });

      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ hint: expect.stringContaining('/monitor-definitions') });
    });
  });
  // ============================================================
  // MFA gate on every persistent feature-link mutation
  // ============================================================

  describe('MFA gate on feature-link mutations', () => {
    const STUB_POLICY_WITH_MAINTENANCE_LINK = {
      ...STUB_POLICY,
      featureLinks: [{ id: LINK_ID, featureType: 'maintenance' }],
    };

    it('refuses to ADD a maintenance link from a session that has not satisfied MFA', async () => {
      // A maintenance feature link is the canonical suppression source: every
      // alert/patch/script/reboot consumer reads it through
      // featureConfigResolver.checkDeviceMaintenanceWindow. Authoring one from
      // an un-assured session is the same capability the device route now
      // gates, reached by another door.
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      // Armed so an UN-gated route would actually COMPLETE the write (201) —
      // the red is then "the write happened", not merely "a status differed".
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'maintenance', inlineSettings: { recurrence: 'weekly', durationHours: 2 } }),
      });

      expect(addFeatureLinkMock).not.toHaveBeenCalled();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'MFA required' });
    });

    it('refuses to UPDATE an existing maintenance link from a non-assured session', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_MAINTENANCE_LINK);
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { recurrence: 'daily', durationHours: 4 } }),
      });

      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'MFA required' });
    });

    it('requires MFA to remove a maintenance link', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_MAINTENANCE_LINK);
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    // #5080: "removal ends suppression" stops holding once a link can be
    // inherited — deleting the child's override REVERTS to the parent's window.
    it('gates REMOVING a maintenance override when the parent has a maintenance link', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY_WITH_MAINTENANCE_LINK,
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: {
          id: PARENT_POLICY_ID,
          name: 'Baseline',
          featureLinks: [{ id: 'parent-link', featureType: 'maintenance' }],
        },
      });
      // Armed so an un-gated route would actually complete the delete.
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'MFA required' });
    });

    it('requires MFA to remove a maintenance link even when the parent has none', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY_WITH_MAINTENANCE_LINK,
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: {
          id: PARENT_POLICY_ID,
          name: 'Baseline',
          featureLinks: [{ id: 'parent-link', featureType: 'event_log' }],
        },
      });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('requires MFA to remove a non-maintenance override', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'event_log' }],
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: {
          id: PARENT_POLICY_ID,
          name: 'Baseline',
          featureLinks: [{ id: 'parent-link', featureType: 'event_log' }],
        },
      });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'event_log' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    // FAIL-CLOSED regression. parentPolicyId set + parentPolicy null means the
    // parent row was invisible to the read — an anomaly, since the write-time
    // trigger only ever accepted a parent this tenant could see. Treating it as
    // "no parent" would silently drop the MFA requirement.
    it('gates removal when the parent CANNOT be resolved (fails closed)', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY_WITH_MAINTENANCE_LINK,
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: null,
      });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'MFA required' });
    });

    it('requires MFA to remove a link from a root policy', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY_WITH_MAINTENANCE_LINK,
        parentPolicyId: null,
        parentPolicy: null,
      });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('keeps patch DELETE unconditionally gated even with an inheriting parent', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY_WITH_PATCH_LINK,
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: { id: PARENT_POLICY_ID, name: 'Baseline', featureLinks: [] },
      });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
      expect(res.status).toBe(403);
    });

    it('gates patch the same way it always did (the gate that existed but was never tested)', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'patch' });

      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'patch', inlineSettings: { scheduleTime: '02:00' } }),
      });

      expect(addFeatureLinkMock).not.toHaveBeenCalled();
      expect(res.status).toBe(403);
    });

    it('requires MFA for monitoring feature mutations too', async () => {
      mfaState.satisfied = false;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'monitoring' });

      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'monitoring', inlineSettings: { checkIntervalSeconds: 60, watches: [] } }),
      });

      expect(res.status).toBe(403);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('an assured session is unaffected on every gated type', async () => {
      mfaState.satisfied = true;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });

      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'maintenance', inlineSettings: { recurrence: 'weekly', durationHours: 2 } }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

  });

  // ============================================================
  // #6312 — maintenance inlineSettings are schema-validated on both sites
  // ============================================================

  describe('system_protection inlineSettings validation (#4754)', () => {
    const STUB_POLICY_WITH_SP_LINK = {
      ...STUB_POLICY,
      featureLinks: [{ id: LINK_ID, featureType: 'system_protection', inlineSettings: {} }],
    };

    beforeEach(() => {
      mfaState.satisfied = true;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      // Armed so an UNVALIDATED route would actually complete the write.
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'system_protection' });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'system_protection' });
    });

    it('rejects an unknown key on ADD instead of persisting it', async () => {
      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'system_protection',
          inlineSettings: { beforeScripts: true, beforeRemoteTerminal: true },
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'Invalid system protection settings' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects a non-boolean toggle on UPDATE instead of writing it', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_SP_LINK);

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { beforePatching: 'sometimes' } }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'Invalid system protection settings' });
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('stores the parsed, default-filled settings on UPDATE', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_SP_LINK);

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { beforePatching: false } }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalledWith(
        LINK_ID,
        expect.objectContaining({
          inlineSettings: { beforePatching: false, beforeScripts: false, beforeSoftwareInstall: false, labelPrefix: 'Breeze' },
        }),
        POLICY_ID,
        expect.anything(),
        undefined,
        { onLockedPrevious: expect.any(Function) },
      );
    });
  });

  describe('wake_on_lan inlineSettings validation (#10838)', () => {
    const STUB_POLICY_WITH_WOL_LINK = {
      ...STUB_POLICY,
      featureLinks: [{ id: LINK_ID, featureType: 'wake_on_lan', inlineSettings: { configureSettings: false, buttonMode: 'always' } }],
    };

    beforeEach(() => {
      mfaState.satisfied = true;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'wake_on_lan' });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'wake_on_lan' });
    });

    const post = (inlineSettings: unknown) => buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureType: 'wake_on_lan', inlineSettings }),
    });

    it('rejects configureSettings true on ADD', async () => {
      const res = await post({ configureSettings: true, buttonMode: 'always' });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'Invalid wake on LAN settings' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects unknown keys and missing settings on ADD', async () => {
      expect((await post({ configureSettings: false, buttonMode: 'always', extra: 1 })).status).toBe(400);
      expect((await post(undefined)).status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts both modes on ADD', async () => {
      for (const buttonMode of ['verified', 'always']) {
        const res = await post({ configureSettings: false, buttonMode });
        expect(res.status).toBe(201);
      }
    });

    it('rejects configureSettings true on UPDATE', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_WOL_LINK);
      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { configureSettings: true, buttonMode: 'verified' } }),
      });
      expect(res.status).toBe(400);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });
  });

  describe('maintenance inlineSettings validation', () => {
    const STUB_POLICY_WITH_MAINTENANCE_LINK = {
      ...STUB_POLICY,
      featureLinks: [{ id: LINK_ID, featureType: 'maintenance', inlineSettings: {} }],
    };

    beforeEach(() => {
      mfaState.satisfied = true;
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
      // Armed so an UNVALIDATED route would actually COMPLETE the write — the
      // red is "garbage was persisted", not merely "a status differed".
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'maintenance' });
    });

    const GARBAGE = {
      recurrence: 'fortnightly',
      durationHours: -5,
      timezone: 'Nowhere/Nope',
      windowStart: 'banana',
    };

    it('rejects a malformed maintenance payload on ADD instead of writing it', async () => {
      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'maintenance', inlineSettings: GARBAGE }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'Invalid maintenance settings' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('rejects a malformed maintenance payload on UPDATE instead of writing it', async () => {
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY_WITH_MAINTENANCE_LINK);

      const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: GARBAGE }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'Invalid maintenance settings' });
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it("rejects a 'once' window with no start — it could never open", async () => {
      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'maintenance', inlineSettings: { recurrence: 'once', windowStart: '' } }),
      });

      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('accepts a well-formed window and persists the normalized settings', async () => {
      const res = await buildApp().request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'maintenance',
          inlineSettings: { recurrence: 'daily', windowStart: '02:30', durationHours: 4, timezone: 'America/New_York' },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledWith(
        POLICY_ID,
        'maintenance',
        undefined,
        expect.objectContaining({
          recurrence: 'daily',
          windowStart: '02:30',
          durationHours: 4,
          timezone: 'America/New_York',
          // Defaults filled in by the schema, so the stored JSONB mirror and
          // the normalized row cannot disagree about what was configured.
          suppressAlerts: true,
          notifyBeforeMinutes: 15,
        }),
        expect.anything(),
      );
    });
  });

  // ============================================================
  // #5511 W02 — warranty hpCmsl block, server-stamped consent (D3)
  // ============================================================

  describe('warranty inlineSettings validation and consent', () => {
    const CONSENT = {
      acceptedByUserId: 'attacker',
      acceptedAt: '2020-01-01T00:00:00.000Z',
      eulaId: 'hp-cmsl-eula-2026-04-01',
    };

    beforeEach(() => {
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'warranty', inlineSettings: {} }],
      });
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID });
    });

    it('POST refuses a client-supplied consent with a coded 400 and never calls the service', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'warranty',
          inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } },
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'WARRANTY_CONSENT_NOT_CLIENT_SETTABLE' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('PATCH refuses a client-supplied consent with the same coded 400', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } } }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'WARRANTY_CONSENT_NOT_CLIENT_SETTABLE' });
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST rejects an unknown warranty key instead of persisting it', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCsml: { enabled: true } } }),
      });

      expect(res.status).toBe(400);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST passes the authenticated user to the service as the consent actor', async () => {
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'warranty',
          inlineSettings: { enabled: true, warnDays: 90, criticalDays: 30, hpCmsl: { enabled: true } },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalledWith(
        POLICY_ID,
        'warranty',
        undefined,
        { enabled: true, warnDays: 90, criticalDays: 30, hpCmsl: { enabled: true } },
        { userId: 'user-1' },
      );
    });

    it('PATCH passes the authenticated user to the service as the consent actor', async () => {
      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: false } } }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalledWith(
        LINK_ID,
        expect.objectContaining({ inlineSettings: { hpCmsl: { enabled: false } } }),
        POLICY_ID,
        { userId: 'user-1' },
        undefined,
        { onLockedPrevious: expect.any(Function) },
      );
    });

    it('maps a WarrantyConsentError from the service to a 400, not a 500', async () => {
      const { WarrantyConsentError } = await import('../../services/configurationPolicy');
      addFeatureLinkMock.mockRejectedValueOnce(new WarrantyConsentError('nope'));

      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
      });

      expect(res.status).toBe(400);
    });
  });

  describe('an unknown time zone in an inline schedule', () => {
    it.each([['POST', `/${POLICY_ID}/features`], ['PATCH', `/${POLICY_ID}/features/${LINK_ID}`]])('answers 400 on the field (%s)', async (method, path) => {
      const { ScheduleTimeZoneError } = await import('../../services/scheduleTimeZone');
      (method === 'POST' ? addFeatureLinkMock : updateFeatureLinkMock).mockRejectedValueOnce(new ScheduleTimeZoneError(['schedule', 'timezone']));

      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(method === 'POST' ? { featureType: 'backup' } : {}), inlineSettings: {} }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        details: { fieldErrors: { 'schedule.timezone': ['Invalid IANA timezone'] } },
        issues: [{ path: ['schedule', 'timezone'], message: 'Invalid IANA timezone' }],
      });
    });
  });

  describe('backup destination ownership refusal', () => {
    it('maps a BackupDestinationNotInOrgError on add to a 400 with a code, not a 500', async () => {
      const { BackupDestinationNotInOrgError } = await import('../../services/configurationPolicy');
      addFeatureLinkMock.mockRejectedValueOnce(new BackupDestinationNotInOrgError());

      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'backup', inlineSettings: {} }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: 'Backup destination not found in this organization',
        code: 'backup_destination_not_in_org',
      });
    });

    it('maps a BackupDestinationNotInOrgError on update to a 400 with a code, not a 500', async () => {
      const { BackupDestinationNotInOrgError } = await import('../../services/configurationPolicy');
      updateFeatureLinkMock.mockRejectedValueOnce(new BackupDestinationNotInOrgError());

      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: {} }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================================
  // #5511 W02 — the hpCmsl authorization gate (contract D4)
  // ============================================================

  describe('hpCmsl authorization gate', () => {
    const CONSENT = {
      acceptedByUserId: 'user-1',
      acceptedAt: '2026-09-10T00:00:00.000Z',
      eulaId: 'hp-cmsl-eula-2026-04-01',
    };
    const WRITE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
    const EXECUTE = { permissions: [{ resource: 'devices', action: 'execute' }] } as any;

    const collectingLink = (id: string) => ({
      id,
      featureType: 'warranty',
      inlineSettings: { hpCmsl: { enabled: true, consent: CONSENT } },
    });

    beforeEach(() => {
      addFeatureLinkMock.mockResolvedValue({ id: LINK_ID });
      updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID });
      removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'warranty' });
      getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    });

    it('POST enabling collection is refused for devices.write-only', async () => {
      permState.permissions = WRITE_ONLY;
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'HP_CMSL_EXECUTE_REQUIRED' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST enabling collection is refused when MFA is not satisfied', async () => {
      permState.permissions = EXECUTE;
      mfaState.satisfied = false;
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('POST of alert thresholds only is NOT gated — devices.write still suffices', async () => {
      permState.permissions = WRITE_ONLY;
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          featureType: 'warranty',
          inlineSettings: { enabled: true, warnDays: 90, criticalDays: 30 },
        }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });

    it('PATCH turning collection OFF is NOT gated (fail-safe direction)', async () => {
      permState.permissions = WRITE_ONLY;
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [collectingLink(LINK_ID)] });

      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: false } } }),
      });

      expect(res.status).toBe(200);
      expect(updateFeatureLinkMock).toHaveBeenCalled();
    });

    describe('while hp_warranty_collection is hidden', () => {
      beforeEach(() => {
        vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
      });
      it('POST enabling collection is refused 403 FEATURE_HIDDEN even with devices.execute + MFA', async () => {
        permState.permissions = EXECUTE;
        const res = await app.request(`/${POLICY_ID}/features`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'FEATURE_HIDDEN' });
        expect(addFeatureLinkMock).not.toHaveBeenCalled();
      });

      it('POST override under a collecting parent keeps collection on: a threshold edit saves (devices.execute + MFA rules unchanged)', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          parentPolicyId: PARENT_POLICY_ID,
          parentPolicy: { id: PARENT_POLICY_ID, featureLinks: [collectingLink('parent-link')] },
          featureLinks: [],
        });
        const res = await app.request(`/${POLICY_ID}/features`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ featureType: 'warranty', inlineSettings: { enabled: true, warnDays: 60, hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(201);
        expect(addFeatureLinkMock).toHaveBeenCalled();
      });

      it('POST override under a collecting parent is still refused without devices.execute', async () => {
        permState.permissions = WRITE_ONLY;
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          parentPolicyId: PARENT_POLICY_ID,
          parentPolicy: { id: PARENT_POLICY_ID, featureLinks: [collectingLink('parent-link')] },
          featureLinks: [],
        });
        const res = await app.request(`/${POLICY_ID}/features`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'HP_CMSL_EXECUTE_REQUIRED' });
      });

      it('POST override that switches ON under a parent that does not collect is refused FEATURE_HIDDEN', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          parentPolicyId: PARENT_POLICY_ID,
          parentPolicy: { id: PARENT_POLICY_ID, featureLinks: [] },
          featureLinks: [],
        });
        const res = await app.request(`/${POLICY_ID}/features`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'FEATURE_HIDDEN' });
        expect(addFeatureLinkMock).not.toHaveBeenCalled();
      });

      it('PATCH of another field on a link that already collects saves', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [collectingLink(LINK_ID)] });
        const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inlineSettings: { enabled: true, warnDays: 45, hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(200);
        expect(updateFeatureLinkMock).toHaveBeenCalled();
      });

      it('PATCH turning collection ON from off is refused FEATURE_HIDDEN', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          featureLinks: [{ id: LINK_ID, featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }],
        });
        const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'FEATURE_HIDDEN' });
        expect(updateFeatureLinkMock).not.toHaveBeenCalled();
      });

      it('DELETE that reverts to a collecting parent is allowed with devices.execute, refused without it', async () => {
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          parentPolicyId: PARENT_POLICY_ID,
          parentPolicy: { id: PARENT_POLICY_ID, featureLinks: [collectingLink('parent-link')] },
          featureLinks: [{ id: LINK_ID, featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }],
        });
        permState.permissions = EXECUTE;
        const ok = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
        expect(ok.status).toBe(200);
        expect(removeFeatureLinkMock).toHaveBeenCalled();

        removeFeatureLinkMock.mockClear();
        permState.permissions = WRITE_ONLY;
        const denied = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({ code: 'HP_CMSL_EXECUTE_REQUIRED' });
        expect(removeFeatureLinkMock).not.toHaveBeenCalled();
      });

      it('POST enabling collection under a parent that cannot be resolved counts as newly enabling: 403 FEATURE_HIDDEN', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          parentPolicyId: PARENT_POLICY_ID,
          parentPolicy: null,
          featureLinks: [],
        });
        const res = await app.request(`/${POLICY_ID}/features`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'FEATURE_HIDDEN' });
        expect(addFeatureLinkMock).not.toHaveBeenCalled();
      });

      it('PATCH enabling collection on a link consented against an older EULA counts as newly enabling: 403 FEATURE_HIDDEN', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({
          ...STUB_POLICY,
          featureLinks: [{
            id: LINK_ID,
            featureType: 'warranty',
            inlineSettings: { hpCmsl: { enabled: true, consent: { ...CONSENT, eulaId: 'hp-cmsl-eula-2020-01-01' } } },
          }],
        });
        const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'FEATURE_HIDDEN' });
        expect(updateFeatureLinkMock).not.toHaveBeenCalled();
      });

      it('POST of a second own warranty link while the first already collects passes the hidden-feature check and is refused 409 as a duplicate', async () => {
        permState.permissions = EXECUTE;
        getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [collectingLink(LINK_ID)] });
        addFeatureLinkMock.mockResolvedValueOnce(null);
        const res = await app.request(`/${POLICY_ID}/features`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
        });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBeUndefined();
        expect(addFeatureLinkMock).toHaveBeenCalled();
      });

      it('PATCH turning collection OFF still succeeds (an existing policy can be switched off)', async () => {
        permState.permissions = WRITE_ONLY;
        getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [collectingLink(LINK_ID)] });

        const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: false } } }),
        });

        expect(res.status).toBe(200);
        expect(updateFeatureLinkMock).toHaveBeenCalled();
      });
    });

    it('PATCH turning collection ON is gated', async () => {
      permState.permissions = WRITE_ONLY;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [{ id: LINK_ID, featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }],
      });

      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inlineSettings: { hpCmsl: { enabled: true } } }),
      });

      expect(res.status).toBe(403);
      expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('DELETE of a warranty link that REVERTS to a collecting parent is gated (inheritance transition)', async () => {
      permState.permissions = WRITE_ONLY;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: { id: PARENT_POLICY_ID, featureLinks: [collectingLink('parent-link')] },
        featureLinks: [{ id: LINK_ID, featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }],
      });

      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('DELETE fails CLOSED when the parent row could not be resolved', async () => {
      permState.permissions = WRITE_ONLY;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        parentPolicyId: PARENT_POLICY_ID,
        parentPolicy: null,
        featureLinks: [{ id: LINK_ID, featureType: 'warranty', inlineSettings: {} }],
      });

      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(removeFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('DELETE of a warranty link with no parent link is NOT gated — it only revokes', async () => {
      permState.permissions = WRITE_ONLY;
      getConfigPolicyMock.mockResolvedValue({
        ...STUB_POLICY,
        featureLinks: [collectingLink(LINK_ID)],
      });

      const res = await app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

      expect(res.status).toBe(200);
      expect(removeFeatureLinkMock).toHaveBeenCalled();
    });

    it('an org-scoped caller cannot enable collection on a PARTNER-WIDE policy', async () => {
      // Partner-wide policies reach every org under the partner, so the
      // existing canManagePartnerWidePolicies gate must still fire ahead of
      // the hpCmsl gate — even for a caller holding devices.execute + MFA.
      permState.permissions = EXECUTE;
      getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, orgId: null, partnerId: 'partner-1' });

      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
      });

      expect(res.status).toBe(403);
      expect(addFeatureLinkMock).not.toHaveBeenCalled();
    });

    it('a devices.execute caller with MFA may enable collection', async () => {
      permState.permissions = EXECUTE;
      const res = await app.request(`/${POLICY_ID}/features`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: true } } }),
      });

      expect(res.status).toBe(201);
      expect(addFeatureLinkMock).toHaveBeenCalled();
    });
  });
});

describe('retired feature history response', () => {
  it('reports that removal emptied a retained feature link', async () => {
    mfaState.satisfied = true;
    permState.permissions = { permissions: [{ resource: '*', action: '*' }] } as any;
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'alert_rule' }] });
    removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'alert_rule', kept: true, reason: 'retired_history' });
    const response = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, kept: true, reason: 'retired_history' });
    expect(removeFeatureLinkMock).toHaveBeenCalledWith(LINK_ID, POLICY_ID, { codeAuthority: expect.anything() });
  });
});


describe('retired feature types', () => {
  beforeEach(() => { vi.clearAllMocks(); mfaState.satisfied = true; });
  it.each(['alert_rule', 'monitoring'])('refuses %s with a monitor pointer before mutation', async (featureType) => {
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ featureType, inlineSettings: { items: [] } }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(expect.objectContaining({ retiredFeatureType: featureType, hint: expect.stringContaining('/monitor-definitions') }));
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });
  it('requires MFA before revealing retirement', async () => {
    mfaState.satisfied = false;
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ featureType: 'alert_rule' }),
    });
    expect(res.status).toBe(403);
  });
});

// A rule set is identified by (feature link, name) across saves: the
// evaluator's persisted state, the due check and the compliance alert all key
// on it. Two rule sets with one name would share one state row and one alert.
describe('compliance rule set names', () => {
  const rules = [{ type: 'disk_space_minimum', minGb: 5 }];
  const DUPLICATED = { items: [{ name: 'Baseline', rules }, { name: 'Other', rules }, { name: 'Baseline', rules }] };

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = { permissions: [{ resource: '*', action: '*' }] } as any;
    addFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'compliance' });
    updateFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'compliance' });
  });

  it('POST refuses two rule sets with the same name → 400, nothing written', async () => {
    getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureType: 'compliance', inlineSettings: DUPLICATED }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('DUPLICATE_COMPLIANCE_RULE_SET_NAME');
    expect(body.error).toContain('"Baseline"');
    expect(body.names).toEqual(['Baseline']);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('PATCH refuses two rule sets with the same name → 400, nothing written', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'compliance' }] });
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inlineSettings: DUPLICATED }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('DUPLICATE_COMPLIANCE_RULE_SET_NAME');
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('POST refuses a rule set name over 200 characters → 400, nothing written', async () => {
    getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureType: 'compliance', inlineSettings: { items: [{ name: 'x'.repeat(201), rules }] } }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('COMPLIANCE_RULE_SET_NAME_TOO_LONG');
    expect(body.error).toContain('200');
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('PATCH refuses a rule set name over 200 characters → 400, nothing written', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'compliance' }] });
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inlineSettings: { items: [{ name: 'Baseline', rules }, { name: 'x'.repeat(201), rules }] } }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('COMPLIANCE_RULE_SET_NAME_TOO_LONG');
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('POST accepts a rule set name of exactly 200 characters', async () => {
    getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureType: 'compliance', inlineSettings: { items: [{ name: 'x'.repeat(200), rules }] } }),
    });

    expect(res.status).not.toBe(400);
    expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);
  });

  // #11976: the agent never collects these paths, so the rule would report
  // "Registry value not found" forever. Refuse it when it is written.
  const SAM_RULE = { items: [{ name: 'Accounts', rules: [{ type: 'registry_check', registryPath: 'HKLM\\SAM\\SAM', registryValueName: 'F' }] }] };

  it('POST refuses a registry_check on a path the agent never collects → 400, nothing written', async () => {
    getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ featureType: 'compliance', inlineSettings: SAM_RULE }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('COMPLIANCE_REGISTRY_PATH_NOT_COLLECTED');
    expect(body.error).toContain('HKLM\\SAM\\SAM');
    expect(body.paths).toEqual(['HKLM\\SAM\\SAM']);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('PATCH refuses a registry_check on a path the agent never collects → 400, nothing written', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'compliance' }] });
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inlineSettings: SAM_RULE }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('COMPLIANCE_REGISTRY_PATH_NOT_COLLECTED');
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('POST accepts a registry_check on an ordinary policy path', async () => {
    getConfigPolicyMock.mockResolvedValue(STUB_POLICY);
    const res = await buildApp().request(`/${POLICY_ID}/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        featureType: 'compliance',
        inlineSettings: { items: [{ name: 'Lock', rules: [{ type: 'registry_check', registryPath: 'HKLM\\SOFTWARE\\Policies\\Example', registryValueName: 'Enabled' }] }] },
      }),
    });

    expect(res.status).not.toBe(400);
    expect(addFeatureLinkMock).toHaveBeenCalledTimes(1);
  });

  it('PATCH with distinct names saves', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [{ id: LINK_ID, featureType: 'compliance' }] });
    const res = await buildApp().request(`/${POLICY_ID}/features/${LINK_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inlineSettings: { items: [{ name: 'Baseline', rules }, { name: 'Other', rules }] } }),
    });

    expect(res.status).toBe(200);
    expect(updateFeatureLinkMock).toHaveBeenCalledTimes(1);
  });
});

// ============================================================
// security_agents (#6960): inline-only; Huntress enableable from W02
// ============================================================
describe('security_agents feature links (#6960)', () => {
  const WRITE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
  const DISABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: false }] };
  const ENABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: true }] };
  // SentinelOne became enableable in W04; Control D / NextDNS are still not.
  const NOT_ENABLEABLE = { version: 1, agents: [{ vendor: 'nextdns', enabled: true }] };
  const PARTNER_ID = '99999999-9999-9999-9999-999999999999';
  const SA_LINK = { id: LINK_ID, featureType: 'security_agents' };

  function appWith(authOverrides: Record<string, unknown> = {}) {
    const a = new Hono();
    a.use('*', async (c, next) => {
      c.set('auth', makeAuth(authOverrides));
      c.set('permissions', permState.permissions);
      await next();
    });
    a.route('/', featureLinkRoutes);
    return a;
  }

  const post = (a: Hono, body: unknown) => a.request(`/${POLICY_ID}/features`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const patch = (a: Hono, body: unknown) => a.request(`/${POLICY_ID}/features/${LINK_ID}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = { permissions: [{ resource: '*', action: '*' }] } as any;
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, featureLinks: [SA_LINK] });
    validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
    addFeatureLinkMock.mockResolvedValue(SA_LINK);
    updateFeatureLinkMock.mockResolvedValue(SA_LINK);
  });

  it('(a) is partner-linkable, and the service refuses a non-NULL featurePolicyId for it', async () => {
    const { PARTNER_LINKABLE_FEATURE_TYPES, validateFeaturePolicyExists } =
      await vi.importActual<typeof import('../../services/configurationPolicy')>('../../services/configurationPolicy');
    expect(PARTNER_LINKABLE_FEATURE_TYPES.has('security_agents')).toBe(true);
    await expect(validateFeaturePolicyExists('security_agents', null, { orgId: ORG_ID, partnerId: null }))
      .resolves.toEqual({ valid: true });
    const refused = await validateFeaturePolicyExists('security_agents', LINK_ID, { orgId: ORG_ID, partnerId: null });
    expect(refused.valid).toBe(false);
  });

  it('stores the strictly parsed settings for a disabled-only link → 201', async () => {
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: DISABLED });
    expect(res.status).toBe(201);
    expect(addFeatureLinkMock).toHaveBeenCalledWith(
      POLICY_ID, 'security_agents', undefined, DISABLED, expect.anything(), undefined,
      { securityAgentsArmAuthorized: true },
    );
  });

  it('accepts an empty agent list (opt-out link) → 201', async () => {
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: { version: 1, agents: [] } });
    expect(res.status).toBe(201);
  });

  it('(b) POST with featurePolicyId → 400, nothing written', async () => {
    const res = await post(appWith(), { featureType: 'security_agents', featurePolicyId: LINK_ID, inlineSettings: DISABLED });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('security_agents_feature_policy_not_allowed');
    expect(validateFeaturePolicyExistsMock).not.toHaveBeenCalled();
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('(c) POST with an unknown inline key (a secret) → 400, nothing written', async () => {
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: { ...DISABLED, apiKey: '<acct-key>' } });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('security_agents_invalid_settings');
    expect(JSON.stringify(body)).not.toContain('<acct-key>');
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('(d) POST enabling a vendor that is not enableable yet → 400 vendor_not_enableable', async () => {
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: NOT_ENABLEABLE });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('vendor_not_enableable');
    expect(body.vendors).toEqual(['nextdns']);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('POST enabling Huntress with devices.execute reaches the service with arming authorized → 201', async () => {
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: ENABLED });
    expect(res.status).toBe(201);
    expect(addFeatureLinkMock).toHaveBeenCalledWith(
      POLICY_ID, 'security_agents', undefined, ENABLED, expect.anything(), undefined,
      { securityAgentsArmAuthorized: true },
    );
  });

  it('a missing catalog package (generator refusal) → 400 with the integration setup path', async () => {
    const { SecurityAgentsLinkWriteError } = await vi.importActual<
      typeof import('../../services/securityAgents/securityAgentsLinkWrite')
    >('../../services/securityAgents/securityAgentsLinkWrite');
    addFeatureLinkMock.mockRejectedValueOnce(new SecurityAgentsLinkWriteError({
      status: 400,
      body: {
        error: 'Huntress cannot be enabled until its integration is connected for this partner.',
        code: 'security_agents_catalog_missing',
        vendors: ['huntress'],
        setupPath: '/integrations#huntress',
      },
    }));
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: ENABLED });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'security_agents_catalog_missing',
      vendors: ['huntress'],
      setupPath: '/integrations#huntress',
    });
  });

  it('POST limiting an enabled vendor to an unsupported platform → 400', async () => {
    const res = await post(appWith(), {
      featureType: 'security_agents',
      inlineSettings: { version: 1, agents: [{ vendor: 'huntress', enabled: true, platforms: ['linux'] }] },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('security_agents_platform_unsupported');
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('(e) partner-wide policy without full partner org access → 403 before any security_agents check', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide', featureLinks: [SA_LINK] });
    const a = appWith({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'selected' });
    for (const res of [
      await post(a, { featureType: 'security_agents', inlineSettings: ENABLED }),
      await patch(a, { inlineSettings: ENABLED }),
    ]) {
      expect(res.status).toBe(403);
      expect(String((await res.json()).error)).toMatch(/full partner org access/);
    }
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('partner-wide policy with full partner access stores a disabled-only link → 201', async () => {
    getConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner-wide', featureLinks: [] });
    const a = appWith({ scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' });
    const res = await post(a, { featureType: 'security_agents', inlineSettings: DISABLED });
    expect(res.status).toBe(201);
  });

  it('(f) enabling a vendor without devices.execute → 403, checked before the enableable refusal', async () => {
    permState.permissions = WRITE_ONLY;
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: ENABLED });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('security_agents_execute_required');
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('(f) the execute gate also runs before validation, so a malformed arming payload is still 403', async () => {
    permState.permissions = WRITE_ONLY;
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: { agents: [{ vendor: 'huntress', enabled: true, apiKey: 'x' }] } });
    expect(res.status).toBe(403);
  });

  it('a devices.write-only user may save a disabled-only link, and the service is told arming was NOT authorized', async () => {
    permState.permissions = WRITE_ONLY;
    const res = await post(appWith(), { featureType: 'security_agents', inlineSettings: DISABLED });
    expect(res.status).toBe(201);
    expect(addFeatureLinkMock).toHaveBeenCalledWith(
      POLICY_ID, 'security_agents', undefined, DISABLED, expect.anything(), undefined,
      { securityAgentsArmAuthorized: false },
    );
  });

  it('PATCH: featurePolicyId → 400; unknown key → 400; null → 400; not-enableable vendor → 400; none written', async () => {
    const a = appWith();
    const cases: Array<[unknown, string]> = [
      [{ featurePolicyId: LINK_ID }, 'security_agents_feature_policy_not_allowed'],
      [{ inlineSettings: { ...DISABLED, orgKey: '<org-key>' } }, 'security_agents_invalid_settings'],
      [{ inlineSettings: null }, 'security_agents_invalid_settings'],
      [{ inlineSettings: NOT_ENABLEABLE }, 'vendor_not_enableable'],
    ];
    for (const [body, code] of cases) {
      const res = await patch(a, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).code).toBe(code);
    }
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('PATCH enabling a vendor without devices.execute → 403', async () => {
    permState.permissions = WRITE_ONLY;
    const res = await patch(appWith(), { inlineSettings: ENABLED });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('security_agents_execute_required');
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('PATCH with valid disabled-only settings → 200 with the parsed settings', async () => {
    const res = await patch(appWith(), { inlineSettings: DISABLED });
    expect(res.status).toBe(200);
    expect(updateFeatureLinkMock).toHaveBeenCalledWith(
      LINK_ID, { inlineSettings: DISABLED }, POLICY_ID, expect.anything(), undefined,
      { securityAgentsArmAuthorized: true, onLockedPrevious: expect.any(Function) },
    );
  });
});

// #10100: containment is inline-only and partner-wide from its first release.
describe('containment feature links', () => {
  const PARTNER_ID = '99999999-9999-9999-9999-999999999999';
  const LINK = { id: LINK_ID, featureType: 'containment' };
  const DEFAULTS = {
    version: 1, extraAllow: [], defaultTtlHours: 72, deadManMinutes: 0,
    remoteRelay: true, requireSignedReleaseToken: false,
  };

  function request(method: string, body: Record<string, unknown>, access = 'all') {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', makeAuth({
        scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: access,
      }));
      c.set('permissions', permState.permissions);
      await next();
    });
    app.route('/', featureLinkRoutes);
    return app.request(`/${POLICY_ID}/features${method === 'PATCH' ? '/' + LINK_ID : ''}`, {
      method, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(method === 'POST' ? { featureType: 'containment' } : {}), ...body }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = { permissions: [{ resource: '*', action: '*' }] } as any;
    getConfigPolicyMock.mockResolvedValue({ ...STUB_POLICY, orgId: null, partnerId: PARTNER_ID, featureLinks: [LINK] });
    validateFeaturePolicyExistsMock.mockResolvedValue({ valid: true });
    addFeatureLinkMock.mockResolvedValue(LINK);
    updateFeatureLinkMock.mockResolvedValue(LINK);
  });

  it('is partner-linkable while refusing standalone references at the service boundary', async () => {
    const { PARTNER_LINKABLE_FEATURE_TYPES, validateFeaturePolicyExists } =
      await vi.importActual<typeof import('../../services/configurationPolicy')>('../../services/configurationPolicy');
    expect(PARTNER_LINKABLE_FEATURE_TYPES.has('containment')).toBe(true);
    await expect(validateFeaturePolicyExists('containment', null, { orgId: null, partnerId: PARTNER_ID }))
      .resolves.toEqual({ valid: true });
    await expect(validateFeaturePolicyExists('containment', LINK_ID, { orgId: null, partnerId: PARTNER_ID }))
      .resolves.toMatchObject({ valid: false });
  });

  it.each(['POST', 'PATCH'])('%s denies partner-wide writes without full partner access', async method => {
    const res = await request(method, { inlineSettings: { version: 1 } }, 'selected');
    expect(res.status).toBe(403);
    expect(String((await res.json()).error)).toMatch(/full partner org access/);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PATCH'])('%s stores parsed defaults with full partner access', async method => {
    const res = await request(method, { inlineSettings: { version: 1 } });
    expect(res.status).toBe(method === 'POST' ? 201 : 200);
    if (method === 'POST') {
      expect(addFeatureLinkMock).toHaveBeenCalledWith(POLICY_ID, 'containment', undefined, DEFAULTS, expect.anything());
    } else {
      expect(updateFeatureLinkMock.mock.calls[0]?.[1]).toMatchObject({ inlineSettings: DEFAULTS });
    }
  });

  it.each(['POST', 'PATCH'])('%s refuses a blanket permit before mutation', async method => {
    const res = await request(method, { inlineSettings: { version: 1, extraAllow: [
      { cidr: '0.0.0.0/0', proto: 'tcp', ports: [443], label: 'Invalid blanket permit' },
    ] } });
    expect(res.status).toBe(400);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', { cidr: '::1/128' }], ['PATCH', { cidr: '::1/128' }],
    ['POST', { host: 'relay.localhost' }], ['PATCH', { host: 'relay.localhost' }],
  ])('%s refuses a containment-only loopback target %j before mutation', async (method, target) => {
    // ::1/128 and relay.localhost pass the base isolation wire schema; only the
    // containment schema refuses them, so this proves the route uses it.
    const res = await request(method, { inlineSettings: { version: 1, extraAllow: [
      { ...target, proto: 'tcp', ports: [443], label: 'Loopback' },
    ] } });
    expect(res.status).toBe(400);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PATCH'])('%s refuses featurePolicyId before mutation', async method => {
    const res = await request(method, { featurePolicyId: LINK_ID, inlineSettings: { version: 1 } });
    expect(res.status).toBe(400);
    expect(String((await res.json()).error)).toMatch(/inline|featurePolicyId/);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PATCH'])('%s refuses null inline settings before mutation', async method => {
    const res = await request(method, { inlineSettings: null });
    expect(res.status).toBe(400);
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
  });
});
