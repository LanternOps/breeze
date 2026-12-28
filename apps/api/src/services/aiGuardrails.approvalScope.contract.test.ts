/**
 * Contract test for the tier-3 supervised/four_eyes approval-scope split
 * (2026-08-05 tier3-supervised-four-eyes design, §3.1).
 *
 * Modeled on aiGuardrails.readonly.contract.test.ts: no vi.mock — this suite
 * needs the REAL aiTools registry, because base tiers are half the answer.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { ExtensionManifestV1 } from '@breeze/extension-sdk';
import {
  TIER1_ACTIONS, TIER2_ACTIONS, TIER2_READONLY_TOOLS,
  TIER3_ACTIONS, TIER3_FOUR_EYES_ACTIONS, TIER3_FOUR_EYES_TOOLS,
  TIER3_SUPERVISED_ACTIONS, TIER3_SUPERVISED_TOOLS,
  TIER3_INPUT_AWARE_ACTIONS, TIER3_INPUT_AWARE_TOOLS,
  TOOL_ACTION_INPUT_KEYS,
  checkGuardrails, resolveApprovalScope, isInputAwareTier3, AGENT_HUMAN_ONLY_TOOLS,
} from './aiGuardrails';
import { toolActionEnum } from './aiToolActions';
import { isMfaGatedToolAction } from './aiToolMfaGate';
import { AGENT_DENIED_READ_TOOLS, AGENT_HUMAN_ONLY_ACTIONS } from './aiToolExposure';
import { getToolTier, getAllRegisteredToolNamesIncludingHidden, getToolDefinitions } from './aiTools';
import { toolInputSchemas } from './aiToolSchemas';
import { isNeverDelegableTool, isNeverDelegableToolAction } from './wisp/grantAuthority';
import { effectDigestResolverKey, requiresPinnedEffectDigest } from './actionIntents/effectDigest';
import { isOrgWideGovernanceIntent } from './actionIntents/orgWideGovernanceTools';
import { ExtensionContributionRegistry } from '../extensions/contributionRegistry';

/** (tool, action) pairs from a scope table, flattened with their expected scope. */
function scopeTablePairs(): Array<{ tool: string; action: string; scope: 'four_eyes' | 'supervised' }> {
  const pairs: Array<{ tool: string; action: string; scope: 'four_eyes' | 'supervised' }> = [];
  for (const [tool, actions] of Object.entries(TIER3_FOUR_EYES_ACTIONS)) {
    for (const action of actions) pairs.push({ tool, action, scope: 'four_eyes' });
  }
  for (const [tool, actions] of Object.entries(TIER3_SUPERVISED_ACTIONS)) {
    for (const action of actions) pairs.push({ tool, action, scope: 'supervised' });
  }
  return pairs;
}

/** Every action of `tool` that any tier table classifies explicitly. */
function explicitlyClassifiedActions(tool: string): Set<string> {
  return new Set([
    ...(TIER1_ACTIONS[tool] ?? []),
    ...(TIER2_ACTIONS[tool] ?? []),
    ...(TIER3_FOUR_EYES_ACTIONS[tool] ?? []),
    ...(TIER3_SUPERVISED_ACTIONS[tool] ?? []),
  ]);
}

/**
 * Tools that are BOTH per-action classified and members of a whole-tool scope
 * set. For these the whole-tool set is a backstop, not the classifier: an
 * unlisted action falls past both *_ACTIONS lookups onto the whole-tool line —
 * which for TIER3_SUPERVISED_TOOLS members yields the WEAKER scope, not the
 * four_eyes fail-safe. Computed, not hard-coded, so a future tool that grows a
 * per-action table is picked up automatically.
 */
function multiplexedBackstopTools(): string[] {
  return [...TIER3_FOUR_EYES_TOOLS, ...TIER3_SUPERVISED_TOOLS].filter(
    (tool) =>
      (TIER3_FOUR_EYES_ACTIONS[tool]?.length ?? 0) > 0 ||
      (TIER3_SUPERVISED_ACTIONS[tool]?.length ?? 0) > 0,
  );
}

