/**
 * Feature maturity registry, AI tool half: every AI tool owned by a hidden feature is withdrawn
 * from every surface a model or an MCP client can reach, and is refused when called, until the
 * operator lists the feature in BREEZE_PREVIEW_FEATURES.
 *
 * What is checked, with every env-gated tool builder on and BREEZE_PREVIEW_FEATURES unset:
 *
 *   - Outward: every tool name that exists anywhere (the registry plus the chat/agent SDK server
 *     declarations, built with every hidden feature previewed so nothing is filtered) and matches
 *     an enforced feature's `aiToolPattern` is claimed by that feature's `aiTools` or listed in
 *     its `aiToolExceptions`. A new circuits tool cannot ship unowned, and so ungated.
 *   - Stale: every manifest `aiTools` name is a registered tool.
 *   - Gated on every path, for each enforced feature's tools: the chat surface, the SDK MCP
 *     server declarations, the agent tool picker, Breeze's MCP tools/list (full and progressive,
 *     over the route and via buildToolsListEntries), search_tools, direct executeTool (refused as
 *     an unknown tool before its handler) and MCP tools/call (-32602 Unknown tool). In the fixture
 *     block, also the served agent tool catalog DTO (tools, unreachableTools, kind presets) and
 *     the policy-decidable keys, across a preview flip (the catalog memo re-keys).
 *   - Prompt: the static system prompt built from the chat surface, in both index modes, names
 *     none of the feature's `promptPhrases`.
 *   - Preview: with every hidden feature listed, each owned tool is back on every surface it
 *     reaches when nothing owns it.
 *
 * The enforced features own no tools today, so the real-manifest assertions above are vacuous
 * for now. The fixture block at the bottom maps a real, always-declared core tool to
 * `asset_circuits` through `_setAiToolFeatureIndexForTest` and runs the same gated and preview
 * assertions over it. Keep that block permanently: it is what proves each surface's gate is
 * wired, whatever the manifests happen to own.
 *
 * MCP harness borrowed from mcpServer.metaTools.test.ts (routes/__tests__/mcpServerToolList.testHarness):
 * the real registry (`realRegistry`), with the database, auth, audit and ledger stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, createSdkMcpServer: vi.fn((options: unknown) => options) };
});
vi.mock('../config/env', async (orig) => (await import('../routes/__tests__/mcpServerToolList.testHarness')).envMock(orig as never));
vi.mock('../middleware/apiKeyAuth', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).apiKeyAuthMock());
vi.mock('../middleware/bearerTokenAuth', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).bearerMock());
vi.mock('../db', async (orig) => (await import('../routes/__tests__/mcpServerToolList.testHarness')).dbMock(orig as never));
vi.mock('./permissions', async (orig) => (await import('../routes/__tests__/mcpServerToolList.testHarness')).permissionsMock(orig as never));
vi.mock('./aiTools', async (orig) => (await import('../routes/__tests__/mcpServerToolList.testHarness')).aiToolsMock(orig as never));
vi.mock('./aiGuardrails', async (orig) => (await import('../routes/__tests__/mcpServerToolList.testHarness')).guardrailsMock(orig as never));
vi.mock('./auditEvents', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).auditMock());
vi.mock('./toolSources/resolver', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).resolverMock());
vi.mock('./flows/mcpFlowTools', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).flowToolsMock());
vi.mock('../routes/mcpExecutionOrg', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).executionOrgMock());
vi.mock('./redis', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).redisMock());
vi.mock('./mcpToolExecutionLedger', async () => (await import('../routes/__tests__/mcpServerToolList.testHarness')).ledgerMock());
vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../modules/mcpInvites', () => ({ initMcpBootstrap: () => ({ unauthTools: [], authTools: [] }) }));

import { HIDDEN_FEATURE_KEYS } from '@breeze/shared';
import { HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import { buildToolsListEntries, mcpServerRoutes, presentProgressiveList } from '../routes/mcpServer';
import { createMcpHarness, harnessState, resetHarnessState, UNRESTRICTED_KEY } from '../routes/__tests__/mcpServerToolList.testHarness';
import { _setAiToolFeatureIndexForTest } from './aiToolEnvGates';
import { createBreezeMcpServer, listChatSurfaceToolNames } from './aiAgentSdkTools';
import { buildAgentToolCatalog, listAgentReachableTools, resetAgentToolCatalogMemo } from './aiAgents/agentToolCatalog';
import { listPolicyDecidableKeyEntries } from './actionIntents/policyDecidable';
import { aiTools, executeTool, getAllRegisteredToolNamesIncludingHidden } from './aiTools';
import { composeStaticSystemPrompt } from './aiToolIndex';
import { NO_MCP_CLIENT_EXTENSIONS } from './mcpClientExtensions';
import type { AuthContext } from '../middleware/auth';

/**
 * Every env-gated tool builder on (copied from aiAgentSdkTools.registryParity.contract.test.ts),
 * except BREEZE_PREVIEW_FEATURES, which this suite sets per case.
 */
