/**
 * deviceMatchesFilters (#13870): one statement evaluates up to
 * DEVICE_FILTER_CHUNK_SIZE of a device's filters, and a chunk that fails is
 * evaluated again one filter at a time, so an error belongs to one filter.
 * The answers themselves are proven against real Postgres in
 * groupMembership.parity.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared/types/filters';

const dbMock = vi.hoisted(() => ({
  /**
   * One entry per filter statement: `branches` is the number of filters it
   * answers (1 for the single-filter select), `sql`/`params` its rendering.
   */
  statements: [] as Array<{ branches: number; sql: string; params: unknown[] }>,
  /** Timeout bookkeeping statements, rendered. */
  bookkeeping: [] as Array<{ sql: string; params: unknown[] }>,
  /** Called per filter statement; returns rows or throws. */
  respond: (_statement: { branches: number; sql: string; params: unknown[] }): unknown[] => [],
}));
vi.mock('../db', async () => {
  const { PgDialect: Dialect } = await import('drizzle-orm/pg-core');
  const dialect = new Dialect();
  const run = (statement: { branches: number; sql: string; params: unknown[] }) => {
    dbMock.statements.push(statement);
    return dbMock.respond(statement);
  };
  const tx: Record<string, unknown> = {
    execute: async (q: unknown) => {
      const rendered = dialect.sqlToQuery(q as never);
      if (/ union all /i.test(rendered.sql)) {
        return run({ branches: rendered.sql.split(/ union all /i).length, ...rendered });
      }
      dbMock.bookkeeping.push(rendered);
      return [{ prior_ms: '2000' }];
    },
    select: () => {
      let where: unknown;
      const chain: Record<string, unknown> = {};
      for (const m of ['from', 'limit']) chain[m] = () => chain;
      chain.where = (clause: unknown) => { where = clause; return chain; };
      (chain as { then: unknown }).then = (resolve: (rows: unknown[]) => unknown, reject: (e: unknown) => unknown) => {
        try { return resolve(run({ branches: 1, ...dialect.sqlToQuery(where as never) })); } catch (error) { return reject(error); }
      };
      return chain;
    },
  };
  tx.transaction = async (cb: (t: typeof tx) => unknown) => cb(tx);
  return { db: { transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) } };
});

import {
  DEVICE_FILTER_CHUNK_SIZE,
  FILTER_QUERY_TIMEOUT_MS,
  FilterQueryTimeoutError,
  FilterValueError,
  deviceMatchesFilters,
} from './filterEngine';

const hostIs = (value: string): FilterConditionGroup =>
  ({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value }] }) as FilterConditionGroup;
const filters = (n: number, prefix = 'k') =>
  Array.from({ length: n }, (_, i) => ({ key: `${prefix}${i}`, filter: hostIs(`${prefix}${i}`) }));
/** The rows a chunk returns when the filters at these indexes match. */
const rowWith = (_statement: unknown, matchingIndexes: number[]) => matchingIndexes.map((k) => ({ k }));
const chunkStatements = () => dbMock.statements.filter((s) => s.branches > 1);
const singleStatements = () => dbMock.statements.filter((s) => s.branches === 1);

beforeEach(() => {
  dbMock.statements = [];
  dbMock.bookkeeping = [];
  dbMock.respond = () => [];
  vi.restoreAllMocks();
});

