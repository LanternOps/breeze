import { describe, expect, it } from 'vitest';
import { REPORT_TYPES } from '../reportTypes';
import {
  MAX_REPORT_FILTER_AMOUNT, MAX_REPORT_FILTER_CONDITIONS, MAX_REPORT_FILTER_LIST_VALUES, MAX_REPORT_FILTER_TEXT,
  parseReportSelection,
} from './parse';
import { isReportSelectionType, type ReportSelectionType } from './types';

const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const or = (...conditions: unknown[]) => ({ operator: 'OR', conditions });
const cond = (field: string, operator: string, value?: unknown) =>
  (value === undefined ? { field, operator } : { field, operator, value });

/** The value as stored, or the refusal's paths. */
function value(type: ReportSelectionType, field: string, operator: string, v?: unknown): unknown {
  const result = parseReportSelection(type, { version: 1, filter: and(cond(field, operator, v)) });
  if (!result.ok) return { refused: result.issues.map((i) => i.path.join('.')) };
  return (result.selection.filter!.conditions[0] as { value: unknown }).value;
}
const REFUSED = { refused: ['filter.conditions.0.value'] };

function refusal(type: string, raw: unknown) {
  const result = parseReportSelection(type, raw);
  if (result.ok) throw new Error('expected a refusal');
  expect(result.issues.length).toBeGreaterThan(0);
  for (const issue of result.issues) expect(issue.message.trim()).not.toBe('');
  return result.issues;
}
const paths = (type: string, raw: unknown) => refusal(type, raw).map((i) => i.path.join('.'));

describe('parseReportSelection: the document', () => {
  const valid = { version: 1, columns: ['hostname'] };

  it('takes a filter, columns or both', () => {
    const filter = and(cond('hostname', 'contains', 'srv'));
    for (const raw of [valid, { version: 1, filter }, { version: 1, filter, columns: ['status', 'hostname'] }]) {
      expect(parseReportSelection('device_inventory', raw)).toEqual({ ok: true, selection: raw });
    }
  });

  it('refuses the key on every other report type', () => {
    for (const type of REPORT_TYPES) {
      const result = parseReportSelection(type, { version: 1, columns: ['noSuchColumn'] });
      // A type that takes the key goes on to read it; every other one stops at the key itself.
      expect(result.ok ? [] : result.issues.map((i) => i.path), type).toEqual([isReportSelectionType(type) ? ['columns', 0] : []]);
    }
    expect(paths('executive_summary', valid)).toEqual(['']);
    expect(paths('constructor', valid)).toEqual(['']);
  });

  it('refuses what is not an object', () => {
    for (const raw of [null, undefined, 'x', 1, [], [valid]]) expect(paths('compliance', raw)).toEqual(['']);
  });

  it('refuses an unknown key inside selection', () => {
    expect(paths('compliance', { ...valid, sort: 'hostname' })).toEqual(['sort']);
  });

  it('refuses another version', () => {
    for (const version of [undefined, 2, '1', null]) expect(paths('compliance', { ...valid, version })).toEqual(['version']);
  });

  it('refuses a selection that selects nothing', () => {
    expect(paths('compliance', { version: 1 })).toEqual(['']);
    expect(paths('compliance', { version: 1, filter: undefined, columns: undefined })).toEqual(['']);
    expect(paths('compliance', { version: 1, filter: null })).toEqual(['filter']);
    expect(paths('compliance', { version: 1, columns: null })).toEqual(['columns']);
  });
});