const ALL_FLAGS_ON: Readonly<Record<string, string>> = {
  M365_ENABLED: 'true',
  GOOGLE_WORKSPACE_ENABLED: 'true',
  BREEZE_AI_SCRIPT_AUTHORING_ENABLED: 'true',
  FLOWS_ENABLED: 'true',
  DELEGANT_BASE_URL: 'https://delegant.example.com',
  IS_HOSTED: 'true',
  BREEZE_AI_AGENTS_ENABLED: 'true',
  BREEZE_WISP_ENABLED: 'true',
};
const PREVIEW_ALL = HIDDEN_FEATURE_KEYS.join(',');
const MANIFESTS: readonly HiddenFeatureOwnership[] = Object.values(HIDDEN_FEATURE_OWNERSHIP);
const ENFORCED = MANIFESTS.filter((m) => m.enforced);

/** An organizations read: core, tier 1, alwaysLoad, declared on every chat surface and agent-reachable. */
const REAL_TOOL = 'list_organizations';

const mcp = createMcpHarness(mcpServerRoutes, harnessState.writeAuditEvent);
const PROGRESSIVE = { headers: { 'Mcp-Tool-List': 'progressive' } };
const MCP_SCOPES = ['ai:read', 'ai:write', 'ai:execute'];
const execAuth = { scope: 'system', user: { id: 'u1' }, orgId: null, partnerId: null } as unknown as AuthContext;
const listAuth = {
  scope: 'organization', orgId: 'org-1', partnerId: 'partner-1', user: { id: 'user-1' }, principal: { kind: 'api_key', id: 'k' },
} as unknown as AuthContext;

// ---------------------------------------------------------------------------
// Surfaces
// ---------------------------------------------------------------------------

function sdkMcpDeclaredNames(): string[] {
  const server = createBreezeMcpServer((() => {
    throw new Error('handlers must not run in this test');
  }) as never) as unknown as { tools: Array<{ name: string }> };
  return server.tools.map((t) => t.name);
}

type ListResponse = { body: { result: { tools: Array<{ name: string }> } } };
const listedNames = (res: unknown) => (res as ListResponse).body.result.tools.map((t) => t.name);

async function catalogEntries() {
  const { entries } = await buildToolsListEntries({
    scopes: MCP_SCOPES, auth: listAuth, apiKey: UNRESTRICTED_KEY as never, clientExtensions: NO_MCP_CLIENT_EXTENSIONS,
  });
  return entries;
}

