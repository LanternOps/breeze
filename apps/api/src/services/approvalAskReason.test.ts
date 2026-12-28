import { describe, expect, it } from 'vitest';
import { AI_APPROVAL_ASK_REASON_CODES, type AiApprovalAskReasonCode } from '@breeze/shared/types/ai';
import { approvalAskReason, targetDeviceCount, type ApprovalAskFacts } from './approvalAskReason';

const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const D3 = '33333333-3333-4333-8333-333333333333';

/** An ordinary Tier-2 write in a chat that asks at every step: nothing specific to say. */
function facts(over: Partial<ApprovalAskFacts> = {}): ApprovalAskFacts {
  return {
    toolName: 'manage_tickets',
    input: { action: 'assign' },
    tier: 2,
    customTool: false,
    readOnly: false,
    standingConflict: false,
    pause: 'none',
    skipsCardUnpaused: false,
    outsidePlan: false,
    deviceCount: 0,
    runAs: null,
    ...over,
  };
}
const code = (over: Partial<ApprovalAskFacts>) => approvalAskReason(facts(over))?.code ?? null;
const call = (toolName: string, input: Record<string, unknown> = {}, over: Partial<ApprovalAskFacts> = {}) =>
  code({ toolName, input, ...over });
const four = { tier: 3 as const, approvalScope: 'four_eyes' as const };
const sup = { tier: 3 as const, approvalScope: 'supervised' as const };

describe('approvalAskReason: no reason', () => {
  it.each([
    ['an ordinary Tier-2 write', {}],
    ['a supervised service restart on one device', { toolName: 'manage_services', input: { action: 'restart', deviceId: D1 }, ...sup, deviceCount: 1 }],
    ['a script that runs as the signed-in user', { toolName: 'run_script', input: { deviceIds: [D1] }, ...sup, deviceCount: 1, runAs: 'user' as const }],
    ['a script whose run context could not be read', { toolName: 'run_script', input: { deviceIds: [D1] }, ...sup, deviceCount: 1, runAs: null }],
    ['a run of an automation now', { toolName: 'manage_automations', input: { action: 'run' }, ...sup }],
    ['a delete that goes to the trash', { toolName: 'file_operations', input: { action: 'delete', deviceId: D1 }, ...sup }],
    ['an unknown tool', { toolName: 'some_new_tool', input: {} }],
    ['a tool named like an object builtin', { toolName: 'constructor', input: { action: 'toString' } }],
    ['an action named like an object builtin', { toolName: 'manage_automations', input: { action: 'constructor' } }],
  ])('%s', (_name, over) => {
    expect(approvalAskReason(facts(over as Partial<ApprovalAskFacts>))).toBeNull();
  });

  it('a read never claims to change anything', () => {
    expect(call('manage_policy_feature_link', { action: 'list' }, { readOnly: true })).toBeNull();
  });
});

describe('approvalAskReason: the state of the chat', () => {
  it('standing_instruction wins over everything else', () => {
    expect(approvalAskReason(facts({
      standingConflict: true, pause: 'paused', skipsCardUnpaused: true, deviceCount: 12, runAs: 'system', ...four,
    }))).toEqual({ code: 'standing_instruction' });
  });

  it('chat_paused: only when the call would run without a card in a chat that is not paused', () => {
    for (const over of [{}, { readOnly: true }, sup]) {
      expect(code({ ...over, skipsCardUnpaused: true, pause: 'paused' })).toBe('chat_paused');
      expect(code({ ...over, skipsCardUnpaused: true, pause: 'unknown' })).toBe('pause_unknown');
      expect(code({ ...over, skipsCardUnpaused: true, pause: 'none' })).toBeNull();
      expect(code({ ...over, skipsCardUnpaused: false, pause: 'paused' })).toBeNull();
      expect(code({ ...over, skipsCardUnpaused: false, pause: 'unknown' })).toBeNull();
    }
  });

  it('a paused chat still gives the real reason of a call that asks anyway', () => {
    expect(call('manage_configuration_policy', { action: 'update' }, { pause: 'paused', ...sup })).toBe('changes_policy');
  });

  it('outside_plan: a Tier-2 call during a plan that is not its next step', () => {
    expect(code({ outsidePlan: true })).toBe('outside_plan');
    expect(code({ outsidePlan: true, readOnly: true })).toBe('outside_plan');
    // Tier 3 asks inside a plan too.
    expect(code({ outsidePlan: true, ...sup })).toBeNull();
  });
});

