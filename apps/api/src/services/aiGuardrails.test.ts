import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock dependencies before importing the module under test
vi.mock('./aiTools', () => ({
  getToolTier: vi.fn((toolName: string) => {
    const tiers: Record<string, number> = {
      manage_delivery: 1,
      manage_deployments: 1,
      manage_patches: 1,
      manage_groups: 1,
      manage_maintenance_windows: 1,
      manage_automations: 1,
      manage_alert_rules: 1,
      manage_monitors: 1,
      generate_report: 1,
      // Configuration policy tools
      manage_configuration_policy: 1,
      get_configuration_policy: 1,
      configuration_policy_compliance: 1,
      // RMM-QA-176 D9: real base tier is 2 (aiToolsConfigPolicy.ts registerTool
      // { tier: 2, name: 'manage_policy_feature_link' }). Without it here,
      // checkGuardrails short-circuits on "Unknown tool" at tier 4 and every
      // assertion below would be vacuous.
      manage_policy_feature_link: 2,
      // Playbook tools
      list_playbooks: 1,
      execute_playbook: 3,
      get_playbook_history: 1,
      // Non-fleet tools for baseline tests
      query_devices: 1,
      query_change_log: 1,
      // file_operations base tier 1; guardrails escalate read/write/delete/mkdir/rename to
      // Tier 3 (privileged-read rule) and downgrade list to Tier 2 (recon only)
      file_operations: 1,
      // Mirror the real registry entries (aiToolsScripts.ts registerTool
      // tier: 1); their list actions resolve to Tier 2 via TIER2_ACTIONS.
      manage_processes: 1,
      manage_scheduled_tasks: 1,
      // Real registry entries are tier 1 (aiToolsFilesystem.ts /
      // aiToolsPerformance.ts); their live variants resolve to Tier 2.
      system_cleanup: 1,
      analyze_disk_usage: 1,
      analyze_boot_performance: 1,
      execute_command: 3,
      // Ticketing tools
      manage_tickets: 1,
      manage_alerts: 1,
      // Billing/ticketing write tools
      manage_invoices: 2,
      manage_billing_catalog: 2,
      manage_contracts: 2,
      manage_quotes: 2,
      // P2-5 (#4192): mirrors the real registry entry
      // (`aiAgentSdkTools.ts` TOOL_TIERS.manage_ai_agents = 3).
      manage_ai_agents: 3,
      // Mirrors the real registry entries
      // (aiToolsGoogle.ts googleToolTiers — all Tier 3).
      google_set_forwarding: 3,
      google_disable_forwarding: 3,
      google_add_mail_delegate: 3,
      google_share_calendar: 3,
    };
    return tiers[toolName];
  }),
}));

vi.mock('./permissions', () => ({
  getUserPermissions: vi.fn(),
  hasPermission: vi.fn(),
}));

vi.mock('./rate-limit', () => ({
  rateLimiter: vi.fn(),
}));

vi.mock('./apiKeyAuthorization', () => ({
  readApiKeyCreatorActiveMember: vi.fn(),
}));

vi.mock('./redis', () => ({
  getRedis: vi.fn(),
}));

import {
  checkGuardrails,
  checkAgentGuardrails,
  checkToolPermission,
  checkToolPermissionForResolvedUser,
  checkPermissionRequirement,
  checkPermissionRequirements,
  requiredPermissionsForTool,
  TIER1_ACTIONS,
  TIER2_ACTIONS,
  TIER3_ACTIONS,
} from './aiGuardrails';
import { getUserPermissions, hasPermission } from './permissions';
import { readApiKeyCreatorActiveMember } from './apiKeyAuthorization';

describe('manage_monitors — retired mutations', () => {
  it.each(['create', 'update', 'delete'])('%s returns its refusal without approval', (action) => {
    expect(checkGuardrails('manage_monitors', { action })).toMatchObject({
      tier: 1,
      allowed: true,
      requiresApproval: false,
    });
  });

  it.each(['get', 'create', 'update', 'delete'])('%s requires only devices.read', async (action) => {
    const auth = {
      user: { id: 'user-1' },
      token: { roleId: 'operator', scope: 'organization' },
      orgId: 'org-1',
      partnerId: null,
    } as any;
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockImplementation((_permissions, resource, permissionAction) =>
      resource === 'devices' && permissionAction === 'read',
    );

    expect(requiredPermissionsForTool('manage_monitors', { action })).toEqual([
      { resource: 'devices', action: 'read' },
    ]);
    expect(await checkToolPermission('manage_monitors', { action }, auth)).toBeNull();
  });
});

// Flows completion W01b (#12435, Decision P20): draft_flow's REST twins
// (POST /flows, PUT /flows/:id) inherit flows.ts's router-level
// automations:read, so the tool requires read as well as write.
describe('draft_flow permissions', () => {
  it('draft_flow requires automations read and write', () => {
    const required = requiredPermissionsForTool('draft_flow', { document: {} }) ?? [];
    expect(required).toEqual(expect.arrayContaining([
      { resource: 'automations', action: 'write' },
      { resource: 'automations', action: 'read' },
    ]));
    expect(required).toHaveLength(2);
  });

  it('validate_flow requires automations read only', () => {
    expect(requiredPermissionsForTool('validate_flow', { document: {} })).toEqual([{ resource: 'automations', action: 'read' }]);
  });
});

// ─── Tier escalation for fleet tools ────────────────────────────────────

