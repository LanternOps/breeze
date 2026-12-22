/**
 * Storage cleanup while a device moves to another organization.
 *
 * A run reads which organization owns each snapshot once, at its start, and
 * reads an organization's own records again when it reaches a destination. A
 * device moved in between takes its snapshot records along
 * (trigger breeze_cascade_device_org_id), so the destination's organization no longer
 * holds them and the snapshots look like folders nobody has a record of. They
 * must be kept: their records exist, in another organization.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/backupGcMovedDevice.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import * as rootedStorage from '../../services/backupRootedStorage';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSnapshotRetirements, backupSnapshots, devices, organizations, partners, sites,
} from '../../db/schema';
import {
  __backupGcTestHooks, backupGcResumeCursorFor, normalizeStorageIdentity, sweepUnreferencedBackupObjects,
} from '../../jobs/backupRetention';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const OLD = new Date(Date.now() - 20 * 86_400_000);

let stored: Map<string, string>;

/** One in-memory bucket; every object is older than all cleanup age limits. */
function fakeStorage() {
  vi.spyOn(rootedStorage, 'iterateRootedObjects').mockImplementation(async function* (_storage: unknown, prefix: string) {
    const items = [...stored.keys()].filter((key) => key.startsWith(`${prefix}/`)).sort().map((key) => ({ key, lastModified: OLD }));
    if (items.length > 0) yield items;
  } as never);
  vi.spyOn(rootedStorage, 'deleteRootedObjectKeys').mockImplementation((async (_storage: unknown, keys: string[]) => {
    for (const key of keys) stored.delete(key);
    return { deletedKeys: keys, failedKeys: [] };
  }) as never);
  const read = (key: string) => {
    const body = stored.get(key);
    if (body === undefined) throw Object.assign(new Error('not found'), { name: 'NoSuchKey' });
    return body;
  };
  vi.spyOn(rootedStorage, 'openRootedObjectStream').mockImplementation((async (_s: unknown, key: string) => Readable.from([Buffer.from(read(key))])) as never);
  vi.spyOn(rootedStorage, 'fetchRootedObjectText').mockImplementation((async (_s: unknown, key: string) => read(key)) as never);
}

function putSnapshot(id: string, backupPaths: string[], opts: { manifest?: boolean } = {}) {
  for (const path of backupPaths) if (path.startsWith(`snapshots/${id}/`)) stored.set(path, 'x');
  if (opts.manifest !== false) {
    stored.set(`snapshots/${id}/manifest.json`, JSON.stringify({ id, files: backupPaths.map((backupPath) => ({ sourcePath: `/${backupPath}`, backupPath })) }));
  }
}

