import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  backupConfigs,
  backupSeedSeries,
  backupSlaConfigs,
  backupJobs,
  backupProviderConnections,
  backupProviderCustomers,
  backupProviderDeviceHistory,
  backupProviderDevices,
  devices,
} from '../../db/schema';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';
import { verifiedBootableState } from '@breeze/shared';
import {
  BACKUP_HEALTH_SCAN_BATCH,
  getProviderAttentionItems,
  listBackupHealthRows,
  summarizeBackupHealth,
} from '../../services/backupHealthReadModel';

// Three claims that only a real database and real policies can settle:
//   1. an ORG token reads its provider device rows while the partner-axis
//      connection row stays invisible — and the rows are NOT marked stale;
//   2. a site-restricted caller loses unlinked provider rows entirely;
//   3. a device that is both first-party backed up and provider-linked yields
//      two rows and ONE endpoint in the summary; the unlinked provider device
//      counts as providerOnly; a device with no jobs is never dropped — but a
//      provider-linked device with no jobs is represented by its provider row
//      alone, not also by a `no_backups` placeholder (sweep D11).
//
// Everything above is a LEFT JOIN interacting with RLS, which a Drizzle mock
// asserts the shape of but can never actually exercise.

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function seedFixture() {
  return withSystemDbAccessContext(async () => {
    const unique = randomUUID().slice(0, 8);
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const user = await createUser({
      partnerId: partner.id,
      orgId: org.id,
      email: `backup-health-rm-${unique}@example.com`,
    });

    // Admin handle for `devices`: its partner-export insert trigger takes
    // partner locks that refuse inside an app-role seed transaction (same
    // reason backupProviderRls's seedTenant uses getTestDb() for devices).
    const testDb = getTestDb() as typeof db;
    const [deviceOne] = await testDb
      .insert(devices)
      .values({
        orgId: org.id,
        siteId: site!.id,
        agentId: randomUUID(),
        hostname: `bh-rm-one-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
      })
      .returning({ id: devices.id });
    const [deviceTwo] = await testDb
      .insert(devices)
      .values({
        orgId: org.id,
        siteId: site!.id,
        agentId: randomUUID(),
        hostname: `bh-rm-two-${unique}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
      })
      .returning({ id: devices.id });

    const [config] = await db
      .insert(backupConfigs)
      .values({
        orgId: org.id,
        name: `bh-rm config ${unique}`,
        type: 'file',
        provider: 'local',
        providerConfig: {},
      })
      .returning({ id: backupConfigs.id });

    await db.insert(backupJobs).values({
      orgId: org.id,
      configId: config!.id,
      deviceId: deviceOne!.id,
      status: 'completed',
      startedAt: new Date(),
      completedAt: new Date(),
      totalSize: 1024,
    });

    const [connection] = await db
      .insert(backupProviderConnections)
      .values({
        partnerId: partner.id,
        provider: 'cove',
        name: `Cove bh-rm ${unique}`,
        credentialsEncrypted: 'enc:test',
        vendorRootId: '1000',
        vendorRootName: 'RootPartner',
      })
      .returning({ id: backupProviderConnections.id });

    const [customer] = await db
      .insert(backupProviderCustomers)
      .values({
        connectionId: connection!.id,
        partnerId: partner.id,
        vendorCustomerId: `vendor-${unique}`,
        vendorCustomerName: `Customer ${unique}`,
        orgId: org.id,
        mappingSource: 'manual',
      })
      .returning({ id: backupProviderCustomers.id });

    // Linked provider row — same device as the first-party job, so this
    // device carries evidence from BOTH sources.
    await db.insert(backupProviderDevices).values({
      connectionId: connection!.id,
      partnerId: partner.id,
      orgId: org.id,
      customerId: customer!.id,
      provider: 'cove',
      vendorDeviceId: `vd-linked-${unique}`,
      vendorDeviceName: 'BH-RM-LINKED',
      breezeDeviceId: deviceOne!.id,
      status: 'completed',
      lastSuccessAt: new Date(),
      lastSessionAt: new Date(),
    });

    // Unlinked provider row — a vendor endpoint Breeze doesn't manage.
    await db.insert(backupProviderDevices).values({
      connectionId: connection!.id,
      partnerId: partner.id,
      orgId: org.id,
      customerId: customer!.id,
      provider: 'cove',
      vendorDeviceId: `vd-unlinked-${unique}`,
      vendorDeviceName: 'BH-RM-UNLINKED',
      breezeDeviceId: null,
      status: 'completed',
      lastSuccessAt: new Date(),
      lastSessionAt: new Date(),
    });

    const orgContext: DbAccessContext = {
      scope: 'organization',
      orgId: org.id,
      accessibleOrgIds: [org.id],
      accessiblePartnerIds: [],
      userId: user.id,
    };
    const partnerContext: DbAccessContext = {
      scope: 'partner',
      orgId: null,
      accessibleOrgIds: [org.id],
      accessiblePartnerIds: [partner.id],
      userId: user.id,
    };

    return { configId: config!.id, partner, org, site: site!, user, deviceOneId: deviceOne!.id, deviceTwoId: deviceTwo!.id, orgContext, partnerContext };
  });
}

