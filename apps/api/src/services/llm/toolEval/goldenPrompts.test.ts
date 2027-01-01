import { describe, expect, it } from 'vitest';
import { TOOL_TIERS } from '../../aiAgentSdkTools';
import { aiTools } from '../../aiToolNames';
import '../../aiTools';
import { toolInputSchemas } from '../../aiToolSchemas';
import { GOLDEN_CASES } from './goldenPrompts';

// A-W02 Task 5 declares the currently mute documentation tool; remove this set then.
const PENDING_DECLARATION = new Set<string>([]); // search_documentation was declared by A-W02 (#6341)

// The plan's fixed prompts also referenced pre-existing #3300 gaps (the
// KNOWN_MISSING_TOOL_TIERS list, emptied and deleted in full-control W04 #6758).
// Preserve them in the eval: unavailable tools must still count as misses, not
// disappear from the baseline. A-W01 must not change product tool exposure.
// Frozen at A-W01; only shrink this set as declarations land. Unlike the g57
// exception above, these tools are not promised declarations by A-W02.
//
// Spec 2026-09-23 W01 (#6755) declared 11 of these (the L1 reads it wired);
// removed here rather than left stale, per this test's own "now declared;
// remove the exception" assertion below. W02 (#6756) declared manage_quotes,
// manage_tags and manage_tickets. W03 (#6757) declared restore_snapshot,
// trigger_backup and trigger_mssql_backup, which empties the set.
const BASELINE_UNDECLARED_TOOLS = new Set<string>([]);

