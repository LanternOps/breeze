/**
 * #13824 A3a: the reviewed-group reads stay linear in the group's size when
 * the tables have no planner statistics yet, as after a fresh restore, a
 * pg_upgrade, or a bulk write that autovacuum has not analyzed.
 *
 * With no statistics the planner estimates a group's admissions at one row. A
 * statement that anti-joins or semi-joins the group's members against them
 * could then plan a nested loop that re-reads every admission for every
 * member. Each read here is held to a bound on the rows its plans touch, first
 * on tables with no statistics and then after ANALYZE.
 *
 * The bound counts plan work, not wall-clock time (#14003): time moves with
 * the runner's load, the work a plan does does not. Each statement a read
 * sends is captured through the postgres.js `debug` hook on the app role's
 * pool (the one named `breeze-api`, as agentHotPathQueryBudget does), then run
 * again under EXPLAIN ANALYZE in the same transaction, so it plans with the
 * read's role, `breeze.*` settings and server defaults. The work is the sum,
 * over every plan node, of the rows it emitted plus the rows its filters and
 * join filters removed, each times its loops. A Materialize node that is
 * re-scanned once per outer row is counted on every re-scan, which table
 * counters (pg_stat_xact_user_tables) do not see; the control case below
 * shows the counter reports that shape far above the bound.
 *
 * The no-statistics state is made, not waited for: autovacuum is turned off
 * on the three tables for this file (files in this suite run one at a time,
 * and it is turned back on afterwards), their statistics are deleted, and the
 * test checks that none came back before it reads.
 */
import './setup';

import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { readExecutionGroupMembers } from '../../services/executionGroupMembers';
import { admissionSummaryCounts, listGroupAdmissions, type AdmissionGroup } from '../../services/groupAdmissions';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

type Captured = { query: string; parameters: unknown[]; types: number[] };
const recorder = vi.hoisted(() => ({ recording: false, statements: [] as Captured[] }));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string, parameters: unknown[], types: number[]) => {
        if (recorder.recording) recorder.statements.push({ query, parameters: [...parameters], types: [...types] });
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);

const TABLES = ['device_group_admissions', 'device_group_memberships', 'devices'] as const;
const regclasses = sql.raw(TABLES.map((t) => `'public.${t}'::regclass`).join(', '));

// Device 1..ADMITTED is admitted; device MEMBERS_FROM..DEVICES is a stored member the rule added.
const DEVICES = 10_000;
const ADMITTED = 8_000;
const MEMBERS_FROM = 3_001;

type SeedSize = { devices: number; admitted: number; membersFrom: number };
const FULL: SeedSize = { devices: DEVICES, admitted: ADMITTED, membersFrom: MEMBERS_FROM };
/**
 * The seeded group's members + admissions + the organization's devices
 * (25,000 for the full seed). A plan that reads each of them a few
 * times stays near this; one that re-scans the admissions for every member
 * does members x admissions (56 M for the full seed), over 2,000 times as much.
 */
const seedRows = (size: SeedSize) => (size.devices - size.membersFrom + 1) + size.admitted + size.devices;
// Measured on PG 16 as breeze_app, rows of plan work per read for the full
// seed, no statistics / analyzed: reader 126,005 / 109,005 (4 statements),
// list 108,354 / 101,244 (2), summary 135,010 / 119,010 (1). The largest is
// 5.4 x seedRows; the bound, 30 x seedRows (750,000), leaves 5.5x room.
const WORK_MULTIPLE = 30;
const WORK_BOUND = WORK_MULTIPLE * seedRows(FULL);
// The control's re-scanning plan must exceed its bound by at least this much.
// Measured on the half seed: 21,760,251 rows, 58 x its bound of 375,000.
const CONTROL_FACTOR = 10;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  for (const t of TABLES) await getTestDb().execute(sql.raw(`ALTER TABLE public.${t} SET (autovacuum_enabled = false)`));
});
afterAll(async () => {
  if (!process.env.DATABASE_URL) return;
  for (const t of TABLES) await getTestDb().execute(sql.raw(`ALTER TABLE public.${t} RESET (autovacuum_enabled)`));
});

/** The state of a table no ANALYZE or VACUUM has seen: no column statistics, row count unknown. */
async function forgetStatistics(): Promise<void> {
  await getTestDb().execute(sql`DELETE FROM pg_statistic WHERE starelid IN (${regclasses})`);
  await getTestDb().execute(sql`UPDATE pg_class SET reltuples = -1, relpages = 0, relallvisible = 0 WHERE oid IN (${regclasses})`);
}

async function statisticsState(): Promise<{ unknownRowCounts: number; statisticRows: number }> {
  const [row] = await getTestDb().execute<{ unknown_row_counts: number; statistic_rows: number }>(sql`
    SELECT (SELECT count(*)::int FROM pg_class WHERE oid IN (${regclasses}) AND reltuples < 0) AS unknown_row_counts,
           (SELECT count(*)::int FROM pg_statistic WHERE starelid IN (${regclasses})) AS statistic_rows
  `);
  return { unknownRowCounts: row!.unknown_row_counts, statisticRows: row!.statistic_rows };
}

