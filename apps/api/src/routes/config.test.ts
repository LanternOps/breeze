import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  authRef: {
    current: {
      orgId: '11111111-1111-4111-8111-111111111111',
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-4111-8111-111111111111',
    },
  },
  resolveAllMlFeatureFlagsForOrg: vi.fn(),
  previewKeysForGrants: vi.fn(),
  partnerPreviewGrants: vi.fn(),
}));

vi.mock('../middleware/auth', () => ({
  // A null session stands for a request with no credentials: answer as the real middleware does.
  authMiddleware: vi.fn((c: any, next: any) => {
    if (mocks.authRef.current === null) return c.json({ error: 'Unauthorized' }, 401);
    c.set('auth', mocks.authRef.current);
    return next();
  }),
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    const scope = c.get('auth')?.scope;
    if (scope !== undefined && !scopes.includes(scope)) return c.json({ error: 'Forbidden' }, 403);
    return next();
  }),
}));

vi.mock('../services/mlFeatureFlags', () => ({
  resolveAllMlFeatureFlagsForOrg: mocks.resolveAllMlFeatureFlagsForOrg,
}));

vi.mock('../services/partnerFeaturePreviews', () => ({
  previewKeysForGrants: mocks.previewKeysForGrants,
  // Same rule as the real resolver: partner and organization scope use auth.partnerId; system gets none.
  previewPartnerIdForAuth: vi.fn((auth: { scope: string; partnerId?: string | null }) =>
    auth.scope === 'partner' || auth.scope === 'organization' ? auth.partnerId ?? null : null),
  partnerPreviewGrants: mocks.partnerPreviewGrants,
}));

import { configRoutes } from './config';

