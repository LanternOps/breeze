import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { HIDDEN_FEATURE_KEYS } from '@breeze/shared';
import { aiTools } from '../aiToolNames';
import '../aiTools'; // populates the registry
import { TOOL_TIERS } from '../aiAgentSdkTools';
import { m365ToolTiers } from '../aiToolsM365';
import { googleToolTiers } from '../aiToolsGoogle';
import { AGENT_DENIED_READ_TOOLS, AGENT_HUMAN_ONLY_TOOLS, BLOCKED_TOOLS, isNeverAgentTool } from '../aiGuardrails';
import { isSecretBearingTool } from '../actionIntents/secretBearingTools';
import { isPolicyDecidableKey, POLICY_DECIDABLE_TIER3 } from '../actionIntents/policyDecidable';
import {
  AGENT_CAPABILITIES, TOOL_CAPABILITY, AGENT_KIND_PRESETS,
  listAgentReachableTools, listUnreachableRegisteredTools, buildAgentToolCatalog, agentToolCapability,
} from './agentToolCatalog';

const capabilityIds = new Set(AGENT_CAPABILITIES.map((c) => c.id));

// The classification pinned here covers every registered tool. Tools owned by a hidden feature
// (feature maturity registry) leave these lists until previewed; aiToolFeatureMaturity.contract.test.ts
// covers that, so this file previews every hidden feature.
beforeAll(() => {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', HIDDEN_FEATURE_KEYS.join(','));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe('agentToolCatalog contract', () => {
  it('maps EVERY registered headless tool to a capability, and nothing else', () => {
    const registered = [...aiTools.keys()].sort();
    const mapped = Object.keys(TOOL_CAPABILITY).sort();
    expect(mapped).toEqual(registered);
    for (const id of Object.values(TOOL_CAPABILITY)) expect(capabilityIds.has(id)).toBe(true);
  });

  it('reachable = registry ∩ TOOL_TIERS − session-only − human-only − blocked − secret-bearing', () => {
    const reachable = new Set(listAgentReachableTools());
    for (const name of reachable) {
      expect(aiTools.has(name)).toBe(true);
      expect(name in TOOL_TIERS).toBe(true);
      expect(name in m365ToolTiers).toBe(false);
      expect(name in googleToolTiers).toBe(false);
      expect(AGENT_HUMAN_ONLY_TOOLS.has(name)).toBe(false);
      // AGENT_DENIED_READ_TOOLS (W01-D5, quorum amendment WQ1/WQ2, #6755): a
      // sensitive tier-1 read denied to headless agents must never be
      // reachable either.
      expect(AGENT_DENIED_READ_TOOLS.has(name)).toBe(false);
      // Same runtime deny set `checkAgentGuardrails` enforces unconditionally
      // (aiGuardrails.ts ~1692-1697): a blocked or secret-bearing tool must
      // never be reachable, even though nothing in the current headless
      // registry actually trips either check today (BLOCKED_TOOLS is empty;
      // the two SECRET_BEARING_TOOLS are session-only and excluded above
      // already) — this pins the exclusion so it still holds the day either
      // set gains a headless member.
      expect(BLOCKED_TOOLS.has(name)).toBe(false);
      expect(isSecretBearingTool(name)).toBe(false);
      // isNeverAgentTool (WQ4) is the single predicate both this function and
      // checkAgentGuardrails now share — a reachable name must never trip it.
      expect(isNeverAgentTool(name)).toBe(false);
    }
    for (const name of aiTools.keys()) {
      if (name in TOOL_TIERS && !AGENT_HUMAN_ONLY_TOOLS.has(name) && !AGENT_DENIED_READ_TOOLS.has(name)) {
        expect(reachable.has(name)).toBe(true);
      }
    }
  });

  it('pins the unreachable set so a reachability change is a deliberate edit (#3300)', () => {
    // Every registered tool NOT in the reachable set: absent from TOOL_TIERS,
    // OR excluded by the same runtime-deny filters as `listAgentReachableTools`
    // (session-only, human-only, blocked, secret-bearing). Widening
    // reachability is a product decision; update this snapshot WITH the
    // registry/guardrail change that makes it true, never on its own.
    expect(listUnreachableRegisteredTools()).toMatchSnapshot();
  });

  it('W01 (#6755): every AGENT_DENIED_READ_TOOLS entry stays unreachable, and the newly-wired reads are reachable', () => {
    const unreachable = new Set(listUnreachableRegisteredTools());
    for (const name of AGENT_DENIED_READ_TOOLS.keys()) {
      expect(unreachable.has(name), `${name} is in AGENT_DENIED_READ_TOOLS but reachable`).toBe(true);
    }
    const reachable = new Set(listAgentReachableTools());
    for (const name of ['browse_snapshots', 'list_scripts', 'query_backup_sla']) {
      expect(reachable.has(name), `${name} should be agent-reachable after W01 wiring`).toBe(true);
    }
  });

  it('unreachableTools ∪ reachable = every registered tool name, and the two sets are disjoint (Task 7, #5049)', () => {
    const reachable = new Set(listAgentReachableTools());
    const unreachable = new Set(listUnreachableRegisteredTools());
    const registered = new Set(aiTools.keys());
    for (const name of reachable) expect(unreachable.has(name)).toBe(false);
    for (const name of unreachable) expect(reachable.has(name)).toBe(false);
    expect(new Set([...reachable, ...unreachable])).toEqual(registered);
    // A concrete, non-vacuous member: registered + in TOOL_TIERS, but
    // AGENT_HUMAN_ONLY_TOOLS — so `listUnreachableRegisteredTools` must widen
    // beyond a bare `!(name in TOOL_TIERS)` filter to catch it.
    expect(unreachable.has('manage_ai_agents')).toBe(true);
  });

  it("buildAgentToolCatalog's DTO carries unreachableTools matching listUnreachableRegisteredTools() (Task 7, #5049)", () => {
    const catalog = buildAgentToolCatalog();
    expect(catalog.unreachableTools).toEqual(listUnreachableRegisteredTools());
  });

  it('every preset entry names a reachable, mutating operation', () => {
    const catalog = buildAgentToolCatalog();
    const opsByKey = new Map(catalog.tools.flatMap((t) => t.operations.map((op) => [op.key, op] as const)));
    for (const entries of Object.values(AGENT_KIND_PRESETS)) {
      for (const entry of entries) {
        const op = opsByKey.get(entry);
        expect(op, `${entry} is not a catalog operation`).toBeDefined();
        expect(op!.readOnly, `${entry} is read-only; read tools are always on`).toBe(false);
      }
    }
  });

  it('the designer preset is empty: it reaches reads by the guardrail rule and one outcome tool', () => {
    expect(AGENT_KIND_PRESETS.designer).toEqual([]);
    expect(buildAgentToolCatalog().presets.designer).toEqual([]);
  });

  it('operations carry tiers from checkGuardrails and flags from the registries', () => {
    const catalog = buildAgentToolCatalog();
    const services = catalog.tools.find((t) => t.name === 'manage_services')!;
    const byAction = Object.fromEntries(services.operations.map((op) => [op.action, op]));
    expect(byAction.list).toMatchObject({ readOnly: true });
    expect(byAction.restart).toMatchObject({ tier: 3, readOnly: false, policyDecidable: true, actEligible: true });
    expect(byAction.start).toMatchObject({ tier: 3, policyDecidable: true, actEligible: false });
    for (const tool of catalog.tools) for (const op of tool.operations) {
      expect(op.policyDecidable).toBe(isPolicyDecidableKey(op.key));
    }
    const cmd = catalog.tools.find((t) => t.name === 'execute_command')!;
    expect(cmd.operations.some((op) => op.action === 'restart_service' && op.tier === 3)).toBe(true);
  });

  it('actEligible is derived from ACT_MANIFEST membership, not a synthetic-input matches() probe', () => {
    // run_script/execute_playbook match on scriptId / playbookId+deviceId — a
    // synthetic `{}` or `{ action }` input never carries those, so probing
    // `resolveActOperation` here always came back null for bare-tool
    // ACT_MANIFEST members even though they ARE act-eligible.
    const catalog = buildAgentToolCatalog();
    const runScript = catalog.tools.find((t) => t.name === 'run_script')!;
    expect(runScript.operations).toHaveLength(1);
    expect(runScript.operations[0]).toMatchObject({ key: 'run_script', actEligible: true });

    const executePlaybook = catalog.tools.find((t) => t.name === 'execute_playbook')!;
    expect(executePlaybook.operations).toHaveLength(1);
    expect(executePlaybook.operations[0]).toMatchObject({ key: 'execute_playbook', actEligible: true });

    const services = catalog.tools.find((t) => t.name === 'manage_services')!;
    const byAction = Object.fromEntries(services.operations.map((op) => [op.action, op]));
    expect(byAction.start).toMatchObject({ actEligible: false });

    const diskCleanup = catalog.tools.find((t) => t.name === 'disk_cleanup')!;
    const byDiskAction = Object.fromEntries(diskCleanup.operations.map((op) => [op.action, op]));
    expect(byDiskAction.execute).toMatchObject({ actEligible: true });
  });

  it('flags run_script — and only run_script — as needing an authorized script before it runs unattended (#5048 QA)', () => {
    // Mirrors agentService.ts's hasActEligibleSurface and
    // remediationActResolver.ts: run_script is in ACT_MANIFEST but is never
    // dispatched unattended for a script absent from actAssets.scriptIds.
    const catalog = buildAgentToolCatalog();
    const gated = catalog.tools.flatMap((t) => t.operations).filter((op) => op.actRequiresAuthorizedScripts);
    expect(gated.map((op) => op.key)).toEqual(['run_script']);
    expect(gated[0]).toMatchObject({ actEligible: true });
    for (const tool of catalog.tools) for (const op of tool.operations) {
      expect(typeof op.actRequiresAuthorizedScripts).toBe('boolean');
    }
  });

  it('every catalog tool has at least one operation and a single-operation tool uses the bare key', () => {
    for (const tool of buildAgentToolCatalog().tools) {
      expect(tool.operations.length).toBeGreaterThan(0);
      const [first] = tool.operations;
      if (tool.operations.length === 1 && first && first.action === null) expect(first.key).toBe(tool.name);
    }
  });
});