describe('backupHealthReadModel against real policies', () => {
  runDb('reports runs that failed before they started as the latest, and a skipped occurrence not', async () => {
    const fx = await seedFixture();
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    const jobStatus = async () => (await withDbAccessContext(fx.orgContext, () =>
      listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } })
    )).rows.find((row) => row.key === `breeze:${fx.deviceOneId}`)?.status;
    const insert = (rows: Array<{ status: 'failed' | 'cancelled' | 'pending'; errorLog?: string; createdAt: Date }>) =>
      withSystemDbAccessContext(async () => {
        await db.insert(backupJobs).values(rows.map((row) => ({
          ...row, orgId: fx.org.id, configId: fx.configId, deviceId: fx.deviceOneId,
        })));
      });

    await insert([
      { status: 'cancelled', errorLog: '[scheduler] Skipped: the previous backup is still running', createdAt: later(1) },
      { status: 'pending', createdAt: later(2) },
    ]);
    expect(await jobStatus()).toBe('completed');

    await insert([10, 20, 30].map((m) => ({ status: 'failed' as const, errorLog: 'Device is offline', createdAt: later(m) })));
    expect(await jobStatus()).toBe('failed');
  });

  runDb('shows the size of the last restorable run, not what a stopped, failed or running one planned (#14381)', async () => {
    const fx = await seedFixture();
    const row = async (deviceId: string) => (await withDbAccessContext(fx.orgContext, () =>
      listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } })
    )).rows.find((r) => r.key === `breeze:${deviceId}`);
    const run = (deviceId: string, status: 'cancelled' | 'failed' | 'running' | 'partial', minutes: number, totalSize: number) =>
      withSystemDbAccessContext(async () => {
        const at = new Date(Date.now() + minutes * 60_000);
        await db.insert(backupJobs).values({ orgId: fx.org.id, configId: fx.configId, deviceId, status, startedAt: at, createdAt: at, totalSize });
      });

    for (const [i, [status, shown]] of ([['cancelled', 'interrupted'], ['failed', 'failed'], ['running', 'in_progress']] as const).entries()) {
      await run(fx.deviceOneId, status, i + 1, 8_000_000_000);
      expect(await row(fx.deviceOneId)).toMatchObject({ status: shown, usedBytes: 1024 });
    }
    await run(fx.deviceOneId, 'partial', 10, 2048);
    expect(await row(fx.deviceOneId)).toMatchObject({ usedBytes: 2048 });

    // Nothing restorable: no size, instead of a planned one.
    await run(fx.deviceTwoId, 'cancelled', 1, 8_000_000_000);
    expect(await row(fx.deviceTwoId)).toMatchObject({ status: 'interrupted', usedBytes: null });
  });

  runDb('reads one open seed under org RLS and uses the shortest active device grace', async () => {
    const fx = await seedFixture();
    const now = new Date('2026-12-14T00:00:00Z');
    const orgId = fx.org.id;
    const deviceId = fx.deviceTwoId;
    const selection = { orgId, deviceId, configId: fx.configId };
    await withSystemDbAccessContext(async () => {
      await db.insert(backupJobs).values({ ...selection, status: 'checkpointed', startedAt: now, completedAt: now });
      await db.insert(backupSeedSeries).values({
        ...selection, phase: 'seeding', filesCovered: 7, lastAdvanceAt: now,
        storageIdentity: 'example', layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
        openedAt: new Date(now.getTime() - 2 * 86400000),
      });
      await db.insert(backupSlaConfigs).values([30, 2].map(days => ({
        orgId, name: 'Grace ' + days, targetDevices: [deviceId], seedOverdueGraceDays: days,
        rpoTargetMinutes: 60, rtoTargetMinutes: 60,
      })));
    });
    await withDbAccessContext(fx.orgContext, async () => {
      const read = async (at: Date) => (await listBackupHealthRows({ orgIds: [orgId] }, {
        page: { limit: 50 }, now: at, filter: { status: ['in_progress'] },
      })).rows.filter(row => row.deviceId === deviceId);
      expect(await read(new Date(now.getTime() - 1))).toMatchObject([{ health: 'warning', seed: { overdue: false } }]);
      expect(await read(now)).toMatchObject([{
        status: 'in_progress', health: 'critical', covered: false, lastSuccessAt: null,
        seed: { phase: 'seeding', filesCovered: 7, stalled: false, overdue: true, lastCheckpointAt: now.toISOString() },
      }]);
    });
  });

  runDb('an org token sees its provider rows and treats the invisible connection as fresh', async () => {
    const fx = await seedFixture();
    await withDbAccessContext(fx.orgContext, async () => {
      const { rows } = await listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } });
      const providerRow = rows.find((r) => r.source === 'provider' && r.deviceId === fx.deviceOneId);
      expect(providerRow).toBeDefined();
      // The connection row itself is partner-axis and must NOT be readable
      // under an org token — treated as active/fresh, not stale.
      expect(providerRow!.stale).toBe(false);
      expect(providerRow!.health).not.toBe('unknown');
    });
  });

  runDb('verified-bootable fields are null for a Cove row and set for an Axcient row with is_healthy true', async () => {
    const fx = await seedFixture();
    const at = new Date('2026-11-05T03:12:00.000Z');
    const [template] = await withSystemDbAccessContext(() =>
      db
        .select({
          connectionId: backupProviderDevices.connectionId,
          customerId: backupProviderDevices.customerId,
        })
        .from(backupProviderDevices)
        .where(eq(backupProviderDevices.orgId, fx.org.id))
        .limit(1),
    );
    const unique = randomUUID().slice(0, 8);
    await withSystemDbAccessContext(() =>
      db.insert(backupProviderDevices).values({
        connectionId: template!.connectionId,
        partnerId: fx.partner.id,
        orgId: fx.org.id,
        customerId: template!.customerId,
        provider: 'axcient',
        vendorDeviceId: `vd-axcient-${unique}`,
        vendorDeviceName: 'BH-RM-AXCIENT',
        breezeDeviceId: null,
        status: 'completed',
        lastSuccessAt: new Date(),
        lastSessionAt: new Date(),
        verifiedBootableAt: at,
        verifiedBootable: true,
        verifiedBootableFailedChecks: [],
      }),
    );

    const insertAxcient = (name: string, evidence: Partial<typeof backupProviderDevices.$inferInsert>) =>
      withSystemDbAccessContext(() =>
        db.insert(backupProviderDevices).values({
          connectionId: template!.connectionId,
          partnerId: fx.partner.id,
          orgId: fx.org.id,
          customerId: template!.customerId,
          provider: 'axcient',
          vendorDeviceId: `vd-${name}-${unique}`,
          vendorDeviceName: name,
          breezeDeviceId: null,
          status: 'completed',
          lastSuccessAt: new Date(),
          lastSessionAt: new Date(),
          ...evidence,
        }),
      );
    await insertAxcient('BH-RM-AXCIENT-FAILED', {
      verifiedBootableAt: at,
      verifiedBootable: false,
      verifiedBootableFailedChecks: ['system_boot', 'check_disk'],
    });
    await insertAxcient('BH-RM-AXCIENT-NEVER', {});

    await withDbAccessContext(fx.partnerContext, async () => {
      const { rows } = await listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } });
      const axcient = rows.find((r) => r.name === 'BH-RM-AXCIENT');
      expect(axcient).toMatchObject({
        providerKey: 'axcient',
        verifiedBootable: true,
        verifiedBootableAt: at.toISOString(),
        verifiedBootableFailedChecks: [],
      });
      expect(verifiedBootableState(axcient!)).toBe('passed');

      const failed = rows.find((r) => r.name === 'BH-RM-AXCIENT-FAILED');
      expect(failed).toMatchObject({ verifiedBootable: false, verifiedBootableFailedChecks: ['system_boot', 'check_disk'] });
      expect(verifiedBootableState(failed!)).toBe('failed');

      const never = rows.find((r) => r.name === 'BH-RM-AXCIENT-NEVER');
      expect(never).toMatchObject({ verifiedBootable: null, verifiedBootableAt: null, verifiedBootableFailedChecks: null });
      expect(verifiedBootableState(never!)).toBe('never_run');

      const cove = rows.find((r) => r.name === 'BH-RM-UNLINKED');
      expect(cove).toMatchObject({
        providerKey: 'cove',
        verifiedBootable: null,
        verifiedBootableAt: null,
        verifiedBootableFailedChecks: null,
      });
      expect(verifiedBootableState(cove!)).toBe('not_applicable');

      const breeze = rows.find((r) => r.source === 'breeze' && r.deviceId === fx.deviceOneId);
      expect(breeze).toMatchObject({ verifiedBootable: null, verifiedBootableAt: null, verifiedBootableFailedChecks: null });
    });
  });

  runDb('a site-restricted caller loses unlinked provider rows', async () => {
    const fx = await seedFixture();
    await withDbAccessContext(fx.orgContext, async () => {
      const { rows } = await listBackupHealthRows(
        { orgIds: [fx.org.id], siteIds: [fx.site.id] },
        { page: { limit: 50 } },
      );
      expect(rows.filter((r) => r.source === 'provider' && r.deviceId === null)).toEqual([]);
      expect(rows.some((r) => r.source === 'provider' && r.deviceId === fx.deviceOneId)).toBe(true);
    });
  });

  runDb('emits two rows and one endpoint for a dual-source device', async () => {
    const fx = await seedFixture();
    await withDbAccessContext(fx.partnerContext, async () => {
      const { rows } = await listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } });
      expect(rows.filter((r) => r.deviceId === fx.deviceOneId)).toHaveLength(2);
      const summary = await summarizeBackupHealth({ orgIds: [fx.org.id] });
      expect(summary.endpoints.total).toBe(2); // two devices, not three rows
      expect(summary.providerOnly).toBe(1); // the unlinked vendor endpoint
    });
  });

  // D11 (sweep v0.116.0): a provider-linked device with NO first-party jobs
  // must not also surface a Breeze-leg `no_backups` placeholder row — the
  // provider row already represents it. Contrast with the dual-source test
  // above, where the first-party job is real evidence and keeps its own row.
  runDb('a provider-linked device without first-party jobs yields only its provider row', async () => {
    const fx = await seedFixture();
    await withSystemDbAccessContext(async () => {
      const [connection] = await db
        .select({ id: backupProviderDevices.connectionId, customerId: backupProviderDevices.customerId })
        .from(backupProviderDevices)
        .where(eq(backupProviderDevices.breezeDeviceId, fx.deviceOneId));
      await db.insert(backupProviderDevices).values({
        connectionId: connection!.id,
        partnerId: fx.partner.id,
        orgId: fx.org.id,
        customerId: connection!.customerId,
        provider: 'cove',
        vendorDeviceId: `vd-linked-two-${randomUUID().slice(0, 8)}`,
        vendorDeviceName: 'BH-RM-LINKED-TWO',
        breezeDeviceId: fx.deviceTwoId,
        status: 'completed',
        lastSuccessAt: new Date(),
        lastSessionAt: new Date(),
      });
    });
    await withDbAccessContext(fx.partnerContext, async () => {
      const { rows } = await listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } });
      const forTwo = rows.filter((r) => r.deviceId === fx.deviceTwoId);
      expect(forTwo).toHaveLength(1);
      expect(forTwo[0]!.source).toBe('provider');
      const summary = await summarizeBackupHealth({ orgIds: [fx.org.id] });
      expect(summary.byStatus.no_backups).toBe(0);
      expect(summary.endpoints.total).toBe(2);
    });
  });

  runDb('never drops a device that has no backup jobs', async () => {
    const fx = await seedFixture();
    await withDbAccessContext(fx.partnerContext, async () => {
      const { rows } = await listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } });
      expect(rows.some((r) => r.deviceId === fx.deviceTwoId && r.status === 'no_backups')).toBe(true);
    });
  });

  runDb('a provider device re-polled with an unchanged old success shows missed days, not green ones (#12025)', async () => {
    const fx = await seedFixture();
    const now = new Date();
    const stale = new Date(now.getTime() - 200 * 86_400_000);
    const dayAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
    const [template] = await withSystemDbAccessContext(() =>
      db
        .select({ connectionId: backupProviderDevices.connectionId, customerId: backupProviderDevices.customerId })
        .from(backupProviderDevices)
        .where(eq(backupProviderDevices.orgId, fx.org.id))
        .limit(1),
    );
    const [device] = await withSystemDbAccessContext(() =>
      db.insert(backupProviderDevices).values({
        connectionId: template!.connectionId,
        partnerId: fx.partner.id,
        orgId: fx.org.id,
        customerId: template!.customerId,
        provider: 'cove',
        vendorDeviceId: `vd-stale-${randomUUID().slice(0, 8)}`,
        vendorDeviceName: 'BH-RM-STALE',
        breezeDeviceId: null,
        status: 'completed',
        lastSuccessAt: stale,
        lastSessionAt: stale,
      }).returning({ id: backupProviderDevices.id }),
    );
    // What the sync stored before the fix: the stale snapshot's `completed`
    // once per polled day, carrying the same old lastSuccessAt.
    await withSystemDbAccessContext(() =>
      db.insert(backupProviderDeviceHistory).values(
        [3, 2, 1, 0].map((n) => ({
          providerDeviceId: device!.id,
          orgId: fx.org.id,
          day: dayAgo(n),
          status: 'completed' as const,
          lastSuccessAt: stale,
        })),
      ),
    );

    await withDbAccessContext(fx.orgContext, async () => {
      const { rows } = await listBackupHealthRows({ orgIds: [fx.org.id] }, { page: { limit: 50 } });
      const row = rows.find((r) => r.name === 'BH-RM-STALE');
      expect(row).toBeDefined();
      const cells = new Map(row!.history28d.map((c) => [c.day, c.status]));
      expect(cells.get(dayAgo(3))).toBe('no_backups');
      expect(cells.get(dayAgo(2))).toBe('no_backups');
      expect(cells.get(dayAgo(1))).toBe('no_backups');
      expect(cells.get(dayAgo(0))).toBeNull();
      expect(row!.history28d.some((c) => c.status === 'completed')).toBe(false);
      expect(row!.recency).toBe('over_48h');

      // The Status card counts it as overdue; the raw vendor status stays `completed`.
      const summary = await summarizeBackupHealth({ orgIds: [fx.org.id] }, { sources: ['provider'] });
      expect(summary.byStatusBucket.overdue).toBeGreaterThanOrEqual(1);
      expect(summary.byStatus.completed).toBe(summary.byStatusBucket.completed + summary.byStatusBucket.overdue);
    });
  });
});