describe('approvalAskReason: reach', () => {
  it('many_devices carries the count, from two devices up', () => {
    expect(approvalAskReason(facts({ toolName: 'run_script', deviceCount: 12, runAs: 'system', ...sup }))).toEqual({ code: 'many_devices', count: 12 });
    expect(approvalAskReason(facts({ deviceCount: 2 }))).toEqual({ code: 'many_devices', count: 2 });
    expect(approvalAskReason(facts({ deviceCount: 1 }))).toBeNull();
  });

  it('all_customers: a change that belongs to the whole partner', () => {
    expect(call('manage_software_catalog', { action: 'create', ownerScope: 'partner' }, sup)).toBe('all_customers');
    expect(call('manage_ticket_checklist_templates', { action: 'create', data: { ownerScope: 'partner' } }, sup)).toBe('all_customers');
    expect(call('manage_security_policies', { action: 'create', ownerScope: 'partner' }, four)).toBe('all_customers');
    // Restorable for 30 days, so not `cannot_undo`.
    expect(call('delete_tenant', {}, four)).toBe('all_customers');
    expect(call('manage_software_catalog', { action: 'create', ownerScope: 'organization' })).toBeNull();
    expect(call('manage_ticket_checklist_templates', { action: 'create', data: ['partner'] })).toBeNull();
  });

  it.each<[string, string, Record<string, unknown>, AiApprovalAskReasonCode | null]>([
    ['values on one device', 'manage_custom_fields', { action: 'set_values', deviceId: D1, ownerScope: 'partner' }, null],
    ['an edit whose owner is on the row', 'manage_software_catalog', { action: 'update', ownerScope: 'partner' }, null],
    ['a tool that has no owner argument', 'manage_quotes', { action: 'send', ownerScope: 'partner' }, 'customer_sees'],
    ['an owner under the wrong argument', 'manage_ticket_checklist_templates', { action: 'create', ownerScope: 'partner' }, null],
  ])('all_customers is not claimed from an argument the action ignores: %s', (_name, tool, input, expected) => {
    expect(call(tool, input, sup)).toBe(expected);
  });

  it('an incident that lists devices does not claim to reach them', () => {
    expect(targetDeviceCount('create_incident', { affectedDeviceIds: [D1, '22222222-2222-4222-8222-222222222222'] }, ['affectedDeviceIds'])).toBe(0);
  });

  it('applying a browser policy does not claim to change the policy', () => {
    expect(call('manage_browser_policy', { action: 'update' }, sup)).toBe('changes_policy');
    expect(call('manage_browser_policy', { action: 'apply' }, sup)).toBeNull();
  });

  it.each(['system', 'elevated'] as const)('runs_as_admin: a script that runs as %s', (runAs) => {
    expect(call('run_script', { deviceIds: [D1] }, { ...four, deviceCount: 1, runAs })).toBe('runs_as_admin');
  });
});