describe('deviceMatchesFilters', () => {
  it('evaluates up to DEVICE_FILTER_CHUNK_SIZE filters per statement, in input order', async () => {
    expect(DEVICE_FILTER_CHUNK_SIZE).toBe(25);
    const input = filters(60);
    // Every chunk answers "the filter at index 1 of this chunk matches".
    dbMock.respond = (s) => rowWith(s, [1]);
    const result = await deviceMatchesFilters('device-1', input);
    expect(dbMock.statements.map((s) => s.branches)).toEqual([25, 25, 10]);
    expect([...result.matched]).toEqual(['k1', 'k26', 'k51']);
    expect(result.failed.size).toBe(0);
  });

  it('each filter is its own branch with the single-filter WHERE: device, status scope, filter, limit 1', async () => {
    await deviceMatchesFilters('device-1', filters(3), { excludeDecommissioned: true });
    const chunk = dbMock.statements[0]!;
    const branches = chunk.sql.split(/ union all /i);
    expect(branches).toHaveLength(3);
    branches.forEach((branch, i) => {
      expect(branch).toMatch(new RegExp(`^\\(select ${i} as k from "devices" where \\("devices"\\."id" = \\$\\d+ and "devices"\\."status" <> \\$\\d+ and "devices"\\."hostname" = \\$\\d+\\) limit 1\\)$`));
    });
    expect(chunk.params).toEqual(['device-1', 'decommissioned', 'k0', 'device-1', 'decommissioned', 'k1', 'device-1', 'decommissioned', 'k2']);
    await deviceMatchesFilters('device-1', filters(3));
    expect(dbMock.statements[1]!.sql).not.toContain('"status"');
  });

  it('each chunk runs under the single-filter statement limit, not a multiple of it', async () => {
    await deviceMatchesFilters('device-1', filters(DEVICE_FILTER_CHUNK_SIZE * 2));
    const limits = dbMock.bookkeeping.filter((q) => q.sql.includes("set_config('statement_timeout'"));
    expect(limits).toHaveLength(2);
    for (const limit of limits) expect(limit.params).toEqual([`${FILTER_QUERY_TIMEOUT_MS}ms`]);
  });

  it('a device with no row (gone or removed) matches nothing', async () => {
    dbMock.respond = () => [];
    const result = await deviceMatchesFilters('device-1', filters(5));
    expect(result.matched.size).toBe(0);
    expect(result.failed.size).toBe(0);
  });

  it('a failed chunk is evaluated one filter at a time; only the failing filter is reported', async () => {
    const error = Object.assign(new Error('invalid regular expression'), { code: '2201B' });
    const input = filters(4);
    dbMock.respond = (s) => {
      if (s.branches > 1) throw error;
      // Per filter: k2 fails, k1 and k3 match.
      const { params } = s;
      if (params.includes('k2')) throw error;
      return params.includes('k1') || params.includes('k3') ? [{ id: 'device-1' }] : [];
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await deviceMatchesFilters('device-1', input);
    expect(chunkStatements()).toHaveLength(1);
    expect(singleStatements()).toHaveLength(4);
    expect([...result.matched].sort()).toEqual(['k1', 'k3']);
    expect([...result.failed.keys()]).toEqual(['k2']);
    expect(result.failed.get('k2')).toBe(error);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('2201B');
  });

  it('the fallback warning carries the Postgres message, not the statement or its parameters', async () => {
    const cause = Object.assign(new Error('invalid regular expression: parentheses () not balanced'), { code: '2201B' });
    const wrapped = Object.assign(new Error('Failed query: select ... params: secret-value'), { cause });
    dbMock.respond = (s) => { if (s.branches > 1) throw wrapped; return []; };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await deviceMatchesFilters('device-1', filters(2));
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toContain('2201B invalid regular expression: parentheses () not balanced');
    expect(message).not.toContain('secret-value');
  });

  it('a failure in a later chunk falls back for that chunk only', async () => {
    const error = Object.assign(new Error('bad'), { code: '22P02' });
    dbMock.respond = (s) => {
      if (s.branches > 1) {
        if (s.params.includes('k30')) throw error;
        return rowWith(s, [0]);
      }
      return s.params.includes('k31') ? [{ id: 'device-1' }] : [];
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await deviceMatchesFilters('device-1', filters(40));
    expect(dbMock.statements.map((s) => s.branches)).toEqual([25, 15, ...Array(15).fill(1)]);
    expect([...result.matched]).toEqual(['k0', 'k31']);
    expect(result.failed.size).toBe(0);
  });

  it('a branch index the chunk did not send is an error, not a match', async () => {
    dbMock.respond = () => [{ k: 7 }];
    await expect(deviceMatchesFilters('device-1', filters(3))).rejects.toThrow(/unexpected branch index 7/);
  });

  it('a chunk cancelled by its time limit falls back the same way', async () => {
    const cancelled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    dbMock.respond = (s) => {
      if (s.branches > 1) throw cancelled;
      return s.params.includes('k0') ? [{ id: 'device-1' }] : [];
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await deviceMatchesFilters('device-1', filters(3));
    expect([...result.matched]).toEqual(['k0']);
    expect(result.failed.size).toBe(0);
  });

  it('a filter the engine refuses to compile is reported alone, and the rest still share one statement', async () => {
    const bad = { key: 'bad', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'Windows' }] } as FilterConditionGroup };
    dbMock.respond = (s) => rowWith(s, [0]);
    const result = await deviceMatchesFilters('device-1', [filters(1, 'a')[0]!, bad, ...filters(2, 'b')]);
    expect(dbMock.statements.map((s) => s.branches)).toEqual([3]);
    expect(result.failed.get('bad')).toBeInstanceOf(FilterValueError);
    expect([...result.matched]).toEqual(['a0']);
  });

  it('one filter uses the single-filter statement', async () => {
    dbMock.respond = () => [{ id: 'device-1' }];
    const result = await deviceMatchesFilters('device-1', filters(1));
    expect(singleStatements()).toHaveLength(1);
    expect(chunkStatements()).toHaveLength(0);
    expect([...result.matched]).toEqual(['k0']);
  });

  it('no filters issue no statement', async () => {
    const result = await deviceMatchesFilters('device-1', []);
    expect(dbMock.statements).toHaveLength(0);
    expect(result.matched.size + result.failed.size).toBe(0);
  });

  it('refuses duplicate keys before any statement', async () => {
    await expect(deviceMatchesFilters('device-1', [...filters(2), filters(1)[0]!])).rejects.toThrow(/duplicate key k0/);
    expect(dbMock.statements).toHaveLength(0);
  });

  it('a timeout in the per-filter fallback is reported as FilterQueryTimeoutError for that filter', async () => {
    const cancelled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    dbMock.respond = (s) => {
      if (s.branches > 1 || s.params.includes('k1')) throw cancelled;
      return [];
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await deviceMatchesFilters('device-1', filters(2));
    expect([...result.failed.keys()]).toEqual(['k1']);
    expect(result.failed.get('k1')).toBeInstanceOf(FilterQueryTimeoutError);
  });
});
