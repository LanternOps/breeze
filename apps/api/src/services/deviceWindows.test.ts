/**
 * Software deployments in maintenance windows, wave 2a (#15454): the window of
 * a device now and the next one. The table compares every answer with a
 * timeline built from `isInMaintenanceWindow` alone, every five minutes
 * across both clock changes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const resolveMaintenanceSettingsForDevices = vi.fn();
const evaluated = vi.fn();
vi.mock('../db', () => ({ db: {} }));
vi.mock('./maintenanceWindowBatch', () => ({
  resolveMaintenanceSettingsForDevices: (...args: unknown[]) => resolveMaintenanceSettingsForDevices(...args),
}));
vi.mock('./featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./featureConfigResolver')>();
  return {
    ...actual,
    isInMaintenanceWindow: (...args: Parameters<typeof actual.isInMaintenanceWindow>) => {
      evaluated();
      return actual.isInMaintenanceWindow(...args);
    },
  };
});

import { deviceWindowOf, readDeviceWindows, type DeviceWindow } from './deviceWindows';
import { isInMaintenanceWindow } from './featureConfigResolver';
import { projectNextConfigPolicyWindow } from './maintenanceWindowProjection';

type Settings = Parameters<typeof isInMaintenanceWindow>[0];
const MINUTE = 60_000;
const STEP = 5 * MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function settings(over: Partial<Settings> = {}): Settings {
  return {
    id: '00000000-0000-4000-8000-00000000c001',
    featureLinkId: '00000000-0000-4000-8000-00000000f001',
    recurrence: 'daily',
    durationHours: 1,
    timezone: 'America/New_York',
    windowStart: '01:30',
    dayOfWeek: 'sun',
    dayOfMonth: 1,
    suppressAlerts: true,
    suppressPatching: false,
    suppressAutomations: false,
    suppressScripts: false,
    rebootIfPending: false,
    notifyBeforeMinutes: 15,
    notifyOnStart: true,
    notifyOnEnd: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  } as Settings;
}
const at = (iso: string) => new Date(iso);
const isOpen = (s: Settings, ms: number) => isInMaintenanceWindow(s, new Date(ms)).active;
const iso = (part: DeviceWindow['open'] | undefined) => (part ? [part.opensAt.toISOString(), part.closesAt.toISOString()] : null);
const T = (day: string, time: string) => `${day}T${time}:00.000Z`;

/** The clock changes of 2027: `change` is the instant of the jump, `day` its local date. */
const CHANGES = [
  { name: 'New York, forward', timezone: 'America/New_York', change: '2027-03-14T07:00:00Z', day: '2027-03-14' },
  { name: 'New York, back', timezone: 'America/New_York', change: '2027-11-07T06:00:00Z', day: '2027-11-07' },
  { name: 'Berlin, forward', timezone: 'Europe/Berlin', change: '2027-03-28T01:00:00Z', day: '2027-03-28' },
  { name: 'Berlin, back', timezone: 'Europe/Berlin', change: '2027-10-31T01:00:00Z', day: '2027-10-31' },
  // Half an hour, and two hours.
  { name: 'Lord Howe, back', timezone: 'Australia/Lord_Howe', change: '2027-04-03T15:00:00Z', day: '2027-04-04' },
  { name: 'Troll, back', timezone: 'Antarctica/Troll', change: '2027-10-31T01:00:00Z', day: '2027-10-31' },
];
const schedules = (day: string): Array<[string, Partial<Settings>]> => [
  ['once 01:30', { recurrence: 'once', windowStart: `${day}T01:30:00` }],
  ['once 02:30, 3 h', { recurrence: 'once', windowStart: `${day}T02:30:00`, durationHours: 3 }],
  ['daily 00:30', { windowStart: '00:30' }],
  ['daily 01:30', { windowStart: '01:30' }],
  ['daily 02:00', { windowStart: '02:00' }],
  ['daily 02:30, 2 h', { windowStart: '02:30', durationHours: 2 }],
  ['daily 02:30, 23 h', { windowStart: '02:30', durationHours: 23 }],
  ['weekly 01:30', { recurrence: 'weekly', dayOfWeek: 'sun' }],
  ['monthly 02:15, 2 h', { recurrence: 'monthly', dayOfMonth: Number(day.slice(8)), windowStart: '02:15', durationHours: 2 }],
];

