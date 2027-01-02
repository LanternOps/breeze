import { describe, expect, it, vi } from 'vitest';
import { PgDialect, type PgSelect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { readSeriesPartnerGroupIds } from './partnerGroups';

const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const GROUP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function fakeTx(rows: Array<{ id: string }>) {
  const where: SQL[] = [];
  const select = vi.fn(() => {
    const chain = {
      from: () => chain,
      where: (condition: SQL) => {
        where.push(condition);
        return Promise.resolve(rows);
      },
    };
    return chain as unknown as PgSelect;
  });
  return { tx: { select } as never, select, where };
}

describe('readSeriesPartnerGroupIds (#13138 ruling R1)', () => {
  it('reads nothing for no ids or only malformed ids', async () => {
    const { tx, select } = fakeTx([]);
    expect(await readSeriesPartnerGroupIds([], PARTNER_ID, tx)).toEqual(new Set());
    expect(await readSeriesPartnerGroupIds(['g', 'not-a-uuid'], PARTNER_ID, tx)).toEqual(new Set());
    expect(select).not.toHaveBeenCalled();
  });

  it("returns the partner's own partner-wide groups, lower-cased, from one read bound to partner_id and org_id IS NULL", async () => {
    const { tx, select, where } = fakeTx([{ id: GROUP_A.toUpperCase() }]);
    const ids = await readSeriesPartnerGroupIds([GROUP_A.toUpperCase(), GROUP_A, GROUP_B, 'g'], PARTNER_ID, tx);
    expect(ids).toEqual(new Set([GROUP_A]));
    expect(select).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(where[0]!);
    expect(query.sql).toContain('"org_id" is null');
    expect(query.sql).toContain('"partner_id" = $');
    expect(query.params).toEqual([GROUP_A, GROUP_B, PARTNER_ID]);
  });
});
