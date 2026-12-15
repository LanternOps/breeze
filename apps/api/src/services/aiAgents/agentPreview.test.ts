import { describe, it, expect } from 'vitest';
import type { AgentCeilingDto, AgentToolCatalogDto } from '@breeze/shared/types/aiAgents';
import type { PreviewAiAgentInput } from '@breeze/shared/validators/aiAgents';
import { previewAiAgentSchema } from '@breeze/shared/validators/aiAgents';
import { buildAgentPreview } from './agentPreview';

/**
 * Task 11 (#5051) fixture catalog — small and hand-built (unlike the real
 * ~185-tool registry `agentToolCatalog.contract.test.ts` pins), covering
 * exactly the shapes `buildAgentPreview` has to branch on: a multi-operation
 * tool with a read-only op plus two mutating ops (one act-eligible, one
 * not), a single-operation act-eligible tool (`run_script`, mirroring the
 * real catalog), a tier-2 tool for the logged_proposal case, and an
 * all-read-only tool to exercise `readOnlyToolCount`.
 */
const catalog: AgentToolCatalogDto = {
  capabilities: [
    { id: 'services_startup', tone: 'standard' },
    { id: 'scripts_commands', tone: 'standard' },
    { id: 'alerts_monitoring', tone: 'standard' },
    { id: 'automations_reports', tone: 'standard' },
  ],
  tools: [
    {
      name: 'manage_services',
      capability: 'services_startup',
      tier: 3,
      readOnly: false,
      operations: [
        {
          key: 'manage_services:list', action: 'list', tier: 1, readOnly: true,
          policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false,
        },
        {
          key: 'manage_services:restart', action: 'restart', tier: 3, readOnly: false,
          policyDecidable: true, actEligible: true, actRequiresAuthorizedScripts: false,
        },
        {
          key: 'manage_services:stop', action: 'stop', tier: 3, readOnly: false,
          policyDecidable: true, actEligible: false, actRequiresAuthorizedScripts: false,
        },
      ],
    },
    {
      name: 'run_script',
      capability: 'scripts_commands',
      tier: 3,
      readOnly: false,
      operations: [
        { key: 'run_script', action: null, tier: 3, readOnly: false, policyDecidable: false, actEligible: true, actRequiresAuthorizedScripts: true },
      ],
    },
    {
      name: 'manage_alerts',
      capability: 'alerts_monitoring',
      tier: 2,
      readOnly: false,
      operations: [
        {
          key: 'manage_alerts:acknowledge', action: 'acknowledge', tier: 2, readOnly: false,
          policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false,
        },
      ],
    },
    {
      name: 'query_devices',
      capability: 'automations_reports',
      tier: 1,
      readOnly: true,
      operations: [
        { key: 'query_devices', action: null, tier: 1, readOnly: true, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false },
      ],
    },
  ],
  presets: { triage: [], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
  unreachableTools: [],
};

/** A structurally-valid preview input, defaulted through the real schema so
 *  every nested policy object matches what the route actually hands
 *  `buildAgentPreview` (never hand-typed, which would drift from the schema's
 *  defaulting rules — see `aiAgentPolicyFieldsSchema`'s docstring). */
function draft(overrides: Partial<{
  mode: PreviewAiAgentInput['mode'];
  kind: PreviewAiAgentInput['kind'];
  toolAllowlist: string[];
  supervisedActionKeys: string[];
  scriptIds: string[];
  cooldownSeconds: number;
}> = {}): PreviewAiAgentInput {
  return previewAiAgentSchema.parse({
    kind: overrides.kind ?? 'triage',
    mode: overrides.mode ?? 'shadow',
    toolAllowlist: overrides.toolAllowlist ?? [],
    actAssets: {
      supervisedActionKeys: overrides.supervisedActionKeys ?? [],
      ...(overrides.scriptIds ? { scriptIds: overrides.scriptIds } : {}),
    },
    ...(overrides.cooldownSeconds === undefined ? {} : { cooldownSeconds: overrides.cooldownSeconds }),
  });
}

function opKeys(preview: ReturnType<typeof buildAgentPreview>): string[] {
  return preview.operations.map((op) => op.key).sort();
}

describe('buildAgentPreview', () => {
  it('expands a bare entry on a multi-operation tool to its mutating operations only', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['manage_services'] }), null, catalog);
    expect(opKeys(preview)).toEqual(['manage_services:restart', 'manage_services:stop']);
  });

  it('keeps a bare entry on a single-operation tool as-is', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['run_script'] }), null, catalog);
    expect(opKeys(preview)).toEqual(['run_script']);
  });

  it('dedupes an operation reached by both a bare expansion and an explicit entry', () => {
    const preview = buildAgentPreview(
      draft({ toolAllowlist: ['manage_services', 'manage_services:restart'] }),
      null,
      catalog,
    );
    expect(opKeys(preview)).toEqual(['manage_services:restart', 'manage_services:stop']);
  });

  it('passes unknown/unreachable entries through to unrecognised, verbatim and deduped', () => {
    const preview = buildAgentPreview(
      draft({ toolAllowlist: ['not_a_real_tool', 'manage_services:not_a_real_action', 'not_a_real_tool'] }),
      null,
      catalog,
    );
    expect(preview.unrecognised).toEqual(['not_a_real_tool', 'manage_services:not_a_real_action']);
    expect(preview.operations).toEqual([]);
  });

  it('a bare entry whose tool has no mutating operations goes to unrecognised, never proposed, never dropped', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['query_devices'] }), null, catalog);
    expect(preview.operations).toEqual([]);
    expect(preview.unrecognised).toEqual(['query_devices']);
  });

  it('a scoped key naming a read-only operation goes to unrecognised, never proposed, never dropped', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['manage_services:list'] }), null, catalog);
    expect(preview.operations).toEqual([]);
    expect(preview.unrecognised).toEqual(['manage_services:list']);
  });

  it('a bare multi-op entry both expands into operations AND is reported in unrecognised (mirrors the web\'s bare_multi_op)', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['manage_services'] }), null, catalog);
    expect(opKeys(preview)).toEqual(['manage_services:restart', 'manage_services:stop']);
    expect(preview.unrecognised).toEqual(['manage_services']);
  });

  it('computes readOnlyToolCount from the catalog, independent of the selected allowlist', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: [] }), null, catalog);
    expect(preview.readOnlyToolCount).toBe(1); // only query_devices is fully read-only
  });

  it('narrows withinCeiling per-operation against the ceiling allowlist (bare-as-wildcard)', () => {
    const ceiling: AgentCeilingDto = { toolAllowlist: ['manage_services:restart'], supervisedActionKeys: [], scriptIds: [] };
    const preview = buildAgentPreview(draft({ toolAllowlist: ['manage_services'] }), ceiling, catalog);
    const byKey = Object.fromEntries(preview.operations.map((op) => [op.key, op]));
    expect(byKey['manage_services:restart']!.withinCeiling).toBe(true);
    expect(byKey['manage_services:stop']!.withinCeiling).toBe(false);
  });

  it('withinCeiling is true unconditionally when there is no ceiling (partner draft)', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['manage_services:stop'] }), null, catalog);
    expect(preview.operations[0]!.withinCeiling).toBe(true);
  });

  it('act mode: an act-eligible operation is unattended', () => {
    const preview = buildAgentPreview(draft({ mode: 'act', toolAllowlist: ['manage_services:restart'] }), null, catalog);
    expect(preview.operations).toEqual([
      expect.objectContaining({ key: 'manage_services:restart', outcome: 'unattended', unattendedBlockedBy: null }),
    ]);
  });

  it('act mode: run_script is an approval request until a script is authorized, and says why (#5048 QA)', () => {
    // The guided create flow never sends scriptIds — the schema defaults it
    // to [] — so the card must not promise an unattended run the resolver
    // (remediationActResolver.ts) would refuse.
    const noScripts = buildAgentPreview(draft({ mode: 'act', toolAllowlist: ['run_script'] }), null, catalog);
    expect(noScripts.operations).toEqual([
      expect.objectContaining({ key: 'run_script', outcome: 'approval_request', unattendedBlockedBy: 'authorized_scripts' }),
    ]);

    const withScript = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['run_script'], scriptIds: ['3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b'] }),
      null,
      catalog,
    );
    expect(withScript.operations).toEqual([
      expect.objectContaining({ key: 'run_script', outcome: 'unattended', unattendedBlockedBy: null }),
    ]);

    // Shadow never dispatches anything, so nothing is "blocked" either.
    const shadow = buildAgentPreview(draft({ mode: 'shadow', toolAllowlist: ['run_script'] }), null, catalog);
    expect(shadow.operations[0]).toMatchObject({ outcome: 'approval_request', unattendedBlockedBy: null });
  });

  it('act mode: an org draft\'s scriptIds only count where the partner ceiling also lists them (effective = partner ∩ org)', () => {
    const script = '3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b';
    const orgOnly = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['run_script'], scriptIds: [script] }),
      { toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [] },
      catalog,
    );
    expect(orgOnly.operations[0]).toMatchObject({ outcome: 'approval_request', unattendedBlockedBy: 'authorized_scripts' });

    const both = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['run_script'], scriptIds: [script] }),
      { toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [script] },
      catalog,
    );
    expect(both.operations[0]).toMatchObject({ outcome: 'unattended', unattendedBlockedBy: null });
    // The card's "N scripts authorized" note reads the same intersection.
    expect(orgOnly.authorizedScriptCount).toBe(0);
    expect(both.authorizedScriptCount).toBe(1);
  });

  it('act mode: an org draft\'s scripts count for nothing when the partner ceiling bars run_script itself (#5089 review)', () => {
    // effectivePolicy.ts intersects the allowlists first, so run_script never
    // reaches the run loop for this org — the scripts it lists, even ones the
    // baseline also lists, are inert. The same write is what
    // scriptAuthorization.ts rejects as run_script_not_allowed.
    const script = '3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b';
    const preview = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['run_script'], scriptIds: [script] }),
      { toolAllowlist: ['manage_services:restart'], supervisedActionKeys: [], scriptIds: [script] },
      catalog,
    );
    expect(preview.authorizedScriptCount).toBe(0);
    expect(preview.operations[0]).toMatchObject({
      key: 'run_script',
      outcome: 'approval_request',
      unattendedBlockedBy: 'authorized_scripts',
      withinCeiling: false,
    });
  });

  it('act mode: scripts count for nothing while the draft\'s own allowlist does not admit run_script — the card must not say "N scripts authorized" for a draft that cannot run any (#5089 review)', () => {
    const script = '3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b';
    const preview = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['manage_services:restart'], scriptIds: [script] }),
      null,
      catalog,
    );
    expect(preview.authorizedScriptCount).toBe(0);
    // A scoped form does not count either (isToolAllowlisted with action null).
    expect(buildAgentPreview(draft({ mode: 'act', toolAllowlist: ['run_script:execute'], scriptIds: [script] }), null, catalog).authorizedScriptCount).toBe(0);
  });

  it('act mode: a script id listed twice is authorized once (#5089 review)', () => {
    const script = '3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b';
    const preview = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['run_script'], scriptIds: [script, script] }),
      null,
      catalog,
    );
    expect(preview.authorizedScriptCount).toBe(1);
  });

  it('act mode: a non-act-eligible tier-3 operation still falls back to approval_request', () => {
    const preview = buildAgentPreview(
      draft({ mode: 'act', toolAllowlist: ['manage_services:stop'] }),
      null,
      catalog,
    );
    expect(preview.operations[0]).toMatchObject({ key: 'manage_services:stop', outcome: 'approval_request' });
  });

  it('shadow mode splits by tier: tier 3 is approval_request, tier 2 is logged_proposal, never unattended', () => {
    const preview = buildAgentPreview(
      draft({ mode: 'shadow', toolAllowlist: ['manage_services:restart', 'manage_alerts:acknowledge'] }),
      null,
      catalog,
    );
    const byKey = Object.fromEntries(preview.operations.map((op) => [op.key, op.outcome]));
    expect(byKey['manage_services:restart']).toBe('approval_request');
    expect(byKey['manage_alerts:acknowledge']).toBe('logged_proposal');
  });

  it('preauthorized: intersects the ceiling ceiling and the draft supervisedActionKeys (bare-as-wildcard)', () => {
    const ceiling: AgentCeilingDto = { toolAllowlist: [], supervisedActionKeys: ['manage_services'], scriptIds: [] };
    const admitted = buildAgentPreview(
      draft({ toolAllowlist: ['manage_services:restart'], supervisedActionKeys: ['manage_services:restart'], scriptIds: [] }),
      ceiling,
      catalog,
    );
    expect(admitted.operations[0]!.preauthorized).toBe(true);

    const notInCeiling: AgentCeilingDto = { toolAllowlist: [], supervisedActionKeys: ['manage_services:stop'], scriptIds: [] };
    const refused = buildAgentPreview(
      draft({ toolAllowlist: ['manage_services:restart'], supervisedActionKeys: ['manage_services:restart'], scriptIds: [] }),
      notInCeiling,
      catalog,
    );
    expect(refused.operations[0]!.preauthorized).toBe(false);
  });

  it('preauthorized: with no ceiling (partner draft), membership is against the draft\'s own supervisedActionKeys', () => {
    const preview = buildAgentPreview(
      draft({ toolAllowlist: ['manage_services:restart'], supervisedActionKeys: ['manage_services'], scriptIds: [] }),
      null,
      catalog,
    );
    expect(preview.operations[0]!.preauthorized).toBe(true);

    const notAuthorized = buildAgentPreview(
      draft({ toolAllowlist: ['manage_services:restart'], supervisedActionKeys: [], scriptIds: [] }),
      null,
      catalog,
    );
    expect(notAuthorized.operations[0]!.preauthorized).toBe(false);
  });

  it('carries mode/kind and the reused triggers/protectedResources/limits/recipients through unchanged', () => {
    const input = draft({ mode: 'act', kind: 'patch' });
    const preview = buildAgentPreview(input, null, catalog);
    expect(preview.mode).toBe('act');
    expect(preview.kind).toBe('patch');
    expect(preview.triggers).toEqual({
      alertSeverities: input.triggers.alertSeverities,
      respectMaintenanceWindows: input.triggers.respectMaintenanceWindows,
      ticketAutonomousWrites: input.triggers.ticketAutonomousWrites,
      ticketReplyMode: 'draft',
    });
    expect(preview.protectedResources).toEqual(input.protectedResources);
    expect(preview.limits).toEqual(input.limits);
    expect(preview.recipients).toEqual(input.recipients);
  });

  it('carries cooldownSeconds through from the draft (a sibling of limits, not one of its fields)', () => {
    const preview = buildAgentPreview(draft({ cooldownSeconds: 1800 }), null, catalog);
    expect(preview.cooldownSeconds).toBe(1800);

    const defaulted = buildAgentPreview(draft(), null, catalog);
    expect(defaulted.cooldownSeconds).toBe(900);
  });

  it('capability is projected from the catalog tool the operation belongs to', () => {
    const preview = buildAgentPreview(draft({ toolAllowlist: ['manage_alerts:acknowledge'] }), null, catalog);
    expect(preview.operations[0]).toMatchObject({ key: 'manage_alerts:acknowledge', capability: 'alerts_monitoring' });
  });
});
