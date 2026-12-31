import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_TIERS } from './aiAgentSdkTools';
import { ACT_MANIFEST, resolveActOperation } from './aiAgents/actManifest';
import {
  AGENT_DENIED_READ_TOOLS,
  AGENT_HUMAN_ONLY_ACTIONS,
  AGENT_HUMAN_ONLY_TOOLS,
  BLOCKED_TOOLS,
  checkAgentGuardrails,
  checkGuardrails,
  isNeverAgentTool,
  resolveApprovalScope,
  TIER1_ACTIONS,
  TIER2_ACTIONS,
  TIER2_READONLY_ACTIONS,
  TIER2_READONLY_TOOLS,
  TIER3_ACTIONS,
  TOOL_ACTION_INPUT_KEYS,
  type AgentGuardrailPolicy,
  TIER1_NON_READONLY_TOOLS,
} from './aiGuardrails';
import { listAgentReachableTools } from './aiAgents/agentToolCatalog';
import { aiTools } from './aiToolNames';
import { toolActionEnum } from './aiToolActions';
import {
  isSecretBearingTool,
  SECRET_BEARING_TOOLS,
} from './actionIntents/secretBearingTools';

const EMPTY = {
  enabled: true,
  mode: 'act' as const,
  toolAllowlist: [],
  protectedResources: {
    services: [],
    paths: [],
    registryKeys: [],
    deviceTags: [],
  },
  deviceSiteId: 'site-a',
  deviceId: 'dev-1',
} satisfies AgentGuardrailPolicy;

const policyWith = (
  overrides: Partial<AgentGuardrailPolicy>,
): AgentGuardrailPolicy => ({ ...EMPTY, ...overrides });

describe('disposition (wave 3b tri-state)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shadow + mutating + allowlisted => propose, not deny', () => {
    const check = checkAgentGuardrails('manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({ mode: 'shadow', toolAllowlist: ['manage_services:restart'] }));
    expect(check.disposition).toBe('propose');
    expect(check.allowed).toBe(false); // propose NEVER executes
  });

  it('shadow + mutating + NOT allowlisted => deny (ordering: allowlist beats propose)', () => {
    const check = checkAgentGuardrails('manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({ mode: 'shadow', toolAllowlist: [] }));
    expect(check.disposition).toBe('deny');
  });

  it('shadow + mutating + protected resource => deny even when allowlisted', () => {
    const check = checkAgentGuardrails('manage_services',
      { deviceId: 'dev-1', action: 'stop', serviceName: 'backup-agent' },
      policyWith({
        mode: 'shadow',
        toolAllowlist: ['manage_services:stop'],
        protectedResources: { services: ['backup-agent'], paths: [], registryKeys: [], deviceTags: [] },
      }));
    expect(check.disposition).toBe('deny');
  });

  it('read-only tool in shadow => allow', () => {
    const check = checkAgentGuardrails('get_device_details', { deviceId: 'dev-1' },
      policyWith({ mode: 'shadow' }));
    expect(check.disposition).toBe('allow');
    expect(check.allowed).toBe(true);
  });

  it('device-less run cannot propose a mutation', () => {
    const check = checkAgentGuardrails('manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({ mode: 'shadow', toolAllowlist: ['manage_services:restart'], deviceId: null }));
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/device-bound/);
  });

  it('every deny keeps disposition deny (kill switch case)', () => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'false');
    const check = checkAgentGuardrails('get_device_details', {}, policyWith({}));
    expect(check.disposition).toBe('deny');
  });
});

// P2-4 (#4191): the ticket-scope exemption to the device-less-mutation deny.
// Truth table: manage_tickets + scope.ticketId passes; manage_tickets with NO
// scope still denies (unchanged); a non-ticket tool with scope set is NOT
// exempted (scope is manage_tickets-specific, never a blanket carve-out).
describe('manage_tickets ticket-scope exemption to the device-less-mutation deny (P2-4)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('manage_tickets mutation WITH scope.ticketId is not denied for lack of device binding', () => {
    const check = checkAgentGuardrails(
      'manage_tickets',
      { action: 'update_fields', ticketId: 'ticket-1', fields: { priority: 'high' } },
      policyWith({
        mode: 'shadow',
        deviceId: null,
        toolAllowlist: ['manage_tickets:update_fields'],
        scope: { ticketId: 'ticket-1' },
      }),
    );
    expect(check.disposition).not.toBe('deny');
    expect(check.reason).not.toMatch(/device-bound/);
  });

  it('manage_tickets mutation WITHOUT scope still denies device-less (unchanged behavior)', () => {
    const check = checkAgentGuardrails(
      'manage_tickets',
      { action: 'update_fields', ticketId: 'ticket-1', fields: { priority: 'high' } },
      policyWith({
        mode: 'shadow',
        deviceId: null,
        toolAllowlist: ['manage_tickets:update_fields'],
      }),
    );
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/device-bound/);
  });

  it('scope.ticketId does NOT exempt a different tool from the device-less-mutation deny', () => {
    const check = checkAgentGuardrails(
      'manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({
        mode: 'shadow',
        deviceId: null,
        toolAllowlist: ['manage_services:restart'],
        scope: { ticketId: 'ticket-1' },
      }),
    );
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/device-bound/);
  });

  it('link_device and draft (new P2-4 actions) also pass the exemption with scope', () => {
    for (const action of ['link_device', 'draft']) {
      const check = checkAgentGuardrails(
        'manage_tickets',
        { action, ticketId: 'ticket-1', hostname: 'WKS-1', kind: 'reply', content: 'x' },
        policyWith({
          mode: 'shadow',
          deviceId: null,
          toolAllowlist: [`manage_tickets:${action}`],
          scope: { ticketId: 'ticket-1' },
        }),
      );
      expect(check.disposition).not.toBe('deny');
    }
  });
});

/**
 * Every tool an agent may call with NO allowlist entry. Deliberately a literal:
 * a tool arriving here must be a reviewed decision, not a side effect of a tier
 * edit elsewhere.
 */
