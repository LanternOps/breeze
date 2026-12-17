import { afterEach, describe, expect, it, vi } from 'vitest';

// The helper must never touch the request pool: importing it is a failure.
vi.mock('./index', () => {
  throw new Error('bootAdvisoryLock must not import the request pool');
});

const postgresCtor = vi.hoisted(() => vi.fn());
vi.mock('postgres', () => ({ default: postgresCtor }));

import { BOOT_LOCK_APPLICATION_NAME, bootLockKeyText, withBootAdvisoryLock } from './bootAdvisoryLock';

type Row = Record<string, unknown>;

function fakeSide(answers: Array<Row[] | Error>) {
  const queries: string[] = [];
  const side = vi.fn(async (strings: TemplateStringsArray) => {
    queries.push(strings.join('?'));
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next ?? [];
  }) as unknown as ReturnType<typeof vi.fn> & { end: ReturnType<typeof vi.fn> };
  side.end = vi.fn(async () => {});
  return { side, queries };
}

const logger = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('withBootAdvisoryLock', () => {
  afterEach(() => vi.clearAllMocks());

  it('runs the work under the lock, unlocks after it, then closes the connection', async () => {
    const { side, queries } = fakeSide([[{ locked: true, pid: 9 }], [{ pid: 9, released: true }]]);
    const work = vi.fn(async () => 7);
    const log = logger();
    const out = await withBootAdvisoryLock('seed', work, { openClient: () => side as never, logger: log });
    expect(out).toEqual({ ran: true, value: 7, locked: true });
    expect(log.warn).not.toHaveBeenCalled();
    expect(queries[0]).toContain('pg_try_advisory_lock');
    expect(queries[1]).toContain('pg_advisory_unlock');
    expect(side.end).toHaveBeenCalledTimes(1);
  });

  it('a process that does not get the lock skips, logs once, and never fails boot', async () => {
    const { side } = fakeSide([[{ locked: false, pid: 9 }]]);
    const work = vi.fn(async () => 1);
    const log = logger();
    const out = await withBootAdvisoryLock('seed', work, { openClient: () => side as never, logger: log });
    expect(out).toEqual({ ran: false, reason: 'held' });
    expect(work).not.toHaveBeenCalled();
    expect(log.log).toHaveBeenCalledTimes(1);
    expect(side.end).toHaveBeenCalledTimes(1);
  });

  it('skips, never runs unlocked, when the lock cannot be asked for twice, and closes both connections', async () => {
    const { side } = fakeSide([new Error('too many connections'), new Error('too many connections')]);
    const work = vi.fn(async () => 'done');
    const log = logger();
    const out = await withBootAdvisoryLock('seed', work, { openClient: () => side as never, logger: log });
    expect(out).toEqual({ ran: false, reason: 'unavailable' });
    expect(work).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(side.end).toHaveBeenCalledTimes(2);
  });

  it('takes the lock on the retry when the first connection attempt fails', async () => {
    const { side } = fakeSide([new Error('too many connections'), [{ locked: true, pid: 9 }], [{ pid: 9, released: true }]]);
    const work = vi.fn(async () => 'done');
    const out = await withBootAdvisoryLock('seed', work, { openClient: () => side as never, logger: logger() });
    expect(out).toEqual({ ran: true, value: 'done', locked: true });
  });

  it('skips when the connection cannot even be constructed', async () => {
    const work = vi.fn(async () => 'done');
    const out = await withBootAdvisoryLock('seed', work, {
      openClient: () => { throw new Error('bad url'); },
      logger: logger(),
    });
    expect(out).toEqual({ ran: false, reason: 'unavailable' });
    expect(work).not.toHaveBeenCalled();
  });

  it('unlocks and closes when the work throws, and rethrows the error', async () => {
    const { side, queries } = fakeSide([[{ locked: true, pid: 9 }], [{ pid: 9, released: true }]]);
    const boom = new Error('seed failed');
    await expect(
      withBootAdvisoryLock('seed', async () => { throw boom; }, { openClient: () => side as never, logger: logger() }),
    ).rejects.toBe(boom);
    expect(queries[1]).toContain('pg_advisory_unlock');
    expect(side.end).toHaveBeenCalledTimes(1);
  });

  it('closes the connection even when the unlock fails', async () => {
    const { side } = fakeSide([[{ locked: true, pid: 9 }], new Error('connection terminated')]);
    const out = await withBootAdvisoryLock('seed', async () => 1, { openClient: () => side as never, logger: logger() });
    expect(out).toMatchObject({ ran: true, locked: true });
    expect(side.end).toHaveBeenCalledTimes(1);
  });

  it('warns when the release ran on another session than the lock (a pooler, or a reconnect)', async () => {
    const { side } = fakeSide([[{ locked: true, pid: 9 }], [{ pid: 12, released: true }]]);
    const log = logger();
    await withBootAdvisoryLock('seed', async () => 1, { openClient: () => side as never, logger: log });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('warns when the unlock reports the lock was not held', async () => {
    const { side } = fakeSide([[{ locked: true, pid: 9 }], [{ pid: 9, released: false }]]);
    const log = logger();
    await withBootAdvisoryLock('seed', async () => 1, { openClient: () => side as never, logger: log });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('opens its own single, never-recycled connection named for the lock, not the request pool', async () => {
    const { side } = fakeSide([[{ locked: true, pid: 9 }], [{ pid: 9, released: true }]]);
    postgresCtor.mockReturnValue(side);
    await withBootAdvisoryLock('seed', async () => 1, { logger: logger() });
    expect(postgresCtor).toHaveBeenCalledTimes(1);
    const options = postgresCtor.mock.calls[0]![1] as Record<string, unknown>;
    expect(options).toMatchObject({
      max: 1,
      idle_timeout: 0,
      max_lifetime: 0,
      connection: { application_name: BOOT_LOCK_APPLICATION_NAME },
    });
  });

  it('namespaces the key text so a seed name cannot collide with another lock user', () => {
    expect(bootLockKeyText('seed')).toBe('breeze:boot-seed:seed');
  });
});
