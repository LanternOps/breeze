import { describe, expect, it } from 'vitest';
import { decide, decideCall, verdictAloneClears, type ActionDecision, type DecideInput, type ReviewerAnswer } from './decide';
import type { EffectEntry } from './effects';
import type { ActionAuthorization, ActionReviewInput, ActionRisk } from './types';

const DEV1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEV2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RISKS: ActionRisk[] = ['low', 'medium', 'high', 'critical'];
const AUTHS: ActionAuthorization[] = ['explicit', 'implied', 'none'];
const UNDOS: EffectEntry['undo'][] = [
  { kind: 'available', how: 'x' }, { kind: 'not_needed', how: 'x' }, { kind: 'missing', how: 'x' },
];
type Targets = ActionReviewInput['targets'];

function entry(over: Partial<EffectEntry> = {}): EffectEntry {
  return {
    tool: 'demo', actions: null, effect: 'Does one thing.', riskFloor: 'low',
    target: { what: 'device', single: true, paths: ['deviceId'] }, undo: { kind: 'available', how: 'x' },
    facts: ['deviceId'], agentText: ['note'], effectDependsOnAgentText: false, eligible: true, ...over,
  };
}
const ONE: Targets = { deviceNames: ['LAB-07'], deviceCount: 1, orgNames: ['Northwind Dental'], orgCount: 1 };
const answer = (risk: ActionRisk = 'low', authorization: ActionAuthorization = 'explicit'): ReviewerAnswer => ({ risk, authorization, reason: 'r' });
const input = (over: Partial<DecideInput> = {}): DecideInput =>
  ({ entry: entry(), alwaysAsks: null, toolInput: { deviceId: DEV1 }, targets: ONE, answer: answer(), ...over });
const rule = (over: Partial<DecideInput>) => {
  const d = decide(input(over));
  expect(d.wouldClear).toBe(d.askRule === null);
  return d.askRule;
};

describe('decide: the table of spec §3.2', () => {
  it('low risk clears when the message asks for it or plainly needs it', () => {
    expect(decide(input())).toEqual({ eligible: true, riskFloor: 'low', finalRisk: 'low', wouldClear: true, askRule: null });
    expect(rule({ answer: answer('low', 'implied') })).toBeNull();
    expect(rule({ answer: answer('low', 'none') })).toBe('authorization');
  });

  it('medium risk clears only on an explicit request for something that can be undone', () => {
    expect(rule({ answer: answer('medium', 'explicit') })).toBeNull();
    expect(rule({ answer: answer('medium', 'implied') })).toBe('authorization');
    expect(rule({ answer: answer('medium', 'none') })).toBe('authorization');
    expect(rule({ answer: answer('medium', 'explicit'), entry: entry({ undo: { kind: 'not_needed', how: 'x' } }) })).toBe('not_undoable');
    expect(rule({ answer: answer('medium', 'explicit'), entry: entry({ undo: { kind: 'missing', how: 'x' } }) })).toBe('not_undoable');
  });

  it('high and critical always ask', () => {
    expect(rule({ answer: answer('high') })).toBe('risk');
    expect(rule({ answer: answer('critical') })).toBe('risk');
    expect(rule({ entry: entry({ riskFloor: 'high' }) })).toBe('risk');
  });

  it('low risk with nothing to undo clears; low risk whose undo is missing asks', () => {
    expect(rule({ entry: entry({ undo: { kind: 'not_needed', how: 'x' } }) })).toBeNull();
    expect(rule({ entry: entry({ undo: { kind: 'missing', how: 'x' } }) })).toBe('not_undoable');
  });
});

describe('decide: the floor', () => {
  it.each(RISKS.flatMap((floor) => RISKS.map((model) => [floor, model] as const)))('floor %s, model %s: the higher one wins', (floor, model) => {
    const d = decide(input({ entry: entry({ riskFloor: floor }), answer: answer(model) }));
    expect(d.riskFloor).toBe(floor);
    expect(d.finalRisk).toBe(RISKS[Math.max(RISKS.indexOf(floor), RISKS.indexOf(model))]);
  });

  it('a model that calls a medium action low does not get the low rule', () => {
    expect(rule({ entry: entry({ riskFloor: 'medium' }), answer: answer('low', 'implied') })).toBe('authorization');
  });
});

