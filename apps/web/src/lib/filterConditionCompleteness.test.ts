import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { POLARITY_FIELDS, conditionIsComplete, firstIncompleteRuleEntry, withoutIncompleteConditions } from './filterConditionCompleteness';

const field = (key: string, type: FilterFieldDefinition['type']): FilterFieldDefinition =>
  ({ key, label: key, category: 'core', type, operators: [] }) as FilterFieldDefinition;
const text = field('hostname', 'string');
const num = field('uptimeSeconds', 'number');
const bool = field('isHeadless', 'boolean');
const date = field('warrantyEnd', 'date');
const when = field('lastSeenAt', 'datetime');
const list = field('tags', 'array');
const c = (f: string, operator: FilterCondition['operator'], value: unknown): FilterCondition =>
  ({ field: f, operator, value }) as FilterCondition;

describe('conditionIsComplete with the field definition (saving a rule, #14356)', () => {
  it.each<[string, FilterCondition, FilterFieldDefinition, boolean]>([
    ['a no-value operator', c('hostname', 'isNull', ''), text, true],
    ['an empty-list operator', c('tags', 'isEmpty', ''), list, true],
    ['text', c('hostname', 'contains', 'web'), text, true],
    ['blank text', c('hostname', 'contains', ''), text, false],
    ['text of spaces', c('hostname', 'contains', '  '), text, false],
    ['a list with an item', c('tags', 'hasAny', ['a']), list, true],
    ['an empty list', c('tags', 'hasAny', []), list, false],
    ['0', c('uptimeSeconds', 'equals', 0), num, true],
    ['a numeric string', c('uptimeSeconds', 'equals', '42'), num, true],
    ['NaN', c('uptimeSeconds', 'equals', Number.NaN), num, false],
    ['a blank number', c('uptimeSeconds', 'equals', ''), num, false],
    ['text in a number field', c('uptimeSeconds', 'equals', 'abc'), num, false],
    ['false', c('isHeadless', 'equals', false), bool, true],
    ['true', c('isHeadless', 'equals', true), bool, true],
    ['yes/no text yes, as the quick chips store it', c('isHeadless', 'equals', 'yes'), bool, true],
    ['yes/no text no', c('isHeadless', 'equals', 'no'), bool, true],
    ['yes/no text true', c('isHeadless', 'notEquals', 'true'), bool, true],
    ['yes/no text false', c('isHeadless', 'equals', 'false'), bool, true],
    ['other text on a yes/no field', c('isHeadless', 'equals', 'maybe'), bool, false],
    ['yes/no text in another case', c('isHeadless', 'equals', 'Yes'), bool, false],
    ['a blank yes/no', c('isHeadless', 'equals', ''), bool, false],
    ['a readable date', c('warrantyEnd', 'before', '2026-01-31'), date, true],
    ['a readable date-time', c('lastSeenAt', 'after', '2026-01-31T10:00:00.000Z'), when, true],
    ['a Date', c('lastSeenAt', 'after', new Date('2026-01-31T10:00:00Z')), when, true],
    ['an invalid Date', c('lastSeenAt', 'after', new Date('nope')), when, false],
    ['an unreadable date-time', c('lastSeenAt', 'after', 'yesterday-ish'), when, false],
    ['a day that does not exist', c('warrantyEnd', 'before', '2026-02-30'), date, false],
    ['a date-time on a day that does not exist', c('lastSeenAt', 'after', '2026-02-30T10:00'), when, false],
    ['a cleared date', c('warrantyEnd', 'before', ''), date, false],
    ['a range with both ends', c('lastSeenAt', 'between', { from: '2026-01-01', to: '2026-02-01' }), when, true],
    ['a range with a blank end', c('lastSeenAt', 'between', { from: '2026-01-01', to: '' }), when, false],
    ['a range with an end missing', c('lastSeenAt', 'between', { from: '2026-01-01' }), when, false],
    ['a picked range of Dates', c('lastSeenAt', 'between', { from: new Date('2026-01-01'), to: new Date('2026-02-01') }), when, true],
    ['a picked range with a cleared end', c('lastSeenAt', 'between', { from: new Date('2026-01-01'), to: new Date('') }), when, false],
    ['a number range', c('uptimeSeconds', 'between', { from: 0, to: 10 }), num, true],
    ['a duration', c('lastSeenAt', 'withinLast', { amount: 7, unit: 'days' }), when, true],
    ['a duration with no unit', c('lastSeenAt', 'notWithinLast', { amount: 7, unit: '' }), when, false],
    ['a duration with no amount', c('lastSeenAt', 'withinLast', { unit: 'days' }), when, false],
    ['a software condition with a name', c('software.version', 'atLeast', { name: 'Chrome', version: '' }), field('software.version', 'string'), true],
    ['a software condition with no name', c('software.version', 'atLeast', { name: ' ', version: '1' }), field('software.version', 'string'), false],
  ])('%s → %s', (_case, condition, def, expected) => {
    expect(conditionIsComplete(condition, def)).toBe(expected);
  });
});