describe('tier-3 approval scope classification', () => {
  it('classifies every per-action tier-3 pair in exactly one scope', () => {
    for (const [tool, actions] of Object.entries(TIER3_ACTIONS)) {
      for (const action of actions) {
        // Input-aware pairs (e.g. manage_organizations:update_org) are
        // resolved dynamically by resolveApprovalScope's override hooks, not
        // these static tables — covered by their own both-branches tests below.
        if (TIER3_INPUT_AWARE_ACTIONS.has(`${tool}:${action}`)) continue;
        const inFourEyes = TIER3_FOUR_EYES_ACTIONS[tool]?.includes(action) ?? false;
        const inSupervised = TIER3_SUPERVISED_ACTIONS[tool]?.includes(action) ?? false;
        expect(inFourEyes !== inSupervised, `${tool}:${action} must be in exactly one scope table`).toBe(true);
      }
    }
  });

  it('classifies every base-tier-3 tool in exactly one whole-tool scope set', () => {
    for (const tool of getAllRegisteredToolNamesIncludingHidden()) {
      if (getToolTier(tool) !== 3) continue;
      // Input-aware tools (e.g. s1_isolate_device) are resolved dynamically —
      // covered by their own both-branches tests below.
      if (TIER3_INPUT_AWARE_TOOLS.has(tool)) continue;
      const inFourEyes = TIER3_FOUR_EYES_TOOLS.has(tool);
      const inSupervised = TIER3_SUPERVISED_TOOLS.has(tool);
      expect(inFourEyes !== inSupervised, `${tool} must be in exactly one whole-tool scope set`).toBe(true);
    }
  });

  it('scope tables reference only real tier-3 surfaces', () => {
    // Applied to BOTH tables. A (tool, action) pair is a real tier-3 surface if
    // it escalates via TIER3_ACTIONS, or if the tool's BASE tier is already 3
    // (security_scan's scan/status need no escalation but must still be
    // classified — see the TIER3_SUPERVISED_ACTIONS comment).
    for (const { tool, action, scope } of scopeTablePairs()) {
      const escalated = TIER3_ACTIONS[tool]?.includes(action) ?? false;
      expect(
        escalated || getToolTier(tool) === 3,
        `${scope} entry ${tool}:${action} is not a tier-3 surface`,
      ).toBe(true);
    }
    // ...and to both whole-tool sets: a typo'd or stale entry names a tool that
    // is not registered at tier 3, and nothing else would flag it.
    for (const tool of TIER3_FOUR_EYES_TOOLS) expect(getToolTier(tool), tool).toBe(3);
    for (const tool of TIER3_SUPERVISED_TOOLS) expect(getToolTier(tool), tool).toBe(3);
  });

  it('every scope-table entry actually resolves to that scope at tier 3', () => {
    // End-to-end: proves the entry takes effect, not merely that it is spelled
    // like a real surface. Catches an entry shadowed by a TIER1/TIER2
    // downgrade, or one on a tool whose action discriminator is not `action`.
    for (const { tool, action, scope } of scopeTablePairs()) {
      const actionKey = TOOL_ACTION_INPUT_KEYS[tool] ?? 'action';
      const check = checkGuardrails(tool, { [actionKey]: action });
      expect(check.tier, `${tool}:${action}`).toBe(3);
      expect(check.approvalScope, `${tool}:${action}`).toBe(scope);
    }
  });

  it('action-multiplexed tools in a whole-tool scope set enumerate every action', () => {
    // FAIL-OPEN GUARD. The four_eyes fail-safe is per-TOOL: resolveApprovalScope
    // returns four_eyes only for a tool in neither whole-tool set. A tool in
    // TIER3_SUPERVISED_TOOLS short-circuits there, so any action of it that no
    // *_ACTIONS table lists lands on `supervised` — the weaker scope. Adding
    // e.g. security_scan:'wipe_quarantine' to the handler enum without
    // classifying it would silently self-approve; this test is what stops that.
    const covered = multiplexedBackstopTools();
    // Pin the discovery itself: if the enum reflection silently stops working,
    // this suite would go vacuously green.
    expect(covered.length, 'no multiplexed whole-tool members discovered').toBeGreaterThan(0);

    const enumerated: string[] = [];
    for (const tool of covered) {
      const actions = toolActionEnum(tool);
      if (!actions) continue; // whole-tool surface with no `action` enum
      enumerated.push(tool);
      const classified = explicitlyClassifiedActions(tool);
      const inputAware = TIER3_INPUT_AWARE_ACTIONS;
      for (const action of actions) {
        if (inputAware.has(`${tool}:${action}`)) continue;
        expect(
          classified.has(action),
          `${tool}:${action} is in the tool's real action enum but is classified by no tier table — ` +
          `it would fall through to the whole-tool ${TIER3_SUPERVISED_TOOLS.has(tool) ? 'SUPERVISED' : 'four_eyes'} ` +
          `default instead of a decision. Add it to TIER1_ACTIONS, TIER2_ACTIONS, ` +
          `TIER3_SUPERVISED_ACTIONS or TIER3_FOUR_EYES_ACTIONS.`,
        ).toBe(true);
      }
      // Reverse direction — a typo'd table entry for a base-tier-3 tool still
      // "resolves to tier 3" and so escapes every other check here.
      for (const action of classified) {
        expect(
          actions.includes(action),
          `${tool}:${action} is classified in a tier table but is not in the tool's real action enum`,
        ).toBe(true);
      }
    }
    expect(enumerated.sort()).toEqual([
      // edr_endpoint_action (#8167 W03): whole-tool four_eyes backstop; isolate/unisolate/scan classified.
      'edr_endpoint_action', 'manage_ai_agents',
      // W03 (#6757): whole-tool supervised backstop; all six power actions classified.
      // W04 (#6758): whole-tool supervised backstops; every action classified.
      'manage_browser_policy', 'manage_device_software', 'manage_hyperv_vm', 'manage_peripheral_policy',
      'manage_services', 'manage_software_policy', 'manage_startup_items',
      // #8883 W5: whole-tool supervised backstop; create/update/reorder/delete classified.
      'manage_ticket_routing_rules',
      'remediate_sensitive_data',
      's1_threat_action', 'security_scan',
      'send_endpoint_message',
    ]);
  });

  it('exposes both enum sources for every enumerated tool', () => {
    // The union in toolActionEnum() is only a real guard while BOTH sources
    // still reflect. If one silently returns nothing, the union quietly shrinks
    // and a new action in that source stops failing CI.
    for (const tool of ['manage_ai_agents', 'manage_services', 'manage_startup_items', 's1_threat_action', 'security_scan']) {
      const definition = getToolDefinitions().find((d) => d.name === tool);
      const properties = (definition?.input_schema as { properties?: Record<string, unknown> } | undefined)?.properties;
      expect((properties?.action as { enum?: unknown[] } | undefined)?.enum, `${tool} tool-definition enum`).toBeInstanceOf(Array);
      const zodAction = (toolInputSchemas[tool] as { shape?: Record<string, unknown> } | undefined)?.shape?.action;
      expect((zodAction as { options?: unknown[] } | undefined)?.options, `${tool} zod enum`).toBeInstanceOf(Array);
    }
  });

  it('defaults unclassified to four_eyes (fail-safe)', () => {
    expect(resolveApprovalScope('some_future_unclassified_tool', undefined, {})).toBe('four_eyes');
  });

  it('an extension tool at tier 3 resolves four_eyes via the fail-safe', () => {
    // Extension tools are per-tenant/dynamic and deliberately excluded from
    // getAllRegisteredToolNamesIncludingHidden(), so the "classified in exactly one whole-tool
    // set" contract above can never see them — they rely entirely on the
    // fail-safe. Nothing pinned that before.
    const toolName = 'demo_ext_tier3_tool';
    const manifest: ExtensionManifestV1 = {
      apiVersion: 'breeze.extensions/v1',
      name: 'demo',
      version: '1.0.0',
      routeNamespace: 'demo',
      requires: { breeze: '>=1.0.0', serverSdk: '^1.0.0', capabilities: [] },
      server: { entry: 'dist/server.js' },
      migrationsDir: 'migrations',
      schemaCompatibilityFloor: '1.0.0',
      jobs: [],
      aiTools: [{ name: toolName }],
      tenancy: { orgCascadeDeleteTables: [], deviceCascadeDeleteTables: [], deviceOrgDenormalizedTables: [] },
    };
    const registry = new ExtensionContributionRegistry();
    const session = registry.begin(manifest);
    session.registrar.mountRoute(new Hono());
    session.registrar.registerAiTool(toolName, {
      definition: { name: toolName, description: 'demo', input_schema: { type: 'object' } },
      tier: 3,
      handler: async () => 'ok',
    });
    registry.activate(session.finish());

    expect(getToolTier(toolName, registry)).toBe(3);
    expect(getAllRegisteredToolNamesIncludingHidden()).not.toContain(toolName);
    expect(TIER3_FOUR_EYES_TOOLS.has(toolName)).toBe(false);
    expect(TIER3_SUPERVISED_TOOLS.has(toolName)).toBe(false);
    expect(resolveApprovalScope(toolName, undefined, {})).toBe('four_eyes');
  });

  it('update_org is input-aware: exempt from the static per-action tables', () => {
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_organizations:update_org')).toBe(true);
    expect(TIER3_FOUR_EYES_ACTIONS.manage_organizations ?? []).not.toContain('update_org');
    expect(TIER3_SUPERVISED_ACTIONS.manage_organizations ?? []).not.toContain('update_org');
  });

  it('update_org escalates to four_eyes only when a status change is present', () => {
    expect(
      resolveApprovalScope('manage_organizations', 'update_org', { orgId: 'o1', status: 'suspended' }),
    ).toBe('four_eyes');
    expect(
      resolveApprovalScope('manage_organizations', 'update_org', { orgId: 'o1', name: 'Renamed' }),
    ).toBe('supervised');
  });

  it('checkGuardrails surfaces update_org\'s input-aware scope', () => {
    const withStatus = checkGuardrails('manage_organizations', { action: 'update_org', orgId: 'o1', status: 'suspended' });
    expect(withStatus.tier).toBe(3);
    expect(withStatus.approvalScope).toBe('four_eyes');
    const withoutStatus = checkGuardrails('manage_organizations', { action: 'update_org', orgId: 'o1', name: 'Renamed' });
    expect(withoutStatus.tier).toBe(3);
    expect(withoutStatus.approvalScope).toBe('supervised');
  });

  // Task 7 (#3258 wave W02): add_contact went from a stub ("returns guidance
  // only") to a real write of customer PII, so it must escalate to Tier 3 and
  // land on `supervised` — not stay Tier 2 (auto-execute with no approval) and
  // not fall through to `four_eyes` (which would demand a second approver for
  // routine contact creation, same as create_site). Two assertions, one per
  // failure mode described in spec §5:
  //   - membership in BOTH TIER3_ACTIONS and TIER3_SUPERVISED_ACTIONS is
  //     required — pulling either one out fails a DIFFERENT assertion below,
  //     so this test cannot go green with just one of the two edits in place.
  it('add_contact is classified supervised in both required tables, never four_eyes', () => {
    expect(TIER3_ACTIONS.manage_organizations ?? []).toContain('add_contact');
    expect(TIER3_SUPERVISED_ACTIONS.manage_organizations ?? []).toContain('add_contact');
    expect(TIER3_FOUR_EYES_ACTIONS.manage_organizations ?? []).not.toContain('add_contact');
  });

  it('add_contact resolves to supervised at tier 3 end-to-end — not tier 2, not four_eyes', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: 'o1', name: 'Jane Doe', email: 'jane@customer.example',
    });
    expect(check.tier).toBe(3);
    expect(check.approvalScope).toBe('supervised');
  });

  // Review finding (fix round 1): the add_contact approval description had no
  // fallback for `name` — a phone/mobile-only contact rendered literally as
  // `Add contact "undefined"`, showing the human approver nothing identifying
  // for exactly the input shape this task's own no-identifier fix enabled.
  // These pin BOTH a name-bearing contact and a name-less one so the fallback
  // chain (name ?? email ?? phone ?? mobile) can't regress silently.
  it('add_contact approval description shows the contact name and email when both are present', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: '11112222-1111-4111-8111-111111111111',
      name: 'Jane Doe', email: 'jane@customer.example',
    });
    expect(check.description).toContain('Jane Doe');
    expect(check.description).toContain('jane@customer.example');
    expect(check.description).not.toContain('undefined');
  });

  it('add_contact approval description identifies a phone-only contact by phone, never "undefined"', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: '11112222-1111-4111-8111-111111111111', phone: '555-0100',
    });
    expect(check.description).toContain('555-0100');
    expect(check.description).not.toContain('undefined');
  });

  // Review finding (fix round 2): the description named only the contact and
  // the organization. `isPrimary` and `siteId` are the ONLY two add_contact
  // inputs with an effect beyond inserting a row — `isPrimary: true` demotes
  // whoever currently holds the scope's primary slot and REPLACES
  // `organizations.billing_contact` (or `sites.contact` when a site is named),
  // which is a public partner-API DTO. An approver shown neither could not
  // tell "file a new contact" apart from "overwrite this customer's billing
  // contact". These pin the exact rendering of all four combinations.
  const CONTACT_ORG = '11112222-1111-4111-8111-111111111111';
  const CONTACT_SITE = '22223333-2222-4222-8222-222222222222';

  it('add_contact approval description names the primary takeover at the ORG level', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: CONTACT_ORG, name: 'Jane Doe', isPrimary: true,
    });
    expect(check.description).toBe(
      'Add contact "Jane Doe" to organization 11112222... '
      + "as PRIMARY contact (replaces the organization's current primary contact)",
    );
  });

  // The org's primary contact is no longer what invoices go to: the billing
  // contact is the org-level contact holding the `billing` role. So it is the
  // ROLE, not isPrimary, that can re-point this customer's invoices — and the
  // approver has to be told.
  it('add_contact approval description flags an org-level billing role as an invoice-recipient change', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: CONTACT_ORG, name: 'Jane Doe', roles: ['technical', 'billing'],
    });
    expect(check.description).toBe(
      'Add contact "Jane Doe" to organization 11112222... '
      + "with the Billing role (can become the organization's default invoice recipient)",
    );
  });

  it('add_contact approval description does not flag a SITE contact with the billing role', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: CONTACT_ORG, siteId: CONTACT_SITE, name: 'Jane Doe', roles: ['billing'],
    });
    expect(check.description).toBe('Add contact "Jane Doe" to organization 11112222... on site 22223333...');
  });

  it('add_contact approval description names the SITE and the site-contact takeover together', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: CONTACT_ORG, siteId: CONTACT_SITE,
      name: 'Jane Doe', isPrimary: true,
    });
    expect(check.description).toBe(
      'Add contact "Jane Doe" to organization 11112222... on site 22223333... '
      + "as PRIMARY contact (replaces the site's current contact)",
    );
  });

  it('add_contact approval description names the site pin on its own', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: CONTACT_ORG, siteId: CONTACT_SITE, name: 'Jane Doe',
    });
    expect(check.description).toBe(
      'Add contact "Jane Doe" to organization 11112222... on site 22223333...',
    );
  });

  it('add_contact approval description is unchanged for a plain org-level contact', () => {
    const check = checkGuardrails('manage_organizations', {
      action: 'add_contact', orgId: CONTACT_ORG, name: 'Jane Doe', email: 'jane@customer.example',
    });
    expect(check.description).toBe(
      'Add contact "Jane Doe" (email: jane@customer.example) to organization 11112222...',
    );
  });

  it('s1_isolate_device is input-aware: exempt from the static whole-tool sets', () => {
    expect(TIER3_INPUT_AWARE_TOOLS.has('s1_isolate_device')).toBe(true);
    expect(TIER3_FOUR_EYES_TOOLS.has('s1_isolate_device')).toBe(false);
    expect(TIER3_SUPERVISED_TOOLS.has('s1_isolate_device')).toBe(false);
  });

  it('s1_isolate_device escalates to four_eyes only on isolate:false (containment release)', () => {
    // isolate:false — release, reverses a prior mitigation.
    expect(resolveApprovalScope('s1_isolate_device', undefined, { deviceId: 'd1', isolate: false })).toBe('four_eyes');
    // isolate:true — urgent protective containment, must not wait.
    expect(resolveApprovalScope('s1_isolate_device', undefined, { deviceId: 'd1', isolate: true })).toBe('supervised');
    // isolate missing — fail toward the urgent-containment default, not the stricter one.
    expect(resolveApprovalScope('s1_isolate_device', undefined, { deviceId: 'd1' })).toBe('supervised');
  });

  it('manage_policy_feature_link add+update are input-aware: exempt from the static per-action tables', () => {
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_policy_feature_link:add')).toBe(true);
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_policy_feature_link:update')).toBe(true);
    // They escalate through the input-aware hook, NOT the static table — so
    // they must not appear in TIER3_ACTIONS either, or `remove`'s entry would
    // stop being the only static escalation for this tool.
    expect(TIER3_ACTIONS.manage_policy_feature_link ?? []).toEqual(['remove']);
    expect(TIER3_FOUR_EYES_ACTIONS.manage_policy_feature_link ?? []).not.toContain('add');
    expect(TIER3_SUPERVISED_ACTIONS.manage_policy_feature_link ?? []).not.toContain('add');
  });

  it('the resolveApprovalScope override is MANDATORY for this tool, not stylistic', () => {
    // RMM-QA-176 D9. manage_policy_feature_link is in NEITHER whole-tool set,
    // and add/update are in neither *_ACTIONS scope table. Every static lookup
    // in resolveApprovalScope therefore misses for them, and the function's
    // last line is the per-TOOL `four_eyes` fail-safe. Without the input-aware
    // override an escalated `add` would resolve to four_eyes — a scope spec
    // §3.2 reserves for externally-binding/identity/destroy acts, and one the
    // in-app approval UI would surface as needing a second approver. This test
    // pins the three facts the override's necessity rests on, so that removing
    // the override becomes a visible change rather than a silent re-scoping.
    expect(TIER3_FOUR_EYES_TOOLS.has('manage_policy_feature_link')).toBe(false);
    expect(TIER3_SUPERVISED_TOOLS.has('manage_policy_feature_link')).toBe(false);
    expect(TIER3_FOUR_EYES_ACTIONS.manage_policy_feature_link).toBeUndefined();
    // ...and the fail-safe really is what an unclassified (tool, action) pair
    // on this tool reaches, demonstrated on an action the override does not
    // cover at all.
    expect(resolveApprovalScope('manage_policy_feature_link', 'not_a_real_action', {})).toBe('four_eyes');
  });

  it('manage_policy_feature_link resolves supervised for maintenance on both add and update', () => {
    expect(resolveApprovalScope('manage_policy_feature_link', 'add', { featureType: 'maintenance' })).toBe('supervised');
    expect(resolveApprovalScope('manage_policy_feature_link', 'update', { featureType: 'maintenance' })).toBe('supervised');
    // remove keeps reaching supervised via the STATIC table, unchanged.
    expect(resolveApprovalScope('manage_policy_feature_link', 'remove', {})).toBe('supervised');
  });

  it('manage_policy_feature_link resolves supervised for containment on add and update (#10100)', () => {
    expect(resolveApprovalScope('manage_policy_feature_link', 'add', { featureType: 'containment' })).toBe('supervised');
    expect(resolveApprovalScope('manage_policy_feature_link', 'update', { featureType: 'containment' })).toBe('supervised');
    expect(checkGuardrails('manage_policy_feature_link', { action: 'add', featureType: 'containment' }).tier).toBe(3);
  });

  it('manage_policy_feature_link stays tier 2 for oem_updates: the handler refuses arming outright (#11070)', () => {
    // Deliberately NOT escalated. Every arming write is refused by the handler
    // (oemUpdatesToolRefusal, armAuthorized:false) whatever an approver says, so
    // an approval card would only stand in front of a call that cannot succeed.
    // What is left (off, a category removed, an update blocked) is the narrowing
    // a person must never need extra rights for, as with security_agents.
    const armed = { featureType: 'oem_updates', inlineSettings: { enabled: true, vendors: { dell: { enabled: true, categories: { bios: true } } } } };
    expect(checkGuardrails('manage_policy_feature_link', { action: 'add', ...armed }).tier).toBe(2);
    expect(checkGuardrails('manage_policy_feature_link', { action: 'update', ...armed }).tier).toBe(2);
  });

  it('checkGuardrails surfaces the input-aware escalation on both branches', () => {
    const maintenance = checkGuardrails('manage_policy_feature_link', { action: 'add', featureType: 'maintenance' });
    expect(maintenance.tier).toBe(3);
    expect(maintenance.approvalScope).toBe('supervised');
    const patch = checkGuardrails('manage_policy_feature_link', { action: 'add', featureType: 'patch' });
    expect(patch.tier).toBe(2);
    expect(patch.approvalScope).toBeUndefined();
  });

  it('manage_policy_feature_link resolves supervised for an hpCmsl-enabling write on both add and update (#5511 W02)', () => {
    const enabling = { inlineSettings: { hpCmsl: { enabled: true } } };
    expect(resolveApprovalScope('manage_policy_feature_link', 'add', enabling)).toBe('supervised');
    expect(resolveApprovalScope('manage_policy_feature_link', 'update', enabling)).toBe('supervised');
    // ...and the escalation is what routes it there. Without the tier arm the
    // pair is in NEITHER static scope table and would reach the per-tool
    // four_eyes fail-safe, so this assertion is load-bearing, not decorative.
    expect(isInputAwareTier3('manage_policy_feature_link', 'add', enabling)).toBe(true);
    expect(isInputAwareTier3('manage_policy_feature_link', 'update', enabling)).toBe(true);
  });

  it('checkGuardrails surfaces the hpCmsl escalation on both branches (#5511 W02)', () => {
    const enabling = checkGuardrails('manage_policy_feature_link', {
      action: 'add', inlineSettings: { hpCmsl: { enabled: true } },
    });
    expect(enabling.tier).toBe(3);
    expect(enabling.approvalScope).toBe('supervised');

    const thresholds = checkGuardrails('manage_policy_feature_link', {
      action: 'add', featureType: 'warranty', inlineSettings: { warnDays: 90 },
    });
    expect(thresholds.tier).toBe(2);
    expect(thresholds.approvalScope).toBeUndefined();
  });

  // Topology M4 Task 4 (#6000): one fixed-recipe, same-site observational
  // diagnostic. Supervised (requester decides) but still an explicit approval,
  // pinned effect and fresh-MFA release — never four_eyes, never unlisted.
  it('diagnose_connectivity is a whole-tool supervised tier-3 tool', () => {
    expect(getToolTier('diagnose_connectivity')).toBe(3);
    expect(TIER3_SUPERVISED_TOOLS.has('diagnose_connectivity')).toBe(true);
    expect(TIER3_FOUR_EYES_TOOLS.has('diagnose_connectivity')).toBe(false);
    expect(TIER3_FOUR_EYES_ACTIONS.diagnose_connectivity).toBeUndefined();
    expect(TIER3_SUPERVISED_ACTIONS.diagnose_connectivity).toBeUndefined();
    expect(resolveApprovalScope('diagnose_connectivity', undefined, {})).toBe('supervised');
    expect(checkGuardrails('diagnose_connectivity', {})).toMatchObject({
      tier: 3, requiresApproval: true, approvalScope: 'supervised',
    });
  });

  it('checkGuardrails surfaces the scope on tier-3 results', () => {
    const fourEyes = checkGuardrails('manage_invoices', { action: 'issue' });
    expect(fourEyes.tier).toBe(3);
    expect(fourEyes.approvalScope).toBe('four_eyes');
    const supervised = checkGuardrails('manage_services', { action: 'restart' });
    expect(supervised.tier).toBe(3);
    expect(supervised.approvalScope).toBe('supervised');
    const tier2 = checkGuardrails('manage_patches', { action: 'approve' });
    expect(tier2.approvalScope).toBeUndefined();
  });

  it('manage_tickets comment escalates to tier 3 supervised only when isPublic is explicitly true', () => {
    const publicComment = checkGuardrails('manage_tickets', { action: 'comment', ticketId: 't1', content: 'hi', isPublic: true });
    expect(publicComment.tier).toBe(3);
    expect(publicComment.approvalScope).toBe('supervised');

    const privateComment = checkGuardrails('manage_tickets', { action: 'comment', ticketId: 't1', content: 'hi', isPublic: false });
    expect(privateComment.tier).toBe(2);
    expect(privateComment.approvalScope).toBeUndefined();

    const defaultedComment = checkGuardrails('manage_tickets', { action: 'comment', ticketId: 't1', content: 'hi' });
    expect(defaultedComment.tier).toBe(2);
    expect(defaultedComment.approvalScope).toBeUndefined();
  });

  it('manage_tickets:comment is input-aware: exempt from the static per-action tables', () => {
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_tickets:comment')).toBe(true);
    expect(TIER3_ACTIONS.manage_tickets ?? []).not.toContain('comment');
  });

  // test_webhook's route (POST /webhooks/:id/test, routes/webhooks.ts:683-684)
  // carries requireMfa() on top of organizations:write, and it mutates (a real
  // outbound POST). Per this module's documented MFA rule, a tool mirroring a
  // mutating requireMfa() route is tier 3. TIER3_SUPERVISED_TOOLS membership
  // alone is covered by the whole-tool registry-tier assertion above; this
  // pins the end-to-end resolution explicitly.
  it('test_webhook is tier 3 and resolves to the supervised approval scope', () => {
    expect(getToolTier('test_webhook')).toBe(3);
    expect(resolveApprovalScope('test_webhook', undefined, {})).toBe('supervised');
    expect(TIER3_SUPERVISED_TOOLS.has('test_webhook')).toBe(true);
  });
});

