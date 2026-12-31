/**
 * Storage cleanup and devices that move to another organization, and storage
 * that several organizations use.
 *
 * A device move restamps the organization of its snapshot and retirement rows
 * (trigger breeze_cascade_device_org_id) while the rows keep naming the
 * configuration, so the old organization's cleanup still sweeps that storage.
 * Whatever the timing, it must keep the moved device's live snapshots and
 * every file they use, also in older folders.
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
import postgres from 'postgres';
import { eq, sql } from 'drizzle-orm';
import * as rootedStorage from '../../services/backupRootedStorage';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSnapshotIdReservations, backupSnapshotRetirements, backupSnapshots, devices, organizations, partners, sites,
} from '../../db/schema';
import {
  __backupGcTestHooks, backupGcResumeCursorFor, cleanupExpiredSnapshots, normalizeStorageIdentity, sweepUnreferencedBackupObjects,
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

type LiveExtra = Partial<typeof backupSnapshots.$inferInsert>;
/** Attested, as every snapshot written since server-issued storage sessions; `extra` overrides. */
const insertLive = (t: Seeded, snapshotId: string, extra: LiveExtra = {}) => withSystemDbAccessContext(async () => {
  const [job] = await db.insert(backupJobs).values({
    orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, status: 'completed', snapshotId, storageIdentity: t.identity,
  }).returning({ id: backupJobs.id });
  await db.insert(backupSnapshots).values({
    orgId: t.from.orgId, jobId: job!.id, deviceId: t.deviceId, configId: t.configId, snapshotId, storageIdentity: t.identity, backupType: 'file', timestamp: OLD,
    integrityStatus: 'attested', ...extra,
  });
});

const insertRetired = (t: Seeded, snapshotId: string) => withSystemDbAccessContext(() => db.insert(backupSnapshotRetirements).values({
  orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, snapshotId, storageIdentity: t.identity, backupType: 'file', reason: 'expired',
}));

const move = (t: { deviceId: string }, dest: { orgId: string; siteId: string }) => withSystemDbAccessContext(() => db.execute(sql`
  UPDATE devices SET org_id = ${dest.orgId}::uuid, site_id = ${dest.siteId}::uuid WHERE id = ${t.deviceId}::uuid`));

/** Moves the device after the run read who owns what, before it reads the old organization's own records. */
function moveDuringRun(t: Seeded) {
  let moved = false;
  __backupGcTestHooks.beforeIdentityState = async (identity) => {
    if (moved || identity.key !== t.identity || identity.orgId !== t.from.orgId) return;
    moved = true;
    await move(t, t.to);
  };
  return () => moved;
}

/** Holds a second connection's transaction open for `ms` after its statements ran. */
async function heldTransaction(ms: number, statements: (tx: postgres.TransactionSql) => Promise<unknown>) {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const done = client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await statements(tx);
    started();
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  await Promise.race([ready, done]);
  return async () => { await done; await client.end(); };
}

const run = (t: Seeded) => sweepUnreferencedBackupObjects({ resumeCursor: backupGcResumeCursorFor(t.identity) });
const left = (id: string) => [...stored.keys()].filter((key) => key.startsWith(`snapshots/${id}/`)).length;

/** A live snapshot that uses one file of an older folder; the other file there is unused. */
function chain(t: Seeded) {
  stored = new Map();
  fakeStorage();
  const older = `older-${t.u}`;
  const live = `live-${t.u}`;
  const used = `snapshots/${older}/files/used`;
  const unused = `snapshots/${older}/files/unused`;
  putSnapshot(older, [used, unused]);
  putSnapshot(live, [`snapshots/${live}/files/own`, used]);
  return { older, live, used, unused };
}

const shareStorage = (t: Seeded) => withSystemDbAccessContext(() => db.insert(backupConfigs).values({
  orgId: t.to.orgId, name: `second-${t.u}`, type: 'file', provider: 's3', providerConfig: { bucket: `bucket-${t.u}`, region: 'us-east-1' },
}));

