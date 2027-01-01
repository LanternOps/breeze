import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connections: [] as Array<Record<string, unknown>>,
  offerings: [] as Array<Record<string, unknown>>,
  candidates: new Map<string, unknown>(),
  facts: { plan: 'pro', residencyRequired: false } as { plan: string; residencyRequired: boolean },
  platformModels: [] as Array<Record<string, unknown>>,
  partnerRows: [] as Array<Record<string, unknown>>,
  orgRows: [] as Array<Record<string, unknown>>,
  allRows: [] as Array<Record<string, unknown>>,
  platformGeo: null as string | null,
  platformConfigured: true,
  platformConfiguredCalls: [] as unknown[][],
  catalogEnabled: false,
  providers: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../db', () => ({
  db: { select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => h.allRows }) }) }) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../../config/env', async (orig) => ({ ...(await orig<Record<string, unknown>>()), isHosted: () => true }));
vi.mock('../llm/llmAvailability', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isPlatformLlmConfigured: (...args: unknown[]) => { h.platformConfiguredCalls.push(args); return h.platformConfigured; },
}));
vi.mock('../llm/llmConfigResolver', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isLlmProviderCatalogEnabled: () => h.catalogEnabled,
}));
vi.mock('../llmProviderCatalog', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getListedProviders: async () => h.providers,
}));
vi.mock('./candidateLoader', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  loadOfferingCandidate: vi.fn(async (id: string) => h.candidates.get(id) ?? null),
  loadPartnerFacts: vi.fn(async () => h.facts),
}));
vi.mock('./platformModels', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listPlatformModels: async () => h.platformModels,
  getPlatformInferenceGeo: async () => h.platformGeo,
}));
vi.mock('./connections', () => ({ listConnections: async () => h.connections }));
vi.mock('./offerings', () => ({
  listOfferings: async (_p: string, opts?: { enabledOnly?: boolean }) =>
    opts?.enabledOnly ? h.offerings.filter((o) => o.enabled) : h.offerings,
}));
vi.mock('./assignmentRows', () => ({
  listAssignmentRows: async (input: { orgId?: string | null }) => (input.orgId ? h.orgRows : h.partnerRows),
}));

import { buildCatalogSummary, buildOrgModelDefaults, buildPartnerModelsSnapshot as buildSnapshot, ORG_OVERRIDE_NAMES_MAX } from './registryView';
import { endpointFingerprint } from './gatewayCapabilities';
import { SURFACE_READINESS_KEY, SURFACE_TURN_VERSION, readinessProfileKey } from './surfaceReadiness';
import { FIDELITY_HARNESS_VERSION } from '../llm/providerFidelityHarness';

const P = '22222222-2222-4222-8222-222222222222';
/** Most tests are not about who may be named: their caller sees every organization. */
const buildPartnerModelsSnapshot = (
  partnerId: string, catalog: Parameters<typeof buildSnapshot>[1], canAccessOrg: (orgId: string) => boolean = () => true,
) => buildSnapshot(partnerId, catalog, canAccessOrg);
/** A fake tool catalog (#11398): the registry and the script builder each declare a handful of names. */
const CATALOG = {
  surfaceNames: (s: string) => new Set(s === 'script_builder'
    ? ['apply_script_code', 'apply_script_metadata', 'query_devices', 'get_device_details', 'list_scripts', 'get_script_details', 'list_script_templates', 'execute_script_on_device']
    : s === 'office_chat' ? ['read_range'] : ['query_devices', 'search_logs', 'set_device_context', 'execute_command', 'run_script']),
  domainOf: () => undefined,
};
const ORG = '33333333-3333-4333-8333-333333333333';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const RATES = { inputCentsPerM: 300, outputCentsPerM: 1500, cacheReadCentsPerM: 30, cacheWriteCentsPerM: 375 };
const T = new Date('2026-10-01T00:00:00.000Z');

const conn = (o: Record<string, unknown>) => ({
  partnerId: P, name: 'x', inferenceGeo: null, providerConfig: null, keyLast4: '1234', catalogEntryId: null,
  baseUrl: null, status: 'active', lastError: null, verifiedAt: T, configVersion: 1, connectedBy: null,
  lastDiscoveredAt: null, discoveryError: null, createdAt: T, updatedAt: T,
  // Never read by the view: present to prove the DTO does not copy it through.
  apiKeyEncrypted: 'cipher', keyFingerprint: 'fp',
  ...o,
});

const pm = (o: Record<string, unknown>) => ({
  provider: 'anthropic', modelId: `model-${String(o.id)}`, displayName: `Model ${String(o.id)}`,
  maxInputTokens: 200_000, maxOutputTokens: 64_000,
  // A recognisable Models API tree with tool use.
  capabilities: { thinking: { types: { adaptive: { supported: true } } }, effort: { low: { supported: true }, high: { supported: true } }, tool_use: { supported: true } },
  rates: RATES, optionRates: null,
  optionSupport: { effort: ['low', 'high'], thinkingDisplay: [], speed: ['standard'], inferenceGeo: [] },
  minPlan: null, promptProfile: 'default', platformOffered: true, isPlatformDefault: false, lifecycle: 'available',
  missedSyncCount: 0, operatorNotifiedAt: null, firstSeenAt: T, lastSeenAt: T, updatedAt: T,
  ...o,
});

