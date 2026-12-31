import { describe, expect, it } from 'vitest';
import { stableEventId } from './eventIds';

describe('stableEventId', () => {
  it('is a UUID the bus accepts, and the same for the same parts', () => {
    const id = stableEventId('ticket-outbox', 7, 'ticket', null, new Date('2027-03-01T00:00:00Z'));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableEventId('ticket-outbox', 7, 'ticket', undefined, '2027-03-01T00:00:00.000Z')).toBe(id);
  });

  it('keeps kinds, parts and their borders apart', () => {
    const ids = [
      stableEventId('a', 'bc'), stableEventId('ab', 'c'), stableEventId('a', 'b', 'c'), stableEventId('a', 'c', 'b'),
      stableEventId('a', 'bc', null), stableEventId('a', 1), stableEventId('a', '1'),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });
});
