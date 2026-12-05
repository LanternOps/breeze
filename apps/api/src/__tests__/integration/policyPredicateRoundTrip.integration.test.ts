/**
 * Every tenant policy that calls public.breeze_has_org_access can be switched
 * to the form that evaluates the caller's tenant context once per statement
 * and back again, and comes back byte for byte. The sweep runs over the real
 * catalog, one table per transaction, and rolls every transaction back.
 */
import './setup';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres, { type Sql } from 'postgres';
import {
  PolicyPredicateCheckError,
  roundTripEveryPolicy,
  runtimePolicyEmitters,
  type UnsupportedCall,
} from '../../db/policyPredicateChecks';

const DATABASE_URL = process.env.DATABASE_URL!;

// Expected to be empty; each entry names the follow-up that removes it.
const KNOWN_UNSUPPORTED: UnsupportedCall[] = [];

const ONE_ARG = 'public.breeze_has_org_access(uuid)';
const THREE_ARG = 'public.breeze_has_org_access(uuid,text,uuid[])';

interface CatalogState {
  oneArg: number;
  threeArg: number;
  ledgerRows: number;
}

async function catalogState(client: Sql): Promise<CatalogState> {
  return client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    const [row] = await tx<{ one_arg: number; three_arg: number; ledger_rows: number }[]>`
      SELECT
        (SELECT count(DISTINCT d.objid)::int FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_policy'::regclass
            AND d.refclassid = 'pg_catalog.pg_proc'::regclass
            AND d.refobjid = ${ONE_ARG}::regprocedure) AS one_arg,
        (SELECT count(DISTINCT d.objid)::int FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_policy'::regclass
            AND d.refclassid = 'pg_catalog.pg_proc'::regclass
            AND d.refobjid = ${THREE_ARG}::regprocedure) AS three_arg,
        (SELECT count(*)::int FROM public.breeze_policy_predicate_ledger) AS ledger_rows
    `;
    return { oneArg: row!.one_arg, threeArg: row!.three_arg, ledgerRows: row!.ledger_rows };
  });
}

describe('policy predicate checks over the real catalog', () => {
  let owner: Sql;

  beforeAll(() => {
    // One connection, so the lock check below looks at the backend the sweep used.
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner.end();
  });

  it('every org-access policy survives old -> new -> old byte for byte', async () => {
    const before = await catalogState(owner);

    const started = performance.now();
    const report = await roundTripEveryPolicy(owner);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.info(
      `round trip: ${report.tables} tables, ${report.policies} policies, ${report.converted} converted, `
      + `${report.unsupported.length} unsupported, ${report.failures.length} failures, ${seconds} s`,
    );

    const after = await catalogState(owner);
    const [backend] = await owner<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const heldLocks = await owner<{ relation: string }[]>`
      SELECT relation::regclass::text AS relation
        FROM pg_catalog.pg_locks
       WHERE pid = ${backend!.pid} AND locktype = 'relation' AND mode = 'AccessExclusiveLock'
    `;

    expect(report.policies).toBeGreaterThan(1000); // the sweep saw the real catalog
    expect(report.failures).toEqual([]);
    expect(report.unsupported).toEqual(KNOWN_UNSUPPORTED);
    expect(report.converted + report.unsupported.length).toBe(report.policies);
    // Nothing persists: the same policies depend on each form, the ledger
    // holds the same rows, and the sweep's backend holds no table lock.
    expect(after).toEqual(before);
    expect(heldLocks).toEqual([]);
  }, 600_000);

  it('a table list limits the sweep to those tables', async () => {
    const report = await roundTripEveryPolicy(owner, { tables: ['public.devices', 'public.organizations'] });
    expect(report.tables).toBe(2);
    expect(report.failures).toEqual([]);
    expect(report.converted).toBe(report.policies);
  });

  it('a table list naming a relation that does not exist is refused', async () => {
    const refusal = roundTripEveryPolicy(owner, { tables: ['public.no_such_table_here'] });
    await expect(refusal).rejects.toBeInstanceOf(PolicyPredicateCheckError);
    await expect(refusal).rejects.toThrow(/no_such_table_here/);
  });

  it('a table another session holds is reported as a lock failure, not waited on', async () => {
    const holder = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.begin(async (tx) => {
      await tx`LOCK TABLE ONLY public.devices IN ACCESS SHARE MODE`;
      locked();
      await released;
    });
    try {
      await isLocked;
      const report = await roundTripEveryPolicy(owner, { tables: ['public.devices'] });
      expect(report.tables).toBe(1);
      expect(report.failures).toEqual([
        expect.objectContaining({ table: 'public.devices', stage: 'per_statement', sqlstate: '55P03' }),
      ]);
    } finally {
      release();
      await holding;
      await holder.end();
    }
  }, 60_000);

  it('runtime policy emitters are the known set', async () => {
    expect(await runtimePolicyEmitters(owner)).toEqual([
      'breeze_converge_metric_rollup_rls(text)',
      'breeze_converge_topology_interface_sample_rls(text)',
    ]);
  });
});