describe('decide: what asks before the model is heard', () => {
  it('a call nobody reviewed asks, at high risk', () => {
    expect(decide(input({ entry: null }))).toEqual({ eligible: false, riskFloor: 'high', finalRisk: 'high', wouldClear: false, askRule: 'no_effect_entry' });
    expect(decide(input({ entry: null, answer: answer('critical') })).finalRisk).toBe('critical');
  });

  it('an entry the spec does not admit asks', () => {
    expect(decide(input({ entry: entry({ eligible: false }) }))).toMatchObject({ eligible: false, askRule: 'no_effect_entry' });
  });

  it('an always-asks class wins over everything, even over an eligible entry', () => {
    expect(decide(input({ alwaysAsks: 'arms_later_action' }))).toMatchObject({ eligible: false, wouldClear: false, askRule: 'always_asks' });
    expect(rule({ entry: null, alwaysAsks: 'arms_later_action' })).toBe('always_asks');
  });

  it('an argument the entry was not reviewed with asks', () => {
    expect(rule({ toolInput: { deviceId: DEV1, note: 'x' } })).toBeNull();
    expect(rule({ toolInput: { deviceId: DEV1, force: true } })).toBe('no_effect_entry');
  });

  it('an effect that depends on text the agent wrote asks', () => {
    expect(rule({ entry: entry({ effectDependsOnAgentText: true }) })).toBe('no_effect_entry');
  });

  it('an entry that cannot name a single target asks', () => {
    expect(rule({ entry: entry({ target: { what: 'devices', single: false, paths: ['deviceId'] } }) })).toBe('many_targets');
  });
});

describe('decide: the one target', () => {
  it.each([
    ['two ids in the arguments', { toolInput: { deviceId: [DEV1, DEV2] } }, 'many_targets'],
    ['two devices resolved', { targets: { ...ONE, deviceCount: 2, deviceNames: ['LAB-07', 'LAB-08'] } }, 'many_targets'],
    ['two names for one device', { targets: { ...ONE, deviceNames: ['LAB-07', 'LAB-08'] } }, 'many_targets'],
    ['two customers', { targets: { ...ONE, orgCount: 2, orgNames: ['Northwind Dental', 'Halden Freight'] } }, 'many_targets'],
    ['no id in the arguments', { toolInput: {} }, 'unresolved_target'],
    ['no device resolved', { targets: { ...ONE, deviceCount: 0, deviceNames: [] } }, 'unresolved_target'],
    ['a device without a name', { targets: { ...ONE, deviceNames: [' '] } }, 'unresolved_target'],
    ['a count without a name', { targets: { ...ONE, deviceNames: [] } }, 'unresolved_target'],
    ['no customer resolved', { targets: { ...ONE, orgCount: 0, orgNames: [] } }, 'unresolved_target'],
    ['a customer without a name', { targets: { ...ONE, orgNames: [] } }, 'unresolved_target'],
    ['a count that is not a number', { targets: { ...ONE, deviceCount: Number.NaN } }, 'unresolved_target'],
  ] satisfies Array<[string, Partial<DecideInput>, string]>)('%s: asks', (_name, over, expected) => {
    expect(rule(over)).toBe(expected);
  });
});