it('makes delivery reachable without changing prior frozen gaps', () => {
  expect(TOOL_CAPABILITY.manage_delivery).toBe('alerts_monitoring');
  expect(listAgentReachableTools()).toContain('manage_delivery');
  expect(listUnreachableRegisteredTools()).not.toContain('manage_delivery');
  // manage_notification_channels was a frozen gap until full-control W02
  // (#6756) wired it; see the W02 pins below.
});

/** Spec 2026-09-23 W04 (#6758): every W04 tool is agent-reachable; its writes
 * are allowlisted (t2) or proposals (supervised / four-eyes), never unattended. */
const W04_AGENT_CAPABILITY: Readonly<Record<string, string>> = {
  execute_containment: 'security_response', create_incident: 'security_response', collect_evidence: 'security_response',
  request_elevation: 'security_response', revoke_elevation: 'security_response', remediate_sensitive_data: 'security_response',
  assign_security_training: 'security_response', create_remote_session: 'remote_access',
  manage_processes: 'scripts_commands', manage_scheduled_tasks: 'scripts_commands', registry_operations: 'scripts_commands',
  trigger_agent_restart: 'endpoint_agent', trigger_agent_upgrade: 'endpoint_agent',
  manage_software_policy: 'patching_software', remediate_software_violation: 'patching_software',
  manage_browser_policy: 'config_policies', manage_peripheral_policy: 'config_policies',
  configure_network_baseline: 'network', acknowledge_network_device: 'network',
};