const EXPECTED_EMPTY_ALLOWLIST_ADMISSIONS: string[] = [
  'analyze_boot_performance',
  'analyze_disk_usage',
  'analyze_fleet_metrics',
  'analyze_metrics',
  // W01 (#6755)
  'browse_snapshots',
  // CIPP deep-data reads (aiToolsCipp.ts) — Tier 1 read-only, so an empty
  // allowlist admits them exactly as it admits every other Tier-1 read.
  'cipp_query_devices',
  'cipp_query_groups',
  'cipp_query_licenses',
  'cipp_query_mfa',
  'configuration_policy_compliance',
  'export_dataset',
  'find_proven_fixes', // AI Suggested Fixes W1 Tier-1 read
  // W01 (#6755) follow-up
  'generate_incident_report',
  'get_active_users',
  'get_ai_agent_run', // A-W06 Tier-1 read
  'get_alert_correlations', // W07 (#6777) Tier-1 read: org-scoped correlation views, refused to exact-device runs in the handler
  'get_audit_retention', // W18 (#6789): tier-1 retention days for one org; the only agent-reachable W18 read
  'get_backup_health', // W17 (#6788) Tier-1 read: refused to exact-device runs in the handler
  // W01 (#6755)
  'get_backup_status',
  // W01 (#6755) follow-up
  'get_catalog_item',
  'get_cis_compliance',
  'get_cis_device_report',
  // W01 (#6755) follow-up
  'get_compliance_status',
  'get_configuration_policy',
  'get_contract',
  'get_device_ai_activity', // W10 (#6780) Tier-1 read, own device for a device-bound run
  'get_device_billing', // Full-control W14 (#6784): tier-1 contract lines billing one device (partner scope only in the handler)
  'get_device_context',
  'get_device_details',
  'get_device_events', // Full-control W13 (#6783): tier-1 device audit timeline, device-scoped
  'get_device_hardware_health',
  'get_device_health', // Full-control W13 (#6783): tier-1 agent health snapshot, device-scoped
  'get_device_software', // Full-control W12 (#6782): tier-1 installed-software read, device-scoped
  'get_device_time_status',
  'get_device_vulnerabilities',
  'get_diagnostic_run', // M4 Task 1 (#6000) one topology diagnostic run, Tier 1 read
  'get_dns_security',
  // W01 (#6755) follow-up
  'get_dr_execution_status',
  // W01 (#6755) follow-up
  'get_dr_plan_details',
  'get_edr_status', // EDR provider framework (#8166) Tier-1 read
  'get_effective_configuration',
  // W01 (#6755)
  'get_elevation_history',
  // W01 (#6755) follow-up
  'get_executive_summary',
  'get_fleet_design', // W10 (#6780) Tier-1 read
  'get_fleet_device_stats',
  'get_fleet_findings',
  'get_fleet_health',
  'get_flow', // Tool Catalog W03 (#5218) Tier-1 read
  'get_flow_run', // Tool Catalog W04 (#5219) Tier-1 read
  'get_huntress_agents', // #10393 Tier-1 read
  'get_huntress_incidents',
  'get_huntress_status',
  // W01 (#6755)
  'get_hyperv_vm_details',
  // W01 (#6755) follow-up
  'get_incident_timeline',
  'get_interface_history', // M3 Task 6 topology read
  'get_invite_funnel',
  'get_invoice',
  // W01 (#6755)
  'get_ip_history',
  'get_link_evidence', // M4 Task 1 (#6000) link observations, Tier 1 read
  'get_link_health', // M3 Task 6 topology read
  'get_log_trends',
  'get_management_posture', // Full-control W13 (#6783): tier-1 posture report, site + device axes in SQL
  // W01 (#6755)
  'get_monitor',
  'get_mssql_backup_status',
  'get_network_asset', // A-W06 Tier-1 read
  // W01 (spec §4.4) — read-only reachability for a discovered network asset.
  // Tier 1, reads nothing outside the caller's tenant, mutates nothing.
  'get_network_asset_reachability',
  // W01 (#6755)
  'get_network_changes',
  'get_partner_settings_inheritance', // #9763 Tier-1 read: partner settings inheritance counts + org drill-down
  'get_pax8_status', // W15 (#6785): tier-1 metadata; handler additionally requires partner scope and full access
  'get_peripheral_activity',
  'get_playbook_history',
  'get_process_samples', // Full-control W13 (#6783): tier-1 recorded process snapshot, device-scoped
  'get_quote',
  'get_recent_network_changes', // M3 Task 10 topology read
  'get_running_timer', // A-W06 Tier-1 read
  'get_s1_status',
  'get_s1_threats',
  'get_script_details',
  'get_script_execution',
  'get_script_execution_history',
  // AI script authoring: tier 1 by design — a proposal is inert until a
  // Tier-3 run_script consumes it, and the handler itself returns
  // feature_disabled while BREEZE_AI_SCRIPT_AUTHORING_ENABLED is off.
  'get_script_proposal',
  'get_security_compliance', // Full-control W11 (#6781): tier-1 status/compliance read, device-scoped
  'get_security_posture',
  'get_service_monitoring_status',
  'get_site', // A-W06 Tier-1 read
  // W01 (#6755)
  'get_sla_breaches',
  'get_sla_compliance_report',
  'get_snmp_metrics',
  'get_software_compliance',
  'get_ticket_approval_status', // #8196 W05 Tier-1 read-only (no decide/write-off tool exists)
  'get_timesheet', // A-W06 Tier-1 read
  'get_topology', // M4 Task 1 (#6000) bounded topology graph, Tier 1 read
  'get_topology_impact', // M3 Task 10 topology read
  'get_topology_monitoring_status', // M3-D12 (#5999) one-site monitoring status, Tier 1 read
  'get_trust_page_status', // Trust Center W2 (Ruling 15): Tier 1 read of the org's trust page status
  'get_user_experience_metrics',
  // W01 (#6755)
  'get_vault_status',
  'get_vm_restore_estimate',
  'get_vss_status', // W17 (#6788) TIER2_READONLY: a read-only command on one device, MFA and device axes in the handler
  'get_vulnerability_report',
  'google_email_report',
  'google_list_licenses',
  'google_list_user_groups',
  'google_lookup_user',
  'google_security_drift',
  'list_ai_agent_runs', // A-W06 Tier-1 read
  'list_ai_agent_schedules', // W10 (#6780) Tier-1 read
  'list_ai_agents', // A-W06 Tier-1 read
  'list_bmr_recoveries', // W17 (#6788) Tier-1 read: scalars only, device and site axes enforced in the handler
  'list_business_calendars', // #8973 W4 Tier-1 read
  'list_check_ins', // Wisp check-ins (#10991 W03): Tier 1 read of the grant's own thread; refuses without auth.wispGrant
  'list_concerns', // Wisp W05a: Tier 1 concern read; refuses without auth.wispGrant, ceiling-filtered by the service
  'list_configuration_policies',
  'list_contracts',
  'list_deliverable_templates',
  'list_deliverables', // a pure read, like the templates beside it
  'list_device_restore_point_attempts', // #8584: Tier 1 device-scoped ledger read, same as get_device_time_status
  'list_edr_detections', // EDR provider framework (#8166) Tier-1 read
  'list_fleet_designs', // W10 (#6780) Tier-1 read
  'list_flow_runs', // Tool Catalog W04 (#5219) Tier-1 read
  'list_flows', // Tool Catalog W03 (#5218) Tier-1 read
  'list_incidents', // A-W06 Tier-1 read
  'list_invoices',
  'list_links', // Wisp W08: Tier 1 thread-link read; refuses without auth.wispGrant, every link re-resolved
  // W01 (#6755)
  'list_monitors',
  'list_network_assets', // A-W06 Tier-1 read
  'list_org_contacts', // A-W06 Tier-1 read
  // W03: read-only document METADATA, same admission shape as the sibling
  // business-object list tools; bytes are not reachable from any tool.
  'list_org_documents',
  'list_organizations',
  'list_playbooks',
  'list_quotes',
  'list_remediation_suggestions', // A-W06 Tier-1 read
  // W01 (#6755)
  'list_remote_sessions',
  'list_script_templates',
  'list_scripts',
  'list_sites', // A-W06 Tier-1 read
  'list_ticket_routing_rules', // #8883 W5 Tier-1 read
  'list_time_entries', // A-W06 Tier-1 read
  'list_time_sync_issues',
  'lookup_distributor_product',
  'm365_list_group_memberships',
  'm365_lookup_user',
  'm365_query_groups',
  'm365_query_intune_devices',
  'm365_query_org',
  // m365_query_signins and m365_query_users are listed in
  // AGENT_DENIED_READ_TOOLS (W01-D5, quorum amendment WQ1, #6755): both are
  // org-wide tier-1 reads with no device axis, so they are denied to headless
  // agents explicitly rather than through the session-only filter.
  'm365_query_sites',
  'm365_recent_signins',
  'manage_alert_rules',
  // manage_maintenance_windows was admitted here (its unclassified mutation
  // actions fell to the base tier's read-only resolution) before W01-D3
  // (#6755) added them to TIER3_ACTIONS. Now that it carries a real
  // escalation, it is an action-multiplexed tool and an unresolvable action
  // (the empty-allowlist policy's {} call) denies — exactly the fail-closed
  // behavior isActionMultiplexedTool exists for.
  'manage_monitors', // Only get executes; retired mutations return guidance before DB access.
  'manage_service_monitors',
  'preview_configuration_change',
  'propose_script',
  // W01 (#6755)
  'query_agent_versions',
  'query_analytics',
  'query_audit_log',
  // W01 (#6755)
  'query_backup_sla',
  // W01 (#6755) follow-up
  'query_backups',
  // W01 (#6755) follow-up
  'query_c2c_connections',
  'query_change_log',
  // W01 (#6755)
  'query_compliance_policies',
  // W01 (#6755) follow-up
  'query_custom_fields',
  'query_device_workloads',
  'query_devices',
  // W01 (#6755) follow-up
  'query_dr_plans',
  // W01 (#6755)
  'query_hyperv_vms',
  'query_monitors',
  // W01 (#6755)
  'query_mssql_instances',
  // W01 (#6755) follow-up
  'query_psa_status',
  // W01 (#6755) follow-up
  'query_vaults',
  'query_webhooks',
  'read_artifact', // A-W05 (D13a): Tier 1 read, own-run/session scoped
  'recall', // Wisp W03: Tier 1 memory read; refuses without auth.wispGrant, ceiling-filtered by the broker
  'search_agent_logs',
  'search_catalog',
  'search_documentation', // A-W02 Task 5 declared it on the chat server (Tier 1 read)
  'search_logs',
  'search_packages', // Full-control W12 (#6782): tier-1 winget/Homebrew package search, no tenant data
  'search_pax8_products', // W15 (#6785): product metadata reads, partner scope enforced in handler
  // W01 (#6755)
  'search_script_library',
  'test_ticket_routing_rule', // #8883 W5 Tier-1 read (dry run)
  'validate_flow', // Tool Catalog W03 (#5218) Tier-1 read
];

