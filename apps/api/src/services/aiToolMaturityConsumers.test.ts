/**
 * Feature maturity registry: registry consumers outside the tool surfaces proper. A tool owned by
 * a hidden, un-previewed feature must read exactly like an unregistered name on every surface a
 * caller can see (no existence oracle): omitted from enumerations, rejected like an unknown name
 * by validators. Previewing the feature brings it back.
 *
 * A fixture index maps real core tools to `asset_circuits` (`_setAiToolFeatureIndexForTest`), as
 * aiToolEnvGates.maturity.test.ts does; it replaces the real index, so counts compare like with like.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const executeMock = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, createSdkMcpServer: vi.fn((options: unknown) => options) };
});
vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  db: { execute: executeMock },
}));

import { _setAiToolFeatureIndexForTest } from './aiToolEnvGates';
import { listChatSurfaceToolNames } from './aiAgentSdkTools';
import { getAllRegisteredToolNames, getAllRegisteredToolNamesIncludingHidden } from './aiTools';
import { buildToolUsageReport } from './aiToolUsageReport';
import { loadDiscoveryRegistry } from './aiToolDiscoveryInputs';
import { breezeToolProfileCatalog } from './aiModels/toolProfileCatalog';
import { validateToolSettingsPatch } from './aiModels/toolSettingsWrite';
import { describePamRuleTierDrift, reachableRiskTiersForTool, resetPamRuleTierDriftCaches } from './pamRuleTierDrift';
import { listPolicyDecidableKeyEntries, validateAuthorizationKeys } from './actionIntents/policyDecidable';

/** Core, tier 1, declared on every chat surface. */
const REAL_TOOL = 'list_organizations';
/** Multiplexed tier-3 tool with POLICY_DECIDABLE_TIER3 entries (manage_services:start/stop/restart). */
const POLICY_TOOL = 'manage_services';
const UNKNOWN = 'no_such_tool_anywhere';

function hide(...names: string[]): void {
  _setAiToolFeatureIndexForTest(new Map(names.map((n) => [n, 'asset_circuits'] as const)));
}
const preview = () => vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');

beforeEach(() => {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
  resetPamRuleTierDriftCaches();
});

afterEach(() => {
  _setAiToolFeatureIndexForTest(null);
  vi.unstubAllEnvs();
  resetPamRuleTierDriftCaches();
});

describe('registry accessors', () => {
  it('getAllRegisteredToolNames omits a hidden tool; the IncludingHidden accessor keeps it', () => {
    hide(REAL_TOOL);
    expect(getAllRegisteredToolNames()).not.toContain(REAL_TOOL);
    expect(getAllRegisteredToolNamesIncludingHidden()).toContain(REAL_TOOL);
    preview();
    expect(getAllRegisteredToolNames()).toContain(REAL_TOOL);
  });

  it('listChatSurfaceToolNames still intersects correctly (hidden → absent, previewed → present)', () => {
    expect(listChatSurfaceToolNames()).toContain(REAL_TOOL);
    hide(REAL_TOOL);
    expect(listChatSurfaceToolNames()).not.toContain(REAL_TOOL);
    preview();
    expect(listChatSurfaceToolNames()).toContain(REAL_TOOL);
  });
});

describe('usage report (coldTools)', () => {
  it('omits a hidden tool from coldTools and the registered count', async () => {
    executeMock.mockResolvedValue([]);
    // Baseline under an empty fixture index: the real index hides tools of its own, which the
    // single-tool fixture below would otherwise bring back and skew the count.
    _setAiToolFeatureIndexForTest(new Map());
    const visible = await buildToolUsageReport(30);
    expect(visible.coldTools).toContain(REAL_TOOL);
    hide(REAL_TOOL);
    const hidden = await buildToolUsageReport(30);
    expect(hidden.coldTools).not.toContain(REAL_TOOL);
    expect(hidden.registeredToolCount).toBe(visible.registeredToolCount - 1);
    preview();
    expect((await buildToolUsageReport(30)).coldTools).toContain(REAL_TOOL);
  });
});