/** A live snapshot of a device of the second organization, written to the shared storage through its own configuration. */
async function insertSecondOrgSnapshot(t: Seeded, uses: string[], extra: LiveExtra = {}) {
  const second = `second-${t.u}`;
  putSnapshot(second, [`snapshots/${second}/files/own`, ...uses]);
  const deviceId = await withSystemDbAccessContext(async () => {
    const [device] = await db.insert(devices).values({
      orgId: t.to.orgId, siteId: t.to.siteId, agentId: second, hostname: second, osType: 'linux', osVersion: '1', architecture: 'x86_64',
      agentVersion: '0.0.0-test', backupVersion: '0.133.0', status: 'online',
    }).returning({ id: devices.id });
    const [config] = await db.select({ id: backupConfigs.id }).from(backupConfigs).where(eq(backupConfigs.orgId, t.to.orgId));
    await insertLive({ ...t, from: t.to, deviceId: device!.id, configId: config!.id }, second, extra);
    return device!.id;
  });
  return { second, deviceId };
}

afterEach(() => {
  delete __backupGcTestHooks.beforeIdentityState;
  delete __backupGcTestHooks.afterFenceRead;
  vi.restoreAllMocks();
});

describe('storage cleanup and a device that moves to another organization', () => {
  runDb('keeps the live snapshots of a device moved during the run and a backup without any record, and still removes an unfinished upload', async () => {
    const t = await seed();
    stored = new Map();
    fakeStorage();
    const live = `live-${t.u}`;
    const manifestOnly = `manifest-only-${t.u}`;
    const noRecord = `no-record-${t.u}`;
    const unfinished = `unfinished-${t.u}`;
    putSnapshot(live, [1, 2, 3].map((n) => `snapshots/${live}/files/${n}`));
    // An unchanged later backup: nothing in its own folder but the manifest.
    putSnapshot(manifestOnly, [1, 2, 3].map((n) => `snapshots/${live}/files/${n}`));
    putSnapshot(noRecord, [1, 2, 3].map((n) => `snapshots/${noRecord}/files/${n}`));
    putSnapshot(unfinished, [1, 2, 3].map((n) => `snapshots/${unfinished}/files/${n}`), { manifest: false });
    await insertLive(t, live);
    await insertLive(t, manifestOnly);
    const moved = moveDuringRun(t);
    const result = await run(t);
    expect(moved()).toBe(true);
    const [row] = await withSystemDbAccessContext(() => db.execute(sql`SELECT org_id FROM backup_snapshots WHERE snapshot_id = ${live}`)) as unknown as Array<{ org_id: string }>;
    expect(row?.org_id).toBe(t.to.orgId);
    expect(left(live)).toBe(4);
    expect(left(manifestOnly)).toBe(1);
    expect(left(noRecord)).toBe(4);
    expect(left(unfinished)).toBe(0);
    expect(result.blockedIdentities).toBe(0);
  }, 60_000);

  for (const record of ['a retired snapshot', 'a retired snapshot without a manifest', 'no record'] as const) {
    for (const when of ['before', 'during'] as const) {
      runDb(`keeps the file a moved live snapshot uses in a folder with ${record}, moved ${when} the run`, async () => {
        const t = await seed();
        const c = chain(t);
        if (record === 'a retired snapshot without a manifest') stored.delete(`snapshots/${c.older}/manifest.json`);
        if (record !== 'no record') await insertRetired(t, c.older);
        await insertLive(t, c.live);
        const moved = when === 'during' ? moveDuringRun(t) : null;
        if (when === 'before') await move(t, t.to);
        await run(t);
        await run(t);
        expect(moved?.() ?? true).toBe(true);
        expect(stored.has(c.used)).toBe(true);
        expect(left(c.live)).toBe(2);
      }, 60_000);
    }
  }

  runDb('keeps the file when the device moves away before the old organization\'s records are read and back after', async () => {
    const t = await seed();
    const c = chain(t);
    await insertRetired(t, c.older);
    await insertLive(t, c.live);
    const moved = moveDuringRun(t);
    let back = false;
    __backupGcTestHooks.afterFenceRead = async (identity) => {
      if (back || !moved() || identity.key !== t.identity || identity.orgId !== t.from.orgId) return;
      back = true;
      await move(t, t.from);
    };
    await run(t);
    expect(back).toBe(true);
    expect(stored.has(c.used)).toBe(true);
  }, 60_000);

  runDb('keeps the file when the device moves back between the read of live and the read of retired snapshots', async () => {
    const t = await seed();
    const c = chain(t);
    await insertRetired(t, c.older);
    await insertLive(t, c.live);
    let finish: (() => Promise<void>) | undefined;
    __backupGcTestHooks.beforeIdentityState = async (identity) => {
      if (finish || identity.key !== t.identity || identity.orgId !== t.from.orgId) return;
      await move(t, t.to);
      // The live read runs before this commits; the retired read waits for it.
      finish = await heldTransaction(1500, async (tx) => {
        await tx`UPDATE devices SET org_id = ${t.from.orgId}, site_id = ${t.from.siteId} WHERE id = ${t.deviceId}`;
        await tx`LOCK TABLE backup_snapshot_retirements IN ACCESS EXCLUSIVE MODE`;
      });
    };
    await run(t);
    await finish!();
    expect(stored.has(c.used)).toBe(true);
  }, 60_000);

  runDb('does not retire a snapshot under the old organization when its device moved after it was listed as expired', async () => {
    const t = await seed();
    const c = chain(t);
    await insertLive(t, c.older);
    await insertLive(t, c.live);
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE backup_snapshots SET
        expires_at = CASE WHEN snapshot_id = ${c.older} THEN now() - interval '1 day' ELSE now() + interval '30 days' END,
        timestamp = CASE WHEN snapshot_id = ${c.older} THEN now() - interval '30 days' ELSE now() - interval '20 days' END
      WHERE device_id = ${t.deviceId}::uuid`));
    const finish = await heldTransaction(1500, (tx) =>
      tx`UPDATE devices SET org_id = ${t.to.orgId}, site_id = ${t.to.siteId} WHERE id = ${t.deviceId}`);
    await cleanupExpiredSnapshots(t.from.orgId);
    await finish();
    const retired = await withSystemDbAccessContext(() => db.execute(sql`SELECT 1 FROM backup_snapshot_retirements WHERE snapshot_id = ${c.older}`));
    expect(retired).toHaveLength(0);
    await run(t);
    expect(stored.has(c.used)).toBe(true);
  }, 60_000);

  for (const record of ['live', 'retired'] as const) {
    for (const folder of ['files and a manifest', 'only a manifest', 'only files'] as const) {
      runDb(`keeps a folder with ${folder} that gets a ${record} record after the run read the records`, async () => {
        const t = await seed();
        stored = new Map();
        fakeStorage();
        const late = `late-${t.u}`;
        putSnapshot(late, folder === 'only a manifest' ? [] : [`snapshots/${late}/files/1`], { manifest: folder !== 'only files' });
        const before = left(late);
        let recorded = false;
        __backupGcTestHooks.afterFenceRead = async (identity) => {
          if (recorded || identity.key !== t.identity) return;
          recorded = true;
          await (record === 'live' ? insertLive(t, late) : insertRetired(t, late));
        };
        await run(t);
        expect(recorded).toBe(true);
        expect(left(late)).toBe(before);
      }, 60_000);
    }
  }

  runDb('keeps folders without a record while a moved live snapshot has no manifest in the storage', async () => {
    const t = await seed();
    const c = chain(t);
    await insertLive(t, c.live);
    await move(t, t.to);
    stored.delete(`snapshots/${c.live}/manifest.json`);
    const result = await run(t);
    expect(stored.has(c.used)).toBe(true);
    // The old organization's own cleanup is not stopped by it.
    expect(result.blockedIdentities).toBe(0);
  }, 60_000);

  runDb('without a move, removes the unused files of a retired snapshot as before', async () => {
    const t = await seed();
    const c = chain(t);
    await insertRetired(t, c.older);
    await insertLive(t, c.live);
    await run(t);
    expect([...stored.keys()].sort()).toEqual([`snapshots/${c.live}/files/own`, `snapshots/${c.live}/manifest.json`, c.used]);
  }, 60_000);
});

describe('storage cleanup on storage that two organizations use', () => {
  runDb('keeps a folder without a record while another organization has live snapshots there', async () => {
    const t = await seed();
    const c = chain(t);
    await insertLive(t, c.live);
    await shareStorage(t);
    // The first run used to remove the manifest, the second the file in use.
    await run(t);
    await run(t);
    expect(stored.has(c.used)).toBe(true);
    expect(left(c.live)).toBe(2);
  }, 60_000);

  runDb('keeps a folder without a record while both organizations have live snapshots, and still removes what is accounted for', async () => {
    const t = await seed();
    const c = chain(t);
    await insertRetired(t, c.older);
    await insertLive(t, c.live);
    await shareStorage(t);
    const noRecord = `no-record-${t.u}`;
    putSnapshot(noRecord, [`snapshots/${noRecord}/files/used-by-second`, `snapshots/${noRecord}/files/unused`]);
    const { second } = await insertSecondOrgSnapshot(t, [`snapshots/${noRecord}/files/used-by-second`]);
    // An upload the server gave up on was never published: nobody uses its files.
    const givenUp = `snapshot-20261101T000000Z-${t.u.replaceAll('-', '').slice(0, 24)}`;
    putSnapshot(givenUp, [`snapshots/${givenUp}/files/1`], { manifest: false });
    await withSystemDbAccessContext(() => db.insert(backupSnapshotIdReservations).values({
      snapshotId: givenUp, orgId: t.from.orgId, deviceId: t.deviceId, configId: t.configId, storageIdentity: t.identity,
      source: 'server_minted', state: 'abandoned', updatedAt: OLD,
    }));
    await run(t);
    await run(t);
    expect(left(noRecord)).toBe(3);
    expect(left(second)).toBe(2);
    expect(stored.has(c.used)).toBe(true);
    expect(stored.has(c.unused)).toBe(false);
    expect(left(givenUp)).toBe(0);
  }, 60_000);

  // 'unattested' is what a snapshot adopted from storage gets, whichever
  // agent wrote it (services/backupResultPersistence.ts).
  // Rows from before 0.112.0 have no storage recorded until their own
  // organization's cleanup completes once.
  for (const [name, extra] of [
    ['unattested_legacy', { integrityStatus: 'unattested_legacy' }],
    ['unattested', { integrityStatus: 'unattested' }],
    ['no storage recorded', { integrityStatus: 'unattested_legacy', storageIdentity: null }],
  ] as const) {
    runDb(`keeps the file that a snapshot of the other organization uses in an own retired folder when its agent may be old (${name})`, async () => {
      const t = await seed();
      const c = chain(t);
      await insertRetired(t, c.older);
      await insertLive(t, c.live);
      const byOther = `snapshots/${c.older}/files/used-by-other`;
      putSnapshot(c.older, [c.used, c.unused, byOther]);
      await shareStorage(t);
      await insertSecondOrgSnapshot(t, [byOther], extra);
      await run(t);
      await run(t);
      expect(stored.has(byOther)).toBe(true);
      expect(stored.has(c.used)).toBe(true);
      expect(stored.has(c.unused)).toBe(false);
    }, 60_000);
  }

  for (const [name, extra] of [['its storage recorded', {}], ['no storage recorded', { storageIdentity: null }]] as const) {
    for (const when of ['before the run', 'after the run read the records'] as const) {
      runDb(`keeps a folder without a record when a device of the other organization, with ${name}, moves in ${when}`, async () => {
        const t = await seed();
        stored = new Map();
        fakeStorage();
        const noRecord = `no-record-${t.u}`;
        const used = `snapshots/${noRecord}/files/used`;
        putSnapshot(noRecord, [used, `snapshots/${noRecord}/files/unused`]);
        await shareStorage(t);
        const other = await insertSecondOrgSnapshot(t, [used], extra);
        let moved = when === 'before the run';
        if (moved) await move(other, t.from);
        else {
          __backupGcTestHooks.afterFenceRead = async (identity) => {
            if (moved || identity.key !== t.identity || identity.orgId !== t.from.orgId) return;
            moved = true;
            await move(other, t.from);
          };
        }
        await run(t);
        expect(moved).toBe(true);
        expect(stored.has(used)).toBe(true);
        expect(left(other.second)).toBe(2);
      }, 60_000);
    }
  }

  runDb('is not stopped by a damaged snapshot of the other organization that failed its attestation', async () => {
    const t = await seed();
    const c = chain(t);
    await insertRetired(t, c.older);
    await insertLive(t, c.live);
    await shareStorage(t);
    // Such a snapshot is never restored, and its agent built only on its own base.
    const { second } = await insertSecondOrgSnapshot(t, [], { integrityStatus: 'attestation_failed' });
    stored.set(`snapshots/${second}/manifest.json`, '{broken');
    await run(t);
    expect(stored.has(c.unused)).toBe(false);
    expect(stored.has(c.used)).toBe(true);
    expect(left(second)).toBe(2);
  }, 60_000);

  runDb('does not stop the unit when a snapshot without a recorded storage has no manifest here', async () => {
    const t = await seed();
    const c = chain(t);
    await insertRetired(t, c.older);
    await insertLive(t, c.live);
    await shareStorage(t);
    const other = await insertSecondOrgSnapshot(t, [], { integrityStatus: 'unattested_legacy', storageIdentity: null });
    stored.delete(`snapshots/${other.second}/manifest.json`);
    // Also once its device belongs to this organization.
    await run(t);
    expect(stored.has(c.unused)).toBe(false);
    stored.set(c.unused, 'x');
    await move(other, t.from);
    await run(t);
    expect(stored.has(c.unused)).toBe(false);
    expect(stored.has(c.used)).toBe(true);
  }, 60_000);

  runDb('removes an unfinished upload without a record when every live snapshot in the shared storage was counted', async () => {
    const t = await seed();
    const c = chain(t);
    await insertLive(t, c.live);
    await shareStorage(t);
    const { second } = await insertSecondOrgSnapshot(t, [], { integrityStatus: 'unattested_legacy' });
    const noRecord = `no-record-${t.u}`;
    putSnapshot(noRecord, [`snapshots/${noRecord}/files/unused`], { manifest: false });
    await run(t);
    expect(left(noRecord)).toBe(0);
    expect(left(second)).toBe(2);
    expect(left(c.live)).toBe(2);
  }, 60_000);

  runDb('with an old agent in the organization, keeps files without a manifest or a record, and removes those of its own retired snapshot', async () => {
    const t = await seed();
    const c = chain(t);
    await insertLive(t, c.live);
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE devices SET backup_version = '0.109.0' WHERE id = ${t.deviceId}::uuid`));
    const retired = `retired-${t.u}`;
    const noRecord = `no-record-${t.u}`;
    putSnapshot(retired, [`snapshots/${retired}/files/1`], { manifest: false });
    putSnapshot(noRecord, [`snapshots/${noRecord}/files/1`], { manifest: false });
    await insertRetired(t, retired);
    await shareStorage(t);
    await insertSecondOrgSnapshot(t, [`snapshots/${noRecord}/files/1`]);
    const result = await run(t);
    expect(result.deferredIdentities).toBeGreaterThan(0);
    expect(left(noRecord)).toBe(1);
    expect(left(retired)).toBe(0);
    expect(left(c.live)).toBe(2);
  }, 60_000);

  runDb('removes the unused files of an unfinished upload without a record when only the sweeping organization has live snapshots there', async () => {
    const t = await seed();
    const c = chain(t);
    stored.delete(`snapshots/${c.older}/manifest.json`);
    await insertLive(t, c.live);
    await shareStorage(t);
    await run(t);
    expect(stored.has(c.unused)).toBe(false);
    expect(stored.has(c.used)).toBe(true);
  }, 60_000);
});