describe('checkAgentGuardrails — fail closed for every registered tool', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The admitted set is DECLARED, not recomputed from the implementation. The
  // previous oracle re-derived `readOnly` with the same expression the
  // production code uses, against the same base.tier — it could not fail unless
  // someone edited both sides, and it proved only that the implementation
  // equals itself. Moving a mutating tool into TIER2_READONLY_TOOLS must break
  // this test and force a human decision.
  it('exactly these tools are admitted to an agent holding an empty allowlist', () => {
    const admitted = Object.keys(TOOL_TIERS)
      .filter((toolName) => checkAgentGuardrails(toolName, {}, EMPTY).allowed)
      .sort();
    expect(admitted).toEqual(EXPECTED_EMPTY_ALLOWLIST_ADMISSIONS);
  });

  for (const toolName of Object.keys(TOOL_TIERS)) {

    const base = checkGuardrails(toolName, {});
    if (
      base.tier === 3 || base.tier === 4 || !base.allowed
      || isSecretBearingTool(toolName) || AGENT_HUMAN_ONLY_TOOLS.has(toolName)
      || AGENT_DENIED_READ_TOOLS.has(toolName)
    ) {
      it(`${toolName}: explicit allowlisting cannot bypass unconditional denials`, () => {
        // A multiplexed tool needs a resolvable action — calling it with {} now
        // denies on that ground alone, which would mask what this asserts.
        const multiplexedAction = TIER3_ACTIONS[toolName]?.[0]
          ?? TIER2_ACTIONS[toolName]?.[0]
          ?? TIER1_ACTIONS[toolName]?.[0];
        const actionKey = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
        const input = multiplexedAction ? { [actionKey]: multiplexedAction } : {};
        const agent = checkAgentGuardrails(toolName, input, {
          ...EMPTY,
          toolAllowlist: [toolName],
        });
        const unconditionallyDenied = base.tier === 4
          || !base.allowed
          || BLOCKED_TOOLS.has(toolName)
          || isSecretBearingTool(toolName)
          || AGENT_HUMAN_ONLY_TOOLS.has(toolName)
          || AGENT_DENIED_READ_TOOLS.has(toolName);

        // Tier 4, blocked, secret-bearing, human-only and denied-read tools
        // remain denied even when the snapshot names them — these denials
        // sit upstream of the act branch and allowlisting can never reach
        // past them.
        if (unconditionallyDenied) {
          expect(agent.allowed).toBe(false);
          return;
        }

        // The DISPATCHED call's own tier/readOnly-ness governs the
        // expectation from here, not `base` above (computed from an empty
        // input purely to select which tools this test runs for). A
        // multiplexed tool's first listed action can itself downgrade to a
        // Tier-2 read-only call — e.g. execute_command's first TIER2_ACTIONS
        // entry, event_logs_list — which always auto-executes regardless of
        // mode or the act manifest; that's the required "readOnly Tier-2
        // semantics unchanged" invariant, not a act-branch outcome at all.
        const actualBase = checkGuardrails(toolName, input);
        const actuallyReadOnly = actualBase.tier === 1
          || (actualBase.tier === 2 && (actualBase.readOnly === true || TIER2_READONLY_TOOLS.has(toolName)));
        if (actuallyReadOnly) {
          expect(agent.allowed).toBe(true);
          return;
        }

        // Tier 3 under EMPTY's `mode: 'act'` (wave 4b): allowlisting alone no
        // longer unlocks execution — 'allowed' now tracks manifest
        // membership. A manifest-matched op executes (disposition 'act');
        // everything else records a proposal (disposition 'propose',
        // allowed:false), same as it would under shadow. This replaces the
        // pre-wave-4b placeholder where any allowlisted Tier-3 tool reached
        // an 'allow' disposition with requiresApproval:true.
        const manifestMatched = resolveActOperation(toolName, input) !== null;
        expect(agent.allowed).toBe(actualBase.tier === 3 && manifestMatched);
        if (actualBase.tier === 3) {
          expect(agent.disposition).toBe(manifestMatched ? 'act' : 'propose');
        }
      });
    }
  }

  // A non-string action made checkGuardrails skip its TIER3_ACTIONS escalation
  // and fall back to the tool's registered base tier — 1 for most multiplexed
  // tools — collapsing mutating tools to Tier 1 and skipping the allowlist.
  for (const hostile of [['write'], 42, { action: 'write' }, null, true] as const) {
    it(`denies a multiplexed tool whose action is ${JSON.stringify(hostile)}`, () => {
      for (const toolName of Object.keys(TOOL_ACTION_INPUT_KEYS)) {
        const key = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
        const verdict = checkAgentGuardrails(toolName, { [key]: hostile }, EMPTY);
        expect(verdict.allowed, `${toolName} admitted a non-string action`).toBe(false);
      }
    });
  }

  it('denies every tool when the agent is disabled or in off mode', () => {
    for (const toolName of Object.keys(TOOL_TIERS)) {
      expect(checkAgentGuardrails(toolName, {}, { ...EMPTY, enabled: false }).allowed).toBe(false);
      expect(checkAgentGuardrails(toolName, {}, { ...EMPTY, mode: 'off' }).allowed).toBe(false);
    }
  });

  it('shadow mode admits no mutating tool, even an allowlisted one', () => {
    for (const toolName of Object.keys(TOOL_TIERS)) {
      // Execution plane W04 (#5715): the four `workspace_*` tools are the ONE
      // deliberate exception, and they are named here rather than derived so
      // widening the exception takes an edit to this security suite. They are
      // not read-only (that is what makes them allowlist-gated), but there is
      // nothing for shadow mode to protect: the sandbox is inert, reachable
      // only by the run that owns it, and a "proposal" to write a file into it
      // is not something a human could meaningfully approve. See
      // TIER1_NON_READONLY_TOOLS in aiGuardrails.ts and the ordering proof in
      // aiGuardrails.workspace.contract.test.ts (the forced-allow sits AFTER
      // every structural deny, so allowlist and protected-resource refusals
      // still win).
      if (TIER1_NON_READONLY_TOOLS.has(toolName)) continue;
      const shadow = checkAgentGuardrails(toolName, {}, {
        ...EMPTY, mode: 'shadow', toolAllowlist: [toolName],
      });
      const readOnlyAdmitted = checkAgentGuardrails(toolName, {}, EMPTY).allowed;
      if (!readOnlyAdmitted) {
        expect(shadow.allowed, `${toolName} mutated under shadow mode`).toBe(false);
      }
    }
  });

  it('the shadow-mode exception is exactly the four workspace tools, and no more', () => {
    expect([...TIER1_NON_READONLY_TOOLS].sort()).toEqual([
      'workspace_cancel', 'workspace_collect', 'workspace_run', 'workspace_stage',
    ]);
  });

  it('finds a protected path nested inside a parameter object', () => {
    const policy = {
      ...EMPTY,
      toolAllowlist: ['execute_command'],
      protectedResources: { ...EMPTY.protectedResources, paths: ['C:\\Windows\\System32'] },
    };
    // execute_command carries its parameters in a nested `payload`, dispatching
    // the same agent commands as file_operations. A top-level key lookup never
    // saw them.
    expect(checkAgentGuardrails('execute_command', {
      commandType: 'file_list', payload: { path: 'C:\\Windows\\System32\\config' },
    }, policy).allowed).toBe(false);
  });

  it('finds a protected path in an ARRAY-valued parameter', () => {
    const policy = {
      ...EMPTY,
      toolAllowlist: ['disk_cleanup'],
      protectedResources: { ...EMPTY.protectedResources, paths: ['C:\\Windows\\System32'] },
    };
    expect(checkAgentGuardrails('disk_cleanup', {
      action: 'execute', paths: ['C:\\Temp', 'C:\\Windows\\System32\\drivers'],
    }, policy).allowed).toBe(false);
  });

  it('matches protected device tags case-insensitively', () => {
    const policy = {
      ...EMPTY,
      protectedResources: { ...EMPTY.protectedResources, deviceTags: ['production'] },
    };
    expect(checkAgentGuardrails('get_device', { tags: ['Production'] }, policy).allowed).toBe(false);
  });

  it('denies unknown tools even when allowlisted', () => {
    expect(checkAgentGuardrails('future_unregistered_tool', {}, {
      ...EMPTY,
      toolAllowlist: ['future_unregistered_tool'],
    }).allowed).toBe(false);
  });

  it('denies every explicitly blocked tool even when allowlisted', () => {
    for (const toolName of BLOCKED_TOOLS) {
      expect(checkAgentGuardrails(toolName, {}, {
        ...EMPTY,
        toolAllowlist: [toolName],
      }).allowed).toBe(false);
    }
  });

  it('denies every secret-bearing tool even when allowlisted', () => {
    for (const toolName of SECRET_BEARING_TOOLS) {
      expect(checkAgentGuardrails(toolName, {}, {
        ...EMPTY,
        toolAllowlist: [toolName],
      }).allowed).toBe(false);
    }
  });

  it('denies when the run policy snapshot is missing', () => {
    expect(checkAgentGuardrails('query_devices', {}, undefined).allowed).toBe(false);
    expect(checkAgentGuardrails('query_devices', {}, null).allowed).toBe(false);
  });

  it('denies every tool when autonomous agents are disabled', () => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'false');

    for (const toolName of Object.keys(TOOL_TIERS)) {
      expect(checkAgentGuardrails(toolName, {}, {
        ...EMPTY,
        toolAllowlist: [toolName],
      }).allowed).toBe(false);
    }
  });

  it('denies every tool when the feature flag is absent or malformed', () => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', '');
    expect(checkAgentGuardrails('query_devices', {}, EMPTY).allowed).toBe(false);

    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'maybe');
    expect(checkAgentGuardrails('query_devices', {}, EMPTY).allowed).toBe(false);
  });

  it('accepts the same truthy spellings as every other flag in config/env', () => {
    // The gate used to compare `!== 'true'` while the resolver used envFlag, so
    // BREEZE_AI_AGENTS_ENABLED=1 enabled the policy and denied every tool.
    for (const spelling of ['1', 'yes', 'on', 'TRUE']) {
      vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', spelling);
      expect(checkAgentGuardrails('query_devices', {}, EMPTY).allowed, spelling).toBe(true);
    }
  });

  it('admits read-only actions on mixed tools but denies mutating actions with an empty allowlist', () => {
    for (const [toolName, actions] of Object.entries(TIER2_READONLY_ACTIONS)) {
      const actionKey = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
      for (const action of actions) {
        expect(checkAgentGuardrails(toolName, { [actionKey]: action }, EMPTY).allowed).toBe(true);
      }
    }

    expect(checkAgentGuardrails('manage_services', { action: 'restart' }, EMPTY).allowed).toBe(false);
  });

  it('preserves Tier-3 metadata (tier, approvalScope) through the act disposition for a manifest-matched op', () => {
    // Pre-wave-4b, an allowlisted Tier-3 tool under mode 'act' fell through
    // to the base tier-3 arm unmodified: disposition 'allow', allowed:true,
    // requiresApproval:true. Wave 4b's act branch (this task) intercepts it
    // instead: a manifest-matched op still carries tier/approvalScope from
    // checkGuardrails' base (spread through), but requiresApproval flips to
    // false — act mode revalidates and executes rather than waiting on a
    // human approval step.
    const result = checkAgentGuardrails('run_script', { scriptId: 'script-1', deviceIds: ['dev-1'] }, {
      ...EMPTY,
      toolAllowlist: ['run_script'],
    });

    expect(result.disposition).toBe('act');
    expect(result.allowed).toBe(true);
    expect(result.tier).toBe(3);
    expect(result.requiresApproval).toBe(false);
    expect(result.approvalScope).toBeDefined();
  });

  it('an allowlisted Tier-3 tool with NO matching manifest entry proposes instead of executing under act', () => {
    // run_script with no scriptId cannot be normalized to a manifest target
    // (actManifest.ts's `matches` requires one) — it is exactly as
    // allowlisted as the case above, but not act-eligible, so it must
    // propose rather than silently fall back to unattended execution.
    const result = checkAgentGuardrails('run_script', {}, {
      ...EMPTY,
      toolAllowlist: ['run_script'],
    });

    expect(result.disposition).toBe('propose');
    expect(result.allowed).toBe(false);
  });

  it('honours exact tool:action allowlist entries', () => {
    const policy = { ...EMPTY, toolAllowlist: ['manage_services:restart'] };

    expect(checkAgentGuardrails('manage_services', { action: 'restart' }, policy).allowed).toBe(true);
    expect(checkAgentGuardrails('manage_services', { action: 'stop' }, policy).allowed).toBe(false);
  });

  it('denies protected services case-insensitively without prefix overmatching', () => {
    const policy = {
      ...EMPTY,
      toolAllowlist: ['manage_services:restart'],
      protectedResources: { ...EMPTY.protectedResources, services: ['MSSQLSERVER'] },
    };

    expect(checkAgentGuardrails('manage_services', {
      action: 'restart', serviceName: 'mssqlserver',
    }, policy).allowed).toBe(false);
    expect(checkAgentGuardrails('manage_services', {
      action: 'restart', serviceName: 'MSSQLSERVER-DEV',
    }, policy).allowed).toBe(true);
  });

  it('denies protected Windows paths case-insensitively, including subpaths only', () => {
    const policy = {
      ...EMPTY,
      toolAllowlist: ['file_operations:delete'],
      protectedResources: { ...EMPTY.protectedResources, paths: ['C:\\Windows\\System32'] },
    };

    expect(checkAgentGuardrails('file_operations', {
      action: 'delete', path: 'c:/WINDOWS/system32/drivers/x.sys',
    }, policy).allowed).toBe(false);
    expect(checkAgentGuardrails('file_operations', {
      action: 'delete', path: 'C:\\Windows\\Temp\\..\\System32\\drivers\\x.sys',
    }, policy).allowed).toBe(false);
    // file_operations has no ACT_MANIFEST entry, so a non-protected path
    // still never reaches 'allowed:true' under act — it proposes instead.
    // Asserting disposition (not `allowed`) is what proves the protected
    // check itself didn't fire here: a 'deny' above vs. a 'propose' here.
    expect(checkAgentGuardrails('file_operations', {
      action: 'delete', path: 'C:\\Windows\\System32-old\\x.sys',
    }, policy).disposition).toBe('propose');
  });

  it('denies protected registry keys case-insensitively, including subkeys only', () => {
    const policy = {
      ...EMPTY,
      toolAllowlist: ['registry_operations:delete_key'],
      protectedResources: { ...EMPTY.protectedResources, registryKeys: ['HKLM\\SYSTEM'] },
    };

    expect(checkAgentGuardrails('registry_operations', {
      action: 'delete_key', key: 'hklm\\system\\CurrentControlSet',
    }, policy).allowed).toBe(false);
    // registry_operations has no ACT_MANIFEST entry — see the same note on
    // the Windows-paths test above.
    expect(checkAgentGuardrails('registry_operations', {
      action: 'delete_key', key: 'HKLM\\SYSTEM-OLD',
    }, policy).disposition).toBe('propose');
  });

  it('denies inputs carrying a protected device tag', () => {
    const policy = {
      ...EMPTY,
      protectedResources: { ...EMPTY.protectedResources, deviceTags: ['production'] },
    };

    expect(checkAgentGuardrails('query_devices', { deviceTags: ['production'] }, policy).allowed).toBe(false);
    expect(checkAgentGuardrails('query_devices', { deviceTags: ['staging'] }, policy).allowed).toBe(true);
  });

  it("denies an explicit site selector outside the run device's site", () => {
    expect(checkAgentGuardrails('query_devices', { siteId: 'site-b' }, EMPTY).allowed).toBe(false);
    expect(checkAgentGuardrails('query_devices', { siteIds: ['site-a', 'site-b'] }, EMPTY).allowed).toBe(false);
    expect(checkAgentGuardrails('query_devices', { siteId: 'site-a' }, EMPTY).allowed).toBe(true);
  });

  it('denies explicit site selectors when the run device site is unavailable', () => {
    expect(checkAgentGuardrails('query_devices', { siteId: 'site-a' }, {
      ...EMPTY,
      deviceSiteId: null,
    }).allowed).toBe(false);
  });
});

