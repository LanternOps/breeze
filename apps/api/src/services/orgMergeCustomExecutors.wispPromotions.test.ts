import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { WISP_PROMOTABLE_OP_KEYS } from './orgMergeCustomExecutors';

/**
 * The org merge takes the survivor's `wisp-operation:<org>:<op>` lock for every
 * operation a promotion can name before it revokes (#12956 W03a). That list is
 * kept by hand, so it must equal the operations the table's CHECK admits: an
 * operation admitted by the CHECK but missing here would let a grant in flight
 * escape the merge's revoke.
 */
describe('wisp_operation_promotions: the merge locks every promotable operation', () => {
  it('equals the op keys the table CHECK admits', () => {
    const migration = readFileSync(
      new URL('../../migrations/2027-02-02-140000-wisp-operation-promotions.sql', import.meta.url),
      'utf8',
    );
    const check = /CONSTRAINT\s+wisp_operation_promotions_op_key_chk\s+CHECK\s*\(([\s\S]*?)\),?\s*\n/i.exec(migration);
    expect(check, 'the op key CHECK is present').not.toBeNull();
    const admitted = [...check![1]!.matchAll(/op_key\s*(?:=|IN\s*\()\s*([^)]*)/gi)]
      .flatMap((m) => [...m[1]!.matchAll(/'([^']+)'/g)].map((lit) => lit[1]!));
    expect(admitted.length).toBeGreaterThan(0);
    expect([...WISP_PROMOTABLE_OP_KEYS].sort()).toEqual([...new Set(admitted)].sort());
  });
});