// The evaluator makes a formatter per question, which is nearly all the time the
// table takes. A formatter never changes, so one per zone gives the same answers.
const RealDateTimeFormat = Intl.DateTimeFormat;
beforeAll(() => {
  const made = new Map<string, Intl.DateTimeFormat>();
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    const key = JSON.stringify(args);
    if (!made.has(key)) made.set(key, new RealDateTimeFormat(...args));
    return made.get(key)!;
  } as never);
});
afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  resolveMaintenanceSettingsForDevices.mockReset();
  evaluated.mockClear();
});

describe('agrees with the one-device check', () => {
  describe.each(CHANGES)('$name', ({ timezone, change, day }) => {
    it.each(schedules(day))('%s', (_name, over) => {
      const s = settings({ timezone, ...over });
      const from = at(change).getTime() - 5 * HOUR;
      const last = from + 11 * HOUR;
      // Two days past the last moment: the next daily part lies inside, in all of these schedules.
      const count = (last + 2 * DAY - from) / STEP;
      const timeline = Array.from({ length: count + 1 }, (_, i) => isOpen(s, from + i * STEP));
      const problems: string[] = [];
      for (let i = 0; from + i * STEP <= last; i += 1) {
        const now = from + i * STEP;
        const label = new Date(now).toISOString();
        const window = deviceWindowOf(s, new Date(now));
        const closes = timeline.findIndex((open, j) => j > i && !open);
        const opens = timeline.findIndex((open, j) => j > i && open && !timeline[j - 1]);
        if (Boolean(window?.open) !== timeline[i]) problems.push(`${label}: open is ${iso(window?.open)}`);
        if (window?.open) {
          const start = window.open.opensAt.getTime();
          if (start > now || !isOpen(s, start) || isOpen(s, start - 1)) problems.push(`${label}: opened ${iso(window.open)}`);
          if (window.open.closesAt.getTime() !== from + closes * STEP) problems.push(`${label}: closes ${iso(window.open)}`);
        }
        if (opens !== -1) {
          const nextCloses = timeline.findIndex((open, j) => j > opens && !open);
          const want = [from + opens * STEP, ...(nextCloses === -1 ? [] : [from + nextCloses * STEP])];
          const got = window?.next ? [window.next.opensAt.getTime(), window.next.closesAt.getTime()].slice(0, want.length) : [];
          if (String(got) !== String(want)) problems.push(`${label}: next is ${iso(window?.next)}`);
        } else if (window?.next) {
          // Weekly and monthly: past the timeline. Once: none is left.
          const start = window.next.opensAt.getTime();
          if (start <= from + count * STEP || !isOpen(s, start) || isOpen(s, start - 1)) problems.push(`${label}: next is ${iso(window.next)}`);
        } else if (s.recurrence !== 'once') problems.push(`${label}: no next opening`);
        if (s.recurrence === 'once' && !timeline[i] && opens === -1 && window !== null) problems.push(`${label}: over, but not null`);
      }
      expect(problems).toEqual([]);
    });
  });
});

