/**
 * #10057 gap 2: a manual "Scan now" goes through the capped dispatch claim,
 * against real Postgres. It waits in `queued` while the device is busy, can be
 * cancelled while it waits (or while its command is undelivered), and expires
 * at its queue expiry.
 */
import './setup';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { SECURITY_SCAN_SETTINGS_DEFAULTS } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceCommands, securityScans } from '../../db/schema';
import { claimAndDispatchScan, type ClaimOutcome } from '../../jobs/securityScanClaim';
import { getSecurityScanQueue, schedulePolicyScans, shutdownSecurityScanWorkers } from '../../jobs/securityScanJobs';
import { pumpSweeps, type PumpDispatchJob } from '../../jobs/securityScanSweepPump';
import { reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import type { AuthContext } from '../../middleware/auth';
import { cancelDeviceScan, startDeviceScan } from '../../services/securityScanStart';
import {
  assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

async function seed(opts: { online?: boolean } = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  await getTestDb().execute(sql`UPDATE devices SET agent_version = '0.124.0', status = ${opts.online === false ? 'offline' : 'online'}
                                 WHERE id = ${device.id}`);
  const user = await createUser({ partnerId: partner.id, email: `admin-${randomUUID()}@example.com` });
  await getTestDb().execute(sql`UPDATE users SET is_platform_admin = true WHERE id = ${user.id}`);
  const auth = {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: true },
    token: null,
    partnerId: null,
    orgId: null,
    scope: 'system',
    accessibleOrgIds: null,
    orgCondition: () => undefined,
    canAccessOrg: () => true,
  } as unknown as AuthContext;
  return { orgId: org.id, deviceId: device.id, auth };
}

const manualJob = (scanId: string) => ({ type: 'dispatch-scan' as const, scanId, origin: 'manual' as const });

async function scanRow(id: string) {
  const [row] = await getTestDb().select().from(securityScans).where(eq(securityScans.id, id));
  return row!;
}

async function commandCount(deviceId: string): Promise<number> {
  return (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId))).length;
}

async function startScan(w: Awaited<ReturnType<typeof seed>>, over: { paths?: string[]; scanType?: 'quick' | 'custom' } = {}) {
  const started = await startDeviceScan(w.auth, {
    deviceId: w.deviceId, scanType: over.scanType ?? 'quick', paths: over.paths, mfaSatisfied: false,
  });
  if (!started.ok) throw new Error(started.error);
  return started.scan.id;
}

