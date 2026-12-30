/**
 * The one check for a rule a request carries (#14387): the rule is checked as
 * sent, in full, and the form returned to store or evaluate reads the same,
 * each value in the kind its column reads.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_KEYS, DEVICE_FACTS, deviceFactField } from '@breeze/shared';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';
vi.mock('../db', () => ({ db: {} }));
const { facts } = vi.hoisted(() => ({ facts: { groupUse: false } as { groupUse: boolean; registry?: import('./deviceFactTestFamily').DeviceFactTestRegistry } }));
vi.mock('./deviceFacts', () => ({
  deviceFactCompiler: (key: string) => facts.registry?.deviceFactCompiler(key),
  deviceFactRead: (family: 'security') => facts.registry?.deviceFactRead(family),
}));
vi.mock('./deviceFacts/ready', async () => ({ readyDeviceFactField: (await import('@breeze/shared')).deviceFactField }));
vi.mock('./deviceFacts/open', () => ({ get DEVICE_FACTS_GROUP_USE() { return facts.groupUse; }, DEVICE_FACTS_WIDE_LIMITS: false }));
import { checkedTargetConfig, checkRequestCondition, checkRequestTargetFilter, checkRequestRule, InvalidTargetFilterError } from './requestRule';
import { deviceFactTestRegistry } from './deviceFactTestFamily';
import { DEVICE_LIST_PROJECTIONS } from './deviceListQuery/projections';
import { buildGroupSQL, FilterValueError, validateFilter } from './filterEngine';

facts.registry = deviceFactTestRegistry();
facts.registry.use(DEVICE_LIST_PROJECTIONS);

const and = (...conditions: FilterCondition[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const cond = (field: string, operator: FilterCondition['operator'], value: unknown) =>
  ({ field, operator, value }) as FilterCondition;
const stores = (rule: FilterConditionGroup) => {
  const checked = checkRequestRule(rule);
  if (!checked.ok) throw new Error(`refused: ${checked.errors.join('; ')}`);
  return checked.filter;
};
const refusal = (rule: FilterConditionGroup) => {
  const checked = checkRequestRule(rule);
  if (checked.ok) throw new Error(`accepted as ${JSON.stringify(checked.filter)}`);
  return checked.errors.join(' ');
};

describe('a number column keeps numbers', () => {
  it('stores a numeric range sent as text as numbers, never as dates', () => {
    expect(stores(and(cond('uptimeSeconds', 'between', { from: '10', to: '90' }))))
      .toEqual(and(cond('uptimeSeconds', 'between', { from: 10, to: 90 })));
  });

  it.each([
    ['uptimeSeconds', 'greaterThan', '1_000', 1000],
    ['hardware.cpuCores', 'equals', '0x1F', 31],
    ['hardware.cpuCores', 'equals', ' -0b101 ', -5],
    ['metrics.cpuPercent', 'lessThan', '12.5', 12.5],
    ['metrics.cpuPercent', 'lessThan', '.5e1', 5],
    ['daysSinceLastSeen', 'greaterThan', '+7', 7],
  ])('stores %s %s %j as the number %d', (field, operator, value, number) => {
    expect(stores(and(cond(field, operator as FilterCondition['operator'], value)))).toEqual(and(cond(field, operator as FilterCondition['operator'], number)));
  });

  it('keeps numbers sent as numbers', () => {
    expect(stores(and(cond('uptimeSeconds', 'between', { from: 10, to: 90 })))).toEqual(and(cond('uptimeSeconds', 'between', { from: 10, to: 90 })));
  });

  it.each(['NaN', 'Infinity', '-infinity', '1e400'])('refuses %j, which no JSON number holds, naming the field', (value) => {
    expect(refusal(and(cond('metrics.cpuPercent', 'greaterThan', value)))).toContain('metrics.cpuPercent');
  });

  // Decision (#14387): only whole-number columns are exact. A whole number
  // that no JSON number holds is refused; a non-whole number column (a real or
  // double column) takes the nearest double, as Postgres compares it.
  it.each(['12345678901234567891', '9007199254740993'])('refuses the whole number %j, which no JSON number holds exactly', (value) => {
    expect(refusal(and(cond('uptimeSeconds', 'greaterThan', value)))).toContain('uptimeSeconds');
  });

  it.each([
    ['0.30000000000000001', 0.3],
    ['12345678901234567891', 12345678901234567000],
  ])('stores %j on a non-whole number column as the nearest double %d', (value, number) => {
    expect(stores(and(cond('metrics.cpuPercent', 'greaterThan', value)))).toEqual(and(cond('metrics.cpuPercent', 'greaterThan', number)));
  });

  it('refuses a date on a number column, before any value is read as a date', () => {
    expect(refusal(and(cond('uptimeSeconds', 'between', { from: '2026-01-01', to: '2026-02-01' })))).toContain('uptimeSeconds');
  });
});

describe('a date column keeps dates', () => {
  it('stores date texts as sent', () => {
    const rule = and(cond('lastSeenAt', 'between', { from: '2026-03-02', to: '2026-04-01T00:00:00.000Z' }), cond('enrolledAt', 'before', '2026-01-01 10:00 America/New_York'));
    expect(stores(rule)).toEqual(rule);
  });

  it('refuses an impossible date, as sent, naming the value', () => {
    const message = refusal(and(cond('lastSeenAt', 'between', { from: '2026-02-30', to: '2026-04-01T00:00:00.000Z' })));
    expect(message).toContain('lastSeenAt');
    expect(message).toContain('2026-02-30');
  });

  it('stores a Date as its ISO text', () => {
    expect(stores(and(cond('lastSeenAt', 'after', new Date('2026-03-02T00:00:00.000Z')))))
      .toEqual(and(cond('lastSeenAt', 'after', '2026-03-02T00:00:00.000Z')));
  });

  it('refuses a number on a date column', () => {
    expect(refusal(and(cond('lastSeenAt', 'between', { from: 10, to: 90 })))).toContain('lastSeenAt');
  });
});

describe('every other value is stored as sent', () => {
  it('keeps ids, yes/no words, text and nested groups', () => {
    const rule: FilterConditionGroup = { operator: 'OR', conditions: [
      cond('siteId', 'equals', '0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f'),
      cond('isHeadless', 'equals', 'yes'),
      { operator: 'AND', conditions: [cond('hostname', 'contains', '10'), cond('status', 'equals', 'online')] },
    ] };
    expect(stores(rule)).toEqual(rule);
  });
});

describe('a rule sent back unchanged against the stored rule', () => {
  const legacy = and(cond('metrics.cpuPercent', 'greaterThan', 'NaN'), cond('siteId', 'equals', ''));

  it('is read as it was accepted and returned as sent, not rewritten', () => {
    expect(checkRequestRule(structuredClone(legacy), { stored: legacy })).toEqual({ ok: true, filter: legacy, unchanged: true });
  });

  it('a changed rule against it is checked in full', () => {
    const changed = and(cond('metrics.cpuPercent', 'greaterThan', 'NaN'));
    expect(checkRequestRule(changed, { stored: legacy }).ok).toBe(false);
  });

  it('a different text that a date parser reads as the stored day is a change, refused', () => {
    const stored = and(cond('lastSeenAt', 'between', { from: '2026-03-02', to: '2026-04-01' }));
    const sent = and(cond('lastSeenAt', 'between', { from: '2026-02-30', to: '2026-04-01' }));
    expect(checkRequestRule(sent, { stored }).ok).toBe(false);
  });
});

describe('an inline filter target (deployments, software deployments, automations)', () => {
  it('stores a filter target in the form the check returns', () => {
    expect(checkedTargetConfig({ type: 'filter', filter: and(cond('uptimeSeconds', 'between', { from: '10', to: '90' })) }))
      .toEqual({ type: 'filter', filter: and(cond('uptimeSeconds', 'between', { from: 10, to: 90 })) });
  });

  it('refuses a filter target the check refuses', () => {
    expect(() => checkedTargetConfig({ type: 'filter', filter: and(cond('lastSeenAt', 'before', '2026-02-30')) }))
      .toThrow(InvalidTargetFilterError);
  });

  it('leaves a target of another type, or with no filter, as sent', () => {
    const devices = { type: 'devices', deviceIds: ['0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f'], filter: { anything: true } };
    expect(checkedTargetConfig(devices)).toBe(devices);
    expect(checkedTargetConfig({ type: 'filter' })).toEqual({ type: 'filter' });
    expect(checkedTargetConfig(undefined)).toBeUndefined();
  });

  it('refuses a value that is not a group, and a node that is both a condition and a group', () => {
    expect(checkRequestTargetFilter({ field: 'hostname', operator: 'equals', value: 'x' }).ok).toBe(false);
    expect(checkRequestTargetFilter({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'x', conditions: [] }] }).ok).toBe(false);
  });
});

describe('a malformed inline target filter is a refusal, never a throw (#14387)', () => {
  let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
  for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
  it.each([
    ['a null condition', { operator: 'AND', conditions: [null] }],
    ['a field that is not text', { operator: 'AND', conditions: [{ field: 1, operator: 'equals', value: 'x' }] }],
    ['a primitive condition', { operator: 'AND', conditions: ['hostname'] }],
    ['a nested primitive', { operator: 'AND', conditions: [{ operator: 'OR', conditions: [7] }] }],
  ])('refuses %s', (_label, filter) => {
    expect(() => checkedTargetConfig({ type: 'filter', filter })).toThrow(InvalidTargetFilterError);
  });

  it('refuses a filter nested past the limit with FILTER_TOO_LARGE, before any recursive walk', () => {
    let error: unknown;
    try { checkedTargetConfig({ type: 'filter', filter: deep }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(InvalidTargetFilterError);
    expect((error as InvalidTargetFilterError).body).toMatchObject({ code: 'FILTER_TOO_LARGE' });
  });

  it('refuses null on an operator that takes a value', () => {
    expect(checkRequestRule(and(cond('lastSeenAt', 'equals', null))).ok).toBe(false);
    expect(() => checkedTargetConfig({ type: 'filter', filter: and(cond('lastSeenAt', 'equals', null)) })).toThrow(InvalidTargetFilterError);
  });

  it('reads null on an operator that takes no value', () => {
    expect(checkedTargetConfig({ type: 'filter', filter: and(cond('lastUser', 'isNull', null)) }))
      .toEqual({ type: 'filter', filter: and(cond('lastUser', 'isNull', null)) });
  });
});

describe('an inline target sent back unchanged against the stored target (#14387)', () => {
  // Stored before today's check: an empty site id, which the check refuses.
  const stored = { type: 'filter', filter: and(cond('osType', 'equals', 'windows'), cond('siteId', 'equals', '')) };

  it('is stored as sent, unchanged', () => {
    const sent = structuredClone(stored);
    expect(checkedTargetConfig(sent, { stored })).toBe(sent);
  });

  it('a changed filter gets the full check', () => {
    const changed = { type: 'filter', filter: and(cond('osType', 'equals', 'linux'), cond('siteId', 'equals', '')) };
    expect(() => checkedTargetConfig(changed, { stored })).toThrow(InvalidTargetFilterError);
  });

  it('a stored target of another type gives no allowance', () => {
    expect(() => checkedTargetConfig(structuredClone(stored), { stored: { type: 'devices', deviceIds: [] } })).toThrow(InvalidTargetFilterError);
  });
});

describe('a device fact in a rule (#15690)', () => {
  const FIREWALL = cond('securityStatus.firewallEnabled', 'equals', false);
  const OS = cond('osType', 'equals', 'windows');
  const REFUSED = "Groups cannot use 'Firewall' yet. Remove it to save this filter.";
  const errorsOf = (rule: FilterConditionGroup) => {
    const checked = checkRequestRule(rule);
    return checked.ok ? [] : checked.errors;
  };
  afterEach(() => {
    facts.groupUse = false;
    DEVICE_FACTS.security.groupUse = true;
  });

  it('refuses a fact in a new rule while groups are closed, at any depth', () => {
    const nested: FilterConditionGroup = { operator: 'OR', conditions: [OS, { operator: 'AND', conditions: [OS, { operator: 'OR', conditions: [FIREWALL] }] }] };
    expect(errorsOf(and(FIREWALL))).toEqual([REFUSED]);
    expect(errorsOf(nested)).toEqual([REFUSED]);
    for (const key of DEVICE_FACT_KEYS) {
      const field = deviceFactField(key)!;
      expect(errorsOf(and(OS, cond(key, field.operators[0]!, true))), key).toEqual([`Groups cannot use '${field.label}' yet. Remove it to save this filter.`]);
    }
    expect(errorsOf(and(OS))).toEqual([]);
    // As an inline target of a deployment or an automation too.
    expect(checkRequestTargetFilter(and(FIREWALL))).toEqual({ ok: false, errors: [REFUSED] });
    expect(() => checkedTargetConfig({ type: 'filter', filter: nested })).toThrow(REFUSED);
  });

  it('refuses a stored rule that goes into effect only now, as a new one', () => {
    // A static group's rule is stored unchecked and gets the full check when the group becomes dynamic.
    expect(validateFilter(and(FIREWALL))).toEqual({ valid: false, errors: [REFUSED] });
    expect(validateFilter(and(FIREWALL), { storedRule: true })).toEqual({ valid: true, errors: [] });
  });

  it('refuses a list-only family always', () => {
    facts.groupUse = true;
    expect(errorsOf(and(FIREWALL))).toEqual([]);
    DEVICE_FACTS.security.groupUse = false;
    expect(errorsOf(and(FIREWALL))).toEqual([REFUSED]);
    expect(errorsOf(and(cond('onedrive.signedIn', 'equals', true)))).toEqual([]);
  });

  it('keeps an unchanged stored rule, and refuses a changed one', () => {
    const stored = and(OS, FIREWALL);
    expect(checkRequestRule(structuredClone(stored), { stored })).toEqual({ ok: true, filter: stored, unchanged: true });
    const target = { type: 'filter', filter: stored };
    const sent = structuredClone(target);
    expect(checkedTargetConfig(sent, { stored: target })).toBe(sent);
    expect(checkRequestRule(and(FIREWALL), { stored })).toEqual({ ok: false, errors: [REFUSED] });
  });

  it("takes only a fact's group operators", () => {
    facts.groupUse = true;
    const last = (operator: FilterCondition['operator'], value: unknown) => errorsOf(and(cond('onedrive.lastReportedAt', operator, value)));
    expect(last('withinLast', { amount: 7, unit: 'days' })).toEqual([]);
    expect(last('notWithinLast', { amount: 7, unit: 'days' })).toEqual([]);
    for (const [operator, value] of [['before', '2026-12-01'], ['after', '2026-12-01'], ['isNull', null], ['isNotNull', null]] as const) {
      expect(last(operator, value), operator).toEqual([`Operator ${operator} not valid for field onedrive.lastReportedAt`]);
      expect(checkRequestCondition(cond('onedrive.lastReportedAt', operator, value)).ok, operator).toBe(true);
    }
    expect(errorsOf(and(cond('securityStatus.firewallEnabled', 'contains', 'x')))).toEqual(['Operator contains not valid for field securityStatus.firewallEnabled']);
  });

  const BAD_VALUES: Array<[string, FilterCondition['operator'], unknown]> = [
    ['securityStatus.firewallEnabled', 'equals', 'yes'],
    ['securityStatus.firewallEnabled', 'equals', 1],
    ['securityStatus.encryptionStatus', 'equals', 'encripted'],
    ['securityStatus.encryptionStatus', 'in', ['encrypted', 'nope']],
    ['securityStatus.encryptionStatus', 'in', []],
    ['securityStatus.threatsDetected', 'greaterThan', 1.5],
    ['securityStatus.threatsDetected', 'greaterThan', -1],
    ['securityStatus.threatsDetected', 'equals', '3'],
    ['securityStatus.threatsDetected', 'equals', 2 ** 31],
    ['securityStatus.encryptionMethod', 'equals', ''],
    ['securityStatus.encryptionMethod', 'equals', 'x'.repeat(101)],
    ['onedrive.lastReportedAt', 'withinLast', { amount: 0, unit: 'days' }],
    ['onedrive.lastReportedAt', 'withinLast', { amount: 7, unit: 'years' }],
    ['onedrive.lastReportedAt', 'withinLast', 7],
  ];

  it.each(BAD_VALUES)('refuses a value the fact cannot take: %s %s %j', (field, operator, value) => {
    facts.groupUse = true;
    const rule = and(cond(field, operator, value));
    const errors = errorsOf(rule);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(field);
    // The rule that is stored is one the engine compiles: here it would throw at every evaluation.
    expect(() => buildGroupSQL(rule)).toThrow(FilterValueError);
    // The list refuses the value too, whether groups are open or not.
    facts.groupUse = false;
    expect(checkRequestCondition(rule.conditions[0] as FilterCondition).ok).toBe(false);
    // Stored already: left to evaluation, as every other field.
    expect(checkRequestRule(structuredClone(rule), { stored: rule }).ok).toBe(true);
  });

  it('refuses an odd date on a list, and null where a value is taken', () => {
    for (const value of ['next week', '2026-13-45', '', 5]) expect(checkRequestCondition(cond('onedrive.lastReportedAt', 'before', value)).ok, String(value)).toBe(false);
    facts.groupUse = true;
    expect(errorsOf(and(cond('securityStatus.firewallEnabled', 'equals', null)))).toEqual(['securityStatus.firewallEnabled equals takes a value']);
    expect(errorsOf(and(cond('securityStatus.firewallEnabled', 'isNull', null)))).toEqual([]);
  });

  it('every rule it takes compiles, and is stored as sent', () => {
    facts.groupUse = true;
    const taken = and(FIREWALL, cond('securityStatus.threatsDetected', 'greaterThan', 0), cond('securityStatus.encryptionStatus', 'notIn', ['encrypted']),
      { operator: 'OR', conditions: [cond('onedrive.signedIn', 'notEquals', true), cond('onedrive.lastReportedAt', 'notWithinLast', { amount: 7, unit: 'days' })] } as never);
    expect(checkRequestRule(taken)).toEqual({ ok: true, filter: taken, unchanged: false });
    expect(() => buildGroupSQL(taken)).not.toThrow();
  });

  it('a list condition on a fact passes', () => {
    for (const condition of [FIREWALL, cond('securityStatus.threatsDetected', 'greaterThan', 0), cond('onedrive.lastReportedAt', 'before', '2026-12-01')]) {
      expect(checkRequestCondition(condition)).toEqual({ ok: true, condition });
    }
    DEVICE_FACTS.security.groupUse = false;
    expect(checkRequestCondition(FIREWALL).ok).toBe(true);
  });
});