describe('the end of the open part', () => {
  it('the example of the spec: two open parts with a closed one between them', () => {
    const s = settings();
    const first = deviceWindowOf(s, at('2027-11-07T05:31:00Z'));
    expect(iso(first?.open)).toEqual([T('2027-11-07', '05:30'), T('2027-11-07', '06:00')]);
    expect(iso(first?.next)).toEqual([T('2027-11-07', '06:30'), T('2027-11-07', '07:30')]);
    const between = deviceWindowOf(s, at('2027-11-07T06:10:00Z'));
    expect(between?.open).toBeNull();
    expect(iso(between?.next)).toEqual([T('2027-11-07', '06:30'), T('2027-11-07', '07:30')]);
    const second = deviceWindowOf(s, at('2027-11-07T06:31:00Z'));
    expect(iso(second?.open)).toEqual([T('2027-11-07', '06:30'), T('2027-11-07', '07:30')]);
    expect(iso(second?.next)).toEqual([T('2027-11-08', '06:30'), T('2027-11-08', '07:30')]);
  });

  it('a window whose end comes twice closes twice', () => {
    const s = settings({ windowStart: '00:30' });
    expect(iso(deviceWindowOf(s, at('2027-11-07T05:00:00Z'))?.open)).toEqual([T('2027-11-07', '04:30'), T('2027-11-07', '05:30')]);
    expect(iso(deviceWindowOf(s, at('2027-11-07T06:10:00Z'))?.open)).toEqual([T('2027-11-07', '06:00'), T('2027-11-07', '06:30')]);
  });

  it.each([24, 72])('a daily window of %i hours has an end', (durationHours) => {
    const s = settings({ timezone: 'UTC', windowStart: '02:00', durationHours });
    const window = deviceWindowOf(s, at('2027-05-10T12:00:00Z'));
    expect(window?.open).toEqual({
      opensAt: at('2027-05-10T02:00:00Z'), closesAt: new Date(at('2027-05-10T02:00:00Z').getTime() + durationHours * HOUR),
    });
    // The next occurrence starts while this one is still open, or as it ends.
    expect(window?.next).toEqual({
      opensAt: at('2027-05-11T02:00:00Z'), closesAt: new Date(at('2027-05-11T02:00:00Z').getTime() + durationHours * HOUR),
    });
  });

  // Always open, so the end and the next opening come from the occurrences: each starts when the wall clock
  // first reaches its time, and does not start again when that time comes a second time.
  it.each([
    ['back', '01:30', '2027-11-07', ['2027-11-06T05:30:00Z', '2027-11-07T05:30:00Z', '2027-11-08T06:30:00Z', '2027-11-09T06:30:00Z', '2027-11-10T06:30:00Z', '2027-11-11T06:30:00Z']],
    ['forward', '02:30', '2027-03-14', ['2027-03-13T07:30:00Z', '2027-03-14T07:00:00Z', '2027-03-15T06:30:00Z', '2027-03-16T06:30:00Z', '2027-03-17T06:30:00Z', '2027-03-18T06:30:00Z']],
  ] as const)('daily windows of 24 and 72 hours across the change %s', (_name, windowStart, day, starts) => {
    for (const days of [1, 3]) {
      const s = settings({ windowStart, durationHours: days * 24 });
      for (let now = at(`${day}T03:00:00Z`).getTime(); now < at(`${day}T09:00:00Z`).getTime(); now += STEP) {
        const current = starts.filter((start) => at(start).getTime() <= now).length - 1;
        expect(deviceWindowOf(s, new Date(now)), `${days} d at ${new Date(now).toISOString()}`).toMatchObject({
          open: { opensAt: at(starts[current]!), closesAt: at(starts[current + days]!) },
          next: { opensAt: at(starts[current + 1]!), closesAt: at(starts[current + 1 + days]!) },
        });
      }
    }
  });

  it('a very long stored duration costs no more questions than a short one', () => {
    const now = at('2027-11-07T05:45:00Z');
    const questions = (durationHours: number) => {
      const before = vi.mocked(Intl.DateTimeFormat).mock.calls.length;
      const window = deviceWindowOf(settings({ durationHours }), now);
      return { window, count: vi.mocked(Intl.DateTimeFormat).mock.calls.length - before };
    };
    const short = questions(72);
    const long = questions(2_000_000);
    expect(long.window?.open?.closesAt.getTime()).toBeGreaterThan(now.getTime() + 1_999_999 * HOUR);
    expect(long.count).toBeLessThan(2 * short.count);
  });

  it.each([0, -5])('a duration of %i hours is no window', (durationHours) => {
    expect(deviceWindowOf(settings({ durationHours }), at('2027-06-10T05:30:00Z'))).toBeNull();
  });

  it('a window whose start hour is skipped opens at the jump', () => {
    const s = settings({ windowStart: '02:30', durationHours: 2 });
    const part = [T('2027-03-14', '07:00'), T('2027-03-14', '08:30')];
    expect(iso(deviceWindowOf(s, at('2027-03-14T06:59:00Z'))?.next)).toEqual(part);
    expect(iso(deviceWindowOf(s, at('2027-03-14T07:00:00Z'))?.open)).toEqual(part);
  });

  it('a window that lies in the skipped hour does not open that day', () => {
    const window = deviceWindowOf(settings({ windowStart: '02:00' }), at('2027-03-14T06:00:00Z'));
    expect(window?.open).toBeNull();
    expect(iso(window?.next)).toEqual([T('2027-03-15', '06:00'), T('2027-03-15', '07:00')]);
  });
});

