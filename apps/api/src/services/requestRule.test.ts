/**
 * The one check for a rule a request carries (#14387): the rule is checked as
 * sent, in full, and the form returned to store or evaluate reads the same,
 * each value in the kind its column reads.
 */
import { describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';
vi.mock('../db', () => ({ db: {} }));
import { checkedTargetConfig, checkRequestTargetFilter, checkRequestRule, InvalidTargetFilterError } from './requestRule';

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