describe('parseReportSelection: the filter', () => {
  it('checks the size before it walks the filter', () => {
    let deep: unknown = cond('hostname', 'equals', 'a');
    for (let i = 0; i < 10_000; i += 1) deep = and(deep);
    expect(refusal('compliance', { version: 1, filter: deep })).toEqual([
      { path: ['filter'], message: expect.stringContaining('levels deep') },
    ]);
  });

  it('takes 50 conditions, nested ones counted, and refuses 51', () => {
    const many = (n: number) => ({ version: 1, filter: and(
      or(...Array.from({ length: n - 1 }, () => cond('hostname', 'equals', 'a'))), cond('hostname', 'equals', 'b'),
    ) });
    expect(MAX_REPORT_FILTER_CONDITIONS).toBe(50);
    expect(parseReportSelection('compliance', many(50)).ok).toBe(true);
    for (const n of [51, 501]) {
      expect(refusal('compliance', many(n))).toEqual([{ path: ['filter'], message: expect.stringContaining('at most 50 conditions') }]);
    }
  });

  it('refuses an empty filter', () => {
    expect(paths('compliance', { version: 1, filter: and() })).toEqual(['filter.conditions']);
  });

  it('refuses an empty nested group', () => {
    const filter = and(cond('hostname', 'equals', 'a'), or(cond('hostname', 'equals', 'b'), and()));
    expect(paths('compliance', { version: 1, filter })).toEqual(['filter.conditions.1.conditions.1.conditions']);
  });

  it('returns the path of the wrong condition', () => {
    const filter = and(cond('hostname', 'equals', 'a'), or(cond('hostname', 'equals', 'b'), cond('status', 'equals', 'nope')));
    expect(paths('compliance', { version: 1, filter })).toEqual(['filter.conditions.1.conditions.1.value']);
  });

  it('returns the path also when the shape is wrong', () => {
    const at = (bad: unknown) => paths('compliance', { version: 1, filter: and(cond('hostname', 'equals', 'a'), or(bad)) });
    expect(at(cond('hostname', 'sounds_like', 'a'))).toEqual(['filter.conditions.1.conditions.0.operator']);
    expect(at({ operator: 'equals', value: 'a' })).toEqual(['filter.conditions.1.conditions.0.field']);
    expect(at(cond('hostname', 'equals', { nested: true }))).toEqual(['filter.conditions.1.conditions.0.value']);
    expect(at('text')).toEqual(['filter.conditions.1.conditions.0']);
    expect(at({ operator: 'XOR', conditions: [cond('hostname', 'equals', 'a')] })).toEqual(['filter.conditions.1.conditions.0.operator']);
  });

  it('names every wrong condition', () => {
    const filter = or(cond('nope', 'equals', 'a'), cond('hostname', 'greaterThan', 1), cond('isCompliant', 'equals', 'yes'));
    expect(paths('compliance', { version: 1, filter })).toEqual([
      'filter.conditions.0.field', 'filter.conditions.1.operator', 'filter.conditions.2.value',
    ]);
  });

  it('refuses a field of another report', () => {
    expect(paths('compliance', { version: 1, filter: and(cond('severity', 'equals', 'critical')) })).toEqual(['filter.conditions.0.field']);
    expect(paths('compliance', { version: 1, filter: and(cond('constructor', 'equals', 'x')) })).toEqual(['filter.conditions.0.field']);
  });

  it('refuses a field that is a column only', () => {
    expect(paths('device_inventory', { version: 1, filter: and(cond('deviceId', 'equals', 'x')) })).toEqual(['filter.conditions.0.field']);
  });

  it('refuses matches, and an operator of another field type', () => {
    for (const operator of ['matches', 'greaterThan', 'isNull', 'hasAny']) {
      expect(paths('compliance', { version: 1, filter: and(cond('hostname', operator, 'x')) })).toEqual(['filter.conditions.0.operator']);
    }
  });

  it('refuses a key that a condition or a group does not have, so that nothing of a filter is lost', () => {
    const one = cond('hostname', 'equals', 'a');
    const at = (entry: unknown) => paths('compliance', { version: 1, filter: and(one, or(entry)) });
    expect(paths('compliance', { version: 1, filter: { ...and(one), negate: true } })).toEqual(['filter.negate']);
    expect(at({ ...cond('hostname', 'equals', 'a'), negate: true })).toEqual(['filter.conditions.1.conditions.0.negate']);
    // Half a condition, half a group.
    expect(at({ ...cond('hostname', 'equals', 'a'), conditions: [one] })).toEqual(['filter.conditions.1.conditions.0.conditions']);
    expect(at({ ...and(one), field: 'status', value: 'offline' })).toEqual([
      'filter.conditions.1.conditions.0.field', 'filter.conditions.1.conditions.0.value',
    ]);
  });

  it('reads the selection it returned as the same one', () => {
    const first = parseReportSelection('device_inventory', { version: 1, columns: ['hostname'], filter: and(
      cond('enrolledAt', 'before', '2026-03-01T12:00:00+02:00'), cond('lastSeenAt', 'between', { from: '2026-03-01', to: '2026-03-02 10:00' }),
      or(cond('displayName', 'isNull', 'ignored'), cond('osType', 'in', ['macos'])),
    ) });
    if (!first.ok) throw new Error('expected a selection');
    expect(parseReportSelection('device_inventory', first.selection)).toEqual(first);
    expect(parseReportSelection('device_inventory', JSON.parse(JSON.stringify(first.selection)))).toEqual(first);
  });

  it('does not change what it was given', () => {
    const raw = Object.freeze({ version: 1, filter: Object.freeze(and(Object.freeze(cond('lastSeenAt', 'before', '2026-03-01T12:00:00+02:00')))) });
    const before = JSON.stringify(raw);
    expect(parseReportSelection('compliance', raw).ok).toBe(true);
    expect(JSON.stringify(raw)).toBe(before);
  });
});

