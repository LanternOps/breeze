/**
 * New partitions of metric_rollups and topology_interface_samples get tenant
 * policies that evaluate the caller's tenant context once per statement, and
 * public.breeze_policy_predicate_canary_tables() lists the tables converted
 * first. Every write in this file happens inside a transaction that rolls
 * back; the last test proves the partition trees and the stored policies are
 * as the file found them.
 */
import './setup';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { catalogState, ONE_ARG, THREE_ARG, type CatalogState } from './policyPredicateCatalog';

const DATABASE_URL = process.env.DATABASE_URL!;

const LISTED_ROOTS = [
  'public.devices',
  'public.device_metrics',
  'public.audit_logs',
  'public.device_event_logs',
  'public.snmp_metrics',
  'public.software_inventory',
  'public.device_custom_field_values',
  'public.organizations',
  'public.device_patches',
  'public.discovered_assets',
  'public.snmp_devices',
  'public.network_monitors',
  'public.discovery_jobs',
  'public.discovery_profiles',
  'public.sites',
  'public.alerts',
  'public.tickets',
  'public.device_vulnerabilities',
  'public.device_hardware',
  'public.device_network',
  'public.device_group_memberships',
  'public.remote_sessions',
  'public.security_status',
  'public.script_executions',
  'public.device_reliability',
  'public.user_notifications',
  'public.security_posture_snapshots',
  'public.security_threats',
  'public.backup_jobs',
  'public.elevation_requests',
  'public.sensitive_data_findings',
  'public.security_agent_device_status',
  'public.automation_policy_compliance',
  'public.device_patch_compliance',
  'public.ai_agent_runs',
  'public.device_software_inventory_state',
];
const METRIC_ROOT = 'public.metric_rollups';
const SAMPLE_ROOT = 'public.topology_interface_samples';
const LOCK_TIMEOUT = '5s';

class RolledBack extends Error {
  constructor(readonly value: unknown) { super('rolled back'); }
}

// Runs act then read in one transaction on the owner connection and rolls it
// back, returning what read saw.
async function inRolledBack<A, R>(
  client: Sql,
  act: (tx: TransactionSql) => Promise<A>,
  read: (tx: TransactionSql, acted: A) => Promise<R>,
): Promise<R> {
  try {
    await client.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      const acted = await act(tx);
      throw new RolledBack(await read(tx, acted));
    });
  } catch (err) {
    if (err instanceof RolledBack) return err.value as R;
    throw err;
  }
  throw new Error('transaction committed');
}

