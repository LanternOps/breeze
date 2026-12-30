/**
 * What a person who approves the assistant's group save reads about a rule on
 * a device fact (#15690): the refusal of the save, in the words of the save.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_KEYS, DEVICE_FACTS, deviceFactField } from '@breeze/shared';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';

vi.mock('../db', () => ({ db: {} }));
const state = vi.hoisted(() => ({ open: false, ready: true }));
// No family's own compiler: it reads the value, which is no part of this refusal.
vi.mock('./deviceFacts', () => ({ deviceFactCompiler: () => undefined, deviceFactRead: () => undefined }));
vi.mock('./deviceFacts/ready', async () => {
  const { deviceFactField: field } = await import('@breeze/shared');
  return { readyDeviceFactField: (key: string) => (state.ready ? field(key) : undefined) };
});
vi.mock('./deviceFacts/open', () => ({ get DEVICE_FACTS_GROUP_USE() { return state.open; }, DEVICE_FACTS_WIDE_LIMITS: false }));

import { describeGroupRule, describeGroupSaveImpact } from './deviceGroupRuleText';
import { validateFilter } from './filterEngine';

const and = (...conditions: Array<FilterCondition | FilterConditionGroup>): FilterConditionGroup => ({ operator: 'AND', conditions });
const cond = (field: string, operator: string, value?: unknown) => ({ field, operator, value }) as FilterCondition;
const FIREWALL_OFF = cond('securityStatus.firewallEnabled', 'equals', false);
const OS = cond('osType', 'equals', 'windows');
const NOT_YET = "Groups cannot use 'Firewall' yet. Remove it to save this filter.";
const WEEK = { amount: 7, unit: 'days' };

const refusalOf = (rule: FilterConditionGroup) => describeGroupRule(rule).refusal;
/** What the save's own check answers first. */
const saveAnswer = (rule: FilterConditionGroup) => validateFilter(rule).errors[0] ?? null;

afterEach(() => {
  state.open = false;
  state.ready = true;
  DEVICE_FACTS.security.groupUse = true;
});

describe('the refusal of a rule on a device fact, before an approval is filed', () => {
  it('says that groups cannot use a ready fact while groups are closed, at any depth', () => {
    for (const rule of [and(FIREWALL_OFF), and(OS, { operator: 'OR', conditions: [OS, and(FIREWALL_OFF)] })]) {
      expect(refusalOf(rule)).toBe(NOT_YET);
      expect(saveAnswer(rule)).toBe(NOT_YET);
    }
    expect(refusalOf(and(OS))).toBeNull();
  });

  it('is in the text a person approves, for a create and for an update', () => {
    const clause = `(the save refuses this rule: ${NOT_YET})`;
    expect(describeGroupSaveImpact('create', { name: 'G', type: 'dynamic', filterConditions: and(FIREWALL_OFF) })).toContain(clause);
    expect(describeGroupSaveImpact('update', { groupId: 'g', filterConditions: and(FIREWALL_OFF) })).toContain(clause);
    state.open = true;
    expect(describeGroupSaveImpact('create', { name: 'G', type: 'dynamic', filterConditions: and(FIREWALL_OFF) })).not.toContain('refuses');
  });

  it('says so for a family that is for lists alone, with groups open too', () => {
    state.open = true;
    DEVICE_FACTS.security.groupUse = false;
    expect(refusalOf(and(FIREWALL_OFF))).toBe(NOT_YET);
    expect(refusalOf(and(cond('onedrive.signedIn', 'equals', true)))).toBeNull();
  });

  it('names an operator that groups do not take', () => {
    state.open = true;
    const before = and(cond('onedrive.lastReportedAt', 'before', '2026-01-01'));
    expect(refusalOf(before)).toBe('Operator before not valid for field onedrive.lastReportedAt');
    expect(refusalOf(and(cond('onedrive.lastReportedAt', 'withinLast', WEEK)))).toBeNull();
    // One the fact does not have at all is named once, by the definition check.
    expect(validateFilter(and(cond('securityStatus.firewallEnabled', 'contains', 'x'))).errors).toHaveLength(1);
  });

  it('refuses nothing once groups are open', () => {
    state.open = true;
    expect(refusalOf(and(FIREWALL_OFF, OS))).toBeNull();
  });

  it('an unready fact stays an unknown field', () => {
    state.ready = false;
    expect(refusalOf(and(FIREWALL_OFF))).toBe('Unknown field: securityStatus.firewallEnabled');
  });

  it('gives the answer of the save for every fact and operator, closed and open', () => {
    const differing: string[] = [];
    for (const open of [false, true]) {
      state.open = open;
      for (const key of DEVICE_FACT_KEYS) {
        for (const operator of [...deviceFactField(key)!.operators, 'matches']) {
          const rule = and(cond(key, operator, operator.toLowerCase().includes('withinlast') ? WEEK : 'x'));
          if (refusalOf(rule) !== saveAnswer(rule)) differing.push(`${open ? 'open' : 'closed'} ${key} ${operator}`);
        }
      }
    }
    expect(differing).toEqual([]);
  });
});