/**
 * Task 2's own disposition matrix, spelled out explicitly rather than left
 * to infer from the tests above — the plan calls this "the heart of the
 * wave", so each row gets its own named test rather than a shared loop that
 * would blur which case failed.
 */
describe('Task 2 — act disposition matrix', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const actPolicy = (overrides: Partial<AgentGuardrailPolicy> = {}) =>
    policyWith({ mode: 'act', ...overrides });

  it('act + manifest-matched restart => act (executes, no approval)', () => {
    const check = checkAgentGuardrails(
      'manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      actPolicy({ toolAllowlist: ['manage_services:restart'] }),
    );
    expect(check.disposition).toBe('act');
    expect(check.allowed).toBe(true);
    expect(check.requiresApproval).toBe(false);
  });

  it('act + stop (same tool, non-manifest action) => propose, not act', () => {
    const check = checkAgentGuardrails(
      'manage_services',
      { deviceId: 'dev-1', action: 'stop', serviceName: 'spooler' },
      actPolicy({ toolAllowlist: ['manage_services:stop'] }),
    );
    expect(check.disposition).toBe('propose');
    expect(check.allowed).toBe(false);
  });

  it('act + execute_command => propose — the lower-level alias path is never act-eligible', () => {
    // A mutating commandType with no TIER2_ACTIONS entry stays base Tier 3
    // (allowed:true, requiresApproval:true from checkGuardrails) — this is
    // NOT a readOnly downgrade, so it genuinely reaches the act branch and
    // must still fail to match the manifest.
    const check = checkAgentGuardrails(
      'execute_command',
      { deviceId: 'dev-1', commandType: 'kill_process', payload: { pid: '4242' } },
      actPolicy({ toolAllowlist: ['execute_command'] }),
    );
    expect(check.disposition).toBe('propose');
    expect(check.allowed).toBe(false);
  });

  it('act + a genuinely unknown (tier-4) tool still denies, even fed a manifest-shaped input — ordering proof', () => {
    // Proves the tier-4/unknown-tool denial in checkAgentGuardrails fires
    // BEFORE the mode branch is ever reached: an act-looking payload on a
    // tool the registry has never heard of is not "rescued" into a proposal
    // or an execution, it is denied on the same unconditional ground a
    // read-only call to it would be.
    const check = checkAgentGuardrails(
      'manage_services_nonexistent',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      actPolicy({ toolAllowlist: ['manage_services_nonexistent'] }),
    );
    expect(check.tier).toBe(4);
    expect(check.disposition).toBe('deny');
    expect(check.allowed).toBe(false);
  });

  it('act + secret-bearing tool still denies, even allowlisted and manifest-shaped — ordering proof', () => {
    // isSecretBearingTool's check sits above the mode branch too; assert it
    // against every entry in the real registry, not a single sample.
    for (const toolName of SECRET_BEARING_TOOLS) {
      const check = checkAgentGuardrails(
        toolName,
        { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
        actPolicy({ toolAllowlist: [toolName] }),
      );
      expect(check.disposition, toolName).toBe('deny');
      expect(check.allowed, toolName).toBe(false);
    }
  });

  it('act + a read-only tool => allow (never enters the act/propose branch at all)', () => {
    const check = checkAgentGuardrails('get_device_details', { deviceId: 'dev-1' }, actPolicy());
    expect(check.disposition).toBe('allow');
    expect(check.allowed).toBe(true);
  });

  it('off + a manifest-matched call still denies — mode gate precedes the manifest entirely', () => {
    const check = checkAgentGuardrails(
      'manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({ mode: 'off', toolAllowlist: ['manage_services:restart'] }),
    );
    expect(check.disposition).toBe('deny');
    expect(check.allowed).toBe(false);
  });

  it('shadow + the exact same manifest-matched call => propose, never act — modes never leak into each other', () => {
    const check = checkAgentGuardrails(
      'manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({ mode: 'shadow', toolAllowlist: ['manage_services:restart'] }),
    );
    expect(check.disposition).toBe('propose');
    expect(check.allowed).toBe(false);
  });

  it('the manifest key set reachable via checkAgentGuardrails matches ACT_MANIFEST exactly (no drift between the two modules)', () => {
    // manage_services / disk_cleanup / run_script / execute_playbook each get
    // one representative matching call; the virtual remediation_suggestion
    // key is intentionally excluded — it is never reachable via a raw
    // checkAgentGuardrails dispatch (Task 7). manage_processes.kill is also
    // excluded — deferred out of act-manifest v1 (#3826 scoped re-review):
    // see the dedicated test below.
    const reachableKeys = new Set(
      [
        checkAgentGuardrails('manage_services', { deviceId: 'dev-1', action: 'restart', serviceName: 'x' },
          actPolicy({ toolAllowlist: ['manage_services'] })),
        checkAgentGuardrails('disk_cleanup', { deviceId: 'dev-1', action: 'execute', paths: ['/tmp/a'] },
          actPolicy({ toolAllowlist: ['disk_cleanup'] })),
        checkAgentGuardrails('run_script', { scriptId: 's-1', deviceIds: ['dev-1'] },
          actPolicy({ toolAllowlist: ['run_script'] })),
        checkAgentGuardrails('execute_playbook', { deviceId: 'dev-1', playbookId: 'pb-1' },
          actPolicy({ toolAllowlist: ['execute_playbook'] })),
      ].map((c) => c.disposition),
    );
    expect(reachableKeys).toEqual(new Set(['act']));
    // 5 manifest entries total; 4 are reachable through a raw tool call, 1
    // (remediation_suggestion) is virtual — see actManifest.test.ts.
    expect(ACT_MANIFEST.length).toBe(5);
  });

  it('act + manage_processes kill => propose, exactly like shadow — deferred out of v1 (#3826), no capability regression', () => {
    // manage_processes.kill was removed from ACT_MANIFEST (unreachable via
    // the agent SDK to begin with — manage_processes is not in TOOL_TIERS —
    // and its identity pin was never implemented). Under act mode this call
    // now falls through to the ordinary unmatched-mutation branch, which
    // records a proposal exactly like shadow mode would for the same call:
    // no capability regression, since nothing could execute it before either.
    const actCheck = checkAgentGuardrails(
      'manage_processes',
      { deviceId: 'dev-1', action: 'kill', processId: '1', processName: 'x' },
      actPolicy({ toolAllowlist: ['manage_processes'] }),
    );
    expect(actCheck.disposition).toBe('propose');
    expect(actCheck.allowed).toBe(false);

    const shadowCheck = checkAgentGuardrails(
      'manage_processes',
      { deviceId: 'dev-1', action: 'kill', processId: '1', processName: 'x' },
      policyWith({ mode: 'shadow', toolAllowlist: ['manage_processes'] }),
    );
    expect(shadowCheck.disposition).toBe('propose');
    expect(shadowCheck.allowed).toBe(false);
  });
});

