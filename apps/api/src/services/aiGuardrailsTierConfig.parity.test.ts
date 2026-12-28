/**
 * Contract test: the customer-facing AI guardrail tier explainer
 * (apps/web/src/components/ai-risk/tierConfig.ts) must agree with the real
 * guardrail tables in aiGuardrails.ts. Issue #2686.
 *
 * Why this test lives in @breeze/api and not @breeze/web:
 * resolving an entry's tier requires executing `checkGuardrails`, which reads
 * the TIER1/2/3 override tables AND the base tier of every tool from the
 * aiTools registry (`getToolTier`). That is a large slice of API internals —
 * db, redis and the whole tool registry — and is not importable from the web
 * jsdom suite. The web side of the contract, by contrast, is a single
 * dependency-free data module, so the cheap direction is to pull the web data
 * into the API suite. tierConfig.ts is deliberately kept free of runtime
 * imports (its icons are named strings resolved in TierOverviewMatrix.tsx) so
 * this relative import stays safe for both vitest and `tsc --noEmit` on
 * apps/api. Precedent for reaching outside the package in an API test:
 * apps/api/src/config/proxyTrustCompose.test.ts (reads root compose files).
 *
 * Label parsing and the checkGuardrails comparison are shared with the docs
 * mirror (aiGuardrailsAiDocs.parity.test.ts) via
 * aiGuardrailsTierParity.shared.ts.
 *
 * NOTE: no vi.mock here — unlike aiGuardrails.test.ts this suite must see the
 * REAL aiTools registry, because base tiers are half the answer.
 */
import { describe, expect, it } from 'vitest';

import {
  checkGuardrails,
  requiredPermissionsForTool,
  TIER1_ACTIONS,
  TIER2_ACTIONS,
  TIER3_ACTIONS,
} from './aiGuardrails';
import { TOOL_RATE_LIMITS } from './aiToolRateLimits';
import {
  driftMessage,
  findTierMismatches,
  parseToolLabel,
  type ClaimedTierEntry,
} from './aiGuardrailsTierParity.shared';
import { RATE_LIMIT_CONFIGS, RBAC_MAPPINGS, TIER_DEFINITIONS } from '../../../web/src/components/ai-risk/tierConfig';

const parsed: ClaimedTierEntry[] = [];
const unparseable: Array<{ tier: number; name: string }> = [];

for (const tier of TIER_DEFINITIONS) {
  // Tier 4 lists concepts ("Cross-org access", "Unknown tools"), not tools.
  if (tier.tier === 4) continue;
  for (const entry of tier.tools) {
    const label = parseToolLabel(entry.name);
    if (!label) {
      unparseable.push({ tier: tier.tier, name: entry.name });
      continue;
    }
    parsed.push({ claimedTier: tier.tier, label: entry.name, ...label });
  }
}