const offering = (o: Record<string, unknown>) => ({
  partnerId: P, connectionId: null, platformModelId: 'pm-x', modelId: null, source: 'platform', displayName: null,
  capabilities: null, priceInputCentsPerM: null, priceOutputCentsPerM: null, priceCacheReadCentsPerM: null,
  priceCacheWriteCentsPerM: null, enabled: true, defaultOptions: null, allowedOptions: null, requiredPermission: null,
  refusalFallbackOfferingId: null, lifecycle: 'available', createdAt: T, updatedAt: T,
  ...o,
});

function candidateFor(o: Record<string, unknown>) {
  const platform = o.connectionId === null;
  return {
    facts: {
      ownerPartnerId: P, enabled: o.enabled ?? true, lifecycle: 'available', requiredPermission: null,
      platform: platform ? { platformOffered: true, lifecycle: 'available', minPlan: null } : null,
      connection: { kind: platform ? 'platform' : 'anthropic_byok', status: 'active', keyUsable: true },
      catalog: null, rate: { source: platform ? 'platform' : 'offering', standard: RATES },
      supportsTools: true, inferenceGeo: null, supportedInferenceGeos: platform ? ['us', 'global'] : ['eu'],
    },
    offeringId: o.id, connectionId: o.connectionId, displayName: `Offering ${String(o.id)}`, logicalModel: 'model-a',
    wireModel: 'model-a', connection: null, funding: platform ? 'platform' : 'partner_key',
    capabilities: { thinkingMode: 'adaptive', effortLevels: ['low'], supportsTools: true, supportsVision: false },
    optionSupport: { effort: ['low'], thinkingDisplay: [], speed: ['standard'], inferenceGeo: platform ? ['us', 'global'] : ['eu'] },
    optionRates: null, defaultOptions: null, allowedOptions: null, refusalFallbackOfferingId: null,
    promptProfile: 'default', limits: { maxInputTokens: 200_000, maxOutputTokens: 64_000 },
  };
}

function setOfferings(list: Array<Record<string, unknown>>) {
  h.offerings = list;
  h.candidates.clear();
  for (const o of list) h.candidates.set(o.id as string, candidateFor(o));
}

const assignment = (o: Record<string, unknown>) => ({
  id: `row-${String(o.surface)}-${String(o.orgId)}`, partnerId: P, offeringPartnerId: P, role: 'default',
  defaultOfferingId: null, permittedOfferingIds: null, allowUserChoice: null, options: null,
  fallbackOfferingIds: null, fallbackMayCrossFunding: null, createdAt: T, updatedAt: T,
  ...o,
});

beforeEach(() => {
  h.connections = []; h.offerings = []; h.candidates.clear(); h.platformModels = [];
  h.partnerRows = []; h.orgRows = []; h.allRows = [];
  h.facts = { plan: 'pro', residencyRequired: false };
  h.platformGeo = null; h.platformConfigured = true; h.platformConfiguredCalls = [];
  h.catalogEnabled = false; h.providers = [];
});

