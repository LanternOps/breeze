import { describe, expect, it } from 'vitest';
import type { PeripheralExceptionRule, PeripheralPolicyAction } from '../db/schema';
import {
  PERIPHERAL_ACTION_STRICTNESS,
  peripheralRuleAtLeastAsStrict,
  restrictOnlyPeripheralWinners,
  type PeripheralRuleForStrictness,
} from './peripheralStrictness';

const ACTIONS: PeripheralPolicyAction[] = ['block', 'read_only', 'alert', 'allow'];
const rule = (action: PeripheralPolicyAction, exceptions: PeripheralExceptionRule[] = []): PeripheralRuleForStrictness => ({ action, exceptions });
const usb = (fields: Partial<PeripheralExceptionRule> = {}): PeripheralExceptionRule => ({ vendor: '0781', allow: true, ...fields });

describe('the action order', () => {
  it('is block, read_only, alert, allow, strictest first', () => {
    expect([...ACTIONS].sort((a, b) => PERIPHERAL_ACTION_STRICTNESS[b] - PERIPHERAL_ACTION_STRICTNESS[a])).toEqual(ACTIONS);
  });
});

describe('peripheralRuleAtLeastAsStrict: every pair of actions, no exceptions', () => {
  // Expected from the order alone: a candidate is at least as strict when its action sits at or before the broader one's.
  const cases = ACTIONS.flatMap((candidate, ci) => ACTIONS.map((broader, bi) => [candidate, broader, ci <= bi] as const));
  it.each(cases)('%s against %s: %s', (candidate, broader, expected) => {
    expect(peripheralRuleAtLeastAsStrict(rule(candidate), rule(broader))).toBe(expected);
  });

  it.each(ACTIONS)('%s against no rule: at least as strict', (candidate) => {
    expect(peripheralRuleAtLeastAsStrict(rule(candidate), null)).toBe(true);
  });
  it.each(ACTIONS)('no rule against %s: only when that rule allows', (broader) => {
    expect(peripheralRuleAtLeastAsStrict(null, rule(broader))).toBe(broader === 'allow');
  });
  it('no rule against no rule', () => {
    expect(peripheralRuleAtLeastAsStrict(null, null)).toBe(true);
  });
});

describe('peripheralRuleAtLeastAsStrict: allow exceptions', () => {
  it('an exception the broader rule does not have makes a block looser for that peripheral', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('block'))).toBe(false);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('read_only'))).toBe(false);
    expect(peripheralRuleAtLeastAsStrict(rule('read_only', [usb()]), rule('alert'))).toBe(false);
    // An excepted peripheral is allowed without a report; alert reports it.
    expect(peripheralRuleAtLeastAsStrict(rule('alert', [usb()]), rule('alert'))).toBe(false);
  });

  it('against a broader allow, exceptions cannot be looser', () => {
    for (const action of ACTIONS) {
      expect(peripheralRuleAtLeastAsStrict(rule(action, [usb()]), rule('allow'))).toBe(true);
      expect(peripheralRuleAtLeastAsStrict(rule(action, [usb()]), rule('allow', [usb({ vendor: 'other' })]))).toBe(true);
    }
  });

  it('the same exception on both rules is covered', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('block', [usb()]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('read_only', [usb()]))).toBe(true);
  });

  it('a broader exception covers a narrower one, never the reverse', () => {
    const narrow = usb({ product: '5581', serialNumber: 'S1' });
    expect(peripheralRuleAtLeastAsStrict(rule('block', [narrow]), rule('block', [usb()]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('block', [narrow]))).toBe(false);
  });

  it('matches ASCII values case-insensitively, as the agent does', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb({ vendor: 'SanDisk' })]), rule('block', [usb({ vendor: 'sandisk' })]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb({ vendor: 'SanDisk' })]), rule('block', [usb({ vendor: 'other' })]))).toBe(false);
  });

  it('ignores the candidate\'s exceptions the agent ignores: not allowing, or matching on nothing', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb({ allow: false })]), rule('block'))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [{ allow: true }]), rule('block'))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [{ allow: true, vendor: '' }]), rule('block'))).toBe(true);
  });

  it('a broader exception the agent ignores covers nothing', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('block', [usb({ allow: false })]))).toBe(false);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('block', [{ allow: true }]))).toBe(false);
  });

  it('a stricter action with a covered exception is at least as strict; with an uncovered one it is not', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('read_only', [usb()]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb(), usb({ vendor: '090c' })]), rule('read_only', [usb()]))).toBe(false);
  });

  it('a broader rule\'s own exceptions never make the candidate looser', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block'), rule('block', [usb()]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('read_only'), rule('block', [usb()]))).toBe(false);
  });
});

