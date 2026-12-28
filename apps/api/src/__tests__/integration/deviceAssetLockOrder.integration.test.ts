/**
 * Every transaction that row-locks a device and the discovered assets linking
 * it takes the device first, then the assets in ascending id
 * (services/deviceAssetLockOrder.ts). These tests run the real device move,
 * scan result writer, hardware-health ingest and device deletion two at a
 * time, with one side held between its device lock and its asset lock while
 * the other runs.
 *
 * A test pins the order of the side it holds between its two locks: with that
 * side's order reversed, the held side waits on the asset before it holds the
 * device, the other side takes the device, and the two deadlock. Which test
 * pins which side:
 *   - move: the "move first" tests (held on the low-id asset after its device
 *     lock);
 *   - scan: "the scan side" (held on its first asset write after its device
 *     lock);
 *   - ingest: "the ingest side" (held on the controller asset after its device
 *     locks);
 *   - delete: "the delete side" (held on the low-id asset by the cascade's own
 *     asset lock, after its own device lock).
 * The "delete first" tests take the delete's device lock in the test itself,
 * so they pin the other side only.
 *
 * The last block covers a link made between the scan's read and its asset
 * write: the scan then holds the asset but not the newly linked device, and
 * must not lock that device afterwards.
 *
 * Nothing here is timing-based. A side is held either by a blocker
 * transaction that row-locks the next row the side needs (and is committed
 * once the other side is seen waiting), or by a gate the test opens itself.
 * "Seen waiting" is read from pg_stat_activity.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { hardwareHealthSnapshotSchema } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceHardwareHealth, devices, discoveredAssets, discoveryJobs, discoveryProfiles, networkBaselines } from '../../db/schema';
import { processResults } from '../../jobs/discoveryWorker';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { deleteDeviceCascade } from '../../services/deviceDeletion';
import { ingestHardwareHealthSnapshot } from '../../services/hardwareHealth/ingest';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { pgErrorCode } from '../../utils/pgErrors';
import { getTestDb } from './setup';

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const BMC_MAC = '02:00:00:00:aa:01';

async function seed() {
  return sys(async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    const siteA = (await createSite({ orgId: orgA.id }))!;
    const siteB = (await createSite({ orgId: orgB.id }))!;
    const actor = await createUser({ partnerId: partner.id });
    const device = await createDevice({ orgId: orgA.id, siteId: siteA.id });
    // Two assets link the device (low and high id) and one does not. The
    // scan result below lists the high-id asset first: a scan walks hosts in
    // the order the agent sent them, not in id order.
    const inserted = await db.insert(discoveredAssets).values([
      { orgId: orgA.id, siteId: siteA.id, ipAddress: '10.61.0.11', assetType: 'workstation', linkedDeviceId: device.id, linkSource: 'auto' },
      { orgId: orgA.id, siteId: siteA.id, ipAddress: '10.61.0.12', assetType: 'workstation', linkedDeviceId: device.id, linkSource: 'auto' },
      { orgId: orgA.id, siteId: siteA.id, ipAddress: '10.61.0.13', assetType: 'workstation' },
    ]).returning({ id: discoveredAssets.id, ip: discoveredAssets.ipAddress });
    const linked = inserted.filter((a) => a.ip !== '10.61.0.13').sort((a, b) => a.id.localeCompare(b.id));
    const low = linked[0]!;
    const high = linked[1]!;
    const unlinked = inserted.find((a) => a.ip === '10.61.0.13')!;
    const [profile] = await db.insert(discoveryProfiles)
      .values({ orgId: orgA.id, siteId: siteA.id, name: 'lock-order', subnets: ['10.61.0.0/24'] })
      .returning({ id: discoveryProfiles.id });
    // The site's baseline exists already, so the scan does not create one: the
    // first lock it waits on is then a device or asset row, never the org.
    await db.insert(networkBaselines).values({ orgId: orgA.id, siteId: siteA.id, subnet: '10.61.0.0/24' });
    const [job] = await db.insert(discoveryJobs)
      .values({ profileId: profile!.id, orgId: orgA.id, siteId: siteA.id, status: 'running' })
      .returning({ id: discoveryJobs.id });
    return { orgA, orgB, siteA, siteB, actor, device, low, high, unlinked, profileId: profile!.id, jobId: job!.id };
  });
}
type Fixture = Awaited<ReturnType<typeof seed>>;

function move(f: Fixture, deviceId: string = f.device.id) {
  return sys(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId, sourceOrgId: f.orgA.id, targetOrgId: f.orgB.id, targetSiteId: f.siteB.id,
    targetOrgName: 'target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: f.actor.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  })));
}

/** The real scan result writer; hosts in the order given (agent order). */
function scan(f: Fixture, hosts: Array<{ ip: string; mac?: string }>) {
  return sys(() => processResults({
    type: 'process-results', jobId: f.jobId, profileId: f.profileId, orgId: f.orgA.id, siteId: f.siteA.id,
    hostsScanned: hosts.length, hostsDiscovered: hosts.length,
    hosts: hosts.map((h) => ({ ip: h.ip, hostname: `scanned-${h.ip}`, ...(h.mac ? { mac: h.mac } : {}) })) as never,
  }));
}

