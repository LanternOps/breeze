/**
 * Migrations alone leave every org-access policy in the form the migrations
 * create; only the start-up pass converts the listed tables. Checked on a
 * disposable database migrated by the real autoMigrate() with no pass, plus
 * the harness contract on the shared integration database: the harness runs
 * the same pass after migrating, so every listed table is converted there.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dependentRelations, ONE_ARG, THREE_ARG } from './policyPredicateCatalog';
import {
  canary, createMigratedScratchDatabase, holdLocks, ledgerCount, remainingIn, type Hold, type ScratchDatabase,
} from './policyPredicateScratchDatabase';

const SUMMARY = /^breeze_policy_predicates_converge: (\d+) tables converted, (\d+) tables skipped, (\d+) tables remaining$/;
const THREE_ARG_CALL =
  'public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids()))';

// With the number of policies on each that call the org-access helper.
const EARLIER_TABLES = [
  { table: 'public.discovered_assets', policies: 4 },
  { table: 'public.snmp_devices', policies: 4 },
  { table: 'public.network_monitors', policies: 1 },
  { table: 'public.discovery_jobs', policies: 4 },
  { table: 'public.discovery_profiles', policies: 4 },
  { table: 'public.sites', policies: 4 },
  { table: 'public.alerts', policies: 4 },
  { table: 'public.tickets', policies: 4 },
  { table: 'public.device_vulnerabilities', policies: 4 },
  { table: 'public.device_hardware', policies: 4 },
  { table: 'public.device_network', policies: 4 },
  { table: 'public.device_group_memberships', policies: 4 },
  { table: 'public.remote_sessions', policies: 4 },
  { table: 'public.security_status', policies: 4 },
  { table: 'public.script_executions', policies: 4 },
  { table: 'public.device_reliability', policies: 4 },
  { table: 'public.user_notifications', policies: 1 },
];
// The tables THIS_LIST adds to PREVIOUS_LIST.
const ADDED_TABLES = [
  { table: 'public.security_posture_snapshots', policies: 4 },
  { table: 'public.security_threats', policies: 4 },
  { table: 'public.backup_jobs', policies: 4 },
  { table: 'public.elevation_requests', policies: 4 },
  { table: 'public.sensitive_data_findings', policies: 4 },
  { table: 'public.security_agent_device_status', policies: 4 },
  { table: 'public.automation_policy_compliance', policies: 4 },
  { table: 'public.device_patch_compliance', policies: 4 },
  { table: 'public.ai_agent_runs', policies: 1 },
  { table: 'public.device_software_inventory_state', policies: 4 },
];
const MIGRATIONS = path.join(__dirname, '../../../migrations');
const PREVIOUS_LIST = '2027-03-05-160500-policy-predicate-canary-tables-6.sql';
const THIS_LIST = '2027-03-06-123000-policy-predicate-canary-security-backup.sql';

let scratch: ScratchDatabase;

// Every policy of the added tables: name, command, kind, roles and stored
// text.
async function addedPolicies(): Promise<string[]> {
  return scratch.owner.begin(async (tx) => {
    await tx`SET LOCAL search_path = pg_catalog, pg_temp`;
    const rows = await tx<{ line: string }[]>`
      SELECT concat_ws(chr(31), p.polrelid::regclass::text, p.polname, p.polcmd, p.polpermissive, p.polroles::text,
                       coalesce(pg_get_expr(p.polqual, p.polrelid), '<none>'),
                       coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '<none>')) AS line
        FROM pg_policy p
       WHERE p.polrelid = ANY (${ADDED_TABLES.map((x) => x.table)}::text[]::regclass[])
       ORDER BY 1`;
    return rows.map((r) => r.line);
  });
}

// What a conversion must leave alone: the name, command, kind (permissive or
// restrictive) and roles of every policy on every table the pass lists. The
// roles are names, in order; PUBLIC has no role row.
async function listedPolicyAttributes(): Promise<Array<Record<string, unknown>>> {
  const rows = await scratch.owner<Array<Record<string, unknown>>>`
    SELECT p.polrelid::regclass::text AS "table", p.polname AS policy, p.polcmd AS command, p.polpermissive AS permissive,
           ARRAY(SELECT coalesce(r.rolname, 'PUBLIC') FROM unnest(p.polroles) AS x(oid)
                   LEFT JOIN pg_roles r ON r.oid = x.oid ORDER BY 1)::text[] AS roles
      FROM pg_policy p
     WHERE p.polrelid = ANY (public.breeze_policy_predicate_canary_tables()::oid[])
     ORDER BY 1, 2`;
  return rows.map((r) => ({ ...r }));
}

beforeAll(async () => {
  scratch = await createMigratedScratchDatabase('breeze_test_policy_fresh');
}, 600_000);

afterAll(async () => {
  await scratch?.drop();
}, 60_000);

describe('a database migrated with no start-up pass', () => {
  it('migrations alone convert nothing', async () => {
    expect(await dependentRelations(scratch.owner, THREE_ARG)).toEqual([]);
    expect((await dependentRelations(scratch.owner, ONE_ARG)).length).toBeGreaterThan(0);
    expect(await remainingIn(scratch.owner, await canary(scratch.owner))).toBeGreaterThan(0);
    expect(await remainingIn(scratch.owner, ['public.device_custom_field_values'])).toBe(4);
    expect(await remainingIn(scratch.owner, ['public.organizations'])).toBe(4);
    expect(await remainingIn(scratch.owner, ['public.device_patches'])).toBe(4);
    for (const { table, policies } of [...EARLIER_TABLES, ...ADDED_TABLES]) {
      expect(await remainingIn(scratch.owner, [table]), table).toBe(policies);
    }
    expect(await ledgerCount(scratch.owner)).toBe(0);
  });

  it('a per_row pass with no list attempts an unlogged table and never a temporary or other-schema one', async () => {
    // Nothing in this database is in the statement-context form except the
    // three fixtures below, so a pass with no list has exactly these to visit.
    await scratch.owner.unsafe(`
      CREATE SCHEMA ppf_other;
      CREATE TABLE ppf_other.ppf_t (id integer, org_id uuid);
      ALTER TABLE ppf_other.ppf_t ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON ppf_other.ppf_t USING (${THREE_ARG_CALL});
      CREATE UNLOGGED TABLE public.ppf_unlogged (id integer, org_id uuid);
      ALTER TABLE public.ppf_unlogged ENABLE ROW LEVEL SECURITY;
      CREATE POLICY p ON public.ppf_unlogged USING (${THREE_ARG_CALL});
    `);
    const caller = postgres(scratch.url, { max: 1, onnotice: (n) => { notices.push(String(n.message)); } });
    const notices: string[] = [];
    const holds: Hold[] = [];
    try {
      await caller.unsafe(`
        CREATE TEMP TABLE ppf_tmp (id integer, org_id uuid);
        ALTER TABLE ppf_tmp ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p ON ppf_tmp USING (${THREE_ARG_CALL});
      `);
      const [temp] = await caller<{ name: string }[]>`
        SELECT format('%I.%I', n.nspname, c.relname) AS name
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.oid = 'pg_temp.ppf_tmp'::regclass`;
      // A reader on both: an attempt on either would be skipped with 55P03.
      holds.push(await holdLocks(scratch.url, [temp!.name, 'ppf_other.ppf_t']));

      notices.length = 0;
      await caller.unsafe("CALL public.breeze_policy_predicates_converge(NULL, 'per_row')");
      expect(notices).toEqual([expect.stringMatching(SUMMARY)]);
      const [, converted, skipped, remaining] = SUMMARY.exec(notices[0]!)!;
      expect({ converted, skipped, remaining }).toEqual({ converted: '1', skipped: '0', remaining: '0' });

      const [forms] = await caller<{ temp: string[]; other: string[]; unlogged: string[] }[]>`
        SELECT
          (SELECT coalesce(array_agg(d.refobjid::regprocedure::text), '{}') FROM pg_policy p
             JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid AND d.refclassid = 'pg_proc'::regclass
            WHERE p.polrelid = 'pg_temp.ppf_tmp'::regclass
              AND d.refobjid IN (${ONE_ARG}::regprocedure, ${THREE_ARG}::regprocedure)) AS temp,
          (SELECT coalesce(array_agg(d.refobjid::regprocedure::text), '{}') FROM pg_policy p
             JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid AND d.refclassid = 'pg_proc'::regclass
            WHERE p.polrelid = 'ppf_other.ppf_t'::regclass
              AND d.refobjid IN (${ONE_ARG}::regprocedure, ${THREE_ARG}::regprocedure)) AS other,
          (SELECT coalesce(array_agg(d.refobjid::regprocedure::text), '{}') FROM pg_policy p
             JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid AND d.refclassid = 'pg_proc'::regclass
            WHERE p.polrelid = 'public.ppf_unlogged'::regclass
              AND d.refobjid IN (${ONE_ARG}::regprocedure, ${THREE_ARG}::regprocedure)) AS unlogged`;
      const asStored = (fns: string[]) => fns.map((f) => (f.includes('text') ? THREE_ARG : ONE_ARG));
      expect(asStored(forms!.temp)).toEqual([THREE_ARG]);
      expect(asStored(forms!.other)).toEqual([THREE_ARG]);
      expect(asStored(forms!.unlogged)).toEqual([ONE_ARG]);
    } finally {
      for (const h of holds) await h.release();
      await caller.end({ timeout: 5 });
      await scratch.owner.unsafe('DROP SCHEMA IF EXISTS ppf_other CASCADE; DROP TABLE IF EXISTS public.ppf_unlogged');
    }
  });
});

describe('the security and backup tables on a fresh and on an upgraded database', () => {
  const applyList = (file: string) => scratch.owner.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'));
  const converge = (form: 'per_statement' | 'per_row') =>
    scratch.owner.unsafe(`CALL public.breeze_policy_predicates_converge(public.breeze_policy_predicate_canary_tables(), '${form}')`);
  const forms = async () => ({
    added: await remainingIn(scratch.owner, ADDED_TABLES.map((x) => x.table)),
    earlier: await remainingIn(scratch.owner, EARLIER_TABLES.map((x) => x.table)),
    devices: await remainingIn(scratch.owner, ['public.devices']),
  });

  afterAll(async () => { await applyList(THIS_LIST); });

  it.each(['fresh', 'upgraded'] as const)('%s: the conversion keeps each policy\'s roles, command and kind, and per_row restores every policy byte for byte', async (kind) => {
    const original = await addedPolicies();
    const attributes = await listedPolicyAttributes();
    expect([...new Set(attributes.map((a) => a.table))].sort())
      .toEqual((await canary(scratch.owner)).map((t) => t.replace(/^public\./, '')).sort());
    expect(original).toHaveLength(9 * 4 + 1 + 1); // with elevation_requests' merged-organization policy
    expect(await forms()).toEqual({ added: 37, earlier: 62, devices: 4 });
    if (kind === 'upgraded') {
      // The earlier list, converted by the earlier release's pass.
      await applyList(PREVIOUS_LIST);
      await converge('per_statement');
      expect(await forms()).toEqual({ added: 37, earlier: 0, devices: 0 });
      const ledger = await ledgerCount(scratch.owner);
      // Applying the new list converts nothing and writes no ledger row.
      await applyList(THIS_LIST);
      expect(await forms()).toEqual({ added: 37, earlier: 0, devices: 0 });
      expect(await ledgerCount(scratch.owner)).toBe(ledger);
      expect(await addedPolicies()).toEqual(original);
    }
    await converge('per_statement');
    expect(await forms()).toEqual({ added: 0, earlier: 0, devices: 0 });
    expect(await addedPolicies()).not.toEqual(original);
    expect(await listedPolicyAttributes()).toEqual(attributes);
    await converge('per_row');
    expect(await forms()).toEqual({ added: 37, earlier: 62, devices: 4 });
    expect(await addedPolicies()).toEqual(original);
  }, 120_000);
});

describe('the shared integration database', () => {
  it('every listed table is converted on the database the harness set up', async () => {
    const owner = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      const listed = await canary(owner);
      expect(listed).toEqual(expect.arrayContaining([
        'public.devices', 'public.metric_rollups', 'public.device_custom_field_values', 'public.organizations',
        'public.device_patches', ...EARLIER_TABLES.map((x) => x.table), ...ADDED_TABLES.map((x) => x.table),
      ]));
      expect(await remainingIn(owner, listed)).toBe(0);
    } finally {
      await owner.end({ timeout: 5 });
    }
  });
});