describe('peripheralRuleAtLeastAsStrict: exception expiry', () => {
  const at = (iso: string) => usb({ expiresAt: iso });
  it('covered when the broader exception lasts at least as long', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2027-01-01T00:00:00Z')]), rule('block', [usb()]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2027-01-01T00:00:00Z')]), rule('block', [at('2027-01-01T00:00:00Z')]))).toBe(true);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2027-01-01T00:00:00Z')]), rule('block', [at('2027-06-01T00:00:00+02:00')]))).toBe(true);
  });
  it('not covered when the broader exception expires first', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2027-06-01T00:00:00Z')]), rule('block', [at('2027-01-01T00:00:00Z')]))).toBe(false);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [usb()]), rule('block', [at('2099-01-01T00:00:00Z')]))).toBe(false);
  });
  it('an expiry the agent would not read never expires on the candidate', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2027-01-01')]), rule('block', [at('2099-01-01T00:00:00Z')]))).toBe(false);
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2027-01-01')]), rule('block', [usb()]))).toBe(true);
  });
  it('an out-of-range date or time the agent would reject counts as never expiring on the candidate', () => {
    for (const odd of ['2027-01-01T24:00:00Z', '2027-01-01T23:59:60Z', '2027-02-30T00:00:00Z', '2027-13-01T00:00:00Z']) {
      expect(peripheralRuleAtLeastAsStrict(rule('block', [at(odd)]), rule('block', [at('2099-01-01T00:00:00Z')])), odd).toBe(false);
      expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2020-01-01T00:00:00Z')]), rule('block', [at(odd)])), odd).toBe(false);
    }
  });
  it('an expiry this check cannot read on the broader exception covers nothing that might outlast it', () => {
    expect(peripheralRuleAtLeastAsStrict(rule('block', [at('2020-01-01T00:00:00Z')]), rule('block', [at('not a date')]))).toBe(false);
  });
});

describe('restrictOnlyPeripheralWinners', () => {
  type W = { policyId: string; effectiveClass: string; action: PeripheralPolicyAction; exceptions: PeripheralExceptionRule[] };
  const w = (policyId: string, effectiveClass: string, action: PeripheralPolicyAction, exceptions: PeripheralExceptionRule[] = []): W =>
    ({ policyId, effectiveClass, action, exceptions });

  it('takes the group\'s winner where it is at least as strict, the other winner elsewhere, per class', () => {
    const withGroups = [w('g-storage', 'storage', 'block'), w('g-bt', 'bluetooth', 'allow'), w('g-tb', 'thunderbolt', 'block', [usb()])];
    const withoutGroups = [w('s-storage', 'storage', 'allow'), w('s-bt', 'bluetooth', 'block'), w('s-tb', 'thunderbolt', 'block')];
    expect(restrictOnlyPeripheralWinners(withGroups, withoutGroups).map((x) => x.policyId)).toEqual(['s-bt', 'g-storage', 's-tb']);
  });

  it('a class only the groups reach takes the group\'s winner; a class only the others reach keeps theirs', () => {
    expect(restrictOnlyPeripheralWinners([w('g', 'storage', 'allow')], []).map((x) => x.policyId)).toEqual(['g']);
    expect(restrictOnlyPeripheralWinners([], [w('s', 'storage', 'allow')]).map((x) => x.policyId)).toEqual(['s']);
    expect(restrictOnlyPeripheralWinners([], [w('s', 'storage', 'block')]).map((x) => x.policyId)).toEqual(['s']);
  });

  it('an equally strict tie goes to the group\'s winner', () => {
    expect(restrictOnlyPeripheralWinners([w('g', 'storage', 'block')], [w('s', 'storage', 'block')]).map((x) => x.policyId)).toEqual(['g']);
  });

  it('is never looser than the winners without the groups, for every pair of actions per class', () => {
    for (const a of ACTIONS) {
      for (const b of ACTIONS) {
        const [out] = restrictOnlyPeripheralWinners([w('g', 'storage', a)], [w('s', 'storage', b)]);
        expect(PERIPHERAL_ACTION_STRICTNESS[out!.action]).toBeGreaterThanOrEqual(PERIPHERAL_ACTION_STRICTNESS[b]);
        expect(out!.policyId).toBe(PERIPHERAL_ACTION_STRICTNESS[a] >= PERIPHERAL_ACTION_STRICTNESS[b] ? 'g' : 's');
      }
    }
  });
});