describe('W04 security/device-ops writes in the agent catalog (#6758)', () => {
  it('pins all 19 W04 tools', () => {
    expect(Object.keys(W04_AGENT_CAPABILITY)).toHaveLength(19);
  });

  it.each(Object.entries(W04_AGENT_CAPABILITY))('%s is agent-reachable under %s', (name, capability) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(listUnreachableRegisteredTools()).not.toContain(name);
    expect(TOOL_CAPABILITY[name]).toBe(capability);
  });

  it('only the pre-existing scheduled-task keys are pre-authorisable; every other W04 tier-3 call is a proposal', () => {
    // manage_scheduled_tasks run/disable/enable were quorum-approved policy-
    // decidable keys before W04 (policyDecidableKeys.ts, the manage_services:
    // restart class: one device, one named task). Wiring the tool makes them
    // live for an agent an admin explicitly grants them to (W04 PR, Todd).
    const decidable = POLICY_DECIDABLE_TIER3.map((e) => e.key).filter((key) => key.split(':')[0]! in W04_AGENT_CAPABILITY);
    expect(decidable.sort()).toEqual(['manage_scheduled_tasks:disable', 'manage_scheduled_tasks:enable', 'manage_scheduled_tasks:run']);
  });

  it('#10149: the picker offers manage_groups add_devices/remove_devices as supervised, non-act operations', () => {
    const groups = buildAgentToolCatalog().tools.find((t) => t.name === 'manage_groups');
    expect(groups, 'manage_groups is agent-reachable').toBeDefined();
    const byKey = Object.fromEntries(groups!.operations.map((op) => [op.key, op]));
    for (const key of ['manage_groups:add_devices', 'manage_groups:remove_devices']) {
      expect(byKey[key], key).toMatchObject({ tier: 3, readOnly: false, actEligible: false, policyDecidable: false });
    }
    expect(byKey['manage_groups:list']).toBeDefined();
  });
});