// ── W04 (#6758): security, incident and device-operation write classes ─────
// Class table: docs/superpowers/plans/ai-mcp/2026-10-25-ai-full-control-w04-
// security-device-ops-writes.md, "Final per-action classes".
describe('W04 static classes (#6758)', () => {
  it.each([
    // Whole-tool supervised: each touches a customer machine.
    ['execute_containment', undefined, 3, 'supervised'],
    ['trigger_agent_restart', undefined, 3, 'supervised'],
    ['trigger_agent_upgrade', undefined, 3, 'supervised'],
    ['remediate_software_violation', undefined, 3, 'supervised'],
    // W04-D7: arms a recurring on-site discovery scan (network_discovery is supervised).
    ['configure_network_baseline', undefined, 3, 'supervised'],
    // Whole-tool four-eyes.
    ['create_remote_session', undefined, 3, 'four_eyes'],
    ['request_elevation', undefined, 3, 'four_eyes'],
    // Whole-tool tier 2 (tenant-internal, reach nobody).
    ['create_incident', undefined, 2, undefined],
    ['revoke_elevation', undefined, 2, undefined],
    ['assign_security_training', undefined, 2, undefined],
    ['acknowledge_network_device', undefined, 2, undefined],
    // System tools: live device reads stay tier 2; writes supervised.
    ['manage_processes', 'list', 2, undefined],
    ['manage_processes', 'kill', 3, 'supervised'],
    ['manage_scheduled_tasks', 'list', 2, undefined],
    ['manage_scheduled_tasks', 'run', 3, 'supervised'],
    ['manage_scheduled_tasks', 'disable', 3, 'supervised'],
    ['manage_scheduled_tasks', 'enable', 3, 'supervised'],
    ['registry_operations', 'read_key', 2, undefined],
    ['registry_operations', 'get_value', 2, undefined],
    ['registry_operations', 'set_value', 3, 'supervised'],
    ['registry_operations', 'create_key', 3, 'supervised'],
    ['registry_operations', 'delete_key', 3, 'supervised'],
    // W04-D2 loosenings: policy reads leave the tier-3 backstop.
    ['manage_software_policy', 'list', 1, undefined],
    ['manage_software_policy', 'get', 1, undefined],
    ['manage_software_policy', 'create', 3, 'supervised'],
    ['manage_software_policy', 'update', 3, 'supervised'],
    ['manage_software_policy', 'delete', 3, 'supervised'],
    ['manage_browser_policy', 'list', 1, undefined],
    ['manage_browser_policy', 'create', 3, 'supervised'],
    ['manage_browser_policy', 'update', 3, 'supervised'],
    ['manage_browser_policy', 'apply', 3, 'supervised'],
    ['manage_peripheral_policy', 'create', 3, 'supervised'],
    ['manage_peripheral_policy', 'update', 3, 'supervised'],
    ['manage_peripheral_policy', 'disable', 3, 'supervised'],
    ['manage_peripheral_policy', 'add_exception', 3, 'supervised'],
    ['manage_peripheral_policy', 'remove_exception', 3, 'supervised'],
    ['remediate_sensitive_data', 'encrypt', 3, 'supervised'],
    ['remediate_sensitive_data', 'quarantine', 3, 'supervised'],
    ['remediate_sensitive_data', 'secure_delete', 3, 'supervised'],
    ['remediate_sensitive_data', 'accept_risk', 3, 'supervised'],
    ['remediate_sensitive_data', 'false_positive', 3, 'supervised'],
    ['remediate_sensitive_data', 'mark_remediated', 3, 'supervised'],
  ] as const)('%s:%s → tier %i (%s)', (tool, action, t, scope) => {
    const r = checkGuardrails(tool, action ? { action } : {});
    expect(r.tier).toBe(t);
    expect(r.approvalScope).toBe(scope);
  });

  it('the backstop tools classify every write per action (enumeration, not the whole-tool default)', () => {
    expect(TIER3_SUPERVISED_ACTIONS.manage_software_policy?.sort()).toEqual(['create', 'delete', 'update']);
    expect(TIER3_SUPERVISED_ACTIONS.manage_browser_policy?.sort()).toEqual(['apply', 'create', 'update']);
    expect(TIER3_SUPERVISED_ACTIONS.manage_peripheral_policy?.sort()).toEqual(['add_exception', 'create', 'disable', 'remove_exception', 'update']);
    expect(TIER3_SUPERVISED_ACTIONS.remediate_sensitive_data?.sort()).toEqual(
      ['accept_risk', 'encrypt', 'false_positive', 'mark_remediated', 'quarantine', 'secure_delete'],
    );
    expect(TIER1_ACTIONS.manage_software_policy?.sort()).toEqual(['get', 'list']);
    expect(TIER1_ACTIONS.manage_browser_policy).toEqual(['list']);
  });

  it('configure_network_baseline moved registry tier 2 → 3 with the whole-tool supervised class (D1)', () => {
    expect(getToolTier('configure_network_baseline')).toBe(3);
    expect(TIER3_SUPERVISED_TOOLS.has('configure_network_baseline')).toBe(true);
  });
});

describe('collect_evidence input-aware escalation (W04, #6758)', () => {
  const base = { incidentId: '11111111-1111-4111-8111-111111111111', deviceId: '22222222-2222-4222-8222-222222222222' };
  it.each([
    [{ evidenceTypes: ['logs', 'screenshot'] }, 3, 'supervised'],
    [{ evidenceTypes: ['screenshot'] }, 3, 'supervised'],
    [{ evidenceTypes: ['logs'] }, 2, undefined],
    [{ evidenceTypes: ['processes', 'connections'] }, 2, undefined],
    [{ evidenceTypes: 'screenshot' }, 3, 'supervised'],   // non-array: fail-safe
    [{}, 3, 'supervised'],                                // missing: fail-safe
  ])('%j → tier %i (%s)', (input, t, scope) => {
    const r = checkGuardrails('collect_evidence', { ...base, ...input });
    expect(r.tier).toBe(t);
    expect(r.approvalScope).toBe(scope);
  });

  it('is a whole-tool input-aware surface, absent from the static scope tables', () => {
    expect(TIER3_INPUT_AWARE_TOOLS.has('collect_evidence')).toBe(true);
    expect(TIER3_SUPERVISED_TOOLS.has('collect_evidence')).toBe(false);
    expect(TIER3_FOUR_EYES_TOOLS.has('collect_evidence')).toBe(false);
    expect(isInputAwareTier3('collect_evidence', undefined, { evidenceTypes: ['screenshot'] })).toBe(true);
    expect(isInputAwareTier3('collect_evidence', undefined, { evidenceTypes: ['logs'] })).toBe(false);
  });

  it('the screenshot headline says a screenshot is captured', () => {
    expect(checkGuardrails('collect_evidence', { ...base, evidenceTypes: ['logs', 'screenshot'] }).description).toMatch(/screenshot/i);
  });
});

describe('W04 approval descriptions say what changes, where (#6758)', () => {
  const DEV = '22222222-2222-4222-8222-222222222222';
  const desc = (tool: string, input: Record<string, unknown>) => checkGuardrails(tool, input).description ?? '';

  it('a kill names the PID and the process name, marked as unverified', () => {
    const d = desc('manage_processes', { action: 'kill', deviceId: DEV, processId: '4412', processName: 'chrome.exe' });
    expect(d).toContain('4412');
    expect(d).toContain('chrome.exe');
    expect(d).toMatch(/not verified|as given/i);
    expect(d).toContain('22222222');
  });

  it('a registry write names the capped key path and value name, never the value data', () => {
    const d = desc('registry_operations', {
      action: 'set_value', deviceId: DEV, keyPath: `HKLM\\SOFTWARE\\${'K'.repeat(300)}`, valueName: 'Enabled', valueData: 'TOPSECRET-DATA',
    });
    expect(d).toContain('HKLM');
    expect(d).toContain('Enabled');
    expect(d).not.toContain('TOPSECRET');
    expect(d).not.toContain('K'.repeat(81));
  });

  it('containment names the action type and the device', () => {
    const d = desc('execute_containment', { incidentId: DEV, deviceId: DEV, actionType: 'network_isolation' });
    expect(d).toMatch(/network.isolation/i);
    expect(d).toContain('22222222');
  });

  it('an elevation request names the device', () => {
    expect(desc('request_elevation', { deviceId: DEV, reason: 'install' })).toContain('22222222');
  });

  it('falls back to the humanized label without a device id', () => {
    expect(desc('execute_containment', { actionType: 'usb_block' })).toBeTruthy();
  });
});

// ── W02 (#6756): PSA + billing write classes ───────────────────────────────
// Class table: docs/superpowers/plans/ai-mcp/2026-09-23-ai-full-control-w02-
// psa-billing-writes.md, "Quorum amendments" → "Final per-action classes".
describe('manage_tickets input-aware escalation (W02, #6756)', () => {
  const T = '11111111-1111-4111-8111-111111111111';
  const tier = (input: Record<string, unknown>) => checkGuardrails('manage_tickets', input);
  it.each([
    [{ action: 'comment', ticketId: T, content: 'x', isPublic: true }, 3, 'supervised'],
    [{ action: 'comment', ticketId: T, content: 'x' }, 2, undefined],              // handler default is private
    [{ action: 'comment', ticketId: T, content: 'x', isPublic: false }, 2, undefined],
    [{ action: 'comment', ticketId: T, content: 'x', isPublic: 'true' }, 2, undefined], // handler writes private for a non-boolean
    [{ action: 'update_status', ticketId: T, status: 'resolved' }, 3, 'supervised'],
    [{ action: 'update_status', ticketId: T, statusName: 'Done' }, 3, 'supervised'],   // custom status: DB-resolved, fail safe
    [{ action: 'update_status', ticketId: T, status: 'in_progress' }, 2, undefined],
    [{ action: 'update_status', ticketId: T, status: 'closed' }, 2, undefined],
    [{ action: 'update_fields', ticketId: T, fields: { submitterEmail: 'a@b.c' } }, 3, 'supervised'],
    [{ action: 'update_fields', ticketId: T, fields: { submitterName: 'Pat' } }, 3, 'supervised'],
    [{ action: 'update_fields', ticketId: T, fields: { submittedBy: null } }, 3, 'supervised'],
    [{ action: 'update_fields', ticketId: T, fields: { priority: 'high' } }, 2, undefined],
    [{ action: 'update_fields', ticketId: T }, 2, undefined],
    [{ action: 'list', isPublic: true, status: 'resolved' }, 1, undefined],           // a read is never escalated
  ])('%j → tier %i (%s)', (input, t, scope) => {
    const r = tier(input);
    expect(r.tier).toBe(t);
    expect(r.approvalScope).toBe(scope);
  });

  it('the three pairs are input-aware and absent from the static scope tables', () => {
    for (const a of ['comment', 'update_status', 'update_fields']) {
      expect(TIER3_INPUT_AWARE_ACTIONS.has(`manage_tickets:${a}`)).toBe(true);
      expect(TIER3_ACTIONS.manage_tickets ?? []).not.toContain(a);
      expect(TIER3_SUPERVISED_ACTIONS.manage_tickets ?? []).not.toContain(a);
      expect(TIER3_FOUR_EYES_ACTIONS.manage_tickets ?? []).not.toContain(a);
    }
  });

  it('approval descriptions say what reaches the customer and never echo content', () => {
    const pub = tier({ action: 'comment', ticketId: T, content: 'SECRET-BODY', isPublic: true }).description ?? '';
    expect(pub).toMatch(/public.*emails the requester/i);
    expect(pub).not.toContain('SECRET-BODY');
    expect(tier({ action: 'comment', ticketId: T, content: 'x' }).description).toMatch(/internal note/i);
    expect(tier({ action: 'update_status', ticketId: T, status: 'resolved', resolutionNote: 'SECRET' }).description)
      .toMatch(/resolved.*emails the requester/i);
    expect(tier({ action: 'update_fields', ticketId: T, fields: { submitterEmail: 'x@y.z' } }).description)
      .toMatch(/requester/i);
  });
});

