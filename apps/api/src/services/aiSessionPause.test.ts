import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: vi.fn(),
  updated: vi.fn(),
  set: vi.fn(),
  isolated: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  captureException: vi.fn(),
}));
vi.mock('../db', () => ({
  withSystemDbAccessContextIsolated: h.isolated,
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: () => h.rows() }) }) }),
    update: () => ({ set: (v: unknown) => { h.set(v); return { where: () => ({ returning: () => h.updated() }) }; } }),
  },
}));
vi.mock('./sentry', () => ({ captureException: h.captureException }));

import { applyStoredPause, readStoredPause, setLivePause, storePause } from './aiSessionPause';

const ID = '11111111-1111-4111-8111-111111111111';

beforeEach(() => { vi.clearAllMocks(); });

describe('readStoredPause', () => {
  it('reads paused and running from the row', async () => {
    h.rows.mockResolvedValueOnce([{ pausedAt: new Date() }]);
    expect(await readStoredPause(ID)).toBe('paused');
    h.rows.mockResolvedValueOnce([{ pausedAt: null }]);
    expect(await readStoredPause(ID)).toBe('running');
  });

  it('a failed read is unknown, reported, and stays inside its own savepoint', async () => {
    const failure = new Error('db down');
    h.rows.mockRejectedValueOnce(failure);
    expect(await readStoredPause(ID)).toBe('unknown');
    expect(h.isolated).toHaveBeenCalledTimes(1);
    expect(h.captureException).toHaveBeenCalledWith(failure);
  });

  it('a session row that cannot be seen is unknown, not running', async () => {
    h.rows.mockResolvedValueOnce([]);
    expect(await readStoredPause(ID)).toBe('unknown');
  });

  it('reads again when a pause was saved in this process during the read', async () => {
    h.rows.mockImplementationOnce(async () => {
      setLivePause([], true);
      return [{ pausedAt: null }];
    });
    h.rows.mockResolvedValueOnce([{ pausedAt: new Date() }]);
    expect(await readStoredPause(ID)).toBe('paused');
    expect(h.rows).toHaveBeenCalledTimes(2);
  });

  it('gives up as unknown rather than returning an answer that may be stale', async () => {
    h.rows.mockImplementation(async () => {
      setLivePause([], true);
      return [{ pausedAt: null }];
    });
    expect(await readStoredPause(ID)).toBe('unknown');
    h.rows.mockReset();
  });
});

describe('storePause', () => {
  it('writes a time to pause and clears it to resume', async () => {
    h.updated.mockResolvedValue([{ id: ID }]);
    await storePause(ID, 'org-1', true);
    expect(h.set).toHaveBeenLastCalledWith({ pausedAt: expect.any(Date) });
    await storePause(ID, 'org-1', false);
    expect(h.set).toHaveBeenLastCalledWith({ pausedAt: null });
  });

  it('throws when no row was written: a pause that was not saved is never reported as saved', async () => {
    h.updated.mockResolvedValueOnce([]);
    await expect(storePause(ID, 'org-1', true)).rejects.toThrow(/not saved/);
  });
});

describe('applyStoredPause: the store may tighten a live session, never loosen a pause a person set', () => {
  it.each([
    ['running', false, undefined, false, false],
    ['paused', false, undefined, true, false],
    ['unknown', false, undefined, true, true],
    // Set on the live session before its row is committed, or by a person here.
    ['running', true, false, true, false],
    ['unknown', true, false, true, false],
    ['paused', true, true, true, false],
    // Only an unreadable store paused it, and the store can be read again.
    ['running', true, true, false, false],
    ['unknown', true, true, true, true],
  ] as const)('%s onto isPaused=%s unknown=%s', (stored, isPaused, pauseStateUnknown, wantPaused, wantUnknown) => {
    const session = { isPaused, pauseStateUnknown };
    applyStoredPause(session, stored);
    expect(session.isPaused).toBe(wantPaused);
    expect(session.pauseStateUnknown ?? false).toBe(wantUnknown);
  });
});