/** Spec 2026-09-23 W06 (#6776): the seven PSA configuration / ticket-ops tools are agent-reachable
 * under `tickets`. An agent reads; every write is a proposal (supervised / four-eyes) or an
 * allowlisted tier-2 call, and each write handler refuses an `ai_agent` principal (W06-D8). */
const W06_AGENT_CAPABILITY: Readonly<Record<string, string>> = {
  manage_ticket_config: 'tickets', manage_ticket_checklist_templates: 'tickets', manage_ticket_inbox: 'tickets',
  manage_ticket_attachments: 'tickets', manage_ticket_forms: 'tickets', manage_ticket_response_templates: 'tickets',
  manage_time_suggestions: 'tickets',
};

describe('W06 PSA configuration and ticket ops in the agent catalog (#6776)', () => {
  it('pins all seven W06 tools', () => {
    expect(Object.keys(W06_AGENT_CAPABILITY)).toHaveLength(7);
  });

  it.each(Object.entries(W06_AGENT_CAPABILITY))('%s is agent-reachable under %s', (name, capability) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(listUnreachableRegisteredTools()).not.toContain(name);
    expect(TOOL_CAPABILITY[name]).toBe(capability);
  });

  it('no W06 tier-3 key is pre-authorisable for an agent (every such call is a proposal)', () => {
    const decidable = POLICY_DECIDABLE_TIER3.map((e) => e.key).filter((key) => key.split(':')[0]! in W06_AGENT_CAPABILITY);
    expect(decidable).toEqual([]);
  });

  it('the picker offers the tier-1 reads as read-only operations and the inbox list / attachment read as allowlisted tier 2', () => {
    const tools = buildAgentToolCatalog().tools;
    const op = (tool: string, action: string) => tools.find((t) => t.name === tool)!.operations.find((o) => o.key === `${tool}:${action}`)!;
    for (const [tool, action] of [
      ['manage_ticket_config', 'get_config'], ['manage_ticket_config', 'list_categories'], ['manage_ticket_checklist_templates', 'list'],
      ['manage_ticket_attachments', 'list'], ['manage_ticket_forms', 'list'], ['manage_ticket_response_templates', 'list'],
    ] as const) {
      expect(op(tool, action), `${tool}:${action}`).toMatchObject({ tier: 1, readOnly: true });
    }
    // Plain tier 2, not read-only: an agent needs an allowlist entry (quorum QW1).
    expect(op('manage_ticket_inbox', 'list')).toMatchObject({ tier: 2, readOnly: false });
    expect(op('manage_ticket_attachments', 'read_content')).toMatchObject({ tier: 2, readOnly: false });
    // Writes: supervised or four-eyes are tier 3.
    expect(op('manage_ticket_config', 'create_category').tier).toBe(3);
    expect(op('manage_ticket_config', 'delete_domain').tier).toBe(3);
    expect(op('manage_ticket_forms', 'delete').tier).toBe(3);
    expect(op('manage_ticket_attachments', 'delete').tier).toBe(3);
  });
});