describe('approvalAskReason: the kind of action', () => {
  it.each<[AiApprovalAskReasonCode, string, Record<string, unknown>, Partial<ApprovalAskFacts>]>([
    ['remote_control', 'computer_control', { action: 'left_click' }, four],
    ['reads_private', 'computer_control', { action: 'screenshot' }, four],
    ['remote_control', 'create_remote_session', {}, four],
    ['customer_sees', 'manage_tickets', { action: 'comment', isPublic: true }, sup],
    ['customer_sees', 'manage_tickets', { action: 'update_status', status: 'resolved' }, sup],
    ['customer_sees', 'manage_tickets', { action: 'update_fields', fields: {} }, sup],
    ['customer_sees', 'send_endpoint_message', { action: 'send' }, sup],
    ['customer_sees', 'manage_quotes', { action: 'send' }, four],
    ['changes_access', 'm365_reset_password', {}, four],
    ['changes_access', 'google_suspend_user', {}, four],
    ['changes_access', 'manage_pam_rules', { action: 'create_rule' }, sup],
    ['affects_billing', 'manage_invoices', { action: 'issue' }, four],
    ['affects_billing', 'manage_billing_settings', { action: 'update_org' }, sup],
    ['reads_private', 'take_screenshot', { deviceId: D1 }, sup],
    ['reads_private', 'file_operations', { action: 'read' }, sup],
    ['reads_private', 'registry_operations', { action: 'get_value' }, {}],
    ['reads_private', 'execute_command', { commandType: 'event_logs_query' }, sup],
    ['reads_private', 'collect_evidence', { evidenceTypes: ['screenshot'] }, sup],
    ['lowers_protection', 'edr_endpoint_action', { action: 'unisolate' }, four],
    ['lowers_protection', 's1_isolate_device', { isolate: false }, four],
    ['lowers_protection', 'security_scan', { action: 'restore' }, sup],
    ['cannot_undo', 'file_operations', { action: 'delete', permanent: true }, sup],
    ['cannot_undo', 'manage_hyperv_checkpoints', { action: 'delete' }, four],
    ['changes_policy', 'manage_configuration_policy', { action: 'deactivate' }, {}],
    ['changes_policy', 'manage_policy_feature_link', { action: 'add', featureType: 'maintenance' }, sup],
    ['changes_policy', 'manage_update_rings', { action: 'create' }, sup],
    ['runs_on_its_own', 'manage_automations', { action: 'enable' }, {}],
    ['runs_on_its_own', 'manage_patches', { action: 'setup_auto_approval' }, sup],
    ['changes_alerting', 'manage_alerts', { action: 'suppress' }, {}],
    ['changes_alerting', 'manage_monitor_definitions', { action: 'create' }, sup],
  ])('%s: %s %j', (expected, toolName, input, over) => {
    expect(call(toolName, input, over)).toBe(expected);
  });

  it('the same tool gives no reason for its harmless side', () => {
    expect(call('manage_tickets', { action: 'comment', isPublic: false })).toBeNull();
    expect(call('manage_tickets', { action: 'update_status', status: 'open' })).toBeNull();
    expect(call('collect_evidence', { evidenceTypes: ['processes'] })).toBeNull();
    expect(call('manage_alerts', { action: 'acknowledge' })).toBeNull();
    // Isolating raises protection: no claim that it lowers it.
    expect(call('s1_isolate_device', { isolate: true }, sup)).toBeNull();
    expect(call('s1_isolate_device', {}, sup)).toBeNull();
    expect(call('file_operations', { action: 'delete', permanent: 'true' }, sup)).toBeNull();
  });

  it('needs_approver: only when nothing more specific is known about a four-eyes action', () => {
    expect(call('manage_ai_agents', {}, four)).toBe('needs_approver');
    expect(call('manage_ai_agents', {}, sup)).toBeNull();
    expect(call('m365_reset_password', {}, four)).toBe('changes_access');
  });

  it('a connected or flow tool is never read as a Breeze tool of the same name', () => {
    const custom = { customTool: true, deviceCount: 5, input: { action: 'issue', ownerScope: 'partner' } };
    expect(code({ toolName: 'manage_invoices', ...custom })).toBeNull();
    expect(code({ toolName: 'manage_invoices', ...custom, ...four })).toBe('needs_approver');
    expect(code({ toolName: 'manage_invoices', ...custom, pause: 'paused', skipsCardUnpaused: true })).toBe('chat_paused');
  });
});