describe('parseReportSelection: the value', () => {
  it('text: not blank, at most 500 characters', () => {
    expect(value('compliance', 'hostname', 'contains', ' srv ')).toBe(' srv ');
    const longest = 'x'.repeat(MAX_REPORT_FILTER_TEXT);
    expect(value('compliance', 'hostname', 'equals', longest)).toBe(longest);
    for (const bad of [undefined, '', '  ', `${longest}x`, 5, true, ['a'], { from: 'a', to: 'b' }]) {
      expect(value('compliance', 'hostname', 'equals', bad)).toEqual(REFUSED);
    }
  });

  it('text: refuses characters that the database cannot store', () => {
    for (const bad of ['a\u0000b', 'a\ud800', '\udc00b']) {
      expect(value('compliance', 'hostname', 'equals', bad)).toEqual(REFUSED);
      expect(value('compliance', 'hostname', 'in', ['ok', bad])).toEqual(REFUSED);
      expect(value('compliance', 'issues', 'contains', bad)).toEqual(REFUSED);
    }
    expect(value('compliance', 'hostname', 'equals', 'pc \u{1F5A5}')).toBe('pc \u{1F5A5}');
  });

  it('number: a finite number, no numeric text', () => {
    for (const good of [0, -1.5, 90]) expect(value('performance', 'avgCpu', 'greaterThan', good)).toBe(good);
    for (const bad of ['90', NaN, Infinity, true, undefined, '']) expect(value('performance', 'avgCpu', 'greaterThan', bad)).toEqual(REFUSED);
  });

  it('yes/no: true or false, no text', () => {
    for (const good of [true, false]) expect(value('compliance', 'isCompliant', 'equals', good)).toBe(good);
    for (const bad of ['yes', 'true', 1, 0, undefined]) expect(value('compliance', 'isCompliant', 'equals', bad)).toEqual(REFUSED);
  });

  it('closed set: one of its values', () => {
    expect(value('alert_summary', 'severity', 'equals', 'critical')).toBe('critical');
    for (const bad of ['Critical', 'open', '', undefined, 1]) expect(value('alert_summary', 'severity', 'equals', bad)).toEqual(REFUSED);
  });

  it('list: a text for contains', () => {
    expect(value('compliance', 'issues', 'contains', 'offline')).toBe('offline');
    for (const bad of [' ', undefined, ['offline']]) expect(value('compliance', 'issues', 'contains', bad)).toEqual(REFUSED);
  });

  it('date: a real day, only as YYYY-MM-DD', () => {
    expect(value('software_inventory', 'installDate', 'before', '2028-02-29')).toBe('2028-02-29');
    for (const bad of ['2026-2-3', '03/02/2026', '20260203', ' 2026-02-03', '0000-01-01', '', 20260203, new Date(0)]) {
      expect(value('software_inventory', 'installDate', 'before', bad)).toEqual(REFUSED);
    }
  });

  it('refuses 31 February', () => {
    expect(value('software_inventory', 'installDate', 'before', '2026-02-31')).toEqual(REFUSED);
    expect(value('compliance', 'lastSeenAt', 'before', '2026-02-31')).toEqual(REFUSED);
    expect(value('compliance', 'lastSeenAt', 'before', '2026-02-31T10:00:00Z')).toEqual(REFUSED);
    expect(value('compliance', 'lastSeenAt', 'before', '2027-02-29')).toEqual(REFUSED);
  });

  it('refuses a time on a date field', () => {
    expect(value('software_inventory', 'installDate', 'before', '2026-02-03T00:00:00Z')).toEqual(REFUSED);
  });

  it('stores a date-time with an offset as UTC', () => {
    expect(value('compliance', 'lastSeenAt', 'before', '2026-03-01T12:00:00+02:00')).toBe('2026-03-01T10:00:00.000Z');
    expect(value('compliance', 'lastSeenAt', 'before', '2026-03-01T01:30-0530')).toBe('2026-03-01T07:00:00.000Z');
  });

  it('reads a date-time without a zone, and a day, as UTC', () => {
    expect(value('compliance', 'lastSeenAt', 'after', '2026-03-01T12:00')).toBe('2026-03-01T12:00:00.000Z');
    expect(value('compliance', 'lastSeenAt', 'after', '2026-03-01 12:00:05.250')).toBe('2026-03-01T12:00:05.250Z');
    expect(value('compliance', 'lastSeenAt', 'after', '2026-03-01')).toBe('2026-03-01T00:00:00.000Z');
  });

  it('refuses a date-time that is not one', () => {
    for (const bad of ['now', '2026-03-01T25:00', '2026-03-01T12:00+99:00', '12:00', 'March 1, 2026', '0000-01-01', '9999-12-31T23:00-05:00', 1772366400000]) {
      expect(value('compliance', 'lastSeenAt', 'after', bad)).toEqual(REFUSED);
    }
  });

  it('refuses an empty value list', () => {
    expect(value('compliance', 'hostname', 'in', [])).toEqual(REFUSED);
    expect(value('compliance', 'hostname', 'notIn', [])).toEqual(REFUSED);
  });

  it('a list: 1 to 100 values, each valid for the field', () => {
    const most = Array.from({ length: MAX_REPORT_FILTER_LIST_VALUES }, (_, i) => `h${i}`);
    expect(value('compliance', 'hostname', 'in', most)).toEqual(most);
    expect(value('compliance', 'status', 'notIn', ['online', 'offline'])).toEqual(['online', 'offline']);
    for (const bad of [[...most, 'x'], ['a', ' '], [1], 'a', undefined]) expect(value('compliance', 'hostname', 'in', bad)).toEqual(REFUSED);
    expect(value('compliance', 'status', 'in', ['online', 'unknown'])).toEqual(REFUSED);
  });

  it('a range: both ends valid, the first not after the second', () => {
    expect(value('software_inventory', 'installDate', 'between', { from: '2026-01-01', to: '2026-01-01' })).toEqual({ from: '2026-01-01', to: '2026-01-01' });
    expect(value('compliance', 'lastSeenAt', 'between', { from: '2026-03-01T12:00+02:00', to: '2026-03-01T10:00Z' }))
      .toEqual({ from: '2026-03-01T10:00:00.000Z', to: '2026-03-01T10:00:00.000Z' });
    for (const bad of [
      { from: '2026-01-02', to: '2026-01-01' }, { from: '2026-01-01' }, { from: '2026-02-31', to: '2026-04-01' },
      { from: 1, to: 2 }, '2026-01-01', undefined,
    ]) expect(value('software_inventory', 'installDate', 'between', bad)).toEqual(REFUSED);
    // The order is that of the instants, not of the texts.
    expect(value('compliance', 'lastSeenAt', 'between', { from: '2026-03-01T10:30Z', to: '2026-03-01T11:00+02:00' })).toEqual(REFUSED);
  });

  it('a time window: a whole number from 1 to 3650 and a shared unit', () => {
    for (const operator of ['withinLast', 'notWithinLast']) {
      for (const good of [{ amount: 1, unit: 'minutes' }, { amount: MAX_REPORT_FILTER_AMOUNT, unit: 'months' }]) {
        expect(value('compliance', 'lastSeenAt', operator, good)).toEqual(good);
      }
      for (const bad of [
        { amount: 0, unit: 'days' }, { amount: -1, unit: 'days' }, { amount: 1.5, unit: 'days' }, { amount: '7', unit: 'days' },
        { amount: 3651, unit: 'days' }, { amount: 7, unit: 'years' }, { amount: 7 }, 7, undefined,
      ]) expect(value('compliance', 'lastSeenAt', operator, bad)).toEqual(REFUSED);
      for (const amount of [0, -3, 1.5, 3651]) {
        const [issue] = refusal('compliance', { version: 1, filter: and(cond('lastSeenAt', operator, { amount, unit: 'days' })) });
        expect(issue!.message, `${amount}`).toContain('whole number from 1 to 3650');
      }
    }
  });

  it('an operator without a value stores an empty text', () => {
    for (const ignored of [undefined, null, 'x', ['x'], 5]) {
      expect(value('device_inventory', 'displayName', 'isNull', ignored)).toBe('');
      expect(value('device_inventory', 'displayName', 'isNotNull', ignored)).toBe('');
      expect(value('compliance', 'issues', 'isEmpty', ignored)).toBe('');
      expect(value('compliance', 'issues', 'isNotEmpty', ignored)).toBe('');
    }
  });
});