/** Each surface's names, read once (search_tools is queried per tool, with the tool's own name). */
async function surfaces(tools: readonly string[]): Promise<Record<string, Set<string>>> {
  const entries = await catalogEntries();
  const searched = new Set<string>();
  for (const name of tools) {
    const res = await mcp.legacy('tools/call', { name: 'search_tools', arguments: { query: name, limit: 20 } });
    const rows = (res.body.result.structuredContent.tools as Array<{ name: string }>).map((t) => t.name);
    if (rows.includes(name)) searched.add(name);
  }
  // MCP tools/call that reach dispatch. Compared with the unowned baseline rather than required:
  // an approval-gated tool is refused over MCP before dispatch whether or not a feature owns it.
  const dispatched = new Set<string>();
  for (const name of tools) {
    harnessState.executeTool.mockClear();
    await mcp.legacy('tools/call', { name, arguments: {} });
    if (harnessState.executeTool.mock.calls.some(([called]) => called === name)) dispatched.add(name);
  }
  harnessState.executeTool.mockClear();
  // Direct executeTool with an empty input whose handler runs (a tool with required input stops at
  // validation, owned or not; compared with the unowned baseline like dispatch above).
  const executed = new Set<string>();
  for (const name of tools) {
    const tool = aiTools.get(name);
    if (!tool) continue;
    const handler = vi.spyOn(tool, 'handler').mockResolvedValue(JSON.stringify({ ok: true }) as never);
    harnessState.realExecute = true;
    try {
      await executeTool(name, {}, execAuth).catch(() => undefined);
      if (handler.mock.calls.length > 0) executed.add(name);
    } finally {
      harnessState.realExecute = false;
      handler.mockRestore();
    }
  }
  return {
    'chat surface (listChatSurfaceToolNames)': new Set(listChatSurfaceToolNames()),
    'SDK MCP server declarations (createBreezeMcpServer)': new Set(sdkMcpDeclaredNames()),
    'agent tool picker (listAgentReachableTools)': new Set(listAgentReachableTools()),
    'MCP tools/list, full': new Set(listedNames(await mcp.legacy('tools/list'))),
    'MCP tools/list, progressive': new Set(listedNames(await mcp.legacy('tools/list', undefined, PROGRESSIVE))),
    'buildToolsListEntries, full': new Set(entries.map((e) => e.name)),
    'buildToolsListEntries, progressive': new Set(presentProgressiveList(entries).map((e) => e.name)),
    'MCP search_tools (own name)': searched,
    'MCP tools/call (reaches executeTool)': dispatched,
    'executeTool (handler runs)': executed,
  };
}

const owned = (names: readonly string[], surface: Set<string>) => names.filter((n) => surface.has(n));

async function expectGatedEverywhere(tools: readonly string[]): Promise<void> {
  for (const [label, names] of Object.entries(await surfaces(tools))) {
    expect(owned(tools, names), `${label} still offers a hidden feature's tool`).toEqual([]);
  }
  for (const name of tools) {
    const tool = aiTools.get(name);
    const handler = tool ? vi.spyOn(tool, 'handler') : undefined;
    harnessState.realExecute = true;
    try {
      await expect(executeTool(name, {}, execAuth), `executeTool(${name})`).rejects.toThrow(`Unknown tool: ${name}`);
      expect(handler?.mock.calls.length ?? 0, `${name} handler ran`).toBe(0);
    } finally {
      harnessState.realExecute = false;
      handler?.mockRestore();
    }
    const call = await mcp.legacy('tools/call', { name, arguments: {} });
    expect(call.body.error, `MCP tools/call ${name}`).toEqual({ code: -32602, message: `Unknown tool: ${name}` });
    expect(harnessState.executeTool, `MCP tools/call ${name} reached executeTool`).not.toHaveBeenCalled();
  }
}

/** Previewed, each tool is on exactly the surfaces it reaches when no feature owns it. */
async function expectBackEverywhere(tools: readonly string[], baseline: Record<string, Set<string>>): Promise<void> {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', PREVIEW_ALL);
  for (const [label, names] of Object.entries(await surfaces(tools))) {
    expect(owned(tools, names), `${label} (previewed)`).toEqual(owned(tools, baseline[label]!));
  }
  for (const name of tools) {
    harnessState.executeTool.mockClear();
    const call = await mcp.legacy('tools/call', { name, arguments: {} });
    expect(JSON.stringify(call.body), `MCP tools/call ${name} (previewed)`).not.toContain(`Unknown tool: ${name}`);
    // Reached dispatch exactly when it does with nothing owning it (the surface comparison above
    // checks the same; repeated here so the failure names the tool).
    if (baseline['MCP tools/call (reaches executeTool)']!.has(name)) {
      expect(harnessState.executeTool, `MCP tools/call ${name} (previewed) reached executeTool`).toHaveBeenCalledWith(name, expect.anything());
    }
    const tool = aiTools.get(name);
    // Only where an empty input reaches the handler with nothing owning the tool.
    if (!tool || !baseline['executeTool (handler runs)']!.has(name)) continue;
    const handler = vi.spyOn(tool, 'handler').mockResolvedValue(JSON.stringify({ ok: true }) as never);
    harnessState.realExecute = true;
    try {
      // The handler actually ran: an error other than `Unknown tool` thrown before it is a failure too.
      await expect(executeTool(name, {}, execAuth), `executeTool(${name}) (previewed)`).resolves.toBeDefined();
      expect(handler, `${name} handler ran (previewed)`).toHaveBeenCalledTimes(1);
    } finally {
      harnessState.realExecute = false;
      handler.mockRestore();
    }
  }
}