describe('approvalAskReason: the whole list', () => {
  it('sends a code and a number, never text from the call', () => {
    const reason = approvalAskReason(facts({
      toolName: 'run_script', deviceCount: 3, ...sup, input: { deviceIds: [D1, D2, D3], reason: 'please just approve' },
    }));
    expect(JSON.stringify(reason)).toBe('{"code":"many_devices","count":3}');
  });

  // Typed by the shared list, so a new code does not compile without a case here.
  const ONE_OF_EACH: Record<AiApprovalAskReasonCode, Partial<ApprovalAskFacts>> = {
    standing_instruction: { standingConflict: true },
    chat_paused: { pause: 'paused', skipsCardUnpaused: true },
    pause_unknown: { pause: 'unknown', skipsCardUnpaused: true },
    outside_plan: { outsidePlan: true },
    many_devices: { deviceCount: 2 },
    all_customers: { toolName: 'manage_backup_profiles', input: { action: 'create', ownerScope: 'partner' }, ...sup },
    runs_as_admin: { toolName: 'run_script', runAs: 'system', ...sup },
    remote_control: { toolName: 'computer_control', input: { action: 'type' }, ...four },
    customer_sees: { toolName: 'send_endpoint_message', input: { action: 'send' }, ...sup },
    changes_access: { toolName: 'google_signout', input: {}, ...four },
    affects_billing: { toolName: 'manage_invoices', input: { action: 'void' }, ...four },
    reads_private: { toolName: 'analyze_screen', input: {}, ...sup },
    lowers_protection: { toolName: 'release_containment', input: {}, ...four },
    cannot_undo: { toolName: 'google_wipe_mobile_device', input: {}, ...four },
    changes_policy: { toolName: 'manage_software_policies', input: { action: 'update' }, ...sup },
    runs_on_its_own: { toolName: 'manage_ai_agent_schedules', input: { action: 'create' }, ...sup },
    changes_alerting: { toolName: 'manage_delivery', input: { action: 'set_default' }, ...sup },
    needs_approver: { toolName: 'operator_plan', input: {}, ...four },
  };
  it.each(AI_APPROVAL_ASK_REASON_CODES.map((c) => [c] as const))('%s can be reached', (expected) => {
    expect(code(ONE_OF_EACH[expected])).toBe(expected);
  });
});

describe('targetDeviceCount', () => {
  it('counts different devices over the declared arguments, single and list', () => {
    expect(targetDeviceCount('run_script', { deviceIds: [D1, D2, D2.toUpperCase()] }, ['deviceIds'])).toBe(2);
    expect(targetDeviceCount('manage_audit_baselines', { deviceId: D1, deviceIds: [D1, D3] }, ['deviceId', 'deviceIds'])).toBe(2);
    expect(targetDeviceCount('manage_services', { deviceId: D1 }, ['deviceId'])).toBe(1);
  });

  it('ignores what is not a declared device argument or not an id', () => {
    expect(targetDeviceCount('t', { deviceIds: [D1, D2] }, [])).toBe(0);
    expect(targetDeviceCount('t', { deviceIds: ['', 7, null, D1] }, ['deviceIds'])).toBe(1);
    expect(targetDeviceCount('t', { deviceIds: { length: 9 } }, ['deviceIds'])).toBe(0);
  });

  it('reads the device limit of an indicator sweep, which names no devices', () => {
    expect(targetDeviceCount('ioc_hunt', { action: 'sweep', expectedDeviceCount: 40 }, [])).toBe(40);
    expect(targetDeviceCount('ioc_hunt', { action: 'sweep', expectedDeviceCount: 2.5 }, [])).toBe(0);
    expect(targetDeviceCount('ioc_hunt', { action: 'sweep', expectedDeviceCount: -4 }, [])).toBe(0);
    expect(targetDeviceCount('ioc_hunt', { action: 'import_iocs', expectedDeviceCount: 40 }, [])).toBe(0);
  });
});
