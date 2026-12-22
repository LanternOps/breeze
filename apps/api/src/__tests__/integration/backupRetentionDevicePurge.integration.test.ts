/**
 * Retention and device purge take their locks in the same order.
 *
 * Device purge (services/deviceLifecycle.ts `purgeRemovedDevice`) locks the
 * device row FOR UPDATE first and then deletes the device's snapshot rows.
 * Retention retires one snapshot row per transaction, and its retirement
 * record references the device, so it needs a key-share lock on the same
 * device row. If retention locked the snapshot row first and the device row
 * last, the two could wait on each other until Postgres aborted one of them.
 * Retention therefore takes the device row first, as purge does: while purge
 * holds the device, retention waits holding nothing, and purge finishes.
 *
 * Real Postgres and the real `cleanupExpiredSnapshots`; the purge side is the
 * same two statements in the same order, held open so the interleaving is
 * deterministic.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function exec<T = Record<string, unknown>>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

function unique(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface Seed {
  orgId: string;
  deviceId: string;
  configId: string;
  identity: string;
}

async function seed(): Promise<Seed> {
  const u = unique();
  const [partner] = await exec<{ id: string }>(sql`
    INSERT INTO partners (name, slug, status, created_at, updated_at)
    VALUES (${`Purge Order Partner ${u}`}, ${`purge-order-partner-${u}`}, 'active', now(), now())
    RETURNING id
  `);
  const [org] = await exec<{ id: string }>(sql`
    INSERT INTO organizations (partner_id, name, slug, status, currency_code, created_at, updated_at)
    VALUES (${partner!.id}, ${`Purge Order Org ${u}`}, ${`purge-order-org-${u}`}, 'active', 'USD', now(), now())
    RETURNING id
  `);
  const [site] = await exec<{ id: string }>(sql`
    INSERT INTO sites (org_id, name) VALUES (${org!.id}, ${`Purge Order Site ${u}`}) RETURNING id
  `);
  const [device] = await exec<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${org!.id}, ${site!.id}, ${`purge-order-agent-${u}`}, ${`purge-order-host-${u}`}, 'windows', '11', 'x86_64', '0.0.0-test', 'decommissioned')
    RETURNING id
  `);
  const [config] = await exec<{ id: string }>(sql`
    INSERT INTO backup_configs (org_id, name, type, provider, provider_config)
    VALUES (${org!.id}, ${`Purge Order Config ${u}`}, 'file', 'local', ${JSON.stringify({ path: `/tmp/purge-order-${u}` })}::jsonb)
    RETURNING id
  `);
  return { orgId: org!.id, deviceId: device!.id, configId: config!.id, identity: `local::/tmp/purge-order-${u}` };
}

async function insertSnapshot(s: Seed, name: string, ageMs: number, expiresInMs: number): Promise<string> {
  const ts = new Date(Date.now() - ageMs).toISOString();
  const [job] = await exec<{ id: string }>(sql`
    INSERT INTO backup_jobs (org_id, config_id, device_id, status, started_at, completed_at)
    VALUES (${s.orgId}, ${s.configId}, ${s.deviceId}, 'completed', ${ts}::timestamptz, ${ts}::timestamptz)
    RETURNING id
  `);
  const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
  const [row] = await exec<{ id: string }>(sql`
    INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, backup_type, storage_identity,
                                  timestamp, expires_at, integrity_status, legal_hold, key_layout)
    VALUES (${s.orgId}, ${job!.id}, ${s.deviceId}, ${s.configId}, ${`${name}-${unique()}`}, 'file', ${s.identity},
            (${ts}::timestamptz AT TIME ZONE 'UTC'), (${expiresAt}::timestamptz AT TIME ZONE 'UTC'),
            'unattested_legacy', false, 'legacy_flat')
    RETURNING id
  `);
  return row!.id;
}

/** Waits until some other backend is blocked by `pid`, or the time runs out. */
async function waitUntilBlockedBy(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await exec<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
    `);
    if (rows.length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe('retention and device purge', () => {
  runDb('retention waits behind a purge that holds the device instead of locking a snapshot first', async () => {
    const s = await seed();
    await insertSnapshot(s, 'new1', 1 * HOUR_MS, 29 * DAY_MS);
    await insertSnapshot(s, 'old2', 31 * DAY_MS, -1 * DAY_MS);

    // Purge: the device row FOR UPDATE, then (once retention is waiting on
    // something it holds) the device's snapshot rows.
    let purgePid!: (pid: number) => void;
    const purgeStarted = new Promise<number>((resolve) => { purgePid = resolve; });
    let proceed!: () => void;
    const proceedSignal = new Promise<void>((resolve) => { proceed = resolve; });
    const purge = getTestDb()
      .transaction(async (tx) => {
        const [me] = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
        await tx.execute(sql`SELECT id FROM devices WHERE id = ${s.deviceId} FOR UPDATE`);
        purgePid(Number(me!.pid));
        await proceedSignal;
        await tx.execute(sql`DELETE FROM backup_snapshots WHERE device_id = ${s.deviceId}`);
      })
      .then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

    const pid = await purgeStarted;
    const run = cleanupExpiredSnapshots(s.orgId);
    // Retention reaches the device row while purge holds it.
    const blocked = await waitUntilBlockedBy(pid, 10_000);
    proceed();

    const purgeOutcome = await purge;
    const result = await run;

    expect(blocked).toBe(true);
    // Neither side was chosen as a deadlock victim.
    expect(purgeOutcome).toEqual({ ok: true });
    expect(result.failed).toBe(0);
    const left = await exec<{ id: string }>(sql`SELECT id FROM backup_snapshots WHERE device_id = ${s.deviceId}`);
    expect(left).toEqual([]);
  }, 30_000);
});