describe('checkGuardrails — fleet tool tier escalation', () => {
  // --- Tier 1: Read-only actions (auto-execute) ---

  describe('Tier 1 (auto-execute) — read-only actions', () => {
    const t1Cases: [string, string][] = [
      ['manage_deployments', 'list'],
      ['manage_deployments', 'get'],
      ['manage_deployments', 'device_status'],
      ['manage_patches', 'list'],
      ['manage_patches', 'compliance'],
      ['manage_patches', 'device_history'],
      ['manage_groups', 'list'],
      ['manage_groups', 'get'],
      ['manage_groups', 'preview'],
      ['manage_groups', 'membership_log'],
      ['manage_groups', 'review_state'],
      ['manage_maintenance_windows', 'list'],
      ['manage_maintenance_windows', 'get'],
      ['manage_maintenance_windows', 'active_now'],
      ['manage_automations', 'list'],
      ['manage_automations', 'get'],
      ['manage_automations', 'history'],
      ['manage_alert_rules', 'list_rules'],
      ['manage_alert_rules', 'get_rule'],
      ['manage_alert_rules', 'test_rule'],
      ['manage_alert_rules', 'list_channels'],
      ['manage_alert_rules', 'alert_summary'],
      // Retired manage_alert_rules mutations are no longer actions; an unknown
      // action resolves at the base tier.
      ['manage_alert_rules', 'create_rule'],
      ['manage_alert_rules', 'update_rule'],
      ['manage_alert_rules', 'delete_rule'],
      ['generate_report', 'list'],
      ['generate_report', 'data'],
      ['generate_report', 'history'],
    ];

    it.each(t1Cases)('%s:%s → Tier 1, no approval', (tool, action) => {
      const result = checkGuardrails(tool, { action });
      expect(result.tier).toBe(1);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    });
  });

  // --- Tier 2: Auto-execute + audit ---

  describe('Tier 2 (auto-execute + audit) — low-risk mutations', () => {
    const t2Cases: [string, string][] = [
      ['manage_configuration_policy', 'activate'],
      ['manage_configuration_policy', 'deactivate'],
      ['manage_deployments', 'pause'],
      ['manage_deployments', 'resume'],
      ['manage_patches', 'approve'],
      ['manage_patches', 'decline'],
      ['manage_patches', 'defer'],
      ['manage_patches', 'bulk_approve'],
      ['manage_automations', 'enable'],
      ['manage_automations', 'disable'],
      ['generate_report', 'create'],
      ['generate_report', 'update'],
      ['generate_report', 'delete'],
      ['generate_report', 'generate'],
      ['manage_patches', 'scan'],
      ['manage_tickets', 'log_time_entry'],
      ['manage_tickets', 'start_timer'],
      ['manage_tickets', 'stop_timer'],
      ['manage_tickets', 'update_time_entry'],
      ['file_operations', 'list'],
    ];

    it.each(t2Cases)('%s:%s → Tier 2, no approval', (tool, action) => {
      const result = checkGuardrails(tool, { action });
      expect(result.tier).toBe(2);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    });
  });

  // --- Live device inspection: Tier 2 read-only ---
  // Each of these runs a live command on the device (devices:execute). They
  // sit at Tier 2 read-only so they auto-execute without a prompt but keep an
  // audit row, and an MCP key needs ai:write to reach them.
  describe('Tier 2 read-only — live device inspection', () => {
    const liveCases: [string, string][] = [
      ['manage_processes', 'list'],
      ['manage_scheduled_tasks', 'list'],
      ['file_operations', 'list'],
      ['system_cleanup', 'list'],
    ];

    it.each(liveCases)('%s:%s → Tier 2, read-only, no approval', (tool, action) => {
      const result = checkGuardrails(tool, { action });
      expect(result.tier).toBe(2);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
      expect(result.readOnly).toBe(true);
    });

    // Tools that read stored data by default and only reach the device when a
    // boolean input asks for fresh data. Only the live request is Tier 2.
    const liveFlagCases: [string, Record<string, unknown>][] = [
      ['analyze_disk_usage', { deviceId: 'd', refresh: true }],
      ['analyze_boot_performance', { deviceId: 'd', triggerCollection: true }],
    ];

    it.each(liveFlagCases)('%s with %j → Tier 2, read-only, no approval', (tool, input) => {
      const result = checkGuardrails(tool, input);
      expect(result.tier).toBe(2);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
      expect(result.readOnly).toBe(true);
    });

    const storedReadCases: [string, Record<string, unknown>][] = [
      ['analyze_disk_usage', { deviceId: 'd' }],
      ['analyze_disk_usage', { deviceId: 'd', refresh: false }],
      ['analyze_boot_performance', { deviceId: 'd' }],
      ['analyze_boot_performance', { deviceId: 'd', triggerCollection: false }],
      ['system_cleanup', { deviceId: 'd', action: 'status' }],
    ];

    it.each(storedReadCases)('%s with %j reads stored data → Tier 1', (tool, input) => {
      const result = checkGuardrails(tool, input);
      expect(result.tier).toBe(1);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    });
  });

  // --- Tier 3: Requires user approval ---

  describe('Tier 3 (requires approval) — destructive/mutating operations', () => {
    const t3Cases: [string, string][] = [
      ['manage_configuration_policy', 'create'],
      ['manage_configuration_policy', 'update'],
      ['manage_configuration_policy', 'delete'],
      ['manage_deployments', 'create'],
      ['manage_deployments', 'start'],
      ['manage_deployments', 'cancel'],
      ['manage_patches', 'install'],
      ['manage_patches', 'rollback'],
      ['manage_groups', 'create'],
      ['manage_groups', 'update'],
      ['manage_groups', 'delete'],
      // #10149 (QW9): membership writes feed agent run scope and group-targeted
      // policies, and schedule peripheral reconciliation — supervised.
      ['manage_groups', 'add_devices'],
      ['manage_groups', 'remove_devices'],
      // W01-D3 (#6755): handler-disabled today, escalated so re-enabling the
      // handler cannot silently reopen an unallowlisted agent write.
      ['manage_maintenance_windows', 'create'],
      ['manage_maintenance_windows', 'update'],
      ['manage_maintenance_windows', 'delete'],
      ['manage_automations', 'create'],
      ['manage_automations', 'update'],
      ['manage_automations', 'delete'],
    ];

    it.each(t3Cases)('%s:%s → Tier 3, approval required', (tool, action) => {
      const result = checkGuardrails(tool, { action });
      expect(result.tier).toBe(3);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(true);
    });

    it('provides a description for Tier 3 actions', () => {
      const result = checkGuardrails('manage_configuration_policy', { action: 'create', name: 'Require AV' });
      expect(result.description).toBeTruthy();
      expect(typeof result.description).toBe('string');
    });
  });

  // --- execute_command: commandType-keyed tier resolution (#3088) ---

  describe('execute_command commandType tiers (#3088)', () => {
    const readOnlyTypes = [
      'event_logs_list',
      'file_list',
      'list_processes',
      'list_services',
    ];

    it.each(readOnlyTypes.map((t) => [t]))(
      'execute_command:%s → Tier 2 auto-execute + audit, no approval',
      (commandType) => {
        const result = checkGuardrails('execute_command', {
          deviceId: '11111111-1111-1111-1111-111111111111',
          commandType,
        });
        expect(result.tier).toBe(2);
        expect(result.allowed).toBe(true);
        expect(result.requiresApproval).toBe(false);
      },
    );

    const mutatingTypes = [
      'kill_process',
      'start_service',
      'stop_service',
      'restart_service',
      // file_read is a read but stays Tier 3 deliberately (privileged-read rule: arbitrary
      // file contents off a root/LocalSystem agent are exfiltratable).
      'file_read',
      // event_logs_query is a read but stays Tier 3: it can return unredacted
      // credential/PII-bearing content (a free-form logName, and a raw Message
      // that can include a mistyped password from a failed logon).
      'event_logs_query',
    ];

    it.each(mutatingTypes.map((t) => [t]))(
      'execute_command:%s → Tier 3, approval required',
      (commandType) => {
        const result = checkGuardrails('execute_command', {
          deviceId: '11111111-1111-1111-1111-111111111111',
          commandType,
        });
        expect(result.tier).toBe(3);
        expect(result.allowed).toBe(true);
        expect(result.requiresApproval).toBe(true);
      },
    );

    it('fails closed to Tier 3 when commandType is missing', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: '11111111-1111-1111-1111-111111111111',
      });
      expect(result.tier).toBe(3);
      expect(result.requiresApproval).toBe(true);
    });

    it('fails closed to Tier 3 on an unknown commandType', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: '11111111-1111-1111-1111-111111111111',
        commandType: 'definitely_not_a_command',
      });
      expect(result.tier).toBe(3);
      expect(result.requiresApproval).toBe(true);
    });

    it('fails closed to Tier 3 on a non-string commandType', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: '11111111-1111-1111-1111-111111111111',
        commandType: ['list_processes'],
      });
      expect(result.tier).toBe(3);
      expect(result.requiresApproval).toBe(true);
    });

    it('ignores a spoofed `action` key — execute_command resolves on commandType only', () => {
      // `action` is not execute_command's discriminator; a caller must not be
      // able to downgrade the tier by passing action values from other tools'
      // TIER1/TIER2 tables.
      const result = checkGuardrails('execute_command', {
        deviceId: '11111111-1111-1111-1111-111111111111',
        action: 'list',
        commandType: 'kill_process',
      });
      expect(result.tier).toBe(3);
      expect(result.requiresApproval).toBe(true);
    });
  });

  // --- execute_command: command-type-aware headline + impact text (#5173) ---
  //
  // Before this, buildApprovalDescription emitted the raw call signature for
  // EVERY execute_command call ('Execute "kill_process" command on device
  // 74e15ef8...'), and the "High impact" box fell through to the tool's
  // catalog description ("Execute a system command on a device.") — true of
  // every call, not what THIS call does. These builders produce a
  // call-specific headline from the actual commandType + payload; a
  // commandType this map doesn't recognise, or a payload missing the field a
  // recognised commandType needs, falls back to the pre-existing generic
  // wording so nothing regresses.
  describe('execute_command command-type-aware description (#5173)', () => {
    const DEVICE_ID = '74e15ef8-1234-5678-9abc-def012345678';

    it('kill_process names the process and PID from payload', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'kill_process',
        payload: { pid: 2920, processName: 'SupportAssistAgent.exe' },
      });
      expect(result.description).toBe(
        'Kill process "SupportAssistAgent.exe" (PID 2920) on device 74e15ef8...'
      );
    });

    it('kill_process falls back to PID alone when no process name is given', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'kill_process',
        payload: { pid: 2920 },
      });
      expect(result.description).toBe('Kill process PID 2920 on device 74e15ef8...');
    });

    it('kill_process names the process alone when no PID is given', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'kill_process',
        payload: { processName: 'SupportAssistAgent.exe' },
      });
      expect(result.description).toBe('Kill process "SupportAssistAgent.exe" on device 74e15ef8...');
    });

    it('kill_process falls back to the generic signature when payload has neither field (no regression)', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'kill_process',
      });
      expect(result.description).toBe('Execute "kill_process" command on device 74e15ef8...');
    });

    it.each([
      ['start_service', 'Start service "Spooler" on device 74e15ef8...'],
      ['stop_service', 'Stop service "Spooler" on device 74e15ef8...'],
      ['restart_service', 'Restart service "Spooler" on device 74e15ef8...'],
    ])('%s names the service from payload.name', (commandType, expected) => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType,
        payload: { name: 'Spooler' },
      });
      expect(result.description).toBe(expected);
    });

    it.each(['start_service', 'stop_service', 'restart_service'])(
      '%s falls back to the generic signature without a service name (no regression)',
      (commandType) => {
        const result = checkGuardrails('execute_command', {
          deviceId: DEVICE_ID,
          commandType,
        });
        expect(result.description).toBe(`Execute "${commandType}" command on device 74e15ef8...`);
      }
    );

    // sweep 2026-09-08 row 19: models calling execute_command directly send
    // `payload.serviceName` (the field name manage_services exposes on ITS
    // OWN input schema) rather than `payload.name` (what manage_services
    // internally normalizes it to before calling into commandQueue). The
    // persisted action_arguments for a real approval looked like
    // `{ commandType: 'restart_service', payload: { serviceName: 'Spooler' } }`
    // — the builder read only `payload.name`, got null, and fell back to the
    // generic "Execute \"restart_service\" command" wording.
    it.each([
      ['start_service', 'Start service "Spooler" on device 74e15ef8...'],
      ['stop_service', 'Stop service "Spooler" on device 74e15ef8...'],
      ['restart_service', 'Restart service "Spooler" on device 74e15ef8...'],
    ])('%s names the service from payload.serviceName (row 19)', (commandType, expected) => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType,
        payload: { serviceName: 'Spooler' },
      });
      expect(result.description).toBe(expected);
    });

    it('prefers the dispatch-selected payload.name when both names are present', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'restart_service',
        payload: { serviceName: 'Spooler', name: 'selected-service' },
      });
      expect(result.description).toBe('Restart service "selected-service" on device 74e15ef8...');
    });

    it('keeps every raw service alias subject to protected-resource denial', () => {
      vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
      try {
        const policy = {
          enabled: true, mode: 'act' as const, toolAllowlist: ['execute_command'],
          protectedResources: { services: ['Protected'], paths: [], registryKeys: [], deviceTags: [] },
          deviceSiteId: 'site-a', deviceId: DEVICE_ID,
        };
        for (const payload of [
          { name: 'Chosen', serviceName: 'Protected' },
          { name: 'Protected', serviceName: 'Alternate' },
          { name: 'Chosen', service: 'Protected' },
        ]) {
          const result = checkAgentGuardrails('execute_command', { deviceId: DEVICE_ID, commandType: 'restart_service', payload }, policy);
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain('service "Protected" is protected');
        }
        const positive = checkAgentGuardrails('execute_command', {
          deviceId: DEVICE_ID, commandType: 'restart_service', payload: { name: 'Chosen', serviceName: 'Alternate' },
        }, policy);
        expect(positive.disposition).toBe('propose');
        expect(positive.allowed).toBe(false);
        expect(positive.requiresApproval).toBe(false);
        expect(positive.reason).toBe('Tool "execute_command" is not act-eligible; recorded as a proposal');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    const serviceSelectionCases: Array<{ label: string; payload: Record<string, unknown>; display: string | null }> = [
      { label: 'both strings', payload: { name: 'Chosen', serviceName: 'Alternate' }, display: 'Chosen' },
      { label: 'name only', payload: { name: 'Chosen' }, display: 'Chosen' },
      { label: 'alias only', payload: { serviceName: 'Alternate' }, display: 'Alternate' },
      { label: 'undefined name', payload: { name: undefined, serviceName: 'Alternate' }, display: 'Alternate' },
      { label: 'empty name', payload: { name: '', serviceName: 'Alternate' }, display: null },
      { label: 'blank name', payload: { name: '   ', serviceName: 'Alternate' }, display: null },
      { label: 'null name', payload: { name: null, serviceName: 'Alternate' }, display: null },
      { label: 'false name', payload: { name: false, serviceName: 'Alternate' }, display: null },
      { label: 'object name', payload: { name: { nested: 'Chosen' }, serviceName: 'Alternate' }, display: null },
      { label: 'array name', payload: { name: ['Chosen'], serviceName: 'Alternate' }, display: null },
      { label: 'zero name is display only', payload: { name: 0, serviceName: 'Alternate' }, display: '0' },
      { label: 'finite name is display only', payload: { name: 42, serviceName: 'Alternate' }, display: '42' },
      { label: 'padded display', payload: { name: ' Chosen ', serviceName: 'Alternate' }, display: 'Chosen' },
      { label: 'nonfinite inert helper value', payload: { name: Infinity, serviceName: 'Alternate' }, display: null },
      { label: 'NaN inert helper value', payload: { name: NaN, serviceName: 'Alternate' }, display: null },
      { label: 'absent names', payload: {}, display: null },
      { label: 'unsupported fallback', payload: { serviceName: false }, display: null },
    ];
    for (const [commandType, verb] of [['start_service', 'Start'], ['stop_service', 'Stop'], ['restart_service', 'Restart']]) {
      it.each(serviceSelectionCases)(`${commandType}: $label preserves selected-value display and input`, ({ payload, display }) => {
        const original = structuredClone(payload);
        const input = Object.freeze({ deviceId: DEVICE_ID, commandType, payload: Object.freeze(payload) });
        const result = checkGuardrails('execute_command', input);
        expect(result.description).toBe(display === null
          ? `Execute "${commandType}" command on device 74e15ef8...`
          : `${verb} service "${display}" on device 74e15ef8...`);
        expect(input.payload).toEqual(original);
      });
    }

    it('file_read names the target path', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'file_read',
        payload: { path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
      });
      expect(result.description).toBe(
        'Read file "C:\\Windows\\System32\\drivers\\etc\\hosts" on device 74e15ef8...'
      );
    });

    it('file_list falls back to a plain "List files" headline without a path', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'file_list',
      });
      expect(result.description).toBe('List files on device 74e15ef8...');
    });

    it('event_logs_query names the log', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'event_logs_query',
        payload: { logName: 'Security' },
      });
      expect(result.description).toBe('Query "Security" event log on device 74e15ef8...');
    });

    it('event_logs_query falls back to a plain "Query event log" headline without a logName', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'event_logs_query',
      });
      expect(result.description).toBe('Query event log on device 74e15ef8...');
    });

    it('list_processes, list_services, event_logs_list, file_list get plain-English headlines', () => {
      expect(
        checkGuardrails('execute_command', { deviceId: DEVICE_ID, commandType: 'list_processes' }).description
      ).toBe('List running processes on device 74e15ef8...');
      expect(
        checkGuardrails('execute_command', { deviceId: DEVICE_ID, commandType: 'list_services' }).description
      ).toBe('List services on device 74e15ef8...');
      expect(
        checkGuardrails('execute_command', { deviceId: DEVICE_ID, commandType: 'event_logs_list' }).description
      ).toBe('List event logs on device 74e15ef8...');
      expect(
        checkGuardrails('execute_command', { deviceId: DEVICE_ID, commandType: 'file_list', payload: { path: 'C:\\Users' } }).description
      ).toBe('List files in "C:\\Users" on device 74e15ef8...');
    });

    it('an unrecognised commandType keeps the pre-existing generic shape (no regression)', () => {
      const result = checkGuardrails('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'definitely_not_a_command',
      });
      expect(result.description).toBe('Execute "definitely_not_a_command" command on device 74e15ef8...');
    });
  });

  // --- Unknown tool → Tier 4 (blocked) ---

  it('blocks unknown tools with Tier 4', () => {
    const result = checkGuardrails('nonexistent_tool', { action: 'list' });
    expect(result.tier).toBe(4);
    expect(result.allowed).toBe(false);
  });

  it('refuses to start an automation without asking for an approval', () => {
    const result = checkGuardrails('manage_automations', { action: 'run', automationId: 'a1' });
    expect(result).toMatchObject({ allowed: false, requiresApproval: false, reason: expect.stringContaining('Jobs page') });
  });

  // --- Base tier without action → uses base tier ---

  it('uses base tier when no action provided', () => {
    const result = checkGuardrails('manage_configuration_policy', {});
    expect(result.tier).toBe(1);
    expect(result.allowed).toBe(true);
    expect(result.requiresApproval).toBe(false);
  });

  it('applies base tier semantics for playbook tools', () => {
    const readTool = checkGuardrails('list_playbooks', {});
    expect(readTool.tier).toBe(1);
    expect(readTool.requiresApproval).toBe(false);

    const execTool = checkGuardrails('execute_playbook', {
      playbookId: '11111111-1111-1111-1111-111111111111',
      deviceId: '22222222-2222-2222-2222-222222222222',
    });
    expect(execTool.tier).toBe(3);
    expect(execTool.requiresApproval).toBe(true);
  });

  it('treats query_change_log as Tier 1 read-only', () => {
    const result = checkGuardrails('query_change_log', {});
    expect(result.tier).toBe(1);
    expect(result.allowed).toBe(true);
    expect(result.requiresApproval).toBe(false);
  });

});