describe('GET /config', () => {
  const originalEnv = process.env.BREEZE_BILLING_URL;
  const originalReg = process.env.ENABLE_REGISTRATION;

  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_SWEEP_ACT_ENABLED', undefined);
    vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', undefined);
    vi.stubEnv('CALLER_VERIFICATION_ENABLED', 'false');
    vi.stubEnv('EMAIL_DOMAINS_PROVIDER', undefined);
    vi.stubEnv('MCP_OAUTH_ENABLED', undefined);
    delete process.env.BREEZE_BILLING_URL;
    delete process.env.ENABLE_REGISTRATION;
    mocks.authRef.current = {
      orgId: '11111111-1111-4111-8111-111111111111',
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-4111-8111-111111111111',
    };
    mocks.resolveAllMlFeatureFlagsForOrg.mockReset();
    mocks.resolveAllMlFeatureFlagsForOrg.mockResolvedValue({
      'ml.rca.enabled': {
        flag: 'ml.rca.enabled',
        enabled: false,
        defaultEnabled: false,
        source: 'org_settings',
      },
      'ml.remediation_suggestions.enabled': {
        flag: 'ml.remediation_suggestions.enabled',
        enabled: true,
        defaultEnabled: false,
        source: 'org_settings',
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalEnv === undefined) {
      delete process.env.BREEZE_BILLING_URL;
    } else {
      process.env.BREEZE_BILLING_URL = originalEnv;
    }
    if (originalReg === undefined) {
      delete process.env.ENABLE_REGISTRATION;
    } else {
      process.env.ENABLE_REGISTRATION = originalReg;
    }
  });

  const request = async () => {
    const app = new Hono().route('/config', configRoutes);
    const res = await app.request('/config');
    return { status: res.status, body: await res.json() as any };
  };

  it('returns both flags false when BREEZE_BILLING_URL unset', async () => {
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body.features).toEqual({ billing: false, support: false, aiOperatorTasks: false, toolSources: false, flows: true, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, callerVerification: false, preAssignmentEnrollment: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false, mcpOAuth: false });
  });

  it('returns both flags true when BREEZE_BILLING_URL is set', async () => {
    process.env.BREEZE_BILLING_URL = 'http://localhost:4000';
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body.features).toEqual({ billing: true, support: true, aiOperatorTasks: false, toolSources: false, flows: true, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, callerVerification: false, preAssignmentEnrollment: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false, mcpOAuth: false });
  });

  // #13229: per-org canary availability must never leak through the public
  // route; it is answered by the authenticated checkpoint-availability route.
  it('previewFeatures is [] when BREEZE_PREVIEW_FEATURES is unset', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', undefined);
    const { body } = await request();
    expect(body.previewFeatures).toEqual([]);
  });

  it('previewFeatures lists only hidden keys this server un-hides', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits,dr_plans,nope');
    const { body } = await request();
    expect(body.previewFeatures).toEqual(['asset_circuits']);
  });

  it('adding previewFeatures leaves the features object keys unchanged', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const { body } = await request();
    expect(Object.keys(body.features)).toEqual([
      'billing', 'support', 'aiOperatorTasks', 'toolSources', 'flows', 'aiAgentsSweepAct',
      'aiAgentsPolicyDecide', 'callerVerification', 'preAssignmentEnrollment', 'sendingDomains',
      'vendorUpdates', 'browserDesktop', 'mcpOAuth',
    ]);
  });

  it.each(['on', 'canary'])('/config does not mention the checkpoint method (flag %s)', async (value) => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', value);
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', '11111111-1111-4111-8111-111111111111');
    const res = await new Hono().route('/config', configRoutes).request('/config');
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text.toLowerCase()).not.toContain('checkpoint');
    expect(text).not.toContain('11111111-1111-4111-8111-111111111111');
  });

  // index.ts mounts the OAuth routes on the exact word, so '1' has to read as off here too.
  it.each([['true', true], ['1', false], ['false', false], [undefined, false]])(
    'features.mcpOAuth for MCP_OAUTH_ENABLED=%s is %s', async (value, on) => {
      vi.stubEnv('MCP_OAUTH_ENABLED', value);
      const body = await (await configRoutes.request('/')).json();
      expect(body.features.mcpOAuth).toBe(on);
    },
  );

  it('config exposes features.browserDesktop false by default', async () => {
    vi.stubEnv('BREEZE_BROWSER_DESKTOP_ENABLED', '');
    const { body } = await request();
    expect(body.features.browserDesktop).toBe(false);
  });

  it('config exposes true when BREEZE_BROWSER_DESKTOP_ENABLED=true', async () => {
    vi.stubEnv('BREEZE_BROWSER_DESKTOP_ENABLED', 'true');
    const { body } = await request();
    expect(body.features.browserDesktop).toBe(true);
  });

  it.each(['true', 'false', '', 'garbage'])('returns caller verification readiness for %s', async (value) => {
    vi.stubEnv('CALLER_VERIFICATION_ENABLED', value);
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body.features.callerVerification).toBe(value === 'true');
  });

  it('features.aiOperatorTasks is false when neither AI Operator env var is set', async () => {
    const { body } = await request();
    expect(body.features.aiOperatorTasks).toBe(false);
  });

  it('features.aiOperatorTasks is false when only AI_OPERATOR_TASKS_ENABLED is set', async () => {
    vi.stubEnv('AI_OPERATOR_TASKS_ENABLED', 'true');
    vi.stubEnv('AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED', 'false');
    const { body } = await request();
    expect(body.features.aiOperatorTasks).toBe(false);
    vi.unstubAllEnvs();
  });

  it('features.aiOperatorTasks is false when only AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED is set', async () => {
    vi.stubEnv('AI_OPERATOR_TASKS_ENABLED', 'false');
    vi.stubEnv('AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED', 'true');
    const { body } = await request();
    expect(body.features.aiOperatorTasks).toBe(false);
    vi.unstubAllEnvs();
  });

  it('features.aiOperatorTasks is true when both AI Operator env vars are set', async () => {
    vi.stubEnv('AI_OPERATOR_TASKS_ENABLED', 'true');
    vi.stubEnv('AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED', 'true');
    const { body } = await request();
    expect(body.features.aiOperatorTasks).toBe(true);
    vi.unstubAllEnvs();
  });

  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
  ])('features.aiAgentsSweepAct reflects deployment flag %s', async (flag, enabled) => {
    vi.stubEnv('BREEZE_AI_AGENTS_SWEEP_ACT_ENABLED', flag);
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body.features.aiAgentsSweepAct).toBe(enabled);
  });

  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
  ])('features.aiAgentsPolicyDecide reflects deployment flag %s (#9939)', async (flag, enabled) => {
    vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', flag);
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body.features.aiAgentsPolicyDecide).toBe(enabled);
  });

  it('features.toolSources is false when TOOL_SOURCES_ENABLED is unset', async () => {
    const { body } = await request();
    expect(body.features.toolSources).toBe(false);
  });

  it('features.toolSources is true when TOOL_SOURCES_ENABLED=true', async () => {
    vi.stubEnv('TOOL_SOURCES_ENABLED', 'true');
    const { body } = await request();
    expect(body.features.toolSources).toBe(true);
    vi.unstubAllEnvs();
  });

  it('features.flows is true when FLOWS_ENABLED is unset (W06 R1 default, #5221)', async () => {
    const { body } = await request();
    expect(body.features.flows).toBe(true);
  });

  it('features.flows is false when FLOWS_ENABLED=false', async () => {
    vi.stubEnv('FLOWS_ENABLED', 'false');
    const { body } = await request();
    expect(body.features.flows).toBe(false);
    vi.unstubAllEnvs();
  });

  it('features.flows is true when FLOWS_ENABLED=true', async () => {
    vi.stubEnv('FLOWS_ENABLED', 'true');
    const { body } = await request();
    expect(body.features.flows).toBe(true);
    vi.unstubAllEnvs();
  });

  it.each([['true', true], ['1', true], ['false', false], ['', false]])(
    'features.preAssignmentEnrollment reflects PRE_ASSIGNMENT_ENROLLMENT_ENABLED=%s', async (value, enabled) => {
      vi.stubEnv('PRE_ASSIGNMENT_ENROLLMENT_ENABLED', value);
      const { body } = await request();
      expect(body.features.preAssignmentEnrollment).toBe(enabled);
      vi.unstubAllEnvs();
    },
  );

  // #11249: the Patches page hides the Vendor updates tab while the master flag
  // is off. Read through oemUpdatesFlagOn(), the helper the fleet route and the
  // worker use, so there is one definition of "on".
  it.each([['true', true], ['1', true], ['false', false], ['', false], ['garbage', false]])(
    'features.vendorUpdates reflects BREEZE_OEM_UPDATES_ENABLED=%s', async (value, enabled) => {
      vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', value);
      const { body } = await request();
      expect(body.features.vendorUpdates).toBe(enabled);
      vi.unstubAllEnvs();
    },
  );

  it('features.vendorUpdates is the oemUpdatesFlagOn() helper, not a second reading of the env', async () => {
    const flags = await import('../services/oemUpdates/flags');
    const spy = vi.spyOn(flags, 'oemUpdatesFlagOn').mockReturnValue(true);
    try {
      const { body } = await request();
      expect(body.features.vendorUpdates).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  // #9949: the partner settings page reads this before probing
  // GET /partner/sending-domains, which 404s whenever no provider is set.
  it.each([['resend', true], ['static', true], ['fake', true], ['', false], ['bogus', false]])(
    'features.sendingDomains reflects EMAIL_DOMAINS_PROVIDER=%s', async (value, enabled) => {
      vi.stubEnv('EMAIL_DOMAINS_PROVIDER', value);
      const { body } = await request();
      expect(body.features.sendingDomains).toBe(enabled);
    },
  );

  it('registration.enabled defaults to false when ENABLE_REGISTRATION unset', async () => {
    const { body } = await request();
    expect(body.registration).toEqual({ enabled: false });
  });

  it('registration.enabled is true when ENABLE_REGISTRATION=true (runtime, #1308)', async () => {
    process.env.ENABLE_REGISTRATION = 'true';
    const { body } = await request();
    expect(body.registration).toEqual({ enabled: true });
  });

  it('registration.enabled is false when ENABLE_REGISTRATION=false', async () => {
    process.env.ENABLE_REGISTRATION = 'false';
    const { body } = await request();
    expect(body.registration).toEqual({ enabled: false });
  });

  it('softwarePackages.uploadsEnabled is false without full S3 config', async () => {
    vi.stubEnv('S3_BUCKET', '');
    vi.stubEnv('S3_ACCESS_KEY', '');
    vi.stubEnv('S3_SECRET_KEY', '');
    const { body } = await request();
    expect(body.softwarePackages).toEqual({ uploadsEnabled: false });
    vi.unstubAllEnvs();
  });

  it('softwarePackages.uploadsEnabled requires bucket AND both keys', async () => {
    vi.stubEnv('S3_BUCKET', 'bucket');
    vi.stubEnv('S3_ACCESS_KEY', '');
    vi.stubEnv('S3_SECRET_KEY', 'secret');
    const partial = await request();
    expect(partial.body.softwarePackages).toEqual({ uploadsEnabled: false });

    vi.stubEnv('S3_ACCESS_KEY', 'key');
    const full = await request();
    expect(full.body.softwarePackages).toEqual({ uploadsEnabled: true });
    vi.unstubAllEnvs();
  });

  it('returns authenticated org-scoped ML feature flag resolutions', async () => {
    const app = new Hono().route('/config', configRoutes);
    const res = await app.request('/config/ml-feature-flags');

    expect(res.status).toBe(200);
    expect(mocks.resolveAllMlFeatureFlagsForOrg).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
    const body = await res.json();
    expect(body.orgId).toBe('11111111-1111-4111-8111-111111111111');
    expect(body.mlFeatureFlags['ml.rca.enabled']).toMatchObject({ enabled: false, source: 'org_settings' });
    expect(body.data).toEqual(body.mlFeatureFlags);
  });

  it('rejects ML feature flag requests for inaccessible orgs', async () => {
    const app = new Hono().route('/config', configRoutes);
    const res = await app.request('/config/ml-feature-flags?orgId=22222222-2222-4222-8222-222222222222');

    expect(res.status).toBe(403);
    expect(mocks.resolveAllMlFeatureFlagsForOrg).not.toHaveBeenCalled();
  });
});

describe('GET /config/preview-features', () => {
  const PARTNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const PARTNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const ENABLED_AT = new Date('2026-12-01T10:20:30.000Z');

  const grantsFor = (partnerId: string) => [
    { key: 'device_compare', reason: `private reason for ${partnerId}`, enabledBy: 'admin-user-id', enabledAt: ENABLED_AT },
  ];

  beforeEach(() => {
    mocks.previewKeysForGrants.mockReset();
    mocks.previewKeysForGrants.mockReturnValue(['asset_circuits', 'device_compare']);
    mocks.partnerPreviewGrants.mockReset();
    mocks.partnerPreviewGrants.mockImplementation(async (partnerId: string) => grantsFor(partnerId));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.authRef.current = {
      orgId: ORG_ID,
      canAccessOrg: (orgId: string) => orgId === ORG_ID,
    };
  });

  const request = async (path = '/config/preview-features') => {
    const app = new Hono().route('/config', configRoutes);
    return app.request(path);
  };

  it('answers 401 without credentials', async () => {
    (mocks.authRef as any).current = null;
    const res = await request();
    expect(res.status).toBe(401);
    expect(mocks.previewKeysForGrants).not.toHaveBeenCalled();
    expect(mocks.partnerPreviewGrants).not.toHaveBeenCalled();
  });

  it("a partner session gets the server-wide keys and its partner's grants; partnerPreviews carries enabledAt and no reason", async () => {
    const auth = { scope: 'partner', partnerId: PARTNER_A, orgId: null, canAccessOrg: () => true };
    (mocks.authRef as any).current = auth;
    const res = await request();
    expect(res.status).toBe(200);
    const body = await res.json() as any;

    // previewFeatures is computed from the same grants partnerPreviews lists (one read).
    expect(mocks.previewKeysForGrants).toHaveBeenCalledWith(grantsFor(PARTNER_A));
    expect(mocks.partnerPreviewGrants).toHaveBeenCalledTimes(1);
    expect(mocks.partnerPreviewGrants).toHaveBeenCalledWith(PARTNER_A);
    expect(body).toEqual({
      previewFeatures: ['asset_circuits', 'device_compare'],
      partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-01T10:20:30.000Z' }],
    });
    for (const entry of body.partnerPreviews) {
      expect(Object.keys(entry).sort()).toEqual(['enabledAt', 'key']);
      expect(entry).not.toHaveProperty('reason');
      expect(entry).not.toHaveProperty('enabledBy');
    }
    const text = JSON.stringify(body);
    expect(text).not.toContain('private reason');
    expect(text).not.toContain('admin-user-id');
  });

  it("an organization session gets its owning partner's previews from auth.partnerId", async () => {
    const auth = { scope: 'organization', partnerId: PARTNER_B, orgId: ORG_ID, canAccessOrg: (id: string) => id === ORG_ID };
    (mocks.authRef as any).current = auth;
    const res = await request();
    expect(res.status).toBe(200);
    const body = await res.json() as any;

    expect(mocks.previewKeysForGrants).toHaveBeenCalledWith(grantsFor(PARTNER_B));
    expect(mocks.partnerPreviewGrants).toHaveBeenCalledTimes(1);
    expect(mocks.partnerPreviewGrants).toHaveBeenCalledWith(PARTNER_B);
    expect(mocks.partnerPreviewGrants).not.toHaveBeenCalledWith(ORG_ID);
    expect(body.partnerPreviews).toEqual([{ key: 'device_compare', enabledAt: '2026-12-01T10:20:30.000Z' }]);
  });

  it('a system session gets the server-wide keys and an empty partnerPreviews', async () => {
    mocks.previewKeysForGrants.mockReturnValue(['asset_circuits']);
    // A partner id on a system session is ignored: scope decides, not the claim.
    const auth = { scope: 'system', partnerId: PARTNER_A, orgId: null, canAccessOrg: () => true };
    (mocks.authRef as any).current = auth;
    const res = await request();
    expect(res.status).toBe(200);
    const body = await res.json() as any;

    expect(mocks.previewKeysForGrants).toHaveBeenCalledWith([]);
    expect(mocks.partnerPreviewGrants).not.toHaveBeenCalled();
    expect(body).toEqual({ previewFeatures: ['asset_circuits'], partnerPreviews: [] });
  });

  it('answers Cache-Control: private, no-store', async () => {
    (mocks.authRef as any).current = { scope: 'partner', partnerId: PARTNER_A, orgId: null, canAccessOrg: () => true };
    const res = await request();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('GET /config still answers the env-only previewFeatures', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    (mocks.authRef as any).current = { scope: 'partner', partnerId: PARTNER_A, orgId: null, canAccessOrg: () => true };
    mocks.previewKeysForGrants.mockReturnValue(['asset_circuits', 'device_compare', 'session_recording']);
    const res = await request('/config');
    expect(res.status).toBe(200);
    const body = await res.json() as any;

    expect(body.previewFeatures).toEqual(['asset_circuits']);
    expect(body).not.toHaveProperty('partnerPreviews');
    expect(mocks.previewKeysForGrants).not.toHaveBeenCalled();
    expect(mocks.partnerPreviewGrants).not.toHaveBeenCalled();
  });
});