// Spec 2026-09-23 W02 (#6756): PSA and billing write tools are agent-reachable.
// Their tier-3 actions still become proposals for a human (none is
// policy-decidable), and manage_tags add/remove stay human-only (QV2).
const W02_AGENT_REACHABLE = [
  'manage_tickets', 'manage_quotes', 'manage_billing_catalog',
  'manage_tags', 'manage_notification_channels', 'test_webhook',
] as const;

describe('W02 PSA/billing writes in the agent catalog (#6756)', () => {
  it.each(W02_AGENT_REACHABLE)('%s is agent-reachable', (name) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(listUnreachableRegisteredTools()).not.toContain(name);
  });

  it('places the billing catalog under business and tickets under tickets', () => {
    expect(TOOL_CAPABILITY.manage_billing_catalog).toBe('business');
    expect(TOOL_CAPABILITY.manage_tickets).toBe('tickets');
    expect('manage_catalog' in TOOL_CAPABILITY).toBe(false);
  });
});

/** Spec 2026-09-23 W03 (#6757): every W03 tool is agent-reachable; its writes
 * are allowlisted (t2) or proposals (supervised / four-eyes), never unattended. */
const W03_AGENT_REACHABLE = [
  'trigger_backup', 'trigger_hyperv_backup', 'trigger_mssql_backup', 'trigger_vault_sync', 'trigger_c2c_sync',
  'verify_mssql_backup', 'restore_snapshot', 'restore_as_vm', 'restore_hyperv_vm', 'restore_mssql_database',
  'restore_c2c_items', 'instant_boot_vm', 'manage_hyperv_vm', 'manage_hyperv_checkpoints', 'manage_dr_plan',
  'execute_dr_plan', 'manage_backup_profiles', 'configure_backup_sla', 'configure_vault',
] as const;

describe('W03 backup/DR writes in the agent catalog (#6757)', () => {
  it.each(W03_AGENT_REACHABLE)('%s is agent-reachable under backup_recovery', (name) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(listUnreachableRegisteredTools()).not.toContain(name);
    expect(TOOL_CAPABILITY[name]).toBe('backup_recovery');
  });

  it('no W03 tier-3 key is pre-authorisable for an agent (every such call is a proposal)', () => {
    const w03 = new Set<string>(W03_AGENT_REACHABLE);
    const decidable = POLICY_DECIDABLE_TIER3.map((e) => e.key).filter((key) => w03.has(key.split(':')[0]!));
    expect(decidable).toEqual([]);
  });
});

/** W17 (#6788): backup verification, VSS and recovery reads are agent-reachable; every W17 agent write is a proposal.
 * manage_c2c_configs is human-only: list returns target mailboxes and its writes choose what is copied. */
describe('W17 backup tools in the agent catalog (#6788)', () => {
  it.each(['manage_backup_verification', 'get_vss_status', 'list_bmr_recoveries', 'get_backup_health'])(
    '%s is agent-reachable under backup_recovery',
    (name) => {
      expect(listAgentReachableTools()).toContain(name);
      expect(listUnreachableRegisteredTools()).not.toContain(name);
      expect(TOOL_CAPABILITY[name]).toBe('backup_recovery');
    },
  );

  it('manage_c2c_configs is never offered to an agent', () => {
    expect(listAgentReachableTools()).not.toContain('manage_c2c_configs');
    expect(listUnreachableRegisteredTools()).toContain('manage_c2c_configs');
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain('manage_c2c_configs');
  });

  it('run is tier 3 and not pre-authorisable; the reads are read-only operations', () => {
    const op = (tool: string, action: string) => buildAgentToolCatalog().tools.find((t) => t.name === tool)!.operations.find((o) => o.key === `${tool}:${action}`)!;
    for (const action of ['health', 'list', 'readiness']) expect(op('manage_backup_verification', action)).toMatchObject({ tier: 1, readOnly: true });
    expect(op('manage_backup_verification', 'run').tier).toBe(3);
    expect(POLICY_DECIDABLE_TIER3.map((e) => e.key)).not.toContain('manage_backup_verification:run');
    for (const action of ['list', 'get']) expect(op('list_bmr_recoveries', action)).toMatchObject({ tier: 1, readOnly: true });
  });
});

