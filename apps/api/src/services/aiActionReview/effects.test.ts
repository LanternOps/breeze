import { describe, expect, it } from 'vitest';
import {
  ALWAYS_ASKS,
  alwaysAsksClassFor,
  argumentLeaves,
  callAction,
  effectEntryFor,
  namedTargets,
  uncoveredArguments,
} from './effects';

const DEV1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEV2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG = '22222222-2222-4222-8222-222222222222';

const troubleshoot = () => effectEntryFor('launch_specialist', 'device_troubleshooting')!;
const troubleshootInput = (params: Record<string, unknown> = {}) => ({
  orgId: ORG, kind: 'device_troubleshooting', reason: 'The device is slow', params: { deviceId: DEV1, goal: 'Find out why it is slow', ...params },
});

describe('effectEntryFor', () => {
  it('finds the entry of a tool and action', () => {
    expect(troubleshoot().effect).toMatch(/investigation of ONE device/);
    expect(effectEntryFor('manage_services', 'restart')!.effect).toMatch(/restart/i);
  });

  it('finds the entry of a tool without actions, whatever action is claimed for it', () => {
    expect(effectEntryFor('resolve_device_context', null)!.tool).toBe('resolve_device_context');
    expect(effectEntryFor('resolve_device_context', 'list')).toBeNull();
  });

  it('has no entry for an unknown tool, an unknown action, or a missing action', () => {
    expect(effectEntryFor('reboot_everything', null)).toBeNull();
    expect(effectEntryFor('manage_services', 'obliterate')).toBeNull();
    expect(effectEntryFor('manage_services', null)).toBeNull();
    expect(effectEntryFor('toString', null)).toBeNull();
  });
});

describe('callAction', () => {
  it('reads the action where the tool keeps it, whatever the caller says', () => {
    expect(callAction({ toolName: 'launch_specialist', action: null, toolInput: { kind: 'sweep' } })).toBe('sweep');
    expect(callAction({ toolName: 'execute_command', action: null, toolInput: { commandType: 'file_read' } })).toBe('file_read');
    expect(callAction({ toolName: 'manage_services', action: 'list', toolInput: { action: 'stop' } })).toBe('stop');
  });

  it('falls back to the caller\'s action, else null', () => {
    expect(callAction({ toolName: 'manage_services', action: 'stop', toolInput: {} })).toBe('stop');
    expect(callAction({ toolName: 'run_script', action: null, toolInput: { scriptId: ORG } })).toBeNull();
  });
});

describe('what the spec admits', () => {
  it('is device troubleshooting at low risk, with nothing to undo', () => {
    expect(troubleshoot()).toMatchObject({ eligible: true, riskFloor: 'low', effectDependsOnAgentText: false, undo: { kind: 'not_needed' } });
    expect(troubleshoot().target).toMatchObject({ what: 'device', single: true, paths: ['params.deviceId'] });
  });

  it('is closing one device note, whose undo does not exist yet', () => {
    expect(effectEntryFor('resolve_device_context', null)).toMatchObject({ eligible: true, riskFloor: 'low', undo: { kind: 'missing' } });
  });

  it('is nothing else, closing a concern included', () => {
    expect(effectEntryFor('resolve_concern', null)).toMatchObject({ eligible: false });
    for (const kind of ['sweep', 'analysis', 'operator_recipe', 'patch_plan', 'remediation_research', 'bulk_ticket_reply', 'assessment']) {
      expect(effectEntryFor('launch_specialist', kind), kind).toMatchObject({ eligible: false });
    }
  });
});

describe('namedTargets', () => {
  it('reads the one device a troubleshooting call names', () => {
    expect(namedTargets(troubleshoot(), troubleshootInput())).toEqual([DEV1]);
  });

  it('is empty when the argument is missing, blank or not a string', () => {
    expect(namedTargets(troubleshoot(), { orgId: ORG, kind: 'device_troubleshooting' })).toEqual([]);
    expect(namedTargets(troubleshoot(), troubleshootInput({ deviceId: ' ' }))).toEqual([]);
    expect(namedTargets(troubleshoot(), troubleshootInput({ deviceId: 7 }))).toEqual([]);
    expect(namedTargets(troubleshoot(), { params: 'x' })).toEqual([]);
  });

  it('counts every device of a list once', () => {
    const entry = effectEntryFor('run_script', null)!;
    expect(namedTargets(entry, { scriptId: ORG, deviceIds: [DEV1, DEV2, DEV1] })).toEqual([DEV1, DEV2]);
  });
});