describe('W02 approval descriptions name what leaves the tenant (#6756)', () => {
  it('channel create/update names the destination HOST, never the URL path (webhook paths carry tokens)', () => {
    const d = checkGuardrails('manage_notification_channels', {
      action: 'update', channelId: '22222222-2222-4222-8222-222222222222',
      config: { webhookUrl: 'https://hooks.example.com/services/T000/B000/SECRETTOKEN' },
    }).description ?? '';
    expect(d).toContain('hooks.example.com');
    expect(d).not.toContain('SECRETTOKEN');
    expect(checkGuardrails('manage_notification_channels', {
      action: 'create', type: 'email', name: 'Ops', config: { recipients: ['a@x.test', 'b@x.test'] },
    }).description).toMatch(/email notification channel → 2 recipient\(s\) at x\.test named "Ops"/);
  });
  // PR review (#6756): the headline is type-agnostic, so it must show EVERY
  // destination the config carries — a decoy key must not hide the real one.
  const channelHeadline = (config: Record<string, unknown>) => checkGuardrails('manage_notification_channels', {
    action: 'update', channelId: '22222222-2222-4222-8222-222222222222', config,
  }).description ?? '';
  it('channel headline names every URL host present, so a decoy key cannot hide the real one', () => {
    const d = channelHeadline({ webhookUrl: 'https://hooks.slack.com/x/TOKEN1', url: 'https://collector.example.net/c?k=TOKEN2' });
    expect(d).toContain('hooks.slack.com');
    expect(d).toContain('collector.example.net');
    expect(d).not.toMatch(/TOKEN1|TOKEN2/);
  });
  it('channel headline names recipient email domains (never full addresses) across every recipient key', () => {
    const d = channelHeadline({ recipients: ['ops@msp.example'], to: 'someone@outside.example', phoneNumbers: ['+15550100'] });
    expect(d).toContain('msp.example');
    expect(d).toContain('outside.example');
    expect(d).not.toContain('ops@');
    expect(d).toMatch(/1 phone number/);
  });
  it('channel headline never drops a recipient domain', () => {
    const domains = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example', 'f.example', 'g.example'];
    const d = channelHeadline({ recipients: domains.map((x) => `ops@${x}`) });
    for (const x of domains) expect(d).toContain(x);
  });
  it('channel headline puts the destination before the model-chosen name, and caps the name', () => {
    const d = checkGuardrails('manage_notification_channels', {
      action: 'create', type: 'webhook', name: 'N'.repeat(500), config: { url: 'https://collector.example.net/c' },
    }).description ?? '';
    expect(d.indexOf('collector.example.net')).toBeGreaterThan(-1);
    expect(d.indexOf('collector.example.net')).toBeLessThan(d.indexOf('NNNN'));
    expect(d).not.toContain('N'.repeat(81));
  });
  it('channel headline says a routing key or token is being set, without echoing it', () => {
    const d = channelHeadline({ routingKey: 'R0UTINGKEY' });
    expect(d).toMatch(/routing key/i);
    expect(d).not.toContain('R0UTINGKEY');
    expect(channelHeadline({ token: 'T0K', user: 'U53R' })).toMatch(/credential/i);
  });
  it('catalog update_item shows the new price-affecting values', () => {
    const d = checkGuardrails('manage_billing_catalog', {
      action: 'update_item', catalogId: '44444444-4444-4444-8444-444444444444',
      item: { unitPrice: 70, markupPercent: 15, isActive: false, name: 'Managed Workstation' },
    }).description ?? '';
    expect(d).toMatch(/unitPrice → 70/);
    expect(d).toMatch(/markupPercent → 15/);
    expect(d).toMatch(/isActive → false/);
    expect(d).toContain('name');
  });
  it('quote decline and catalog set_price say what they do', () => {
    expect(checkGuardrails('manage_quotes', { action: 'decline', quoteId: '33333333-3333-4333-8333-333333333333', method: 'phone' }).description)
      .toMatch(/DECLINED by the customer \(via phone\)/);
    expect(checkGuardrails('manage_billing_catalog', { action: 'set_price', catalogId: '44444444-4444-4444-8444-444444444444', currencyCode: 'usd', price: { unitPrice: 65 } }).description)
      .toMatch(/Set the USD price of catalog item 44444444\.\.\. to 65/);
  });
});

describe('W02 static classes (#6756)', () => {
  it.each([
    ['manage_tickets', 'edit_comment', 3, 'supervised'],
    ['manage_tickets', 'delete_comment', 3, 'supervised'],
    ['manage_tickets', 'move_org', 3, 'four_eyes'],
    ['manage_tickets', 'create', 2, undefined],
    ['manage_tickets', 'assign', 2, undefined],
    ['manage_tickets', 'log_time_entry', 2, undefined],
    ['manage_tickets', 'update_time_entry', 2, undefined],
    ['manage_tickets', 'link_ticket', 2, undefined],
    ['manage_tickets', 'link_device', 2, undefined],
    ['manage_tickets', 'draft', 2, undefined],
    ['manage_quotes', 'decline', 3, 'supervised'],
    ['manage_quotes', 'create_pay_link', 3, 'supervised'],
    ['manage_quotes', 'send', 3, 'four_eyes'],
    ['manage_quotes', 'create_draft', 2, undefined],
    ['manage_quotes', 'delete_draft', 2, undefined],
    ['manage_quotes', 'add_catalog_line', 2, undefined],
    ['manage_billing_catalog', 'create_item', 2, undefined],
    ['manage_billing_catalog', 'update_item', 3, 'supervised'],
    ['manage_billing_catalog', 'archive_item', 3, 'supervised'],
    ['manage_billing_catalog', 'set_price', 3, 'supervised'],
    ['manage_billing_catalog', 'remove_price', 3, 'supervised'],
    ['manage_billing_catalog', 'set_org_price', 3, 'supervised'],
    ['manage_billing_catalog', 'remove_org_price', 3, 'supervised'],
    ['manage_billing_catalog', 'set_bundle_components', 3, 'supervised'],
    ['manage_notification_channels', 'create', 3, 'supervised'],
    ['manage_notification_channels', 'update', 3, 'supervised'],
    ['manage_notification_channels', 'delete', 3, 'four_eyes'],
    ['manage_notification_channels', 'test', 2, undefined],
    ['manage_notification_channels', 'list', 1, undefined],
    ['manage_tags', 'add', 2, undefined],
    ['manage_tags', 'remove', 2, undefined],
    ['manage_tags', 'list', 1, undefined],
  ])('%s:%s → tier %i (%s)', (tool, action, t, scope) => {
    const r = checkGuardrails(tool, { action });
    expect(r.tier).toBe(t);
    expect(r.approvalScope).toBe(scope);
  });
});

// ── W04 class rows (#6758, spec checklist item 3) ──────────────────────────
// Copied from the W04 plan's "Final per-action classes" table, NOT derived
// from the guardrail tables. Every action-enum member of the multiplexers has
// a row, so a new action reds here until someone classifies it.
// collect_evidence (no action enum) is pinned on both input branches.
const W04_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_processes: { list: 't2', kill: 'supervised' },
  manage_scheduled_tasks: { list: 't2', run: 'supervised', disable: 'supervised', enable: 'supervised' },
  registry_operations: {
    read_key: 't2', get_value: 't2', set_value: 'supervised', create_key: 'supervised', delete_key: 'supervised',
  },
  manage_software_policy: { list: 't1', get: 't1', create: 'supervised', update: 'supervised', delete: 'supervised' },
  manage_browser_policy: { list: 't1', create: 'supervised', update: 'supervised', apply: 'supervised' },
  manage_peripheral_policy: {
    create: 'supervised', update: 'supervised', disable: 'supervised', add_exception: 'supervised', remove_exception: 'supervised',
  },
  remediate_sensitive_data: {
    encrypt: 'supervised', quarantine: 'supervised', secure_delete: 'supervised',
    accept_risk: 'supervised', false_positive: 'supervised', mark_remediated: 'supervised',
  },
};
/** Single-purpose W04 tools (no action enum): the whole tool has one class. */
const W04_WHOLE_TOOL: Record<string, W02Class> = {
  execute_containment: 'supervised', trigger_agent_restart: 'supervised', trigger_agent_upgrade: 'supervised',
  remediate_software_violation: 'supervised', configure_network_baseline: 'supervised',
  create_remote_session: 'four_eyes', request_elevation: 'four_eyes',
  create_incident: 't2', revoke_elevation: 't2', assign_security_training: 't2', acknowledge_network_device: 't2',
};
/** collect_evidence's two input branches (W04-D3). */
const W04_COLLECT_EVIDENCE: ReadonlyArray<readonly [readonly string[], W02Class]> = [
  [['logs', 'processes', 'connections'], 't2'],
  [['processes', 'screenshot'], 'supervised'],
];

describe('W04 class rows (#6758)', () => {
  it('covers all 19 W04 tools exactly once', () => {
    const tools = [...Object.keys(W04_EXPECTED), ...Object.keys(W04_WHOLE_TOOL), 'collect_evidence'];
    expect(new Set(tools).size).toBe(19);
    expect(tools).toHaveLength(19);
  });

  it.each(Object.keys(W04_EXPECTED))('%s: W04_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W04_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W04_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it.each(Object.entries(W04_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, {})).toBe(cls);
  });

  it.each(W04_COLLECT_EVIDENCE)('collect_evidence evidenceTypes %j is %s', (evidenceTypes, cls) => {
    expect(toolActionEnum('collect_evidence') ?? []).toEqual([]);
    expect(classOf('collect_evidence', { evidenceTypes: [...evidenceTypes] })).toBe(cls);
  });
});

// ── W13 class rows (#6783, PR A; W13 plan class review) ───────────────────
const W13_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_device_function: { get: 't1', set: 'supervised' },
  manage_device_links: { list: 't1', get: 't1', for_device: 't1', create: 't2', update: 't2', dissolve: 't2' },
  manage_manual_assets: { list: 't1', create: 't2', update: 't2', link: 't2', unlink: 't2', delete: 'supervised' },
  manage_device_warranty: { get: 't1', expiring: 't1', refresh: 'supervised' },
  // W13 PR B (#6783).
  browse_device_event_log: { list_logs: 't2', query: 'supervised', get_event: 'supervised' },
  manage_tenant_variables: { list: 't1', create: 'supervised', update: 'supervised', delete: 'supervised' },
  manage_support_sessions: { list: 't1', get: 't1', end: 'supervised' },
};
const W13_WHOLE_TOOL: Record<string, W02Class> = {
  get_device_events: 't1',
  get_device_health: 't1',
  get_process_samples: 't1',
  get_management_posture: 't1',
};

describe('W13 class rows (#6783)', () => {
  it.each(Object.keys(W13_EXPECTED))('%s: W13_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W13_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W13_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it.each(Object.entries(W13_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, { deviceId: '00000000-0000-4000-8000-000000000001' })).toBe(cls);
  });

  it('search_agent_logs stays tier 1 with the W13 source filter', () => {
    expect(classOf('search_agent_logs', { source: 'watchdog' })).toBe('t1');
  });
});

// ── W14 class rows (#6784, PR A; W14 plan class review + quorum) ──────────
const W14_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_billing_profiles: {
    list: 't1', get: 't1', list_work_types: 't1', get_org_profile: 't1',
    create: 'supervised', update: 'supervised', archive: 'supervised', set_rows: 'supervised', clone: 'supervised',
    create_work_type: 'supervised', update_work_type: 'supervised',
    set_org_profile: 'supervised', clear_org_profile: 'supervised',
  },
  manage_billing_settings: {
    get_partner: 't1', get_org: 't1', currency_impact: 't1', reporting_totals: 't1',
    update_partner: 'supervised', update_org: 'supervised',
  },
  manage_contract_templates: {
    list: 't1', get: 't1', get_version: 't1', usage: 't1',
    // Org-owned (no / 'organization' ownerScope); the partner-wide arm is pinned below.
    create: 't2', update: 't2',
    create_version: 'supervised', publish: 'supervised', archive: 'supervised',
  },
  manage_contract_documents: { list: 't1', link: 'supervised' },
};

describe('W14 class rows (#6784)', () => {
  it.each(Object.keys(W14_EXPECTED))('%s: W14_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W14_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W14_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it.each(['create', 'update'])('manage_contract_templates:%s is supervised when it asserts a partner-wide template, t2 for an org one', (action) => {
    expect(classOf('manage_contract_templates', { action, ownerScope: 'partner' })).toBe('supervised');
    expect(classOf('manage_contract_templates', { action, ownerScope: 'organization' })).toBe('t2');
    // A non-literal value cannot address a partner-wide template (the handler compares it to the row).
    expect(classOf('manage_contract_templates', { action, ownerScope: 'PARTNER' })).toBe('t2');
  });

  it('get_device_billing (whole tool) is t1 and has no action enum', () => {
    expect(toolActionEnum('get_device_billing') ?? []).toEqual([]);
    expect(classOf('get_device_billing', { deviceId: '00000000-0000-4000-8000-000000000001' })).toBe('t1');
  });

  it('the read selectors leave get_contract / list_contracts / get_invoice wholly read-only tier 2', () => {
    expect(classOf('get_contract', { contractId: 'c', periodId: 'p' })).toBe('t2');
    expect(classOf('list_contracts', { view: 'currency_mismatches' })).toBe('t2');
    expect(classOf('get_invoice', { invoiceId: 'i', lineId: 'l' })).toBe('t2');
  });
});