// ─── Approval descriptions for fleet tools ──────────────────────────────

describe('checkGuardrails — fleet approval descriptions', () => {
  it('includes policy name in create description', () => {
    const result = checkGuardrails('manage_configuration_policy', { action: 'create', name: 'Require Firewall' });
    expect(result.description).toContain('Require Firewall');
  });

  it('includes deployment name in start description', () => {
    const result = checkGuardrails('manage_deployments', { action: 'start', deploymentId: '123' });
    expect(result.description).toBeTruthy();
  });

  it('includes patch action in install description', () => {
    const result = checkGuardrails('manage_patches', { action: 'install', patchIds: ['a', 'b'], deviceIds: ['c'] });
    expect(result.description).toBeTruthy();
  });

  it('includes group name in create description', () => {
    const result = checkGuardrails('manage_groups', { action: 'create', name: 'Accounting' });
    expect(result.description).toContain('Accounting');
  });

  it('includes automation name in create description', () => {
    const result = checkGuardrails('manage_automations', { action: 'create', name: 'Auto-restart' });
    expect(result.description).toContain('Auto-restart');
  });
});

// ─── checkPermissionRequirement (MCP-OAUTH-03 extracted core) ──────────

describe('checkPermissionRequirement — extracted core reused by checkToolPermission and resources/read', () => {
  const baseAuth = {
    user: { id: 'user-1' },
    token: { roleId: 'viewer', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  beforeEach(() => {
    vi.mocked(getUserPermissions).mockReset();
    vi.mocked(hasPermission).mockReset();
  });

  it('allows (returns null) when !auth.token — helper-session short-circuit preserved', async () => {
    const helperAuth = { ...baseAuth, token: undefined } as any;
    const result = await checkPermissionRequirement(helperAuth, { resource: 'devices', action: 'read' });
    expect(result).toBeNull();
    expect(getUserPermissions).not.toHaveBeenCalled();
  });

  it('allows (returns null) when auth.token.roleId === null — helper-session short-circuit preserved', async () => {
    const helperAuth = { ...baseAuth, token: { roleId: null, scope: 'organization' } } as any;
    const result = await checkPermissionRequirement(helperAuth, { resource: 'devices', action: 'read' });
    expect(result).toBeNull();
    expect(getUserPermissions).not.toHaveBeenCalled();
  });

  it('denies with "no role assigned" when getUserPermissions resolves null', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(null);
    const result = await checkPermissionRequirement(baseAuth, { resource: 'devices', action: 'read' });
    expect(result).toBe('Insufficient permissions: no role assigned');
  });

  it('denies with the resource.action message when hasPermission returns false', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    vi.mocked(hasPermission).mockReturnValue(false);
    const result = await checkPermissionRequirement(baseAuth, { resource: 'devices', action: 'read' });
    expect(result).toBe('Insufficient permissions: requires devices.read');
  });

  it('allows (returns null) when hasPermission returns true', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);
    const result = await checkPermissionRequirement(baseAuth, { resource: 'devices', action: 'read' });
    expect(result).toBeNull();
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'read');
  });
});