describe('buildPartnerModelsSnapshot', () => {
  it('puts the implicit platform connection first, then partner connections', async () => {
    h.connections = [conn({ id: C, kind: 'anthropic_byok', name: 'Anthropic' })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.connections.map((c) => [c.id, c.kind])).toEqual([[null, 'platform'], [C, 'anthropic_byok']]);
    expect(s.connections[1]).not.toHaveProperty('apiKeyEncrypted');
    expect(s.connections[1]).not.toHaveProperty('keyFingerprint');
    expect(s.connections[1]).toMatchObject({ keyLast4: '1234', funding: 'partner_key' });
  });

  it('decides "platform configured" exactly as the candidate loader does (Anthropic key, agent_sdk) (BD-3)', async () => {
    h.platformConfigured = false;
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.connections.map((c) => c.kind)).not.toContain('platform');
    expect(h.platformConfiguredCalls).toEqual([[process.env.ANTHROPIC_API_KEY, 'agent_sdk']]);
  });

  it('reports the platform connection geo from the platform setting and only the geos the platform key serves (BD-4)', async () => {
    h.platformGeo = 'us';
    h.platformModels = [pm({ id: 'pm-1', optionSupport: { effort: [], thinkingDisplay: [], speed: ['standard'], inferenceGeo: ['eu', 'us'] } })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.connections[0]).toMatchObject({
      kind: 'platform', inferenceGeo: null, effectiveInferenceGeo: 'us', inferenceGeoSource: 'platform', supportedInferenceGeos: ['us'],
    });
    expect(s.offerings[0]!.optionSupport.inferenceGeo).toEqual(['us']);
  });

  it('a partner connection inherits the platform geo when it has none of its own', async () => {
    h.platformGeo = 'us';
    h.connections = [conn({ id: C, kind: 'anthropic_byok' }), conn({ id: B, kind: 'anthropic_byok', inferenceGeo: 'eu' })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.connections.slice(1).map((c) => [c.effectiveInferenceGeo, c.inferenceGeoSource])).toEqual([['us', 'platform'], ['eu', 'connection']]);
  });

  it('synthesizes a not-yet-added row for each offered platform model with no offering', async () => {
    h.platformModels = [pm({ id: 'pm-1', platformOffered: true }), pm({ id: 'pm-2', platformOffered: false })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings.filter((o) => o.id === null).map((o) => o.platformModelId)).toEqual(['pm-1']);
  });

  it('does not synthesize a row for a platform model the partner already added', async () => {
    h.platformModels = [pm({ id: 'pm-1' })];
    setOfferings([offering({ id: A, platformModelId: 'pm-1' })]);
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings.map((o) => o.id)).toEqual([A]);
  });

  it('reports enableBlocker via the enable gate (plan gate on a synthesized row)', async () => {
    h.facts = { plan: 'starter', residencyRequired: false };
    h.platformModels = [pm({ id: 'pm-1', platformOffered: true, minPlan: 'enterprise' })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings[0]!.enableBlocker).toBe('plan_required');
  });

  it('a synthesized row reports residency_unavailable when the platform geo cannot be served, like a loaded one (BD-1)', async () => {
    h.platformGeo = 'eu';
    h.platformModels = [pm({ id: 'pm-1' })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings[0]!.enableBlocker).toBe('residency_unavailable');
  });

  it('a synthesized row with an unknown capabilities tree reports tools the way the loader does (BD-4)', async () => {
    h.platformModels = [pm({ id: 'pm-1', capabilities: null })];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings[0]!.supportsTools).toBe(true);
  });

  it('lists the surfaces an offering is default for (partner and org rows)', async () => {
    setOfferings([offering({ id: A })]);
    h.allRows = [{ surface: 'chat', orgId: null, defaultOfferingId: A }, { surface: 'helper', orgId: 'o1', defaultOfferingId: A }];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings[0]!.defaultFor).toEqual([
      { surface: 'chat', level: 'partner', orgId: null },
      { surface: 'helper', level: 'org', orgId: 'o1' },
    ]);
  });

  it('does not count platform-only surfaces (patch_test) in defaultFor: no UI row can manage them (#9455)', async () => {
    setOfferings([offering({ id: A })]);
    h.allRows = [{ surface: 'chat', orgId: null, defaultOfferingId: A }, { surface: 'patch_test', orgId: null, defaultOfferingId: A }];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings[0]!.defaultFor).toEqual([{ surface: 'chat', level: 'partner', orgId: null }]);
  });

  it('returns one defaults row per configurable (surface, role), never patch_test', async () => {
    h.partnerRows = [assignment({ surface: 'chat', orgId: null, defaultOfferingId: A, allowUserChoice: true })];
    h.allRows = [{ surface: 'chat', role: 'default', orgId: 'o1', defaultOfferingId: null }, { surface: 'chat', role: 'default', orgId: 'o2', defaultOfferingId: null }];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.defaults).toHaveLength(12); // 9 surfaces + ai_agents' three escalation roles
    expect(s.defaults.map((d) => d.surface)).not.toContain('patch_test');
    const chat = s.defaults.find((d) => d.surface === 'chat')!;
    expect(chat.requiresTools).toBe(true);
    expect(chat.partner).toMatchObject({ defaultOfferingId: A, updatedAt: T.toISOString() });
    expect(chat.orgOverrideCount).toBe(2);
  });

  describe('orgOverrides: the organizations behind orgOverrideCount', () => {
    const own = (orgId: string, orgName: string | null, o: Record<string, unknown> = {}) =>
      ({ surface: 'chat', role: 'default', orgId, orgName, defaultOfferingId: null, ...o });
    const entry = (s: Awaited<ReturnType<typeof buildSnapshot>>, surface: string, role = 'default') =>
      s.defaults.find((d) => d.surface === surface && d.role === role)!;

    it('names the organizations with their own row for exactly this surface and role, sorted by name', async () => {
      h.allRows = [
        own('o1', 'Northwind'), own('o2', 'Contoso'),
        own('o3', 'Fabrikam', { surface: 'ai_agents' }), own('o4', 'Adatum', { surface: 'ai_agents', role: 'triage' }),
        { surface: 'chat', role: 'default', orgId: null, orgName: null, defaultOfferingId: A },
      ];
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(entry(s, 'chat').orgOverrides).toEqual([{ id: 'o2', name: 'Contoso' }, { id: 'o1', name: 'Northwind' }]);
      expect(entry(s, 'ai_agents').orgOverrides).toEqual([{ id: 'o3', name: 'Fabrikam' }]);
      expect(entry(s, 'ai_agents', 'triage').orgOverrides).toEqual([{ id: 'o4', name: 'Adatum' }]);
      expect(entry(s, 'helper').orgOverrides).toEqual([]);
    });

    it('names only organizations the caller can see, and keeps the count', async () => {
      h.allRows = [own('o1', 'Northwind'), own('o2', 'Contoso'), own('o3', null)];
      const s = await buildPartnerModelsSnapshot(P, CATALOG, (orgId) => orgId !== 'o2');
      expect(entry(s, 'chat').orgOverrides).toEqual([{ id: 'o1', name: 'Northwind' }]);
      expect(entry(s, 'chat').orgOverrideCount).toBe(3);
      expect(JSON.stringify(s)).not.toContain('Contoso');
    });

    it('names at most the first 200 by name, and keeps the count', async () => {
      h.allRows = Array.from({ length: 203 }, (_, i) => own(`o${i}`, `Org ${String(202 - i).padStart(3, '0')}`));
      const { orgOverrides, orgOverrideCount } = entry(await buildPartnerModelsSnapshot(P, CATALOG), 'chat');
      expect(ORG_OVERRIDE_NAMES_MAX).toBe(200);
      expect(orgOverrides).toHaveLength(200);
      expect([orgOverrides![0]!.name, orgOverrides![199]!.name]).toEqual(['Org 000', 'Org 199']);
      expect(orgOverrideCount).toBe(203);
    });
  });

  it('marks prices editable only for discovered/manual offerings', async () => {
    h.connections = [conn({ id: C, kind: 'anthropic_byok' })];
    setOfferings([offering({ id: A, source: 'platform' }), offering({ id: B, source: 'discovered', connectionId: C, platformModelId: null })]);
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.offerings.map((o) => [o.id, o.pricesEditable])).toEqual([[A, false], [B, true]]);
  });

  describe('W03 soft-disconnect: a disconnected connection and its offerings are never listed', () => {
    const GONE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    it('drops a disconnected connection even if the live-only reader ever returned one (type-narrowed)', async () => {
      h.connections = [conn({ id: GONE, kind: 'anthropic_byok', status: 'disconnected', keyLast4: null }), conn({ id: C, kind: 'anthropic_byok' })];
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(s.connections.map((c) => c.id)).toEqual([null, C]);
      expect(s.connections.map((c) => c.status)).not.toContain('disconnected');
    });

    it('omits offerings whose connection is not live (Models card, defaults pickers and defaultFor read this list)', async () => {
      h.connections = [conn({ id: C, kind: 'anthropic_byok' })];
      setOfferings([
        offering({ id: A }),
        offering({ id: B, source: 'discovered', connectionId: C, platformModelId: null }),
        offering({ id: GONE, source: 'discovered', connectionId: GONE, platformModelId: null, enabled: false }),
      ]);
      h.allRows = [{ surface: 'chat', orgId: 'o1', defaultOfferingId: GONE }];
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(s.offerings.map((o) => o.id)).toEqual([A, B]);
      expect(s.offerings.flatMap((o) => o.defaultFor)).toEqual([]);
    });
  });

  describe('W06 gateway (openai_compatible) connections', () => {
    const G = '99999999-9999-4999-8999-999999999999';
    const URL_ = 'https://llm.example.com/v1';
    const fp = (baseUrl: string) => endpointFingerprint({ kind: 'openai_compatible', baseUrl, providerConfig: null });
    const record = (o: Record<string, unknown>) => ({
      breeze_verification: {
        harnessVersion: FIDELITY_HARNESS_VERSION, endpointFingerprint: fp(URL_), at: '2026-10-01T00:00:00.000Z',
        passed: true, toolUse: true, adaptiveEffort: false, summary: null, ...o,
      },
      tool_use: { supported: true },
    });
    const gw = (id: string, capabilities: unknown) =>
      offering({ id, source: 'discovered', connectionId: G, platformModelId: null, modelId: `m-${id}`, capabilities });
    const O1 = '10000000-0000-4000-8000-000000000001';
    const O2 = '10000000-0000-4000-8000-000000000002';
    const O3 = '10000000-0000-4000-8000-000000000003';
    const O4 = '10000000-0000-4000-8000-000000000004';
    const O5 = '10000000-0000-4000-8000-000000000005';
    const ABSENT = { state: 'absent', at: null, profile: null, promptTokens: null, cachedTokens: null, summary: null };
    const ABSENT_SURFACES = { chat: ABSENT, helper: ABSENT, script_builder: ABSENT, ai_agents: ABSENT, office_chat: ABSENT };

    it('connection DTO: baseUrl + managedBy, never key material, and no inference geography (D7)', async () => {
      h.platformGeo = 'us';
      h.connections = [
        conn({ id: C, kind: 'anthropic_byok' }),
        conn({ id: G, kind: 'openai_compatible', baseUrl: URL_, providerConfig: { managedBy: 'env' }, keyLast4: null }),
      ];
      setOfferings([gw(O1, null)]);
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      const g = s.connections.find((c) => c.id === G)!;
      expect(g).toMatchObject({
        kind: 'openai_compatible', baseUrl: URL_, managedBy: 'env', funding: 'partner_key',
        inferenceGeo: null, effectiveInferenceGeo: null, inferenceGeoSource: 'provider_default', supportedInferenceGeos: [],
      });
      expect(JSON.stringify(g)).not.toMatch(/cipher|"fp"|keyFingerprint|apiKeyEncrypted|providerConfig/);
      // Anthropic-dialect and platform connections expose no base URL and are never env-managed here.
      expect(s.connections.find((c) => c.id === C)).toMatchObject({ baseUrl: null, managedBy: null, effectiveInferenceGeo: 'us' });
      expect(s.connections[0]).toMatchObject({ kind: 'platform', baseUrl: null, managedBy: null });
    });

    it('an Anthropic-dialect connection is never env-managed, even with a stray managedBy in provider_config', async () => {
      h.connections = [conn({ id: C, kind: 'catalog', providerConfig: { managedBy: 'env', envReleasedAt: '2026-10-01T00:00:00.000Z' } })];
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(s.connections.find((c) => c.id === C)).toMatchObject({ managedBy: null, envReleased: false });
    });

    it('a released env connection stays managedBy env (read-only) and is flagged envReleased (the partner may disconnect it)', async () => {
      h.connections = [
        conn({ id: G, kind: 'openai_compatible', baseUrl: URL_, providerConfig: { managedBy: 'env', envReleasedAt: '2026-10-01T00:00:00.000Z' } }),
        conn({ id: C, kind: 'openai_compatible', baseUrl: URL_, providerConfig: { managedBy: 'env' } }),
      ];
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(s.connections.find((c) => c.id === G)).toMatchObject({ managedBy: 'env', envReleased: true });
      expect(s.connections.find((c) => c.id === C)).toMatchObject({ managedBy: 'env', envReleased: false });
      expect(s.connections[0]).toMatchObject({ kind: 'platform', envReleased: false });
    });

    it('a user-created gateway connection is not managedBy env', async () => {
      h.connections = [conn({ id: G, kind: 'openai_compatible', baseUrl: URL_ })];
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(s.connections.find((c) => c.id === G)!.managedBy).toBeNull();
    });

    it('offering DTO carries the verification state against the CURRENT endpoint fingerprint; non-gateway offerings carry null', async () => {
      h.connections = [conn({ id: C, kind: 'anthropic_byok' }), conn({ id: G, kind: 'openai_compatible', baseUrl: URL_ })];
      h.platformModels = [pm({ id: 'pm-1' })];
      setOfferings([
        gw(O1, record({})),
        gw(O2, record({ endpointFingerprint: fp('https://old.example.com/v1') })),
        gw(O3, record({ passed: false, toolUse: false, summary: 'tool_call: no tool call returned' })),
        gw(O4, null),
        gw(O5, record({ extra: 1 })),
        offering({ id: A }),
        offering({ id: B, source: 'discovered', connectionId: C, platformModelId: null }),
      ]);
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      const v = (id: string | null) => s.offerings.find((o) => o.id === id)!.verification;
      expect(v(O1)).toEqual({ state: 'verified', at: '2026-10-01T00:00:00.000Z', harnessVersion: FIDELITY_HARNESS_VERSION, summary: null, surfaces: ABSENT_SURFACES });
      expect(v(O2)).toMatchObject({ state: 'stale', at: '2026-10-01T00:00:00.000Z' });
      expect(v(O3)).toMatchObject({ state: 'failed', summary: 'tool_call: no tool call returned' });
      expect(v(O4)).toEqual({ state: 'unverified', at: null, harnessVersion: null, summary: null, surfaces: ABSENT_SURFACES });
      // #12177: a record that is present but fails the schema is told apart from "never verified".
      expect(v(O5)).toEqual({ state: 'invalid', at: null, harnessVersion: null, summary: null, surfaces: ABSENT_SURFACES });
      expect(v(A)).toBeNull();
      expect(v(B)).toBeNull();
      expect(v(null)).toBeNull(); // synthesized platform row
      // The raw tree / record never reaches the DTO.
      expect(JSON.stringify(s.offerings)).not.toContain('breeze_verification');
      expect(JSON.stringify(s.offerings)).not.toContain(fp(URL_));
    });

    it('#11397 per-surface readiness: passed / failed / inconclusive / stale / absent, judged against the current endpoint and profile', async () => {
      h.connections = [conn({ id: G, kind: 'openai_compatible', baseUrl: URL_ })];
      const minimal = { toolProfile: 'minimal' as const, toolAllowlist: null, effectiveWindow: null, transport: 'gateway' as const };
      const entry = (surface: 'chat' | 'helper' | 'script_builder' | 'ai_agents', o: Record<string, unknown> = {}) => ({
        state: 'passed', profileKey: readinessProfileKey(minimal, surface), exposureFingerprint: '0123456789abcdef', profile: 'minimal',
        endpointFingerprint: fp(URL_), version: SURFACE_TURN_VERSION, at: '2026-11-12T01:00:00.000Z',
        promptTokens: 3100, cachedTokens: 200, summary: null, ...o,
      });
      setOfferings([{
        ...gw(O1, {
          ...record({}),
          [SURFACE_READINESS_KEY]: {
            chat: entry('chat'),
            helper: entry('helper', { state: 'failed', summary: 'answered without calling a tool' }),
            script_builder: entry('script_builder', { state: 'inconclusive', summary: 'the endpoint failed: HTTP 503' }),
            ai_agents: entry('ai_agents', { endpointFingerprint: fp('https://old.example.com/v1') }),
          },
        }),
        toolProfile: 'minimal',
      }]);
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      const surfaces = s.offerings.find((o) => o.id === O1)!.verification!.surfaces;
      expect(surfaces.chat).toEqual({ state: 'passed', at: '2026-11-12T01:00:00.000Z', profile: 'minimal', promptTokens: 3100, cachedTokens: 200, summary: null });
      expect(surfaces.helper).toMatchObject({ state: 'failed', summary: 'answered without calling a tool' });
      expect(surfaces.script_builder).toMatchObject({ state: 'inconclusive' });
      expect(surfaces.ai_agents).toMatchObject({ state: 'stale', at: '2026-11-12T01:00:00.000Z' });
      expect(surfaces.office_chat).toEqual(ABSENT);
      // Switching the profile makes every entry stale (none describes the exposure the surfaces now use).
      setOfferings([{ ...gw(O1, { ...record({}), [SURFACE_READINESS_KEY]: { chat: entry('chat') } }), toolProfile: 'standard' }]);
      const after = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(after.offerings.find((o) => o.id === O1)!.verification!.surfaces.chat.state).toBe('stale');
      expect(JSON.stringify(after.offerings)).not.toContain(SURFACE_READINESS_KEY);
      expect(JSON.stringify(after.offerings)).not.toContain('profileKey');
    });

    it('#11396 offering DTO carries the context window facts for gateway offerings; non-gateway offerings carry null', async () => {
      const at = new Date(Date.now() - 12 * 60_000);
      const stale = new Date(Date.now() - 2 * 3_600_000);
      h.connections = [conn({ id: C, kind: 'anthropic_byok' }), conn({ id: G, kind: 'openai_compatible', baseUrl: URL_, configVersion: 5 })];
      setOfferings([
        { ...gw(O1, record({})), contextWindowDiscovered: 262_144, contextWindowObserved: 8_192, contextWindowObservedAt: at, contextWindowObservedConfigVersion: 5 },
        { ...gw(O2, record({})), contextWindowDiscovered: 131_072, contextWindowObserved: 8_192, contextWindowObservedAt: stale, contextWindowObservedConfigVersion: 5 },
        { ...gw(O3, record({})), contextWindowOverride: 16_384, contextWindowDiscovered: 131_072 },
        gw(O4, null),
        // #11393: nothing listed, observed two hours ago: kept as a floor.
        { ...gw(O5, record({})), contextWindowObserved: 8_192, contextWindowObservedAt: stale, contextWindowObservedConfigVersion: 5 },
        { ...offering({ id: B, source: 'discovered', connectionId: C, platformModelId: null }), contextWindowOverride: 16_384 },
      ]);
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      const w = (id: string) => s.offerings.find((o) => o.id === id)!.contextWindow;
      expect(w(O1)).toEqual({
        effective: 8_192, source: 'observed', override: null, discovered: 262_144,
        observed: { value: 8_192, at: at.toISOString(), applies: true },
      });
      // A stale observation that a listed window replaced is still shown (a hint), but no longer constrains.
      expect(w(O2)).toEqual({
        effective: 131_072, source: 'discovered', override: null, discovered: 131_072,
        observed: { value: 8_192, at: stale.toISOString(), applies: false },
      });
      // #11393: with nothing listed, a stale observation stays as a floor.
      expect(w(O5)).toEqual({
        effective: 8_192, source: 'observed', override: null, discovered: null,
        observed: { value: 8_192, at: stale.toISOString(), applies: true },
      });
      expect(w(O3)).toMatchObject({ effective: 16_384, source: 'override', override: 16_384, discovered: 131_072, observed: null });
      expect(w(O4)).toEqual({ effective: null, source: 'unknown', override: null, discovered: null, observed: null });
      expect(w(B)).toBeNull();
    });

    it('#11398 clearing the override restores the discovered window in the DTO', async () => {
      h.connections = [conn({ id: G, kind: 'openai_compatible', baseUrl: URL_, configVersion: 5 })];
      setOfferings([{ ...gw(O3, record({})), contextWindowOverride: 16_384, contextWindowDiscovered: 131_072 }]);
      const before = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(before.offerings.find((o) => o.id === O3)!.contextWindow).toMatchObject({ effective: 16_384, source: 'override' });
      setOfferings([{ ...gw(O3, record({})), contextWindowOverride: null, contextWindowDiscovered: 131_072 }]);
      const after = await buildPartnerModelsSnapshot(P, CATALOG);
      expect(after.offerings.find((o) => o.id === O3)!.contextWindow).toMatchObject({ effective: 131_072, source: 'discovered', override: null });
    });

    it('#11398 offering DTO carries the tool profile and what each surface resolves to, and why', async () => {
      h.connections = [conn({ id: C, kind: 'anthropic_byok' }), conn({ id: G, kind: 'openai_compatible', baseUrl: URL_, configVersion: 5 })];
      h.platformModels = [pm({ id: 'pm-1' })];
      setOfferings([
        { ...gw(O1, record({})), toolProfile: 'auto', contextWindowDiscovered: 8_192 },
        { ...gw(O2, record({})), toolProfile: 'custom', toolAllowlist: { domains: [], tools: ['search_logs', 'retired_tool'] } },
        gw(O4, null),
        { ...offering({ id: B, source: 'discovered', connectionId: C, platformModelId: null }), toolProfile: 'standard' },
      ]);
      const s = await buildPartnerModelsSnapshot(P, CATALOG);
      const tp = (id: string | null) => s.offerings.find((o) => o.id === id)!.toolProfile;
      const surface = (id: string, name: string) => tp(id).surfaces.find((x) => x.surface === name);
      // auto + an 8,192 discovered window: chat minimal; the script builder minimal lacks execute_script_on_device.
      expect(tp(O1)).toMatchObject({ profile: 'auto', allowlist: null, windowOverrideSupported: true, droppedCustomNames: [] });
      expect(surface(O1, 'chat')).toEqual({ surface: 'chat', resolved: 'minimal', reason: 'auto_window', autoProfile: 'minimal', missingRequired: [] });
      expect(surface(O1, 'script_builder')).toMatchObject({ resolved: 'minimal', missingRequired: ['execute_script_on_device'] });
      expect(surface(O1, 'ai_agents')).toMatchObject({ resolved: 'minimal', missingRequired: ['execute_command', 'run_script'] });
      expect(surface(O1, 'office_chat')).toMatchObject({ resolved: 'full', reason: 'auto_unmeasured' });
      // custom: explicit everywhere; a name no surface declares any more is reported.
      expect(tp(O2)).toMatchObject({ profile: 'custom', droppedCustomNames: ['retired_tool'] });
      expect(surface(O2, 'helper')).toMatchObject({ resolved: 'custom', reason: 'explicit' });
      // unknown window: auto stays full.
      expect(surface(O4, 'chat')).toMatchObject({ resolved: 'full', reason: 'auto_unknown_window' });
      // An Anthropic-key model: the profile applies, an override cannot.
      expect(tp(B)).toMatchObject({ profile: 'standard', windowOverrideSupported: false });
      expect(surface(B, 'chat')).toMatchObject({ resolved: 'standard', reason: 'explicit' });
      // A platform model the partner has not added yet is auto / full everywhere.
      const synth = s.offerings.find((o) => o.id === null)!.toolProfile;
      expect(synth.profile).toBe('auto');
      expect(synth.surfaces.every((x) => x.resolved === 'full')).toBe(true);
    });
  });

  it('includes the catalog only when the catalog flag is on', async () => {
    h.providers = [{ entryId: 'e1', slug: 's', name: 'Prov', dataNote: null, verifiedModels: ['m1', 'constructor'], modelMap: { m1: 'x' } }];
    expect((await buildPartnerModelsSnapshot(P, CATALOG)).catalog).toEqual([]);
    h.catalogEnabled = true;
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(s.catalogEnabled).toBe(true);
    expect(s.catalog).toEqual([{ entryId: 'e1', slug: 's', name: 'Prov', dataNote: null, models: ['m1'] }]);
  });
});

