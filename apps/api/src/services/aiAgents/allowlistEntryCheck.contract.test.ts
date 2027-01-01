import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HIDDEN_FEATURE_KEYS } from '@breeze/shared';
import '../aiTools'; // populates the registry
import { RECIPES } from '../aiOperator/recipes';
import { WORKSPACE_TOOL_NAMES } from '../workspace/workspaceToolNames';
import { AGENT_KIND_PRESETS, buildAgentToolCatalog } from './agentToolCatalog';
import { entriesGrantingNothing } from './allowlistEntryCheck';
import { TROUBLESHOOT_PROPOSABLE_TOOLS } from './troubleshootProfile';

beforeAll(() => {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', HIDDEN_FEATURE_KEYS.join(','));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

// Everything Breeze itself puts on an agent, or asks for, must stay writable.
describe('entriesGrantingNothing (#13197)', () => {
  it('accepts every operation the picker can write', () => {
    const keys = buildAgentToolCatalog().tools.flatMap((t) => t.operations.filter((op) => !op.readOnly).map((op) => op.key));
    expect(keys.length).toBeGreaterThan(300);
    expect(entriesGrantingNothing(keys)).toEqual([]);
  });

  it('accepts every preset and the troubleshoot tools', () => {
    expect(entriesGrantingNothing(Object.values(AGENT_KIND_PRESETS).flat())).toEqual([]);
    expect(entriesGrantingNothing(TROUBLESHOOT_PROPOSABLE_TOOLS)).toEqual([]);
  });

  it('accepts the sandbox tools an analysis run needs', () => {
    expect(entriesGrantingNothing(WORKSPACE_TOOL_NAMES)).toEqual([]);
  });

  it.each(Object.values(RECIPES).map((r) => [r.key, r] as const))('accepts the tools the recipe %s asks for', (_key, recipe) => {
    const tools = recipe.requires.filter((c) => c.kind === 'agent_tool').flatMap((c) => c.toolNames ?? []);
    expect(entriesGrantingNothing(tools)).toEqual([]);
  });

  it('accepts a flow name before the flow exists, and a bare name of a tool with several operations', () => {
    expect(entriesGrantingNothing(['flow__not_there_yet', 'manage_services'])).toEqual([]);
  });

  it('names a mistyped tool, an unknown operation and a read-only tool', () => {
    expect(entriesGrantingNothing(['restart_spooler', 'manage_services:no_such_action', 'manage_services:restart', 'query_devices']))
      .toEqual(['restart_spooler', 'manage_services:no_such_action', 'query_devices']);
  });
});