async function seed(size: SeedSize = FULL) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const db = getTestDb();
  await db.execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    SELECT ${org.id}::uuid, ${site.id}::uuid, 'nostats-' || n, 'nostats-' || lpad(n::text, 5, '0'), 'linux', '22.04', 'x86_64', '0.0.0-test'
      FROM generate_series(1, ${size.devices}) n
  `);
  const rule = JSON.stringify({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'nostats' }] });
  const [group] = await db.execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${org.id}::uuid, 'nostats-reviewed', 'dynamic', ${rule}::jsonb, '{hostname}'::text[])
    RETURNING id
  `);
  const numbered = sql`(SELECT id, row_number() OVER (ORDER BY hostname) AS n FROM devices WHERE org_id = ${org.id}::uuid)`;
  await db.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    SELECT ${group!.id}::uuid, d.id, ${org.id}::uuid, 'admitted', 1 FROM ${numbered} d WHERE d.n <= ${size.admitted}
  `);
  await db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    SELECT d.id, ${group!.id}::uuid, ${org.id}::uuid, 'dynamic_rule' FROM ${numbered} d WHERE d.n >= ${size.membersFrom}
  `);
  const admissionGroup: AdmissionGroup = {
    id: group!.id, orgId: org.id, siteId: null, name: 'nostats-reviewed', type: 'dynamic', filterConditions: JSON.parse(rule),
  };
  const context: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: null };
  return { group: admissionGroup, inOrg: <T>(fn: () => Promise<T>) => withDbAccessContext(context, fn) };
}

const antiJoin = (groupId: string) => sql`
  SELECT count(*)::int AS n FROM device_group_memberships m
   WHERE m.group_id = ${groupId}::uuid
     AND NOT EXISTS (SELECT 1 FROM device_group_admissions a WHERE a.group_id = m.group_id AND a.device_id = m.device_id)
`;

type PlanNode = {
  'Node Type': string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: PlanNode[];
};

/** Rows every node emitted or filtered out, over all its loops (EXPLAIN reports both per loop). */
function planWork(node: PlanNode): number {
  const loops = node['Actual Loops'] ?? 0;
  const own = ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * loops;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + planWork(child), 0);
}

// EXPLAIN ANALYZE executes the statement, so only reads are replayed.
const isRead = (query: string) =>
  /^\s*(select|with)\b/i.test(query) && !/\b(insert\s+into|update\s+\S+\s+set|delete\s+from)\b/i.test(query);

/**
 * Runs `read` in the caller's transaction with the statements it sends
 * captured, then runs each captured statement again under EXPLAIN ANALYZE in
 * that same transaction and sums its plan work. Must be called inside a
 * withDbAccessContext so that `db` is that transaction.
 */