/** Spec 2026-09-23 W07 (#6777): the alert-triage tools in the agent catalog. An agent reads correlations
 * and anomalies and can propose the anomaly / reliability writes (released as the approver). The
 * correlation GROUP writes are human-only: a supervised release rebuilds the approver's auth and drops
 * the originating run's exact-device ceiling, and a group spans devices (quorum QW3). */
describe('W07 alert correlation and signal triage in the agent catalog (#6777)', () => {
  it.each([
    ['get_alert_correlations', 'alerts_monitoring'],
    ['manage_device_anomalies', 'alerts_monitoring'],
    ['reliability_feedback', 'automations_reports'],
  ] as const)('%s is agent-reachable under %s', (name, capability) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(listUnreachableRegisteredTools()).not.toContain(name);
    expect(TOOL_CAPABILITY[name]).toBe(capability);
  });

  it('manage_alert_correlations is never offered to an agent (human-only), though the catalog still maps it', () => {
    expect(listAgentReachableTools()).not.toContain('manage_alert_correlations');
    expect(listUnreachableRegisteredTools()).toContain('manage_alert_correlations');
    expect(TOOL_CAPABILITY['manage_alert_correlations']).toBe('alerts_monitoring');
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain('manage_alert_correlations');
  });

  it('manage_device_anomalies:promote is tier 3 and not pre-authorisable (every promotion is a proposal)', () => {
    const tools = buildAgentToolCatalog().tools;
    const op = (action: string) => tools.find((t) => t.name === 'manage_device_anomalies')!.operations.find((o) => o.key === `manage_device_anomalies:${action}`)!;
    expect(op('list')).toMatchObject({ tier: 1, readOnly: true });
    expect(op('dismiss')).toMatchObject({ tier: 2, readOnly: false });
    expect(op('resolve')).toMatchObject({ tier: 2, readOnly: false });
    expect(op('promote').tier).toBe(3);
    expect(POLICY_DECIDABLE_TIER3.map((e) => e.key)).not.toContain('manage_device_anomalies:promote');
  });

  it('the extra get_fleet_health actions are read-only operations', () => {
    const tools = buildAgentToolCatalog().tools;
    const ops = tools.find((t) => t.name === 'get_fleet_health')!.operations;
    for (const action of ['history', 'offenders', 'evaluation', 'org_summary']) {
      expect(ops.find((o) => o.key === `get_fleet_health:${action}`), action).toMatchObject({ tier: 1, readOnly: true });
    }
  });
});

/** Spec 2026-09-23 W08 (#6778, W08-D1): the topology tools resolve their caller through user permissions, which an
 * agent principal does not have, so all six are human-only. They keep a capability row (the catalog maps every
 * registered tool) but are never offered to an agent. */