// Qualified names, independent of the caller's search_path.
async function canaryNames(client: Sql | TransactionSql): Promise<string[]> {
  const rows = await client<{ name: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
      FROM unnest(public.breeze_policy_predicate_canary_tables()) WITH ORDINALITY AS l(rel, ord)
      JOIN pg_catalog.pg_class c ON c.oid = l.rel
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     ORDER BY l.ord
  `;
  return rows.map((r) => r.name);
}

async function treeMembers(client: Sql | TransactionSql, root: string): Promise<string[]> {
  const rows = await client<{ name: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_catalog.pg_partition_tree(to_regclass(${root})) t
      JOIN pg_catalog.pg_class c ON c.oid = t.relid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  `;
  return rows.map((r) => r.name);
}

async function listInTx(tx: TransactionSql): Promise<{ isNull: boolean; cardinality: number | null }> {
  const [row] = await tx<{ is_null: boolean; cardinality: number | null }[]>`
    SELECT l IS NULL AS is_null, cardinality(l) AS cardinality
      FROM (SELECT public.breeze_policy_predicate_canary_tables() AS l) s
  `;
  return { isNull: row!.is_null, cardinality: row!.cardinality };
}

async function renameRoots(tx: TransactionSql, roots: string[]): Promise<void> {
  for (const root of roots) {
    const bare = root.replace(/^public\./, '');
    await tx.unsafe(`ALTER TABLE public.${bare} RENAME TO ppcanary_${bare}`);
  }
}

// Policies on the given relations that depend on each helper form.
async function policyForms(tx: TransactionSql, relations: string[]): Promise<{ oneArg: number; threeArg: number }> {
  const [row] = await tx<{ one_arg: number; three_arg: number }[]>`
    SELECT
      count(DISTINCT d.objid) FILTER (WHERE d.refobjid = ${ONE_ARG}::regprocedure)::int AS one_arg,
      count(DISTINCT d.objid) FILTER (WHERE d.refobjid = ${THREE_ARG}::regprocedure)::int AS three_arg
      FROM pg_catalog.pg_depend d
      JOIN pg_catalog.pg_policy p ON p.oid = d.objid
     WHERE d.classid = 'pg_catalog.pg_policy'::regclass
       AND d.refclassid = 'pg_catalog.pg_proc'::regclass
       AND p.polrelid = ANY (${relations}::regclass[])
  `;
  return { oneArg: row!.one_arg, threeArg: row!.three_arg };
}

async function policyText(tx: TransactionSql, relation: string): Promise<string[]> {
  const rows = await tx<{ line: string }[]>`
    SELECT concat_ws(' | ', p.polname, p.polcmd,
             coalesce(pg_get_expr(p.polqual, p.polrelid), '<none>'),
             coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '<none>')) AS line
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = ${relation}::regclass
     ORDER BY p.polname
  `;
  return rows.map((r) => r.line);
}

type PolicyTexts = Record<string, { qual: string | null; withCheck: string | null }>;
const POLICY_NAMES = [
  'breeze_org_isolation_delete', 'breeze_org_isolation_insert', 'breeze_org_isolation_select', 'breeze_org_isolation_update',
];
const ROUND_TRIP_OK = { perRowChanged: 4, threeArgAfterPerRow: 0, perStatementChanged: 4, sameTextAgain: true };

// Each policy's stored text by name and slot, read under a pinned search_path
// (the caller's search_path is put back afterwards).
async function pinnedText(tx: TransactionSql, relation: string): Promise<PolicyTexts> {
  const [saved] = await tx<{ path: string }[]>`SELECT current_setting('search_path') AS path`;
  await tx`SELECT set_config('search_path', 'pg_catalog, pg_temp', true)`;
  const rows = await tx<{ name: string; qual: string | null; with_check: string | null }[]>`
    SELECT p.polname AS name, pg_get_expr(p.polqual, p.polrelid) AS qual,
           pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = ${relation}::regclass
     ORDER BY p.polname
  `;
  await tx`SELECT set_config('search_path', ${saved!.path}, true)`;
  return Object.fromEntries(rows.map((r) => [r.name, { qual: r.qual, withCheck: r.with_check }]));
}

// The text the rewriter stores for a relation's policies: brought to the
// one-argument form, then converted, inside the caller's transaction.
async function rewriterText(tx: TransactionSql, relation: string): Promise<PolicyTexts> {
  await tx`SELECT public.breeze_policy_predicates_set(${relation}::regclass, 'per_row')`;
  const [row] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_set(${relation}::regclass, 'per_statement') AS n`;
  expect(row!.n).toBe(4);
  return pinnedText(tx, relation);
}

// A born relation goes back to the one-argument form and returns to the same text.
async function bornRoundTrip(tx: TransactionSql, relation: string) {
  const born = await pinnedText(tx, relation);
  const [perRow] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_set(${relation}::regclass, 'per_row') AS n`;
  const afterPerRow = await policyForms(tx, [relation]);
  const [perStatement] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_set(${relation}::regclass, 'per_statement') AS n`;
  const again = await pinnedText(tx, relation);
  return {
    perRowChanged: perRow!.n, threeArgAfterPerRow: afterPerRow.threeArg, perStatementChanged: perStatement!.n,
    sameTextAgain: JSON.stringify(again) === JSON.stringify(born),
  };
}

// An existing bucket leaf of metric_rollups outside the given month.
async function existingMetricLeaf(tx: TransactionSql, notMonth: string | null): Promise<string> {
  const [leaf] = await tx<{ name: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
       AND c.relname ~ '^metric_rollups_y[0-9]{4}m[0-9]{2}_(5m|1h|1d)$'
       AND (${notMonth}::text IS NULL OR c.relname NOT LIKE ${`${notMonth ?? ''}\\_%`})
     ORDER BY c.relname
     LIMIT 1
  `;
  expect(leaf).toBeDefined();
  return leaf!.name;
}

// An existing raw interface sample leaf other than the given one.
async function existingSampleLeaf(tx: TransactionSql, notName: string | null): Promise<string> {
  const [leaf] = await tx<{ name: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
       AND c.relname ~ '^topology_interface_samples_raw_p[0-9]{8}$'
       AND c.relname IS DISTINCT FROM ${notName}::text
     ORDER BY c.relname
     LIMIT 1
  `;
  expect(leaf).toBeDefined();
  return leaf!.name;
}

interface Snapshot {
  metricTree: number;
  sampleTree: number;
  catalog: CatalogState;
}

async function snapshot(client: Sql): Promise<Snapshot> {
  const [row] = await client<{ metric_tree: number; sample_tree: number }[]>`
    SELECT (SELECT count(*)::int FROM pg_catalog.pg_partition_tree(${METRIC_ROOT}::regclass)) AS metric_tree,
           (SELECT count(*)::int FROM pg_catalog.pg_partition_tree(${SAMPLE_ROOT}::regclass)) AS sample_tree
  `;
  return { metricTree: row!.metric_tree, sampleTree: row!.sample_tree, catalog: await catalogState(client) };
}

describe('policy predicate canary list and new partitions', () => {
  let owner: Sql;
  let start: Snapshot;

  beforeAll(async () => {
    // One connection: the rename test holds its locks on the backend that reads.
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    start = await snapshot(owner);
  });

  afterAll(async () => {
    await owner?.end();
  });

  it('the canary list is the listed roots and the whole metric_rollups tree', async () => {
    const names = await canaryNames(owner);
    const tree = await treeMembers(owner, METRIC_ROOT);
    expect(names).toEqual([...new Set([...LISTED_ROOTS, ...tree])].sort());
    expect(tree).toContain(METRIC_ROOT);
    expect(tree.length).toBeGreaterThan(1);
  });

  it('returns an empty array, not NULL, when no listed table exists', async () => {
    const r = await inRolledBack(owner, (tx) => renameRoots(tx, [...LISTED_ROOTS, METRIC_ROOT]), listInTx);
    expect(r).toEqual({ isNull: false, cardinality: 0 });
  });

  it('lists the listed roots alone when metric_rollups does not exist', async () => {
    const names = await inRolledBack(owner, (tx) => renameRoots(tx, [METRIC_ROOT]), (tx) => canaryNames(tx));
    expect(names).toEqual([...LISTED_ROOTS].sort());
  });

  it('the canary list is owner-only', async () => {
    const [row] = await owner<{ app: boolean; pub: boolean }[]>`
      SELECT has_function_privilege('breeze_app', 'public.breeze_policy_predicate_canary_tables()', 'EXECUTE') AS app,
             COALESCE(p.proacl::text[] && ARRAY['=X/' || pg_get_userbyid(p.proowner)], true) AS pub
        FROM pg_catalog.pg_proc p
       WHERE p.oid = 'public.breeze_policy_predicate_canary_tables()'::regprocedure
    `;
    expect(row).toEqual({ app: false, pub: false });
  });

  it('the canary list is a stable SQL function returning regclass[] with a pinned search path', async () => {
    const [row] = await owner<{ lang: string; volatility: string; definer: boolean; config: string[] | null; result: string }[]>`
      SELECT l.lanname AS lang, p.provolatile::text AS volatility, p.prosecdef AS definer,
             p.proconfig AS config, format_type(p.prorettype, NULL) AS result
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_language l ON l.oid = p.prolang
       WHERE p.oid = 'public.breeze_policy_predicate_canary_tables()'::regprocedure
    `;
    expect(row).toEqual({
      lang: 'sql', volatility: 's', definer: false, config: ['search_path=pg_catalog, pg_temp'], result: 'regclass[]',
    });
  });

  it('a new metric_rollups month is born in the statement-context form and keeps its autovacuum setup', async () => {
    const r = await inRolledBack(
      owner,
      async (tx) => {
        // The first month from 30 months ahead that does not exist yet.
        const [pick] = await tx<{ month: string }[]>`
          SELECT to_char(m, 'YYYY-MM-DD') AS month
            FROM generate_series(date_trunc('month', now() AT TIME ZONE 'UTC') + interval '30 months',
                                 date_trunc('month', now() AT TIME ZONE 'UTC') + interval '60 months',
                                 interval '1 month') AS m
           WHERE to_regclass(format('public.metric_rollups_y%sm%s', to_char(m, 'YYYY'), to_char(m, 'MM'))) IS NULL
           ORDER BY m
           LIMIT 1
        `;
        expect(pick).toBeDefined();
        const [made] = await tx<{ name: string | null }[]>`
          SELECT public.breeze_ensure_metric_rollup_partition(${pick!.month}::timestamp) AS name
        `;
        expect(made!.name).toMatch(/^metric_rollups_y\d{4}m\d{2}$/);
        return made!.name!;
      },
      async (tx, name) => {
        const tree = await treeMembers(tx, `public.${name}`);
        const forms = await policyForms(tx, tree);
        const [opts] = await tx<{ leaf_reloptions: string[] }[]>`
          SELECT coalesce(array_agg(o ORDER BY o), '{}') AS leaf_reloptions
            FROM pg_catalog.pg_partition_tree(${`public.${name}`}::regclass) t
            JOIN pg_catalog.pg_class c ON c.oid = t.relid
            CROSS JOIN LATERAL unnest(c.reloptions) AS o
           WHERE c.relkind = 'r'
        `;
        // The text the rewriter stores, from an existing leaf of the same table.
        const existing = await existingMetricLeaf(tx, name);
        const expected = await rewriterText(tx, existing);
        const born: Record<string, PolicyTexts> = {};
        for (const relation of tree) born[relation] = await pinnedText(tx, relation);
        const roundTrip = await bornRoundTrip(tx, `public.${name}_5m`);
        return {
          relations: tree.length, oneArgPolicies: forms.oneArg, threeArgPolicies: forms.threeArg,
          leafReloptions: opts!.leaf_reloptions, expected, born, roundTrip,
        };
      },
    );
    // The month and its three bucket leaves.
    expect(r.relations).toBe(4);
    expect(r.oneArgPolicies).toBe(0);
    expect(r.threeArgPolicies).toBe(4 * r.relations);
    expect(r.leafReloptions).toEqual(expect.arrayContaining([expect.stringMatching(/^autovacuum_/)]));
    expect(Object.keys(r.expected).sort()).toEqual(POLICY_NAMES);
    for (const texts of Object.values(r.born)) expect(texts).toEqual(r.expected);
    expect(r.roundTrip).toEqual(ROUND_TRIP_OK);
  });

  it('a new topology interface sample partition is born in the statement-context form', async () => {
    const r = await inRolledBack(
      owner,
      async (tx) => {
        // A raw day inside the function's window (up to 14 days ahead, UTC)
        // that has no partition yet; if every day there has one, the last day
        // is dropped first, inside this rolled-back transaction.
        const [pick] = await tx<{ day: string; taken: boolean }[]>`
          WITH days AS (
            SELECT d::date AS day,
                   to_regclass(format('public.topology_interface_samples_raw_p%s', to_char(d, 'YYYYMMDD'))) IS NOT NULL AS taken
              FROM generate_series((now() AT TIME ZONE 'UTC')::date + 8, (now() AT TIME ZONE 'UTC')::date + 14, interval '1 day') AS d
          )
          SELECT to_char(day, 'YYYY-MM-DD') AS day, taken
            FROM days
           ORDER BY taken, day DESC
           LIMIT 1
        `;
        if (pick!.taken) {
          await tx.unsafe(`DROP TABLE public.topology_interface_samples_raw_p${pick!.day.replaceAll('-', '')}`);
        }
        const [made] = await tx<{ name: string }[]>`
          SELECT public.breeze_ensure_topology_interface_sample_partition('raw', ${pick!.day}::date) AS name
        `;
        return made!.name;
      },
      async (tx, name) => {
        const forms = await policyForms(tx, [`public.${name}`]);
        const expected = await rewriterText(tx, await existingSampleLeaf(tx, name));
        const born = await pinnedText(tx, `public.${name}`);
        const roundTrip = await bornRoundTrip(tx, `public.${name}`);
        return { oneArgPolicies: forms.oneArg, threeArgPolicies: forms.threeArg, expected, born, roundTrip };
      },
    );
    expect({ oneArgPolicies: r.oneArgPolicies, threeArgPolicies: r.threeArgPolicies })
      .toEqual({ oneArgPolicies: 0, threeArgPolicies: 4 });
    expect(Object.keys(r.expected).sort()).toEqual(POLICY_NAMES);
    expect(r.born).toEqual(r.expected);
    expect(r.roundTrip).toEqual(ROUND_TRIP_OK);
  });

  it('an existing metric_rollups partition keeps its stored text when its function runs again', async () => {
    const r = await inRolledBack(
      owner,
      async (tx) => {
        const qualified = await existingMetricLeaf(tx, null);
        await tx`SELECT public.breeze_policy_predicates_set(${qualified}::regclass, 'per_row')`;
        const forms = await policyForms(tx, [qualified]);
        const text = await policyText(tx, qualified);
        await tx`SELECT public.breeze_converge_metric_rollup_rls(${qualified.replace(/^public\./, '')})`;
        return { qualified, forms, text };
      },
      async (tx, before) => ({
        before,
        after: { forms: await policyForms(tx, [before.qualified]), text: await policyText(tx, before.qualified) },
      }),
    );
    expect(r.before.forms).toEqual({ oneArg: 4, threeArg: 0 });
    expect(r.before.text).toHaveLength(4);
    expect(r.after.forms).toEqual(r.before.forms);
    expect(r.after.text).toEqual(r.before.text);
  });

  it('an existing topology interface sample partition keeps its stored text when its function runs again', async () => {
    const r = await inRolledBack(
      owner,
      async (tx) => {
        const qualified = await existingSampleLeaf(tx, null);
        await tx`SELECT public.breeze_policy_predicates_set(${qualified}::regclass, 'per_row')`;
        const forms = await policyForms(tx, [qualified]);
        const text = await policyText(tx, qualified);
        await tx`SELECT public.breeze_converge_topology_interface_sample_rls(${qualified.replace(/^public\./, '')})`;
        return { qualified, forms, text };
      },
      async (tx, before) => ({
        before,
        after: { forms: await policyForms(tx, [before.qualified]), text: await policyText(tx, before.qualified) },
      }),
    );
    expect(r.before.forms).toEqual({ oneArg: 4, threeArg: 0 });
    expect(r.before.text).toHaveLength(4);
    expect(r.after.forms).toEqual(r.before.forms);
    expect(r.after.text).toEqual(r.before.text);
  });

  it('the canary list does not wait for a lock held on a metric_rollups partition', async () => {
    const [leaf] = await owner<{ name: string }[]>`
      SELECT format('%I.%I', n.nspname, c.relname) AS name
        FROM pg_catalog.pg_inherits i
        JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE i.inhparent = ${METRIC_ROOT}::regclass
       ORDER BY 1
       LIMIT 1
    `;
    expect(leaf).toBeDefined();
    const holder = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    // The server ends the hold itself if this process stops before releasing it.
    const holding = holder.unsafe(`SET idle_in_transaction_session_timeout = '15s'`).then(() => holder.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '2s'`);
      await tx.unsafe(`LOCK TABLE ONLY ${leaf!.name} IN ACCESS EXCLUSIVE MODE`);
      locked();
      await released;
    }));
    try {
      await Promise.race([isLocked, holding]);
      const outcome = await owner.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL lock_timeout = '200ms'`);
        await tx.unsafe(`SET LOCAL statement_timeout = '5s'`);
        return canaryNames(tx);
      }).then((names) => ({ names, error: null as string | null }), (err: { code?: string; message?: string }) => ({
        names: [] as string[], error: `${err.code ?? ''} ${err.message ?? String(err)}`,
      }));
      expect(outcome.error).toBeNull();
      expect(outcome.names).toContain(leaf!.name);
    } finally {
      release();
      await holding.catch(() => undefined);
      await holder.end();
    }
  }, 30_000);

  it('leaves the partition trees, the stored policies and the ledger as it found them', async () => {
    expect(await snapshot(owner)).toEqual(start);
  });
});