/**
 * AGENT_DENIED_READ_TOOLS (W01-D5, quorum amendments WQ1/WQ2, #6755): tier-1
 * reads a headless agent may never call, whatever its allowlist says. Pinned
 * as a literal so a membership change is a deliberate, reviewed edit.
 */
const EXPECTED_AGENT_DENIED_READ_TOOLS = [
  'get_operator_task', // W10 (#6780, QW5)
  // W18 PR A (#6789, Decision 4): identity reads, and the partner-scope summary / readiness reads.
  'get_account_readiness',
  'get_org_summary',
  'get_user',
  'list_portal_users',
  'list_roles',
  'list_users',
  'get_user_risk_detail',
  'get_sensitive_data_overview',
  'get_user_risk_scores',
  'm365_query_signins', // WQ1
  'list_operator_tasks', // W10 (#6780, QW5)
  'm365_query_users', // WQ1
  'query_c2c_jobs', // WQ2
  'search_c2c_items',
].sort();

describe('AGENT_DENIED_READ_TOOLS (W01-D5 / WQ1 / WQ2, #6755)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is exactly the pinned set, each registered and each with a real reason (>= 20 chars)', () => {
    expect([...AGENT_DENIED_READ_TOOLS.keys()].sort()).toEqual(EXPECTED_AGENT_DENIED_READ_TOOLS);
    for (const [name, reason] of AGENT_DENIED_READ_TOOLS) {
      expect(aiTools.has(name), `${name}: not a registered tool`).toBe(true);
      expect(reason.trim().length, `${name}: reason must say why (>= 20 chars)`).toBeGreaterThanOrEqual(20);
    }
  });

  it('every W18 identity read stays in AGENT_DENIED_READ_TOOLS; get_audit_retention alone stays reachable (#6789)', () => {
    for (const name of ['list_users', 'get_user', 'list_roles', 'list_portal_users', 'get_org_summary', 'get_account_readiness']) {
      expect(AGENT_DENIED_READ_TOOLS.has(name), name).toBe(true);
    }
    expect(AGENT_DENIED_READ_TOOLS.has('get_audit_retention')).toBe(false);
  });

  it('is disjoint from AGENT_HUMAN_ONLY_TOOLS', () => {
    for (const name of AGENT_DENIED_READ_TOOLS.keys()) {
      expect(AGENT_HUMAN_ONLY_TOOLS.has(name), `${name}: also in AGENT_HUMAN_ONLY_TOOLS`).toBe(false);
    }
  });

  for (const name of EXPECTED_AGENT_DENIED_READ_TOOLS) {
    it(`${name}: denied to an agent principal even when it is the ONLY allowlist entry`, () => {
      const check = checkAgentGuardrails(name, {}, policyWith({ toolAllowlist: [name] }));
      expect(check.disposition).toBe('deny');
      expect(check.allowed).toBe(false);
      expect(check.reason).toMatch(/never available to agents/);
    });

    it(`${name}: chat/Helper path (checkGuardrails, not checkAgentGuardrails) is unaffected — still allowed`, () => {
      const chatCheck = checkGuardrails(name, {});
      expect(chatCheck.allowed).toBe(true);
      expect(chatCheck.tier).toBe(1);
    });

    it(`${name}: excluded from listAgentReachableTools()`, () => {
      expect(listAgentReachableTools()).not.toContain(name);
    });
  }

  it('control: an already-exposed read (query_devices) is allowed for an agent principal', () => {
    const check = checkAgentGuardrails('query_devices', {}, policyWith({ toolAllowlist: ['query_devices'] }));
    expect(check.disposition).not.toBe('deny');
    expect(check.allowed).toBe(true);
  });

  it('isNeverAgentTool agrees with checkAgentGuardrails: every denied name is unconditionally denied, and query_devices is not', () => {
    for (const name of EXPECTED_AGENT_DENIED_READ_TOOLS) {
      expect(isNeverAgentTool(name), `${name}: isNeverAgentTool should be true`).toBe(true);
    }
    expect(isNeverAgentTool('query_devices')).toBe(false);
  });

  it('isNeverAgentTool agrees with listAgentReachableTools: no reachable name is ever isNeverAgentTool', () => {
    for (const name of listAgentReachableTools()) {
      expect(isNeverAgentTool(name), `${name}: reachable but isNeverAgentTool is true`).toBe(false);
    }
  });
});