describe('tierConfig.ts ↔ aiGuardrails tier tables parity (#2686)', () => {
  it.each(['submit', 'reconcile'])('W15: documents manage_pax8_orders:%s at Tier 3', (action) => {
    expect(parsed.filter((entry) => entry.tool === 'manage_pax8_orders' && entry.actions.includes(action))
      .map((entry) => entry.claimedTier)).toEqual([3]);
  });
  it.each(['get', 'create', 'update', 'delete'])('lists manage_monitors:%s at Tier 1 with read permission only', (action) => {
    const entries = parsed.filter((entry) => entry.tool === 'manage_monitors' && entry.actions.includes(action));
    expect(entries.map((entry) => entry.claimedTier)).toEqual([1]);
    expect(RBAC_MAPPINGS.manage_monitors).toHaveProperty(action, 'devices.read');
    expect(requiredPermissionsForTool('manage_monitors', { action })).toEqual([
      { resource: 'devices', action: 'read' },
    ]);
    expect(RATE_LIMIT_CONFIGS.find((config) => config.toolName === 'manage_monitors'))
      .toMatchObject({ tier: 1, permission: 'devices.read' });
  });

  it.each(['manage_processes', 'manage_scheduled_tasks'])(
    'shows %s list as live inspection: Tier 2 with devices.execute',
    (tool) => {
      const entries = parsed.filter((entry) => entry.tool === tool && entry.actions.includes('list'));
      expect(entries.map((entry) => entry.claimedTier)).toEqual([2]);
      expect(RBAC_MAPPINGS[tool]).toHaveProperty('list', 'devices.execute');
      expect(requiredPermissionsForTool(tool, { action: 'list' })).toEqual([
        { resource: 'devices', action: 'execute' },
      ]);
      expect(RATE_LIMIT_CONFIGS.find((config) => config.toolName === tool))
        .toMatchObject({ permission: 'devices.execute' });
    },
  );

  it('shows system_cleanup list as a live read: Tier 2 with devices.execute; status stays Tier 1 read', () => {
    const list = parsed.filter((entry) => entry.tool === 'system_cleanup' && entry.actions.includes('list'));
    expect(list.map((entry) => entry.claimedTier)).toEqual([2]);
    const status = parsed.filter((entry) => entry.tool === 'system_cleanup' && entry.actions.includes('status'));
    expect(status.map((entry) => entry.claimedTier)).toEqual([1]);
    expect(RBAC_MAPPINGS.system_cleanup).toEqual({ list: 'devices.execute', run: 'devices.execute', cancel: 'devices.execute', status: 'devices.read' });
  });

  // A fresh disk scan / boot-metrics collection is claimed under its input
  // flag, `tool (flag)`; the bare tool name is the stored-data read.
  it.each([
    ['analyze_disk_usage', 'refresh'],
    ['analyze_boot_performance', 'triggerCollection'],
  ])('shows %s (%s) as a live read at Tier 2 and the stored read at Tier 1', (tool, flag) => {
    const live = parsed.filter((entry) => entry.tool === tool && entry.actions.includes(flag));
    expect(live.map((entry) => entry.claimedTier)).toEqual([2]);
    const stored = parsed.filter((entry) => entry.tool === tool && entry.actions.length === 0);
    expect(stored.map((entry) => entry.claimedTier)).toEqual([1]);
    expect(RBAC_MAPPINGS[tool]).toEqual({ stored: 'devices.read', [flag]: 'devices.execute' });
    expect(requiredPermissionsForTool(tool, { [flag]: true })).toEqual([{ resource: 'devices', action: 'execute' }]);
    expect(requiredPermissionsForTool(tool, {})).toEqual([{ resource: 'devices', action: 'read' }]);
  });

  it('every Tier 1-3 entry is machine-checkable (`tool` or `tool (action/...)`)', () => {
    expect(unparseable).toEqual([]);
  });

  it('lists a non-trivial number of tool entries (guards against an empty sweep)', () => {
    expect(parsed.length).toBeGreaterThan(80);
    expect(parsed.some((e) => e.actions.length > 0)).toBe(true);
  });

  it('every tool/action pair resolves to the tier tierConfig.ts claims', () => {
    const mismatches = findTierMismatches(parsed);
    expect(
      mismatches,
      driftMessage('apps/web/src/components/ai-risk/tierConfig.ts', mismatches),
    ).toEqual([]);
  });

  it('every RATE_LIMIT_CONFIGS row claims a tier the tool can actually resolve to', () => {
    // Same file, same failure mode: the rate-limit table carries a `tier` badge
    // rendered next to each tool in RateLimitStatus.tsx. Its `tier` is per-TOOL,
    // not per-action, so an action-multiplexed tool (file_operations is base
    // Tier 1 but every action escalates to Tier 3) legitimately advertises the
    // tier of its actions. Assert membership in the reachable set rather than
    // equality with the base tier.
    const reachableTiers = (tool: string): number[] => {
      const tiers = new Set<number>([checkGuardrails(tool, {}).tier]);
      if (TIER1_ACTIONS[tool]?.length) tiers.add(1);
      if (TIER2_ACTIONS[tool]?.length) tiers.add(2);
      if (TIER3_ACTIONS[tool]?.length) tiers.add(3);
      return [...tiers].sort();
    };

    const mismatches = RATE_LIMIT_CONFIGS
      .map((cfg) => ({ cfg, reachable: reachableTiers(cfg.toolName) }))
      .filter(({ cfg, reachable }) => !reachable.includes(cfg.tier))
      .map(({ cfg, reachable }) =>
        `${cfg.toolName}: RATE_LIMIT_CONFIGS claims Tier ${cfg.tier}, ` +
        `but the tool can only resolve to Tier ${reachable.join('/')}`,
      );

    expect(
      mismatches,
      `RATE_LIMIT_CONFIGS in apps/web/src/components/ai-risk/tierConfig.ts ` +
      `has drifted from the guardrail tiers:\n` +
      mismatches.map((m) => `  • ${m}`).join('\n'),
    ).toEqual([]);
  });

  it.each([
    ['manage_dns_policy', undefined],
    ['detect_log_correlations', undefined],
    ['ioc_hunt', 'preview_sweep'],
    ['disk_cleanup', 'preview'],
    ['generate_report', 'data'],
  ] as const)('RBAC_MAPPINGS shows the live permission of %s %s', (tool, action) => {
    const shown = RBAC_MAPPINGS[tool];
    const claimed = typeof shown === 'object' && action ? shown[action] : shown;
    const live = requiredPermissionsForTool(tool, action ? { action } : {});
    expect((live ?? []).map((p) => `${p.resource}.${p.action}`)).toEqual([claimed]);
  });

  it('the Rate Limits tab shows the live permission of detect_log_correlations', () => {
    const live = requiredPermissionsForTool('detect_log_correlations', {});
    expect((live ?? []).map((p) => `${p.resource}.${p.action}`)).toEqual([
      RATE_LIMIT_CONFIGS.find((c) => c.toolName === 'detect_log_correlations')?.permission,
    ]);
  });

  it('every rate-limited tool has a RATE_LIMIT_CONFIGS row (sweep E3, #6932)', () => {
    // GET /ai/tool-rate-limits returns every key in TOOL_RATE_LIMITS. A tool
    // missing from RATE_LIMIT_CONFIGS still renders on the AI Risk → Rate
    // Limits tab — just grouped under "Other" with tier and permission both
    // "—", even though the tool IS registered and DOES have a real tier and
    // permission. This is a completeness check, not a correctness one; the
    // sibling test above already checks that a PRESENT row's tier is real.
    const configured = new Set(RATE_LIMIT_CONFIGS.map((c) => c.toolName));
    const missing = Object.keys(TOOL_RATE_LIMITS).filter((tool) => !configured.has(tool));

    expect(
      missing,
      `RATE_LIMIT_CONFIGS in apps/web/src/components/ai-risk/tierConfig.ts is ` +
      `missing a row for these rate-limited tools — they render under "Other" ` +
      `with no tier/permission on the Rate Limits tab:\n` +
      missing.map((m) => `  • ${m}`).join('\n'),
    ).toEqual([]);
  });
});
