/**
 * The device run ledger guard on the migrated database.
 *
 * deviceRunLedger.contract.test.ts reads the Drizzle schema, so a table that
 * exists only in a migration would pass it. This suite applies the same
 * detector and the same reviewed list to pg_catalog. A partition counts as its
 * parent. The rule and its limits are in the header of the contract test.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import {
  findDeviceRunLedgers, ledgerProblems, REVIEWED_LEDGERS, type TableDescription,
} from '../helpers/deviceRunLedger';
import { getTestDb } from './setup';

type Executor = { execute: (query: SQL) => PromiseLike<unknown> };

/** Tables and partitioned tables of `public`, without partitions. */
async function describeDatabase(executor: Executor): Promise<TableDescription[]> {
  return await executor.execute(sql`
    SELECT c.relname AS name,
           (SELECT coalesce(json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, NULL))), '[]')
              FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
           (SELECT coalesce(json_agg(parent.relname), '[]')
              FROM pg_constraint k JOIN pg_class parent ON parent.oid = k.confrelid
             WHERE k.conrelid = c.oid AND k.contype = 'f') AS "references"
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p')
       AND NOT c.relispartition
     ORDER BY c.relname`) as TableDescription[];
}

class Rollback extends Error {}

describe('device run ledgers in the migrated database', () => {
  it('are exactly the reviewed ones', async () => {
    const found = findDeviceRunLedgers(await describeDatabase(getTestDb()));
    expect(found).toEqual(expect.arrayContaining(['fleet_remediation_run_targets', 'software_removal_run_targets']));
    const problems = ledgerProblems(found, REVIEWED_LEDGERS, 'database');
    if (problems.length > 0) expect.fail(problems.join('\n\n'));
  });

  it('include tables that exist only in SQL, and a partition counts as its parent', async () => {
    let found: string[] = [];
    // Rolled back, so no other suite ever sees these tables.
    await expect(getTestDb().transaction(async (tx) => {
      await tx.execute(sql`CREATE TABLE synthetic_ledger_sweeps (id uuid PRIMARY KEY)`);
      await tx.execute(sql`
        CREATE TABLE synthetic_ledger_by_key (
          id uuid PRIMARY KEY, origin uuid REFERENCES synthetic_ledger_sweeps (id),
          target_device_uuid uuid NOT NULL, status text NOT NULL)`);
      await tx.execute(sql`
        CREATE TABLE synthetic_ledger_split (
          run_id uuid NOT NULL, device_id uuid NOT NULL, state text NOT NULL, created_on date NOT NULL
        ) PARTITION BY RANGE (created_on)`);
      await tx.execute(sql`
        CREATE TABLE synthetic_ledger_split_2026 PARTITION OF synthetic_ledger_split
          FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`);
      found = findDeviceRunLedgers(await describeDatabase(tx));
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);

    expect(found.filter((name) => name.startsWith('synthetic_ledger'))).toEqual([
      'synthetic_ledger_by_key', 'synthetic_ledger_split',
    ]);
  });
});