describe('W09 role rows and fallback lists in the views', () => {
  it('lists one defaults entry per (surface, role), ai_agents with its three stages', async () => {
    const snap = await buildPartnerModelsSnapshot(P, CATALOG);
    expect(snap.defaults.filter((d) => d.surface === 'ai_agents').map((d) => d.role)).toEqual(['default', 'triage', 'analysis', 'remediation']);
    expect(snap.defaults.find((d) => d.surface === 'chat')).toMatchObject({ role: 'default' });
  });

  it('a role entry carries its own row (with the fallback list) and counts only that role\'s org overrides', async () => {
    h.partnerRows = [
      assignment({ surface: 'ai_agents', orgId: null, defaultOfferingId: A, allowUserChoice: true }),
      assignment({ surface: 'ai_agents', role: 'triage', orgId: null, defaultOfferingId: B, allowUserChoice: true, fallbackOfferingIds: [A], fallbackMayCrossFunding: false }),
    ];
    h.allRows = [{ surface: 'ai_agents', role: 'triage', orgId: 'o1', defaultOfferingId: null }, { surface: 'ai_agents', role: 'default', orgId: 'o2', defaultOfferingId: null }];
    const s = await buildPartnerModelsSnapshot(P, CATALOG);
    const triage = s.defaults.find((d) => d.surface === 'ai_agents' && d.role === 'triage')!;
    expect(triage.partner).toMatchObject({ role: 'triage', defaultOfferingId: B, fallbackOfferingIds: [A], fallbackMayCrossFunding: false });
    expect(triage.orgOverrideCount).toBe(1);
    expect(s.defaults.find((d) => d.surface === 'ai_agents' && d.role === 'analysis')!.partner).toBeNull();
    expect(s.defaults.find((d) => d.surface === 'ai_agents' && d.role === 'default')!.partner).toMatchObject({ fallbackOfferingIds: null, fallbackMayCrossFunding: null });
  });

  it('the org view merges a role exactly as the resolver does (D2)', async () => {
    h.partnerRows = [
      { surface: 'ai_agents', role: 'default', orgId: null, defaultOfferingId: A, permittedOfferingIds: null, allowUserChoice: true, options: null, fallbackOfferingIds: null, fallbackMayCrossFunding: null, updatedAt: new Date() },
      { surface: 'ai_agents', role: 'triage', orgId: null, defaultOfferingId: B, permittedOfferingIds: null, allowUserChoice: true, options: null, fallbackOfferingIds: [A], fallbackMayCrossFunding: false, updatedAt: new Date() },
    ];
    h.orgRows = [{ surface: 'ai_agents', role: 'default', orgId: ORG, defaultOfferingId: A, permittedOfferingIds: null, allowUserChoice: null, options: null, fallbackOfferingIds: null, fallbackMayCrossFunding: null, updatedAt: new Date() }];
    const view = await buildOrgModelDefaults({ partnerId: P, orgId: ORG, canEdit: true, canEditReviewer: true });
    const triage = view.surfaces.find((s) => s.surface === 'ai_agents' && s.role === 'triage')!;
    expect(triage.effective).toMatchObject({ defaultOfferingId: B, defaultSource: 'partner', fallbackOfferingIds: [A], fallbackMayCrossFunding: false });
    expect(triage.inherited).toMatchObject({ defaultOfferingId: B, fallbackOfferingIds: [A], fallbackMayCrossFunding: false });
    expect(triage.org).toBeNull();     // no org row for (ai_agents, triage) itself
    expect(view.surfaces.filter((s) => s.surface === 'ai_agents').map((s) => s.role)).toEqual(['default', 'triage', 'analysis', 'remediation']);
  });

  it('an org\'s empty fallback list shows as "no backups", not the partner list (Codex 8)', async () => {
    h.partnerRows = [assignment({ surface: 'chat', orgId: null, defaultOfferingId: A, allowUserChoice: true, fallbackOfferingIds: [B], fallbackMayCrossFunding: true })];
    h.orgRows = [assignment({ surface: 'chat', orgId: ORG, fallbackOfferingIds: [], fallbackMayCrossFunding: false })];
    const view = await buildOrgModelDefaults({ partnerId: P, orgId: ORG, canEdit: true, canEditReviewer: true });
    const chat = view.surfaces.find((s) => s.surface === 'chat')!;
    expect(chat.inherited).toMatchObject({ fallbackOfferingIds: [B], fallbackMayCrossFunding: true });
    expect(chat.org).toMatchObject({ fallbackOfferingIds: [], fallbackMayCrossFunding: false });
    expect(chat.effective).toMatchObject({ fallbackOfferingIds: [], fallbackMayCrossFunding: false });
  });
});