async function measured<T>(read: () => Promise<T>): Promise<{ value: T; work: number; statements: number; plans: PlanNode[] }> {
  recorder.statements = [];
  recorder.recording = true;
  let value: T;
  try {
    value = await read();
  } finally {
    recorder.recording = false;
  }
  const captured = recorder.statements;
  expect(captured.length).toBeGreaterThan(0);
  expect(captured.filter((c) => !isRead(c.query)).map((c) => c.query)).toEqual([]);

  // The read's own transaction: its `breeze.*` settings are visible here.
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const [scope] = await client.unsafe(`SELECT current_setting('breeze.scope', true) AS scope`);
  expect(scope).toEqual({ scope: 'organization' });

  let work = 0;
  const plans: PlanNode[] = [];
  for (const c of captured) {
    const parameters = c.parameters.map((p, i) => (c.types[i] ? client.typed(p as never, c.types[i]!) : p));
    const [row] = await client.unsafe(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${c.query}`, parameters as never[]);
    const raw = (row as Record<string, unknown>)['QUERY PLAN'];
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
    plans.push(plan[0]!.Plan);
    work += planWork(plan[0]!.Plan);
  }
  return { value, work, statements: captured.length, plans };
}

const notAdmitted = DEVICES - ADMITTED; // members MEMBERS_FROM..DEVICES with no admission
const counts = {
  admitted: ADMITTED - MEMBERS_FROM + 1, // admitted and still a member
  proposed: notAdmitted,
  removalProposed: MEMBERS_FROM - 1, // admitted, no longer a member, not kept
  dismissed: 0,
  pinnedUnmatched: 0,
};

describe('reviewed-group reads on tables with no planner statistics', () => {
  runDb('stay linear in the group size before and after ANALYZE', async () => {
    const f = await seed();

    // The statements are replayed on the app role's own connection: a
    // non-superuser, as in CI, so nothing here leans on superuser features.
    const superuser = await f.inOrg(async () => {
      const [row] = await db.execute<{ rolsuper: boolean }>(sql`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`);
      return row!.rolsuper;
    });
    expect(superuser).toBe(false);

    const readAll = async () => {
      const reader = await f.inOrg(() => measured(() => readExecutionGroupMembers([f.group.id])));
      const list = await f.inOrg(() => measured(() => listGroupAdmissions(f.group, { limit: 50 }, {})));
      const summary = await f.inOrg(() => measured(() => admissionSummaryCounts([f.group.id], () => undefined)));
      return { reader, list, summary };
    };

    for (const phase of ['no statistics', 'analyzed'] as const) {
      if (phase === 'no statistics') {
        await forgetStatistics();
        // The premise: nothing analyzed the tables between the reset and the reads.
        expect(await statisticsState()).toEqual({ unknownRowCounts: TABLES.length, statisticRows: 0 });
      } else {
        for (const t of TABLES) await getTestDb().execute(sql.raw(`ANALYZE public.${t}`));
        expect((await statisticsState()).statisticRows).toBeGreaterThan(0);
      }

      const { reader, list, summary } = await readAll();

      expect(reader.value.refusedGroups).toEqual([]);
      expect(reader.value.groups).toHaveLength(1);
      expect(reader.value.groups[0]).toMatchObject({ groupId: f.group.id, source: 'admissions', notAdmitted });
      expect(reader.value.groups[0]!.deviceIds).toHaveLength(ADMITTED);
      expect(list.value.counts).toEqual(counts);
      expect(list.value.data).toHaveLength(50);
      expect(summary.value.get(f.group.id.toLowerCase())).toEqual({
        admitted: ADMITTED, proposed: counts.proposed, removalProposed: counts.removalProposed,
      });

      expect({ phase, reader: reader.work <= WORK_BOUND ? 'linear' : `${reader.work} rows` })
        .toEqual({ phase, reader: 'linear' });
      expect({ phase, list: list.work <= WORK_BOUND ? 'linear' : `${list.work} rows` })
        .toEqual({ phase, list: 'linear' });
      expect({ phase, summary: summary.work <= WORK_BOUND ? 'linear' : `${summary.work} rows` })
        .toEqual({ phase, summary: 'linear' });
    }
  }, 180_000);

  // Each term of the count, on hand-built plans: a correlated scan re-run per
  // outer row that returns almost nothing but discards rows each loop is
  // counted through its removed rows, not only through the rows it returns.
  it('counts emitted and removed rows over every loop of every node', () => {
    const rerunFilteredScan: PlanNode = {
      'Node Type': 'Seq Scan', 'Actual Rows': 0, 'Actual Loops': 7_000, 'Rows Removed by Filter': 8_000,
    };
    expect(planWork(rerunFilteredScan)).toBe(56_000_000);
    expect(planWork({
      'Node Type': 'Nested Loop', 'Actual Rows': 2, 'Actual Loops': 1, 'Rows Removed by Join Filter': 1_000,
      Plans: [{ 'Node Type': 'Seq Scan', 'Actual Rows': 3, 'Actual Loops': 1 }, { 'Node Type': 'Materialize', 'Actual Rows': 400, 'Actual Loops': 3 }],
    })).toBe(2 + 1_000 + 3 + 1_200);
    expect(planWork({ 'Node Type': 'Seq Scan' })).toBe(0); // never executed
  });

  // Control: the counter sees a nested loop that re-scans a materialized inner
  // side once per outer row. The planner is forced into that shape for an
  // anti-join of the members against the admissions; Materialize is left on,
  // so the inner side (the admissions scan) is read once and re-scanned in memory.
  runDb('the plan-work count reports a re-scanning nested loop far above the bound', async () => {
    // Half the seed keeps the forced plan to about a second; the bound scales with it.
    const half: SeedSize = { devices: DEVICES / 2, admitted: ADMITTED / 2, membersFrom: (MEMBERS_FROM - 1) / 2 + 1 };
    const f = await seed(half);
    // With statistics the planner puts a Materialize over the admissions scan;
    // without them it would re-run that scan, RLS filter included, per member.
    for (const t of TABLES) await getTestDb().execute(sql.raw(`ANALYZE public.${t}`));

    const quadratic = await f.inOrg(async () => {
      for (const g of ['enable_hashjoin', 'enable_mergejoin', 'enable_indexscan', 'enable_indexonlyscan', 'enable_bitmapscan']) {
        await db.execute(sql.raw(`SET LOCAL ${g} = off`));
      }
      return measured(() => db.execute<{ n: number }>(antiJoin(f.group.id)));
    });

    expect(Array.from(quadratic.value)[0]!.n).toBe(half.devices - half.admitted);
    // The shape under test: a Materialize re-scanned once per member.
    const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
    const rescanned = quadratic.plans.flatMap(nodes)
      .filter((n) => n['Node Type'] === 'Materialize' && n['Actual Loops'] === half.devices - half.membersFrom + 1);
    expect(rescanned).toHaveLength(1);
    expect(quadratic.work).toBeGreaterThan(CONTROL_FACTOR * WORK_MULTIPLE * seedRows(half));
  }, 180_000);
});
