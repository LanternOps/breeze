import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { BACKUP_HEALTH_SORTS, type BackupHealthOrder } from '@breeze/shared';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupProviderConnections, backupProviderCustomers, backupProviderDevices, devices } from '../../db/schema';
import { cursorFromRow, cursorHasFilter, encodeBackupHealthCursor } from '../../services/backupHealthCursor';
import { decodeOrderedCursor } from '../../services/backupHealthOrder';
import {
  BACKUP_HEALTH_SUMMARY_MAX_ROWS,
  listBackupHealthRows,
  listOrderedBackupHealth as readOrdered,
  summarizeBackupHealth,
  type BackupHealthFilter,
  type BackupHealthScope,
} from '../../services/backupHealthReadModel';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

// The order is made in memory, over what two SQL legs return under real
// policies. What only a database settles: that a chosen order shows the same
// rows as the list without one, for a caller of two organizations and for one
// who is limited to a site, and that the walk over its pages loses none.

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DAY = 86_400_000;

/**
 * Two organizations. The first has two sites with four devices each, all with
 * a backup of the same size, and two provider backups without a device, one of
 * them without a size. The second has two devices, one of them never backed up.
 */
async function seed() {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const [first, second] = [await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id })];
    const [siteA, siteB, siteC] = [
      await createSite({ orgId: first.id }), await createSite({ orgId: first.id }), await createSite({ orgId: second.id }),
    ];
    const user = await createUser({ partnerId: partner.id, orgId: first.id, email: `bh-order-${randomUUID().slice(0, 8)}@example.com` });
    // The admin handle, as in backupHealthReadModel.integration.test.ts: the insert trigger of `devices` needs it.
    const admin = getTestDb() as typeof db;
    const addDevice = async (orgId: string, siteId: string, hostname: string) => (await admin.insert(devices).values({
      orgId, siteId, hostname, agentId: randomUUID(), osType: 'windows', osVersion: '11', architecture: 'x86_64',
      agentVersion: '0.0.0-test', status: 'online',
    }).returning({ id: devices.id }))[0]!.id;

    const backUp = async (orgId: string, jobs: Array<{ deviceId: string; status?: 'completed' | 'failed'; daysAgo?: number; totalSize?: number }>) => {
      const [config] = await db.insert(backupConfigs)
        .values({ orgId, name: 'bh-order', type: 'file', provider: 'local', providerConfig: {} }).returning({ id: backupConfigs.id });
      await db.insert(backupJobs).values(jobs.map(({ deviceId, status = 'completed', daysAgo = 0, totalSize = 1024 }) => {
        const at = new Date(Date.now() - daysAgo * DAY - 3_600_000);
        return { orgId, configId: config!.id, deviceId, status, totalSize, startedAt: at, completedAt: at };
      }));
    };

    const inA: string[] = [];
    const inB: string[] = [];
    for (const n of [1, 2, 3, 10]) inA.push(await addDevice(first.id, siteA!.id, `SRV${n}`));
    // Two pairs of devices have the same name.
    for (const n of [1, 2, 7, 8]) inB.push(await addDevice(first.id, siteB!.id, `SRV${n}`));
    const other = await addDevice(second.id, siteC!.id, 'OTHER');
    const never = await addDevice(second.id, siteC!.id, 'NEVER');
    // Every device before the first write of this transaction: the insert trigger would wait for its locks.
    await backUp(first.id, [...inA, ...inB].map((deviceId, i) => ({ deviceId, daysAgo: i % 2, status: i === 5 ? 'failed' as const : 'completed' as const })));
    await backUp(second.id, [{ deviceId: other, daysAgo: 5, totalSize: 9_000_000 }]);

    const [connection] = await db.insert(backupProviderConnections).values({
      partnerId: partner.id, provider: 'cove', name: 'Cove', credentialsEncrypted: 'enc:test', vendorRootId: '1000', vendorRootName: 'Root',
    }).returning({ id: backupProviderConnections.id });
    const [customer] = await db.insert(backupProviderCustomers).values({
      connectionId: connection!.id, partnerId: partner.id, orgId: first.id,
      vendorCustomerId: 'c1', vendorCustomerName: 'Customer', mappingSource: 'manual',
    }).returning({ id: backupProviderCustomers.id });
    await db.insert(backupProviderDevices).values([['VENDOR-1', null], ['VENDOR-2', 1024]].map(([name, usedBytes]) => ({
      connectionId: connection!.id, partnerId: partner.id, orgId: first.id, customerId: customer!.id, provider: 'cove' as const,
      vendorDeviceId: String(name), vendorDeviceName: String(name), breezeDeviceId: null, usedBytes: usedBytes as number | null,
      status: 'completed' as const, lastSuccessAt: new Date(), lastSessionAt: new Date(),
    })));

    const context: DbAccessContext = {
      scope: 'partner', orgId: null, accessibleOrgIds: [first.id, second.id], accessiblePartnerIds: [partner.id], userId: user.id,
    };
    const orgContext: DbAccessContext = {
      scope: 'organization', orgId: first.id, accessibleOrgIds: [first.id], accessiblePartnerIds: [], userId: user.id,
    };
    return { first: first.id, second: second.id, siteA: siteA!.id, siteB: siteB!.id, never, other, context, orgContext };
  });
}

