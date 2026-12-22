/**
 * #14489: Patch Management → Compliance (all update rings) went past the
 * device list's time budget for about 40 devices. The `patch` projection read
 * the latest install attempt once per outstanding row, and the planner copied
 * that lookup into each expression that used it, so a page of 45 devices with
 * 60 outstanding patches looked up the install command history about 7,650
 * times and parsed a command result for each.
 *
 * Seeded to that shape, against real Postgres as `breeze_app`: the page must
 * load inside the budget, read each device's commands once, and parse a
 * command result at most once per (device, named patch). The bounds count
 * plan work, not time, as deviceListPatchQueryWork.integration.test.ts does.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListPatchComplianceBudget.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceListQueryInput } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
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

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** How many times the plan scanned `table`. */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table)
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

async function explain(statement: Captured): Promise<PlanNode> {
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const parameters = statement.parameters.map((p, i) => (statement.types[i] ? client.typed(p as never, statement.types[i]!) : p));
  const [row] = await client.unsafe(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.query}`, parameters as never[]);
  const raw = (row as Record<string, unknown>)['QUERY PLAN'];
  return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
}

/** The statements `work` sends that match `pattern`, each planned and run again in the same transaction. */
async function plansOf<T>(work: () => Promise<T>, pattern: RegExp): Promise<{ value: T; plans: PlanNode[] }> {
  recorder.statements = [];
  recorder.recording = true;
  let value: T;
  try {
    value = await work();
  } finally {
    recorder.recording = false;
  }
  const plans: PlanNode[] = [];
  for (const statement of recorder.statements.filter((s) => pattern.test(s.query))) plans.push(await explain(statement));
  return { value, plans };
}

/** The shape #14489 reported: a few dozen devices, many outstanding patches, a busy install history. */
const DEVICES = 45;
const ROWS = 250;
const PENDING = 60;
/** install_patches commands per device over the 90-day lookback, each naming PER_COMMAND outstanding patches. */
const COMMANDS = 40;
const PER_COMMAND = 20;
const PAGE_SIZE = 50;

async function seedReal(): Promise<TwoPartners> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  const tag = `m-${randomUUID()}`;
  await admin.execute(sql`
    INSERT INTO patches (source, external_id, title, severity, os_types)
    SELECT (ARRAY['microsoft', 'third_party', 'linux'])[(i % 3) + 1]::patch_source, ${`${tag}:`} || i, 'Patch ' || i,
      (ARRAY['critical', 'important', 'low'])[(i % 3) + 1]::patch_severity, ARRAY['windows']
    FROM generate_series(1, ${ROWS}) i`);
  await admin.execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'm-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1'
      FROM generate_series(1, ${DEVICES}) n`);
  await admin.execute(sql`
    INSERT INTO device_patches (device_id, org_id, patch_id, status, installed_at, last_checked_at)
    SELECT d.id, d.org_id, p.id, (CASE WHEN p.n <= ${PENDING} THEN 'pending' ELSE 'installed' END)::device_patch_status,
      CASE WHEN p.n > ${PENDING} THEN (now() AT TIME ZONE 'UTC') - interval '10 days' END,
      (now() AT TIME ZONE 'UTC') - interval '1 day'
    FROM devices d CROSS JOIN (SELECT id, split_part(external_id, ':', 2)::int AS n FROM patches WHERE external_id LIKE ${`${tag}:%`}) p
    WHERE d.org_id = ${f.p1.orgA}::uuid`);
  // COMMANDS install_patches commands per device over 90 days, each naming PER_COMMAND pending patches,
  // with an agent-like result: stdout a JSON string with one entry per patch.
  await admin.execute(sql`
    INSERT INTO device_commands (device_id, type, payload, status, submitted_org_id, created_at, completed_at, result)
    SELECT d.id, 'install_patches',
      jsonb_build_object('patchIds', ids.arr),
      (CASE WHEN c % 5 = 0 THEN 'failed' ELSE 'completed' END), d.org_id,
      (now() AT TIME ZONE 'UTC') - make_interval(days => (c * 2) % 89), (now() AT TIME ZONE 'UTC') - make_interval(days => (c * 2) % 89),
      jsonb_build_object('exitCode', 0, 'stdout', (jsonb_build_object('results', ids.results))::text, 'stderr', '')
    FROM devices d CROSS JOIN generate_series(1, ${COMMANDS}) c
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(p.id::text) AS arr,
             jsonb_agg(jsonb_build_object('id', p.id::text, 'status', CASE WHEN (c + p.n) % 7 = 0 THEN 'failed' ELSE 'installed' END,
               'message', repeat('output line ', 20))) AS results
        FROM (SELECT id, split_part(external_id, ':', 2)::int AS n FROM patches
               WHERE external_id LIKE ${`${tag}:%`} AND split_part(external_id, ':', 2)::int BETWEEN ((c * 3) % ${PENDING}) + 1 AND ((c * 3) % ${PENDING}) + ${PER_COMMAND}) p
    ) ids
    WHERE d.org_id = ${f.p1.orgA}::uuid`);
  for (const table of ['devices', 'device_patches', 'patches', 'patch_job_results', 'patch_jobs', 'device_commands', 'device_workloads', 'patch_approvals', 'organizations']) {
    await admin.execute(sql.raw(`ANALYZE public.${table}`));
  }
  return f;
}

function partner(f: TwoPartners): { auth: DeviceListAuth; context: DbAccessContext } {
  const orgIds = [f.p1.orgA, f.p1.orgB];
  return {
    auth: { scope: 'partner', orgId: null, partnerId: f.p1.id, partnerOrgAccess: 'all', accessibleOrgIds: orgIds,
      ...buildOrgAccessClosures(orgIds) } as DeviceListAuth,
    context: { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [f.p1.id], userId: null, currentPartnerId: f.p1.id },
  };
}

describe('POST /devices/query: the Compliance list inside its budget (#14489)', () => {
  runDb('all rings: one pass over each device\'s install attempts, one parse per named patch', async () => {
    const f = await seedReal();
    const { auth, context } = partner(f);
    const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args: {} }], sort: { key: 'patch.attention', dir: 'desc' } }) as DeviceListQueryInput;
    const { value, plans } = await withDbAccessContext(context, () => plansOf(() => runDeviceListQuery(auth, undefined, query), /WITH list_/));
    // Inside the time budget: no LIST_QUERY_TIMEOUT.
    expect(value.data).toHaveLength(DEVICES);
    expect(plans).toHaveLength(1);
    const page = plans[0]!;
    // One read of the command history per listed device (it was one per outstanding row, three times over).
    expect(scansOf(page, 'device_commands')).toBeLessThanOrEqual(DEVICES);
    // A command result is parsed at most once per (device, patch its latest attempt names).
    const parses = nodesOf(page).filter((node) => node['Node Type'] === 'Function Scan' && /^e(_\d+)?$/.test(node.Alias ?? ''))
      .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
    expect(parses).toBeLessThanOrEqual(DEVICES * (PENDING + PER_COMMAND));
    // The values are still there: every device has its outstanding patches, some failed.
    const projected = value.data.map((row) => (row as { projections?: { patch?: { pending: number; failed: number } } }).projections?.patch);
    expect(projected.every((p) => p?.pending === PENDING)).toBe(true);
    expect(projected.some((p) => (p?.failed ?? 0) > 0)).toBe(true);
  }, 120_000);
});
