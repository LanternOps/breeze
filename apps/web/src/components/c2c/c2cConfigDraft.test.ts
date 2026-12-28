import { describe, expect, it } from 'vitest';
import { changesOf, createBodyOf, draftOf, EMPTY_DRAFT, problemsOf, showsDay, showsTime, unreadableParts, type JsonPart } from './c2cConfigDraft';
import { CONFIG } from './c2cTestApi';

const stored = draftOf(CONFIG);

describe('the changes of a configuration', () => {
  it('sends nothing when nothing was changed', () => {
    expect(changesOf(stored, stored)).toEqual({});
  });

  it('sends only the field that was changed', () => {
    expect(changesOf({ ...stored, name: ' Nightly ' }, stored)).toEqual({ name: 'Nightly' });
    expect(changesOf({ ...stored, isActive: false }, stored)).toEqual({ isActive: false });
    expect(changesOf({ ...stored, targetUsers: 'ann@example.com\nbob@example.com' }, stored)).toEqual({
      targetUsers: ['ann@example.com', 'bob@example.com'],
    });
  });

  it('sends the whole schedule and the whole retention, which the route replaces', () => {
    expect(changesOf({ ...stored, time: '03:30' }, stored)).toEqual({ schedule: { frequency: 'daily', time: '03:30' } });
    expect(changesOf({ ...stored, frequency: 'weekly', dayOfWeek: '0' }, stored)).toEqual({
      schedule: { frequency: 'weekly', time: '02:00', dayOfWeek: 0 },
    });
    expect(changesOf({ ...stored, keepDays: '' }, stored)).toEqual({ retention: { keepVersions: 5 } });
  });

  it('takes the storage away with null', () => {
    const withStorage = { ...stored, storageConfigId: 'st-1' };
    expect(changesOf(stored, withStorage)).toEqual({ storageConfigId: null });
  });

  it('never sends a stored part that the form cannot show, unless a person sets it anew', () => {
    const odd = { ...CONFIG, schedule: { cron: '0 2 * * *' }, retention: { keepDays: 9999 }, targetUsers: { group: 'all' } };
    expect(unreadableParts(odd)).toEqual(['targetUsers', 'schedule', 'retention']);
    const draft = draftOf(odd);
    expect(changesOf({ ...draft, name: 'New name' }, draft)).toEqual({ name: 'New name' });
    const replaced = new Set<JsonPart>(['schedule', 'targetUsers']);
    expect(changesOf({ ...draft, frequency: 'hourly' }, draft, replaced)).toEqual({ schedule: { frequency: 'hourly' }, targetUsers: [] });
  });

  it.each<[JsonPart, Record<string, unknown>]>([
    ['schedule', { frequency: 'daily', time: '02:00', timezone: 'Europe/Berlin' }],
    ['retention', { keepDays: 90, keepMonths: 12 }],
  ])('counts a %s with a key that the form has no field for as unreadable', (part, value) => {
    expect(unreadableParts({ ...CONFIG, [part]: value })).toEqual([part]);
  });

  it('drops the old day and the old time with a frequency that has none', () => {
    const weekly = draftOf({ ...CONFIG, schedule: { frequency: 'weekly', time: '02:00', dayOfWeek: 3 } });
    const daily = { ...weekly, frequency: 'daily' };
    expect(showsDay(daily, weekly)).toBe(false);
    expect(changesOf(daily, weekly)).toEqual({ schedule: { frequency: 'daily', time: '02:00' } });
    const hourly = { ...weekly, frequency: 'hourly' };
    expect(showsTime(hourly, weekly)).toBe(false);
    expect(changesOf(hourly, weekly)).toEqual({ schedule: { frequency: 'hourly' } });
  });

  it('keeps a stored time and day in view and in the schedule when another part changes', () => {
    const odd = draftOf({ ...CONFIG, schedule: { frequency: 'daily', time: '02:00', dayOfWeek: 3 } });
    expect(changesOf({ ...odd, time: '04:00' }, odd)).toEqual({ schedule: { frequency: 'daily', time: '04:00', dayOfWeek: 3 } });
  });

  it('creates with the filled-in fields and no others', () => {
    expect(createBodyOf({ ...EMPTY_DRAFT, connectionId: 'conn-1', name: 'Mail', backupScope: 'mail' })).toEqual({
      connectionId: 'conn-1',
      name: 'Mail',
      backupScope: 'mail',
    });
  });
});

describe('what stops a save', () => {
  it.each<[JsonPart, unknown, { field: string }]>([
    ['targetUsers', { group: 'all' }, { field: 'noUsers' }],
    ['schedule', { cron: '0 2 * * *' }, { field: 'frequency' }],
    ['retention', { keepDays: 9999 }, { field: 'retention' }],
  ])('names the missing value when %s is to be set anew and nothing was entered', (part, value, problem) => {
    const odd = draftOf({ ...CONFIG, [part]: value });
    const replaced = new Set<JsonPart>([part]);
    expect(problemsOf(odd, changesOf(odd, odd, replaced), replaced)).toEqual([problem]);
  });

  it('asks for an address and a limit also when the stored ones were cleared', () => {
    const draft = { ...stored, targetUsers: ' \n', keepDays: '', keepVersions: '' };
    expect(problemsOf(draft, changesOf(draft, stored))).toEqual([{ field: 'noUsers' }, { field: 'retention' }]);
  });

  it('names the address, the limit and the missing time', () => {
    const draft = { ...stored, targetUsers: 'ann@example.com\nbob', keepDays: '4000', time: '' };
    expect(problemsOf(draft, changesOf(draft, stored))).toEqual([
      { field: 'targetUsers', value: 'bob' },
      { field: 'time' },
      { field: 'keepDays', max: 3650 },
    ]);
  });

  it('does not hold a save back for a stored value nobody touched', () => {
    const odd = draftOf({ ...CONFIG, schedule: { frequency: 'daily' }, targetUsers: ['bob'] });
    const draft = { ...odd, name: 'New name' };
    expect(problemsOf(draft, changesOf(draft, odd))).toEqual([]);
  });
});