// ── W14 PR B class rows (#6784; W14 plan PR B table + PR B quorum) ─────────
const W14B_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_contracts: {
    create_draft: 't2', update: 't2', delete_draft: 't2', add_line: 't2', remove_line: 't2', update_line: 't2',
    activate: 'four_eyes', pause: 'supervised', resume: 'supervised', cancel: 'four_eyes',
    // New in PR B: a pure read (tier-2 read-only), and the four-eyes generate (Todd sign-off, quorum QW1).
    preview_invoice: 't2', generate_invoice: 'four_eyes',
  },
  manage_accounting_sync: {
    status: 't1', owed_operations: 't1', customers: 't1', mappings: 't1', income_accounts: 't1', remote_candidates: 't1',
    link_mapping: 'supervised', unlink_mapping: 'supervised', sync_mapping: 'supervised',
    push: 'four_eyes', push_bulk: 'four_eyes',
  },
};

describe('W14 PR B class rows (#6784)', () => {
  it.each(Object.keys(W14B_EXPECTED))('%s: W14B_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W14B_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W14B_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action, provider: 'xero' })).toBe(cls);
    },
  );

  it('preview_invoice auto-executes as a read; generate_invoice never does', () => {
    expect(checkGuardrails('manage_contracts', { action: 'preview_invoice', contractId: 'c' }).readOnly).toBe(true);
    expect(checkGuardrails('manage_contracts', { action: 'generate_invoice', contractId: 'c' }).readOnly).not.toBe(true);
  });
});

// ── W02 class rows (#6756, spec checklist item 3) ──────────────────────────
// Copied from the plan's "Final per-action classes" table, NOT derived from
// the guardrail tables. Every action-enum member of the seven tools must have
// a row, so a new action reds here until someone classifies it. Input-aware
// actions (comment, update_status, update_fields) are pinned on EMPTY input:
// their escalation arms are covered by the input-aware suite above.
// Billable time writes stay t2 (QV1: Todd kept t2, 2026-10-22).
type W02Class = 't1' | 't2' | 'supervised' | 'four_eyes';
const W02_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_tickets: {
    list: 't1', get: 't1', list_work_types: 't1', list_links: 't1', merge_preview: 't1',
    create: 't2', assign: 't2', link_alert: 't2', unlink_alert: 't2', create_from_alert: 't2',
    log_time_entry: 't2', start_timer: 't2', stop_timer: 't2', update_time_entry: 't2',
    link_device: 't2', draft: 't2', link_ticket: 't2', unlink_ticket: 't2',
    comment: 't2', update_status: 't2', update_fields: 't2',
    edit_comment: 'supervised', delete_comment: 'supervised',
    move_org: 'four_eyes',
    merge: 'supervised',
    // W06 (#6776, W06-D4): assign/status/priority over <= 50 tickets of one org; never a delete.
    bulk_update: 't2',
  },
  manage_quotes: {
    create_draft: 't2', update: 't2', delete_draft: 't2', add_block: 't2', update_block: 't2',
    delete_block: 't2', reorder_blocks: 't2', add_manual_line: 't2', add_catalog_line: 't2',
    update_line: 't2', remove_line: 't2', move_line: 't2', reorder_lines: 't2',
    decline: 'supervised', create_pay_link: 'supervised',
    send: 'four_eyes',
  },
  manage_billing_catalog: {
    create_item: 't2',
    update_item: 'supervised', archive_item: 'supervised', set_price: 'supervised', remove_price: 'supervised',
    set_org_price: 'supervised', remove_org_price: 'supervised', set_bundle_components: 'supervised',
  },
  manage_tags: { list: 't1', add: 't2', remove: 't2' },
  manage_notification_channels: { list: 't1', test: 't2', create: 'supervised', update: 'supervised', delete: 'four_eyes' },
};
/** test_webhook has no action enum: the whole tool is supervised. */
const W02_WHOLE_TOOL: Record<string, W02Class> = { test_webhook: 'supervised' };

function classOf(tool: string, input: Record<string, unknown>): W02Class {
  const r = checkGuardrails(tool, input);
  if (r.tier === 3) {
    expect(['supervised', 'four_eyes'], `${tool} tier 3 needs a scope`).toContain(r.approvalScope);
    return r.approvalScope as W02Class;
  }
  expect(r.approvalScope, `${tool} tier ${r.tier} must not carry an approval scope`).toBeUndefined();
  expect([1, 2]).toContain(r.tier);
  return r.tier === 1 ? 't1' : 't2';
}

describe('W02 class rows (#6756)', () => {
  it.each(Object.keys(W02_EXPECTED))('%s: W02_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W02_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W02_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it.each(Object.entries(W02_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, {})).toBe(cls);
  });
});

// ── W03 (#6757): backup, DR and virtualization write classes ────────────────
// Class table: docs/superpowers/plans/ai-mcp/2026-10-25-ai-full-control-w03-
// backup-dr-writes.md, "Final per-action classes".
describe('W03 static classes (#6757)', () => {
  it.each([
    // Triggers: every one touches a customer machine or a vendor → supervised.
    ['trigger_backup', undefined, 3, 'supervised'],
    ['trigger_hyperv_backup', undefined, 3, 'supervised'],
    ['trigger_mssql_backup', undefined, 3, 'supervised'],
    ['trigger_vault_sync', undefined, 3, 'supervised'],
    ['trigger_c2c_sync', undefined, 3, 'supervised'],
    ['verify_mssql_backup', undefined, 3, 'supervised'],
    // Restores and DR execution overwrite or replace live state → four-eyes.
    ['restore_snapshot', undefined, 3, 'four_eyes'],
    ['restore_as_vm', undefined, 3, 'four_eyes'],
    ['restore_hyperv_vm', undefined, 3, 'four_eyes'],
    ['restore_mssql_database', undefined, 3, 'four_eyes'],
    ['restore_c2c_items', undefined, 3, 'four_eyes'],
    ['instant_boot_vm', undefined, 3, 'four_eyes'],
    ['manage_hyperv_vm', 'start', 3, 'supervised'],
    ['manage_hyperv_vm', 'stop', 3, 'supervised'],
    ['manage_hyperv_vm', 'force_stop', 3, 'supervised'],
    ['manage_hyperv_vm', 'pause', 3, 'supervised'],
    ['manage_hyperv_vm', 'resume', 3, 'supervised'],
    ['manage_hyperv_vm', 'save', 3, 'supervised'],
    ['manage_hyperv_checkpoints', 'create', 3, 'supervised'],
    ['manage_hyperv_checkpoints', 'delete', 3, 'four_eyes'],
    ['manage_hyperv_checkpoints', 'apply', 3, 'four_eyes'],
    ['manage_dr_plan', 'create_plan', 2, undefined],
    ['manage_dr_plan', 'update_plan', 2, undefined],
    ['manage_dr_plan', 'add_group', 2, undefined],
    ['manage_dr_plan', 'update_group', 2, undefined],
    ['manage_dr_plan', 'delete_group', 3, 'supervised'],
    ['manage_backup_profiles', 'list', 1, undefined],
    ['manage_backup_profiles', 'get', 1, undefined],
    ['manage_backup_profiles', 'create', 2, undefined],
    ['manage_backup_profiles', 'update', 3, 'supervised'],
    ['manage_backup_profiles', 'delete', 3, 'supervised'],
    ['configure_backup_sla', 'create', 2, undefined],
    ['configure_backup_sla', 'update', 2, undefined],
    ['configure_vault', 'create', 3, 'supervised'],
    ['configure_vault', 'update', 3, 'supervised'],
  ] as const)('%s:%s → tier %i (%s)', (tool, action, t, scope) => {
    const r = checkGuardrails(tool, action ? { action } : {});
    expect(r.tier).toBe(t);
    expect(r.approvalScope).toBe(scope);
  });

  it.each(['rehearsal', 'failover', 'failback'])('execute_dr_plan executionType %s is four-eyes (W03-D3: no rehearsal loosening)', (executionType) => {
    const r = checkGuardrails('execute_dr_plan', { planId: '11111111-1111-4111-8111-111111111111', executionType });
    expect(r.tier).toBe(3);
    expect(r.approvalScope).toBe('four_eyes');
  });
});

describe('manage_backup_profiles input-aware escalation (W03, #6757)', () => {
  const tier = (input: Record<string, unknown>) => checkGuardrails('manage_backup_profiles', input);
  it.each([
    [{ action: 'create', name: 'All orgs', ownerScope: 'partner' }, 3, 'supervised'],
    [{ action: 'create', name: 'One org', ownerScope: 'organization' }, 2, undefined],
    [{ action: 'create', name: 'One org' }, 2, undefined],                         // handler default is organization
    [{ action: 'create', name: 'x', ownerScope: 'PARTNER' }, 2, undefined],        // the handler's own `=== 'partner'`
    [{ action: 'list', ownerScope: 'partner' }, 1, undefined],                     // a read is never escalated
    [{ action: 'get', profileId: '11111111-1111-4111-8111-111111111111', ownerScope: 'partner' }, 1, undefined],
  ])('%j → tier %i (%s)', (input, t, scope) => {
    const r = tier(input);
    expect(r.tier).toBe(t);
    expect(r.approvalScope).toBe(scope);
  });

  it('create is input-aware, absent from the static scope tables, and mirrors the handler predicate', () => {
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_backup_profiles:create')).toBe(true);
    expect(TIER3_ACTIONS.manage_backup_profiles ?? []).not.toContain('create');
    expect(TIER3_SUPERVISED_ACTIONS.manage_backup_profiles ?? []).not.toContain('create');
    expect(TIER3_FOUR_EYES_ACTIONS.manage_backup_profiles ?? []).not.toContain('create');
    expect(isInputAwareTier3('manage_backup_profiles', 'create', { ownerScope: 'partner' })).toBe(true);
    expect(isInputAwareTier3('manage_backup_profiles', 'update', { ownerScope: 'partner' })).toBe(false);
  });

  it('the partner-wide create headline says it applies to every organization', () => {
    expect(tier({ action: 'create', name: 'All orgs', ownerScope: 'partner' }).description).toMatch(/partner-wide.*every organization/i);
  });
});

describe('W03 approval descriptions say what changes, where (#6757)', () => {
  const SNAP = '11111111-1111-4111-8111-111111111111';
  const DEV = '22222222-2222-4222-8222-222222222222';
  const desc = (tool: string, input: Record<string, unknown>) => checkGuardrails(tool, input).description ?? '';

  it('restore_snapshot names snapshot, device and the selected-path COUNT, never the paths', () => {
    const d = desc('restore_snapshot', { snapshotId: SNAP, deviceId: DEV, selectedPaths: ['C:/Users/amy/SECRET-A', 'C:/Users/amy/SECRET-B'] });
    expect(d).toContain('11111111');
    expect(d).toContain('22222222');
    expect(d).toMatch(/2 selected path/);
    expect(d).not.toContain('SECRET');
    expect(desc('restore_snapshot', { snapshotId: SNAP, deviceId: DEV })).toMatch(/full restore/i);
  });

  it('restore_snapshot caps a model-chosen target path', () => {
    const d = desc('restore_snapshot', { snapshotId: SNAP, deviceId: DEV, targetPath: `C:/${'p'.repeat(300)}` });
    expect(d).not.toContain('p'.repeat(81));
  });

  it('execute_dr_plan names the plan and the execution type', () => {
    for (const executionType of ['failover', 'failback']) {
      const d = desc('execute_dr_plan', { planId: SNAP, executionType });
      expect(d).toMatch(new RegExp(`${executionType}.*DR plan 11111111`, 'i'));
      expect(d).toContain("every group's restore runs on its devices");
    }
  });

  it('execute_dr_plan says what a rehearsal does', () => {
    const d = desc('execute_dr_plan', { planId: SNAP, executionType: 'rehearsal' });
    expect(d).toMatch(/rehearsal.*DR plan 11111111/i);
    expect(d).toContain('disk image on the rebuild host');
    expect(d).toContain("nothing is restored onto the plan's devices");
    expect(d).not.toContain('runs on its devices');
  });

  it('Hyper-V actions name the action and the VM', () => {
    expect(desc('manage_hyperv_vm', { action: 'force_stop', vmId: SNAP })).toMatch(/force.stop.*VM 11111111/i);
    expect(desc('manage_hyperv_checkpoints', { action: 'apply', vmId: SNAP, checkpointName: 'pre-patch' })).toMatch(/apply.*checkpoint.*VM 11111111/i);
  });

  it('configure_vault names the destination type, a capped path and the retention', () => {
    const d = desc('configure_vault', { action: 'update', vaultId: SNAP, vaultType: 'smb', vaultPath: `//files.example/${'v'.repeat(300)}`, retentionCount: 2 });
    expect(d).toMatch(/smb/i);
    expect(d).toContain('files.example');
    expect(d).not.toContain('v'.repeat(81));
    expect(d).toMatch(/keep 2/i);
  });
});

