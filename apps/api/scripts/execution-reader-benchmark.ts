#!/usr/bin/env tsx
/**
 * Execution member reader benchmark (#13824 wave A2b, operator step O2). NOT run in CI.
 *
 * Usage:
 *   pnpm --filter @breeze/api exec tsx scripts/execution-reader-benchmark.ts --confirm-local
 * Options: --iterations N (default 50), --allow-remote (operator step on a
 * production-class Postgres; without it the DATABASE_URL host must be
 * localhost or 127.0.0.1). --confirm-local is always required.
 *
 * Seeds one synthetic partner ("bench-" names) with one org, 20,000 devices,
 * groups and admissions, measures `readExecutionGroupMembers` and
 * `executionGroupsForDevice` (src/services/executionGroupMembers.ts), then
 * deletes everything it created. Pass lines, fixed before any run:
 *   group scope  (20,000 stored members; 20,000 admitted rows): p95 <= 300 ms
 *   device scope (500 admitted groups for one device):          p95 <=  50 ms
 *   review list  (5,000 pinned/manual rows): reported only, no pass line.
 */
// The reviewed-groups switch has no production setter in this wave; its test
// hook works only under a test run (VITEST set, or NODE_ENV 'test'). This sets
// NODE_ENV for the whole process, before anything is imported.
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';

const MEMBERS = 20_000;
const DEVICE_GROUPS = 500;
const REVIEW_ROWS = 5_000;
const GROUP_P95_MS = 300;
const DEVICE_P95_MS = 50;
const TAG = 'bench-execution-reader';

function flag(name: string): boolean { return process.argv.includes(name); }
function iterationsArg(): number {
  const at = process.argv.indexOf('--iterations');
  const raw = process.argv.find((a) => a.startsWith('--iterations='))?.split('=')[1] ?? (at >= 0 ? process.argv[at + 1] : undefined);
  const n = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error('--iterations must be a positive integer');
  return n;
}
function refuseUnlessLocal(): void {
  if (!flag('--confirm-local')) throw new Error('--confirm-local is required: this writes about 70,000 synthetic rows');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1'].includes(host) && !flag('--allow-remote')) {
    throw new Error('DATABASE_URL host is not local; pass --allow-remote only on a production-class benchmark database');
  }
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;

