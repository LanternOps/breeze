/**
 * Policies can evaluate the caller's tenant context once per statement. Each
 * change to a policy's stored text is recorded in
 * public.breeze_policy_predicate_ledger, which only the table owner may touch.
 */
import './setup';
import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { db } from '../../db';
import { ensureAppRole } from '../../db/ensureAppRole';

const DATABASE_URL = process.env.DATABASE_URL;
const DATABASE_URL_APP = process.env.DATABASE_URL_APP;
const itIfApp = DATABASE_URL && DATABASE_URL_APP ? it : it.skip;

const LEDGER_GUARD_MESSAGE =
  'breeze_policy_predicate_ledger is owner-managed; the request role cannot write it';
const PROBE_TABLE = 'ppr_ledger_guard_probe';

type Outcome = { code: string | undefined; message: string } | 'succeeded';

// Runs one write as breeze_app in system scope and always rolls it back, so a
// write that is wrongly allowed leaves nothing behind.
async function appWriteOutcome(
  app: Sql,
  write: (tx: TransactionSql) => Promise<unknown>,
): Promise<Outcome> {
  const rolledBack = new Error('roll back');
  try {
    await app.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await write(tx);
      throw rolledBack;
    });
  } catch (err) {
    if (err === rolledBack) return 'succeeded';
    const e = err as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
  return 'succeeded';
}

async function appPrivileges(client: Sql) {
  const rows = await client<{ select: boolean; insert: boolean; update: boolean; delete: boolean; truncate: boolean }[]>`
    SELECT
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'SELECT') AS select,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'INSERT') AS insert,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'UPDATE') AS update,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'DELETE') AS delete,
      has_table_privilege('breeze_app', 'public.breeze_policy_predicate_ledger', 'TRUNCATE') AS truncate
  `;
  return { ...rows[0]! };
}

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

  itIfApp('a breeze_app session cannot write the ledger even while it holds table grants', async () => {
    const owner = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    const app = postgres(DATABASE_URL_APP!, { max: 1, onnotice: () => {} });
    try {
      // The boot grant pass briefly gives breeze_app every table before the
      // re-revoke runs; reproduce that window.
      await owner`
        GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE
           ON public.breeze_policy_predicate_ledger TO breeze_app
      `;

      // The owner writes the ledger in system scope. The row also gives the
      // row-level UPDATE and DELETE attempts below something to hit.
      const ownerInserted = await owner.begin(async (tx) => {
        await tx`SELECT set_config('breeze.scope', 'system', true)`;
        return tx`
          INSERT INTO public.breeze_policy_predicate_ledger (table_schema, table_name, policy_name, state)
          VALUES ('public', ${PROBE_TABLE}, 'probe_policy', 'per_row')
        `;
      });
      expect(ownerInserted.count).toBe(1);

      const outcomes = {
        insert: await appWriteOutcome(app, (tx) => tx`
          INSERT INTO public.breeze_policy_predicate_ledger (table_schema, table_name, policy_name, state)
          VALUES ('public', ${PROBE_TABLE}, 'probe_policy_app', 'per_row')
        `),
        update: await appWriteOutcome(app, (tx) => tx`
          UPDATE public.breeze_policy_predicate_ledger
             SET attempts = attempts + 1
           WHERE table_name = ${PROBE_TABLE}
        `),
        delete: await appWriteOutcome(app, (tx) => tx`
          DELETE FROM public.breeze_policy_predicate_ledger WHERE table_name = ${PROBE_TABLE}
        `),
        truncate: await appWriteOutcome(app, (tx) => tx`TRUNCATE public.breeze_policy_predicate_ledger`),
      };
      const refused = { code: '42501', message: LEDGER_GUARD_MESSAGE };
      expect(outcomes).toEqual({ insert: refused, update: refused, delete: refused, truncate: refused });
    } finally {
      await owner.begin(async (tx) => {
        await tx`SELECT set_config('breeze.scope', 'system', true)`;
        await tx`DELETE FROM public.breeze_policy_predicate_ledger WHERE table_name = ${PROBE_TABLE}`;
      });
      await owner`REVOKE ALL ON public.breeze_policy_predicate_ledger FROM breeze_app`;
      const privsAfter = await appPrivileges(owner);
      await app.end();
      await owner.end();
      expect(privsAfter).toEqual({ select: false, insert: false, update: false, delete: false, truncate: false });
    }
  });
});