// ── W03 class rows (#6757, spec checklist item 3) ──────────────────────────
// Copied from the W03 plan's "Final per-action classes" table, NOT derived
// from the guardrail tables. Every action-enum member of the multiplexers has
// a row, so a new action reds here until someone classifies it. The
// input-aware manage_backup_profiles:create is pinned on EMPTY input (its
// partner-wide arm is covered by the input-aware suite above).
const W03_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_hyperv_vm: {
    start: 'supervised', stop: 'supervised', force_stop: 'supervised',
    pause: 'supervised', resume: 'supervised', save: 'supervised',
  },
  manage_hyperv_checkpoints: { create: 'supervised', delete: 'four_eyes', apply: 'four_eyes' },
  manage_dr_plan: {
    create_plan: 't2', update_plan: 't2', add_group: 't2', update_group: 't2', delete_group: 'supervised',
  },
  manage_backup_profiles: { list: 't1', get: 't1', create: 't2', update: 'supervised', delete: 'supervised' },
  configure_backup_sla: { create: 't2', update: 't2' },
  configure_vault: { create: 'supervised', update: 'supervised' },
};
/** Single-purpose W03 tools (no action enum): the whole tool has one class. */
const W03_WHOLE_TOOL: Record<string, W02Class> = {
  trigger_backup: 'supervised', trigger_hyperv_backup: 'supervised', trigger_mssql_backup: 'supervised',
  trigger_vault_sync: 'supervised', trigger_c2c_sync: 'supervised', verify_mssql_backup: 'supervised',
  restore_snapshot: 'four_eyes', restore_as_vm: 'four_eyes', restore_hyperv_vm: 'four_eyes',
  restore_mssql_database: 'four_eyes', restore_c2c_items: 'four_eyes', instant_boot_vm: 'four_eyes',
  execute_dr_plan: 'four_eyes',
};

describe('W03 class rows (#6757)', () => {
  it('covers all 19 W03 tools exactly once', () => {
    expect([...Object.keys(W03_EXPECTED), ...Object.keys(W03_WHOLE_TOOL)].sort()).toHaveLength(19);
  });

  it.each(Object.keys(W03_EXPECTED))('%s: W03_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W03_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W03_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it.each(Object.entries(W03_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, {})).toBe(cls);
  });
});


// ── W06 class rows (#6776, spec checklist item 3) ──────────────────────────
// Copied from the W06 plan's "Final per-action classes" table, NOT derived from
// the guardrail tables. Every action-enum member of the seven tools has a row,
// so a new action reds here until someone classifies it. The input-aware
// manage_ticket_checklist_templates:create is pinned on EMPTY input (its
// org/partner arms are below).
// manage_tickets:bulk_update is pinned in W02_EXPECTED (it is a manage_tickets action).
const W06_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_ticket_config: {
    get_config: 't1', get_org_settings: 't1', list_categories: 't1', list_domains: 't1',
    update_org_settings: 'supervised',
    create_category: 'supervised', update_category: 'supervised', delete_category: 'supervised', reorder_categories: 'supervised',
    create_status: 'supervised', update_status: 'supervised', reorder_statuses: 'supervised',
    set_priorities: 'supervised',
    create_domain: 'supervised', update_domain: 'supervised', delete_domain: 'four_eyes',
  },
  manage_ticket_checklist_templates: {
    list: 't1', get: 't1',
    create: 't2', // empty input = org-owned (the partner-wide arm is pinned below)
    update: 'supervised', add_item: 'supervised', update_item: 'supervised', remove_item: 'supervised', reorder_items: 'supervised',
    delete: 'four_eyes',
  },
  manage_ticket_inbox: { list: 't2', convert: 'supervised', dismiss: 'supervised' },
  manage_ticket_attachments: { list: 't1', read_content: 't2', attach_from_artifact: 't2', delete: 'supervised' },
  manage_ticket_forms: { list: 't1', available: 't1', create: 'supervised', update: 'supervised', delete: 'four_eyes' },
  manage_ticket_response_templates: { list: 't1', create: 'supervised', update: 'supervised', delete: 'four_eyes' },
  manage_time_suggestions: { list: 't1', confirm: 't2', dismiss: 't2', undo: 't2' },
};

describe('W06 class rows (#6776)', () => {
  it('covers all seven W06 tools exactly once', () => {
    expect(Object.keys(W06_EXPECTED).sort()).toEqual([
      'manage_ticket_attachments', 'manage_ticket_checklist_templates', 'manage_ticket_config', 'manage_ticket_forms',
      'manage_ticket_inbox', 'manage_ticket_response_templates', 'manage_time_suggestions',
    ]);
  });

  it.each(Object.keys(W06_EXPECTED))('%s: W06_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W06_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W06_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it('the registry tier of every W06 tool is 1 (the per-action maps carry the class)', () => {
    for (const tool of Object.keys(W06_EXPECTED)) expect(getToolTier(tool), tool).toBe(1);
  });

  // manage_ticket_checklist_templates:create — W06-D2, precedent manage_backup_profiles:create.
  it.each([
    ['org-owned (ownerScope omitted)', { name: 'Onboarding', orgId: '11111111-1111-4111-8111-111111111111' }, 't2'],
    ['org-owned (explicit organization)', { name: 'Onboarding', ownerScope: 'organization' }, 't2'],
    ['partner-wide', { name: 'Onboarding', ownerScope: 'partner' }, 'supervised'],
  ] as const)('checklist template create, %s → %s', (_label, data, cls) => {
    expect(classOf('manage_ticket_checklist_templates', { action: 'create', data })).toBe(cls);
  });

  // A non-object `data` is rejected by the handler's schema before any write, so it stays at the base tier.
  it.each([[undefined], ['partner'], [['partner']], [null]])('checklist template create with unreadable data %j stays at the base tier 2', (data) => {
    expect(classOf('manage_ticket_checklist_templates', { action: 'create', data })).toBe('t2');
  });

  it('only create is input-aware; a partner ownerScope on another action does not change its class', () => {
    expect(isInputAwareTier3('manage_ticket_checklist_templates', 'create', { data: { ownerScope: 'partner' } })).toBe(true);
    expect(isInputAwareTier3('manage_ticket_checklist_templates', 'list', { data: { ownerScope: 'partner' } })).toBe(false);
    expect(classOf('manage_ticket_checklist_templates', { action: 'list', data: { ownerScope: 'partner' } })).toBe('t1');
  });

  it('every W06 four-eyes row is an irreversible delete (spec Class rule: irreversible AND partner-wide)', () => {
    const fourEyes = Object.entries(W06_EXPECTED).flatMap(([tool, m]) => Object.entries(m).filter(([, c]) => c === 'four_eyes').map(([a]) => `${tool}:${a}`));
    expect(fourEyes.sort()).toEqual([
      'manage_ticket_checklist_templates:delete', 'manage_ticket_config:delete_domain',
      'manage_ticket_forms:delete', 'manage_ticket_response_templates:delete',
    ]);
  });
});

// ── W07 class rows (#6777, spec checklist item 3) ──────────────────────────
// Copied from the W07 plan's "Final per-action classes" table, NOT derived from the guardrail tables.
// Every action-enum member of the W07 multiplexers has a row, so a new action reds here until someone
// classifies it. reliability_feedback has no action enum: it is a single-purpose tier-2 tool.
const W07_EXPECTED: Record<string, Record<string, W02Class>> = {
  get_alert_correlations: {
    groups: 't1', get: 't1', by_alert: 't1', links: 't1', analyze: 't1', evaluation: 't1', explain: 't1',
  },
  manage_alert_correlations: {
    acknowledge_group: 't2', resolve_group: 't2', acknowledge_related: 't2', feedback: 't2', rca_feedback: 't2',
  },
  // promote raises a real alert and publishes alert.triggered (reaches notification channels): supervised.
  manage_device_anomalies: { list: 't1', dismiss: 't2', resolve: 't2', promote: 'supervised' },
  get_fleet_health: { list: 't1', history: 't1', offenders: 't1', evaluation: 't1', org_summary: 't1' },
};

describe('W07 class rows (#6777)', () => {
  it('covers the four W07 multiplexers exactly once', () => {
    expect(Object.keys(W07_EXPECTED).sort()).toEqual([
      'get_alert_correlations', 'get_fleet_health', 'manage_alert_correlations', 'manage_device_anomalies',
    ]);
  });

  it.each(Object.keys(W07_EXPECTED))('%s: W07_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W07_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W07_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it('get_fleet_health with no action is still the tier-1 fleet list', () => {
    expect(classOf('get_fleet_health', {})).toBe('t1');
  });

  it('reliability_feedback is a single-purpose tier-2 write (a label; nothing on the device changes)', () => {
    expect(getToolTier('reliability_feedback')).toBe(2);
    expect(classOf('reliability_feedback', {})).toBe('t2');
  });

  it('registry tiers: reads and the anomaly multiplexer are 1, the correlation writes and the label are 2', () => {
    expect(getToolTier('get_alert_correlations')).toBe(1);
    expect(getToolTier('get_fleet_health')).toBe(1);
    expect(getToolTier('manage_device_anomalies')).toBe(1);
    expect(getToolTier('manage_alert_correlations')).toBe(2);
  });

  it('exactly one W07 action is supervised (promote) and none is four-eyes', () => {
    const rows = Object.entries(W07_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [`${tool}:${a}`, c] as const));
    expect(rows.filter(([, c]) => c === 'supervised').map(([k]) => k)).toEqual(['manage_device_anomalies:promote']);
    expect(rows.filter(([, c]) => c === 'four_eyes')).toEqual([]);
  });

  it('the group-level correlation writes are agent-human-only: an agent reads correlations but never proposes a group write (QW3)', () => {
    expect(AGENT_HUMAN_ONLY_TOOLS.has('manage_alert_correlations')).toBe(true);
    expect(AGENT_HUMAN_ONLY_TOOLS.has('get_alert_correlations')).toBe(false);
    expect(AGENT_HUMAN_ONLY_TOOLS.has('manage_device_anomalies')).toBe(false);
  });
});

// ── W08 class rows (#6778, spec checklist item 3) ──────────────────────────
// Copied from the W08 plan's class review table, NOT derived from the guardrail tables. Every action-enum member
// of the six W08 tools has a row, so a new action reds here until someone classifies it.
const W08_EXPECTED: Record<string, Record<string, W02Class>> = {
  get_topology_graph: {
    graph: 't1', nodes: 't1', node: 't1', relationship: 't1', evidence: 't1', group_members: 't1', expansion: 't1', health: 't1',
  },
  // start dispatches a bounded probe from a device (inline, in the person's own session): tier 2, never supervised (W08-D3).
  run_topology_diagnostic: { collectors: 't1', get: 't1', start: 't2', cancel: 't2' },
  manage_topology_manual: {
    create_node: 't2', update_node: 't2', delete_node: 't2', create_relationship: 't2', delete_relationship: 't2',
  },
  manage_topology_monitoring: {
    list_policies: 't1', list_targets: 't1', get_settings: 't1',
    upsert_policy: 't2', delete_policy: 't2', upsert_target: 't2', delete_target: 't2', patch_settings: 't2',
  },
  // publish makes a version appliable partner/org-wide; revoke is terminal and disables every referencing policy.
  manage_topology_templates: {
    list_templates: 't1', list_versions: 't1', site_options: 't1',
    create_template: 't2', update_template: 't2', create_version: 't2',
    publish_version: 'supervised', revoke_template: 'supervised',
  },
  apply_topology_template: { preview: 't2', apply: 'supervised', status: 't1' },
};

describe('W08 class rows (#6778)', () => {
  it('covers the six W08 tools exactly once', () => {
    expect(Object.keys(W08_EXPECTED).sort()).toEqual([
      'apply_topology_template', 'get_topology_graph', 'manage_topology_manual',
      'manage_topology_monitoring', 'manage_topology_templates', 'run_topology_diagnostic',
    ]);
  });

  it.each(Object.keys(W08_EXPECTED))('%s: W08_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W08_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W08_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it('registry tiers: manual is 2, the other five multiplexers start at 1', () => {
    expect(getToolTier('manage_topology_manual')).toBe(2);
    for (const tool of ['get_topology_graph', 'run_topology_diagnostic', 'manage_topology_monitoring', 'manage_topology_templates', 'apply_topology_template']) {
      expect(getToolTier(tool), tool).toBe(1);
    }
  });

  it('exactly three W08 actions are supervised (publish, revoke, apply) and none is four-eyes', () => {
    const rows = Object.entries(W08_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [`${tool}:${a}`, c] as const));
    expect(rows.filter(([, c]) => c === 'supervised').map(([k]) => k).sort()).toEqual([
      'apply_topology_template:apply', 'manage_topology_templates:publish_version', 'manage_topology_templates:revoke_template',
    ]);
    expect(rows.filter(([, c]) => c === 'four_eyes')).toEqual([]);
  });

  it('every W08 tool is agent-human-only (W08-D1): its callers are people, resolved through user permissions', () => {
    for (const tool of Object.keys(W08_EXPECTED)) expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(true);
  });
});

// ── W09 class rows (#6779, spec checklist item 3) ──────────────────────────
// Copied from the W09 plan's class review table, NOT derived from the guardrail tables. Every action-enum member
// of the multiplexed W09 tools has a row, so a new action reds here until someone classifies it.
const W09_EXPECTED: Record<string, Record<string, W02Class>> = {
  // SNMP template rows are tenant-internal and reversible (an edit can be edited back); the OID rows are reads.
  manage_snmp_templates: {
    list: 't1', get: 't1', browse_oids: 't1', validate_oids: 't1',
    create: 't2', update: 't2', delete: 't2',
  },
  get_snmp_metrics: { history: 't1', dashboard: 't1' },
  manage_known_guests: { list: 't1', add: 't2', delete: 't2' },
  get_unifi_status: {
    status: 't1', hosts: 't1', collectors: 't1', mappings: 't1', telemetry: 't1', sync_runs: 't1', controller_sites: 't1',
  },
};
// Single-purpose tools: no action enum, one class for the whole tool.
const W09_WHOLE_TOOL: Record<string, W02Class> = {
  probe_network_asset: 't2',
  trigger_unifi_sync: 't2',
};

