// A date-time filter shows the held time in the user's own zone and holds the
// time they pick (#13852). The server compares a filter value against
// `timestamp` (without time zone) columns that hold UTC, so a value with no
// zone is UTC; the input showed its UTC digits as if they were local.
import '@/lib/i18n';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';

import { ValueInput } from './ValueInput';
import { ConditionRow } from './ConditionRow';
import { summarizeCondition } from '../devices/FilterValueEditor';
import { describeFilterConditions } from '../devices/filterMigration';

// Node re-reads process.env.TZ on assignment, so each test pins a zone, and
// every test puts the original back so no other file runs in a pinned zone.
const originalTz = process.env.TZ;
const useTimeZone = (tz: string) => { process.env.TZ = tz; };
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
  vi.useRealTimers();
});
afterAll(() => {
  expect(process.env.TZ).toBe(originalTz);
});

const seen: FilterFieldDefinition = {
  key: 'lastSeenAt', label: 'Last Seen At', category: 'core', type: 'datetime',
  operators: ['before', 'after', 'isNull'],
};
const day: FilterFieldDefinition = {
  key: 'warrantyEnd', label: 'Warranty end', category: 'core', type: 'date',
  operators: ['before', 'after', 'isNull'],
};

const input = () => screen.getByTestId('value-date-input') as HTMLInputElement;
const show = (field: FilterFieldDefinition, value: unknown, onChange = vi.fn()) => {
  render(<ValueInput field={field} operator="before" value={value as never} onChange={onChange} />);
  return onChange;
};

describe('the zone is pinned', () => {
  it('control: Denver is UTC-7 in winter, Kolkata UTC+5:30', () => {
    useTimeZone('America/Denver');
    expect(new Date('2026-01-15T12:00:00Z').getTimezoneOffset()).toBe(420);
    useTimeZone('Asia/Kolkata');
    expect(new Date('2026-01-15T12:00:00Z').getTimezoneOffset()).toBe(-330);
  });
});

describe.each([
  ['America/Denver', '2026-01-15T03:00', '2026-01-15T17:15:00.000Z'],
  ['Asia/Kolkata', '2026-01-15T15:30', '2026-01-15T04:45:00.000Z'],
])('a date-time in %s', (tz, shownForStored, heldForPicked) => {
  it('a stored UTC value is shown as local time', () => {
    useTimeZone(tz);
    show(seen, '2026-01-15T10:00:00.000Z');
    expect(input().value).toBe(shownForStored);
  });

  it('a stored value with no zone is read as UTC, as the server reads it', () => {
    useTimeZone(tz);
    show(seen, '2026-01-15T10:00');
    expect(input().value).toBe(shownForStored);
  });

  it('a picked time is held as the UTC instant it names', () => {
    useTimeZone(tz);
    const onChange = show(seen, '2026-01-15T10:00:00.000Z');
    fireEvent.change(input(), { target: { value: '2026-01-15T10:15' } });
    expect(onChange).toHaveBeenCalledWith(heldForPicked);
  });

  it('the chip and the group card read the same local time as the input', () => {
    useTimeZone(tz);
    const c: FilterCondition = { field: seen.key, operator: 'before', value: '2026-01-15T10:00:00.000Z' };
    const shown = shownForStored.replace('T', ' ');
    expect(summarizeCondition(seen, c)).toBe(`Last Seen At before ${shown}`);
    expect(describeFilterConditions({ operator: 'AND', conditions: [c] }, [seen])).toEqual([`Last Seen At is before ${shown}`]);
  });
});

describe('a date-time in America/Denver', () => {
  it('on the daylight-saving day, each side of the change keeps its own offset', () => {
    useTimeZone('America/Denver');
    // 2026-03-08: 02:00 MST becomes 03:00 MDT (09:00 UTC).
    const onChange = show(seen, '2026-03-08T09:30:00.000Z');
    expect(input().value).toBe('2026-03-08T03:30');
    fireEvent.change(input(), { target: { value: '2026-03-08T01:30' } });
    expect(onChange).toHaveBeenLastCalledWith('2026-03-08T08:30:00.000Z');
    fireEvent.change(input(), { target: { value: '2026-03-08T12:00' } });
    expect(onChange).toHaveBeenLastCalledWith('2026-03-08T18:00:00.000Z');
  });

  it('a cleared input holds nothing, as before', () => {
    useTimeZone('America/Denver');
    const onChange = show(seen, '2026-01-15T10:00:00.000Z');
    fireEvent.change(input(), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith('');
  });

  it.each(['not a date', '2026-13-45T99:99', 42])('an invalid held value %j shows an empty input', (value) => {
    useTimeZone('America/Denver');
    expect(() => show(seen, value)).not.toThrow();
    expect(input().value).toBe('');
  });

  it('opening and leaving a stored rule writes nothing', () => {
    useTimeZone('America/Denver');
    for (const value of ['2026-01-15T10:00:00.000Z', '2026-01-15T10:00', '2026-01-15 10:00:00']) {
      const onChange = vi.fn();
      const { unmount } = render(
        <ConditionRow value={{ field: seen.key, operator: 'before', value }} onChange={onChange} onRemove={vi.fn()} filterFields={[seen]} />,
      );
      unmount();
      expect(onChange).not.toHaveBeenCalled();
    }
  });

  it('the default on an operator change is now, shown as the local time it is', () => {
    useTimeZone('America/Denver');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-01T18:20:00.000Z'));
    const onChange = vi.fn();
    const { rerender } = render(
      <ConditionRow value={{ field: seen.key, operator: 'isNull', value: '' }} onChange={onChange} onRemove={vi.fn()} filterFields={[seen]} />,
    );
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'before' } });
    const next = onChange.mock.calls.at(-1)![0] as FilterCondition;
    expect(next).toEqual({ field: seen.key, operator: 'before', value: '2026-07-01T18:20:00.000Z' });
    rerender(<ConditionRow value={next} onChange={onChange} onRemove={vi.fn()} filterFields={[seen]} />);
    // MDT is UTC-6.
    expect(input().value).toBe('2026-07-01T12:20');
  });
});

describe('a date (no time) is a calendar day, with no zone shift', () => {
  it.each(['America/Denver', 'Asia/Kolkata'])('in %s it is shown and held as the day picked', (tz) => {
    useTimeZone(tz);
    const onChange = show(day, '2026-01-15');
    expect(input().value).toBe('2026-01-15');
    fireEvent.change(input(), { target: { value: '2026-01-20' } });
    expect(onChange).toHaveBeenCalledWith('2026-01-20');
  });

  it('a new one starts at today\'s local date', () => {
    useTimeZone('Asia/Kolkata');
    vi.useFakeTimers({ toFake: ['Date'] });
    // 20:00 UTC is already the next day in Kolkata.
    vi.setSystemTime(new Date('2026-07-01T20:00:00.000Z'));
    const onChange = vi.fn();
    render(<ConditionRow value={{ field: day.key, operator: 'isNull', value: '' }} onChange={onChange} onRemove={vi.fn()} filterFields={[day]} />);
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'before' } });
    expect(onChange).toHaveBeenLastCalledWith({ field: day.key, operator: 'before', value: '2026-07-02' });
  });
});
