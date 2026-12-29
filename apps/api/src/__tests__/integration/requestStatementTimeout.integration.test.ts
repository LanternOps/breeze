/**
 * The request statement limit against real Postgres.
 *
 * `src/db/accessContextGucs.test.ts` proves the prologue the app SENDS carries
 * `set_config('statement_timeout', …, true)`. This file proves what Postgres
 * DOES with it: the limit is in force for the transaction (and its
 * savepoints), a statement that runs longer is cancelled with an error
 * `isStatementTimeoutError` recognises, and the limit is transaction-local, so
 * it never leaks onto the pooled connection for the next, unbounded, user.
 * `withResolvedRequestDbAccessContext` carries it through the resolve phase
 * and the narrowed work alike.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  db,
  systemDbAccessContext,
  withDbAccessContext,
  withDbTransaction,
  withRequestDbAccessContext,
  withResolvedRequestDbAccessContext,
  withSystemDbAccessContext,
} from '../../db';
import { isStatementTimeoutError } from '../../db/requestStatementTimeout';

const hasDatabase = Boolean(process.env.DATABASE_URL || process.env.DATABASE_URL_APP);
const describeIf = hasDatabase ? describe : describe.skip;

const KNOB = 'DB_REQUEST_STATEMENT_TIMEOUT_MS';
const originalKnob = process.env[KNOB];

type SettingRow = { value: string; pid: number };

async function readSetting(): Promise<SettingRow> {
  const rows = (await db.execute(
    sql`select current_setting('statement_timeout') as value, pg_backend_pid() as pid`,
  )) as unknown as SettingRow[];
  return rows[0]!;
}

const ctx = () => systemDbAccessContext('requestStatementTimeoutTest');

describeIf('request statement limit (live database)', () => {
  afterEach(() => {
    if (originalKnob === undefined) delete process.env[KNOB];
    else process.env[KNOB] = originalKnob;
  });

  it('is in force inside the bounded transaction, cancels a longer statement, and does not leak to the pooled connection', async () => {
    // (b) before: an unbounded context sees no limit.
    const before = await withSystemDbAccessContext(readSetting, 'requestStatementTimeoutTest');
    expect(before.value).toBe('0');

    // (a) inside the bounded context the limit reads back, and a statement that
    // runs longer is cancelled with a statement-timeout error.
    let boundedPid = -1;
    let caught: unknown;
    try {
      await withDbAccessContext(
        ctx(),
        async () => {
          const inside = await readSetting();
          boundedPid = inside.pid;
          expect(inside.value).toBe('1s');
          await db.execute(sql`select pg_sleep(3)`);
        },
        { statementTimeoutMs: 1_000 },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught, 'pg_sleep(3) under a 1 s limit must reject').toBeDefined();
    expect(isStatementTimeoutError(caught)).toBe(true);
    expect(boundedPid).toBeGreaterThan(0);

    // (b) after: the limit was transaction-local. Sample a few unbounded
    // contexts; every one sees no limit, including the connection the bounded
    // transaction ran on whenever the pool hands it back.
    const after: SettingRow[] = [];
    for (let i = 0; i < 5; i += 1) {
      after.push(await withSystemDbAccessContext(readSetting, 'requestStatementTimeoutTest'));
    }
    for (const row of after) expect(row.value).toBe('0');
  });

  it('a nested withDbTransaction (savepoint) inside the bounded context sees the same limit', async () => {
    const nested = await withDbAccessContext(
      ctx(),
      () => withDbTransaction(async () => (await readSetting()).value),
      { statementTimeoutMs: 1_000 },
    );
    expect(nested).toBe('1s');
  });

  it('withRequestDbAccessContext applies DB_REQUEST_STATEMENT_TIMEOUT_MS', async () => {
    process.env[KNOB] = '2000';
    expect((await withRequestDbAccessContext(ctx(), readSetting)).value).toBe('2s');
  });

  it('withRequestDbAccessContext with DB_REQUEST_STATEMENT_TIMEOUT_MS=0 leaves it unbounded', async () => {
    process.env[KNOB] = '0';
    expect((await withRequestDbAccessContext(ctx(), readSetting)).value).toBe('0');
  });

  it('withResolvedRequestDbAccessContext applies the limit to the resolve phase and to the narrowed work', async () => {
    process.env[KNOB] = '2000';
    let inResolve = '';
    const inFn = await withResolvedRequestDbAccessContext(
      async () => {
        inResolve = (await readSetting()).value;
        return { context: ctx(), value: null };
      },
      async () => (await readSetting()).value,
    );
    expect(inResolve).toBe('2s');
    expect(inFn).toBe('2s');
  });

  it('withResolvedRequestDbAccessContext with DB_REQUEST_STATEMENT_TIMEOUT_MS=0 leaves both phases unbounded', async () => {
    process.env[KNOB] = '0';
    let inResolve = '';
    const inFn = await withResolvedRequestDbAccessContext(
      async () => {
        inResolve = (await readSetting()).value;
        return { context: ctx(), value: null };
      },
      async () => (await readSetting()).value,
    );
    expect(inResolve).toBe('0');
    expect(inFn).toBe('0');
  });
});
