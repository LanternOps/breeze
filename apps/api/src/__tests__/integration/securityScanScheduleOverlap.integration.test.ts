/**
 * #14964: a schedule-policies run that outlasts its minute overlaps the next
 * one. Two runs at the same time queue one scan per device, and a run that had
 * to wait still schedules what is due in its own minute.
 */
import './setup';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { processSchedulePolicies, shutdownSecurityScanWorkers } from '../../jobs/securityScanJobs';
import { alertDevice, alertPolicy, alertTenant, orgOwned } from './alertEvaluationFixtures';
import { sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// The default schedule is 02:00 every day.
const DUE = new Date('2026-12-20T02:00:10.000Z');
const NEXT_DAY = new Date('2026-12-21T02:00:10.000Z');
const QUARTER_PAST = new Date('2026-12-20T02:15:10.000Z');

const run = (now: Date) => sys(() => processSchedulePolicies(now));

async function scansPerDevice(deviceIds: string[]): Promise<number[]> {
  const rows = Array.from(await getTestDb().execute<{ device_id: string }>(sql`SELECT device_id FROM security_scans`));
  return deviceIds.map((id) => rows.filter((row) => row.device_id === id).length);
}

/** Wait until `count` transactions are stopped at a lock; returns the kinds of lock. */
async function stoppedAt(count: number): Promise<string[]> {
  return vi.waitFor(async () => {
    const rows = Array.from(await getTestDb().execute<{ locktype: string }>(sql`
      SELECT locktype FROM pg_locks
      WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY locktype
    `));
    expect(rows).toHaveLength(count);
    return rows.map((row) => row.locktype);
  }, { timeout: 5_000, interval: 25 });
}

/**
 * Start the second run while the first has read its busy devices and is stopped at its insert:
 * SHARE mode lets the runs read `security_scans` but not write it.
 */
async function overlap(firstNow: Date, secondNow: Date) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => { locked = resolve; });
  const holder = getTestDb().transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE security_scans IN SHARE MODE`);
    locked();
    await released;
  });
  await isLocked;
  const first = run(firstNow);
  let second!: ReturnType<typeof run>;
  let stopped!: string[];
  try {
    await stoppedAt(1);
    second = run(secondNow);
    stopped = await stoppedAt(2);
  } finally {
    release();
    await holder;
  }
  return { first: await first, second: await second, stopped };
}

afterAll(shutdownSecurityScanWorkers);

describe('two schedule-policies runs at the same time (#14964)', () => {
  runDb('queue one scan per device; the next run adds no burst', async () => {
    const t = await alertTenant();
    const devices = [await alertDevice(t), await alertDevice(t), await alertDevice(t)];
    await alertPolicy(orgOwned(t), {
      security: { scheduledScans: true }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });

    const { first, second } = await overlap(DUE, DUE);
    expect(await scansPerDevice(devices)).toEqual([1, 1, 1]);
    expect(first).toEqual({ scheduledPolicies: 1, scansQueued: 3 });
    expect(second).toEqual({ scheduledPolicies: 0, scansQueued: 0 });

    // Two scans still wait, so only the device whose scan finished is due again.
    await getTestDb().execute(sql`UPDATE security_scans SET status = 'completed', completed_at = ${DUE.toISOString()} WHERE device_id = ${devices[0]}`);
    expect(await run(NEXT_DAY)).toEqual({ scheduledPolicies: 1, scansQueued: 1 });
    expect(await scansPerDevice(devices)).toEqual([2, 1, 1]);
  });

  runDb('a run that waited for the one before it still schedules what is due in its minute', async () => {
    const t = await alertTenant();
    const [onTheHour, quarterPast] = [await alertDevice(t), await alertDevice(t)];
    await alertPolicy(orgOwned(t), {
      security: { scheduledScans: true }, assignments: [{ level: 'device', targetId: onTheHour }],
    });
    await alertPolicy(orgOwned(t), {
      security: { scheduledScans: true, scanMinute: '15' }, assignments: [{ level: 'device', targetId: quarterPast }],
    });

    const { first, second, stopped } = await overlap(DUE, QUARTER_PAST);
    // The second run waits for its turn, not at an insert of its own.
    expect(stopped).toEqual(['advisory', 'relation']);
    expect(first).toEqual({ scheduledPolicies: 1, scansQueued: 1 });
    expect(second).toEqual({ scheduledPolicies: 1, scansQueued: 1 });
    expect(await scansPerDevice([onTheHour, quarterPast])).toEqual([1, 1]);
  });
});

describe('a run after minutes that had none', () => {
  const TEN_PAST = new Date('2026-12-20T02:10:10.000Z');
  const minutes = Array.from({ length: 16 }, (_, n) => new Date(Math.floor(TEN_PAST.getTime() / 60_000 - n) * 60_000));
  const catchUp = (failed: string[] = []) => sys(() => processSchedulePolicies(TEN_PAST, () => minutes, failed));

  async function scheduled() {
    const t = await alertTenant();
    const device = await alertDevice(t);
    await alertPolicy(orgOwned(t), {
      security: { scheduledScans: true }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    await getTestDb().execute(sql`UPDATE configuration_policies SET updated_at = '2026-12-01'`);
    await getTestDb().execute(sql`UPDATE config_policy_feature_links SET updated_at = '2026-12-01'`);
    await getTestDb().execute(sql`UPDATE config_policy_assignments SET created_at = '2026-12-01'`);
    return device;
  }

  runDb('queues the missed occurrence once, under its own time', async () => {
    const device = await scheduled();
    expect(await catchUp()).toEqual({ scheduledPolicies: 1, scansQueued: 1 });
    // Finished before the next run: its start says that the occurrence was served.
    await getTestDb().execute(sql`UPDATE security_scans SET status = 'completed', completed_at = now()`);
    expect(await catchUp()).toEqual({ scheduledPolicies: 0, scansQueued: 0 });
    expect(await scansPerDevice([device])).toEqual([1]);
    const [row] = Array.from(await getTestDb().execute<{ at: string }>(sql`
      SELECT to_char(started_at, 'YYYY-MM-DD HH24:MI:SS') AS at FROM security_scans`));
    expect(row!.at).toBe('2026-12-20 02:00:00');
  });

  runDb('a policy that fails is named, and the others are scheduled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = await scheduled();
    const healthy = await scheduled();
    // Its rows are refused by the database.
    await getTestDb().execute(sql`ALTER TABLE security_scans ADD CONSTRAINT tmp_refuse_one CHECK (device_id <> ${sql.raw(`'${broken}'`)}::uuid) NOT VALID`);
    try {
      const failed: string[] = [];
      expect(await catchUp(failed)).toEqual({ scheduledPolicies: 1, scansQueued: 1 });
      expect(failed).toHaveLength(1);
      expect(await scansPerDevice([broken, healthy])).toEqual([0, 1]);
    } finally {
      await getTestDb().execute(sql`ALTER TABLE security_scans DROP CONSTRAINT tmp_refuse_one`);
    }
  });

  runDb('queues nothing for a policy that changed after the occurrence', async () => {
    await scheduled();
    await getTestDb().execute(sql`UPDATE config_policy_feature_links SET updated_at = '2026-12-20 02:05:00'`);
    expect(await catchUp()).toEqual({ scheduledPolicies: 0, scansQueued: 0 });
  });
});
