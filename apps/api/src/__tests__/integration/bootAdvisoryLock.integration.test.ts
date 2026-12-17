/**
 * #13656 W4f — the boot lock against a real Postgres: one holder at a time,
 * released with the work and with a dead connection, taken on its own
 * connection and never on the request pool.
 */
import './setup';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { BOOT_LOCK_APPLICATION_NAME, withBootAdvisoryLock } from '../../db/bootAdvisoryLock';

const admin = postgres(process.env.DATABASE_URL ?? '', { max: 2 });
afterAll(async () => { await admin.end({ timeout: 5 }); });

const quiet = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { opened, open };
};

async function holders(name: string): Promise<Array<{ pid: number; app: string }>> {
  const rows = await admin`
    select l.pid, a.application_name as app
    from pg_locks l join pg_stat_activity a on a.pid = l.pid
    where l.locktype = 'advisory' and l.granted
      and l.objid = (hashtextextended(${`breeze:boot-seed:${name}`}, 0)::bigint & 4294967295)::oid`;
  return rows.map((r) => ({ pid: Number(r.pid), app: String(r.app) }));
}

describe('withBootAdvisoryLock (real Postgres)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lets one of two concurrent holders run; the other skips and logs once', async () => {
    const g = gate();
    const log = quiet();
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const first = withBootAdvisoryLock('t-conc', async () => { started(); await g.opened; return 'a'; }, { logger: log });
    await running;
    const second = await withBootAdvisoryLock('t-conc', async () => 'b', { logger: log });
    expect(second).toEqual({ ran: false, reason: 'held' });
    expect(log.log).toHaveBeenCalledTimes(1);
    g.open();
    expect(await first).toMatchObject({ ran: true, value: 'a', locked: true });
  });

  it('releases the lock when the work finishes, and when it throws', async () => {
    await withBootAdvisoryLock('t-rel', async () => 1, { logger: quiet() });
    await expect(withBootAdvisoryLock('t-rel', async () => { throw new Error('x'); }, { logger: quiet() })).rejects.toThrow('x');
    expect(await withBootAdvisoryLock('t-rel', async () => 2, { logger: quiet() })).toMatchObject({ ran: true, value: 2, locked: true });
    expect(await holders('t-rel')).toHaveLength(0);
  });

  it('the lock is released when its holder\'s connection dies', async () => {
    const g = gate();
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const first = withBootAdvisoryLock('t-die', async () => { started(); await g.opened; }, { logger: quiet() });
    await running;
    const [held] = await holders('t-die');
    expect(held).toBeDefined();
    await admin`select pg_terminate_backend(${held!.pid})`;
    // The dead holder's lock is gone: another process now gets it while the first is still "running".
    let got: unknown;
    for (let i = 0; i < 50 && !(got as { ran?: boolean } | undefined)?.ran; i += 1) {
      got = await withBootAdvisoryLock('t-die', async () => 'next', { logger: quiet() });
      if (!(got as { ran: boolean }).ran) await new Promise((r) => setTimeout(r, 100));
    }
    expect(got).toMatchObject({ ran: true, value: 'next', locked: true });
    g.open();
    await first;
  });

  it('the lock never uses the request pool: the holder is the named side connection', async () => {
    let seen: Array<{ pid: number; app: string }> = [];
    await withBootAdvisoryLock('t-conn', async () => { seen = await holders('t-conn'); }, { logger: quiet() });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.app).toBe(BOOT_LOCK_APPLICATION_NAME);
  });

  it('different seed names do not block each other', async () => {
    const g = gate();
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const first = withBootAdvisoryLock('t-a', async () => { started(); await g.opened; }, { logger: quiet() });
    await running;
    expect(await withBootAdvisoryLock('t-b', async () => 1, { logger: quiet() })).toMatchObject({ ran: true, locked: true });
    g.open();
    await first;
  });
});
