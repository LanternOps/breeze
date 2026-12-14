import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { isLiveTenantOrg } from './partnerFanoutOrgs';

const ORG = '11111111-1111-4111-8111-111111111111';

function executorAnswering(rows: unknown[]) {
  const execute = vi.fn(async (_query: SQL) => rows);
  return { executor: { execute }, compiled: () => new PgDialect().sqlToQuery(execute.mock.calls[0]![0]) };
}

describe('isLiveTenantOrg', () => {
  it('asks, for the one org, whether it and its partner are live, through the executor it is given', async () => {
    const { executor, compiled } = executorAnswering([{ live: true }]);

    await expect(isLiveTenantOrg(executor, ORG)).resolves.toBe(true);

    expect(executor.execute).toHaveBeenCalledTimes(1);
    const { sql, params } = compiled();
    expect(params).toContain(ORG);
    expect(sql).toContain('"organizations"."deleted_at" is null');
    expect(sql).toContain('"organizations"."status" in (');
    expect(params).toEqual(expect.arrayContaining(['active', 'trial']));
    expect(sql).toContain(`"partners"."status" = 'active'`);
    expect(sql).toContain('"partners"."deleted_at" IS NULL');
  });

  it.each([
    ['the check answers false', [{ live: false }]],
    ['the check returns no row', []],
  ])('is false when %s', async (_label, rows) => {
    const { executor } = executorAnswering(rows);
    await expect(isLiveTenantOrg(executor, ORG)).resolves.toBe(false);
  });
});