describe('Scan now through the dispatch caps (#10057 gap 2)', () => {
  it('waits while the device already runs a scan, dispatches once the slot frees, with its stored paths', async () => {
    const w = await seed();
    const [busy] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO security_scans (org_id, device_id, scan_type, status, started_at)
      VALUES (${w.orgId}, ${w.deviceId}, 'quick', 'running', now()) RETURNING id`);

    const scanId = await startScan(w, { scanType: 'custom', paths: ['/srv'] });
    const queued = await scanRow(scanId);
    expect(queued).toMatchObject({ status: 'queued', commandId: null, paths: ['/srv'], callerMfaSatisfied: false });
    expect(queued.queueExpiresAt).toBeInstanceOf(Date);
    expect(await commandCount(w.deviceId)).toBe(0);

    expect(await claimAndDispatchScan(manualJob(scanId))).toMatchObject({ outcome: 'throttled', throttleReason: 'device cap 1' });
    expect((await scanRow(scanId)).status).toBe('queued');
    expect(await commandCount(w.deviceId)).toBe(0);

    await getTestDb().execute(sql`UPDATE security_scans SET status = 'completed', completed_at = now() WHERE id = ${busy!.id}`);
    expect((await claimAndDispatchScan(manualJob(scanId))).outcome).toBe('dispatched');
    const running = await scanRow(scanId);
    expect(running.status).toBe('running');
    const [cmd] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, running.commandId!));
    expect(cmd!.payload).toMatchObject({ scanRecordId: scanId, scanType: 'custom', paths: ['/srv'], timeoutMinutes: 720 });
  });

  it('a second Scan now on the same device is refused while the first waits', async () => {
    const w = await seed();
    const first = await startScan(w);
    expect(await startDeviceScan(w.auth, { deviceId: w.deviceId, scanType: 'full', mfaSatisfied: false })).toEqual({
      ok: false, status: 409, error: 'A scan is already queued for this device', scanId: first,
    });
  });

  it('cancel while waiting: the row is cancelled and a later claim does nothing', async () => {
    const w = await seed();
    const scanId = await startScan(w);
    expect(await cancelDeviceScan(w.auth, scanId)).toMatchObject({ ok: true, scan: { id: scanId, status: 'cancelled' } });
    expect((await scanRow(scanId)).status).toBe('cancelled');
    expect((await claimAndDispatchScan(manualJob(scanId))).outcome).toBe('skipped');
    expect(await commandCount(w.deviceId)).toBe(0);
  });

  it('cancel after dispatch to an offline device: the pending command is cancelled and the scan follows it', async () => {
    const w = await seed({ online: false });
    const scanId = await startScan(w);
    expect((await claimAndDispatchScan(manualJob(scanId))).outcome).toBe('dispatched');
    const { commandId } = await scanRow(scanId);
    expect(await cancelDeviceScan(w.auth, scanId)).toMatchObject({ ok: true });
    expect((await scanRow(scanId)).status).toBe('cancelled');
    const [cmd] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, commandId!));
    expect(cmd!.status).toBe('cancelled');
  });

  it('a delivered scan cannot be cancelled (409 SCAN_RUNNING)', async () => {
    const w = await seed();
    const scanId = await startScan(w);
    expect((await claimAndDispatchScan(manualJob(scanId))).outcome).toBe('dispatched');
    const { commandId } = await scanRow(scanId);
    await getTestDb().execute(sql`UPDATE device_commands SET status = 'sent', executed_at = now() WHERE id = ${commandId}`);
    expect(await cancelDeviceScan(w.auth, scanId)).toMatchObject({ ok: false, status: 409, code: 'SCAN_RUNNING' });
    expect((await scanRow(scanId)).status).toBe('running');
  });

  it('past its queue expiry: the claim expires it; the pump expires one whose job was lost and re-admits the rest', async () => {
    const w = await seed();
    const expiredByClaim = await startScan(w);
    await getTestDb().execute(sql`UPDATE security_scans SET queue_expires_at = now() - interval '1 minute' WHERE id = ${expiredByClaim}`);
    expect(await claimAndDispatchScan(manualJob(expiredByClaim))).toEqual({ outcome: 'expired', commandId: null });
    expect((await scanRow(expiredByClaim)).status).toBe('expired');

    const lost = await startScan(w);
    await getTestDb().execute(sql`UPDATE security_scans SET queue_expires_at = now() - interval '1 minute' WHERE id = ${lost}`);
    const other = await seed();
    const waiting = await startScan(other);

    const jobs: PumpDispatchJob[] = [];
    await pumpSweeps(new Date(), { enqueue: async (j) => { jobs.push(...j); } });
    expect((await scanRow(lost)).status).toBe('expired');
    expect(jobs).toContainEqual({ type: 'dispatch-scan', scanId: waiting, origin: 'manual' });
    expect(jobs.map((j) => j.scanId)).not.toContain(lost);
  });

  // ---- security review (TOCTOU): the caller is re-checked LIVE when the claim dispatches ----

  /** An org user holding devices:execute through an org role (not a platform admin). */
  async function seedOrgCaller() {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    await getTestDb().execute(sql`UPDATE devices SET agent_version = '0.124.0', status = 'online' WHERE id = ${device.id}`);
    const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `exec-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'organization', partnerId: partner.id, orgId: org.id });
    await grantRolePermissions(role.id, [{ resource: 'devices', action: 'execute' }, { resource: 'devices', action: 'read' }]);
    await assignUserToOrganization(user.id, org.id, role.id);
    const auth = {
      principal: { kind: 'user_session' },
      user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: false },
      token: null, partnerId: partner.id, orgId: org.id, scope: 'organization', accessibleOrgIds: [org.id],
      orgCondition: (col: never) => eq(col, org.id), canAccessOrg: (id: string) => id === org.id,
    } as unknown as AuthContext;
    return { orgId: org.id, deviceId: device.id, userId: user.id, roleId: role.id, auth };
  }

  async function queueAs(w: Awaited<ReturnType<typeof seedOrgCaller>>) {
    const started = await startDeviceScan(w.auth, { deviceId: w.deviceId, scanType: 'quick', mfaSatisfied: true });
    if (!started.ok) throw new Error(started.error);
    return started.scan.id;
  }

  it('control: an org caller who still holds devices:execute is dispatched', async () => {
    const w = await seedOrgCaller();
    const scanId = await queueAs(w);
    expect((await claimAndDispatchScan(manualJob(scanId))).outcome).toBe('dispatched');
  });

  it('devices:execute revoked after queueing → the claim cancels it and sends no command', async () => {
    const w = await seedOrgCaller();
    const scanId = await queueAs(w);
    await getTestDb().execute(sql`DELETE FROM role_permissions WHERE role_id = ${w.roleId}`);

    expect(await claimAndDispatchScan(manualJob(scanId))).toEqual({ outcome: 'cancelled', commandId: null });
    const row = await scanRow(scanId);
    expect(row.status).toBe('cancelled');
    expect(row.ruleSetErrors).toEqual([{ id: '*', code: 'caller_authority_revoked' }]);
    expect(row.commandId).toBeNull();
    expect(await commandCount(w.deviceId)).toBe(0);
  });

  it('caller deactivated after queueing → cancelled, no command', async () => {
    const w = await seedOrgCaller();
    const scanId = await queueAs(w);
    await getTestDb().execute(sql`UPDATE users SET status = 'disabled' WHERE id = ${w.userId}`);
    expect(await claimAndDispatchScan(manualJob(scanId))).toEqual({ outcome: 'cancelled', commandId: null });
    expect(await commandCount(w.deviceId)).toBe(0);
  });

  it("caller's site access narrowed away from the device after queueing → cancelled caller_out_of_scope", async () => {
    const w = await seedOrgCaller();
    const scanId = await queueAs(w);
    const otherSite = await createSite({ orgId: w.orgId });
    await getTestDb().execute(sql`UPDATE organization_users SET site_ids = ARRAY[${otherSite.id}]::uuid[]
                                   WHERE user_id = ${w.userId} AND org_id = ${w.orgId}`);
    expect(await claimAndDispatchScan(manualJob(scanId))).toEqual({ outcome: 'cancelled', commandId: null });
    expect((await scanRow(scanId)).ruleSetErrors).toEqual([{ id: '*', code: 'caller_out_of_scope' }]);
    expect(await commandCount(w.deviceId)).toBe(0);
  });
});


