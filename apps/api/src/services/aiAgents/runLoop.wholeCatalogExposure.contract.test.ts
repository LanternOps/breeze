/**
 * Agent tool grants W1 (#13236, T1.5) — NO vi.mock. What a `full` run of an
 * agent granted the WHOLE catalog, operation by operation, registers and
 * advertises, against the real modules:
 *
 *  - registration: the exact set `createBreezeMcpServer` is handed;
 *  - the gateway's per-request tool limit, through the real request
 *    translation, with the most flow tools a run can resolve;
 *  - what each model tool profile keeps of it;
 *  - whether the advertised prefix, with the most flow tools, stays within
 *    10% of the `ai_agents` `full` pin (the pin is measured without flows).
 *
 * A tool wave that pushes a whole-catalog run past the gateway's tool limit,
 * or more than 10% past the `ai_agents` `full` prefix pin, goes red here.
 */
import { describe, expect, it } from 'vitest';
import '../aiTools'; // populates the registry
import { chatToolDomain, createBreezeMcpServer, listChatSurfaceToolNames } from '../aiAgentSdkTools';
import type { AuthContext } from '../../middleware/auth';
import { GATEWAY_MAX_TOOLS } from '../aiModels/gateway/limits';
import { translateMessagesRequest } from '../aiModels/gateway/openai/translateRequest';
import { CURATED_PROFILES, PROFILE_PREFIX_TOKENS } from '../aiModels/toolProfiles';
import type { ToolProfileFacts } from '../aiModels/toolExposure';
import type { FlowToolDescriptor } from '../flows/flowTools';
import { buildFlowSdkTools } from '../flows/sdkFlowTools';
import { FLOW_TOOL_PREFIX, MAX_AGENT_FLOW_TOOLS, isFlowToolName } from '../flows/toolNames';
import { advertisedPrefixTokens, advertisedRequest, type AdvertisedRequest } from '../llm/toolCapture/advertisedPrefix';
import { advertisedTool } from '../llm/toolCapture/advertisedSchema';
import { CAPTURE_SURFACES, agentCaptureSurface, wholeCatalogAgentAllowlist } from '../llm/toolCapture/surfaces';
import { buildAgentToolCatalog } from './agentToolCatalog';
import { AgentRunBlockedError } from './modelBlocked';
import { outcomeToolsForRun } from './outcomeTools';
import { declaredFullRunToolExposure, resolveRunToolExposure } from './runLoop';
import { applyRunToolProfile } from './runToolProfile';

const noAuth = (): AuthContext => {
  throw new Error('contract test must not invoke tool handlers');
};

const catalog = buildAgentToolCatalog();
/** Every mutating operation key, in catalog order: what the picker writes when every capability is ticked. */
const ALL = catalog.tools.flatMap((tool) => tool.operations.filter((op) => !op.readOnly).map((op) => op.key));

/** The most flow tools one run resolves, as the real flow SDK tools, at the flow description limit. */
const flowNames = Array.from({ length: MAX_AGENT_FLOW_TOOLS }, (_, i) =>
  `${FLOW_TOOL_PREFIX}f${'a'.repeat(44)}${String(i).padStart(3, '0')}`);
const flowDescriptors = flowNames.map((name, i) => ({
  name,
  flowId: `flow-${i}`,
  flowName: `Flow ${i}`,
  publicationId: `pub-${i}`,
  publicationSeq: 1,
  owner: { orgId: 'org-1', partnerId: 'partner-1' },
  partnerWide: false,
  tier: 1,
  revision: `flowpub:pub-${i}`,
  definition: {
    name,
    description: `Flow ${i} `.padEnd(300, 'd'),
    input_schema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'The device the flow runs against.' },
        reason: { type: 'string', description: 'Why the flow is being run.' },
      },
      required: ['deviceId'],
    },
  },
  validate: () => ({ ok: true, input: {} }),
})) as unknown as FlowToolDescriptor[];
const flowSdkTools = buildFlowSdkTools(flowDescriptors, async () => { throw new Error('never started'); });