async function main(): Promise<void> {
  refuseUnlessLocal();
  const iterations = iterationsArg();
  // Dynamic imports: the env above must be set before the service modules load.
  const { sql } = await import('drizzle-orm');
  const { db, closeDb, withSystemDbAccessContext } = await import('../src/db');
  const { executionGroupsForDevice, readExecutionGroupMembers, __setReviewedGroupsExecuteForTest } =
    await import('../src/services/executionGroupMembers');

  const partnerId = randomUUID();
  const orgId = randomUUID();
  const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn, TAG);
  const rows = async <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => [...await db.execute<T>(q)];

  async function seed() {
    await db.execute(sql`INSERT INTO partners (id, name, slug, status, settings)
      VALUES (${partnerId}, ${TAG}, ${`${TAG}-${partnerId}`}, 'active', jsonb_build_object('benchmark', ${TAG}::text))`);
    await db.execute(sql`INSERT INTO organizations (id, partner_id, name, slug, type, status, settings, currency_code)
      VALUES (${orgId}, ${partnerId}, ${`${TAG}-org`}, ${`${TAG}-org-${orgId}`}, 'customer', 'active',
              jsonb_build_object('benchmark', ${TAG}::text), 'USD')`);
    const [site] = await rows<{ id: string }>(sql`INSERT INTO sites (org_id, name) VALUES (${orgId}, ${TAG}) RETURNING id`);
    await db.execute(sql`INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${orgId}::uuid, ${site!.id}::uuid, ${`bench-${orgId.slice(0, 8)}-`} || n, 'bench-host-' || n, 'linux', '22.04', 'x86_64', '0.0.0-bench'
      FROM generate_series(1, ${MEMBERS}) n`);
    const rule = JSON.stringify({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'bench' }] });
    // Ordinary group: static, members added by hand. Reviewed group: a rule on hostname.
    const [ordinary] = await rows<{ id: string }>(sql`INSERT INTO device_groups (org_id, name, type)
      VALUES (${orgId}, ${`${TAG}-ordinary`}, 'static') RETURNING id`);
    const [reviewed] = await rows<{ id: string }>(sql`INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}, ${`${TAG}-reviewed`}, 'dynamic', ${rule}::jsonb, '{hostname}'::text[]) RETURNING id`);
    await db.execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      SELECT id, ${ordinary!.id}::uuid, ${orgId}::uuid, 'manual' FROM devices WHERE org_id = ${orgId}`);
    // Admissions: owner integrity is checked at COMMIT (org group carries its own org).
    await db.execute(sql`INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      SELECT ${reviewed!.id}::uuid, id, ${orgId}::uuid, 'admitted', 1 FROM devices WHERE org_id = ${orgId}`);
    // Review list rows: 5,000 pinned/hand-added members plus 5,000 plain rule matches the list must skip.
    await db.execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id, is_pinned, added_by)
      SELECT id, ${reviewed!.id}::uuid, ${orgId}::uuid, rn % 2 = 0, CASE WHEN rn % 2 = 0 THEN 'dynamic_rule' ELSE 'manual' END::membership_source
      FROM (SELECT id, row_number() OVER (ORDER BY hostname) rn FROM devices WHERE org_id = ${orgId}) d WHERE rn <= ${REVIEW_ROWS}`);
    await db.execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      SELECT id, ${reviewed!.id}::uuid, ${orgId}::uuid, 'dynamic_rule'
      FROM (SELECT id, row_number() OVER (ORDER BY hostname) rn FROM devices WHERE org_id = ${orgId}) d
      WHERE rn > ${REVIEW_ROWS} AND rn <= ${REVIEW_ROWS * 2}`);
    // 500 reviewed groups that all admit one device.
    const [dev] = await rows<{ id: string }>(sql`SELECT id FROM devices WHERE org_id = ${orgId} ORDER BY hostname LIMIT 1`);
    await db.execute(sql`INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
      SELECT ${orgId}::uuid, ${`${TAG}-dev-`} || n, 'dynamic', ${rule}::jsonb, '{hostname}'::text[] FROM generate_series(1, ${DEVICE_GROUPS}) n`);
    await db.execute(sql`INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      SELECT id, ${dev!.id}::uuid, ${orgId}::uuid, 'admitted', 1 FROM device_groups WHERE org_id = ${orgId} AND name LIKE ${`${TAG}-dev-%`}`);
    return { ordinaryId: ordinary!.id, reviewedId: reviewed!.id, deviceId: dev!.id };
  }

  async function cleanup() {
    await sys(async () => {
      const own = sql`(SELECT id FROM device_groups WHERE org_id = ${orgId})`;
      await db.execute(sql`DELETE FROM group_membership_log WHERE group_id IN ${own}`);
      await db.execute(sql`DELETE FROM device_group_admissions WHERE org_id = ${orgId}`);
      await db.execute(sql`DELETE FROM device_group_memberships WHERE org_id = ${orgId}`);
      await db.execute(sql`DELETE FROM device_groups WHERE org_id = ${orgId}`);
    });
    // Devices in batches, one transaction each: a device delete takes a lock per row in its
    // trigger, and 20,000 of them in one transaction exhaust the lock table.
    for (;;) {
      const deleted = await sys(() => rows<{ id: string }>(sql`DELETE FROM devices WHERE id IN (
        SELECT id FROM devices WHERE org_id = ${orgId} LIMIT 1000) RETURNING id`));
      if (deleted.length === 0) break;
    }
    await sys(async () => {
      await db.execute(sql`DELETE FROM sites WHERE org_id = ${orgId}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
      await db.execute(sql`DELETE FROM partners WHERE id = ${partnerId}`);
    });
  }

  async function measure(label: string, run: () => Promise<void>, passMs?: number): Promise<boolean> {
    for (let i = 0; i < 3; i++) await sys(run); // warm-up, not counted
    const times: number[] = [];
    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      await sys(run);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p95 = pct(times, 0.95);
    const verdict = passMs === undefined ? 'report only' : p95 <= passMs ? `PASS (p95 <= ${passMs} ms)` : `FAIL (p95 > ${passMs} ms)`;
    console.log(`${label.padEnd(34)} p50 ${pct(times, 0.5).toFixed(1)}  p95 ${p95.toFixed(1)}  max ${times[times.length - 1]!.toFixed(1)} ms  ${verdict}`);
    return passMs === undefined || p95 <= passMs;
  }

  let ok = true;
  try {
    console.log(`seeding ${MEMBERS} devices under synthetic partner ${partnerId} ...`);
    const ids = await sys(seed); // committed here, so the measured contexts see it
    __setReviewedGroupsExecuteForTest(true);
    const check = (cond: boolean, what: string) => { if (!cond) throw new Error(`benchmark fixture is wrong: ${what}`); };
    const groupRead = async (groupId: string, source: 'members' | 'admissions') => {
      const r = await readExecutionGroupMembers([groupId]);
      check(r.groups.length === 1 && r.groups[0]!.source === source && r.groups[0]!.deviceIds.length === MEMBERS,
        `${source} group did not read ${MEMBERS} devices`);
    };
    const deviceRead = async () => {
      const r = await executionGroupsForDevice(ids.deviceId, { scope: 'device' });
      // The 500 reviewed groups, plus the ordinary and the big reviewed group it is also in.
      check(r.executionGroupIds.length === DEVICE_GROUPS + 2, `device has ${r.executionGroupIds.length} execution groups, expected ${DEVICE_GROUPS + 2}`);
    };
    // Approximation of C6's review list (that endpoint does not exist yet): a reviewed group's
    // pinned or hand-added stored members joined to their devices.
    const reviewList = async () => {
      const r = await rows(sql`SELECT m.device_id, d.hostname, m.is_pinned, m.added_by
        FROM device_group_memberships m JOIN devices d ON d.id = m.device_id AND d.org_id = m.org_id
        WHERE m.group_id = ${ids.reviewedId} AND (m.is_pinned = true OR m.added_by = 'manual') ORDER BY d.hostname`);
      check(r.length === REVIEW_ROWS, `review list returned ${r.length} rows, expected ${REVIEW_ROWS}`);
    };
    console.log(`${iterations} iterations per scenario (3 warm-up runs each)`);
    const results = [
      await measure('group scope, ordinary 20k members', () => groupRead(ids.ordinaryId, 'members'), GROUP_P95_MS),
      await measure('group scope, reviewed 20k admitted', () => groupRead(ids.reviewedId, 'admissions'), GROUP_P95_MS),
      await measure('device scope, 500 admitted groups', deviceRead, DEVICE_P95_MS),
      await measure('review list, 5k pinned/manual (approx)', reviewList),
    ];
    ok = results.every(Boolean);
    console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
  } catch (err) {
    console.error(err);
    ok = false;
  } finally {
    __setReviewedGroupsExecuteForTest(null);
    try { await cleanup(); console.log('cleaned up synthetic data'); }
    catch (err) { ok = false; console.error(`cleanup failed; remove partner ${partnerId} (slug ${TAG}-...) by hand`, err); }
    await closeDb();
  }
  process.exit(ok ? 0 : 1);
}

void main();
