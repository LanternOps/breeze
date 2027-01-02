import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));

import { runLogoutHooks } from '../../stores/logoutHooks';
import { getPartnerMe, sharedRead } from './sharedRead';

const later = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

beforeEach(() => { vi.clearAllMocks(); runLogoutHooks(); });

describe('sharedRead', () => {
  it('who asks while the read is under way gets its answer; who asks after it starts a new one', async () => {
    const first = later<string>();
    const read = vi.fn(() => first.promise);
    const both = [sharedRead('/a', read), sharedRead('/a', read)];
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve('one');
    expect(await Promise.all(both)).toEqual(['one', 'one']);
    read.mockResolvedValue('two');
    expect(await sharedRead('/a', read)).toBe('two');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('different addresses never share', async () => {
    const read = vi.fn((answer: string) => Promise.resolve(answer));
    expect(await Promise.all([sharedRead('/a?orgId=1', () => read('1')), sharedRead('/a?orgId=2', () => read('2'))])).toEqual(['1', '2']);
  });

  it('a failure reaches everyone who waited, and not the next question', async () => {
    const first = later<string>();
    const read = vi.fn(() => first.promise);
    const both = Promise.allSettled([sharedRead('/a', read), sharedRead('/a', read)]);
    first.reject(new Error('offline'));
    expect((await both).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    read.mockResolvedValue('fine');
    expect(await sharedRead('/a', read)).toBe('fine');
  });

  it('a read that throws at once is a failed read', async () => {
    await expect(sharedRead('/a', () => { throw new Error('no window'); })).rejects.toThrow('no window');
    expect(await sharedRead('/a', async () => 'fine')).toBe('fine');
  });

  it('the next person who signs in never gets the answer of the one before', async () => {
    const before = later<string>();
    void sharedRead('/a', () => before.promise);
    runLogoutHooks();
    const now = later<string>();
    const mine = sharedRead('/a', () => now.promise);
    before.resolve('theirs');
    await before.promise;
    // The old read ending does not open the slot of the new one.
    const again = vi.fn(async () => 'third');
    void sharedRead('/a', again);
    expect(again).not.toHaveBeenCalled();
    now.resolve('mine');
    expect(await mine).toBe('mine');
  });
});

describe('getPartnerMe', () => {
  it('reads the body once for everyone; a refusal and a body that is no JSON have none', async () => {
    const body = vi.fn(async () => ({ status: 'active' }));
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: body });
    const answers = await Promise.all([getPartnerMe(), getPartnerMe()]);
    expect(answers[0]).toEqual({ ok: true, status: 200, data: { status: 'active' } });
    expect(answers[1]).toBe(answers[0]);
    expect(body).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 404, json: body });
    expect(await getPartnerMe()).toEqual({ ok: false, status: 404, data: null });
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error('html'); } });
    expect(await getPartnerMe()).toEqual({ ok: true, status: 200, data: null });
  });
});