describe('scheduled scans reach the queue only after their rows commit', () => {
  afterAll(async () => {
    await shutdownSecurityScanWorkers();
  });

  it('a dispatch job never runs against a scheduled row it cannot see yet, and the row carries a queue expiry', async () => {
    const w = await seed();
    const queue = getSecurityScanQueue();
    const entry = {
      configPolicyId: randomUUID(),
      orgId: w.orgId,
      partnerId: null,
      settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
      deviceIds: [w.deviceId],
    };
    let scanId: string | undefined;
    const outcomes: ClaimOutcome['outcome'][] = [];
    // Plays the queue worker: the moment the dispatch job exists in Redis,
    // claim it on a separate connection, exactly as a worker process would.
    const workerPass = async (): Promise<boolean> => {
      if (!scanId || outcomes.length > 0) return outcomes.length > 0;
      const job = await queue.getJob(`security-scan-${scanId}`);
      if (!job) return false;
      const data = job.data;
      if (data.type !== 'dispatch-scan') throw new Error('unexpected job type');
      outcomes.push((await runOutsideDbContext(() => claimAndDispatchScan(data))).outcome);
      await job.remove();
      return true;
    };

    await withSystemDbAccessContext(async () => {
      expect(await schedulePolicyScans(entry, new Date())).toBe(1);
      const [row] = await db.select({ id: securityScans.id }).from(securityScans)
        .where(eq(securityScans.deviceId, w.deviceId));
      scanId = row!.id;
      // A worker that polls while the scheduler's transaction is still open.
      await workerPass();
    });

    const deadline = Date.now() + 10_000;
    while (!(await workerPass()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(outcomes).toEqual(['dispatched']);
    const row = await scanRow(scanId!);
    expect(row.status).toBe('running');
    expect(row.queueExpiresAt).toBeInstanceOf(Date);
  });

  it('a scheduled row whose dispatch job is lost is expired by the orphan finalizer at its queue expiry', async () => {
    const w = await seed();
    const entry = {
      configPolicyId: randomUUID(),
      orgId: w.orgId,
      partnerId: null,
      settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
      deviceIds: [w.deviceId],
    };
    expect(await withSystemDbAccessContext(() => schedulePolicyScans(entry, new Date()))).toBe(1);
    const [row] = await getTestDb().select().from(securityScans).where(eq(securityScans.deviceId, w.deviceId));
    await getSecurityScanQueue().remove(`security-scan-${row!.id}`);
    expect(row!.queueExpiresAt).toBeInstanceOf(Date);

    const noop = async (_jobs: readonly PumpDispatchJob[]) => {};
    await pumpSweeps(new Date(row!.queueExpiresAt!.getTime() + 1_000), { enqueue: noop });
    expect((await scanRow(row!.id)).status).toBe('expired');
  });
});


describe('scheduled scans to offline devices give their org slots back within the occurrence', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    await shutdownSecurityScanWorkers();
  });

  /** One org, `offline` offline devices and one online device, the online one LAST in claim order. */
  async function seedMostlyOffline(offline: number) {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const offlineIds: string[] = [];
    for (let i = 0; i < offline; i++) {
      const d = await createDevice({ orgId: org.id, siteId: site.id });
      offlineIds.push(d.id);
    }
    const online = await createDevice({ orgId: org.id, siteId: site.id });
    await getTestDb().execute(sql`UPDATE devices SET agent_version = '0.124.0', status = 'offline'
                                   WHERE org_id = ${org.id} AND id <> ${online.id}`);
    await getTestDb().execute(sql`UPDATE devices SET agent_version = '0.124.0', status = 'online' WHERE id = ${online.id}`);
    const entry = {
      configPolicyId: randomUUID(),
      orgId: org.id,
      partnerId: null,
      settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
      deviceIds: [...offlineIds, online.id],
    };
    return { orgId: org.id, offlineIds, onlineId: online.id, entry };
  }

  /**
   * The scheduler tick at `at`, then every dispatch job taken from the real
   * queue and claimed in device order (offline devices first, the worst order
   * for the online one). Returns the scan id and claim outcome per device.
   */
  async function tickAndClaim(entry: Awaited<ReturnType<typeof seedMostlyOffline>>['entry'], at: Date) {
    vi.setSystemTime(at);
    const created = await withSystemDbAccessContext(() => schedulePolicyScans(entry, new Date()));
    const rows = await getTestDb().select().from(securityScans)
      .where(sql`${securityScans.deviceId} IN (${sql.join(entry.deviceIds.map((id) => sql`${id}::uuid`), sql`, `)})
                 AND ${securityScans.status} = 'queued'`);
    const byDevice = new Map(rows.map((r) => [r.deviceId, r.id]));
    const queue = getSecurityScanQueue();
    const result = new Map<string, { scanId: string; outcome: ClaimOutcome['outcome'] }>();
    for (const deviceId of entry.deviceIds) {
      const scanId = byDevice.get(deviceId);
      if (!scanId) continue;
      let job = await queue.getJob(`security-scan-${scanId}`);
      // Date is frozen here: bound the wait by polls, not by the clock.
      for (let i = 0; !job && i < 200; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        job = await queue.getJob(`security-scan-${scanId}`);
      }
      if (!job || job.data.type !== 'dispatch-scan') throw new Error(`no dispatch job for scan ${scanId}`);
      const data = job.data;
      result.set(deviceId, { scanId, outcome: (await runOutsideDbContext(() => claimAndDispatchScan(data))).outcome });
      await job.remove();
    }
    return { created, result };
  }

  /** What runs on its own between ticks: the stale-command reaper and the pump's orphan finalizer. */
  async function backgroundJobsAt(at: Date) {
    vi.setSystemTime(at);
    await withSystemDbAccessContext(() => reapStaleDeviceCommands());
    await pumpSweeps(new Date(), { enqueue: async () => {} });
  }

  it('forty offline devices hold the org cap only until their delivery window ends; the online device then gets its scan, and again the next day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const w = await seedMostlyOffline(40);
    const day1 = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 1_000);

    const first = await tickAndClaim(w.entry, day1);
    expect(first.created).toBe(41);
    for (const id of w.offlineIds) expect(first.result.get(id)?.outcome).toBe('dispatched');
    expect(first.result.get(w.onlineId)?.outcome).toBe('throttled');

    // Every offline command must be delivered well before the row's own queue
    // expiry, or the slot frees only when the waiting online scan expires too.
    const onlineScan = first.result.get(w.onlineId)!.scanId;
    const { queueExpiresAt } = await scanRow(onlineScan);
    const cmds = await getTestDb().select({ deliverBy: deviceCommands.deliverBy }).from(deviceCommands)
      .where(sql`${deviceCommands.deviceId} IN (${sql.join(w.offlineIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
    expect(cmds).toHaveLength(40);
    for (const c of cmds) expect(c.deliverBy!.getTime()).toBeLessThan(queueExpiresAt!.getTime() - 60 * 60_000);

    // Past the delivery window, before the queue expiry: the reaper expires the
    // undelivered commands, the finalizer frees the slots, and the retried
    // claim for the online device is dispatched.
    const deliveryEnd = Math.max(...cmds.map((c) => c.deliverBy!.getTime()));
    await backgroundJobsAt(new Date(deliveryEnd + 3 * 60_000));
    for (const id of w.offlineIds) expect((await scanRow(first.result.get(id)!.scanId)).status).toBe('expired');
    expect(await runOutsideDbContext(() => claimAndDispatchScan({
      type: 'dispatch-scan', scanId: onlineScan, origin: 'policy_scheduler',
      configPolicyId: w.entry.configPolicyId, occurrenceIso: new Date(day1.getTime() - 1_000).toISOString(),
    }))).toMatchObject({ outcome: 'dispatched' });
    // The agent answers.
    await getTestDb().execute(sql`UPDATE security_scans SET status = 'completed', completed_at = now() WHERE id = ${onlineScan}`);
    await getTestDb().execute(sql`UPDATE device_commands SET status = 'completed', executed_at = now(), completed_at = now()
                                   WHERE device_id = ${w.onlineId}`);

    // The next daily tick: nothing of day 1 is still in flight, so every device
    // gets a row, and the online device again gets its scan inside the occurrence.
    const day2 = new Date(day1.getTime() + 24 * 60 * 60_000);
    const second = await tickAndClaim(w.entry, day2);
    expect(second.created).toBe(41);
    expect(second.result.get(w.onlineId)?.outcome).toBe('throttled');
    const cmds2 = await getTestDb().select({ deliverBy: deviceCommands.deliverBy }).from(deviceCommands)
      .where(sql`${deviceCommands.deviceId} IN (${sql.join(w.offlineIds.map((id) => sql`${id}::uuid`), sql`, `)})
                 AND ${deviceCommands.status} = 'pending'`);
    await backgroundJobsAt(new Date(Math.max(...cmds2.map((c) => c.deliverBy!.getTime())) + 3 * 60_000));
    expect(await runOutsideDbContext(() => claimAndDispatchScan({
      type: 'dispatch-scan', scanId: second.result.get(w.onlineId)!.scanId, origin: 'policy_scheduler',
      configPolicyId: w.entry.configPolicyId, occurrenceIso: new Date(day2.getTime() - 1_000).toISOString(),
    }))).toMatchObject({ outcome: 'dispatched' });
  }, 120_000);
});