// W02 (#6756), spec D4 action level: single actions of an otherwise
// agent-reachable tool that a headless agent may never call.
describe('AGENT_HUMAN_ONLY_ACTIONS (W02-D2, #6756)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is exactly manage_tags add/remove, the two W11 audit-baseline writes, the W12 uninstall, the fleet-inventory remove and keep_removing_off, the W13 device-function set and the W14 legal-document writes, each with a real reason', () => {
    expect([...AGENT_HUMAN_ONLY_ACTIONS.keys()].sort()).toEqual([
      // W14 PR B (#6784): accounting writes leave the tenant (and overwrite the provider's records).
      'manage_accounting_sync:link_mapping', 'manage_accounting_sync:push', 'manage_accounting_sync:push_bulk',
      'manage_accounting_sync:sync_mapping', 'manage_accounting_sync:unlink_mapping',
      // W11-D8 (#6781, quorum QW5/QW9): users-FK writes a user-owned release would run without the run's ceiling.
      'manage_audit_baselines:create', 'manage_audit_baselines:request_apply',
      // W14 (#6784): agreement templates and signed agreements are the legal documents customers sign.
      'manage_contract_documents:link',
      'manage_contract_templates:archive', 'manage_contract_templates:create', 'manage_contract_templates:create_version',
      'manage_contract_templates:publish', 'manage_contract_templates:update',
      // W14 PR B (#6784): generating an invoice bills (and may email) the customer.
      'manage_contracts:generate_invoice',
      // W13 (#6783): function is an allowed execution-targeting filter -> dynamic groups -> run scope.
      'manage_device_function:set',
      // W12 (#6782, quorum QW6): irreversible removal on a customer machine (conservative D4 exception).
      'manage_device_software:uninstall',
      // W15: billable orders and terminal cancellations require a person.
      'manage_pax8_orders:submit',
      // #14640: the release runs a removal only for the person who asked for it; turning keep removing off is
      // organization-wide, which no device-bound run may write.
      'manage_software_inventory:keep_removing_off', 'manage_software_inventory:remove',
      'manage_tags:add', 'manage_tags:remove',
      // W13 PR B (#6783): tenant-variable values are script inputs.
      'manage_tenant_variables:create', 'manage_tenant_variables:delete', 'manage_tenant_variables:update',
    ]);
    for (const reason of AGENT_HUMAN_ONLY_ACTIONS.values()) expect(reason.length).toBeGreaterThanOrEqual(20);
  });

  it('every key names a real registry action of a tool that is not already never-agent', () => {
    for (const key of AGENT_HUMAN_ONLY_ACTIONS.keys()) {
      const [tool, action] = key.split(':');
      expect(toolActionEnum(tool!), key).toContain(action);
      expect(isNeverAgentTool(tool!), key).toBe(false);
    }
  });

  const tagPolicy = policyWith({ mode: 'act', toolAllowlist: ['manage_tags', 'manage_tags:add', 'manage_tags:remove'] });

  it('denies an allowlisted manage_tags:add (self-scope widening)', () => {
    const check = checkAgentGuardrails('manage_tags', { action: 'add', deviceId: 'dev-1', tags: ['x'] }, tagPolicy);
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/never available to agents/);
  });

  it('denies an allowlisted manage_tags:remove (a removal can admit a device to a negative-rule dynamic group)', () => {
    const check = checkAgentGuardrails('manage_tags', { action: 'remove', deviceId: 'dev-1', tags: ['x'] }, tagPolicy);
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/never available to agents/);
  });

  it('control: an allowlisted mutation of another tool is not denied for the human-only reason', () => {
    const check = checkAgentGuardrails('manage_services',
      { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' },
      policyWith({ mode: 'shadow', toolAllowlist: ['manage_services:restart'] }));
    expect(check.reason ?? '').not.toMatch(/human-only/);
    expect(check.disposition).toBe('propose');
  });

  it('control: manage_tags:list still reaches an agent', () => {
    const check = checkAgentGuardrails('manage_tags', { action: 'list', deviceId: 'dev-1' }, tagPolicy);
    expect(check.disposition).toBe('allow');
  });

  // #10149 (QW9, lifting W04-D8): add_devices/remove_devices are supervised,
  // so an allowlisted call becomes a proposal a person approves — never an
  // unattended membership write. Membership still feeds run scope
  // (triggers.deviceGroupIds, runResourceScope.ts), which is why they are not
  // act-eligible and why an unallowlisted call still denies.
  const groupPolicy = policyWith({
    mode: 'act', toolAllowlist: ['manage_groups', 'manage_groups:add_devices', 'manage_groups:remove_devices'],
  });

  it.each(['add_devices', 'remove_devices'])('an allowlisted manage_groups:%s is a tier-3 proposal, not a deny and not an act', (action) => {
    const check = checkAgentGuardrails('manage_groups', { action, groupId: 'g-1', deviceIds: ['dev-1'] }, groupPolicy);
    expect(check.disposition).toBe('propose');
    expect(check.tier).toBe(3);
    expect(check.allowed).toBe(false);
    expect(check.reason ?? '').not.toMatch(/human-only/);
  });

  it.each(['add_devices', 'remove_devices'])('manage_groups:%s resolves to the supervised approval class and is not act-eligible', (action) => {
    expect(resolveApprovalScope('manage_groups', action, { action, groupId: 'g-1', deviceIds: ['dev-1'] })).toBe('supervised');
    expect(ACT_MANIFEST.some((op) => op.key.startsWith("manage_groups"))).toBe(false);
    expect(resolveActOperation('manage_groups', { action, groupId: 'g-1', deviceIds: ['dev-1'] })).toBeNull();
  });

  it.each(['add_devices', 'remove_devices'])('an unallowlisted manage_groups:%s still denies on the allowlist', (action) => {
    const check = checkAgentGuardrails('manage_groups', { action, groupId: 'g-1', deviceIds: ['dev-1'] },
      policyWith({ mode: 'act', toolAllowlist: ['manage_groups:list'] }));
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/not in the agent's allowlist/);
  });

  it('control: manage_groups:list still reaches an agent', () => {
    const check = checkAgentGuardrails('manage_groups', { action: 'list' }, groupPolicy);
    expect(check.disposition).toBe('allow');
  });

  // W11-D8 (#6781): the audit-baseline writes are human-only actions; the reads stay reachable.
  const baselinePolicy = policyWith({
    mode: 'act', toolAllowlist: ['manage_audit_baselines', 'manage_audit_baselines:create', 'manage_audit_baselines:request_apply'],
  });

  it.each([
    ['create', { name: 'CIS L1', osType: 'windows', profile: 'cis_l1' }],
    ['request_apply', { baselineId: 'b-1', deviceIds: ['dev-1'] }],
  ] as const)('denies an allowlisted manage_audit_baselines:%s', (action, extra) => {
    const check = checkAgentGuardrails('manage_audit_baselines', { action, ...extra }, baselinePolicy);
    expect(check.disposition).toBe('deny');
    expect(check.reason).toMatch(/never available to agents/);
  });

  it('control: manage_audit_baselines:list still reaches an agent', () => {
    const check = checkAgentGuardrails('manage_audit_baselines', { action: 'list' }, baselinePolicy);
    expect(check.disposition).toBe('allow');
  });

  it.each(['manage_access_reviews', 'manage_pam_rules'])('%s is never offered to an agent, reads included (W11 D4 exception)', (tool) => {
    const read = tool === 'manage_pam_rules' ? 'list_rules' : 'list';
    const check = checkAgentGuardrails(tool, { action: read }, policyWith({ mode: 'act', toolAllowlist: [tool, `${tool}:${read}`] }));
    expect(check.disposition).toBe('deny');
  });

  // W12 (#6782): uninstall is a human-only action; update becomes a proposal; homebrew and custom fields never reach an agent.
  it('denies an allowlisted manage_device_software:uninstall; update is not auto-allowed', () => {
    const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_device_software', 'manage_device_software:update', 'manage_device_software:uninstall'] });
    const uninstall = checkAgentGuardrails('manage_device_software', { action: 'uninstall', deviceId: 'dev-1', name: 'App' }, policy);
    expect(uninstall.disposition).toBe('deny');
    expect(uninstall.reason).toMatch(/never available to agents/);
    expect(checkAgentGuardrails('manage_device_software', { action: 'update', deviceId: 'dev-1', name: 'App' }, policy).disposition).not.toBe('allow');
  });

  // #14640: removing an application from the fleet inventory is a person's action; previewing and stopping are not.
  describe('manage_software_inventory removal (#14640)', () => {
    const tool = 'manage_software_inventory';
    const policy = policyWith({
      mode: 'act', toolAllowlist: [tool, `${tool}:remove`, `${tool}:remove_preview`, `${tool}:stop_removal`, `${tool}:keep_removing_off`],
    });
    const title = { orgId: 'org-1', softwareName: 'App' };

    it('denies an allowlisted remove, with or without keepRemoving', () => {
      for (const extra of [{}, { keepRemoving: true }]) {
        const check = checkAgentGuardrails(tool, { action: 'remove', ...title, deviceIds: ['dev-1'], ...extra }, policy);
        expect(check.disposition).toBe('deny');
        expect(check.reason).toMatch(/never available to agents/);
      }
    });

    it('denies an allowlisted keep_removing_off', () => {
      const check = checkAgentGuardrails(tool, { action: 'keep_removing_off', ...title }, policy);
      expect(check.disposition).toBe('deny');
      expect(check.reason).toMatch(/never available to agents/);
    });

    it('the reason says what to do instead', () => {
      expect(AGENT_HUMAN_ONLY_ACTIONS.get(`${tool}:remove`)).toMatch(/organization-wide.*remove_preview.*bound to devices.*a person starts/);
      expect(AGENT_HUMAN_ONLY_ACTIONS.get(`${tool}:keep_removing_off`)).toMatch(/an agent reports/);
    });

    it('control: remove_preview still runs and stop_removal is still a proposal', () => {
      expect(checkAgentGuardrails(tool, { action: 'remove_preview', ...title }, policy).disposition).toBe('allow');
      expect(checkAgentGuardrails(tool, { action: 'stop_removal', ...title }, policy).disposition).toBe('propose');
    });

    it('control: a person\'s removal is still one supervised approval', () => {
      expect(checkGuardrails(tool, { action: 'remove', ...title, deviceIds: ['dev-1'] }))
        .toMatchObject({ tier: 3, allowed: true, requiresApproval: true, approvalScope: 'supervised' });
    });
  });

  it.each([
    ['bootstrap_homebrew', { deviceId: 'dev-1' }],
    ['manage_custom_fields', { action: 'create_definition', name: 'x', fieldKey: 'x', type: 'text' }],
  ] as const)('%s is never offered to an agent (W12 D4 exception)', (tool, input) => {
    const check = checkAgentGuardrails(tool, input, policyWith({ mode: 'act', toolAllowlist: [tool] }));
    expect(check.disposition).toBe('deny');
  });

  describe('W14 PR B (#6784)', () => {
    it.each(['generate_invoice'])('denies an allowlisted manage_contracts:%s (money)', (action) => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_contracts', `manage_contracts:${action}`] });
      const check = checkAgentGuardrails('manage_contracts', { action, contractId: 'c-1' }, policy);
      expect(check.disposition).toBe('deny');
      expect(check.reason).toMatch(/never available to agents/);
    });

    it.each(['link_mapping', 'unlink_mapping', 'sync_mapping', 'push', 'push_bulk'])(
      'denies an allowlisted manage_accounting_sync:%s (leaves the tenant)', (action) => {
        const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_accounting_sync', `manage_accounting_sync:${action}`] });
        expect(checkAgentGuardrails('manage_accounting_sync', { action, provider: 'xero' }, policy).disposition).toBe('deny');
      },
    );

    it('control: preview_invoice and the accounting reads reach an agent with no allowlist entry', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: [] });
      expect(checkAgentGuardrails('manage_contracts', { action: 'preview_invoice', contractId: 'c-1' }, policy).disposition).toBe('allow');
      expect(checkAgentGuardrails('manage_accounting_sync', { action: 'status', provider: 'xero' }, policy).disposition).toBe('allow');
    });
  });

  describe('W14 (#6784)', () => {
    it.each(['create', 'update', 'create_version', 'publish', 'archive'])('denies an allowlisted manage_contract_templates:%s (legal documents)', (action) => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_contract_templates', `manage_contract_templates:${action}`] });
      const check = checkAgentGuardrails('manage_contract_templates', { action, templateId: 't-1', name: 'n' }, policy);
      expect(check.disposition).toBe('deny');
      expect(check.reason).toMatch(/never available to agents/);
    });

    it('denies an allowlisted manage_contract_documents:link', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_contract_documents', 'manage_contract_documents:link'] });
      expect(checkAgentGuardrails('manage_contract_documents', { action: 'link', documentId: 'd', contractId: 'c' }, policy).disposition).toBe('deny');
    });

    it('control: template / document / rate-card / settings reads reach an agent with no allowlist entry', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: [] });
      expect(checkAgentGuardrails('manage_contract_templates', { action: 'list' }, policy).disposition).toBe('allow');
      expect(checkAgentGuardrails('manage_contract_documents', { action: 'list' }, policy).disposition).toBe('allow');
      expect(checkAgentGuardrails('manage_billing_profiles', { action: 'list' }, policy).disposition).toBe('allow');
      expect(checkAgentGuardrails('manage_billing_settings', { action: 'get_partner' }, policy).disposition).toBe('allow');
    });

    it('rate-card and settings writes are proposals, never direct', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_billing_profiles:update', 'manage_billing_settings:update_org'] });
      expect(checkAgentGuardrails('manage_billing_profiles', { action: 'update', profileId: 'p' }, policy).disposition).not.toBe('allow');
      expect(checkAgentGuardrails('manage_billing_settings', { action: 'update_org', orgId: 'o' }, policy).disposition).not.toBe('allow');
    });
  });

  describe('W13 PR B (#6783)', () => {
    it.each(['create', 'update', 'delete'])('denies an allowlisted manage_tenant_variables:%s (script inputs)', (action) => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_tenant_variables', `manage_tenant_variables:${action}`] });
      const check = checkAgentGuardrails('manage_tenant_variables', { action, key: 'k', value: 'v' }, policy);
      expect(check.disposition).toBe('deny');
      expect(check.reason).toMatch(/never available to agents/);
    });

    it('control: tenant-variable list and support-session list reach an agent with no allowlist entry', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: [] });
      expect(checkAgentGuardrails('manage_tenant_variables', { action: 'list' }, policy).disposition).toBe('allow');
      expect(checkAgentGuardrails('manage_support_sessions', { action: 'list' }, policy).disposition).toBe('allow');
    });

    it('event-log list_logs is read-only to an agent; query and support-session end become proposals', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['browse_device_event_log:query', 'manage_support_sessions:end'] });
      expect(checkAgentGuardrails('browse_device_event_log', { action: 'list_logs', deviceId: 'dev-1' }, policyWith({ mode: 'act', toolAllowlist: [] })).disposition).toBe('allow');
      expect(checkAgentGuardrails('browse_device_event_log', { action: 'query', deviceId: 'dev-1', logName: 'Security' }, policy).disposition).not.toBe('allow');
      expect(checkAgentGuardrails('manage_support_sessions', { action: 'end', sessionId: 's-1' }, policy).disposition).not.toBe('allow');
    });
  });

  describe('W13 device inventory and ops (#6783)', () => {
    it('denies an allowlisted manage_device_function:set (dynamic-group targeting feeds run scope)', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_device_function', 'manage_device_function:set'] });
      const check = checkAgentGuardrails('manage_device_function', { action: 'set', deviceId: 'dev-1', functionKey: 'file_server' }, policy);
      expect(check.disposition).toBe('deny');
      expect(check.reason).toMatch(/never available to agents/);
    });

    it('control: manage_device_function:get reaches an agent with no allowlist entry', () => {
      const check = checkAgentGuardrails('manage_device_function', { action: 'get', deviceId: 'dev-1' }, policyWith({ mode: 'act', toolAllowlist: [] }));
      expect(check.disposition).toBe('allow');
    });

    it.each([
      ['get_device_events', { deviceId: 'dev-1' }],
      ['get_device_health', { deviceId: 'dev-1' }],
      ['get_process_samples', { deviceId: 'dev-1' }],
      ['get_management_posture', {}],
      ['manage_device_links', { action: 'list' }],
      ['manage_manual_assets', { action: 'list' }],
      ['manage_device_warranty', { action: 'expiring' }],
    ] as const)('%s read reaches an agent without an allowlist entry', (tool, input) => {
      expect(checkAgentGuardrails(tool, input, policyWith({ mode: 'act', toolAllowlist: [] })).disposition).toBe('allow');
    });

    it('a manual-asset delete and a warranty refresh become proposals, never inline', () => {
      const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_manual_assets:delete', 'manage_device_warranty:refresh'] });
      expect(checkAgentGuardrails('manage_manual_assets', { action: 'delete', assetId: 'a-1' }, policy).disposition).not.toBe('allow');
      expect(checkAgentGuardrails('manage_device_warranty', { action: 'refresh', deviceId: 'dev-1' }, policy).disposition).not.toBe('allow');
    });
  });

  it('control: get_device_software reaches an agent without an allowlist entry', () => {
    expect(checkAgentGuardrails('get_device_software', { deviceId: 'dev-1' }, policyWith({ mode: 'act', toolAllowlist: [] })).disposition).toBe('allow');
  });

  it('control: the W11 recovery-key list reaches an agent; rotate becomes a proposal', () => {
    const policy = policyWith({ mode: 'act', toolAllowlist: ['manage_recovery_keys', 'manage_recovery_keys:rotate'] });
    expect(checkAgentGuardrails('manage_recovery_keys', { action: 'list', deviceId: 'dev-1' }, policy).disposition).toBe('allow');
    expect(checkAgentGuardrails('manage_recovery_keys', { action: 'rotate', deviceId: 'dev-1' }, policy).disposition).not.toBe('allow');
  });
});