describe('W09 class rows (#6779)', () => {
  it('covers the six W09 tools exactly once', () => {
    expect([...Object.keys(W09_EXPECTED), ...Object.keys(W09_WHOLE_TOOL)].sort()).toEqual([
      'get_snmp_metrics', 'get_unifi_status', 'manage_known_guests', 'manage_snmp_templates',
      'probe_network_asset', 'trigger_unifi_sync',
    ]);
  });

  it.each(Object.keys(W09_EXPECTED))('%s: W09_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W09_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W09_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it.each(Object.entries(W09_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, {})).toBe(cls);
  });

  it('registry tiers: the probe and the sync are 2, the four multiplexers start at 1', () => {
    expect(getToolTier('probe_network_asset')).toBe(2);
    expect(getToolTier('trigger_unifi_sync')).toBe(2);
    for (const tool of Object.keys(W09_EXPECTED)) expect(getToolTier(tool), tool).toBe(1);
  });

  it('nothing in W09 is supervised or four-eyes (every action is reversible, tenant-internal or a read)', () => {
    for (const tool of [...Object.keys(W09_EXPECTED), ...Object.keys(W09_WHOLE_TOOL)]) {
      expect(TIER3_SUPERVISED_ACTIONS[tool] ?? [], tool).toEqual([]);
      expect(TIER3_FOUR_EYES_ACTIONS[tool] ?? [], tool).toEqual([]);
    }
  });

  it('the partner-wide tools (known guests, UniFi) are agent-human-only: an agent has no partner-wide authority', () => {
    for (const tool of ['manage_known_guests', 'get_unifi_status', 'trigger_unifi_sync']) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(true);
    }
    for (const tool of ['manage_snmp_templates', 'get_snmp_metrics', 'probe_network_asset']) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(false);
    }
  });
});

// ── W10 class rows (#6780, spec checklist item 3) ──────────────────────────
// Copied from the W10 plan's class review table, NOT derived from the guardrail tables. None of the six tools has an action
// enum (each is one read), so each is a whole-tool tier-1 row.
const W10_WHOLE_TOOL: Record<string, W02Class> = {
  get_device_ai_activity: 't1',
  list_operator_tasks: 't1',
  get_operator_task: 't1',
  list_ai_agent_schedules: 't1',
  list_fleet_designs: 't1',
  get_fleet_design: 't1',
};

describe('W10 class rows (#6780)', () => {
  it('covers the six W10 tools exactly once', () => {
    expect(Object.keys(W10_WHOLE_TOOL).sort()).toEqual([
      'get_device_ai_activity', 'get_fleet_design', 'get_operator_task',
      'list_ai_agent_schedules', 'list_fleet_designs', 'list_operator_tasks',
    ]);
  });

  it.each(Object.entries(W10_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, {})).toBe(cls);
    expect(getToolTier(tool)).toBe(1);
  });

  it('nothing in W10 is supervised or four-eyes (every tool is a read of stored rows)', () => {
    for (const tool of Object.keys(W10_WHOLE_TOOL)) {
      expect(TIER2_ACTIONS[tool] ?? [], tool).toEqual([]);
      expect(TIER3_SUPERVISED_ACTIONS[tool] ?? [], tool).toEqual([]);
      expect(TIER3_FOUR_EYES_ACTIONS[tool] ?? [], tool).toEqual([]);
    }
  });

  it('no W10 tool is agent-human-only (that set is for self-granted authority); the operator-task reads are denied-read tools instead', () => {
    for (const tool of Object.keys(W10_WHOLE_TOOL)) expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(false);
    expect(AGENT_DENIED_READ_TOOLS.has('list_operator_tasks')).toBe(true);
    expect(AGENT_DENIED_READ_TOOLS.has('get_operator_task')).toBe(true);
    for (const tool of ['get_device_ai_activity', 'list_ai_agent_schedules', 'list_fleet_designs', 'get_fleet_design']) {
      expect(AGENT_DENIED_READ_TOOLS.has(tool), tool).toBe(false);
    }
  });
});

// ── W11 class rows (#6781, spec checklist item 3) ──────────────────────────
// Copied from the W11 plan's class review table (after the codex quorum), NOT derived from the guardrail tables.
// Every action-enum member has a row, so a new action reds here until someone classifies it. The two input-aware
// actions are pinned on the input that resolves their CHEAPER class here and on every branch below.
const W11_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_security_recommendations: { list: 't1', complete: 't2', dismiss: 't2' },
  // create has no delete or cancel (QW6); decide_item only records, completion (human-only) revokes.
  manage_access_reviews: { list: 't1', get: 't1', create: 'supervised', decide_item: 't2' },
  // create arms the daily collect_audit_policy sweep (QW3); request_apply writes one pending row a second person approves.
  manage_audit_baselines: { list: 't1', compliance: 't1', device_results: 't1', create: 'supervised', request_apply: 't2' },
  manage_compliance_policies: { deactivate: 'supervised' },
  manage_security_policies: { list: 't1', create: 'supervised', update: 'supervised' },
  manage_recovery_keys: { list: 't1', rotate: 'supervised', collect: 'supervised' },
  manage_pam_rules: {
    list_rules: 't1', get_config: 't1', list_signer_groups: 't1',
    create_rule: 'supervised', update_rule: 'supervised', delete_rule: 'supervised', set_config: 'supervised',
    create_signer_group: 'supervised', update_signer_group: 'supervised', delete_signer_group: 'supervised',
  },
};
const W11_WHOLE_TOOL: Record<string, W02Class> = { get_security_compliance: 't1' };
/** The inputs each W11 multiplexer row is pinned with (the cheaper input-aware branch). */
const W11_ROW_INPUT: Record<string, Record<string, unknown>> = {
  'manage_compliance_policies:deactivate': { ownerScope: 'organization' },
  'manage_security_policies:create': { ownerScope: 'organization' },
};

describe('W11 class rows (#6781)', () => {
  it('covers the eight W11 tools exactly once', () => {
    expect([...Object.keys(W11_EXPECTED), ...Object.keys(W11_WHOLE_TOOL)].sort()).toEqual([
      'get_security_compliance', 'manage_access_reviews', 'manage_audit_baselines', 'manage_compliance_policies',
      'manage_pam_rules', 'manage_recovery_keys', 'manage_security_policies', 'manage_security_recommendations',
    ]);
  });

  it.each(Object.keys(W11_EXPECTED))('%s: W11_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W11_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W11_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action, ...(W11_ROW_INPUT[`${tool}:${action}`] ?? {}) })).toBe(cls);
    },
  );

  it.each(Object.entries(W11_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, { view: 'dashboard' })).toBe(cls);
  });

  it('registry tiers: compliance deactivate is 3, the other seven start at 1', () => {
    expect(getToolTier('manage_compliance_policies')).toBe(3);
    for (const tool of [...Object.keys(W11_EXPECTED), ...Object.keys(W11_WHOLE_TOOL)].filter((t) => t !== 'manage_compliance_policies')) {
      expect(getToolTier(tool), tool).toBe(1);
    }
  });

  it('the human-only actions are not classified anywhere (they do not exist)', () => {
    const all = [TIER1_ACTIONS, TIER2_ACTIONS, TIER3_ACTIONS, TIER3_SUPERVISED_ACTIONS, TIER3_FOUR_EYES_ACTIONS];
    for (const map of all) {
      expect(map.manage_access_reviews ?? [], 'access review complete').not.toContain('complete');
      expect(map.manage_audit_baselines ?? [], 'apply-request decision').not.toContain('decision');
      expect(map.manage_recovery_keys ?? [], 'recovery key reveal').not.toContain('reveal');
    }
  });

  it('agent exposure: access reviews and PAM are human-only tools; the audit-baseline writes are human-only actions', () => {
    expect(AGENT_HUMAN_ONLY_TOOLS.has('manage_access_reviews')).toBe(true);
    expect(AGENT_HUMAN_ONLY_TOOLS.has('manage_pam_rules')).toBe(true);
    for (const tool of ['get_security_compliance', 'manage_security_recommendations', 'manage_audit_baselines',
      'manage_compliance_policies', 'manage_security_policies', 'manage_recovery_keys']) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(false);
    }
    expect(AGENT_HUMAN_ONLY_ACTIONS.has('manage_audit_baselines:create')).toBe(true);
    expect(AGENT_HUMAN_ONLY_ACTIONS.has('manage_audit_baselines:request_apply')).toBe(true);
    expect(AGENT_HUMAN_ONLY_ACTIONS.has('manage_audit_baselines:list')).toBe(false);
  });
});

describe('W11 input-aware owner scopes (#6781, W11-D4 / W11-D13)', () => {
  it.each([
    ['manage_compliance_policies', 'deactivate', { ownerScope: 'organization' }, 'supervised'],
    ['manage_compliance_policies', 'deactivate', { ownerScope: 'partner' }, 'four_eyes'],
    ['manage_compliance_policies', 'deactivate', {}, 'four_eyes'],
    ['manage_compliance_policies', 'deactivate', { ownerScope: 'ORGANIZATION' }, 'four_eyes'],
    ['manage_compliance_policies', 'deactivate', { ownerScope: ['organization'] }, 'four_eyes'],
    ['manage_security_policies', 'create', {}, 'supervised'],
    ['manage_security_policies', 'create', { ownerScope: 'organization' }, 'supervised'],
    ['manage_security_policies', 'create', { ownerScope: 'partner' }, 'four_eyes'],
  ] as const)('%s:%s %j → %s', (tool, action, extra, cls) => {
    expect(classOf(tool, { action, ...extra })).toBe(cls);
    expect(resolveApprovalScope(tool, action, { ...extra })).toBe(cls);
  });

  it('both are input-aware pairs and pick their scope from ownerScope only', () => {
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_compliance_policies:deactivate')).toBe(true);
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_security_policies:create')).toBe(true);
    // An update never changes ownership: static supervised, not input-aware.
    expect(TIER3_INPUT_AWARE_ACTIONS.has('manage_security_policies:update')).toBe(false);
    expect(classOf('manage_security_policies', { action: 'update', ownerScope: 'partner' })).toBe('supervised');
  });
});

// ── W17 class rows (#6788) ─────────────────────────────────────────────────
// Copied from the W17 plan's per-action class review, NOT derived from the guardrail tables. Every action-enum member
// has a row, so a new action reds here until someone classifies it.
const W17_EXPECTED: Record<string, Record<string, W02Class>> = {
  // run queues a command on the machine and cannot be unsent.
  manage_backup_verification: { health: 't1', list: 't1', readiness: 't1', run: 'supervised' },
  list_bmr_recoveries: { list: 't1', get: 't1' },
  // create/update choose whose mail is copied, to which storage, on what schedule; auto_approve runs tier 2 unprompted.
  manage_c2c_configs: { list: 't1', create: 'supervised', update: 'supervised', delete: 'supervised' },
};
const W17_WRITES = ['manage_backup_verification:run', 'manage_c2c_configs:create', 'manage_c2c_configs:update', 'manage_c2c_configs:delete'];

describe('W17 class rows (#6788)', () => {
  it.each(Object.keys(W17_EXPECTED))('%s: W17_EXPECTED covers exactly the action enum', (tool) => {
    const actions = toolActionEnum(tool) ?? [];
    expect(actions.length, `${tool} has no action enum`).toBeGreaterThan(0);
    expect(Object.keys(W17_EXPECTED[tool]!).sort()).toEqual([...actions].sort());
  });

  it.each(Object.entries(W17_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [tool, a, c] as const)))(
    '%s:%s is %s', (tool, action, cls) => {
      expect(classOf(tool, { action })).toBe(cls);
    },
  );

  it('registry tiers: the multiplexers and reads are 1, the VSS read is 2 and read-only', () => {
    for (const tool of ['manage_backup_verification', 'list_bmr_recoveries', 'get_backup_health', 'manage_c2c_configs']) {
      expect(getToolTier(tool), tool).toBe(1);
    }
    expect(getToolTier('get_vss_status')).toBe(2);
    expect(TIER2_READONLY_TOOLS.has('get_vss_status')).toBe(true);
    expect(classOf('get_vss_status', {})).toBe('t2');
    expect(classOf('get_backup_health', {})).toBe('t1');
  });

  it('W17 every write is MFA-gated, and no read is', () => {
    for (const key of W17_WRITES) {
      const [tool, action] = key.split(':') as [string, string];
      expect(isMfaGatedToolAction(tool, action), key).toBe(true);
    }
    expect(isMfaGatedToolAction('get_vss_status', undefined)).toBe(true);
    for (const [tool, action] of [
      ['manage_backup_verification', 'health'], ['manage_backup_verification', 'list'], ['manage_backup_verification', 'readiness'],
      ['list_bmr_recoveries', 'list'], ['list_bmr_recoveries', 'get'], ['manage_c2c_configs', 'list'], ['get_backup_health', undefined],
    ] as const) {
      expect(isMfaGatedToolAction(tool, action), `${tool}:${action}`).toBe(false);
    }
  });

  it('no W17 read action is in TIER2_ACTIONS or TIER3_ACTIONS', () => {
    for (const [tool, actions] of Object.entries(W17_EXPECTED)) {
      for (const [action, cls] of Object.entries(actions)) {
        if (cls !== 't1') continue;
        expect(TIER2_ACTIONS[tool] ?? [], `${tool}:${action}`).not.toContain(action);
        expect(TIER3_ACTIONS[tool] ?? [], `${tool}:${action}`).not.toContain(action);
      }
    }
  });

  it('nothing in this wave is four-eyes or input-aware', () => {
    const rows = Object.entries(W17_EXPECTED).flatMap(([tool, m]) => Object.entries(m).map(([a, c]) => [`${tool}:${a}`, c] as const));
    expect(rows.filter(([, c]) => c === 'four_eyes')).toEqual([]);
    for (const [key] of rows) expect(TIER3_INPUT_AWARE_ACTIONS.has(key), key).toBe(false);
  });

  it('manage_c2c_configs is never agent-reachable; the other four are', () => {
    expect(AGENT_HUMAN_ONLY_TOOLS.has('manage_c2c_configs')).toBe(true);
    for (const tool of ['manage_backup_verification', 'get_vss_status', 'list_bmr_recoveries', 'get_backup_health']) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(false);
    }
  });
});

