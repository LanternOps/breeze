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
import { catalogState, ONE_ARG, THREE_ARG } from './policyPredicateCatalog';

const DATABASE_URL = process.env.DATABASE_URL!;

// Expected to be empty; each entry names the follow-up that removes it.
const KNOWN_UNSUPPORTED: UnsupportedCall[] = [];

const LOCK_PROBE = 'public.pprt_lock_probe';

// Counted from pg_depend independently of the checker's own target query.
async function dependentCoverage(client: Sql): Promise<{ policies: number; tables: number }> {
  const [row] = await client<{ policies: number; tables: number }[]>`
    SELECT count(DISTINCT p.oid)::int AS policies, count(DISTINCT p.polrelid)::int AS tables
      FROM pg_catalog.pg_depend d
      JOIN pg_catalog.pg_policy p ON p.oid = d.objid
     WHERE d.classid = 'pg_catalog.pg_policy'::regclass
       AND d.refclassid = 'pg_catalog.pg_proc'::regclass
       AND d.refobjid IN (${ONE_ARG}::regprocedure, ${THREE_ARG}::regprocedure)
  `;
  return row!;
}

describe('policy predicate checks over the real catalog', () => {
  let owner: Sql;

  beforeAll(() => {
    // One connection, so the lock check below looks at the backend the sweep used.
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner.unsafe(`DROP TABLE IF EXISTS ${LOCK_PROBE}`);
    await owner.end();
  });

  it('every org-access policy survives old -> new -> old byte for byte', async () => {
    const before = await catalogState(owner);
    const coverage = await dependentCoverage(owner);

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
    // Every policy that depends on either form, on every kind of relation.
    expect({ policies: report.policies, tables: report.tables }).toEqual(coverage);
    expect(report.failures).toEqual([]);
    expect(report.unsupported).toEqual(KNOWN_UNSUPPORTED);
    expect(report.converted + report.unsupported.length).toBe(report.policies);
    // Nothing persists: the same policies depend on each form with the same
    // stored text, the ledger holds the same rows with the same contents, and
    // the sweep's backend holds no table lock.
    expect(after).toEqual(before);
    expect(heldLocks).toEqual([]);
  }, 600_000);

  it('a table list limits the sweep to those tables', async () => {
    const report = await roundTripEveryPolicy(owner, {
      tables: [
        'public.devices', 'public.organizations', 'public.device_custom_field_values', 'public.device_patches',
        'public.discovered_assets', 'public.snmp_devices', 'public.network_monitors', 'public.discovery_jobs',
        'public.discovery_profiles', 'public.sites', 'public.alerts', 'public.tickets', 'public.device_vulnerabilities',
        'public.device_hardware', 'public.device_network', 'public.device_group_memberships', 'public.remote_sessions',
        'public.security_status', 'public.script_executions', 'public.device_reliability',
        'public.user_notifications',
        'public.security_posture_snapshots', 'public.security_threats', 'public.backup_jobs',
        'public.elevation_requests', 'public.sensitive_data_findings', 'public.security_agent_device_status',
        'public.automation_policy_compliance', 'public.device_patch_compliance', 'public.ai_agent_runs',
        'public.device_software_inventory_state',
      ],
    });
    expect(report.tables).toBe(31);
    // Four policies on each table call the helper, on network_monitors, user_notifications and ai_agent_runs one.
    expect(report.policies).toBe(28 * 4 + 3);
    expect(report.failures).toEqual([]);
    expect(report.converted).toBe(report.policies);
  });

  it('every table the start-up pass lists survives old -> new -> old byte for byte', async () => {
    const before = await catalogState(owner);
    const rows = await owner<{ t: string }[]>`
      SELECT format('%I.%I', n.nspname, c.relname) AS t
        FROM unnest(public.breeze_policy_predicate_canary_tables()) AS l(oid)
        JOIN pg_catalog.pg_class c ON c.oid = l.oid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       ORDER BY 1`;
    const listed = rows.map((r) => r.t);
    expect(listed).toEqual(expect.arrayContaining([
      'public.organizations', 'public.device_custom_field_values', 'public.device_patches',
      'public.discovered_assets', 'public.snmp_devices', 'public.network_monitors', 'public.discovery_jobs',
      'public.discovery_profiles', 'public.sites', 'public.alerts', 'public.tickets', 'public.device_vulnerabilities',
      'public.device_hardware', 'public.device_network', 'public.device_group_memberships', 'public.remote_sessions',
      'public.security_status', 'public.script_executions', 'public.device_reliability',
      'public.user_notifications',
      'public.security_posture_snapshots', 'public.security_threats', 'public.backup_jobs',
      'public.elevation_requests', 'public.sensitive_data_findings', 'public.security_agent_device_status',
      'public.automation_policy_compliance', 'public.device_patch_compliance', 'public.ai_agent_runs',
      'public.device_software_inventory_state',
    ]));
    const report = await roundTripEveryPolicy(owner, { tables: listed });
    expect(report.tables).toBe(listed.length);
    expect(report.failures).toEqual([]);
    expect(report.unsupported).toEqual([]);
    expect(report.converted).toBe(report.policies);
    expect(await catalogState(owner)).toEqual(before);
  }, 120_000);

  it('a table list naming a relation that does not exist is refused', async () => {
    const refusal = roundTripEveryPolicy(owner, { tables: ['public.no_such_table_here'] });
    await expect(refusal).rejects.toBeInstanceOf(PolicyPredicateCheckError);
    await expect(refusal).rejects.toThrow(/no_such_table_here/);
  });

  it('a table list naming a relation with no org-access policy is refused', async () => {
    const refusal = roundTripEveryPolicy(owner, { tables: ['public.organizations', 'pg_catalog.pg_class'] });
    await expect(refusal).rejects.toBeInstanceOf(PolicyPredicateCheckError);
    await expect(refusal).rejects.toThrow(/pg_catalog\.pg_class/);
  });

  it('a table another session holds is reported as a lock failure, not waited on', async () => {
    // A table of its own, in the one-argument form, so the forward step is the
    // first to lock it.
    await owner.unsafe(`
      DROP TABLE IF EXISTS ${LOCK_PROBE};
      CREATE TABLE ${LOCK_PROBE} (id integer, org_id uuid);
      ALTER TABLE ${LOCK_PROBE} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p_select ON ${LOCK_PROBE} FOR SELECT USING (public.breeze_has_org_access(org_id));
    `);
    const holder = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ONLY ${LOCK_PROBE} IN ACCESS SHARE MODE`);
      locked();
      await released;
    });
    try {
      await isLocked;
      const report = await roundTripEveryPolicy(owner, { tables: [LOCK_PROBE] });
      expect(report.tables).toBe(1);
      expect(report.failures).toEqual([
        expect.objectContaining({ table: LOCK_PROBE, stage: 'per_statement', sqlstate: '55P03' }),
      ]);
    } finally {
      release();
      await holding;
      await holder.end();
      await owner.unsafe(`DROP TABLE IF EXISTS ${LOCK_PROBE}`);
    }
  }, 60_000);

  it('runtime policy emitters are the known set', async () => {
    expect(await runtimePolicyEmitters(owner)).toEqual([
      'breeze_converge_metric_rollup_rls(text)',
      'breeze_converge_topology_interface_sample_rls(text)',
    ]);
  });
});
