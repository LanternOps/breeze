/**
 * #6096 residual 3 — `SecurityPostureFilter` had no device-id axis, so
 * `get_security_posture` had to fetch a `limit`-bounded page for the WHOLE org
 * and drop the out-of-scope rows afterwards. No leak, but the limit applied
 * before the narrowing, so a device-bound run could get an empty/short page
 * while its own device sat past the cut. The filter now narrows in SQL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const captured: { wheres: unknown[]; limit?: number } = { wheres: [] };

vi.mock('../db', () => {
  const builder = {
    from: () => builder,
    where: (w: unknown) => {
      captured.wheres.push(w);
      return builder;
    },
    as: (name: string) => ({ _: { alias: name }, ...builder }),
    innerJoinLateral: () => builder,
    orderBy: () => builder,
    limit: (n: number) => {
      captured.limit = n;
      return builder;
    },
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
  };
  return {
    db: { select: vi.fn(() => builder) },
    runOutsideDbContext: vi.fn((fn: any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbAccessContext: vi.fn(async (_c: unknown, fn: () => Promise<unknown>) => fn()),
  };
});

import { db } from '../db';
import { listLatestSecurityPosture } from './securityPosture';

const dialect = new PgDialect();

beforeEach(() => {
  vi.clearAllMocks();
  captured.wheres = [];
  captured.limit = undefined;
});

describe('listLatestSecurityPosture — deviceIds filter', () => {
  it('binds the allowed device ids into the snapshot query', async () => {
    await listLatestSecurityPosture({ orgIds: ['org-1'], deviceIds: ['dev-1'], limit: 50 });
    // The last where is the page query; the first one only finds a device's newest row.
    const { sql, params } = dialect.sqlToQuery(captured.wheres.at(-1) as never);
    expect(sql).toContain('"devices"."id" in ($2)');
    expect(params.slice(0, 2)).toEqual(['org-1', 'dev-1']);
    // ...and the page limit is applied to the ALREADY-narrowed set.
    expect(captured.limit).toBe(50);
  });

  it('adds no device predicate for an unrestricted caller', async () => {
    await listLatestSecurityPosture({ orgIds: ['org-1'], limit: 50 });
    const { sql, params } = dialect.sqlToQuery(captured.wheres.at(-1) as never);
    expect(sql).toMatch(/^\("devices"\."org_id" in \(\$1\) and /);
    expect(sql).not.toMatch(/"devices"\."id" in/);
    expect(params[0]).toBe('org-1');
  });

  it('returns nothing, without querying, for an empty allowlist', async () => {
    const rows = await listLatestSecurityPosture({ orgIds: ['org-1'], deviceIds: [] });
    expect(rows).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });
});