async function seed() {
  return withSystemDbAccessContext(async () => {
    const u = randomUUID();
    const [partner] = await db.insert(partners).values({ name: u, slug: u, type: 'msp', plan: 'pro', status: 'active' }).returning({ id: partners.id });
    const org = async (name: string) => {
      const [row] = await db.insert(organizations).values({
        currencyCode: 'USD', partnerId: partner!.id, name, slug: `${name}-${u}`, type: 'customer', status: 'active',
      }).returning({ id: organizations.id });
      const [site] = await db.insert(sites).values({ orgId: row!.id, name }).returning({ id: sites.id });
      return { orgId: row!.id, siteId: site!.id };
    };
    const from = await org('from');
    const to = await org('to');
    const [device] = await db.insert(devices).values({
      orgId: from.orgId, siteId: from.siteId, agentId: u, hostname: u, osType: 'linux', osVersion: '1', architecture: 'x86_64',
      agentVersion: '0.0.0-test', backupVersion: '0.133.0', status: 'online',
    }).returning({ id: devices.id });
    const providerConfig = { bucket: `bucket-${u}`, region: 'us-east-1' };
    const [config] = await db.insert(backupConfigs).values({
      orgId: from.orgId, name: u, type: 'file', provider: 's3', providerConfig,
    }).returning({ id: backupConfigs.id });
    return { u, from, to, deviceId: device!.id, configId: config!.id, identity: normalizeStorageIdentity('s3', providerConfig)! };
  });
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const insertLive = (t: Seeded, snapshotId: string) => withSystemDbAccessContext(async () => {
  const [job] = await db.insert(backupJobs).values({
    orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, status: 'completed', snapshotId, storageIdentity: t.identity,
  }).returning({ id: backupJobs.id });
  await db.insert(backupSnapshots).values({
    orgId: t.from.orgId, jobId: job!.id, deviceId: t.deviceId, configId: t.configId, snapshotId, storageIdentity: t.identity, backupType: 'file', timestamp: OLD,
  });
});

const insertRetired = (t: Seeded, snapshotId: string) => withSystemDbAccessContext(() => db.insert(backupSnapshotRetirements).values({
  orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, snapshotId, storageIdentity: t.identity, backupType: 'file', reason: 'expired',
}));

/** Moves the device after the run read who owns what, before it reads this organization's own records. */
function moveDeviceDuringRun(t: Seeded) {
  let moved = 0;
  __backupGcTestHooks.beforeIdentityState = async (identity) => {
    if (identity.key !== t.identity || moved++ > 0) return;
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE devices SET org_id = ${t.to.orgId}::uuid, site_id = ${t.to.siteId}::uuid WHERE id = ${t.deviceId}::uuid`));
  };
  return () => moved;
}

const run = (t: Seeded) => sweepUnreferencedBackupObjects({ resumeCursor: backupGcResumeCursorFor(t.identity) });
const left = (id: string) => [...stored.keys()].filter((key) => key.startsWith(`snapshots/${id}/`)).length;

afterEach(() => {
  delete __backupGcTestHooks.beforeIdentityState;
  vi.restoreAllMocks();
});

describe('storage cleanup while a device moves to another organization', () => {
  runDb('keeps the live snapshots of the moved device, and still removes a folder no organization has a record of', async () => {
    const t = await seed();
    stored = new Map();
    fakeStorage();
    const live = `live-${t.u}`;
    const abandoned = `abandoned-${t.u}`;
    putSnapshot(live, [1, 2, 3].map((n) => `snapshots/${live}/files/${n}`));
    putSnapshot(abandoned, [1, 2, 3].map((n) => `snapshots/${abandoned}/files/${n}`));
    await insertLive(t, live);
    const moved = moveDeviceDuringRun(t);
    const result = await run(t);
    expect(moved()).toBeGreaterThan(0);
    const [row] = await withSystemDbAccessContext(() => db.execute(sql`SELECT org_id FROM backup_snapshots WHERE snapshot_id = ${live}`)) as unknown as Array<{ org_id: string }>;
    expect(row?.org_id).toBe(t.to.orgId);
    expect(left(live)).toBe(4);
    expect(left(abandoned)).toBe(0);
    expect(result.blockedIdentities).toBe(0);
  }, 60_000);

  runDb('keeps files of a retired snapshot that the moved device\'s live snapshot still uses', async () => {
    const t = await seed();
    stored = new Map();
    fakeStorage();
    const retired = `retired-${t.u}`;
    const remnant = `remnant-${t.u}`;
    const live = `live-${t.u}`;
    putSnapshot(retired, [`snapshots/${retired}/files/used`, `snapshots/${retired}/files/unused`]);
    putSnapshot(remnant, [`snapshots/${remnant}/files/used`], { manifest: false });
    putSnapshot(live, [`snapshots/${live}/files/own`, `snapshots/${retired}/files/used`, `snapshots/${remnant}/files/used`]);
    await insertRetired(t, retired);
    await insertRetired(t, remnant);
    await insertLive(t, live);
    const moved = moveDeviceDuringRun(t);
    await run(t);
    expect(moved()).toBeGreaterThan(0);
    expect(stored.has(`snapshots/${retired}/files/used`)).toBe(true);
    expect(stored.has(`snapshots/${remnant}/files/used`)).toBe(true);
    expect(left(live)).toBe(2);
  }, 60_000);

  runDb('without a move, removes the unused files of a retired snapshot as before', async () => {
    const t = await seed();
    stored = new Map();
    fakeStorage();
    const retired = `retired-${t.u}`;
    const live = `live-${t.u}`;
    putSnapshot(retired, [`snapshots/${retired}/files/used`, `snapshots/${retired}/files/unused`]);
    putSnapshot(live, [`snapshots/${live}/files/own`, `snapshots/${retired}/files/used`]);
    await insertRetired(t, retired);
    await insertLive(t, live);
    await run(t);
    expect([...stored.keys()].sort()).toEqual([
      `snapshots/${live}/files/own`, `snapshots/${live}/manifest.json`, `snapshots/${retired}/files/used`,
    ]);
  }, 60_000);
});