// Network-isolation W13 (#10101, spec §2): lifting a containment is a four-eyes
// human decision. An agent principal is denied outright — not even a proposal —
// whatever its allowlist or mode says.
describe('release_containment never reaches an agent principal (W13 #10101)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const input = {
    deviceId: 'dev-1',
    isolationId: '33333333-3333-4333-8333-333333333333',
    reason: 'Incident contained and cleaned',
  };

  it('is a registered Tier-3 four-eyes tool (so this suite is not vacuous)', () => {
    expect(TOOL_TIERS.release_containment).toBe(3);
    expect(resolveApprovalScope('release_containment', undefined, input)).toBe('four_eyes');
  });

  it.each(['act', 'shadow'] as const)('%s mode, explicitly allowlisted: deny — never allow, act or propose', (mode) => {
    for (const toolAllowlist of [['release_containment'], ['release_containment', 'execute_containment']]) {
      const check = checkAgentGuardrails('release_containment', input, policyWith({ mode, toolAllowlist }));
      expect(check.disposition).toBe('deny');
      expect(check.allowed).toBe(false);
      expect(check.reason).toMatch(/human-only and is never available to agents/);
    }
  });

  it('is never offered to an agent in the catalog', () => {
    expect(isNeverAgentTool('release_containment')).toBe(true);
    expect(aiTools.has('release_containment')).toBe(true);
    expect(listAgentReachableTools()).not.toContain('release_containment');
  });
});


// W5 PR C (#5220): flow tools are never Tier-1 listed statically — no
// TOOL_TIERS entry, so checkAgentGuardrails denies a flow__ name unless the
// agent path passes its live resolved tier (services/flows/agentFlowTools.ts).
describe('flow tools are never statically tiered (W5 PR C)', () => {
  it('no flow__ name in TOOL_TIERS; an unresolved flow__ call is denied', () => {
    expect(Object.keys(TOOL_TIERS).some((n) => n.startsWith('flow__'))).toBe(false);
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
    try {
      const policy = {
        enabled: true, mode: 'shadow', toolAllowlist: ['flow__weekly_report'],
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] }, deviceId: null, deviceSiteId: null,
      } as AgentGuardrailPolicy;
      expect(checkAgentGuardrails('flow__weekly_report', {}, policy).disposition).toBe('deny');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
