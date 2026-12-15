import { describe, expect, it } from 'vitest';
import { advanceScheduleCursor, initialScheduleCursor, readScheduleCursor, scheduleCursorHolds } from './scheduleCursor';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const KEY = '2026-12-15T06:15@UTC';
const NEXT = '2026-12-16T06:15@UTC';

describe('flow schedule cursors', () => {
  it('a v1 flow (no trigger id) keeps the plain key it always stored', () => {
    expect(readScheduleCursor(KEY, null)).toBe(KEY);
    expect(readScheduleCursor(null, null)).toBeNull();
    expect(advanceScheduleCursor(KEY, null, NEXT)).toBe(NEXT);
    expect(initialScheduleCursor([{ triggerId: null, key: KEY }])).toBe(KEY);
    expect(initialScheduleCursor([{ triggerId: null, key: null }])).toBeNull();
  });

  it('each v2 trigger has its own key, and advancing one leaves the other', () => {
    const start = initialScheduleCursor([{ triggerId: A, key: KEY }, { triggerId: B, key: null }]);
    expect(readScheduleCursor(start, A)).toBe(KEY);
    expect(readScheduleCursor(start, B)).toBeNull();
    const next = advanceScheduleCursor(start, B, NEXT);
    expect(readScheduleCursor(next, A)).toBe(KEY);
    expect(readScheduleCursor(next, B)).toBe(NEXT);
  });

  it('a v2 flow with no current occurrence stores nothing', () => {
    expect(initialScheduleCursor([{ triggerId: A, key: null }])).toBeNull();
    expect(initialScheduleCursor([])).toBeNull();
  });

  it.each([KEY, 'null', '[]', '"x"', '{bad', '{"a":1}'])('a stored value that is not a trigger map (%s) reads as no key', (stored) => {
    expect(readScheduleCursor(stored, A)).toBeNull();
    expect(readScheduleCursor(advanceScheduleCursor(stored, A, NEXT), A)).toBe(NEXT);
  });

  it('never reads an inherited property as a key', () => {
    expect(readScheduleCursor('{}', 'constructor')).toBeNull();
  });

  it('holds: any trigger (or the plain key) is on that occurrence', () => {
    expect(scheduleCursorHolds(KEY, KEY)).toBe(true);
    expect(scheduleCursorHolds(null, KEY)).toBe(false);
    const map = advanceScheduleCursor(null, B, KEY);
    expect(scheduleCursorHolds(map, KEY)).toBe(true);
    expect(scheduleCursorHolds(map, NEXT)).toBe(false);
  });
});