describe('discovery report registry (neverDiscovered input)', () => {
  it('omits a hidden tool from allToolNames, searchHints and alwaysLoad', async () => {
    const visible = (await loadDiscoveryRegistry()).registry;
    expect(visible.allToolNames).toContain(REAL_TOOL);
    hide(REAL_TOOL);
    const hidden = (await loadDiscoveryRegistry()).registry;
    expect(hidden.allToolNames).not.toContain(REAL_TOOL);
    expect(hidden.searchHints.has(REAL_TOOL)).toBe(false);
    expect(hidden.alwaysLoad.has(REAL_TOOL)).toBe(false);
    preview();
    expect((await loadDiscoveryRegistry()).registry.allToolNames).toContain(REAL_TOOL);
  });
});

describe('model tool allow-list validation (toolProfileCatalog + toolSettingsWrite)', () => {
  function refusal(name: string): unknown {
    try {
      validateToolSettingsPatch({
        stored: { toolProfile: 'auto', toolAllowlist: null },
        patch: { expectedUpdatedAt: '2026-12-05T00:00:00.000Z', toolProfile: 'custom', toolAllowlist: { domains: ['devices'], tools: [name] } },
        gateway: null,
        served: { surfaces: new Set(), troubleshootingRuns: false },
        catalog: breezeToolProfileCatalog(),
      });
    } catch (err) {
      const e = err as { message: string; details?: unknown };
      return { message: e.message.replaceAll(name, '<name>'), details: JSON.stringify(e.details).replaceAll(name, '<name>') };
    }
    return 'accepted';
  }

  it('rejects a hidden name exactly like an unknown name, and accepts it once previewed', () => {
    expect(refusal(REAL_TOOL)).toBe('accepted');
    hide(REAL_TOOL);
    expect(refusal(UNKNOWN)).not.toBe('accepted');
    expect(refusal(REAL_TOOL)).toEqual(refusal(UNKNOWN));
    expect([...breezeToolProfileCatalog().surfaceNames('chat')]).not.toContain(REAL_TOOL);
    preview();
    expect(refusal(REAL_TOOL)).toBe('accepted');
    expect(breezeToolProfileCatalog().surfaceNames('ai_agents').has(REAL_TOOL)).toBe(true);
  });
});

describe('PAM rule tier drift', () => {
  it('treats a hidden tool like an unknown one (fails open, names no tiers), any case', () => {
    // Visible: a tier-1 read pinned to tier 3 is reported, naming the tiers it resolves to.
    expect(describePamRuleTierDrift({ matchToolName: REAL_TOOL, matchRiskTier: 3 })).not.toBeNull();
    expect(describePamRuleTierDrift({ matchToolName: UNKNOWN, matchRiskTier: 3 })).toBeNull();
    hide(REAL_TOOL);
    for (const spelling of [REAL_TOOL, REAL_TOOL.toUpperCase()]) {
      expect(reachableRiskTiersForTool(spelling), spelling).toBeNull();
      expect(describePamRuleTierDrift({ matchToolName: spelling, matchRiskTier: 3 }), spelling).toBeNull();
    }
    preview();
    expect(reachableRiskTiersForTool(REAL_TOOL)).not.toBeNull();
    expect(describePamRuleTierDrift({ matchToolName: REAL_TOOL, matchRiskTier: 3 })).not.toBeNull();
  });
});

describe('policy-decidable keys', () => {
  const keysFor = (tool: string) => listPolicyDecidableKeyEntries().filter((e) => e.toolName === tool).map((e) => e.key);

  it('lists no key of a hidden tool, and lists them again once previewed', () => {
    const visible = keysFor(POLICY_TOOL);
    expect(visible).toContain(`${POLICY_TOOL}:restart`);
    hide(POLICY_TOOL);
    expect(keysFor(POLICY_TOOL)).toEqual([]);
    preview();
    expect(keysFor(POLICY_TOOL)).toEqual(visible);
  });

  it('rejects a hidden tool\'s key on write exactly like an unregistered key', () => {
    const key = `${POLICY_TOOL}:restart`;
    expect(validateAuthorizationKeys([key])).toEqual({ ok: [key], rejected: [] });
    hide(POLICY_TOOL);
    const unknownReason = validateAuthorizationKeys([`${UNKNOWN}:restart`]).rejected[0]?.reason;
    expect(validateAuthorizationKeys([key])).toEqual({ ok: [], rejected: [{ key, reason: unknownReason }] });
    preview();
    expect(validateAuthorizationKeys([key])).toEqual({ ok: [key], rejected: [] });
  });
});
