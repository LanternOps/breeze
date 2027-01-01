import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ahead: [] as Array<{ windowId: string }>, where: vi.fn() }));
vi.mock('../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: (condition: unknown) => { h.where(condition); return Promise.resolve(h.ahead); } }) }),
  },
}));

import { occurrenceStatusNow, withStatusNow } from './maintenanceWindowStatus';

const NOW = new Date('2027-01-10T12:00:00Z');
const PAST = new Date('2027-01-10T11:59:59Z');
const LATER = new Date('2027-01-10T13:00:00Z');

describe('the status of a standalone window as it is read', () => {
  beforeEach(() => {
    h.ahead = [];
    h.where.mockClear();
  });

  it('a window past its end is completed, one that is open or ahead keeps its status', async () => {
    const read = await withStatusNow([
      { id: 'over', recurrence: 'once', status: 'scheduled', endTime: PAST },
      { id: 'open', recurrence: 'once', status: 'scheduled', endTime: LATER },
      { id: 'ends-now', recurrence: 'once', status: 'scheduled', endTime: NOW },
    ], NOW);
    expect(read.map((w) => [w.id, w.status])).toEqual([
      ['over', 'completed'], ['open', 'scheduled'], ['ends-now', 'scheduled'],
    ]);
  });

  it('a cancelled window stays cancelled', async () => {
    expect((await withStatusNow([{ id: 'w', recurrence: 'once', status: 'cancelled', endTime: PAST }], NOW))[0]!.status).toBe('cancelled');
    expect(h.where).not.toHaveBeenCalled();
  });

  it('a recurring window has not ended while one of its occurrences is still to come', async () => {
    h.ahead = [{ windowId: 'weekly' }];
    const read = await withStatusNow([
      { id: 'weekly', recurrence: 'weekly', status: 'scheduled', endTime: PAST },
      { id: 'once', recurrence: 'once', status: 'scheduled', endTime: PAST },
    ], NOW);
    expect(read.map((w) => w.status)).toEqual(['scheduled', 'completed']);
  });

  it('a one-time window ends at its own end, also when its occurrence was made for a longer time', async () => {
    h.ahead = [{ windowId: 'shortened' }];
    const read = await withStatusNow([{ id: 'shortened', recurrence: 'once', status: 'scheduled', endTime: PAST }], NOW);
    expect(read[0]!.status).toBe('completed');
  });

  it('asks for occurrences only when a window is past its own end', async () => {
    await withStatusNow([{ id: 'open', recurrence: 'once', status: 'scheduled', endTime: LATER }], NOW);
    expect(h.where).not.toHaveBeenCalled();
  });

  it('an occurrence past its end is completed, also one that was started by hand and never ended', () => {
    expect(occurrenceStatusNow({ status: 'scheduled', endTime: PAST }, NOW)).toBe('completed');
    expect(occurrenceStatusNow({ status: 'active', endTime: PAST }, NOW)).toBe('completed');
    expect(occurrenceStatusNow({ status: 'active', endTime: LATER }, NOW)).toBe('active');
    expect(occurrenceStatusNow({ status: 'cancelled', endTime: PAST }, NOW)).toBe('cancelled');
  });
});
