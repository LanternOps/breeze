import { describe, expect, it } from 'vitest';
import { parkedEntryCopy } from './parkedEntryCopy';
import type { NeedsAttentionRow, QueuedWriteKind } from '../../services/timeEntryQueue';

// Local times: the technician reads these off to log the time again.
const local = (day: number, hour: number) => new Date(2026, 5, day, hour, 0).toISOString();
const row = (kind: QueuedWriteKind, payload: Record<string, unknown>, message = 'endedAt: A time entry can be at most 24 hours long'): NeedsAttentionRow => ({
  write: { id: 'w1', kind, payload, queuedAt: local(10, 16), attempts: 0 },
  status: 400, message, failedAt: local(10, 17),
});

describe('parkedEntryCopy', () => {
  it('says when the work was, how long it took and why it was refused', () => {
    expect(parkedEntryCopy(row('create', { startedAt: local(8, 9), endedAt: local(10, 16), description: 'Server migration' }))).toEqual({
      when: 'Mon 8 Jun, 09:00 to Wed 10 Jun, 16:00 (55h 00m)',
      description: 'Server migration',
      reason: 'endedAt: A time entry can be at most 24 hours long',
    });
  });

  it('gives the time of a stop, whose start only the server has', () => {
    expect(parkedEntryCopy(row('closeEntry', { id: 'E', endedAt: local(10, 16) })).when).toBe('Timer stopped Wed 10 Jun, 16:00');
  });

  it('gives the start alone when the phone could not measure the time', () => {
    expect(parkedEntryCopy(row('create', { startedAtWall: local(8, 9) })).when).toBe('Started Mon 8 Jun, 09:00');
  });

  it('always has a time and a reason to show', () => {
    expect(parkedEntryCopy(row('create', { startedAt: 'soon' }, ''))).toEqual({
      when: 'Saved on this phone Wed 10 Jun, 16:00', description: null, reason: 'The server refused this entry.',
    });
  });
});