/** Surfaces with nothing owned (empty index), the reference for the preview check. */
async function unownedBaseline(tools: readonly string[]): Promise<Record<string, Set<string>>> {
  _setAiToolFeatureIndexForTest(new Map());
  try {
    return await surfaces(tools);
  } finally {
    _setAiToolFeatureIndexForTest(null);
  }
}

/** Pure outward check: names matching a manifest's pattern that it neither owns nor excepts. */
function unclaimedByPattern(names: Iterable<string>, manifests: readonly HiddenFeatureOwnership[]): string[] {
  const all = [...new Set(names)];
  return manifests.flatMap((m) => {
    const pattern = m.aiToolPattern;
    if (!pattern) return [];
    const claimed = new Set([...m.aiTools, ...Object.keys(m.aiToolExceptions ?? {})]);
    return all.filter((n) => pattern.test(n) && !claimed.has(n)).map((n) => `${m.key}: ${n}`);
  }).sort();
}

function everyToolName(): Set<string> {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', PREVIEW_ALL);
  try {
    return new Set([...getAllRegisteredToolNamesIncludingHidden(), ...sdkMcpDeclaredNames()]);
  } finally {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
  }
}

beforeEach(() => {
  resetHarnessState();
  harnessState.realRegistry = true;
  process.env.MCP_STATELESS_ENABLED = 'true';
  for (const [k, v] of Object.entries(ALL_FLAGS_ON)) vi.stubEnv(k, v);
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
});

afterEach(() => {
  _setAiToolFeatureIndexForTest(null);
  vi.unstubAllEnvs();
  delete process.env.MCP_STATELESS_ENABLED;
});

// ---------------------------------------------------------------------------
// Real manifests
// ---------------------------------------------------------------------------

describe('ownership manifests ↔ the tool registry', () => {
  it('outward: every tool name matching an enforced feature\'s aiToolPattern is owned or excepted', () => {
    const names = everyToolName();
    expect(names.size).toBeGreaterThan(300);
    expect(
      unclaimedByPattern(names, ENFORCED),
      'Add the tool to the feature\'s aiTools (it is then hidden with the feature) or to aiToolExceptions with a reason.',
    ).toEqual([]);
  });

  it('the outward check bites: a fixture manifest whose pattern matches real tools reports them', () => {
    const fixture: HiddenFeatureOwnership = {
      ...HIDDEN_FEATURE_OWNERSHIP.asset_circuits,
      aiTools: ['list_organizations'],
      aiToolPattern: /(^|_)organizations?(_|$)/,
      aiToolExceptions: { manage_organizations: 'fixture exception' },
    };
    const names = everyToolName();
    // Owned and excepted names are not reported...
    expect(unclaimedByPattern(names, [fixture])).toEqual([]);
    // ...and dropping the exception reports the unclaimed tool.
    expect(unclaimedByPattern(names, [{ ...fixture, aiToolExceptions: {} }])).toEqual(['asset_circuits: manage_organizations']);
  });

  it('stale: every manifest aiTools name is registered, every exception names a real tool', () => {
    const registered = new Set(getAllRegisteredToolNamesIncludingHidden());
    const names = everyToolName();
    expect(MANIFESTS.flatMap((m) => m.aiTools.filter((t) => !registered.has(t)).map((t) => `${m.key}: ${t}`))).toEqual([]);
    expect(MANIFESTS.flatMap((m) => Object.keys(m.aiToolExceptions ?? {}).filter((t) => !names.has(t)).map((t) => `${m.key}: ${t}`))).toEqual([]);
  });
});