describe('a service key acts on permission-gated tools only while its recorded owner is an active member', () => {
  const serviceKeyAuth = () => ({
    principal: { kind: 'api_key', apiKeyId: 'key-1', servicePrincipalId: 'sp-1' },
    user: { id: 'owner-1' },
    token: {},
    orgId: 'org-1',
    partnerId: 'partner-1',
  }) as any;
  const humanKeyAuth = () => ({
    principal: { kind: 'api_key', apiKeyId: 'key-2' },
    user: { id: 'creator-1' },
    token: {},
    orgId: 'org-1',
    partnerId: 'partner-1',
  }) as any;

  beforeEach(() => {
    vi.mocked(getUserPermissions).mockReset().mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReset().mockReturnValue(true);
    vi.mocked(readApiKeyCreatorActiveMember).mockReset();
  });

  it('refuses a tool when the owner is not an active member, and says an administrator adopts the key', async () => {
    vi.mocked(readApiKeyCreatorActiveMember).mockResolvedValue(false);

    const denial = await checkToolPermission('query_devices', {}, serviceKeyAuth());

    expect(denial).toMatch(/no longer an active member/);
    expect(denial).toMatch(/administrator.*adopt/i);
    expect(readApiKeyCreatorActiveMember).toHaveBeenCalledWith({ createdBy: 'owner-1', orgId: 'org-1' });
    expect(getUserPermissions).not.toHaveBeenCalled();
  });

  it('refuses through the shared requirement check too (resources, tenant and flow tools)', async () => {
    vi.mocked(readApiKeyCreatorActiveMember).mockResolvedValue(false);

    const denial = await checkPermissionRequirements(serviceKeyAuth(), [{ resource: 'devices', action: 'read' }]);

    expect(denial).toMatch(/no longer an active member/);
    expect(getUserPermissions).not.toHaveBeenCalled();
  });

  it('checks the role as before when the owner is an active member', async () => {
    vi.mocked(readApiKeyCreatorActiveMember).mockResolvedValue(true);

    expect(await checkToolPermission('query_devices', {}, serviceKeyAuth())).toBeNull();
    expect(getUserPermissions).toHaveBeenCalledWith('owner-1', { partnerId: 'partner-1', orgId: 'org-1' });

    vi.mocked(hasPermission).mockReturnValue(false);
    expect(await checkToolPermission('query_devices', {}, serviceKeyAuth())).toBe('Insufficient permissions: requires devices.read');
  });

  it('propagates a failed owner read, so the caller fails closed', async () => {
    vi.mocked(readApiKeyCreatorActiveMember).mockRejectedValue(new Error('db down'));

    await expect(checkToolPermission('query_devices', {}, serviceKeyAuth())).rejects.toThrow('db down');
    expect(getUserPermissions).not.toHaveBeenCalled();
  });

  it('asks nothing for a call with no permission requirement', async () => {
    expect(await checkPermissionRequirements(serviceKeyAuth(), [])).toBeNull();
    expect(readApiKeyCreatorActiveMember).not.toHaveBeenCalled();
  });

  it('asks nothing for a human key: its creator is checked when it authenticates', async () => {
    expect(await checkToolPermission('query_devices', {}, humanKeyAuth())).toBeNull();
    expect(readApiKeyCreatorActiveMember).not.toHaveBeenCalled();
  });
});

describe('checkToolPermission — reliability and posture read tools', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'viewer', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  it('enforces devices.read for get_fleet_health', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    vi.mocked(hasPermission).mockReturnValue(false);

    const result = await checkToolPermission('get_fleet_health', {}, auth);
    expect(result).toContain('requires devices.read');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'read');
  });

  it('allows get_security_posture when devices.read is present', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    const result = await checkToolPermission('get_security_posture', { orgId: 'org-1' }, auth);
    expect(result).toBeNull();
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'read');
  });
});

describe('checkToolPermission — backup restore tools', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'operator', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  it('requires backup.read in addition to devices.execute for snapshot restores', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) => {
      return resource === 'devices' && action === 'execute';
    });

    const result = await checkToolPermission('restore_snapshot', {}, auth);

    expect(result).toContain('requires backup.read');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'execute');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'backup', 'read');
  });

  it('allows restore tools when devices.execute and backup.read are present', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) => {
      return (
        (resource === 'devices' && action === 'execute') ||
        (resource === 'backup' && action === 'read')
      );
    });

    const result = await checkToolPermission('restore_mssql_database', {}, auth);

    expect(result).toBeNull();
  });

  it('resolves getUserPermissions once even when extra permissions are required', async () => {
    vi.mocked(getUserPermissions).mockClear();
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    // restore_snapshot has a base permission plus TOOL_EXTRA_PERMISSIONS —
    // all requirements must be checked against a single role resolution.
    const result = await checkToolPermission('restore_snapshot', {}, auth);

    expect(result).toBeNull();
    expect(getUserPermissions).toHaveBeenCalledTimes(1);
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'execute');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'backup', 'read');
  });
});

describe('checkPermissionRequirements — batch variant', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'operator', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  beforeEach(() => {
    vi.mocked(hasPermission).mockReset();
    vi.mocked(getUserPermissions).mockReset();
  });

  it('returns null for an empty requirement list without resolving permissions', async () => {
    const result = await checkPermissionRequirements(auth, []);
    expect(result).toBeNull();
    expect(getUserPermissions).not.toHaveBeenCalled();
  });

  it('returns the first denial in requirement order', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource) => resource !== 'backup');

    const result = await checkPermissionRequirements(auth, [
      { resource: 'devices', action: 'execute' },
      { resource: 'backup', action: 'read' },
      { resource: 'alerts', action: 'read' },
    ]);

    expect(result).toBe('Insufficient permissions: requires backup.read');
    expect(getUserPermissions).toHaveBeenCalledTimes(1);
  });
});

// ─── manage_tickets: tier escalation + RBAC map ─────────────────────────