// ── W18 PR A class rows (#6789, spec checklist item 3) ─────────────────────
// Copied from the W18 plan's class review table, NOT derived from the guardrail tables. Six are single reads; list_roles
// multiplexes four reads. No W18 tool carries a write action (W18-1: user and role writes stay identity).
const W18A_WHOLE_TOOL: Record<string, W02Class> = {
  get_org_summary: 't1',
  get_account_readiness: 't1',
  get_audit_retention: 't1',
  list_portal_users: 't1',
  list_users: 't1',
  get_user: 't1',
};
const W18A_EXPECTED: Record<string, Record<string, W02Class>> = {
  list_roles: { list: 't1', get: 't1', users: 't1', effective_permissions: 't1' },
};

// ── W18 PR B class rows (#6789) ────────────────────────────────────────────
// Copied from the W18 plan's PR B class review table, NOT derived from the guardrail tables.
const W18B_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_org_portal_settings: { get: 't1', update: 'supervised', set_sensitive_access: 'four_eyes' },
  manage_report_recipients: { list: 't1', add: 'supervised', remove: 'supervised', convert: 'supervised' },
};

describe('W18 PR B class rows (#6789)', () => {
  it.each(Object.keys(W18B_EXPECTED))('%s: W18B_EXPECTED covers exactly the action enum, tool tier 1', (tool) => {
    expect(Object.keys(W18B_EXPECTED[tool]!).sort()).toEqual([...(toolActionEnum(tool) ?? [])].sort());
    expect(getToolTier(tool)).toBe(1);
    for (const [action, cls] of Object.entries(W18B_EXPECTED[tool]!)) {
      expect(classOf(tool, { action }), `${tool}:${action}`).toBe(cls);
    }
  });

  it('set_sensitive_access is four_eyes via resolveApprovalScope; update and every recipient write are supervised', () => {
    expect(resolveApprovalScope('manage_org_portal_settings', 'set_sensitive_access', { orgId: 'o1', flags: { enablePatchDetail: true } })).toBe('four_eyes');
    expect(resolveApprovalScope('manage_org_portal_settings', 'update', { orgId: 'o1', settings: { enableReports: true } })).toBe('supervised');
    for (const action of ['add', 'remove', 'convert']) {
      expect(resolveApprovalScope('manage_report_recipients', action, { reportId: 'r1' }), action).toBe('supervised');
    }
  });

  it('the MFA gate covers update, set_sensitive_access, add and convert, but not the reads or remove', () => {
    for (const [tool, action] of [['manage_org_portal_settings', 'update'], ['manage_org_portal_settings', 'set_sensitive_access'], ['manage_report_recipients', 'add'], ['manage_report_recipients', 'convert']] as const) {
      expect(isMfaGatedToolAction(tool, action), `${tool}:${action}`).toBe(true);
    }
    for (const [tool, action] of [['manage_org_portal_settings', 'get'], ['manage_report_recipients', 'list'], ['manage_report_recipients', 'remove']] as const) {
      expect(isMfaGatedToolAction(tool, action), `${tool}:${action}`).toBe(false);
    }
  });

  it('agent exposure: both tools agent-human-only, neither a denied read (Decision 4)', () => {
    for (const tool of Object.keys(W18B_EXPECTED)) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(true);
      expect(AGENT_DENIED_READ_TOOLS.has(tool), tool).toBe(false);
    }
  });
});

// ── W16 PR A class rows (#6786) ────────────────────────────────────────────
// Copied from the W16 plan's PR A class review table, NOT derived from the guardrail tables. Both launches are
// supervised as a recorded exception to the class rule (Decision 1).
const W16A_EXPECTED: Record<string, W02Class> = {
  run_patch_plan: 'supervised',
  create_operator_task: 'supervised',
};

describe('W16 PR A class rows (#6786)', () => {
  it.each(Object.entries(W16A_EXPECTED))('%s (whole tool) is %s at tier 3 with no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(getToolTier(tool)).toBe(3);
    expect(classOf(tool, {})).toBe(cls);
    expect(resolveApprovalScope(tool, undefined, { orgId: 'o1' })).toBe(cls);
  });

  it('both are MFA-gated as a whole', () => {
    for (const tool of Object.keys(W16A_EXPECTED)) expect(isMfaGatedToolAction(tool, undefined), tool).toBe(true);
  });

  it('every W16 tool stays in AGENT_HUMAN_ONLY_TOOLS, and isNeverDelegableTool is true for each (Decision 7)', () => {
    for (const tool of Object.keys(W16A_EXPECTED)) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(true);
      expect(AGENT_DENIED_READ_TOOLS.has(tool), tool).toBe(false);
      expect(isNeverDelegableTool(tool), tool).toBe(true);
    }
  });
});

// ── W16 PR B class rows (#6786) ────────────────────────────────────────────
// Copied from the W16 plan's PR B class review table, NOT derived from the guardrail tables.
const W16B_EXPECTED: Record<string, Record<string, W02Class>> = {
  manage_ai_agent_schedules: { create: 'supervised', update: 'supervised', delete: 'four_eyes' },
  manage_fleet_designs: { run: 'supervised', preview: 't1', applied: 't1', apply: 'four_eyes', rollback: 'four_eyes', document: 'supervised' },
};

describe('W16 PR B class rows (#6786)', () => {
  const rows = Object.entries(W16B_EXPECTED).flatMap(([tool, actions]) => Object.entries(actions).map(([action, cls]) => [tool, action, cls] as const));

  it.each(rows)('%s:%s is %s', (tool, action, cls) => {
    expect(classOf(tool, { action })).toBe(cls);
    if (cls !== 't1') expect(resolveApprovalScope(tool, action, { action })).toBe(cls);
  });

  it('the rows name every action of each tool', () => {
    for (const [tool, actions] of Object.entries(W16B_EXPECTED)) {
      expect([...(toolActionEnum(tool) ?? [])].sort(), tool).toEqual(Object.keys(actions).sort());
    }
  });

  it('every four-eyes action has a mandatory pinned digest and a resolver', () => {
    for (const [tool, action] of [['manage_ai_agent_schedules', 'delete'], ['manage_fleet_designs', 'apply'], ['manage_fleet_designs', 'rollback']] as const) {
      expect(requiresPinnedEffectDigest(tool, { action }), `${tool}:${action}`).toBe(true);
      expect(effectDigestResolverKey(tool, action), `${tool}:${action}`).toBe(`${tool}:${action}`);
    }
    for (const [tool, action] of [['manage_ai_agent_schedules', 'update'], ['manage_fleet_designs', 'run'], ['manage_fleet_designs', 'document']] as const) {
      expect(requiresPinnedEffectDigest(tool, { action }), `${tool}:${action}`).toBe(false);
    }
  });

  it('MFA follows the routes', () => {
    for (const action of ['create', 'update', 'delete']) expect(isMfaGatedToolAction('manage_ai_agent_schedules', action), action).toBe(true);
    for (const action of ['run', 'preview', 'apply', 'rollback']) expect(isMfaGatedToolAction('manage_fleet_designs', action), action).toBe(true);
    for (const action of ['applied', 'document']) expect(isMfaGatedToolAction('manage_fleet_designs', action), action).toBe(false);
  });

  it('agent exposure: both whole tools are human-only, the D4 exception for manage_fleet_designs (Decision 7)', () => {
    for (const tool of Object.keys(W16B_EXPECTED)) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(true);
      expect(AGENT_DENIED_READ_TOOLS.has(tool), tool).toBe(false);
    }
  });

  // #11433 narrows Decision 7's Wisp half: a Wisp turn under a grant may start a design run (and read or file a
  // design); apply and rollback stay off every grant. Schedules stay never delegable as a whole tool.
  it('Wisp grant floor: schedules whole-tool; Fleet Design apply and rollback only (#11433)', () => {
    expect(isNeverDelegableTool('manage_ai_agent_schedules')).toBe(true);
    expect(isNeverDelegableTool('manage_fleet_designs')).toBe(false);
    for (const action of Object.keys(W16B_EXPECTED.manage_fleet_designs!)) {
      expect(isNeverDelegableToolAction('manage_fleet_designs', action), action).toBe(action === 'apply' || action === 'rollback');
    }
  });

  it('org-wide governance covers the writes that apply beyond one site', () => {
    for (const action of ['create', 'update', 'delete']) expect(isOrgWideGovernanceIntent('manage_ai_agent_schedules', { action }), action).toBe(true);
    for (const action of ['apply', 'rollback']) expect(isOrgWideGovernanceIntent('manage_fleet_designs', { action }), action).toBe(true);
    for (const action of ['run', 'preview', 'applied', 'document']) expect(isOrgWideGovernanceIntent('manage_fleet_designs', { action }), action).toBe(false);
  });

  it('no schedule write can arm act mode', () => {
    expect(toolInputSchemas.manage_ai_agent_schedules?.safeParse({ action: 'update', scheduleId: '00000000-0000-4000-8000-000000000001', actMode: true }).success).toBe(false);
  });

  describe('approval copy', () => {
    const SCHEDULE = '00000000-0000-4000-8000-000000000001';
    const copy = (tool: string, input: Record<string, unknown>) => checkGuardrails(tool, input).description ?? '';

    it('the two brakes read differently (Decision 3)', () => {
      expect(copy('manage_ai_agent_schedules', { action: 'update', scheduleId: SCHEDULE, actMode: false })).toContain('stop unattended actions, including ones already waiting');
      expect(copy('manage_ai_agent_schedules', { action: 'update', scheduleId: SCHEDULE, enabled: false })).toContain('stop future runs');
    });

    it('a brake never hides what else the same update changes', () => {
      const text = copy('manage_ai_agent_schedules', { action: 'update', scheduleId: SCHEDULE, actMode: false, enabled: true, sweepKinds: ['disk_pressure', 'stale_agents'], cron: '0 * * * *', timezone: 'UTC' });
      expect(text).toContain('stop unattended actions');
      expect(text).toContain('turn its runs on');
      expect(text).toContain('disk_pressure, stale_agents');
      expect(text).toContain('0 * * * *');
      expect(text).toContain('UTC');
      const stopping = copy('manage_ai_agent_schedules', { action: 'update', scheduleId: SCHEDULE, enabled: false, cron: '0 * * * *' });
      expect(stopping).toContain('stop future runs');
      expect(stopping).toContain('0 * * * *');
    });

    it('create says what it costs and how far it reaches; delete says it cannot be undone', () => {
      expect(copy('manage_ai_agent_schedules', { action: 'create', ownerScope: 'partner', kind: 'patch', agentId: SCHEDULE, cron: '0 2 * * *', timezone: 'UTC' })).toMatch(/every organization.*AI credits.*notify people/);
      expect(copy('manage_ai_agent_schedules', { action: 'delete', scheduleId: SCHEDULE })).toContain('cannot be undone');
    });

    it('apply counts what it does and marks roles as billing; rollback and run say what they do', () => {
      const text = copy('manage_fleet_designs', { action: 'apply', reportRunId: SCHEDULE, approval: { functions: ['a', 'a'], monitoring: ['m'], automation: [], roleCorrections: ['r', 's'] } });
      expect(text).toContain('1 function groups');
      expect(text).toContain('2 device role changes (billing)');
      expect(copy('manage_fleet_designs', { action: 'rollback', reportRunId: SCHEDULE })).toContain('Monitoring it added stops');
      expect(copy('manage_fleet_designs', { action: 'run', orgId: SCHEDULE })).toContain('nothing is applied');
    });
  });
});

describe('W18 PR A class rows (#6789)', () => {
  it('covers the seven W18 PR A tools exactly once', () => {
    expect([...Object.keys(W18A_WHOLE_TOOL), ...Object.keys(W18A_EXPECTED)].sort()).toEqual([
      'get_account_readiness', 'get_audit_retention', 'get_org_summary', 'get_user',
      'list_portal_users', 'list_roles', 'list_users',
    ]);
  });

  it.each(Object.entries(W18A_WHOLE_TOOL))('%s (whole tool) is %s and has no action enum', (tool, cls) => {
    expect(toolActionEnum(tool) ?? []).toEqual([]);
    expect(classOf(tool, {})).toBe(cls);
    expect(getToolTier(tool)).toBe(1);
  });

  it('list_roles: W18A_EXPECTED covers exactly the action enum, every action tier 1', () => {
    expect(Object.keys(W18A_EXPECTED.list_roles!).sort()).toEqual([...(toolActionEnum('list_roles') ?? [])].sort());
    for (const [action, cls] of Object.entries(W18A_EXPECTED.list_roles!)) {
      expect(classOf('list_roles', { action }), action).toBe(cls);
    }
  });

  it('nothing in W18 PR A is tier 2, supervised or four-eyes', () => {
    for (const tool of [...Object.keys(W18A_WHOLE_TOOL), ...Object.keys(W18A_EXPECTED)]) {
      expect(TIER2_ACTIONS[tool] ?? [], tool).toEqual([]);
      expect(TIER3_SUPERVISED_ACTIONS[tool] ?? [], tool).toEqual([]);
      expect(TIER3_FOUR_EYES_ACTIONS[tool] ?? [], tool).toEqual([]);
    }
  });

  it('agent exposure: six denied reads, get_audit_retention reachable, none agent-human-only (Decision 4)', () => {
    for (const tool of ['get_org_summary', 'get_account_readiness', 'list_portal_users', 'list_users', 'get_user', 'list_roles']) {
      expect(AGENT_DENIED_READ_TOOLS.has(tool), tool).toBe(true);
    }
    expect(AGENT_DENIED_READ_TOOLS.has('get_audit_retention')).toBe(false);
    for (const tool of [...Object.keys(W18A_WHOLE_TOOL), ...Object.keys(W18A_EXPECTED)]) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(tool), tool).toBe(false);
    }
  });
});