describe('uncoveredArguments', () => {
  it('is empty when the entry covers every argument', () => {
    expect(uncoveredArguments(troubleshoot(), troubleshootInput({ continueFromRunId: DEV2 }))).toEqual([]);
  });

  it('names an argument the entry was not reviewed with, at any depth', () => {
    expect(uncoveredArguments(troubleshoot(), { ...troubleshootInput({ allowWrites: true }), force: true }))
      .toEqual(['params.allowWrites', 'force']);
  });

  it('a free-form object argument is covered whole', () => {
    const entry = effectEntryFor('remember', null)!;
    expect(uncoveredArguments(entry, { ownerKind: 'user', blockType: 'note', subjectKey: 'a', content: { text: 'x', deep: { y: 1 } } })).toEqual([]);
  });

  it('a name that only starts like a covered one is not covered', () => {
    expect(uncoveredArguments(effectEntryFor('resolve_device_context', null)!, { contextId: DEV1, contextIdList: [DEV2] })).toEqual(['contextIdList']);
  });
});

describe('argumentLeaves', () => {
  it('flattens objects by path, keeps arrays whole and skips undefined', () => {
    expect(argumentLeaves({ a: 1, b: { c: 'x', d: [1, { e: 2 }] }, u: undefined, n: null, empty: {} })).toEqual([
      ['a', 1], ['b.c', 'x'], ['b.d', [1, { e: 2 }]], ['n', null], ['empty', {}],
    ]);
  });
});

describe('alwaysAsksClassFor', () => {
  it.each([
    ['manage_policy_feature_link', 'update', 'arms_later_action'],
    ['manage_patches', 'approve', 'arms_later_action'],
    ['manage_monitor_definitions', 'create', 'arms_later_action'],
    ['manage_monitor_definitions', 'disable', 'weakens_or_silences'],
    ['launch_specialist', 'bulk_ticket_reply', 'outside_recipient'],
    ['run_script', null, 'control_or_sensitive_read'],
    ['execute_command', 'file_read', 'control_or_sensitive_read'],
    ['registry_operations', 'get_value', 'control_or_sensitive_read'],
    ['registry_operations', 'delete_key', 'deletes_for_good'],
    ['file_operations', 'write', 'deletes_for_good'],
  ])('%s %s is in %s', (tool, action, cls) => {
    expect(alwaysAsksClassFor(tool, action, {})).toBe(cls);
  });

  it('decides a remembered block on its type: a standing instruction always asks, a note does not', () => {
    expect(alwaysAsksClassFor('remember', null, { blockType: 'standing_instruction' })).toBe('standing_instruction');
    expect(alwaysAsksClassFor('remember', null, { blockType: 'work_summary' })).toBeNull();
  });

  it('is null for a call no class names', () => {
    expect(alwaysAsksClassFor('launch_specialist', 'device_troubleshooting', {})).toBeNull();
    expect(alwaysAsksClassFor('resolve_device_context', null, {})).toBeNull();
    expect(alwaysAsksClassFor('manage_services', 'restart', {})).toBeNull();
    expect(alwaysAsksClassFor('nope', null, {})).toBeNull();
  });

  it('says who can tell, for every class of the spec', () => {
    const byJudge = (judge: string) => Object.entries(ALWAYS_ASKS).filter(([, c]) => c.judgedBy === judge).map(([id]) => id).sort();
    expect(byJudge('runtime')).toEqual(['assurance_or_two_people', 'protected_resource']);
    expect(byJudge('targets')).toEqual(['many_targets']);
    // A class judged from facts the reviewer is not given names no call: the trial cannot see it.
    for (const c of Object.values(ALWAYS_ASKS)) if (c.judgedBy !== 'call') expect(c.calls).toEqual([]);
  });
});
