import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The two marks, as Redis would hold them. */
const store = vi.hoisted(() => ({ mark: null as string | null, owed: {} as Record<string, string>, away: false, owedUnreadable: false, expiries: [] as number[] }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('./redis', () => {
  const guard = () => { if (store.away) throw new Error('away'); };
  return {
    getRedis: () => ({
      get: async () => { guard(); return store.mark; },
      hgetall: async () => { guard(); if (store.owedUnreadable) throw new Error('timed out'); return { ...store.owed }; },
      multi: () => {
        const run: Array<() => void> = [];
        const chain = {
          set: (_key: string, value: string, _ex: string, seconds: number) => { run.push(() => { store.mark = value; store.expiries.push(seconds); }); return chain; },
          del: () => { run.push(() => { store.owed = {}; }); return chain; },
          hset: (_key: string, value: Record<string, string>) => { run.push(() => { store.owed = value; }); return chain; },
          expire: (_key: string, seconds: number) => { run.push(() => { store.expiries.push(seconds); }); return chain; },
          exec: async () => { guard(); run.forEach((step) => step()); },
        };
        return chain;
      },
    }),
  };
});

import { closeScheduleScan, isLateSlot, openScheduleScan } from './scheduleLookback';

const at = (time: string) => new Date(`2026-12-20T${time}.000Z`);
const NOW = at('02:07:20');
const minuteBefore = (n: number) => String(Math.floor(NOW.getTime() / 60_000) - n);
const asked = async (id = 'policy', now = NOW) => (await openScheduleScan('scan', now))(id).map((minute) => minute.toISOString().slice(11, 19));

describe('the minutes a schedule scan answers for', () => {
  beforeEach(() => {
    store.mark = null;
    store.owed = {};
    store.away = false;
    store.owedUnreadable = false;
    store.expiries = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('are its own minute alone when the scan a minute ago ran through', async () => {
    store.mark = minuteBefore(1);
    expect(await asked()).toEqual(['02:07:20']);
  });

  it('are also those since the last scan that ran through, newest first', async () => {
    store.mark = minuteBefore(3);
    expect(await asked()).toEqual(['02:07:20', '02:06:00', '02:05:00']);
  });

  it.each([
    ['is no mark', () => undefined],
    ['is an older mark', () => { store.mark = minuteBefore(600); }],
    ['is an unusable mark', () => { store.mark = 'soon'; }],
    ['is no Redis', () => { store.away = true; }],
  ])('end 15 minutes back when there %s', async (_what, arrange) => {
    arrange();
    const minutes = await asked();
    expect(minutes).toHaveLength(16);
    expect(minutes.at(-1)).toBe('01:52:00');
  });

  it('are never none, also when a second scan runs in the same minute', async () => {
    store.mark = minuteBefore(0);
    expect(await asked()).toEqual(['02:07:20']);
  });

  it('stay open for a schedule that failed, and only for that one, until it is answered or 15 minutes old', async () => {
    store.mark = minuteBefore(1);
    let now = NOW;
    const scanAll = async (failed: string[]) => {
      await closeScheduleScan('scan', now, await openScheduleScan('scan', now), failed);
      now = new Date(now.getTime() + 60_000);
    };
    await scanAll(['broken']);
    await scanAll(['broken']);
    expect(await asked('broken', now)).toEqual(['02:09:20', '02:08:00', '02:07:00']);
    expect(await asked('healthy', now)).toEqual(['02:09:20']);
    await scanAll([]);
    expect(await asked('broken', now)).toEqual(['02:10:20']);

    for (let n = 0; n < 20; n += 1) await scanAll(['broken']);
    expect(await asked('broken', now)).toHaveLength(16);
    expect(new Set(store.expiries)).toEqual(new Set([3600]));
  });

  it('go 15 minutes back when only the first mark can be read, and nothing that is owed gets lost', async () => {
    store.mark = minuteBefore(1);
    store.owed = { broken: minuteBefore(4) };
    store.owedUnreadable = true;
    expect(await asked('broken')).toHaveLength(16);
  });

  it('are not a reason to fail the scan when they cannot be noted', async () => {
    const minutes = await openScheduleScan('scan', NOW);
    store.away = true;
    await expect(closeScheduleScan('scan', NOW, minutes, ['policy'])).resolves.toBeUndefined();
  });

  it('are late only when they are earlier than the scan\'s own', () => {
    expect(isLateSlot(NOW, NOW)).toBe(false);
    expect(isLateSlot(at('02:07:00'), NOW)).toBe(false);
    expect(isLateSlot(at('02:06:59'), NOW)).toBe(true);
  });
});
