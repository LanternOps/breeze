/**
 * Policies can evaluate the caller's tenant context once per statement. Each
 * change to a policy's stored text is recorded in
 * public.breeze_policy_predicate_ledger, which only the table owner may touch.
 */
import './setup';
import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { ensureAppRole } from '../../db/ensureAppRole';

describe('policy predicate ledger', () => {
  it('the policy ledger is owner-only after the boot grants run', async () => {
    await ensureAppRole();

    const privRows = (await db.execute(sql`
      SELECT
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'SELECT') AS select,
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'INSERT') AS insert,
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'UPDATE') AS update,
        has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'DELETE') AS delete
    `)) as unknown as Array<{ select: boolean; insert: boolean; update: boolean; delete: boolean }>;
    const privs = privRows[0];
    expect(privs).toEqual({ select: false, insert: false, update: false, delete: false });

    const rlsRows = (await db.execute(sql`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
        FROM pg_class
       WHERE oid = 'public.breeze_policy_predicate_ledger'::regclass
    `)) as unknown as Array<{ enabled: boolean; forced: boolean }>;
    const rls = rlsRows[0];
    expect(rls).toEqual({ enabled: true, forced: true });
  });
});
