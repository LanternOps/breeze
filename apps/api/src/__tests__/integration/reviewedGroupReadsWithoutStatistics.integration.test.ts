/**
 * #13824 A3a: the reviewed-group reads stay linear in the group's size when
 * the tables have no planner statistics yet, as after a fresh restore, a
 * pg_upgrade, or a bulk write that autovacuum has not analyzed.
 *
 * With no statistics the planner estimates a group's admissions at one row. A
 * statement that anti-joins or semi-joins the group's members against them
 * could then plan a nested loop that re-reads every admission for every
 * member: about 4 s for 10,000 members against 20,000 admissions, against
 * 7 ms once the tables are analyzed. Each read here is held to a bound far
 * below that, first on tables with no statistics and then after ANALYZE.
 *
 * The no-statistics state is made, not waited for: autovacuum is turned off
 * on the three tables for this file (files in this suite run one at a time,
 * and it is turned back on afterwards), their statistics are deleted, and the
 * test checks that none came back before it reads.
 */
import './setup';

import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { readExecutionGroupMembers } from '../../services/executionGroupMembers';
import { admissionSummaryCounts, listGroupAdmissions, type AdmissionGroup } from '../../services/groupAdmissions';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const TABLES = ['device_group_admissions', 'device_group_memberships', 'devices'] as const;
const regclasses = sql.raw(TABLES.map((t) => `'public.${t}'::regclass`).join(', '));

// Device 1..ADMITTED is admitted; device MEMBERS_FROM..DEVICES is a stored member the rule added.
const DEVICES = 10_000;
const ADMITTED = 8_000;
const MEMBERS_FROM = 3_001;

// Far above the linear plans (tens of milliseconds here) and far below the
// quadratic ones (seconds at this size).
const READER_BOUND_MS = 500;
const LIST_BOUND_MS = 1_500;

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

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const db = getTestDb();
  await db.execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    SELECT ${org.id}::uuid, ${site.id}::uuid, 'nostats-' || n, 'nostats-' || lpad(n::text, 5, '0'), 'linux', '22.04', 'x86_64', '0.0.0-test'
      FROM generate_series(1, ${DEVICES}) n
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
    SELECT ${group!.id}::uuid, d.id, ${org.id}::uuid, 'admitted', 1 FROM ${numbered} d WHERE d.n <= ${ADMITTED}
  `);
  await db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    SELECT d.id, ${group!.id}::uuid, ${org.id}::uuid, 'dynamic_rule' FROM ${numbered} d WHERE d.n >= ${MEMBERS_FROM}
  `);
  const admissionGroup: AdmissionGroup = {
    id: group!.id, orgId: org.id, siteId: null, name: 'nostats-reviewed', type: 'dynamic', filterConditions: JSON.parse(rule),
  };
  const context: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: null };
  return { group: admissionGroup, inOrg: <T>(fn: () => Promise<T>) => withDbAccessContext(context, fn) };
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - started };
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

    const readAll = async () => {
      const reader = await timed(() => f.inOrg(() => readExecutionGroupMembers([f.group.id])));
      const list = await timed(() => f.inOrg(() => listGroupAdmissions(f.group, { limit: 50 }, {})));
      const summary = await timed(() => f.inOrg(() => admissionSummaryCounts([f.group.id], () => undefined)));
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

      expect({ phase, reader: reader.ms < READER_BOUND_MS ? 'linear' : `${Math.round(reader.ms)} ms` })
        .toEqual({ phase, reader: 'linear' });
      expect({ phase, list: list.ms < LIST_BOUND_MS ? 'linear' : `${Math.round(list.ms)} ms` })
        .toEqual({ phase, list: 'linear' });
      expect({ phase, summary: summary.ms < READER_BOUND_MS ? 'linear' : `${Math.round(summary.ms)} ms` })
        .toEqual({ phase, summary: 'linear' });
    }
  }, 180_000);
});