describe('GOLDEN_CASES', () => {
  it('has 148 unique ids', () => {
    // g68 (#8167 W03): EDR-framework containment. g69 (#8167 W03 PR-B): EDR "sync now".
    // g70-g75 (full-control W02, #6756; the plan's g73-g78): PSA/billing writes.
    // g76-g78 (full-control W03, #6757): backup restore, DR rehearsal, Hyper-V power.
    // g79-g81 (full-control W04, #6758): process kill, containment, agent restart.
    // g82-g84 (full-control W06, #6776): ticket config, checklist templates, time suggestions.
    // g85-g87 (full-control W07, #6777): correlation explain, device anomalies, reliability offenders.
    // g88-g90 (full-control W08, #6778): topology node relationships, diagnostic start, template preview.
    // g91-g93 (full-control W09, #6779): asset probe, SNMP metric history, UniFi sync + status.
    // g94-g96 (full-control W10, #6780): device AI activity, operator task list, fleet design list.
    // g97-g99 (full-control W11, #6781): security score trend, dismiss a recommendation, rotate a recovery key (supervised).
    // g100-g102 (full-control W12, #6782): installed software, deploy a catalog package (supervised), inventory approve (supervised).
    // g103-g105 (full-control W13, #6783 PR A): device events + health, expiring warranties, set a device function (supervised).
    // g106-g108 (full-control W13, #6783 PR B): live event-log query (supervised), tenant variables, end a support session (supervised).
    // g109-g111 (full-control W14, #6784 PR A): an org's rate card, publish a template version (supervised), device billing.
    // g112-g113 (full-control W14, #6784 PR B): generate a contract invoice (preview, then four-eyes), push to Xero (four-eyes).
    // g118-g119 (network-isolation W13, #10101): release an isolation (four-eyes); un-quarantining a file is never a release.
    // g120-g126 (full-control W17, #6788): backup verification, VSS, C2C configs, bare-metal recovery and backup health.
    // g127-g132 (full-control W18, #6789 PR A): org summary, readiness, audit retention, portal users, Breeze logins, roles.
    // g133-g135 (full-control W18, #6789 PR B): portal settings update, the four-eyes sensitive access, a recipient add.
    // g136-g137 (full-control W16, #6786 PR A): run the patch agent, delegate a service recovery, from ordinary chat.
    // g138-g142 (full-control W16, #6786 PR B): schedule writes and Fleet Designs.
    // g143 (#12418 W01): filtered fleet count with a breakdown.
    // g144 (#12418 W02): count first, then a fleet-step flow draft. g145 (#8959 W7): a removal. g146 (#14640): keep removing off.
    // g147-g148 (#15461): which devices have a maintenance window, and a deployment into them.
    expect(GOLDEN_CASES).toHaveLength(148);
    expect(new Set(GOLDEN_CASES.map((c) => c.id)).size).toBe(148);
    expect(GOLDEN_CASES.find((c) => c.id === 'g136')?.expect[0]).toEqual({ tool: 'run_patch_plan' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g137')?.expect[0]).toEqual({ tool: 'create_operator_task' });
    for (const id of ['g136', 'g137']) {
      expect(GOLDEN_CASES.find((c) => c.id === id)?.expect.map((e) => e.tool), id).not.toContain('launch_specialist');
    }
    expect(GOLDEN_CASES.find((c) => c.id === 'g138')?.expect[0]).toEqual({ tool: 'manage_ai_agent_schedules', action: 'create' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g139')?.expect.map((e) => e.action)).toEqual(['update', 'create']);
    expect(GOLDEN_CASES.find((c) => c.id === 'g140')?.expect[0]).toEqual({ tool: 'manage_fleet_designs', action: 'run' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g141')?.expect.map((e) => e.tool)).toEqual(['list_fleet_designs', 'manage_fleet_designs', 'manage_fleet_designs']);
    expect(GOLDEN_CASES.find((c) => c.id === 'g142')?.expect.map((e) => e.action)).toEqual(['applied', 'rollback']);
    expect(GOLDEN_CASES.find((c) => c.id === 'g133')?.expect[0]).toEqual({ tool: 'manage_org_portal_settings', action: 'update' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g134')?.expect[0]).toEqual({ tool: 'manage_org_portal_settings', action: 'set_sensitive_access' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g135')?.expect[0]).toEqual({ tool: 'manage_report_recipients', action: 'add' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g122')?.expect[0]).toEqual({ tool: 'manage_backup_verification', action: 'run' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g126')?.expect[0]).toEqual({ tool: 'get_backup_health' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g131')?.expect.map((e) => e.tool)).toEqual(['list_users']);
    expect(GOLDEN_CASES.find((c) => c.id === 'g132')?.expect[0]).toEqual({ tool: 'list_roles', action: 'effective_permissions' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g118')?.expect[0]).toEqual({ tool: 'release_containment' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g119')?.expect.map((e) => e.tool)).not.toContain('release_containment');
    expect(GOLDEN_CASES.find((c) => c.id === 'g116')?.expect).toEqual([{ tool: 'manage_pax8_orders', action: 'preview' }, { tool: 'manage_pax8_orders', action: 'submit' }]);
    expect(GOLDEN_CASES.find((c) => c.id === 'g114')?.expect[0]).toEqual({ tool: 'manage_pax8_subscriptions', action: 'drift' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g115')?.expect).toEqual([{ tool: 'search_pax8_products', action: 'search' }, { tool: 'manage_pax8_orders', action: 'create_draft' }, { tool: 'manage_pax8_orders', action: 'add_line' }]);
    // g117 (#10161): ticket merge (preview, then the supervised merge) through the chat SDK shape; g116 is W15 PR B's Pax8 submit.
    expect(GOLDEN_CASES.find((c) => c.id === 'g117')?.expect[0]).toEqual({ tool: 'manage_tickets', action: 'merge_preview' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g112')?.expect.map((e) => e.action)).toContain('generate_invoice');
    expect(GOLDEN_CASES.find((c) => c.id === 'g113')?.expect[0]).toEqual({ tool: 'manage_accounting_sync', action: 'push' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g109')?.expect[0]).toEqual({ tool: 'manage_billing_profiles', action: 'get_org_profile' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g110')?.expect[0]).toEqual({ tool: 'manage_contract_templates', action: 'publish' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g111')?.expect[0]).toEqual({ tool: 'get_device_billing' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g106')?.expect[0]).toEqual({ tool: 'browse_device_event_log', action: 'query' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g107')?.expect[0]).toEqual({ tool: 'manage_tenant_variables', action: 'list' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g108')?.expect[0]).toEqual({ tool: 'manage_support_sessions', action: 'end' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g103')?.expect[0]).toEqual({ tool: 'get_device_events' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g104')?.expect[0]).toEqual({ tool: 'manage_device_warranty', action: 'expiring' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g105')?.expect[0]).toEqual({ tool: 'manage_device_function', action: 'set' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g100')?.expect[0]).toEqual({ tool: 'get_device_software' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g101')?.expect[0]).toEqual({ tool: 'manage_software_deployments', action: 'create' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g147')?.expect[0]).toEqual({ tool: 'manage_software_deployments', action: 'preview_windows' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g148')?.expect.map((e) => e.action)).toEqual(['preview_windows', 'create', 'list', undefined]);
    expect(GOLDEN_CASES.find((c) => c.id === 'g102')?.expect[0]).toEqual({ tool: 'manage_software_inventory', action: 'approve' });
    // #8959 W7: a removal is proposed from the preview's device list.
    expect(GOLDEN_CASES.find((c) => c.id === 'g145')?.expect.map((e) => e.action)).toEqual(['remove', 'remove_preview', undefined]);
    // #14640: ending keep removing while the title stays blocked is neither clear nor stop_removal.
    expect(GOLDEN_CASES.find((c) => c.id === 'g146')?.expect.map((e) => e.action)).toEqual(['keep_removing_off', 'list', undefined]);
    expect(GOLDEN_CASES.find((c) => c.id === 'g97')?.expect[0]).toEqual({ tool: 'get_security_compliance' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g98')?.expect[0]).toEqual({ tool: 'manage_security_recommendations', action: 'dismiss' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g99')?.expect[0]).toEqual({ tool: 'manage_recovery_keys', action: 'rotate' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g94')?.expect[0]).toEqual({ tool: 'get_device_ai_activity' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g95')?.expect[0]).toEqual({ tool: 'list_operator_tasks' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g96')?.expect[0]).toEqual({ tool: 'list_fleet_designs' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g91')?.expect[0]).toEqual({ tool: 'probe_network_asset' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g92')?.expect[0]).toEqual({ tool: 'get_snmp_metrics', action: 'history' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g93')?.expect[0]).toEqual({ tool: 'trigger_unifi_sync' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g88')?.expect[0]).toEqual({ tool: 'get_topology_graph', action: 'node' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g89')?.expect[0]).toEqual({ tool: 'run_topology_diagnostic', action: 'start' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g90')?.expect[0]).toEqual({ tool: 'apply_topology_template', action: 'preview' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g85')?.expect[0]).toEqual({ tool: 'get_alert_correlations', action: 'explain' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g86')?.expect[0]).toEqual({ tool: 'manage_device_anomalies', action: 'list' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g87')?.expect[0]).toEqual({ tool: 'get_fleet_health', action: 'offenders' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g82')?.expect[0]).toEqual({ tool: 'manage_ticket_config', action: 'create_category' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g83')?.expect[0]).toEqual({ tool: 'manage_ticket_checklist_templates', action: 'create' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g84')?.expect[0]).toEqual({ tool: 'manage_time_suggestions', action: 'confirm' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g79')?.expect[0]).toEqual({ tool: 'manage_processes', action: 'kill' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g80')?.expect[0]).toEqual({ tool: 'execute_containment' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g81')?.expect[0]).toEqual({ tool: 'trigger_agent_restart' });
    expect(GOLDEN_CASES.find((c) => c.id === 'g69')?.expect[0]).toEqual({ tool: 'sync_edr_data' });
  });
  it('expects registered tools and declared actions, with only known chat-visibility gaps', () => {
    for (const c of GOLDEN_CASES) for (const e of c.expect) {
      expect.soft(aiTools.has(e.tool), `${c.id}: ${e.tool} not registered`).toBe(true);
      if (!PENDING_DECLARATION.has(e.tool) && !BASELINE_UNDECLARED_TOOLS.has(e.tool)) {
        expect.soft(e.tool in TOOL_TIERS, `${c.id}: ${e.tool} not in TOOL_TIERS`).toBe(true);
      }
      if (e.action) {
        const schema = aiTools.get(e.tool)?.definition.input_schema as { properties?: { action?: { enum?: string[] } } };
        expect.soft(schema?.properties?.action?.enum ?? [], `${c.id}: ${e.tool}.${e.action}`).toContain(e.action);
        // #10161: the chat SDK declares the Zod shape, not the registry JSON schema, so an action the registry
        // advertises but the Zod enum lacks is unreachable from chat (manage_tickets merge_preview/merge).
        const zodAction = (toolInputSchemas[e.tool] as unknown as { shape?: { action?: { options?: string[] } } } | undefined)?.shape?.action;
        if (zodAction?.options) expect.soft(zodAction.options, `${c.id}: ${e.tool}.${e.action} (Zod / chat SDK)`).toContain(e.action);
      }
    }
  });
  it('keeps declaration exceptions limited to unresolved tools used by the golden set', () => {
    const expectedTools = new Set(GOLDEN_CASES.flatMap((c) => c.expect.map((e) => e.tool)));
    for (const name of [...PENDING_DECLARATION, ...BASELINE_UNDECLARED_TOOLS]) {
      expect.soft(expectedTools.has(name), `${name}: unused exception`).toBe(true);
      expect.soft(name in TOOL_TIERS, `${name}: now declared; remove the exception`).toBe(false);
    }
  });
  it('covers at least 10 distinct domains worth of tools (no single-tool eval)', () => {
    expect(new Set(GOLDEN_CASES.flatMap((c) => c.expect.map((e) => e.tool))).size).toBeGreaterThanOrEqual(35);
  });
  it('freezes the structurally-unwinnable-on-chat case set (every acceptable answer is undeclared)', () => {
    // A case is structurally unwinnable when EVERY tool in its expect[] is
    // undeclared (absent from TOOL_TIERS) — the model has no declared
    // alternate to reach for. This is a stricter bar than "has at least one
    // undeclared expected tool"; it is what actually caps chat accuracy.
    const undeclared = new Set([...PENDING_DECLARATION, ...BASELINE_UNDECLARED_TOOLS]);
    const structuralMisses = GOLDEN_CASES
      .filter((c) => c.expect.every((e) => undeclared.has(e.tool)))
      .map((c) => c.id);
    // W02 (#6756) declared manage_tickets, so g34/g35/g36 are winnable now.
    expect(structuralMisses).toEqual([]);
  });
});
