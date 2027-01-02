import { describe, expect, it, vi } from 'vitest';
import { findMade, holds } from './findMade';
import { ReadRefusedError } from './outcomeCheck';

const NOW = Date.parse('2026-10-21T08:00:00Z');
const at = (ms: number) => new Date(ms).toISOString();
const answer = (data: unknown, { total, date, status = 200 }: { total?: number; date?: string; status?: number } = {}) =>
  new Response(JSON.stringify({ data, pagination: { total } }), { status, headers: date ? { Date: date } : {} });
const named = (row: { name?: string; createdAt?: string | null }) => row.name === 'Main';

describe('findMade', () => {
  it('takes the row of this press, not an older one with the same name', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const older = { id: 'a', name: 'Main', createdAt: at(NOW - 3_600_000) };
    const made = { id: 'b', name: 'Main', createdAt: at(NOW + 100) };
    await expect(findMade({ pressedAt: NOW, read: async () => answer([older]), fits: named })).resolves.toBeNull();
    await expect(findMade({ pressedAt: NOW, read: async () => answer([older, made]), fits: named })).resolves.toEqual(made);
  });

  it('goes by the clock of the server when the one of the computer is wrong', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW + 7_200_000); // two hours fast
    const read = async () => answer([{ id: 'b', name: 'Main', createdAt: at(NOW) }], { date: new Date(NOW).toUTCString() });
    await expect(findMade({ pressedAt: NOW + 7_200_000, read, fits: named })).resolves.toMatchObject({ id: 'b' });
  });

  it('reads every page, or the first one of a list that starts with the newest', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const read = vi.fn(async (page: number) => answer(page === 2 ? [{ id: 'b', name: 'Main', createdAt: at(NOW) }] : [{ id: 'x' }], { total: 101 }));
    await expect(findMade({ pressedAt: NOW, read, fits: named })).resolves.toMatchObject({ id: 'b' });
    read.mockClear();
    await expect(findMade({ pressedAt: NOW, read, fits: named, newestFirst: true })).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('throws for a list that cannot be read: that is not "not there"', async () => {
    await expect(findMade({ pressedAt: NOW, read: async () => answer([], { status: 503 }), fits: named })).rejects.toThrow();
    await expect(findMade({ pressedAt: NOW, read: async () => answer('no list'), fits: named })).rejects.toThrow();
  });

  it.each([403, 404])('says that the list may not be read (%i), so that the check ends', async (status) => {
    await expect(findMade({ pressedAt: NOW, read: async () => answer([], { status }), fits: named })).rejects.toBeInstanceOf(ReadRefusedError);
  });
});

describe('holds', () => {
  const row = { url: 'https://a.example.com', note: null, events: ['b', 'a'], address: { city: 'Utrecht', line1: '' }, days: 7 };
  it.each([
    ['the same', { url: 'https://a.example.com', days: '7' }, true],
    ['an empty field that is stored as nothing', { note: '' }, true],
    ['a list in another order', { events: ['a', 'b'] }, true],
    ['a field that the row does not say', { ttl: 5 }, true],
    ['a part that is the same', { address: { city: 'Utrecht ', line1: undefined } }, true],
    ['another value', { url: 'https://b.example.com' }, false],
    ['a longer list', { events: ['a', 'b', 'c'] }, false],
    ['a part that is different', { address: { city: 'Zeist' } }, false],
  ])('%s', (_, sent, expected) => { expect(holds(row, sent)).toBe(expected); });
});