/** The ordered page of a list that one read takes whole. */
async function listOrderedBackupHealth(...args: Parameters<typeof readOrdered>) {
  const page = await readOrdered(...args);
  if (!page.complete) throw new Error('the list was cut');
  return page;
}

/** All pages of the list in this order, each asked for with the cursor of the one before. */
async function walk(scope: BackupHealthScope, by: BackupHealthOrder, limit: number, filter: BackupHealthFilter = {}) {
  const keys: string[] = [];
  let token: string | null = null;
  for (let i = 0; i < 50; i += 1) {
    const after = token === null ? null : decodeOrderedCursor(token, by);
    if (token !== null) expect(after).not.toBeNull();
    const page = await listOrderedBackupHealth(scope, { filter }, { by, after, limit });
    keys.push(...page.rows.map((row) => row.key));
    token = page.nextCursor;
    if (token === null) return keys;
  }
  throw new Error('the walk did not end');
}

describe('the order of the backup health list against real policies', () => {
  runDb('shows a caller of two organizations the same rows in every order, each once over all pages', async () => {
    const fx = await seed();
    const scope = { orgIds: [fx.first, fx.second] };
    await withDbAccessContext(fx.context, async () => {
      const plain = (await listBackupHealthRows(scope, { page: { limit: 200 } })).rows.map((row) => row.key).sort();
      expect(plain).toHaveLength(12);
      for (const sort of BACKUP_HEALTH_SORTS) {
        for (const order of ['asc', 'desc'] as const) {
          // Three on a page: the equal sizes, statuses and names lie over its borders.
          const walked = await walk(scope, { sort, order }, 3);
          expect(walked).toHaveLength(12);
          expect([...walked].sort()).toEqual(plain);
        }
      }
    });
  });

  runDb('puts the worst status first, and a row without a value last in both directions', async () => {
    const fx = await seed();
    const scope = { orgIds: [fx.first, fx.second] };
    await withDbAccessContext(fx.context, async () => {
      const read = async (sort: BackupHealthOrder['sort'], order: 'asc' | 'desc') =>
        (await listOrderedBackupHealth(scope, {}, { by: { sort, order }, after: null, limit: 200 })).rows;
      const worst = await read('status', 'asc');
      expect(worst[0]!.status).toBe('failed');
      expect(worst[1]!.deviceId).toBe(fx.never);
      expect(worst.at(-1)!.health).toBe('healthy');
      for (const order of ['asc', 'desc'] as const) {
        const byDate = await read('lastSuccess', order);
        expect(byDate.filter((row) => row.lastSuccessAt === null).length).toBeGreaterThan(0);
        expect(byDate.at(-1)!.lastSuccessAt).toBeNull();
        expect((await read('used', order)).at(-1)!.usedBytes).toBeNull();
      }
      expect((await read('used', 'desc'))[0]!.deviceId).toBe(fx.other);
      expect((await read('device', 'asc')).map((row) => row.name)).toEqual([
        'NEVER', 'OTHER', 'SRV1', 'SRV1', 'SRV2', 'SRV2', 'SRV3', 'SRV7', 'SRV8', 'SRV10', 'VENDOR-1', 'VENDOR-2',
      ]);
    });
  });

  runDb('keeps a caller who is limited to one site to its rows, in every order', async () => {
    const fx = await seed();
    const scope = { orgIds: [fx.first], siteIds: [fx.siteA] };
    await withDbAccessContext(fx.orgContext, async () => {
      const plain = (await listBackupHealthRows(scope, { page: { limit: 200 } })).rows;
      expect(plain.map((row) => row.name).sort()).toEqual(['SRV1', 'SRV10', 'SRV2', 'SRV3']);
      expect(new Set(plain.map((row) => row.siteId))).toEqual(new Set([fx.siteA]));
      for (const sort of BACKUP_HEALTH_SORTS) {
        for (const order of ['asc', 'desc'] as const) {
          expect((await walk(scope, { sort, order }, 3)).sort()).toEqual(plain.map((row) => row.key).sort());
        }
      }
      // The policies keep the other organization from this caller, also when it is asked for and no site narrows the list.
      const own = await walk({ orgIds: [fx.first] }, { sort: 'status', order: 'asc' }, 50);
      expect(own).toHaveLength(10);
      expect(await walk({ orgIds: [fx.first, fx.second] }, { sort: 'status', order: 'asc' }, 50)).toEqual(own);
      expect(await walk({ ...scope, siteIds: [] }, { sort: 'status', order: 'asc' }, 50)).toEqual([]);
    });
  });

  runDb('gives the summary, the rows and their history of the list without an order', async () => {
    const fx = await seed();
    const scope = { orgIds: [fx.first, fx.second] };
    const now = new Date();
    await withDbAccessContext(fx.context, async () => {
      for (const opts of [{ now }, { now, onlyWithBackup: true }, { now, filter: { health: ['critical' as const] } }, { now, sources: ['provider' as const] }]) {
        const ordered = await listOrderedBackupHealth(scope, opts, { by: { sort: 'errors', order: 'desc' }, after: null, limit: 200 });
        const plain = await listBackupHealthRows(scope, { ...opts, page: { limit: 200 } });
        const byKey = <T extends { key: string }>(rows: T[]) => [...rows].sort((a, b) => (a.key < b.key ? -1 : 1));
        expect(byKey(ordered.rows)).toEqual(byKey(plain.rows));
        expect(ordered.summary).toEqual(await summarizeBackupHealth(scope, opts));
      }
    });
  });

  runDb('opens for every part of the bars as many rows as it counts, page by page, for each caller', async () => {
    const fx = await seed();
    for (const [context, scope, size] of [
      [fx.context, { orgIds: [fx.first, fx.second] }, 12],
      [fx.orgContext, { orgIds: [fx.first], siteIds: [fx.siteB] }, 4],
      // The policies keep the second organization from this caller.
      [fx.orgContext, { orgIds: [fx.first, fx.second] }, 10],
    ] as const) {
      const where: BackupHealthScope = { orgIds: [...scope.orgIds], ...('siteIds' in scope && { siteIds: [...scope.siteIds] }) };
      await withDbAccessContext(context, async () => {
        const summary = await summarizeBackupHealth(where);
        for (const [name, counts] of [['lastStatus', summary.byStatus], ['recency', summary.byRecency]] as const) {
          let counted = 0;
          for (const [value, count] of Object.entries(counts)) {
            const filter = { [name]: [value] } as BackupHealthFilter;
            counted += count;
            const walked = await walk(where, { sort: 'status', order: 'asc' }, 2, filter);
            expect({ value, rows: new Set(walked).size, drawn: walked.length }).toEqual({ value, rows: count, drawn: count });
            const plain: string[] = [];
            let cursor: string | null = null;
            do {
              const page = await listBackupHealthRows(where, { filter, page: { limit: 2, cursor } });
              plain.push(...page.rows.map((row) => row.key));
              cursor = page.nextCursor;
              if (cursor) expect(cursorHasFilter(cursor, filter)).toBe(true);
            } while (cursor);
            expect([...plain].sort()).toEqual([...walked].sort());
            expect(new Set(plain).size).toBe(plain.length);
          }
          expect(counted).toBe(size);
        }
      });
    }
  });

  runDb('leaves the list without an order and its cursor as they were', async () => {
    const fx = await seed();
    const scope = { orgIds: [fx.first, fx.second] };
    await withDbAccessContext(fx.context, async () => {
      const all: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await listBackupHealthRows(scope, { page: { limit: 5, cursor } });
        all.push(...page.rows.map((row) => row.name));
        const last = page.rows.at(-1)!;
        if (page.nextCursor) {
          expect(page.nextCursor).toBe(encodeBackupHealthCursor(cursorFromRow(last)));
          expect(Buffer.from(page.nextCursor, 'base64url').toString()).toBe(JSON.stringify({ v: 1, n: last.name.toLowerCase(), k: last.key }));
        }
        cursor = page.nextCursor;
      } while (cursor);
      expect(all).toEqual(['NEVER', 'OTHER', 'SRV1', 'SRV1', 'SRV10', 'SRV2', 'SRV2', 'SRV3', 'SRV7', 'SRV8', 'VENDOR-1', 'VENDOR-2']);
    });
  });

  runDb('orders nothing when a source has more rows than one read takes, and the list without an order reaches them', async () => {
    const fx = await seed();
    const scope = { orgIds: [fx.first] };
    await withSystemDbAccessContext(() => db.execute(sql`
      insert into backup_provider_devices
        (connection_id, partner_id, org_id, customer_id, provider, vendor_device_id, vendor_device_name, status)
      select connection_id, partner_id, org_id, customer_id, provider, 'bulk-' || n, 'BULK-' || lpad(n::text, 6, '0'), 'completed'
      from backup_provider_devices, generate_series(1, ${BACKUP_HEALTH_SUMMARY_MAX_ROWS}::int) n
      where org_id = ${fx.first} and vendor_device_id = 'VENDOR-1'`));
    await withDbAccessContext(fx.context, async () => {
      const page = { by: { sort: 'device' as const, order: 'desc' as const }, after: null, limit: 5 };
      const answer = await readOrdered(scope, { sources: ['provider'] }, page);
      expect(answer).toEqual({ complete: false, summary: expect.anything() });
      const before = encodeBackupHealthCursor({ v: 1, n: `bulk-0${BACKUP_HEALTH_SUMMARY_MAX_ROWS}`, k: 'provider:ffffffff-ffff-4fff-bfff-ffffffffffff' });
      const last = await listBackupHealthRows(scope, { sources: ['provider'], page: { limit: 5, cursor: before } });
      expect(last.rows.map((row) => row.name)).toEqual(['VENDOR-1', 'VENDOR-2']);
      // The other source alone fits into one read.
      expect(await readOrdered(scope, { sources: ['breeze'] }, page)).toMatchObject({ complete: true });
    });
  }, 120_000);
});