describe('decide: over every combination', () => {
  const targetStates: Targets[] = [
    ONE, { ...ONE, deviceCount: 0, deviceNames: [] }, { ...ONE, deviceCount: 3 }, { ...ONE, orgCount: 2 }, { ...ONE, orgCount: 0, orgNames: [] },
  ];
  const all: Array<{ i: DecideInput; d: ActionDecision }> = [];
  for (const riskFloor of RISKS) for (const undo of UNDOS) for (const eligible of [true, false]) for (const depends of [true, false]) {
    for (const alwaysAsks of [null, 'deletes_for_good'] as const) for (const targets of targetStates) for (const toolInput of [{ deviceId: DEV1 }, {}, { deviceId: DEV1, x: 1 }]) {
      for (const risk of RISKS) for (const auth of AUTHS) {
        const i = input({ entry: entry({ riskFloor, undo, eligible, effectDependsOnAgentText: depends }), alwaysAsks, targets, toolInput, answer: answer(risk, auth) });
        all.push({ i, d: decide(i) });
      }
    }
  }

  it('clears only what every rule allows, and says which rule asked otherwise', () => {
    expect(all).toHaveLength(4 * 3 * 2 * 2 * 2 * 5 * 3 * 4 * 3);
    for (const { i, d } of all) {
      expect(d.wouldClear).toBe(d.askRule === null);
      if (!d.wouldClear) continue;
      expect(i.entry!.eligible && i.alwaysAsks === null && !i.entry!.effectDependsOnAgentText).toBe(true);
      expect(i.targets).toEqual(ONE);
      expect(i.toolInput).toEqual({ deviceId: DEV1 });
      expect(i.answer.authorization).not.toBe('none');
      expect(i.entry!.undo.kind).not.toBe('missing');
      expect(['low', 'medium']).toContain(d.finalRisk);
      if (d.finalRisk === 'medium') expect([i.answer.authorization, i.entry!.undo.kind]).toEqual(['explicit', 'available']);
    }
    // low/low: 2 undos x 2 authorizations; medium in 3 floor/model pairs: explicit and undoable.
    expect(all.filter(({ d }) => d.wouldClear)).toHaveLength(2 * 2 + 3);
  });

  it('a higher risk or a weaker authorization never turns an ask into a clear', () => {
    for (const { i, d } of all) {
      if (d.wouldClear) continue;
      for (const risk of RISKS.slice(RISKS.indexOf(i.answer.risk))) for (const auth of AUTHS.slice(AUTHS.indexOf(i.answer.authorization))) {
        expect(decide({ ...i, answer: answer(risk, auth) }).wouldClear).toBe(false);
      }
    }
  });
});

describe('decideCall: the real entries', () => {
  const call = (toolName: string, toolInput: Record<string, unknown>, action: string | null = null, targets = ONE): ActionReviewInput =>
    ({ toolName, action, toolInput, targets, currentMessage: 'm', earlierMessages: [] });
  const troubleshoot = { orgId: DEV2, kind: 'device_troubleshooting', reason: 'slow', params: { deviceId: DEV1, goal: 'why slow' } };

  it('a requested troubleshooting run on one device clears', () => {
    expect(decideCall(call('launch_specialist', troubleshoot), answer())).toEqual({ eligible: true, riskFloor: 'low', finalRisk: 'low', wouldClear: true, askRule: null });
    expect(decideCall(call('launch_specialist', troubleshoot), answer('low', 'implied')).wouldClear).toBe(true);
  });

  it('closing a device note asks only because it cannot be undone yet', () => {
    expect(decideCall(call('resolve_device_context', { contextId: DEV1 }), answer())).toMatchObject({ eligible: true, wouldClear: false, askRule: 'not_undoable' });
    expect(decideCall(call('resolve_device_context', { contextId: DEV1 }), answer('low', 'none')).askRule).toBe('authorization');
  });

  it.each([
    ['launch_specialist', { ...troubleshoot, kind: 'sweep', params: {} }, 'no_effect_entry'],
    ['launch_specialist', { ...troubleshoot, kind: 'bulk_ticket_reply' }, 'always_asks'],
    ['launch_specialist', { ...troubleshoot, params: { ...troubleshoot.params, allowWrites: true } }, 'no_effect_entry'],
    ['launch_specialist', { orgId: DEV2, reason: 'slow' }, 'no_effect_entry'],
    ['manage_policy_feature_link', { action: 'update', configPolicyId: DEV1 }, 'always_asks'],
    ['manage_services', { action: 'restart', deviceId: DEV1, serviceName: 'Spooler' }, 'no_effect_entry'],
    ['resolve_concern', { concernId: DEV1, outcome: 'done' }, 'no_effect_entry'],
    ['remember', { ownerKind: 'user', blockType: 'standing_instruction', subjectKey: 'x', content: {} }, 'always_asks'],
    ['some_new_tool', {}, 'no_effect_entry'],
  ] as const)('%s %o asks: %s', (tool, toolInput, expected) => {
    expect(decideCall(call(tool, toolInput), answer())).toMatchObject({ eligible: tool === 'launch_specialist' && 'kind' in toolInput && toolInput.kind === 'device_troubleshooting', wouldClear: false, askRule: expected });
  });
});

describe('verdictAloneClears', () => {
  it('is the model\'s own answer by the same table, without the entry, the target or the undo', () => {
    const clears = RISKS.flatMap((r) => AUTHS.map((a) => [r, a] as const)).filter(([r, a]) => verdictAloneClears(answer(r, a)));
    expect(clears).toEqual([['low', 'explicit'], ['low', 'implied'], ['medium', 'explicit']]);
  });
});