describe('a list with a blank item, read as the server reads it (filterEngine.ts)', () => {
  it.each<[FilterCondition, boolean]>([
    // Nothing but blanks is no value, whatever the operator.
    [c('hostname', 'contains', ['']), false],
    [c('hostname', 'notIn', ['  ']), false],
    [c('hostname', 'in', ['', ' ']), false],
    [c('tags', 'hasAll', ['']), false],
    [c('groupId', 'in', ['']), false],
    // A text operator reads the list as one text ("web,"): excluding that excludes less than "web".
    [c('hostname', 'notContains', ['web', '']), false],
    [c('software.installed', 'notContains', ['Chrome', '']), false],
    [c('software.notInstalled', 'contains', ['Chrome', '']), false],
    [c('software.notInstalled', 'equals', ['Chrome', '']), false],
    // "Not all of them": no device has a program without a name, so every device would match.
    [c('software.notInstalled', 'hasAll', ['Chrome', '']), false],
    // A yes/no field reads any list of several as yes: right for "yes", the opposite of "no".
    [c('patches.pending', 'equals', ['no', '']), false],
    [c('alerts.critical', 'in', [false, '']), false],
    [c('patches.pending', 'equals', ['yes', '']), true],
    // "Any of these": the blank one adds every row whose value is empty.
    [c('hostname', 'in', ['web', '']), false],
    [c('tags', 'hasAny', ['a', ' ']), false],
    [c('software.installed', 'hasAny', ['Chrome', '']), false],
    [c('patches.pending', 'in', ['yes', '']), true],
    // The other items keep their meaning: the blank one narrows or is dropped.
    [c('groupId', 'in', ['g', '']), true],
    [c('software.notInstalled', 'in', ['Chrome', '']), true],
    [c('hostname', 'contains', ['web', '']), true],
    [c('hostname', 'startsWith', ['web', '']), true],
    [c('hostname', 'notIn', ['web', '']), true],
    [c('tags', 'hasAll', ['a', '']), true],
    [c('groupId', 'notIn', ['g', '']), true],
    [c('software.installed', 'hasAll', ['Chrome', '']), true],
    [c('software.notInstalled', 'hasAny', ['Chrome', '']), true],
    [c('hostname', 'notContains', ['web']), true],
    [c('uptimeSeconds', 'in', [0]), true],
  ])('%j → %s', (condition, expected) => {
    expect(conditionIsComplete(condition)).toBe(expected);
    expect(conditionIsComplete(condition, text)).toBe(expected);
  });
});

it('knows the yes/no fields the server reads by polarity', () => {
  const api = readFileSync(resolve(process.cwd(), '../api/src/services/deviceListQuery/filter.ts'), 'utf8');
  const names = /const POLARITY_FIELDS = new Set\(\[([^\]]*)\]\)/.exec(api)![1]!.match(/[\w.]+/g)!;
  expect([...POLARITY_FIELDS].sort()).toEqual([...names].sort());
});

describe('conditionIsComplete without a field definition (the device list query)', () => {
  it('reads the value shape only, as the list always has (#14308)', () => {
    expect(conditionIsComplete(c('hostname', 'contains', ''))).toBe(false);
    expect(conditionIsComplete(c('uptimeSeconds', 'equals', 0))).toBe(true);
    expect(conditionIsComplete(c('isHeadless', 'equals', false))).toBe(true);
    expect(conditionIsComplete(c('tags', 'hasAny', []))).toBe(false);
    expect(conditionIsComplete(c('lastSeenAt', 'between', { from: '2026-01-01', to: ' ' }))).toBe(false);
    // Shapes the typed check refuses stay in the list's query, as before.
    expect(conditionIsComplete(c('uptimeSeconds', 'equals', 'abc'))).toBe(true);
    expect(conditionIsComplete(c('lastSeenAt', 'withinLast', { unit: 'days' }))).toBe(true);
    expect(conditionIsComplete(c('lastSeenAt', 'after', new Date('nope')))).toBe(true);
  });

  it('withoutIncompleteConditions drops only what the list dropped before', () => {
    const rule: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        c('hostname', 'contains', 'web'),
        c('hostname', 'contains', ''),
        { operator: 'OR', conditions: [c('tags', 'hasAny', [])] },
        c('uptimeSeconds', 'equals', 'abc'),
      ],
    };
    expect(withoutIncompleteConditions(rule)).toEqual({
      operator: 'AND',
      conditions: [c('hostname', 'contains', 'web'), c('uptimeSeconds', 'equals', 'abc')],
    });
  });
});

describe('firstIncompleteRuleEntry', () => {
  const fields = [text, num, list];

  it('is null for a complete rule, nested groups included', () => {
    expect(firstIncompleteRuleEntry({ operator: 'AND', conditions: [
      c('hostname', 'isNull', ''),
      { operator: 'OR', conditions: [c('uptimeSeconds', 'equals', 0)] },
    ] }, fields)).toBeNull();
  });

  it('returns the first incomplete condition depth-first with its field', () => {
    const entry = firstIncompleteRuleEntry({ operator: 'AND', conditions: [
      c('hostname', 'contains', 'web'),
      { operator: 'OR', conditions: [c('uptimeSeconds', 'equals', '')] },
      c('hostname', 'contains', ''),
    ] }, fields);
    expect(entry).toEqual({ kind: 'condition', condition: c('uptimeSeconds', 'equals', ''), field: num });
  });

  it('reports a nested group with nothing in it', () => {
    expect(firstIncompleteRuleEntry({ operator: 'AND', conditions: [
      c('hostname', 'contains', 'web'),
      { operator: 'OR', conditions: [] },
    ] }, fields)).toEqual({ kind: 'emptyGroup' });
  });

  it('checks the shape of a condition whose field is not in the catalog', () => {
    expect(firstIncompleteRuleEntry({ operator: 'AND', conditions: [c('custom.unknown', 'equals', '')] }, fields))
      .toEqual({ kind: 'condition', condition: c('custom.unknown', 'equals', ''), field: undefined });
  });
});