describe('parseReportSelection: the columns', () => {
  const columns = (list: unknown) => ({ version: 1, columns: list });

  it('keeps the chosen order, and takes a field that is a column only', () => {
    expect(parseReportSelection('device_inventory', columns(['status', 'deviceId', 'hostname']))).toEqual({
      ok: true, selection: columns(['status', 'deviceId', 'hostname']),
    });
  });

  it('refuses no column at all', () => {
    expect(paths('device_inventory', columns([]))).toEqual(['columns']);
    expect(paths('device_inventory', columns('hostname'))).toEqual(['columns']);
  });

  it('refuses a column twice', () => {
    expect(paths('device_inventory', columns(['hostname', 'status', 'hostname']))).toEqual(['columns.2']);
  });

  it('refuses a column the report does not have', () => {
    expect(paths('device_inventory', columns(['hostname', 'site']))).toEqual(['columns.1']);
    let deep: unknown = 'hostname';
    for (let i = 0; i < 10_000; i += 1) deep = [deep];
    for (const bad of [1, null, { toString: 1 }, deep]) expect(paths('device_inventory', columns([bad]))).toEqual(['columns.0']);
  });

  it('names a wrong filter and a wrong column together', () => {
    expect(paths('device_inventory', { version: 1, filter: and(cond('site', 'equals', 'a')), columns: ['site'] }))
      .toEqual(['filter.conditions.0.field', 'columns.0']);
  });
});
