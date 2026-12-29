/**
 * Feature maturity registry: AI tools that belong to a hidden feature are withdrawn from every
 * tool surface (chat SDK template, MCP server declarations, agent tool picker) and refused on
 * direct execution, unless the feature is listed in BREEZE_PREVIEW_FEATURES.
 *
 * No hidden feature owns a tool yet, so a fixture index maps a real, always-declared core tool
 * to `asset_circuits` (`_setAiToolFeatureIndexForTest`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, createSdkMcpServer: vi.fn((options: unknown) => options) };
});

import { _setAiToolFeatureIndexForTest, isToolEnvGatedOff, isToolMaturityHidden } from './aiToolEnvGates';
import { createBreezeMcpServer, listChatSurfaceToolNames } from './aiAgentSdkTools';
import { listAgentReachableTools, listUnreachableRegisteredTools } from './aiAgents/agentToolCatalog';
import { aiTools, executeTool } from './aiTools';
import { isRegisteredCoreTool } from './flows/catalog';
import type { AuthContext } from '../middleware/auth';

/** An organizations read: core, tier 1, declared on every chat surface and agent-reachable. */
const REAL_TOOL = 'list_organizations';

function mcpDeclaredNames(): string[] {
  const server = createBreezeMcpServer((() => {
    throw new Error('handlers must not run in this test');
  }) as never) as unknown as { tools: Array<{ name: string }> };
  return server.tools.map((t) => t.name);
}

const auth = { scope: 'system', user: { id: 'u1' }, orgId: null, partnerId: null } as unknown as AuthContext;

beforeEach(() => {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
});

afterEach(() => {
  _setAiToolFeatureIndexForTest(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('baseline (no tool mapped to a hidden feature)', () => {
  it('REAL_TOOL is on every surface and not gated', () => {
    expect(listChatSurfaceToolNames()).toContain(REAL_TOOL);
    expect(mcpDeclaredNames()).toContain(REAL_TOOL);
    expect(listAgentReachableTools()).toContain(REAL_TOOL);
    expect(isToolMaturityHidden(REAL_TOOL)).toBe(false);
    expect(isToolEnvGatedOff(REAL_TOOL)).toBe(false);
  });
});

describe('a tool owned by a hidden feature', () => {
  beforeEach(() => {
    _setAiToolFeatureIndexForTest(new Map([[REAL_TOOL, 'asset_circuits'], ['list_flows', 'asset_circuits']]));
  });

  it('is withdrawn from the chat template, MCP declarations and the agent picker', () => {
    expect(isToolMaturityHidden(REAL_TOOL)).toBe(true);
    expect(isToolEnvGatedOff(REAL_TOOL)).toBe(true);
    expect(listChatSurfaceToolNames()).not.toContain(REAL_TOOL);
    expect(mcpDeclaredNames()).not.toContain(REAL_TOOL);
    expect(listAgentReachableTools()).not.toContain(REAL_TOOL);
  });

  it('is refused on direct execution as an unknown tool, before its handler runs', async () => {
    const tool = aiTools.get(REAL_TOOL)!;
    const handler = vi.spyOn(tool, 'handler');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(executeTool(REAL_TOOL, {}, auth)).rejects.toThrow(`Unknown tool: ${REAL_TOOL}`);
    expect(handler).not.toHaveBeenCalled();
    // The caller sees an unknown tool; the server log says why.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`[featureMaturity] refused ${REAL_TOOL}: asset_circuits is hidden`));
  });

  it('is not reported as a real-but-unreachable tool to the agent builder (no existence oracle)', () => {
    expect(listUnreachableRegisteredTools()).not.toContain(REAL_TOOL);
  });

  it('reads as unregistered to the flow validator (no existence oracle)', () => {
    expect(isRegisteredCoreTool(REAL_TOOL)).toBe(false);
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    expect(isRegisteredCoreTool(REAL_TOOL)).toBe(true);
  });

  it('comes back on every surface when the feature is previewed', () => {
    expect(listChatSurfaceToolNames()).not.toContain(REAL_TOOL);
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    expect(isToolMaturityHidden(REAL_TOOL)).toBe(false);
    expect(isToolEnvGatedOff(REAL_TOOL)).toBe(false);
    expect(listChatSurfaceToolNames()).toContain(REAL_TOOL);
    expect(mcpDeclaredNames()).toContain(REAL_TOOL);
    expect(listAgentReachableTools()).toContain(REAL_TOOL);
  });

  it('lifts only maturity: previewed but with its own switch off, the tool stays gated', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    vi.stubEnv('FLOWS_ENABLED', 'false');
    expect(isToolMaturityHidden('list_flows')).toBe(false);
    expect(isToolEnvGatedOff('list_flows')).toBe(true);
  });
});