describe('the next opening', () => {
  it('is always later than now, also in the first and the last moment of a window', () => {
    const s = settings({ timezone: 'UTC', windowStart: '02:00' });
    for (const [now, open, next] of [
      ['2027-05-10T01:59:59.999Z', false, '2027-05-10T02:00:00Z'],
      ['2027-05-10T02:00:00.000Z', true, '2027-05-11T02:00:00Z'],
      ['2027-05-10T02:59:59.999Z', true, '2027-05-11T02:00:00Z'],
      ['2027-05-10T03:00:00.000Z', false, '2027-05-11T02:00:00Z'],
    ] as const) {
      const window = deviceWindowOf(s, at(now));
      expect(Boolean(window?.open), now).toBe(open);
      expect(window?.next?.opensAt, now).toEqual(at(next));
    }
  });

  it('is the projection\'s window wherever the clocks do not change', () => {
    for (const over of [
      {}, { recurrence: 'weekly', dayOfWeek: 'fri' }, { recurrence: 'monthly', dayOfMonth: 31 }, { recurrence: 'once', windowStart: '2027-06-20T10:00:00' },
      { recurrence: 'once', windowStart: '2027-06-20T10:00:00+05:00' }, { windowStart: null }, { windowStart: 'nonsense' }, { timezone: 'Asia/Kolkata', durationHours: 5 },
    ] as Array<Partial<Settings>>) {
      const s = settings(over);
      const projected = projectNextConfigPolicyWindow(s, at('2027-06-10T12:00:00Z'), 366)!;
      expect(deviceWindowOf(s, at('2027-06-10T12:00:00Z'))?.next, JSON.stringify(over)).toEqual({ opensAt: projected.startsAt, closesAt: projected.endsAt });
    }
  });

  it('the 31st in a short month', () => {
    const s = settings({ timezone: 'UTC', recurrence: 'monthly', dayOfMonth: 31, windowStart: '22:00', durationHours: 4 });
    const next = (now: string) => iso(deviceWindowOf(s, at(now))?.next);
    expect(next('2027-02-01T12:00:00Z')).toEqual([T('2027-02-28', '22:00'), T('2027-03-01', '02:00')]);
    expect(next('2027-02-28T23:00:00Z')).toEqual([T('2027-03-31', '22:00'), T('2027-04-01', '02:00')]);
    expect(next('2027-04-01T03:00:00Z')).toEqual([T('2027-04-30', '22:00'), T('2027-05-01', '02:00')]);
  });

  it('a once window that is over is no window, and neither is one that never opens', () => {
    const now = at('2027-06-10T12:00:00Z');
    const once = (windowStart: string | null, over: Partial<Settings> = {}) => settings({ timezone: 'UTC', recurrence: 'once', windowStart, ...over });
    expect(deviceWindowOf(once('2027-06-10T11:00:00'), now)).toBeNull();
    expect(deviceWindowOf(once(null), now)).toBeNull();
    expect(deviceWindowOf(once('nonsense'), now)).toBeNull();
    expect(deviceWindowOf(settings({ recurrence: 'fortnightly' as never }), now)).toBeNull();
    // Its only hour is skipped by the clocks.
    expect(deviceWindowOf(once('2028-03-12T02:00:00', { timezone: 'America/New_York' }), now)).toBeNull();
    // Open now, and never again.
    expect(deviceWindowOf(once('2027-06-10T11:30:00'), now)).toMatchObject({ open: { closesAt: at('2027-06-10T12:30:00Z') }, next: null });
  });

  it('a once window more than 366 days ahead is a window without an opening in reach', () => {
    const s = settings({ timezone: 'UTC', recurrence: 'once', windowStart: '2028-06-10T12:00:00' });
    expect(deviceWindowOf(s, at('2027-06-10T12:00:00Z'))?.next?.opensAt).toEqual(at('2028-06-10T12:00:00Z'));
    expect(deviceWindowOf(s, at('2027-06-10T11:59:59Z'))).toEqual({ open: null, next: null, timezone: 'UTC', suppressPatching: false });
  });
});

describe('the zone and the patch flag', () => {
  it('gives the stored zone, or UTC when the evaluator falls back to it', () => {
    const now = at('2027-06-10T12:00:00Z');
    expect(deviceWindowOf(settings({ suppressPatching: true }), now)).toMatchObject({ timezone: 'America/New_York', suppressPatching: true });
    expect(deviceWindowOf(settings({ timezone: 'Not/AZone' }), now)).toMatchObject({ timezone: 'UTC', next: { opensAt: at('2027-06-11T01:30:00Z') } });
    expect(deviceWindowOf(settings({ timezone: '' }), now)).toMatchObject({ timezone: 'UTC' });
  });
});

