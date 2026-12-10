import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// A stand-in for a database transaction: after a failed statement every later
// statement in the same transaction fails, until the transaction ends. Each
// isolated context is its own transaction.
const state = vi.hoisted(() => ({ aborted: false, depth: 0, isolated: 0 }));
vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
  withSystemDbAccessContextIsolated: vi.fn(async (fn: () => Promise<unknown>) => {
    state.isolated += 1;
    state.depth += 1;
    const outer = state.aborted;
    state.aborted = false;
    try {
      return await fn();
    } finally {
      state.depth -= 1;
      state.aborted = outer;
    }
  }),
}));

import {
  reportTransientSecretHolders,
  transientRedisTargetLine,
} from './secretRotationTransientHolders';

const dialect = new PgDialect();

function executor(failOn: string) {
  return {
    execute: vi.fn(async (query: any) => {
      if (state.aborted) throw new Error('current transaction is aborted, commands ignored until end of transaction block');
      const { sql } = dialect.sqlToQuery(query);
      if (sql.includes('to_regclass')) return [{ present: true }];
      if (sql.includes(failOn)) {
        state.aborted = true;
        throw new Error('canceling statement due to statement timeout');
      }
      return [{ live: 4, old: 1 }];
    }),
  };
}

describe('transient secret holder report', () => {
  beforeEach(() => {
    state.aborted = false;
    state.depth = 0;
    state.isolated = 0;
  });

  it('a failed database count does not fail the next one', async () => {
    const reports = await reportTransientSecretHolders({ executor: executor('device_commands'), redis: null, activeKeyId: 'new' });
    const commands = reports.find((r) => r.name === 'device_commands.payload')!;
    const intents = reports.find((r) => r.name === 'action_intents.result')!;
    expect(commands).toMatchObject({ status: 'not_counted' });
    expect(commands.reason).toContain('statement timeout');
    expect(intents).toMatchObject({ status: 'counted', liveItems: 4, oldKeyItems: 1 });
  });

  it('runs each database count in its own context and reads Redis outside any', async () => {
    const scanDepths: number[] = [];
    const redis = {
      scan: vi.fn(async () => { scanDepths.push(state.depth); return ['0', []] as [string, string[]]; }),
      mget: vi.fn(async () => []),
    };
    const reports = await reportTransientSecretHolders({ executor: executor('no-such-table'), redis, activeKeyId: 'new' });
    expect(reports.filter((r) => r.status === 'counted').map((r) => r.name)).toEqual([
      'device_commands.payload',
      'action_intents.result',
      'redis:sso:pendinglink',
      'redis:pending-reg',
    ]);
    expect(state.isolated).toBe(2);
    expect(scanDepths.length).toBeGreaterThan(0);
    expect(scanDepths.every((depth) => depth === 0)).toBe(true);
  });
});

describe('transientRedisTargetLine', () => {
  it('names the host, port and database counted, and nothing else', () => {
    const line = transientRedisTargetLine({ host: 'redis', port: 6379, db: 2, password: 'hunter2', username: 'default' } as never);
    expect(line).toBe('[secret-rotation] Transient Redis records were read from redis:6379, database 2.');
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('default');
  });

  it('names a socket path when Redis is reached through one', () => {
    expect(transientRedisTargetLine({ path: '/run/redis.sock', db: 0 }))
      .toBe('[secret-rotation] Transient Redis records were read from /run/redis.sock, database 0.');
  });

  it('defaults an unset port and database the way the client does', () => {
    expect(transientRedisTargetLine({ host: 'localhost' }))
      .toBe('[secret-rotation] Transient Redis records were read from localhost:6379, database 0.');
  });

  it('says so when no Redis is reachable', () => {
    expect(transientRedisTargetLine(null)).toBe('[secret-rotation] Transient Redis records were not read: no Redis is reachable from this run.');
  });
});