/** The whole-catalog `full` agent surface (the full-agent prompt, the whole-catalog allowlist). */
const wholeCatalogSurface = agentCaptureSurface('agent-full-remediation', 'full', ALL,
  'whole-catalog grant (#13236 W1, runLoop.wholeCatalogExposure.contract.test.ts)');

/** The advertised request for the whole-catalog surface with the run's flow tools added, as runLoop registers them on the breeze server. */
function wholeCatalogRequest(profile: 'minimal' | 'standard' | 'full'): AdvertisedRequest {
  const request = advertisedRequest(wholeCatalogSurface, profile);
  return { ...request, tools: [...request.tools, ...flowSdkTools.map((tool) => advertisedTool('breeze', tool))] };
}

function translate(request: Pick<AdvertisedRequest, 'system' | 'tools' | 'exposure'>) {
  return translateMessagesRequest({
    model: 'measure', max_tokens: 1, system: request.system,
    messages: [{ role: 'user', content: 'x' }],
    tools: request.tools,
  }, 'measure', { compactSchemas: request.exposure.compactSchemas });
}

describe('whole-catalog full-run exposure (#13236 W1, T1.5)', () => {
  it('the flow fixture is the most flow tools a run resolves, all real flow tool names', () => {
    expect(flowSdkTools.map((tool) => tool.name)).toEqual(flowNames);
    expect(flowNames.every(isFlowToolName)).toBe(true);
    expect(new Set(flowNames).size).toBe(MAX_AGENT_FLOW_TOOLS);
  });

  it('the pinned whole-catalog capture surface is this grant (plan decision 5, 2026-12-04-agent-tool-grants.md: it is an ai_agents prefix variant)', () => {
    expect(wholeCatalogAgentAllowlist()).toEqual(ALL);
    const pinned = CAPTURE_SURFACES['agent-full-whole-catalog'];
    expect(pinned.agentProfile).toBe('full');
    expect(pinned.allowedTools).toEqual(wholeCatalogSurface.allowedTools);
    expect([...pinned.onlyTools!].sort()).toEqual([...wholeCatalogSurface.onlyTools!].sort());
  });

  it('registers exactly the read-only floor plus every declared catalog tool', () => {
    const floor = declaredFullRunToolExposure([]);
    const declared = new Set(listChatSurfaceToolNames());
    const expected = [...new Set([...floor, ...catalog.tools.map((tool) => tool.name).filter((name) => declared.has(name))])].sort();
    const registered = declaredFullRunToolExposure(ALL);
    expect([...registered].sort()).toEqual(expected);
    // Granting must change something: a strict superset of the floor.
    expect(registered.length).toBeGreaterThan(floor.length);
    expect(floor.every((name) => registered.includes(name))).toBe(true);
    expect(() => createBreezeMcpServer(noAuth, undefined, undefined, undefined, [], { onlyTools: new Set(registered) }))
      .not.toThrow();
  });

  it('stays within the gateway tool limit with the most flow tools a run resolves', () => {
    const registered = declaredFullRunToolExposure(ALL).length + MAX_AGENT_FLOW_TOOLS + outcomeToolsForRun({ profile: 'full' }).length;
    console.info(`[wholeCatalogExposure] whole-catalog full run registers ${registered} tools (limit ${GATEWAY_MAX_TOOLS})`);
    expect(registered).toBeLessThanOrEqual(GATEWAY_MAX_TOOLS);

    const request = wholeCatalogRequest('full');
    console.info(`[wholeCatalogExposure] whole-catalog full advertised request carries ${request.tools.length} tools`);
    expect(() => translate(request)).not.toThrow();
  });

  it('control: the same request padded to one past the gateway tool limit is refused', () => {
    const request = wholeCatalogRequest('full');
    const padding = Array.from({ length: GATEWAY_MAX_TOOLS + 1 - request.tools.length }, (_, i) => ({
      name: `mcp__breeze__padding_${i}`, description: 'padding', input_schema: { type: 'object', properties: {} },
    }));
    const padded = { ...request, tools: [...request.tools, ...padding] };
    expect(padded.tools).toHaveLength(GATEWAY_MAX_TOOLS + 1);
    expect(() => translate(padded)).toThrow(/Too many tools/);
  });

  describe('tool profiles on a full run with the whole-catalog grant and the most flow tools', () => {
    const run = { profile: 'full' as const };
    const { exposedNames: registryExposedNames, onlyTools } = resolveRunToolExposure(run, [...ALL, ...flowNames]);
    const exposedNames = [...registryExposedNames, ...flowNames.map((name) => `mcp__breeze__${name}`)];
    const facts = (over: Partial<ToolProfileFacts>): ToolProfileFacts => ({
      toolProfile: 'auto', toolAllowlist: null, effectiveWindow: null, transport: 'gateway', ...over,
    });
    const apply = (over: Partial<ToolProfileFacts>) => applyRunToolProfile({
      run, facts: facts(over), exposedNames, onlyTools, flowToolNames: flowNames, offeringId: 'off-1', domainOf: chatToolDomain,
    });
    const inputBareNames = new Set(registryExposedNames.map((name) => name.replace(/^mcp__breeze__/, '')));

    it('full: identity', () => {
      const result = apply({ toolProfile: 'full' });
      expect(result.exposure.names).toBeNull();
      expect(result.exposedNames).toEqual(exposedNames);
      expect(result.onlyTools).toBe(onlyTools);
    });

    for (const profile of ['standard', 'minimal'] as const) {
      it(`${profile}: keeps exactly the curated ${profile} tools the grant exposes`, () => {
        const result = apply({ toolProfile: profile });
        const expected = CURATED_PROFILES.ai_agents[profile].filter((name) => inputBareNames.has(name)).map((name) => `mcp__breeze__${name}`).sort();
        expect(expected.length).toBeGreaterThan(0);
        const registryKept = result.exposedNames.filter((name) => !isFlowToolName(name.replace(/^mcp__breeze__/, ''))).sort();
        expect(registryKept).toEqual(expected);
        const flowsKept = result.exposedNames.filter((name) => isFlowToolName(name.replace(/^mcp__breeze__/, '')));
        expect(flowsKept).toEqual(FLOWS_KEPT[profile]);
      });
    }

    it('auto below every ai_agents pin: blocked as tool_profile_underpowered, naming the window', () => {
      let caught: unknown;
      try { apply({ toolProfile: 'auto', effectiveWindow: 2_000 }); } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(AgentRunBlockedError);
      expect(caught).toMatchObject({ errorCode: 'tool_profile_underpowered', outcome: { contextWindow: 2000 } });
    });

    it('auto comfortably above the ai_agents full pin: identity', () => {
      const result = apply({ toolProfile: 'auto', effectiveWindow: 1_000_000 });
      expect(result.exposure.names).toBeNull();
      expect(result.exposedNames).toEqual(exposedNames);
      expect(result.onlyTools).toBe(onlyTools);
    });
  });

  it('the whole-catalog full prefix, with the most flow tools, fits within 10% of the ai_agents full pin', () => {
    const measured = advertisedPrefixTokens(wholeCatalogRequest('full'));
    const pin = PROFILE_PREFIX_TOKENS.ai_agents.full!;
    console.info(`[wholeCatalogExposure] whole-catalog full prefix ${measured} tokens; ai_agents full pin ${pin} (limit ${Math.floor(pin * 1.1)})`);
    expect(measured).toBeLessThanOrEqual(pin * 1.1);
  });
});

/**
 * The flow tools a constrained profile keeps, frozen from the first
 * measurement. Flow tools ride as `scripts`-domain extra tools
 * (`runToolProfile.ts`), but under `minimal` and `standard` a flow tool (an
 * extra tool without `alwaysKeep`) survives only when the curated list names
 * it (`toolExposure.ts`; the domain counts only under `custom`), and no
 * curated list names a `flow__` tool. So both profiles drop every flow tool.
 */
const FLOWS_KEPT: Record<'standard' | 'minimal', string[]> = {
  standard: [],
  minimal: [],
};