describe('checkGuardrails — manage_tickets tier escalation', () => {
  it('list and get resolve at Tier 1 (base, auto-execute)', () => {
    for (const action of ['list', 'get']) {
      const result = checkGuardrails('manage_tickets', { action });
      expect(result.tier).toBe(1);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    }
  });

  it('create/comment/assign/update_status escalate to Tier 2 via TIER2_ACTIONS', () => {
    for (const action of ['create', 'comment', 'assign', 'update_status']) {
      const result = checkGuardrails('manage_tickets', { action });
      expect(result.tier).toBe(2);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    }
  });

  it('log_time_entry/start_timer/stop_timer/update_time_entry resolve to Tier 2 (auto-execute + audit)', () => {
    for (const action of ['log_time_entry', 'start_timer', 'stop_timer', 'update_time_entry']) {
      const result = checkGuardrails('manage_tickets', { action });
      expect(result.tier).toBe(2);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    }
  });

  it('update_status remains Tier 2 alongside the time-entry actions in TIER2_ACTIONS', () => {
    const result = checkGuardrails('manage_tickets', { action: 'update_status' });
    expect(result.tier).toBe(2);
    expect(result.requiresApproval).toBe(false);
  });

  it('move_org remains Tier 3 (tenant-shape mutation)', () => {
    const result = checkGuardrails('manage_tickets', { action: 'move_org' });
    expect(result.tier).toBe(3);
    expect(result.requiresApproval).toBe(true);
  });

  it('merge_preview is Tier 1 (read) and merge is Tier 3 with approval (#8972)', () => {
    const preview = checkGuardrails('manage_tickets', { action: 'merge_preview' });
    expect(preview.tier).toBe(1);
    expect(preview.requiresApproval).toBe(false);
    const merge = checkGuardrails('manage_tickets', { action: 'merge' });
    expect(merge.tier).toBe(3);
    expect(merge.requiresApproval).toBe(true);
  });

  // P2-4 (#4191): new ticket-triage actions, same family as update_fields.
  it('link_device and draft resolve to Tier 2 (auto-execute + audit)', () => {
    for (const action of ['link_device', 'draft']) {
      const result = checkGuardrails('manage_tickets', { action });
      expect(result.tier).toBe(2);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(false);
    }
  });
});

describe('buildApprovalDescription — manage_tickets copy (P2-4, #4191)', () => {
  const TICKET_ID = '11111111-2222-3333-4444-555555555555';

  it('update_fields lists field names only, never values (category ids elided along with everything else)', () => {
    const result = checkGuardrails('manage_tickets', {
      action: 'update_fields',
      ticketId: TICKET_ID,
      fields: { categoryId: 'cat-secret-uuid', priority: 'urgent' },
    });
    expect(result.description).toBe(`Update ticket #${TICKET_ID.slice(0, 8)}... fields (categoryId, priority)`);
    expect(result.description).not.toContain('cat-secret-uuid');
    expect(result.description).not.toContain('urgent');
  });

  it('link_device names the hostname being linked', () => {
    const result = checkGuardrails('manage_tickets', {
      action: 'link_device',
      ticketId: TICKET_ID,
      hostname: 'WKS-042',
    });
    expect(result.description).toBe(`Link device WKS-042 to ticket #${TICKET_ID.slice(0, 8)}...`);
  });

  it('comment (AI triage note) never echoes note content', () => {
    const result = checkGuardrails('manage_tickets', {
      action: 'comment',
      ticketId: TICKET_ID,
      content: 'the secret triage note body',
    });
    expect(result.description).toBe(`Post internal note on ticket #${TICKET_ID.slice(0, 8)}...`);
    expect(result.description).not.toContain('secret triage note body');
  });

  it('draft names the kind (reply vs resolution note) and never echoes content', () => {
    const reply = checkGuardrails('manage_tickets', {
      action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'secret draft body',
    });
    expect(reply.description).toBe(`Store AI reply draft on ticket #${TICKET_ID.slice(0, 8)}...`);
    expect(reply.description).not.toContain('secret draft body');

    const resolution = checkGuardrails('manage_tickets', {
      action: 'draft', ticketId: TICKET_ID, kind: 'resolution_note',
    });
    expect(resolution.description).toBe(`Store AI resolution note draft on ticket #${TICKET_ID.slice(0, 8)}...`);
  });

  it('never includes ticket subject or description text for any action', () => {
    const result = checkGuardrails('manage_tickets', {
      action: 'update_fields',
      ticketId: TICKET_ID,
      fields: { subject: 'super secret subject', description: 'super secret body' },
    });
    expect(result.description).not.toContain('super secret subject');
    expect(result.description).not.toContain('super secret body');
  });

  it('other manage_tickets actions keep the pre-existing generic description shape (no regression)', () => {
    const result = checkGuardrails('manage_tickets', { action: 'assign', ticketId: TICKET_ID });
    expect(result.description).toBe('Manage tickets: assign');
  });
});

// Final review (P2-5, #4192): approving a promotion does more than grant one
// key. `cloneValuesFromEffective` (supervisedKeyGrant.ts) materializes the
// partner's CURRENT policy as a per-org `ai_agents` row whenever the org has
// none — which, under partner-wide-first, is the COMMON case. From that
// moment the org follows the partner only where the merge is tighten-only: a
// partner that later WIDENS (a new tool in the allowlist, a raised limit, a
// new recipient) no longer reaches that org. The audit row records
// `clonedFromEffective` AFTER the fact; the consent text the second approver
// reads is the only place that can say it BEFORE.
describe('buildApprovalDescription — manage_ai_agents copy (P2-5, #4192)', () => {
  const OVERRIDE_CLAUSE =
    '(creates a per-organization agent policy override if this organization does not already have one)';

  it('authorize_supervised_key names the op key AND the per-org policy override the approval creates', () => {
    const result = checkGuardrails('manage_ai_agents', {
      action: 'authorize_supervised_key',
      kind: 'triage',
      opKey: 'manage_services:restart',
      orgId: '44444444-4444-4444-4444-444444444444',
    });

    expect(result.description).toBe(
      'Authorize the AI agent to run "manage_services:restart" without an approval '
      + `for this organization in future runs ${OVERRIDE_CLAUSE}`,
    );
  });

  it('states the override side effect even when opKey is missing (no arg echo beyond the key)', () => {
    const result = checkGuardrails('manage_ai_agents', { action: 'authorize_supervised_key' });

    expect(result.description).toContain('"unknown"');
    expect(result.description).toContain(OVERRIDE_CLAUSE);
  });

  it('never echoes anything but the op key — kind and org id stay out of the approval text', () => {
    const result = checkGuardrails('manage_ai_agents', {
      action: 'authorize_supervised_key',
      kind: 'triage',
      opKey: 'manage_services:restart',
      orgId: '44444444-4444-4444-4444-444444444444',
    });

    expect(result.description).not.toContain('44444444');
    expect(result.description).not.toContain('triage');
  });

  it('other manage_ai_agents actions keep the generic description shape (no regression)', () => {
    const result = checkGuardrails('manage_ai_agents', { action: 'rotate_something' });
    expect(result.description).toBe('Manage ai agents: rotate something');
  });
});

// The approval headline for these four
// Google Workspace tools used to fall through to the generic `${toolName}`
// default — no destination address anywhere in the always-visible headline,
// on web or mobile. These assert the destination is now in the headline, and
// that a destination on a different domain from the mailbox being acted on
// is flagged distinctly. Domain comparison uses the tool's own `userEmail`/
// `ownerEmail` argument as the workspace-domain stand-in (this layer has no
// connection/customerDomain lookup, and checkGuardrails is synchronous, so a
// verified-domain lookup would need a broader async refactor) — the label
// below is worded as a heuristic accordingly. See D-41a for the owner
// decision on actually locking these tools to verified domains.
describe('buildApprovalDescription — Google external-destination copy', () => {
  it('google_set_forwarding: same-domain destination has no domain-mismatch flag', () => {
    const result = checkGuardrails('google_set_forwarding', {
      userEmail: 'alice@acme.example',
      forwardTo: 'bob@acme.example',
      reason: 'coverage',
    });
    expect(result.description).toBe('Forward mail from alice@acme.example to bob@acme.example');
  });

  it('google_set_forwarding: cross-domain destination is flagged in the headline', () => {
    const result = checkGuardrails('google_set_forwarding', {
      userEmail: 'alice@acme.example',
      forwardTo: 'ext-recipient@foreign.example',
      reason: 'coverage',
    });
    expect(result.description).toContain('ext-recipient@foreign.example');
    expect(result.description).toContain('different domain from source mailbox');
  });

  it('google_add_mail_delegate: names the delegate and flags a cross-domain one', () => {
    const result = checkGuardrails('google_add_mail_delegate', {
      userEmail: 'alice@acme.example',
      delegateEmail: 'ext-recipient@foreign.example',
      reason: 'coverage',
    });
    expect(result.description).toContain('ext-recipient@foreign.example');
    expect(result.description).toContain('different domain from source mailbox');
  });

  it('google_share_calendar: names the share target and flags a cross-domain one', () => {
    const result = checkGuardrails('google_share_calendar', {
      ownerEmail: 'alice@acme.example',
      shareWithEmail: 'ext-recipient@foreign.example',
      reason: 'coverage',
    });
    expect(result.description).toContain('ext-recipient@foreign.example');
    expect(result.description).toContain('different domain from source mailbox');
  });

  it('google_disable_forwarding: with removeAddress, names and flags the removed address', () => {
    const result = checkGuardrails('google_disable_forwarding', {
      userEmail: 'alice@acme.example',
      forwardTo: 'ext-recipient@foreign.example',
      removeAddress: true,
      reason: 'coverage',
    });
    expect(result.description).toContain('ext-recipient@foreign.example');
    expect(result.description).toContain('different domain from source mailbox');
  });

  it('google_disable_forwarding: without removeAddress never mentions a destination', () => {
    const result = checkGuardrails('google_disable_forwarding', {
      userEmail: 'alice@acme.example',
      reason: 'coverage',
    });
    expect(result.description).not.toContain('different domain from source mailbox');
  });
});

