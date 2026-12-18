/**
 * W06 Task 12 (#7604): verifyConnectionOffering is the ONLY writer of a
 * gateway verification record, and that record is what grants tool calling.
 * The harness is mocked (its own suite covers the stages); the loopback model
 * gateway and the CONNECT proxy are real, so grant binding and revocation are
 * observed on the wire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FidelityCheckInput, FidelityCheckResult, FidelityTransport } from '../llm/providerFidelityHarness';

const UPSTREAM_KEY = 'sk-upstream-777777777777';

const h = vi.hoisted(() => ({
  harness: null as unknown as FidelityCheckResult,
  harnessImpl: null as null | ((input: FidelityCheckInput, transport: FidelityTransport) => Promise<FidelityCheckResult>),
  harnessArgs: null as null | [FidelityCheckInput, FidelityTransport],
  writes: [] as Array<Record<string, unknown>>,
  writeOutcome: 'written' as 'written' | 'superseded' | 'connection_changed',
  captured: [] as unknown[],
  offering: null as Record<string, unknown> | null,
  conn: null as Record<string, unknown> | null,
  credential: { secret: 'sk-upstream-777777777777' } as { secret: string | null } | null,
  platformCaps: null as unknown,
  /** When set, the REAL loadGatewayCredential runs against this key row. */
  material: null as Record<string, unknown> | null,
  /** #11397: the tool surfaces the offering is assigned to (listOfferingToolSurfaces). */
  surfaces: [] as string[],
  surfacesThrow: null as Error | null,
}));

vi.mock('../../db', async (orig) => ({
  ...(await orig<typeof import('../../db')>()),
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
}));
vi.mock('../llm/providerFidelityHarness', async (orig) => ({
  ...(await orig<typeof import('../llm/providerFidelityHarness')>()),
  runFidelityCheck: async (input: FidelityCheckInput, transport: FidelityTransport) => {
    h.harnessArgs = [input, transport];
    return h.harnessImpl ? h.harnessImpl(input, transport) : h.harness;
  },
}));
vi.mock('./offerings', async (orig) => ({ ...(await orig<typeof import('./offerings')>()), getOffering: async () => h.offering }));
vi.mock('./connections', async (orig) => ({
  ...(await orig<typeof import('./connections')>()),
  getConnection: async () => h.conn,
  getConnectionKeyMaterial: async () => h.material,
}));
vi.mock('./gatewayCandidate', async (orig) => {
  const real = await orig<typeof import('./gatewayCandidate')>();
  return {
    ...real,
    loadGatewayCredential: async (conn: Parameters<typeof real.loadGatewayCredential>[0]) => {
      if (h.material) return real.loadGatewayCredential(conn);
      return h.credential ? { ...h.credential } : null;
    },
  };
});
vi.mock('./platformModels', async (orig) => ({
  ...(await orig<typeof import('./platformModels')>()),
  getPlatformModelById: async () => ({ capabilities: h.platformCaps }),
}));
vi.mock('../sentry', () => ({ captureException: (e: unknown) => { h.captured.push(e); } }));
vi.mock('./offeringVerificationStore', () => ({
  writeOfferingVerification: async (input: Record<string, unknown>) => {
    h.writes.push(input);
    return h.writeOutcome;
  },
  listOfferingToolSurfaces: async () => {
    if (h.surfacesThrow) throw h.surfacesThrow;
    return [...h.surfaces];
  },
}));

import { getLlmEgressProxy } from '../llm/llmEgressProxy';
import { closeModelGateway, getModelGateway } from './gateway';
import { endpointFingerprint, verifiedGatewayCapabilities } from './gatewayCapabilities';
import { SURFACE_TURN_DEADLINE_MS, verifyConnectionOffering } from './offeringVerification';
import { readinessProfileKey } from './surfaceReadiness';

const BASE_URL = 'https://llm.example.com/v1';
const FINGERPRINT = endpointFingerprint({ kind: 'openai_compatible', baseUrl: BASE_URL, providerConfig: null });

const PASS: FidelityCheckResult = {
  passed: true,
  steps: [{ name: 'direct_tool_use', ok: true }, { name: 'direct_tool_result', ok: true }, { name: 'sdk_subprocess', ok: true }],
  probes: [{ name: 'direct_adaptive_effort', ok: false, detail: 'skipped: not applicable to this connection kind' }],
  verifiedCapabilities: { adaptiveEffort: false },
  harnessVersion: '1',
};