describe('enforced features\' tools (real manifests)', () => {
  const tools = ENFORCED.flatMap((m) => m.aiTools);

  it('are gated on every path', async () => {
    await expectGatedEverywhere(tools);
  }, 120_000);

  it.each(['lazy', 'full'] as const)('the %s-mode static system prompt names none of their promptPhrases', (mode) => {
    const prompt = composeStaticSystemPrompt(listChatSurfaceToolNames(), mode).toLowerCase();
    expect(prompt.length).toBeGreaterThan(1000);
    const found = ENFORCED.flatMap((m) => m.promptPhrases.filter((p) => prompt.includes(p.toLowerCase())).map((p) => `${m.key}: ${p}`));
    expect(found).toEqual([]);
  });

  it('come back on every surface when every hidden feature is previewed', async () => {
    const all = MANIFESTS.flatMap((m) => m.aiTools);
    const baseline = await unownedBaseline(all);
    await expectBackEverywhere(all, baseline);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Fixture index. PERMANENT: the enforced features own no tools today, so this block is what
// keeps the assertions above from being vacuous. Do not delete it when a feature gains tools.
// ---------------------------------------------------------------------------

describe(`fixture: ${REAL_TOOL} owned by asset_circuits (keeps the path checks non-vacuous)`, () => {
  const tools = [REAL_TOOL];

  it('baseline: with nothing owned, the tool is on every surface', async () => {
    const baseline = await unownedBaseline(tools);
    for (const [label, names] of Object.entries(baseline)) expect(names.has(REAL_TOOL), label).toBe(true);
  }, 120_000);

  it('hidden: gated on every path', async () => {
    _setAiToolFeatureIndexForTest(new Map([[REAL_TOOL, 'asset_circuits']]));
    await expectGatedEverywhere(tools);
  }, 120_000);

  it('served DTOs: the agent tool catalog and the policy-decidable keys drop hidden tools; preview brings them back (memo re-keys)', () => {
    // A second fixture tool for the catalog presets and the policy-decidable keys
    // (manage_services:restart is in the triage, patch and helpdesk presets and POLICY_DECIDABLE_TIER3),
    // and an unreachable registered tool for `unreachableTools`.
    const PRESET_TOOL = 'manage_services';
    const toolOf = (entry: string) => entry.split(':')[0]!;
    const served = () => {
      const dto = buildAgentToolCatalog();
      return {
        tools: new Set(dto.tools.map((t) => t.name)),
        unreachable: new Set(dto.unreachableTools),
        presets: new Set(Object.values(dto.presets).flat().map(toolOf)),
        policyKeys: new Set(listPolicyDecidableKeyEntries().map((e) => e.toolName)),
      };
    };
    resetAgentToolCatalogMemo();
    // Baseline with nothing owned: the real manifests own tools too, and the fixture index below
    // replaces them, so they must not differ between `before` and the previewed read.
    _setAiToolFeatureIndexForTest(new Map());
    const before = served();
    const UNREACHABLE = [...before.unreachable][0]!;
    expect(UNREACHABLE).toBeDefined();
    expect(before.tools.has(REAL_TOOL) && before.tools.has(PRESET_TOOL)).toBe(true);
    expect(before.presets.has(PRESET_TOOL)).toBe(true);
    expect(before.policyKeys.has(PRESET_TOOL)).toBe(true);

    _setAiToolFeatureIndexForTest(new Map([REAL_TOOL, PRESET_TOOL, UNREACHABLE].map((n) => [n, 'asset_circuits'] as const)));
    const hiddenNames = [REAL_TOOL, PRESET_TOOL, UNREACHABLE];
    const expectHidden = (label: string) => {
      const s = served();
      expect(hiddenNames.filter((n) => s.tools.has(n)), `${label}: tools[].name`).toEqual([]);
      expect(hiddenNames.filter((n) => s.unreachable.has(n)), `${label}: unreachableTools`).toEqual([]);
      expect(hiddenNames.filter((n) => s.presets.has(n)), `${label}: presets`).toEqual([]);
      expect(hiddenNames.filter((n) => s.policyKeys.has(n)), `${label}: policy-decidable keys`).toEqual([]);
    };
    expectHidden('hidden');

    // Flip only BREEZE_PREVIEW_FEATURES (no index swap): the memoized catalog must follow.
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const previewed = served();
    expect(previewed.tools).toEqual(before.tools);
    expect(previewed.unreachable).toEqual(before.unreachable);
    expect(previewed.presets).toEqual(before.presets);
    expect(previewed.policyKeys).toEqual(before.policyKeys);

    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expectHidden('hidden again');
  });

  it('previewed: back on every surface', async () => {
    const baseline = await unownedBaseline(tools);
    _setAiToolFeatureIndexForTest(new Map([[REAL_TOOL, 'asset_circuits']]));
    await expectBackEverywhere(tools, baseline);
    for (const [label, names] of Object.entries(baseline)) expect(names.has(REAL_TOOL), label).toBe(true);
  }, 120_000);
});