describe('checkGuardrails — billing and proposal action tier escalation', () => {
  it('requires contract read authority in addition to invoice write for add_contract_line', () => {
    expect(requiredPermissionsForTool('manage_invoices', { action: 'add_contract_line' })).toEqual([
      { resource: 'invoices', action: 'write' },
      { resource: 'contracts', action: 'read' },
    ]);
  });

  it.each([
    ['invoices.write', 'invoices'],
    ['contracts.read', 'contracts'],
  ])('denies add_contract_line when %s is absent', async (_label, missingResource) => {
    const auth = {
      user: { id: 'user-1' },
      token: { roleId: 'operator', scope: 'partner' },
      partnerId: 'partner-1',
      orgId: null,
    } as any;
    vi.mocked(getUserPermissions).mockClear();
    vi.mocked(hasPermission).mockClear();
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource) => resource !== missingResource);

    const result = await checkToolPermission('manage_invoices', { action: 'add_contract_line' }, auth);

    expect(result).toContain(`requires ${missingResource}.`);
    expect(getUserPermissions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['manage_invoices', 'issue'],
    ['manage_contracts', 'activate'],
    ['manage_quotes', 'send'],
  ])('%s:%s resolves to Tier 3 and requires approval', (tool, action) => {
    const result = checkGuardrails(tool, { action });
    expect(result.tier).toBe(3);
    expect(result.allowed).toBe(true);
    expect(result.requiresApproval).toBe(true);
  });

  it('manage_invoices:create_draft stays Tier 2 without approval', () => {
    const result = checkGuardrails('manage_invoices', { action: 'create_draft' });
    expect(result.tier).toBe(2);
    expect(result.allowed).toBe(true);
    expect(result.requiresApproval).toBe(false);
  });
});

describe('manage_software_catalog — version writes that change what runs need devices:execute', () => {
  // POST/PATCH /software/catalog/:id/versions ask for devices:execute when the body changes the installer, and
  // promote always does. The tool asks on the same condition, in the resolver approver eligibility reads.
  const DEVICES_WRITE = { resource: 'devices', action: 'write' };
  const DEVICES_EXECUTE = { resource: 'devices', action: 'execute' };

  it.each([
    ['add_version', { downloadUrl: 'https://downloads.example.test/a.exe' }],
    ['add_version', { silentInstallArgs: '/S' }],
    ['add_version', { checksum: 'a'.repeat(64) }],
    ['update_version', { downloadUrl: 'https://downloads.example.test/b.exe' }],
    ['update_version', { silentUninstallArgs: '/x' }],
  ])('%s with %o requires devices:execute', (action, fields) => {
    expect(requiredPermissionsForTool('manage_software_catalog', { action, catalogId: 'c', versionId: 'v', ...fields }))
      .toEqual([DEVICES_WRITE, DEVICES_EXECUTE]);
  });

  it('promote_version requires devices:execute', () => {
    expect(requiredPermissionsForTool('manage_software_catalog', { action: 'promote_version', catalogId: 'c', versionId: 'v' }))
      .toEqual([DEVICES_WRITE, DEVICES_EXECUTE]);
  });

  it('add_version with no installer field still requires devices:execute: every new version becomes latest', () => {
    expect(requiredPermissionsForTool('manage_software_catalog', { action: 'add_version', catalogId: 'c', version: '2.0' }))
      .toEqual([DEVICES_WRITE, DEVICES_EXECUTE]);
  });

  it('a metadata-only version edit keeps devices:write alone', () => {
    expect(requiredPermissionsForTool('manage_software_catalog', { action: 'update_version', catalogId: 'c', versionId: 'v', releaseNotes: 'n' }))
      .toEqual([DEVICES_WRITE]);
  });
});

describe('manage_software_catalog — install-method writes need devices:execute', () => {
  // POST/PATCH/DELETE /software/catalog/:id/install-methods require devices:execute: the auto-install resolver takes
  // an enabled install method before the latest version, so each write changes what armed auto-install runs.
  const DEVICES_WRITE = { resource: 'devices', action: 'write' };
  const DEVICES_EXECUTE = { resource: 'devices', action: 'execute' };
  const perms = (actions: string[]) => ({
    permissions: actions.map((action) => ({ resource: 'devices', action })),
    partnerId: null, orgId: 'org-1', roleId: 'r', scope: 'organization',
  }) as any;

  beforeEach(() => {
    vi.mocked(hasPermission).mockImplementation((p: any, resource: string, action: string) =>
      p.permissions.some((g: any) => g.resource === resource && g.action === action));
  });

  it.each([
    ['add_install_method', { platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }],
    ['update_install_method', { methodId: 'm', enabled: false }],
    ['update_install_method', { methodId: 'm', packageId: 'Other.App' }],
    ['delete_install_method', { methodId: 'm' }],
  ])('%s with %o requires devices:execute', (action, fields) => {
    const input = { action, catalogId: 'c', ...fields };
    expect(requiredPermissionsForTool('manage_software_catalog', input)).toEqual([DEVICES_WRITE, DEVICES_EXECUTE]);
    expect(checkToolPermissionForResolvedUser('manage_software_catalog', input, perms(['read', 'write'])))
      .toBe('Insufficient permissions: requires devices.execute');
    expect(checkToolPermissionForResolvedUser('manage_software_catalog', input, perms(['read', 'write', 'execute'])))
      .toBeNull();
  });

  it('reading a package with its install methods keeps devices:read alone', () => {
    expect(checkToolPermissionForResolvedUser('manage_software_catalog', { action: 'get', catalogId: 'c' }, perms(['read'])))
      .toBeNull();
  });
});

describe('manage_billing_settings:update_org — changing the billing contact needs billing:manage', () => {
  // PATCH /orgs/:orgId/billing-settings adds billing:manage when the body carries a contact field. The tool must ask
  // for the same grant on the same condition, in the resolver that approver eligibility and release re-checks read.
  const orgId = '00000000-0000-4000-8000-000000000001';
  const INVOICES_WRITE = { resource: 'invoices', action: 'write' };
  const BILLING_MANAGE = { resource: 'billing', action: 'manage' };

  it.each([
    [{ billingContactEmail: 'ap@customer.example' }],
    [{ billingContactEmail: null }],
    [{ billingContactName: 'Accounts Payable' }],
    [{ billingContactName: null }],
    [{ taxExempt: true, billingContactEmail: 'ap@customer.example' }],
  ])('requires billing:manage when orgPatch carries a contact field (%o)', (orgPatch) => {
    expect(requiredPermissionsForTool('manage_billing_settings', { action: 'update_org', orgId, orgPatch }))
      .toEqual([INVOICES_WRITE, BILLING_MANAGE]);
  });

  it('keeps invoices:write alone for a patch without contact fields', () => {
    expect(requiredPermissionsForTool('manage_billing_settings', {
      action: 'update_org', orgId, orgPatch: { taxExempt: true, invoiceTermsDays: 30, billingAddressLine1: '1 High St' },
    })).toEqual([INVOICES_WRITE]);
  });

  it('does not add billing:manage to the other actions', () => {
    expect(requiredPermissionsForTool('manage_billing_settings', {
      action: 'update_partner', partnerPatch: { billingContactEmail: 'ap@customer.example' },
    })).toEqual([INVOICES_WRITE]);
  });

  it('denies an invoices:write-only caller a contact change and admits a non-contact change', async () => {
    const auth = {
      user: { id: 'user-1' },
      token: { roleId: 'partner-billing', scope: 'partner' },
      partnerId: 'partner-1',
      orgId: null,
    } as any;
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'partner-billing' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) => resource === 'invoices' && action === 'write');

    expect(await checkToolPermission('manage_billing_settings', {
      action: 'update_org', orgId, orgPatch: { billingContactEmail: 'someone-else@example.test' },
    }, auth)).toContain('requires billing.manage');
    expect(await checkToolPermission('manage_billing_settings', {
      action: 'update_org', orgId, orgPatch: { taxId: 'TAX-1' },
    }, auth)).toBeNull();
  });
});