function ingest(f: Fixture) {
  const snapshot = hardwareHealthSnapshotSchema.parse({
    snapshotId: randomUUID(), sequence: 1, collectedAt: new Date().toISOString(), agentVersion: 'test',
    pollIntervalMinutes: 10, diskHealthIntervalMinutes: 60, tiersRun: ['raid'],
    sources: [{ source: 'ipmi', status: 'ok', complete: true }],
    components: [{
      componentKey: 'bmc:ipmi', componentType: 'bmc', source: 'ipmi', name: 'BMC', state: 'ok',
      attributes: { mac: BMC_MAC, ip: '10.61.0.11', vendor: 'Dell' },
    }],
  });
  return sys(() => ingestHardwareHealthSnapshot({
    device: { id: f.device.id, orgId: f.orgA.id }, snapshot, writer: 'agent', receivedAt: new Date(),
  }));
}

/**
 * The real delete, run whole, or held after its first statement (the device
 * lock, issued here exactly as deleteDeviceCascade issues it) until `hold.proceed`.
 */
function remove(f: Fixture, hold?: { locked: () => void; proceed: Promise<void> }, deviceId: string = f.device.id) {
  return sys(() => db.transaction(async (tx) => {
    if (hold) {
      await tx.execute(sql`SELECT id FROM devices WHERE id = ${deviceId} FOR UPDATE`);
      hold.locked();
      await hold.proceed;
    }
    await deleteDeviceCascade(tx, deviceId);
  }));
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/**
 * Holds `FOR UPDATE` on one row from a separate connection until released.
 * `held` resolves once the lock is taken.
 */
function blocker(table: 'discovered_assets' | 'device_hardware_health' | 'devices', column: 'id' | 'device_id', id: string) {
  const release = gate();
  const held = gate();
  const done = getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${id}::uuid FOR UPDATE`);
    held.open();
    await release.opened;
  });
  return { held: held.opened, release: release.open, done };
}

/** Waits until at least `n` backends of this database wait on a lock. */
async function waitForLockWaiters(n: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const rows = await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const activity = await getTestDb().execute(sql`
    SELECT state, wait_event_type, wait_event, left(query, 120) AS q FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()`);
  throw new Error(`fewer than ${n} transactions waited on a lock: ${JSON.stringify(activity)}`);
}

/**
 * Waits until a backend of this database waits on a lock while running a
 * statement that starts with `prefix` (case-insensitive). Used where the
 * waiter count alone cannot tell which lock a side has moved on to.
 */
async function waitForLockWaiterRunning(prefix: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const rows = await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND ltrim(query) ILIKE ${`${prefix}%`}`);
    if (Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0) >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const activity = await getTestDb().execute(sql`
    SELECT state, wait_event_type, wait_event, left(query, 120) AS q FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()`);
  throw new Error(`no transaction waited on a lock while running "${prefix}…": ${JSON.stringify(activity)}`);
}

/**
 * Errors a side catches and logs instead of throwing. The scan writer keeps
 * going after a failed host (and logs only the message, not the SQLSTATE), and
 * the ingest keeps going after a failed controller link, so "committed" alone
 * does not show that nothing deadlocked. In these tests neither may fail at all.
 */