describe('readDeviceWindows', () => {
  const now = at('2027-06-10T12:00:00Z');

  it('computes a window once per distinct set of settings', async () => {
    resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map([['one', settings()]]));
    await readDeviceWindows(['one'], now);
    const once = evaluated.mock.calls.length;
    expect(once).toBeGreaterThan(0);

    evaluated.mockClear();
    // Rows of different policies with the same schedule are one set of settings.
    resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map(Array.from({ length: 500 }, (_, i) => [`d${i}`, settings({ id: `row-${i}` })])));
    const windows = await readDeviceWindows([], now);
    expect(windows.size).toBe(500);
    expect(evaluated).toHaveBeenCalledTimes(once);
  });

  it.each([
    ['recurrence', { recurrence: 'weekly', dayOfWeek: 'mon' }], ['windowStart', { windowStart: '05:00' }], ['timezone', { timezone: 'Europe/Berlin' }],
    ['durationHours', { durationHours: 2 }], ['suppressPatching', { suppressPatching: true }],
  ] as Array<[string, Partial<Settings>]>)('settings that differ in %s are not mixed', async (_field, over) => {
    resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map([['a', settings()], ['b', settings(over)]]));
    const windows = await readDeviceWindows(['a', 'b'], now);
    expect(windows.get('a')).toEqual(deviceWindowOf(settings(), now));
    expect(windows.get('b')).toEqual(deviceWindowOf(settings(over), now));
    expect(windows.get('b')).not.toEqual(windows.get('a'));
  });

  it.each([
    ['dayOfWeek', { recurrence: 'weekly', dayOfWeek: 'mon' }, { recurrence: 'weekly', dayOfWeek: 'tue' }],
    ['dayOfMonth', { recurrence: 'monthly', dayOfMonth: 3 }, { recurrence: 'monthly', dayOfMonth: 4 }],
  ] as Array<[string, Partial<Settings>, Partial<Settings>]>)('settings that differ in %s are not mixed', async (_field, a, b) => {
    resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map([['a', settings(a)], ['b', settings(b)]]));
    const windows = await readDeviceWindows(['a', 'b'], now);
    expect(windows.get('b')).toEqual(deviceWindowOf(settings(b), now));
    expect(windows.get('b')).not.toEqual(windows.get('a'));
  });

  // Stored before durations had a limit: open by the evaluator's answer, with a start no search can find.
  const unanswerable = (over: Partial<Settings> = {}) =>
    settings({ id: 'bad-row', recurrence: 'once', windowStart: '0026-06-01T00:00:00', durationHours: 20_000_000, suppressPatching: true, ...over });

  it('one set of settings that cannot be calculated is never open, and the other devices keep their answers', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map([
        ['bad', unanswerable()], ['good', settings()], ['none', null], ['bad-too', unanswerable()], ['other-bad', unanswerable({ id: 'bad-row-2', durationHours: 20_000_001 })],
      ]));
      const windows = await readDeviceWindows(['bad', 'good', 'none', 'bad-too', 'other-bad'], now);

      const neverOpen = { open: null, next: null, timezone: 'America/New_York', suppressPatching: true };
      expect(['bad', 'bad-too', 'other-bad'].map((id) => windows.get(id))).toEqual([neverOpen, neverOpen, neverOpen]);
      expect(windows.get('good')).toEqual(deviceWindowOf(settings(), now));
      expect(windows.get('good')).not.toBeNull();
      expect(windows.get('none')).toBeNull();
      // Once per call, with the ids of the settings rows and no device.
      expect(log).toHaveBeenCalledTimes(1);
      const line = JSON.stringify(log.mock.calls[0]);
      expect(line).toContain('bad-row');
      expect(line).toContain('bad-row-2');
      expect(line).not.toMatch(/bad-too|other-bad|0026/);
    } finally {
      log.mockRestore();
    }
  });

  it('an error of the read still rejects the call', async () => {
    resolveMaintenanceSettingsForDevices.mockRejectedValue(new Error('read failed'));
    await expect(readDeviceWindows(['a'], now)).rejects.toThrow('read failed');
  });

  it('a change to one answer does not reach another device with the same settings', async () => {
    const open = settings({ timezone: 'UTC', windowStart: '11:30' });
    resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map([['a', open], ['b', open]]));
    const windows = await readDeviceWindows(['a', 'b'], now);
    const [a, want] = [windows.get('a')!, deviceWindowOf(open, now)];
    for (const part of [a.open!, a.next!]) {
      part.opensAt.setTime(0);
      part.closesAt.setTime(0);
    }
    a.suppressPatching = true;
    a.open!.closesAt = new Date(1);
    a.next = null;
    expect(windows.get('b')).toEqual(want);
  });

  it('no policy is null, a device that is not visible is absent', async () => {
    resolveMaintenanceSettingsForDevices.mockResolvedValue(new Map([['none', null], ['has', settings()]]));
    const windows = await readDeviceWindows(['none', 'has', 'hidden'], now);
    expect(resolveMaintenanceSettingsForDevices).toHaveBeenCalledWith(['none', 'has', 'hidden']);
    expect(windows.get('none')).toBeNull();
    expect(windows.get('has')).not.toBeNull();
    expect(windows.has('hidden')).toBe(false);
  });
});
