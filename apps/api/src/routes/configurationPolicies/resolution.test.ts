import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const {
  resolveEffectiveConfigMock,
  previewEffectiveConfigMock,
  configFeatureTypes,
  selectMock,
  tableResults,
} = vi.hoisted(() => ({
  resolveEffectiveConfigMock: vi.fn(),
  previewEffectiveConfigMock: vi.fn(),
  selectMock: vi.fn(),
  tableResults: new Map<string, unknown[]>(),
  configFeatureTypes: [
    'patch',
    'backup',
    'security',
    'maintenance',
    'compliance',
    'automation',
    'event_log',
    'software_policy',
    'sensitive_data',
    'peripheral_control',
    'warranty',
    'helper',
    'remote_access',
    'pam',
    'onedrive_helper',
  ],
}));

vi.mock('../../services/configurationPolicy', () => ({
  PolicyNotReadableError: class PolicyNotReadableError extends Error {},
  CONFIG_FEATURE_TYPES: configFeatureTypes,
  resolveEffectiveConfig: resolveEffectiveConfigMock,
  previewEffectiveConfig: previewEffectiveConfigMock,
}));

const { describeAppliedRestrictionsMock } = vi.hoisted(() => ({
  describeAppliedRestrictionsMock: vi.fn(async () => ({})),
}));
vi.mock('../../services/effectiveConfigRestrictions', () => ({
  describeAppliedRestrictions: describeAppliedRestrictionsMock,
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
}));

// db.select() dispatches on the mocked table's name, so each statement gets its
// own rows whatever order the route issues them in.
vi.mock('../../db', () => ({
  db: { select: selectMock },
}));

vi.mock('../../db/schema', () => ({
  devices: { _name: 'devices', id: 'id', siteId: 'site_id' },
  configurationPolicies: { _name: 'configurationPolicies', id: 'id', orgId: 'org_id' },
}));

import { resolutionRoutes } from './resolution';
import { PolicyNotReadableError } from '../../services/configurationPolicy';
import { getPolicyBaselineDefaults } from '../../services/policyBaselineDefaults';
import { requireScope, requirePermission } from '../../middleware/auth';

// Auth wiring is asserted in its own block (no beforeEach clearAllMocks) so the
// import-time guard registrations on the routes are still recorded. Without this,
// stripping the guards from /baseline would leave the 200 route test green.
describe('resolution routes auth wiring', () => {
  it('registers the same scope + permission guards as sibling routes', () => {
    expect(requireScope).toHaveBeenCalledWith('organization', 'partner', 'system');
    expect(requirePermission).toHaveBeenCalled();
  });
});

// The handler returns the static registry verbatim. We assert the registry's
// shape is what the endpoint will serialize (no DB needed).
describe('GET /baseline payload shape', () => {
  it('returns every feature with label/applied/behavior', () => {
    const features = getPolicyBaselineDefaults();
    expect(features.length).toBeGreaterThanOrEqual(17);
    for (const f of features) {
      expect(typeof f.label).toBe('string');
      expect(typeof f.behavior).toBe('string');
      expect(typeof f.applied).toBe('boolean');
    }
    const ra = features.find((f) => f.featureType === 'remote_access')!;
    expect(ra.applied).toBe(true);
  });
});

describe('configurationPolicies resolution routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', resolutionRoutes);
  });

  it('returns the static baseline registry', async () => {
    const res = await app.request('/baseline');

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(Array.isArray(json.features)).toBe(true);
    expect(json.features).toEqual(getPolicyBaselineDefaults());
  });
});