describe('buildCatalogSummary', () => {
  it('offers verified ∩ mapped models only (Object.hasOwn)', async () => {
    h.providers = [{ entryId: 'e1', slug: 's', name: 'Prov', dataNote: 'n', verifiedModels: ['m1', 'm2', 'constructor'], modelMap: { m1: 'x' } }];
    expect(await buildCatalogSummary()).toEqual([{ entryId: 'e1', slug: 's', name: 'Prov', dataNote: 'n', models: ['m1'] }]);
  });
});

describe('buildOrgModelDefaults', () => {
  it('shows the inherited (partner) value, the org value and the merged effective value', async () => {
    h.partnerRows = [assignment({ surface: 'chat', orgId: null, defaultOfferingId: A, permittedOfferingIds: null, allowUserChoice: true, options: { effort: 'high' } })];
    h.orgRows = [assignment({ surface: 'chat', orgId: ORG, defaultOfferingId: null, permittedOfferingIds: null, allowUserChoice: false, options: null })];
    const d = await buildOrgModelDefaults({ partnerId: P, orgId: ORG, canEdit: true, canEditReviewer: false });
    const chat = d.surfaces.find((s) => s.surface === 'chat')!;
    expect(chat.inherited).toMatchObject({ defaultOfferingId: A, allowUserChoice: true, options: { effort: 'high' } });
    expect(chat.org).toMatchObject({ allowUserChoice: false });
    expect(chat.effective).toMatchObject({ defaultOfferingId: A, defaultSource: 'partner', allowUserChoice: false });
    expect(d.canEditReviewer).toBe(false);
  });

  it('lists only enabled offerings as choices', async () => {
    setOfferings([offering({ id: A, enabled: true }), offering({ id: B, enabled: false })]);
    const d = await buildOrgModelDefaults({ partnerId: P, orgId: ORG, canEdit: true, canEditReviewer: true });
    expect(d.offerings.map((o) => o.id)).toEqual([A]);
  });

  it('never offers a disconnected connection’s offering (W03 disables them all on disconnect)', async () => {
    setOfferings([offering({ id: A, enabled: true }), offering({ id: B, source: 'discovered', connectionId: C, platformModelId: null, enabled: false })]);
    const d = await buildOrgModelDefaults({ partnerId: P, orgId: ORG, canEdit: true, canEditReviewer: true });
    expect(d.offerings.map((o) => o.id)).toEqual([A]);
  });
});