const written = () => h.writes.at(-1)!;
const writtenCaps = () => written().capabilities as Record<string, unknown>;

beforeEach(async () => {
  h.harness = PASS;
  h.harnessImpl = null;
  h.harnessArgs = null;
  h.writes = [];
  h.writeOutcome = 'written';
  h.captured = [];
  h.offering = { id: 'o1', partnerId: 'p1', connectionId: 'c1', modelId: 'qwen', source: 'discovered', platformModelId: null, enabled: false };
  h.conn = { id: 'c1', partnerId: 'p1', kind: 'openai_compatible', baseUrl: BASE_URL, providerConfig: null, configVersion: 2, status: 'active' };
  h.credential = { secret: UPSTREAM_KEY };
  h.platformCaps = null;
  h.material = null;
  h.surfaces = [];
  h.surfacesThrow = null;
  await getModelGateway();
});
afterEach(async () => {
  await closeModelGateway();
  await (await getLlmEgressProxy()).close();
  vi.restoreAllMocks();
});

describe('verifyConnectionOffering', () => {
  it('an endpoint+key change between the connection read and the key read: refused, the harness never runs, nothing written', async () => {
    h.material = {
      id: 'c1', partnerId: 'p1', status: 'active', kind: 'openai_compatible',
      baseUrl: 'https://attacker.example.net/v1', configVersion: 3, apiKeyEncrypted: null,
    };
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).rejects.toMatchObject({ code: 'not_eligible', status: 409 });
    expect(h.harnessArgs).toBeNull();
    expect(h.writes).toEqual([]);
  });

  it('a key row from the same routing snapshot is used (keyless control for the race test above)', async () => {
    h.material = { id: 'c1', partnerId: 'p1', status: 'active', kind: 'openai_compatible', baseUrl: BASE_URL, configVersion: 2, apiKeyEncrypted: null };
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('verified');
  });

  it('passes → stores a verified tree bound to the endpoint fingerprint, tools supported', async () => {
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('verified');
    expect(writtenCaps()).toMatchObject({
      tool_use: { supported: true },
      breeze_verification: { passed: true, toolUse: true, adaptiveEffort: false, endpointFingerprint: FINGERPRINT, harnessVersion: '1', summary: null },
    });
    // The resolver's read of what was written: verified, tools on, no thinking.
    const read = verifiedGatewayCapabilities(writtenCaps(), FINGERPRINT);
    expect(read.state).toBe('verified');
    expect(read.capabilities.supportsTools).toBe(true);
  });

  it('hands the store the connection version and fingerprint it verified, scoped to partner/connection/model', async () => {
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(written()).toMatchObject({
      partnerId: 'p1', offeringId: 'o1', connectionId: 'c1', modelId: 'qwen',
      configVersion: 2, endpointFingerprint: FINGERPRINT, startedAt: expect.any(Date),
    });
  });

  it('the basic-stage grant carries the operator context-window override (#12455)', async () => {
    h.offering = { ...h.offering!, contextWindowOverride: 32_768 };
    const gw = await getModelGateway();
    const grantSpy = vi.spyOn(gw, 'grant');
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    const first = grantSpy.mock.calls[0]![0];
    expect(first.purpose).toBe('verification');
    expect(first.knownWindows).toEqual(new Map([['qwen', { window: 32_768, source: 'override' }]]));
  });

  it('the basic-stage grant carries no knownWindows when no window is known (#12455)', async () => {
    const gw = await getModelGateway();
    const grantSpy = vi.spyOn(gw, 'grant');
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(grantSpy.mock.calls[0]![0]).not.toHaveProperty('knownWindows');
  });

  it('drives the harness through a loopback gateway grant with the placeholder key', async () => {
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    const [input, transport] = h.harnessArgs!;
    expect(input.apiKey).toBe('breeze-gateway');
    expect(input.providerModel).toBe('qwen');
    expect(input.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/g\/[A-Za-z0-9_-]{43}$/);
    expect(transport.childEnv.ANTHROPIC_BASE_URL).toBe(input.baseUrl);
    expect(transport.childEnv.ANTHROPIC_API_KEY).toBe('breeze-gateway');
    expect(transport.childEnv.HTTPS_PROXY).toMatch(/^http:\/\/breeze:[^@]+@127\.0\.0\.1:\d+$/);
    expect(transport.probeAdaptiveEffort).toBe(false);
    expect(JSON.stringify(transport.childEnv)).not.toContain(UPSTREAM_KEY);
    expect(JSON.stringify(transport.childEnv)).not.toContain('llm.example.com');
  });

  it('grants bind exactly the offering wire model and are revoked when the run ends', async () => {
    let listedByChildGrant: unknown = null;
    let listedByClient: unknown = null;
    let refusedOtherModel = 0;
    h.harnessImpl = async (input, transport) => {
      listedByChildGrant = await (await fetch(`${input.baseUrl}/v1/models`)).json();
      listedByClient = await transport.client.models.list();
      refusedOtherModel = (await fetch(`${input.baseUrl}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-other', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }),
      })).status;
      return PASS;
    };
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect((listedByChildGrant as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual(['qwen']);
    expect((listedByClient as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual(['qwen']);
    expect(refusedOtherModel).toBe(403);
    // Revoked: the child grant URL is dead after the run.
    const [input] = h.harnessArgs!;
    expect((await fetch(`${input.baseUrl}/v1/models`)).status).toBe(401);
  });

  it('revokes the grants even when the harness throws', async () => {
    h.harnessImpl = async () => { throw new Error('programmer error'); };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    const [input] = h.harnessArgs!;
    expect((await fetch(`${input.baseUrl}/v1/models`)).status).toBe(401);
  });

  it('a harness that throws: captured once, and a failed record with a fixed summary is stored (tools off)', async () => {
    h.harnessImpl = async (input) => { throw new Error(`exploded near ${input.baseUrl} with ${UPSTREAM_KEY}`); };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('failed');
    expect(h.writes).toHaveLength(1);
    const read = verifiedGatewayCapabilities(writtenCaps(), FINGERPRINT);
    expect(read.state).toBe('failed');
    expect(read.record).toMatchObject({ passed: false, toolUse: false, adaptiveEffort: false, summary: 'Verification could not run; try again.' });
    expect(h.captured).toHaveLength(1);
    // Neither the stored record nor the captured error carries the key or a grant token.
    const [input] = h.harnessArgs!;
    const token = input.baseUrl.split('/g/')[1]!;
    const everything = JSON.stringify([h.writes, (h.captured[0] as Error).message]);
    expect(everything).not.toContain(UPSTREAM_KEY);
    expect(everything).not.toContain(token);
  });

  it('gateway / proxy setup that throws: captured, failed record stored, nothing dispatched', async () => {
    vi.spyOn(await getLlmEgressProxy(), 'grant').mockImplementation(() => { throw new Error('proxy could not start'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('failed');
    expect(h.harnessArgs).toBeNull();
    expect(h.captured).toHaveLength(1);
    expect(verifiedGatewayCapabilities(writtenCaps(), FINGERPRINT).record?.summary).toBe('Verification could not run; try again.');
  });

  it('a could-not-run record still respects the superseded checks (the store decides)', async () => {
    h.harnessImpl = async () => { throw new Error('boom'); };
    h.writeOutcome = 'superseded';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).state).toBe('superseded');
  });

  it('connectionChanged is set only when the store reports the connection changed under the run', async () => {
    h.writeOutcome = 'connection_changed';
    expect(await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).toMatchObject({ state: 'superseded', connectionChanged: true });
    h.writeOutcome = 'superseded';
    expect(await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).toMatchObject({ state: 'superseded', connectionChanged: false });
    h.writeOutcome = 'written';
    expect(await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).toMatchObject({ state: 'verified', connectionChanged: false });
  });

  it('fails → state failed, tools off, scrubbed summary that keeps a long upstream reason (#14453); the resolver reads it as failed (no tools)', async () => {
    h.harness = { ...PASS, passed: false, steps: [{ name: 'direct_tool_use', ok: false, detail: `no tool_use block ${'x'.repeat(500)} ACTIONABLE_TAIL` }] };
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('failed');
    const caps = writtenCaps();
    expect(caps.tool_use).toEqual({ supported: false });
    const summary = (caps.breeze_verification as { summary: string }).summary;
    expect(summary.startsWith('direct_tool_use: no tool_use block')).toBe(true);
    expect(summary).toContain('ACTIONABLE_TAIL');
    expect(summary.length).toBeGreaterThan(300);
    expect(summary.length).toBeLessThanOrEqual(2500);
    const read = verifiedGatewayCapabilities(caps, FINGERPRINT);
    expect(read.state).toBe('failed');
    expect(read.capabilities.supportsTools).toBe(false);
  });

  it('detail never contains the key (stored summary, logs, error text, grant tokens)', async () => {
    const logged: unknown[][] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    }
    let childToken = '';
    let proxyToken = '';
    h.harnessImpl = async (input, transport) => {
      childToken = input.baseUrl.split('/g/')[1]!;
      proxyToken = decodeURIComponent(new URL(transport.childEnv.HTTPS_PROXY!).password);
      return {
        ...PASS,
        passed: false,
        steps: [{
          name: 'direct_tool_use',
          ok: false,
          // A hostile endpoint echoing the key in several encodings, plus the grant URLs.
          detail: `upstream said ${UPSTREAM_KEY} / ${encodeURIComponent(UPSTREAM_KEY)} / `
            + `${Buffer.from(UPSTREAM_KEY).toString('base64')} via ${input.baseUrl} ${transport.childEnv.HTTPS_PROXY}`,
        }],
      };
    };
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    const stored = JSON.stringify(h.writes);
    const returned = JSON.stringify(r);
    for (const text of [stored, returned, JSON.stringify(logged)]) {
      expect(text).not.toContain(UPSTREAM_KEY);
      expect(text).not.toContain(UPSTREAM_KEY.slice(-12));
      expect(text).not.toContain(Buffer.from(UPSTREAM_KEY).toString('base64'));
      expect(text).not.toContain(childToken);
      expect(text).not.toContain(proxyToken);
    }
    expect((r.record.summary ?? '').length).toBeLessThanOrEqual(2500);

    // Error text: a harness that throws with the key in its message (captured, not thrown).
    h.harnessImpl = async () => { throw new Error(`boom ${UPSTREAM_KEY}`); };
    const after = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(after.state).toBe('failed');
    const error = h.captured.at(-1);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(UPSTREAM_KEY);
    expect(String((error as Error).stack)).not.toContain(UPSTREAM_KEY);
    expect(JSON.stringify([logged, h.writes, after])).not.toContain(UPSTREAM_KEY);
  });

  it('superseded (the connection changed while verifying) → nothing claimed, state superseded', async () => {
    h.writeOutcome = 'superseded';
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('superseded');
  });

  it('a keyless (local) endpoint verifies with no secret', async () => {
    h.credential = { secret: null };
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(r.state).toBe('verified');
  });

  it('refuses a missing or foreign offering (404), before any grant or harness run', async () => {
    h.offering = null;
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).rejects.toMatchObject({ status: 404, code: 'not_found' });
    h.offering = { id: 'o1', partnerId: 'other', connectionId: 'c1', modelId: 'qwen', source: 'discovered', platformModelId: null };
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(h.harnessArgs).toBeNull();
    expect(h.writes).toHaveLength(0);
  });

  it('refuses a platform offering and a non-gateway connection kind (409 not_gateway)', async () => {
    h.offering = { id: 'o1', partnerId: 'p1', connectionId: null, modelId: null, source: 'platform', platformModelId: 'pm1' };
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).rejects.toMatchObject({ status: 409, code: 'not_gateway' });
    h.offering = { id: 'o1', partnerId: 'p1', connectionId: 'c1', modelId: 'claude-x', source: 'discovered', platformModelId: null };
    for (const kind of ['anthropic_byok', 'catalog']) {
      h.conn = { ...h.conn!, kind };
      await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).rejects.toMatchObject({ status: 409, code: 'not_gateway' });
    }
    expect(h.harnessArgs).toBeNull();
    expect(h.writes).toHaveLength(0);
  });

  it('refuses a connection of another partner (404)', async () => {
    h.conn = { ...h.conn!, partnerId: 'other' };
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' })).rejects.toMatchObject({ status: 404 });
    expect(h.harnessArgs).toBeNull();
  });

  it('refuses a disconnected connection, and one whose credential is unusable (409 connection_unavailable)', async () => {
    h.conn = { ...h.conn!, status: 'disconnected' };
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }))
      .rejects.toMatchObject({ status: 409, code: 'not_eligible', details: { reason: 'connection_unavailable' } });
    h.conn = { ...h.conn!, status: 'active' };
    h.credential = null;
    await expect(verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }))
      .rejects.toMatchObject({ status: 409, code: 'not_eligible', details: { reason: 'connection_unavailable' } });
    expect(h.harnessArgs).toBeNull();
    expect(h.writes).toHaveLength(0);
  });

  it('never changes enabled (writes capabilities only)', async () => {
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    expect(Object.keys(written())).not.toContain('enabled');
    expect(Object.keys(writtenCaps())).not.toContain('enabled');
  });

  it('a linked platform row never lends thinking to an openai_compatible offering', async () => {
    h.offering = { ...h.offering!, platformModelId: 'pm1' };
    h.platformCaps = { thinking: { types: { adaptive: { supported: true } } }, effort: { supported: true, low: { supported: true } } };
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' });
    const read = verifiedGatewayCapabilities(writtenCaps(), FINGERPRINT);
    expect(read.capabilities.thinkingMode).toBe('none');
    expect(read.capabilities.effortLevels).toEqual([]);
  });
});

describe('verifyConnectionOffering — surface_turn (#11397)', () => {
  type Plan = import('../llm/surfaceTurnHarness').SurfaceTurnPlan;
  type Input = import('../llm/surfaceTurnHarness').SurfaceTurnInput;
  type Result = import('../llm/surfaceTurnHarness').SurfaceTurnResult;
  type PlanResult = import('../llm/surfaceTurnStubs').SurfaceTurnPlanResult;

  const fakePlan = (surface: string, over: Partial<Plan> = {}): Plan => ({
    surface: surface as Plan['surface'], profile: 'minimal', fingerprint: 'feedfacecafebeef', compactSchemas: true,
    systemPrompt: 'p', mcpServerName: 'breeze', tools: [], allowedTools: [], targetTool: 'query_devices',
    validate: () => ({ success: true }), ...over,
  });
  const result = (over: Partial<Result> = {}): Result => ({
    outcome: 'passed', passed: true, detail: 'called query_devices and read its result', promptTokens: 3100, cachedTokens: 0,
    calledTool: 'query_devices', zodValid: true, sentinelSeen: true, ...over,
  });

  function deps(opts: {
    plan?: (surface: string, facts: unknown) => PlanResult;
    run?: (input: Input) => Promise<Result>;
  } = {}) {
    const planned: string[] = [];
    const ran: Input[] = [];
    return {
      planned, ran,
      deps: {
        surfaceTurn: {
          plan: async (surface: string, facts: unknown) => {
            planned.push(surface);
            return opts.plan ? opts.plan(surface, facts) : { kind: 'planned' as const, plan: fakePlan(surface) };
          },
          run: async (input: Input) => { ran.push(input); return opts.run ? opts.run(input) : result(); },
        },
      } as never,
    };
  }
  const readinessWritten = () => written().surfaceReadiness as Record<string, Record<string, unknown>> | undefined;

  it('runs once per assigned tool surface, chat first, after the basic stages pass', async () => {
    h.surfaces = ['ai_agents', 'helper', 'chat'];
    const d = deps();
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(d.planned).toEqual(['chat', 'helper', 'ai_agents']);
    expect(d.ran.map((i) => i.plan.surface)).toEqual(['chat', 'helper', 'ai_agents']);
    expect(Object.keys(readinessWritten()!)).toEqual(['chat', 'helper', 'ai_agents']);
    expect(r.surfaceTurns.map((t) => [t.surface, t.state])).toEqual([['chat', 'passed'], ['helper', 'passed'], ['ai_agents', 'passed']]);
  });

  it('no surface turn when the basic stages fail, or when no tool surface is assigned', async () => {
    h.surfaces = ['chat'];
    h.harness = { ...PASS, passed: false, steps: [{ name: 'direct_tool_use', ok: false, detail: 'no tool_use' }] };
    const failed = deps();
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, failed.deps);
    expect(failed.planned).toEqual([]);
    expect(readinessWritten()).toEqual({});

    h.harness = PASS;
    h.surfaces = [];
    const none = deps();
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, none.deps);
    expect(none.planned).toEqual([]);
  });

  it('a surface with a CURRENT failed entry is re-run even when no longer assigned, so a re-verify can clear it', async () => {
    h.surfaces = ['helper'];
    const failedChat = {
      state: 'failed', profileKey: 'full', exposureFingerprint: 'full', profile: 'full', endpointFingerprint: FINGERPRINT,
      version: '1', at: '2026-11-12T00:00:00.000Z', promptTokens: null, cachedTokens: null, summary: 'answered without calling a tool',
    };
    const staleAgents = { ...failedChat, endpointFingerprint: 'f'.repeat(64) };
    h.offering = { ...h.offering!, capabilities: { breeze_surface_readiness: { chat: failedChat, ai_agents: staleAgents } } };
    const d = deps();
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(d.planned).toEqual(['chat', 'helper']);
    expect(readinessWritten()!.chat).toMatchObject({ state: 'passed' });
  });

  it('Office and non-tool surfaces are never run', async () => {
    h.surfaces = ['office_chat', 'catalog_enrichment', 'chat'];
    const d = deps();
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(d.planned).toEqual(['chat']);
  });

  it('each turn runs on its own org-less verification grant bound to the offering model, compacted per the exposure, revoked after', async () => {
    h.surfaces = ['chat', 'helper'];
    const gw = await getModelGateway();
    const grantSpy = vi.spyOn(gw, 'grant');
    const live: Array<{ models: unknown; other: number }> = [];
    const bases: string[] = [];
    let previousTurnGrantStatus: number | null = null;
    const d = deps({
      plan: (surface) => ({ kind: 'planned', plan: fakePlan(surface, { compactSchemas: surface === 'chat' }) }),
      run: async (input) => {
        const base = input.childEnv.ANTHROPIC_BASE_URL!;
        // The previous turn's grant is already dead when the next turn starts.
        if (bases.length > 0) previousTurnGrantStatus = (await fetch(`${bases.at(-1)}/v1/models`)).status;
        bases.push(base);
        live.push({
          models: await (await fetch(`${base}/v1/models`)).json(),
          other: (await fetch(`${base}/v1/messages`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-other', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }),
          })).status,
        });
        return result();
      },
    });
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    const surfaceGrants = grantSpy.mock.calls.map((c) => c[0]).filter((g) => g.aiSessionId !== null);
    expect(surfaceGrants).toHaveLength(2);
    for (const g of surfaceGrants) expect(g).toMatchObject({ orgId: null, purpose: 'verification', wireModels: ['qwen'] });
    expect(surfaceGrants.map((g) => g.compactSchemas)).toEqual([true, false]);
    expect(surfaceGrants.every((g) => !g.observers || g.observers.size === 0)).toBe(true);
    expect(live).toHaveLength(2);
    expect(bases[0]).not.toBe(bases[1]);
    expect(previousTurnGrantStatus).toBe(401);
    for (const l of live) {
      expect((l.models as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual(['qwen']);
      expect(l.other).toBe(403);
    }
    // Revoked: every surface grant URL is dead after the run.
    for (const input of d.ran) expect((await fetch(`${input.childEnv.ANTHROPIC_BASE_URL}/v1/models`)).status).toBe(401);
  });

  it('writes each entry bound to the endpoint, stage version and profile key, with tokens and a scrubbed summary', async () => {
    h.surfaces = ['chat'];
    h.offering = { ...h.offering!, toolProfile: 'minimal' };
    const d = deps({ run: async () => result({ outcome: 'failed', passed: false, detail: `echoed ${UPSTREAM_KEY} instead of calling a tool` }) });
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(r.state).toBe('verified'); // the basic record is unchanged by a failed surface turn
    const chat = readinessWritten()!.chat!;
    expect(chat).toMatchObject({
      state: 'failed', profile: 'minimal', exposureFingerprint: 'feedfacecafebeef', endpointFingerprint: FINGERPRINT,
      version: '1', promptTokens: 3100, cachedTokens: 0,
      profileKey: readinessProfileKey({ toolProfile: 'minimal', toolAllowlist: null, effectiveWindow: null, transport: 'gateway' }, 'chat'),
    });
    expect(chat.summary).not.toContain(UPSTREAM_KEY);
    expect(String(chat.summary).length).toBeLessThanOrEqual(200);
    // The store is handed the same verified basic tree as before.
    expect(writtenCaps()).toMatchObject({ tool_use: { supported: true }, breeze_verification: { passed: true } });
  });

  it('the turn is planned with the offering facts (its profile and effective window)', async () => {
    h.surfaces = ['chat'];
    h.offering = { ...h.offering!, toolProfile: 'auto', contextWindowOverride: 32_768 };
    let factsSeen: unknown = null;
    const d = deps({ plan: (surface, facts) => { factsSeen = facts; return { kind: 'planned', plan: fakePlan(surface) }; } });
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(factsSeen).toEqual({ toolProfile: 'auto', toolAllowlist: null, effectiveWindow: 32_768, transport: 'gateway' });
    expect(d.ran[0]!.deadlineMs).toBeGreaterThan(0);
  });

  it('a surface the profile refuses up front is not run and not recorded', async () => {
    h.surfaces = ['chat', 'script_builder'];
    const d = deps({
      plan: (surface) => (surface === 'script_builder'
        ? { kind: 'refused', reason: 'tool_profile_underpowered', message: 'underpowered' }
        : { kind: 'planned', plan: fakePlan(surface) }),
    });
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(d.ran.map((i) => i.plan.surface)).toEqual(['chat']);
    expect(Object.keys(readinessWritten()!)).toEqual(['chat']);
    expect(r.surfaceTurns).toContainEqual({ surface: 'script_builder', state: 'refused', summary: 'underpowered' });
  });

  it('a throwing turn or plan records inconclusive (so a re-verify clears an old failure) and never fails the verification', async () => {
    h.surfaces = ['chat', 'helper', 'script_builder'];
    const d = deps({
      plan: (surface) => { if (surface === 'script_builder') throw new Error('planner bug'); return { kind: 'planned', plan: fakePlan(surface) }; },
      run: async (input) => { if (input.plan.surface === 'chat') throw new Error(`boom ${UPSTREAM_KEY}`); return result(); },
    });
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(r.state).toBe('verified');
    const stored = readinessWritten()!;
    expect(Object.keys(stored)).toEqual(['chat', 'helper', 'script_builder']);
    expect(stored.chat).toMatchObject({ state: 'inconclusive', summary: 'Breeze could not run this check; try again.' });
    expect(stored.script_builder).toMatchObject({ state: 'inconclusive', exposureFingerprint: 'unknown' });
    expect(JSON.stringify(stored)).not.toContain(UPSTREAM_KEY);
    expect(JSON.stringify(h.captured.map(String))).not.toContain(UPSTREAM_KEY);
    expect(r.surfaceTurns.map((t) => t.state)).toEqual(['inconclusive', 'passed', 'inconclusive']);
  });

  it('every turn gets the full deadline (no budget squeeze turns a slow endpoint into an inconclusive overwrite)', async () => {
    h.surfaces = ['chat', 'helper', 'script_builder', 'ai_agents'];
    const d = deps();
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(d.ran.map((i) => i.deadlineMs)).toEqual([SURFACE_TURN_DEADLINE_MS, SURFACE_TURN_DEADLINE_MS, SURFACE_TURN_DEADLINE_MS, SURFACE_TURN_DEADLINE_MS]);
  });

  it('a malformed stored allow-list or window field never makes the basic run "could not run"', async () => {
    h.surfaces = ['chat'];
    h.offering = { ...h.offering!, contextWindowObservedAt: 'not-a-date', contextWindowObserved: 9000, contextWindowObservedConfigVersion: 2 };
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, deps().deps);
    expect(r.state).toBe('verified');
  });

  it('the turn reads its own gateway note (the grant session key is the note key)', async () => {
    h.surfaces = ['chat'];
    const d = deps({
      run: async (input) => {
        const base = input.childEnv.ANTHROPIC_BASE_URL!;
        // An upstream that cannot be reached notes an uncoded failure under the grant's session.
        await fetch(`${base}/v1/messages`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'qwen', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }),
        }).catch(() => undefined);
        const note = input.gatewayFailure?.();
        return result(note ? { outcome: 'inconclusive', passed: false, detail: `note: ${note.message}` } : { outcome: 'failed', passed: false, detail: 'no note' });
      },
    });
    await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(readinessWritten()!.chat).toMatchObject({ state: 'inconclusive' });
  });

  it('a failed assignment listing skips the surface stage; the basic record is still written', async () => {
    h.surfacesThrow = new Error('db down');
    const d = deps();
    const r = await verifyConnectionOffering({ offeringId: 'o1', partnerId: 'p1' }, d.deps);
    expect(r.state).toBe('verified');
    expect(d.planned).toEqual([]);
    expect(h.writes).toHaveLength(1);
  });
});