describe('W08 network topology in the agent catalog (#6778)', () => {
  it.each([
    'get_topology_graph', 'run_topology_diagnostic', 'manage_topology_manual',
    'manage_topology_monitoring', 'manage_topology_templates', 'apply_topology_template',
  ])('%s is mapped to the network capability but never offered to an agent', (name) => {
    expect(TOOL_CAPABILITY[name]).toBe('network');
    expect(listAgentReachableTools()).not.toContain(name);
    expect(listUnreachableRegisteredTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain(name);
  });
});

/** Spec 2026-09-23 W09 (#6779, W09-D2): the SNMP and probe tools run on the caller's org / site scope, so an agent can use
 * them; known guests and both UniFi tools are partner-wide (canManagePartnerWidePolicies), which an agent context never
 * carries, so they keep a capability row but are never offered to an agent. */
describe('W09 SNMP and network monitoring in the agent catalog (#6779)', () => {
  it.each([
    'manage_snmp_templates', 'get_snmp_metrics', 'probe_network_asset',
    'manage_known_guests', 'get_unifi_status', 'trigger_unifi_sync',
  ])('%s is mapped to the network capability', (name) => {
    expect(TOOL_CAPABILITY[name]).toBe('network');
  });

  it.each(['manage_snmp_templates', 'get_snmp_metrics', 'probe_network_asset'])('%s is offered to an agent', (name) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });

  it.each(['manage_known_guests', 'get_unifi_status', 'trigger_unifi_sync'])('%s is never offered to an agent', (name) => {
    expect(listAgentReachableTools()).not.toContain(name);
    expect(listUnreachableRegisteredTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain(name);
  });
});

// W5 PR C (#5220, Decision 9): flow tools (`flow__<slug>`) are per-org dynamic
// names, never registry entries: no per-name TOOL_CAPABILITY entry, never in
// the static catalog, and they map to automations_reports by prefix.
describe('flow tools in the agent tool catalog (W5 PR C)', () => {
  it('no flow__ name is statically listed; the prefix maps to automations_reports', () => {
    expect(Object.keys(TOOL_CAPABILITY).some((n) => n.startsWith('flow__'))).toBe(false);
    expect(listAgentReachableTools().some((n) => n.startsWith('flow__'))).toBe(false);
    expect(buildAgentToolCatalog().tools.some((t) => t.name.startsWith('flow__'))).toBe(false);
    expect(agentToolCapability('flow__weekly_report')).toBe('automations_reports');
    expect(agentToolCapability('manage_automations')).toBe('automations_reports');
    expect(agentToolCapability('flow__')).toBeUndefined();
    expect(agentToolCapability('not_a_tool')).toBeUndefined();
  });

  it('run_flow stays agent human-only (an agent names each flow it may start)', () => {
    expect(AGENT_HUMAN_ONLY_TOOLS.has('run_flow')).toBe(true);
    expect(isNeverAgentTool('run_flow')).toBe(true);
  });
});

/** Spec 2026-09-23 W10 (#6780, quorum QW5): the AI-agent reads sit with the other AI-run reads. The device, schedule and
 * fleet-design reads run on the caller's scope so an agent can use them; the operator-task reads are free text from humans and
 * other runs with no device axis, so they are AGENT_DENIED_READ_TOOLS and are never offered to an agent. */
describe('W10 AI-agent reads in the agent catalog (#6780)', () => {
  it.each([
    'get_device_ai_activity', 'list_operator_tasks', 'get_operator_task',
    'list_ai_agent_schedules', 'list_fleet_designs', 'get_fleet_design',
  ])('%s is mapped to the tenancy capability', (name) => {
    expect(TOOL_CAPABILITY[name]).toBe('tenancy');
  });

  it.each(['get_device_ai_activity', 'list_ai_agent_schedules', 'list_fleet_designs', 'get_fleet_design'])('%s is offered to an agent', (name) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });

  it.each(['list_operator_tasks', 'get_operator_task'])('%s is never offered to an agent', (name) => {
    expect(listAgentReachableTools()).not.toContain(name);
    expect(listUnreachableRegisteredTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain(name);
  });
});

/** Spec 2026-09-23 W11 (#6781): security policy tools. Reads and the recommendation / recovery-key / policy writes are
 * offered (writes become proposals); access reviews and PAM rules are AGENT_HUMAN_ONLY_TOOLS (explicit D4 exceptions). */
describe('W11 security policy tools in the agent catalog (#6781)', () => {
  it.each([
    ['get_security_compliance', 'security_response'], ['manage_security_recommendations', 'security_response'],
    ['manage_recovery_keys', 'security_response'], ['manage_pam_rules', 'security_response'],
    ['manage_access_reviews', 'security_response'], ['manage_security_policies', 'config_policies'],
    ['manage_compliance_policies', 'config_policies'], ['manage_audit_baselines', 'config_policies'],
  ])('%s is mapped to %s', (name, capability) => {
    expect(TOOL_CAPABILITY[name]).toBe(capability);
  });

  it.each([
    'get_security_compliance', 'manage_security_recommendations', 'manage_recovery_keys',
    'manage_security_policies', 'manage_compliance_policies', 'manage_audit_baselines',
  ])('%s is offered to an agent', (name) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });

  it.each(['manage_access_reviews', 'manage_pam_rules'])('%s is never offered to an agent', (name) => {
    expect(listAgentReachableTools()).not.toContain(name);
    expect(listUnreachableRegisteredTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain(name);
  });
});

/** Spec 2026-09-23 W13 (#6783, PR A): device inventory reads and records are offered (deletes and refresh become
 * proposals); manage_device_function:set is AGENT_HUMAN_ONLY_ACTIONS, so the tool itself stays offered. */
describe('W13 PR B tools in the agent catalog (#6783)', () => {
  it.each([
    ['browse_device_event_log', 'scripts_commands'], ['manage_tenant_variables', 'scripts_commands'],
    ['manage_support_sessions', 'remote_access'],
  ])('%s is mapped to %s and offered (writes are proposals or human-only actions)', (name, capability) => {
    expect(TOOL_CAPABILITY[name]).toBe(capability);
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });
});

/** Spec 2026-09-23 W14 (#6784, PR A): billing lifecycle tools are offered beside the contract / invoice tools (their
 * partner-only handlers refuse an org-scoped agent run); template and signed-agreement writes are
 * AGENT_HUMAN_ONLY_ACTIONS, so the tools themselves stay offered. */
describe('W14 billing lifecycle tools in the agent catalog (#6784)', () => {
  it.each([
    'manage_billing_profiles', 'manage_billing_settings', 'manage_contract_templates', 'manage_contract_documents', 'get_device_billing',
  ])('%s is mapped to business and offered to an agent', (name) => {
    expect(TOOL_CAPABILITY[name]).toBe('business');
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });
});

describe('W14 PR B accounting sync in the agent catalog (#6784)', () => {
  it('manage_accounting_sync is mapped to business and offered (its writes are AGENT_HUMAN_ONLY_ACTIONS)', () => {
    expect(TOOL_CAPABILITY.manage_accounting_sync).toBe('business');
    expect(listAgentReachableTools()).toContain('manage_accounting_sync');
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain('manage_accounting_sync');
  });
});

describe('W13 device inventory and ops tools in the agent catalog (#6783)', () => {
  it.each([
    'get_device_events', 'get_device_health', 'get_process_samples', 'get_management_posture',
    'manage_device_function', 'manage_device_links', 'manage_manual_assets', 'manage_device_warranty',
  ])('%s is mapped to automations_reports and offered to an agent', (name) => {
    expect(TOOL_CAPABILITY[name]).toBe('automations_reports');
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });
});

/** Spec 2026-09-23 W12 (#6782): software tools are offered (writes become proposals); bootstrap_homebrew and
 * manage_custom_fields are AGENT_HUMAN_ONLY_TOOLS (explicit D4 exceptions, W12 plan quorum QW6). */
describe('W12 software tools in the agent catalog (#6782)', () => {
  it.each([
    ['manage_software_catalog', 'patching_software'], ['search_packages', 'patching_software'],
    ['manage_software_deployments', 'patching_software'], ['get_device_software', 'patching_software'],
    ['manage_device_software', 'patching_software'], ['manage_software_inventory', 'patching_software'],
    ['bootstrap_homebrew', 'patching_software'], ['manage_fleet_findings', 'alerts_monitoring'],
    ['manage_custom_fields', 'automations_reports'],
  ])('%s is mapped to %s', (name, capability) => {
    expect(TOOL_CAPABILITY[name]).toBe(capability);
  });

  it.each([
    'manage_software_catalog', 'search_packages', 'manage_software_deployments', 'get_device_software',
    'manage_device_software', 'manage_software_inventory', 'manage_fleet_findings',
  ])('%s is offered to an agent', (name) => {
    expect(listAgentReachableTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).toContain(name);
  });

  it('#14640: offers the inventory removal preview and stop, never remove or keep_removing_off', () => {
    const inventory = buildAgentToolCatalog().tools.find((t) => t.name === 'manage_software_inventory')!;
    const actions = inventory.operations.map((op) => op.action);
    expect(actions).toEqual(expect.arrayContaining(['remove_preview', 'stop_removal']));
    expect(actions).not.toContain('remove');
    expect(actions).not.toContain('keep_removing_off');
  });

  it.each(['bootstrap_homebrew', 'manage_custom_fields'])('%s is never offered to an agent', (name) => {
    expect(listAgentReachableTools()).not.toContain(name);
    expect(listUnreachableRegisteredTools()).toContain(name);
    expect(buildAgentToolCatalog().tools.map((t) => t.name)).not.toContain(name);
  });
});