describe('checkToolPermission — manage_tickets RBAC map', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'operator', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  beforeEach(() => {
    vi.mocked(hasPermission).mockClear();
    vi.mocked(getUserPermissions).mockClear();
  });

  it('requires tickets.read for list action', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(false);

    const result = await checkToolPermission('manage_tickets', { action: 'list' }, auth);
    expect(result).toContain('requires tickets.read');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'tickets', 'read');
  });

  it('requires tickets.write for create action', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(false);

    const result = await checkToolPermission('manage_tickets', { action: 'create' }, auth);
    expect(result).toContain('requires tickets.write');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'tickets', 'write');
  });

  it('allows list when tickets.read is present', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    const result = await checkToolPermission('manage_tickets', { action: 'list' }, auth);
    expect(result).toBeNull();
  });

  it('denies when action arg is missing (fail-closed)', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    const result = await checkToolPermission('manage_tickets', {}, auth);
    expect(result).toBe('Missing required "action" argument for tool "manage_tickets"');
    expect(hasPermission).not.toHaveBeenCalled();
  });

  // P2-4 (#4191): deliberately 'tickets.update', not 'tickets.write' — no
  // seeded role grants tickets:update, so these two agent-only executors
  // fail closed for the interactive/RBAC path even if hasPermission is (by
  // test double) told to allow everything else.
  it('requires tickets.update for link_device action', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(false);

    const result = await checkToolPermission('manage_tickets', { action: 'link_device' }, auth);
    expect(result).toContain('requires tickets.update');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'tickets', 'update');
  });

  it('requires tickets.update for draft action', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(false);

    const result = await checkToolPermission('manage_tickets', { action: 'draft' }, auth);
    expect(result).toContain('requires tickets.update');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'tickets', 'update');
  });
});

describe('checkToolPermission — action-multiplexed tools require action arg', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'operator', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  beforeEach(() => {
    vi.mocked(hasPermission).mockClear();
    vi.mocked(getUserPermissions).mockClear();
  });

  it('denies action-multiplexed tools when action arg is missing (manage_groups)', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    const result = await checkToolPermission('manage_groups', {}, auth);

    expect(result).toBe('Missing required "action" argument for tool "manage_groups"');
    // RBAC permission lookup must NOT have been consulted — we fail closed before it.
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('denies action-multiplexed tools when action arg is missing (manage_alerts)', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    const result = await checkToolPermission('manage_alerts', {}, auth);

    expect(result).toBe('Missing required "action" argument for tool "manage_alerts"');
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('permits action-multiplexed tools when action arg is present and permitted', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    const result = await checkToolPermission('manage_groups', { action: 'list' }, auth);

    // Should not be the missing-action denial — the action path must run.
    expect(result).not.toBe('Missing required "action" argument for tool "manage_groups"');
    expect(result).toBeNull();
  });

  it('does not affect simple (non-multiplexed) tools called without action', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    vi.mocked(hasPermission).mockReturnValue(true);

    // query_devices has a flat { resource, action } permDef — no action arg required.
    const result = await checkToolPermission('query_devices', {}, auth);

    expect(result).toBeNull();
  });
});

// ─── Privileged-read rule: filesystem read/write are privileged (execute + Tier 3) ────

// The privileged-read rule (agent runs as root / LocalSystem) plus this branch's partial
// relaxation, asserted once: `list` is recon-only and was deliberately
// downgraded to Tier 2, everything that touches file CONTENT — `read`
// included — stays Tier 3.
describe('file_operations tier boundary (privileged-read rule + partial relaxation)', () => {
  it('list is Tier 2 (auto-execute + audit) — recon only, deliberate downgrade', () => {
    const result = checkGuardrails('file_operations', { action: 'list', deviceId: 'd1', path: '/tmp' });
    expect(result.tier).toBe(2);
    expect(result.requiresApproval).toBe(false);
    expect(result.allowed).toBe(true);
  });

  it.each(['read', 'write', 'delete', 'mkdir', 'rename'])(
    '%s stays Tier 3 (root-context content access requires approval)',
    (action) => {
      const result = checkGuardrails('file_operations', { action, deviceId: 'd1', path: '/tmp/x' });
      expect(result.tier).toBe(3);
      expect(result.allowed).toBe(true);
      expect(result.requiresApproval).toBe(true);
    },
  );
});

describe('checkToolPermission — file_operations requires devices.execute (privileged-read rule)', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'viewer', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  beforeEach(() => {
    vi.mocked(hasPermission).mockClear();
    vi.mocked(getUserPermissions).mockClear();
  });

  it('read is denied for a devices.read-only role (no longer maps to devices.read)', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    // Role has devices.read but NOT devices.execute.
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) =>
      resource === 'devices' && action === 'read'
    );

    const result = await checkToolPermission('file_operations', { action: 'read', path: '/etc/shadow' }, auth);

    expect(result).toBe('Insufficient permissions: requires devices.execute');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'execute');
    // Must NOT have been satisfied by devices.read.
    expect(hasPermission).not.toHaveBeenCalledWith(expect.anything(), 'devices', 'read');
  });

  it('list is likewise gated on devices.execute', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'viewer' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) =>
      resource === 'devices' && action === 'read'
    );

    const result = await checkToolPermission('file_operations', { action: 'list', path: '/root' }, auth);

    expect(result).toBe('Insufficient permissions: requires devices.execute');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'execute');
  });

  it('read is allowed when the role holds devices.execute', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'operator' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) =>
      resource === 'devices' && action === 'execute'
    );

    const result = await checkToolPermission('file_operations', { action: 'read', path: '/etc/hosts' }, auth);

    expect(result).toBeNull();
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'devices', 'execute');
  });
});

// ─── Tier-table disjointness (#2686) ────────────────────────────────────

describe('tier action tables are pairwise disjoint per tool', () => {
  // checkGuardrails resolves first-match in the order TIER1 → TIER3 → TIER2, so
  // an action listed in two tables silently wins by table position instead of
  // erroring. The dangerous direction is a leftover entry in TIER1_ACTIONS: it
  // de-escalates a Tier-3 action to auto-execute with NO approval, and nothing
  // else catches it unless that exact action happens to be enumerated in the
  // case tables above. Moving actions between tiers is exactly when a stale
  // duplicate gets left behind.
  const TABLES: Array<[string, Record<string, string[]>]> = [
    ['TIER1_ACTIONS', TIER1_ACTIONS],
    ['TIER2_ACTIONS', TIER2_ACTIONS],
    ['TIER3_ACTIONS', TIER3_ACTIONS],
  ];

  it('no tool/action pair appears in more than one tier table', () => {
    const collisions: string[] = [];

    for (let i = 0; i < TABLES.length; i++) {
      for (let j = i + 1; j < TABLES.length; j++) {
        const [nameA, tableA] = TABLES[i]!;
        const [nameB, tableB] = TABLES[j]!;
        for (const [tool, actionsA] of Object.entries(tableA)) {
          const actionsB = tableB[tool];
          if (!actionsB) continue;
          for (const action of actionsA) {
            if (actionsB.includes(action)) {
              collisions.push(`${tool} action "${action}" is in both ${nameA} and ${nameB}`);
            }
          }
        }
      }
    }

    expect(
      collisions,
      `Duplicate guardrail tier entries — resolution is first-match ` +
      `(TIER1 → TIER3 → TIER2), so the duplicate silently wins by table ` +
      `position. A stale TIER1_ACTIONS entry de-escalates an approval-required ` +
      `action to auto-execute.\n` +
      collisions.map((c) => `  • ${c}`).join('\n'),
    ).toEqual([]);
  });

  it('no tier table lists the same action twice for one tool', () => {
    const dupes: string[] = [];
    for (const [tableName, table] of TABLES) {
      for (const [tool, actions] of Object.entries(table)) {
        const seen = new Set<string>();
        for (const action of actions) {
          if (seen.has(action)) dupes.push(`${tableName}.${tool} lists "${action}" twice`);
          seen.add(action);
        }
      }
    }
    expect(dupes).toEqual([]);
  });
});

// ─── RMM-QA-176 D9: manage_policy_feature_link maintenance escalation ────────

