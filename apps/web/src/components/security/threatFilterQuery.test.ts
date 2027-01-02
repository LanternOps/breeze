import { afterEach, describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { chosenDevice, threatFilterSupports, threatListPath } from './threatFilterQuery';

const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const supports = threatFilterSupports((key) => key);
const refused = (filter: FilterConditionGroup) => {
  const answer = supports(filter);
  return answer.ok ? [] : answer.unsupported.map(({ path, reason }) => [path.join('.'), reason.split('.').at(-1)]);
};
const path = (filter: FilterConditionGroup | null, search = '', deviceNames: string[] = []) =>
  threatListPath({ filter, search, deviceNames, limit: 100 });
const params = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);
/** Through the link and back, as every filter of the list goes. */
const throughLink = (filter: FilterConditionGroup) => parseListHash(`#filters=${encodeListFilter(filter)}`).filter;

describe('threatListPath: each condition is its parameter', () => {
  it.each([
    [where('severity', 'equals', 'high'), { severity: 'high' }],
    [where('status', 'equals', 'restored'), { status: 'restored' }],
    [where('category', 'equals', 'pup'), { category: 'pup' }],
  ])('%j', (condition, expected) => {
    expect(supports(and(condition))).toEqual({ ok: true });
    expect(params(path(and(condition)))).toEqual({ limit: '100', ...expected });
  });

  it('nothing without a filter, and the search as it is typed, without the spaces around it', () => {
    expect(path(null)).toBe('/security/threats?limit=100');
    expect(params(path(null, ' a,b & c '))).toEqual({ limit: '100', search: 'a,b & c' });
    expect(path(null, '   ')).toBe('/security/threats?limit=100');
  });

  it('all together, with the device in the path', () => {
    const filter = and(
      where('deviceId', 'equals', DEVICE), where('severity', 'equals', 'low'),
      where('status', 'equals', 'active'), where('category', 'equals', 'trojan'),
    );
    const url = path(filter, 'emo');
    expect(url.startsWith(`/security/threats/${DEVICE}?`)).toBe(true);
    expect(params(url)).toEqual({ limit: '100', search: 'emo', severity: 'low', status: 'active', category: 'trojan' });
    expect(chosenDevice(filter)).toBe(DEVICE);
    expect(chosenDevice(null)).toBeUndefined();
  });

  it('leaves out a search that the name of the chosen device holds: every threat of it matches', () => {
    const filter = and(where('deviceId', 'equals', DEVICE));
    expect(path(filter, 'PC-02', ['Kiosk', 'pc-02'])).toBe(`/security/threats/${DEVICE}?limit=100`);
    expect(params(path(filter, 'emotet', ['Kiosk', 'pc-02']))).toEqual({ limit: '100', search: 'emotet' });
    expect(params(path(null, 'pc-02', ['pc-02'])).search).toBe('pc-02');
  });
});

describe('the detected date is a day of the person', () => {
  const zone = process.env.TZ;
  afterEach(() => { process.env.TZ = zone; });
  const days = (operator: string, value: unknown) => {
    const { startDate, endDate } = params(path(throughLink(and(where('detectedAt', operator, value)))));
    return [startDate, endDate];
  };

  it.each([
    // Clocks go forward on the 8th and back on the 1st: that day has 23 hours, and 25.
    ['America/New_York', '2026-03-08', '2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T03:59:59.999Z'],
    ['America/New_York', '2026-11-01', '2026-11-01', '2026-11-01T04:00:00.000Z', '2026-11-02T04:59:59.999Z'],
    // At midnight itself: the day begins at 01:00, and the last hour of the other one comes twice.
    ['America/Santiago', '2026-09-06', '2026-09-06', '2026-09-06T04:00:00.000Z', '2026-09-07T02:59:59.999Z'],
    ['America/Santiago', '2026-04-04', '2026-04-04', '2026-04-04T03:00:00.000Z', '2026-04-05T03:59:59.999Z'],
    ['Asia/Tokyo', '2026-06-01', '2026-06-02', '2026-05-31T15:00:00.000Z', '2026-06-02T14:59:59.999Z'],
    ['UTC', '2026-06-01', '2026-06-02', '2026-06-01T00:00:00.000Z', '2026-06-02T23:59:59.999Z'],
  ])('%s, %s to %s', (tz, from, to, start, end) => {
    process.env.TZ = tz;
    // What the date inputs hold: the day at midnight UTC.
    expect(days('between', { from: new Date(from), to: new Date(to) })).toEqual([start, end]);
    expect(days('greaterThanOrEquals', from)).toEqual([start, undefined]);
    expect(days('lessThanOrEquals', to)).toEqual([undefined, end]);
  });

  it('takes the last day a date can name', () => {
    process.env.TZ = 'UTC';
    expect(days('lessThanOrEquals', '9999-12-31')).toEqual([undefined, '9999-12-31T23:59:59.999Z']);
  });
});

describe('threatFilterSupports: anything else is refused, with the reason at its place', () => {
  it.each([
    [and(where('severity', 'equals', 'bogus')), [['0', 'notHere']]],
    [and(where('severity', 'in', ['high', 'low'])), [['0', 'notHere']]],
    [and(where('status', 'notEquals', 'active')), [['0', 'notHere']]],
    [and(where('category', 'equals', 'adware')), [['0', 'notHere']]],
    [and(where('deviceId', 'equals', 'dev-1')), [['0', 'notHere']]],
    [and(where('hostname', 'equals', 'x')), [['0', 'notHere']]],
    [and(where('detectedAt', 'equals', '2026-01-01')), [['0', 'notHere']]],
    [and(where('detectedAt', 'greaterThanOrEquals', '2026-02-30')), [['0', 'notHere']]],
    [and(where('detectedAt', 'between', { from: '2026-01-01' })), [['0', 'notHere']]],
    [and(where('detectedAt', 'between', { from: '2026-01-02', to: '2026-01-01' })), [['0', 'days']]],
    [and(where('severity', 'equals', 'high'), where('severity', 'equals', 'low')), [['1', 'twice']]],
    [and(where('detectedAt', 'greaterThanOrEquals', '2026-01-01'), where('detectedAt', 'lessThanOrEquals', '2026-02-01')), [['1', 'twice']]],
    [or(where('severity', 'equals', 'high'), where('status', 'equals', 'active')), [['0', 'nested'], ['1', 'nested']]],
    [and(where('severity', 'equals', 'high'), and(where('status', 'equals', 'active'))), [['1.0', 'nested']]],
    [and(where('severity', 'equals', 'high'), and()), [['1', 'nested']]],
  ])('%j', (filter, expected) => {
    expect(refused(filter)).toEqual(expected);
  });

  it('one condition alone reads the same with OR', () => {
    expect(supports(or(where('severity', 'equals', 'high')))).toEqual({ ok: true });
  });
});