// #12677: the dashboard's provider attention list must find a critical row no
// matter how many healthy rows sort ahead of it, and must read in a stable
// order. Only real SQL settles both: the recent-success skip and the keyset
// paging are WHERE / ORDER BY clauses a Drizzle mock never evaluates.
describe('getProviderAttentionItems against real policies', () => {
  const HOUR = 3_600_000;

  async function insertProviderRows(
    fx: Awaited<ReturnType<typeof seedFixture>>,
    rows: Array<{ id: string; name: string; status: 'completed' | 'failed' | 'paused'; lastSuccessAt: Date | null }>,
  ) {
    const [template] = await withSystemDbAccessContext(() =>
      db
        .select({ connectionId: backupProviderDevices.connectionId, customerId: backupProviderDevices.customerId })
        .from(backupProviderDevices)
        .where(eq(backupProviderDevices.orgId, fx.org.id))
        .limit(1),
    );
    await withSystemDbAccessContext(() =>
      db.insert(backupProviderDevices).values(
        rows.map((r) => ({
          id: r.id,
          connectionId: template!.connectionId,
          partnerId: fx.partner.id,
          orgId: fx.org.id,
          customerId: template!.customerId,
          provider: 'cove' as const,
          vendorDeviceId: `vd-${r.id}`,
          vendorDeviceName: r.name,
          breezeDeviceId: null,
          status: r.status,
          lastSuccessAt: r.lastSuccessAt,
          lastSessionAt: r.lastSuccessAt,
        })),
      ),
    );
  }

  runDb('finds a failed device that sorts after 80 healthy ones, and judges the 48-hour edge by the classifier', async () => {
    const fx = await seedFixture();
    const now = new Date();
    const tail = () => randomUUID().slice(9);
    const failedId = `ffffffff-${tail()}`;
    const overdueId = `fffffffe-${tail()}`;
    const neverId = `fffffffc-${tail()}`;
    await insertProviderRows(fx, [
      ...Array.from({ length: 80 }, (_, i) => ({
        id: `00000000-${tail()}`,
        name: `BH-RM-OK-${i}`,
        status: 'completed' as const,
        lastSuccessAt: new Date(now.getTime() - HOUR),
      })),
      // Completed with no success on record: critical ("never"). SQL must keep
      // it even though `last_success_at < cutoff` is NULL for it.
      { id: neverId, name: 'BH-RM-NEVER', status: 'completed', lastSuccessAt: null },
      // Completed but 47 h ago: a warning, never critical, and skipped in SQL.
      { id: `fffffffd-${tail()}`, name: 'BH-RM-47H', status: 'completed', lastSuccessAt: new Date(now.getTime() - 47 * HOUR) },
      // Completed exactly 48 h ago: critical by the classifier, so SQL must keep it.
      { id: overdueId, name: 'BH-RM-48H', status: 'completed', lastSuccessAt: new Date(now.getTime() - 48 * HOUR) },
      { id: failedId, name: 'BH-RM-FAILED', status: 'failed', lastSuccessAt: null },
    ]);

    await withDbAccessContext(fx.orgContext, async () => {
      const items = await getProviderAttentionItems(fx.org.id, { allowedDeviceIds: null, limit: 20, now });
      expect(items.map((i) => i.id)).toEqual([`provider:${neverId}`, `provider:${overdueId}`, `provider:${failedId}`]);
    });
  });

  runDb('keyset-pages past a full page of non-critical rows to the failed device behind it', async () => {
    const fx = await seedFixture();
    const tail = () => randomUUID().slice(9);
    const failedId = `ffffffff-${tail()}`;
    // Paused rows are never critical and are not recent successes, so SQL
    // returns them: one full page plus one row, all sorting before the failure.
    await insertProviderRows(fx, [
      ...Array.from({ length: BACKUP_HEALTH_SCAN_BATCH + 1 }, (_, i) => ({
        id: `00000000-${tail()}`,
        name: `BH-RM-PAUSED-${i}`,
        status: 'paused' as const,
        lastSuccessAt: new Date(Date.now() - 72 * HOUR),
      })),
      { id: failedId, name: 'BH-RM-FAILED', status: 'failed', lastSuccessAt: null },
    ]);

    await withDbAccessContext(fx.orgContext, async () => {
      const items = await getProviderAttentionItems(fx.org.id, { allowedDeviceIds: null, limit: 20, now: new Date() });
      expect(items.map((i) => i.id)).toEqual([`provider:${failedId}`]);
    });
  });

  runDb('returns at most `limit` items, the same ones in the same order on every read', async () => {
    const fx = await seedFixture();
    const prefix = randomUUID().slice(0, 4);
    const ids = Array.from({ length: 25 }, (_, i) => `${prefix}${String(i).padStart(4, '0')}-${randomUUID().slice(9)}`);
    // Inserted in reverse so physical order and id order disagree.
    await insertProviderRows(
      fx,
      [...ids].reverse().map((id, i) => ({ id, name: `BH-RM-FAIL-${i}`, status: 'failed' as const, lastSuccessAt: null })),
    );

    await withDbAccessContext(fx.orgContext, async () => {
      const first = await getProviderAttentionItems(fx.org.id, { allowedDeviceIds: null, limit: 20, now: new Date() });
      const second = await getProviderAttentionItems(fx.org.id, { allowedDeviceIds: null, limit: 20, now: new Date() });
      expect(first.map((i) => i.id)).toEqual(ids.slice(0, 20).map((id) => `provider:${id}`));
      expect(second).toEqual(first);
    });
  });
});