describe('GET /effective/:deviceId policyOwners', () => {
  const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
  const ORG_POLICY = '22222222-2222-4222-8222-222222222222';
  const PARTNER_POLICY = '33333333-3333-4333-8333-333333333333';
  const CHAIN_ONLY_POLICY = '44444444-4444-4444-8444-444444444444';
  const HIDDEN_POLICY = '55555555-5555-4555-8555-555555555555';
  let app: Hono;
  let policyIdsAsked: unknown[] = [];

  function feature(featureType: string, sourcePolicyId: string, sourceLevel = 'organization') {
    return {
      featureType, featurePolicyId: null, inlineSettings: {}, sourceLevel, sourceTargetId: 'target',
      sourcePolicyId, sourcePolicyName: 'P', sourcePriority: 0,
      inheritedFromPolicyId: null, inheritedFromPolicyName: null,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    tableResults.clear();
    policyIdsAsked = [];
    selectMock.mockImplementation(() => ({
      from: (table: { _name: string }) => {
        const rows = tableResults.get(table._name) ?? [];
        const whereResult = Object.assign(Promise.resolve(rows), { limit: () => Promise.resolve(rows) });
        return {
          where: (cond: unknown) => {
            if (table._name === 'configurationPolicies') policyIdsAsked.push(cond);
            return whereResult;
          },
        };
      },
    }));
    tableResults.set('devices', [{ siteId: 'site-1' }]);
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', { scope: 'partner', partnerId: 'partner-1' } as never);
      await next();
    });
    app.route('/', resolutionRoutes);
  });

  it('POST /effective/:deviceId/diff answers 404 when the preview names a policy the caller may not read', async () => {
    previewEffectiveConfigMock.mockRejectedValue(new PolicyNotReadableError());
    const res = await app.request(`/effective/${DEVICE_ID}/diff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [{ configPolicyId: HIDDEN_POLICY, level: 'device', targetId: DEVICE_ID }] }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Configuration policy not found' });
  });

  it('GET /effective/:deviceId carries policyOwners for winners and chain rows', async () => {
    resolveEffectiveConfigMock.mockResolvedValue({
      deviceId: DEVICE_ID,
      features: {
        patch: feature('patch', ORG_POLICY),
        backup: feature('backup', PARTNER_POLICY, 'partner'),
      },
      inheritanceChain: [
        { level: 'organization', targetId: 't', policyId: ORG_POLICY, policyName: 'Org', priority: 0, featureTypes: ['patch'] },
        { level: 'partner', targetId: 't', policyId: PARTNER_POLICY, policyName: 'MSP', priority: 0, featureTypes: ['backup'] },
        { level: 'site', targetId: 't', policyId: CHAIN_ONLY_POLICY, policyName: 'Lost', priority: 0, featureTypes: [] },
        { level: 'device', targetId: 't', policyId: HIDDEN_POLICY, policyName: 'Hidden', priority: 0, featureTypes: [] },
      ],
    });
    // HIDDEN_POLICY is not returned by the caller-context select: no key.
    tableResults.set('configurationPolicies', [
      { id: ORG_POLICY, orgId: 'org-1', partnerId: null },
      { id: PARTNER_POLICY, orgId: null, partnerId: 'partner-1' },
      { id: CHAIN_ONLY_POLICY, orgId: 'org-2', partnerId: null },
    ]);

    const res = await app.request(`/effective/${DEVICE_ID}`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.policyOwners).toEqual({
      [ORG_POLICY]: 'organization',
      [PARTNER_POLICY]: 'partner',
      [CHAIN_ONLY_POLICY]: 'organization',
    });
    // The resolver's own output is passed through unchanged.
    expect(json.features.patch.sourcePolicyId).toBe(ORG_POLICY);
    expect(json.inheritanceChain).toHaveLength(4);
    expect(policyIdsAsked).toHaveLength(1);
  });

  it('GET /effective/:deviceId shows a restricting row: who restricts, through which group, and what the device gets', async () => {
    const restricting = { ...feature('remote_access', PARTNER_POLICY, 'device_group'), sourceTargetId: 'grp-1' };
    const effective = {
      deviceId: DEVICE_ID,
      features: { remote_access: feature('remote_access', ORG_POLICY) },
      restrictOnlyFeatures: { remote_access: restricting },
      inheritanceChain: [
        { level: 'organization', targetId: 't', policyId: ORG_POLICY, policyName: 'Org', priority: 0, featureTypes: ['remote_access'] },
      ],
    };
    resolveEffectiveConfigMock.mockResolvedValue(effective);
    const described = {
      remote_access: {
        featureType: 'remote_access',
        sourcePolicyId: PARTNER_POLICY,
        sourcePolicyName: 'P',
        sourceLevel: 'device_group',
        sourceTargetId: 'grp-1',
        sourceTargetName: 'Kiosks',
        appliedSettings: { webrtcDesktop: false },
      },
    };
    describeAppliedRestrictionsMock.mockResolvedValueOnce(described);
    tableResults.set('configurationPolicies', [
      { id: ORG_POLICY, orgId: 'org-1', partnerId: null },
      { id: PARTNER_POLICY, orgId: null, partnerId: 'partner-1' },
    ]);

    const res = await app.request(`/effective/${DEVICE_ID}`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(describeAppliedRestrictionsMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: DEVICE_ID }));
    expect(json.restrictions).toEqual(described);
    // The restricting policy gets an owner entry, so the page can link it.
    expect(json.policyOwners[PARTNER_POLICY]).toBe('partner');
  });

  it('a row with neither an org nor a partner owner gets no key', async () => {
    resolveEffectiveConfigMock.mockResolvedValue({
      deviceId: DEVICE_ID,
      features: { patch: feature('patch', ORG_POLICY) },
      inheritanceChain: [
        { level: 'organization', targetId: 't', policyId: ORG_POLICY, policyName: 'Odd', priority: 0, featureTypes: ['patch'] },
      ],
    });
    tableResults.set('configurationPolicies', [{ id: ORG_POLICY, orgId: null, partnerId: null }]);

    const res = await app.request(`/effective/${DEVICE_ID}`);
    expect(res.status).toBe(200);
    expect((await res.json()).policyOwners).toEqual({});
  });

  it('the Breeze Defaults sentinel gets no policyOwners entry', async () => {
    resolveEffectiveConfigMock.mockResolvedValue({
      deviceId: DEVICE_ID,
      features: {
        patch: feature('patch', 'breeze-defaults', 'default'),
      },
      inheritanceChain: [
        { level: 'default', targetId: 'breeze-defaults', policyId: 'breeze-defaults', policyName: 'Breeze Defaults', priority: 0, featureTypes: ['patch'] },
      ],
    });
    // Even if a lookup ran and echoed the sentinel back, it must not be keyed.
    tableResults.set('configurationPolicies', [{ id: 'breeze-defaults', orgId: null, partnerId: null }]);

    const res = await app.request(`/effective/${DEVICE_ID}`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.policyOwners).toEqual({});
    // Nothing real to look up, so no owner query ran (a non-uuid in a uuid IN would error).
    expect(policyIdsAsked).toHaveLength(0);
  });
});

describe('effective configuration routes are display-safe for organization scope', () => {
  const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
  const PARTNER_POLICY = '33333333-3333-4333-8333-333333333333';
  const ORG_POLICY = '22222222-2222-4222-8222-222222222222';
  let app: Hono;
  let scope: 'organization' | 'partner';
  const feature = (featureType: string, sourcePolicyId: string, inlineSettings: unknown) => ({
    featureType, featurePolicyId: null, inlineSettings, sourceLevel: 'organization', sourceTargetId: 't',
    sourcePolicyId, sourcePolicyName: 'P', sourcePriority: 0, inheritedFromPolicyId: null, inheritedFromPolicyName: null,
  });
  const config = () => ({
    deviceId: DEVICE_ID,
    features: {
      automation: feature('automation', PARTNER_POLICY, { automations: [{ actions: [{ type: 'run_script', parameters: ['--token', 'abc'], scriptId: 's-1' }] }] }),
      patch: feature('patch', ORG_POLICY, { command: 'org text' }),
    },
    restrictOnlyFeatures: {
      remote_access: feature('remote_access', PARTNER_POLICY, { headers: { Authorization: 'x' }, webrtcDesktop: false }),
    },
    inheritanceChain: [],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    scope = 'organization';
    tableResults.clear();
    tableResults.set('devices', [{ siteId: 'site-1' }]);
    tableResults.set('configurationPolicies', [
      { id: PARTNER_POLICY, orgId: null, partnerId: 'partner-1' },
      { id: ORG_POLICY, orgId: 'org-1', partnerId: null },
    ]);
    selectMock.mockImplementation(() => ({
      from: (table: { _name: string }) => {
        const rows = tableResults.get(table._name) ?? [];
        const whereResult = Object.assign(Promise.resolve(rows), { limit: () => Promise.resolve(rows) });
        return { where: () => whereResult };
      },
    }));
    resolveEffectiveConfigMock.mockResolvedValue(config());
    previewEffectiveConfigMock.mockResolvedValue({ current: config(), proposed: config() });
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', { scope, orgId: scope === 'organization' ? 'org-1' : null, partnerId: 'partner-1', canAccessSite: () => true } as never);
      await next();
    });
    app.route('/', resolutionRoutes);
  });

  it('GET /effective/:deviceId withholds parameters and headers of a partner-wide policy; the org policy stays in full', async () => {
    const res = await app.request(`/effective/${DEVICE_ID}`);
    expect(res.status).toBe(200);
    const json = await res.json();
    const action = json.features.automation.inlineSettings.automations[0].actions[0];
    expect(action).not.toHaveProperty('parameters');
    expect(action).toMatchObject({ type: 'run_script', scriptId: 's-1' });
    expect(json.restrictOnlyFeatures.remote_access.inlineSettings).toEqual({ webrtcDesktop: false });
    expect(json.features.patch.inlineSettings).toEqual({ command: 'org text' });
  });

  it('POST /effective/:deviceId/diff withholds them in both current and proposed', async () => {
    const res = await app.request(`/effective/${DEVICE_ID}/diff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [] }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('--token');
    expect(text).not.toContain('Authorization');
    expect(text).toContain('org text');
  });

  it('a partner-scope reader gets them in full', async () => {
    scope = 'partner';
    const json = await (await app.request(`/effective/${DEVICE_ID}`)).json();
    expect(json.features.automation.inlineSettings.automations[0].actions[0].parameters).toEqual(['--token', 'abc']);
  });
});