describe('manage_policy_feature_link maintenance escalation (RMM-QA-176 D9)', () => {
  it('escalates add of a maintenance link to tier 3, supervised', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: 'maintenance',
    });
    expect(check.tier).toBe(3);
    expect(check.requiresApproval).toBe(true);
    expect(check.approvalScope).toBe('supervised');
  });

  it('escalates update of a maintenance link to tier 3, supervised', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'update', configPolicyId: 'p1', featureLinkId: 'l1', featureType: 'maintenance',
    });
    expect(check.tier).toBe(3);
    expect(check.approvalScope).toBe('supervised');
  });

  it('leaves every OTHER feature type at the tool base tier 2 — the gate stays narrow', () => {
    for (const featureType of ['patch', 'monitoring', 'backup', 'alert_rule']) {
      const check = checkGuardrails('manage_policy_feature_link', {
        action: 'add', configPolicyId: 'p1', featureType,
      });
      expect(check.tier, `${featureType} must not escalate`).toBe(2);
      expect(check.requiresApproval).toBe(false);
    }
  });

  it('leaves list at tier 2 and remove at its existing tier 3', () => {
    expect(checkGuardrails('manage_policy_feature_link', { action: 'list', configPolicyId: 'p1' }).tier).toBe(2);
    const remove = checkGuardrails('manage_policy_feature_link', { action: 'remove', configPolicyId: 'p1', featureLinkId: 'l1' });
    expect(remove.tier).toBe(3);
    expect(remove.approvalScope).toBe('supervised');
  });

  it('a READ action is never escalated by a stray featureType argument', () => {
    // The predicate's action guard, not its ordering, is what protects reads:
    // `list` carries no write capability, so a caller passing
    // featureType:'maintenance' alongside it must not be pushed into an
    // approval that the MCP transport then denies outright. Drops of the
    // `action === 'add' || action === 'update'` clause turn this red.
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'list', configPolicyId: 'p1', featureType: 'maintenance',
    });
    expect(check.tier).toBe(2);
    expect(check.requiresApproval).toBe(false);
  });

  it('fails CLOSED on a non-string featureType rather than falling through to tier 2', () => {
    // A caller sending featureType: { $ne: 'maintenance' } or an array must not
    // slip past the predicate into auto-execute. Strict === 'maintenance' means
    // anything else stays tier 2 — which is the correct outcome ONLY because a
    // non-'maintenance' value cannot create a maintenance link either (the
    // handler's own featureType is what addFeatureLink writes). Pinned so a
    // future loosening of the predicate is a deliberate act.
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: ['maintenance'],
    });
    expect(check.tier).toBe(2);
  });

  it('names the feature type in the approval description', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: 'maintenance',
    });
    expect(check.description).toContain('maintenance');
  });
});

// ─── #5511 W02: manage_policy_feature_link HP CMSL escalation ────────────────

describe('manage_policy_feature_link hpCmsl escalation (#5511 W02, contract D4)', () => {
  const enabling = { hpCmsl: { enabled: true } };
  const thresholdsOnly = { enabled: true, warnDays: 90, criticalDays: 30 };

  it('escalates add of a warranty link that enables HP collection to tier 3, supervised', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: 'warranty', inlineSettings: enabling,
    });
    expect(check.tier).toBe(3);
    expect(check.requiresApproval).toBe(true);
    expect(check.approvalScope).toBe('supervised');
  });

  it('escalates update WITHOUT a featureType — the input that turns collection on for an existing link', () => {
    // featureType is not a required input on `update`, so an escalation keyed
    // on it would miss exactly this call. Predicating on the settings content
    // is what makes the arm reachable at all.
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'update', configPolicyId: 'p1', featureLinkId: 'l1', inlineSettings: enabling,
    });
    expect(check.tier).toBe(3);
    expect(check.approvalScope).toBe('supervised');
  });

  it('leaves an alert-threshold-only warranty link at the tool base tier 2 — it installs nothing', () => {
    for (const action of ['add', 'update'] as const) {
      const check = checkGuardrails('manage_policy_feature_link', {
        action, configPolicyId: 'p1', featureLinkId: 'l1', featureType: 'warranty', inlineSettings: thresholdsOnly,
      });
      expect(check.tier, `${action} of thresholds-only must not escalate`).toBe(2);
      expect(check.requiresApproval).toBe(false);
    }
  });

  it('leaves an explicit DISABLE at tier 2 — turning collection off is the fail-safe direction', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'update', configPolicyId: 'p1', featureLinkId: 'l1', inlineSettings: { hpCmsl: { enabled: false } },
    });
    expect(check.tier).toBe(2);
    expect(check.requiresApproval).toBe(false);
  });

  it('leaves a warranty link with no inlineSettings at all at tier 2', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: 'warranty',
    });
    expect(check.tier).toBe(2);
  });

  it('is never triggered by a READ carrying the same settings', () => {
    // Same protection as the maintenance arm's own read control: the action
    // guard, not ordering, is what keeps `list` out of an approval the MCP
    // transport would then deny outright.
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'list', configPolicyId: 'p1', inlineSettings: enabling,
    });
    expect(check.tier).toBe(2);
    expect(check.requiresApproval).toBe(false);
  });

  it('fails safe on a malformed hpCmsl block rather than escalating on junk', () => {
    // warrantyHpCmslRequested parses the sub-block strictly, so a
    // non-conforming shape is not "enabled". The WRITE refuses it anyway
    // (Task 3's 400), so the base tier is the right answer here.
    for (const inlineSettings of [
      { hpCmsl: 'true' },
      { hpCmsl: { enabled: 'true' } },
      { hpCmsl: [] },
    ]) {
      const check = checkGuardrails('manage_policy_feature_link', {
        action: 'add', configPolicyId: 'p1', featureType: 'warranty', inlineSettings,
      });
      expect(check.tier).toBe(2);
    }
  });

  it('names HP CMSL in the approval description so an approver knows software gets installed', () => {
    const check = checkGuardrails('manage_policy_feature_link', {
      action: 'update', configPolicyId: 'p1', featureLinkId: 'l1', inlineSettings: enabling,
    });
    expect(check.description).toContain('HP CMSL');
  });

  it('leaves the maintenance escalation exactly as it was', () => {
    // The control for this whole task: adding an arm must not disturb the
    // existing one, in either direction.
    const maintenance = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: 'maintenance',
    });
    expect(maintenance.tier).toBe(3);
    expect(maintenance.approvalScope).toBe('supervised');
    expect(maintenance.description).toContain('maintenance');

    const patch = checkGuardrails('manage_policy_feature_link', {
      action: 'add', configPolicyId: 'p1', featureType: 'patch',
    });
    expect(patch.tier).toBe(2);
  });
});

describe('checkToolPermission — revoke_elevation requires pam.approve (fix/pam-dedicated-permissions)', () => {
  const auth = {
    user: { id: 'user-1' },
    token: { roleId: 'technician', scope: 'organization' },
    orgId: 'org-1',
    partnerId: null,
  } as any;

  it('denies revoke_elevation for a caller with devices.execute but no pam.approve', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'technician' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) => {
      // Org Technician shape: devices:execute granted, pam:approve NOT.
      return resource === 'devices' && action === 'execute';
    });

    const result = await checkToolPermission(
      'revoke_elevation',
      { elevationRequestId: '11111111-1111-1111-1111-111111111111', reason: 'no longer needed' },
      auth,
    );

    expect(result).not.toBeNull();
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'pam', 'approve');
  });

  it('allows revoke_elevation for a caller holding pam.approve', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'admin' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) => resource === 'pam' && action === 'approve');

    const result = await checkToolPermission(
      'revoke_elevation',
      { elevationRequestId: '11111111-1111-1111-1111-111111111111', reason: 'no longer needed' },
      auth,
    );

    expect(result).toBeNull();
  });

  it('leaves request_elevation and get_elevation_history on their unchanged permissions', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue({ roleId: 'technician' } as any);
    vi.mocked(hasPermission).mockImplementation((_perms, resource, action) => {
      return (resource === 'devices' && (action === 'execute' || action === 'read'));
    });

    expect(await checkToolPermission('request_elevation', {}, auth)).toBeNull();
    expect(await checkToolPermission('get_elevation_history', {}, auth)).toBeNull();
  });
});

describe('manage_delivery approval boundary', () => {
  it.each(['create_routing', 'update_routing', 'delete_routing', 'set_default',
    'create_escalation', 'update_escalation', 'delete_escalation'])('%s requires supervised approval', action => {
    expect(checkGuardrails('manage_delivery', { action, ownerScope: 'partner', data: { channelIds: [] } }))
      .toMatchObject({ tier: 3, requiresApproval: true, approvalScope: 'supervised' });
  });
  it.each(['resolve', 'list_routing', 'list_escalation'])('%s remains read-only', action => {
    expect(checkGuardrails('manage_delivery', { action }))
      .toMatchObject({ tier: 1, requiresApproval: false });
  });
});