const SWALLOWED = ['[DiscoveryWorker] Failed to process discovered host', '[hardware-health] BMC link failed'];
let swallowedErrors = 0;
beforeEach(() => {
  swallowedErrors = 0;
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console);
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      const first = typeof args[0] === 'string' ? args[0] : '';
      if (SWALLOWED.some((prefix) => first.startsWith(prefix)) || args.some((arg) => pgErrorCode(arg) === '40P01')) {
        swallowedErrors += 1;
      }
      original(...args);
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const outcome = (r: PromiseSettledResult<unknown>) =>
  r.status === 'fulfilled'
    ? 'committed'
    : String((r.reason as { cause?: { message?: string } })?.cause?.message ?? (r.reason as Error)?.message ?? r.reason);

async function links(f: Fixture) {
  const rows = await getTestDb().select({ id: discoveredAssets.id, linkedDeviceId: discoveredAssets.linkedDeviceId, hostname: discoveredAssets.hostname })
    .from(discoveredAssets).where(inArray(discoveredAssets.id, [f.low.id, f.high.id]));
  return Object.fromEntries(rows.map((r) => [r.id === f.low.id ? 'low' : 'high', { linkedDeviceId: r.linkedDeviceId, hostname: r.hostname }]));
}
async function deviceOrg(f: Fixture) {
  const [row] = await getTestDb().select({ orgId: devices.orgId }).from(devices).where(eq(devices.id, f.device.id));
  return row?.orgId ?? null;
}

describe('device move and a scan storing results for two assets linking the device (real DB)', () => {
  // High-id linked asset, then the unlinked one, then the low-id linked asset.
  const hosts = (f: Fixture) => [{ ip: f.high.ip! }, { ip: f.unlinked.ip! }, { ip: f.low.ip! }];

  it('scan first: the scan holds the high-id asset when the move starts; both commit', async () => {
    const f = await seed();
    const b = blocker('discovered_assets', 'id', f.unlinked.id);
    await b.held;
    const scanning = scan(f, hosts(f));
    await waitForLockWaiters(1); // the scan has stored the high-id asset and waits on the unlinked one
    const moving = move(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [scanResult, moveResult] = await Promise.allSettled([scanning, moving]);
    expect([outcome(scanResult), outcome(moveResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBe(f.orgB.id);
    expect(await links(f)).toEqual({
      low: { linkedDeviceId: null, hostname: `scanned-${f.low.ip}` },
      high: { linkedDeviceId: null, hostname: `scanned-${f.high.ip}` },
    });
  });

  it('move first: the move holds the device when the scan starts; both commit', async () => {
    const f = await seed();
    const b = blocker('discovered_assets', 'id', f.low.id);
    await b.held;
    const moving = move(f);
    await waitForLockWaiters(1); // the move waits on the low-id asset
    const scanning = scan(f, hosts(f));
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [moveResult, scanResult] = await Promise.allSettled([moving, scanning]);
    expect([outcome(moveResult), outcome(scanResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBe(f.orgB.id);
    expect(await links(f)).toEqual({
      low: { linkedDeviceId: null, hostname: `scanned-${f.low.ip}` },
      high: { linkedDeviceId: null, hostname: `scanned-${f.high.ip}` },
    });
  });
});

describe('the scan side: held between its device lock and its asset write (real DB)', () => {
  it('the scan holds the device and waits on the high-id asset; the move waits on the device; both commit', async () => {
    const f = await seed();
    const b = blocker('discovered_assets', 'id', f.high.id);
    await b.held;
    const scanning = scan(f, [{ ip: f.high.ip! }, { ip: f.unlinked.ip! }, { ip: f.low.ip! }]);
    await waitForLockWaiterRunning('update "discovered_assets"'); // past its device lock, at its first asset write
    const moving = move(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [scanResult, moveResult] = await Promise.allSettled([scanning, moving]);
    expect([outcome(scanResult), outcome(moveResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBe(f.orgB.id);
    expect(await links(f)).toEqual({
      low: { linkedDeviceId: null, hostname: `scanned-${f.low.ip}` },
      high: { linkedDeviceId: null, hostname: `scanned-${f.high.ip}` },
    });
  });
});

describe('device move and the hardware-health ingest linking the device controller (real DB)', () => {
  async function seedWithController() {
    const f = await seed();
    await getTestDb().update(discoveredAssets)
      .set({ macAddress: BMC_MAC, linkSource: 'agent_report' })
      .where(eq(discoveredAssets.id, f.low.id));
    await getTestDb().insert(deviceHardwareHealth).values({ deviceId: f.device.id, orgId: f.orgA.id });
    return f;
  }

  it('ingest first: the ingest holds the device when the move starts; both commit', async () => {
    const f = await seedWithController();
    const b = blocker('device_hardware_health', 'device_id', f.device.id);
    await b.held;
    const ingesting = ingest(f);
    await waitForLockWaiters(1); // the ingest holds the device and waits on its health row
    const moving = move(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [ingestResult, moveResult] = await Promise.allSettled([ingesting, moving]);
    expect([outcome(ingestResult), outcome(moveResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(ingestResult).toMatchObject({ value: { accepted: true } });
    expect(await deviceOrg(f)).toBe(f.orgB.id);
    expect((await links(f)).low).toEqual({ linkedDeviceId: null, hostname: null });
  });

  it('the ingest side, held between its device locks and its controller asset lock: the move waits on the device; both commit', async () => {
    const f = await seedWithController();
    const b = blocker('discovered_assets', 'id', f.low.id);
    await b.held;
    const ingesting = ingest(f);
    await waitForLockWaiters(1); // the ingest holds the device and waits on the controller asset
    const moving = move(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [ingestResult, moveResult] = await Promise.allSettled([ingesting, moving]);
    expect([outcome(ingestResult), outcome(moveResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(ingestResult).toMatchObject({ value: { accepted: true } });
    expect(await deviceOrg(f)).toBe(f.orgB.id);
    expect((await links(f)).low).toEqual({ linkedDeviceId: null, hostname: null });
  });

  it('move first: the ingest waits for the move, then refuses the moved device; nothing deadlocks', async () => {
    const f = await seedWithController();
    const b = blocker('discovered_assets', 'id', f.low.id);
    await b.held;
    const moving = move(f);
    await waitForLockWaiters(1);
    const ingesting = ingest(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [moveResult, ingestResult] = await Promise.allSettled([moving, ingesting]);
    expect([outcome(moveResult), outcome(ingestResult)])
      .toEqual(['committed', 'Hardware device missing or ownership changed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBe(f.orgB.id);
    expect((await links(f)).low).toEqual({ linkedDeviceId: null, hostname: null });
  });
});

describe('device move and device deletion (real DB)', () => {
  it('delete first: the move waits for the delete, then finds the device gone; nothing deadlocks', async () => {
    const f = await seed();
    const locked = gate();
    const proceed = gate();
    const deleting = remove(f, { locked: locked.open, proceed: proceed.opened });
    await locked.opened;
    const moving = move(f);
    await waitForLockWaiters(1); // the move waits on the device the delete holds
    proceed.open();

    const [deleteResult, moveResult] = await Promise.allSettled([deleting, moving]);
    expect([outcome(deleteResult), outcome(moveResult)]).toEqual(['committed', 'Device organization changed during move']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBeNull();
    expect(await links(f)).toEqual({
      low: { linkedDeviceId: null, hostname: null }, high: { linkedDeviceId: null, hostname: null },
    });
  });

  it('move first: the delete waits for the move, then deletes the moved device; both commit', async () => {
    const f = await seed();
    const b = blocker('discovered_assets', 'id', f.low.id);
    await b.held;
    const moving = move(f);
    await waitForLockWaiters(1);
    const deleting = remove(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [moveResult, deleteResult] = await Promise.allSettled([moving, deleting]);
    expect([outcome(moveResult), outcome(deleteResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBeNull();
    expect(await links(f)).toEqual({
      low: { linkedDeviceId: null, hostname: null }, high: { linkedDeviceId: null, hostname: null },
    });
  });
});

describe('the delete side: held between its device lock and its asset lock (real DB)', () => {
  it('the delete holds the device and waits on the low-id asset; the scan waits on the device; both commit', async () => {
    const f = await seed();
    const b = blocker('discovered_assets', 'id', f.low.id);
    await b.held;
    const deleting = remove(f);
    await waitForLockWaiterRunning('SELECT id FROM discovered_assets WHERE linked_device_id'); // the cascade's own asset lock
    const scanning = scan(f, [{ ip: f.high.ip! }, { ip: f.unlinked.ip! }, { ip: f.low.ip! }]);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [deleteResult, scanResult] = await Promise.allSettled([deleting, scanning]);
    expect([outcome(deleteResult), outcome(scanResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBeNull();
    expect(await links(f)).toEqual({
      low: { linkedDeviceId: null, hostname: `scanned-${f.low.ip}` },
      high: { linkedDeviceId: null, hostname: `scanned-${f.high.ip}` },
    });
  });
});

describe('a scan storing results and device deletion (real DB)', () => {
  // The scan writes the device row here: the asset is an automatic link whose
  // MAC the device does not own, so the scan drops the link and resets the
  // role it propagated.
  async function seedRoleFromScan() {
    const f = await seed();
    await getTestDb().update(devices)
      .set({ deviceRole: 'workstation', deviceRoleSource: 'discovery' })
      .where(eq(devices.id, f.device.id));
    await getTestDb().update(discoveredAssets)
      .set({ linkedDeviceId: null, linkSource: null })
      .where(eq(discoveredAssets.id, f.high.id));
    return f;
  }
  const scanLow = (f: Fixture) => scan(f, [{ ip: f.low.ip!, mac: '02:00:00:00:bb:01' }]);

  it('scan first: the delete waits for the scan; both commit', async () => {
    const f = await seedRoleFromScan();
    const b = blocker('discovered_assets', 'id', f.low.id);
    await b.held;
    const scanning = scanLow(f);
    await waitForLockWaiters(1);
    const deleting = remove(f);
    await waitForLockWaiters(2);
    b.release();
    await b.done;

    const [scanResult, deleteResult] = await Promise.allSettled([scanning, deleting]);
    expect([outcome(scanResult), outcome(deleteResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBeNull();
    expect((await links(f)).low).toEqual({ linkedDeviceId: null, hostname: `scanned-${f.low.ip}` });
  });

  it('delete first: the scan waits for the delete; both commit', async () => {
    const f = await seedRoleFromScan();
    const locked = gate();
    const proceed = gate();
    const deleting = remove(f, { locked: locked.open, proceed: proceed.opened });
    await locked.opened;
    const scanning = scanLow(f);
    await waitForLockWaiters(1); // the scan waits on the device the delete holds
    proceed.open();

    const [deleteResult, scanResult] = await Promise.allSettled([deleting, scanning]);
    expect([outcome(deleteResult), outcome(scanResult)]).toEqual(['committed', 'committed']);
    expect(swallowedErrors).toBe(0);
    expect(await deviceOrg(f)).toBeNull();
    expect((await links(f)).low).toEqual({ linkedDeviceId: null, hostname: `scanned-${f.low.ip}` });
  });
});

describe('a scan that finds the asset linked to another device after it read the row (real DB)', () => {
  // The scan reads the low-id asset linked to the fixture device and locks that
  // device. Before it writes the asset, an operator links the asset to a second
  // device of the same site. The scan then holds the asset but not the second
  // device, and the second device is moved or deleted while the scan holds the
  // asset. The scan must not lock the second device after the asset.
  //
  // The link is written as the link route writes it (approved, manual), and the
  // asset already carries the hostname the scan reports, so the scan's own
  // writes change nothing the topology change capture records: the only lock
  // the two sides can cross on is the second device.
  for (const side of ['move', 'delete'] as const) {
    it(`${side} of the newly linked device waits for the scan; both commit`, async () => {
      const f = await seed();
      const other = await sys(() => createDevice({ orgId: f.orgA.id, siteId: f.siteA.id }));
      const firstDevice = blocker('devices', 'id', f.device.id);
      await firstDevice.held;
      const scanning = scan(f, [{ ip: f.low.ip! }]);
      await waitForLockWaiterRunning('SELECT id FROM devices'); // read the asset, waits on the device it linked
      await getTestDb().update(discoveredAssets)
        .set({ linkedDeviceId: other.id, linkSource: 'manual', approvalStatus: 'approved', hostname: `scanned-${f.low.ip}`, isOnline: false })
        .where(eq(discoveredAssets.id, f.low.id));
      const asset = blocker('discovered_assets', 'id', f.low.id);
      await asset.held;
      firstDevice.release();
      await firstDevice.done;
      await waitForLockWaiterRunning('update "discovered_assets"'); // the scan now waits on the asset
      const acting = side === 'move' ? move(f, other.id) : remove(f, undefined, other.id);
      await waitForLockWaiterRunning(side === 'move' ? 'WITH linked AS MATERIALIZED' : 'SELECT id FROM discovered_assets WHERE linked_device_id');
      asset.release();
      await asset.done;

      const [scanResult, actResult] = await Promise.allSettled([scanning, acting]);
      expect([outcome(scanResult), outcome(actResult)]).toEqual(['committed', 'committed']);
      expect(swallowedErrors).toBe(0);
      const [row] = await getTestDb().select({
        linkedDeviceId: discoveredAssets.linkedDeviceId, hostname: discoveredAssets.hostname, isOnline: discoveredAssets.isOnline,
      }).from(discoveredAssets).where(eq(discoveredAssets.id, f.low.id));
      expect(row).toEqual({ linkedDeviceId: null, hostname: `scanned-${f.low.ip}`, isOnline: true });
      const [otherRow] = await getTestDb().select({ orgId: devices.orgId }).from(devices).where(eq(devices.id, other.id));
      expect(otherRow?.orgId ?? null).toBe(side === 'move' ? f.orgB.id : null);
    });
  }
});
