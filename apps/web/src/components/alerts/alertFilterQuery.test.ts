import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import {
  MAX_DEVICE_FILTER_LENGTH,
  alertFilterParams,
  alertFilterSupports,
  devicePartOf,
  normalizeAlertFilter,
  showsStaleCounted,
  toggleStaleCounted,
  withDevicePart,
} from './alertFilterQuery';

const t = ((key: string) => key) as never;
const supports = alertFilterSupports(t, { canReadDevices: true });
const withoutDevices = alertFilterSupports(t, { canReadDevices: false });

const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const is = (field: string, value: unknown): FilterCondition => ({ field, operator: 'equals', value }) as FilterCondition;
const isIn = (field: string, value: string[]): FilterCondition => ({ field, operator: 'in', value });
const last = (amount: number, unit: string): FilterCondition => ({ field: 'triggeredAt', operator: 'withinLast', value: { amount, unit } }) as FilterCondition;

const DEVICE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NOW = Date.parse('2026-03-31T12:00:00.000Z');
const reasons = (answer: ReturnType<typeof supports>) => (answer.ok ? [] : answer.unsupported.map((u) => u.reason));

describe('alertFilterParams', () => {
  it.each<[string, FilterConditionGroup, Record<string, string>]>([
    ['status, one value', and(is('status', 'active')), { status: 'active' }],
    ['status, several', and(isIn('status', ['active', 'acknowledged'])), { status: 'active,acknowledged' }],
    ['severity, one value', and(is('severity', 'medium')), { severity: 'medium' }],
    ['severity, several', and(isIn('severity', ['critical', 'high'])), { severity: 'critical,high' }],
    ['deviceId', and(is('deviceId', DEVICE)), { deviceId: DEVICE }],
    ['triggeredAt, 1 hour', and(last(1, 'hours')), { startDate: '2026-03-31T11:00:00.000Z' }],
    ['triggeredAt, 24 hours', and(last(24, 'hours')), { startDate: '2026-03-30T12:00:00.000Z' }],
    ['triggeredAt, 7 days', and(last(7, 'days')), { startDate: '2026-03-24T12:00:00.000Z' }],
    ['triggeredAt, 30 days', and(last(30, 'days')), { startDate: '2026-03-01T12:00:00.000Z' }],
    ['triggeredAt, 2 weeks', and(last(2, 'weeks')), { startDate: '2026-03-17T12:00:00.000Z' }],
    ['triggeredAt, a month back from the 31st', and(last(1, 'months')), { startDate: '2026-02-28T12:00:00.000Z' }],
    ['aiNoise', and(is('aiNoise', false)), { hideAiNoise: 'true' }],
    ['stale alerts', and(is('stale', 'true')), { stale: 'true' }],
    ['alerts that are not stale', and(is('stale', 'false')), { stale: 'false' }],
  ])('sends each field as its parameter: %s', (_name, filter, params) => {
    expect(supports(filter)).toEqual({ ok: true });
    expect(alertFilterParams(filter, NOW)).toEqual(params);
  });

  it('sends every field of one filter, and nothing for no filter', () => {
    const filter = and(is('status', 'active'), is('severity', 'high'), is('aiNoise', false), is('device.osType', 'windows'));
    expect(alertFilterParams(filter, NOW)).toEqual({
      status: 'active',
      severity: 'high',
      hideAiNoise: 'true',
      deviceFilter: JSON.stringify(and(is('osType', 'windows'))),
    });
    // No status: the server's own default, every status but dismissed.
    expect(alertFilterParams(null, NOW)).toEqual({});
  });

  it('strips the device prefix and keeps an OR inside the subtree', () => {
    const subtree = or(is('device.osType', 'windows'), and(is('device.custom.rack_no', '4'), is('device.groupId', DEVICE)));
    const filter = and(is('status', 'active'), subtree);
    expect(supports(filter)).toEqual({ ok: true });
    expect(JSON.parse(alertFilterParams(filter, NOW).deviceFilter!)).toEqual(
      or(is('osType', 'windows'), and(is('custom.rack_no', '4'), is('groupId', DEVICE))),
    );
  });

  it('reads device conditions side by side as one subtree', () => {
    const filter = and(is('device.osType', 'windows'), is('severity', 'high'), is('device.status', 'offline'));
    expect(supports(filter)).toEqual({ ok: true });
    expect(devicePartOf(filter)).toEqual(and(is('osType', 'windows'), is('status', 'offline')));
  });

  it('takes a filter of device conditions only, joined with OR', () => {
    const filter = or(is('device.osType', 'windows'), is('device.osType', 'linux'));
    expect(supports(filter)).toEqual({ ok: true });
    expect(alertFilterParams(filter, NOW)).toEqual({
      deviceFilter: JSON.stringify(or(is('osType', 'windows'), is('osType', 'linux'))),
    });
  });
});

describe('alertFilterSupports', () => {
  it('refuses an OR that mixes alert and device conditions', () => {
    const mixed = or(is('severity', 'critical'), is('device.osType', 'windows'));
    expect(reasons(supports(mixed))).toEqual(['alerts:alertFilters.refused.nested']);
    expect(supports(mixed)).toMatchObject({ unsupported: [{ path: [0] }] });
    expect(supports(and(is('status', 'active'), mixed))).toMatchObject({ ok: false, unsupported: [{ path: [1, 0] }] });
  });

  it('refuses an OR of alert conditions, which the endpoint cannot be asked for', () => {
    expect(supports(or(is('status', 'active'), is('severity', 'high'))).ok).toBe(false);
  });

  it('refuses two conditions on one field', () => {
    const answer = supports(and(is('status', 'active'), is('severity', 'high'), is('status', 'resolved')));
    expect(answer).toEqual({ ok: false, unsupported: [{ path: [2], reason: 'alerts:alertFilters.refused.twice' }] });
  });

  it('refuses a device filter over 8,000 characters before sending', () => {
    // The part that is sent, prefix stripped, at the limit and one over it.
    const empty = JSON.stringify(and(is('hostname', ''))).length;
    const long = (n: number) => and(is('device.hostname', 'a'.repeat(n - empty)));
    expect(supports(long(MAX_DEVICE_FILTER_LENGTH))).toEqual({ ok: true });
    expect(supports(long(MAX_DEVICE_FILTER_LENGTH + 1))).toEqual({
      ok: false,
      unsupported: [{ path: [0], reason: 'alerts:alertFilters.refused.tooLong' }],
    });
    expect(MAX_DEVICE_FILTER_LENGTH).toBe(8000);
  });

  it('refuses device conditions without devices.read, the device itself included', () => {
    expect(reasons(withoutDevices(and(is('device.osType', 'windows'))))).toEqual(['alerts:alertFilters.refused.devicesRead']);
    expect(reasons(withoutDevices(and(is('deviceId', DEVICE))))).toEqual(['alerts:alertFilters.refused.devicesRead']);
    expect(withoutDevices(and(is('status', 'active')))).toEqual({ ok: true });
  });

  it.each<[string, FilterCondition]>([
    ['a status nobody knows', is('status', 'bogus')],
    ['a list with one severity nobody knows', isIn('severity', ['high', 'nope'])],
    ['an empty list', isIn('status', [])],
    ['another operator', { field: 'status', operator: 'notEquals', value: 'active' }],
    ['a device that is no id', is('deviceId', 'srv-01')],
    ['noise asked for instead of hidden', is('aiNoise', true)],
    ['a stale value that is not one of the two', is('stale', 'maybe')],
    // The page compares with the text to decide whether Resolve re-checks: a second spelling would slip past it.
    ['stale as a yes/no value', is('stale', true)],
    ['a field alerts do not have', is('hostname', 'srv')],
    ['a prefix with no field', is('device.', 'x')],
  ])('refuses %s', (_name, condition) => {
    expect(supports(and(condition)).ok).toBe(false);
  });

  it.each([[0, 'hours'], [-1, 'days'], [1, 'fortnights'], [1e9, 'months'], [Number.NaN, 'days']])('refuses a time range of %s %s', (amount, unit) => {
    expect(reasons(supports(and(last(amount as number, unit as string))))).toEqual(['alerts:alertFilters.refused.timeRange']);
  });

  it('refuses a device condition with no value, wherever it is', () => {
    const answer = supports(and(is('status', 'active'), or(is('device.osType', 'windows'), is('device.hostname', ''))));
    expect(answer).toEqual({ ok: false, unsupported: [{ path: [1, 1], reason: 'common:filterBar.noValue' }] });
  });
});

describe('the device part', () => {
  const alertOnly = is('status', 'active');

  it.each<[string, FilterConditionGroup]>([
    ['one condition', and(is('osType', 'windows'))],
    ['several conditions', and(is('osType', 'windows'), is('status', 'online'))],
    ['an OR', or(is('osType', 'windows'), is('osType', 'linux'))],
    ['an AND of one group', and(or(is('osType', 'windows'), is('osType', 'linux')))],
  ])('comes back as it was put in: %s', (_name, rule) => {
    const filter = withDevicePart(and(alertOnly, is('device.status', 'offline')), rule);
    expect(filter!.conditions[0]).toEqual(alertOnly);
    expect(devicePartOf(filter)).toEqual(rule);
    expect(supports(filter!)).toEqual({ ok: true });
  });

  it('is taken out with null, and leaves the alert conditions', () => {
    expect(withDevicePart(and(alertOnly, is('device.status', 'offline')), null)).toEqual(and(alertOnly));
    expect(withDevicePart(and(is('device.status', 'offline')), null)).toBeNull();
    expect(withDevicePart(or(is('device.osType', 'windows'), is('device.osType', 'linux')), null)).toBeNull();
  });

  it('is null when there is no device condition; a device by id is none', () => {
    expect(devicePartOf(null)).toBeNull();
    expect(devicePartOf(and(alertOnly, is('deviceId', DEVICE)))).toBeNull();
  });
});

it('holds AI noise as false however an editor writes it', () => {
  expect(normalizeAlertFilter(and(is('aiNoise', 'false')))).toEqual(and(is('aiNoise', false)));
  const same = and(is('status', 'active'));
  expect(normalizeAlertFilter(same)).toBe(same);
});

describe('the number of stale alerts in the strip', () => {
  const STALE = is('stale', 'true');
  const OPEN = isIn('status', ['active', 'acknowledged']);

  it.each<[string, FilterConditionGroup | null, FilterConditionGroup]>([
    ['no filter', null, and(STALE)],
    ['a severity, which stays', and(is('severity', 'high')), and(is('severity', 'high'), STALE)],
    ['a finished status', and(is('status', 'resolved')), and(OPEN, STALE)],
    ['one of the open statuses', and(is('status', 'active'), STALE), and(OPEN, STALE)],
  ])('a press shows what it counts, from %s', (_name, from, to) => {
    expect(showsStaleCounted(from)).toBe(false);
    const next = toggleStaleCounted(from);
    expect(next).toEqual(to);
    expect(showsStaleCounted(next)).toBe(true);
  });

  it('a second press takes only the stale condition out', () => {
    expect(toggleStaleCounted(and(OPEN, is('severity', 'high'), STALE))).toEqual(and(OPEN, is('severity', 'high')));
    expect(toggleStaleCounted(and(STALE))).toBeNull();
  });
});
