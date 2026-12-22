import './setup';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drainRetiredBackupObjects } from '../../jobs/backupRetiredDrain';
import * as fences from '../../services/backupErasureFence';
import * as gc from '../../jobs/backupRetention';
import * as sentry from '../../services/sentry';
import * as metrics from '../../services/backupMetrics';
import { HashedLiveKeySet } from '../../jobs/backupGcLiveSet';
import { eq, sql } from 'drizzle-orm';
import * as rootedStorage from '../../services/backupRootedStorage';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSnapshotIdReservations, backupSnapshotRetirements, backupSnapshots, devices, organizations, partners, sites,
} from '../../db/schema';
import {
  normalizeStorageIdentity, sweepUnreferencedBackupObjects,
} from '../../jobs/backupRetention';

const runDb = it;
const OLD = new Date(Date.now() - 20 * 86_400_000);

let stored: Map<string, string>;
let afterDelete: (() => Promise<void>) | undefined;
let batches: string[][];
let beforeFolder: (() => Promise<void>) | undefined;

/** One in-memory bucket. Only the explicitly young folder is recent. */
function fakeStorage() {
  vi.spyOn(rootedStorage, 'iterateRootedObjects').mockImplementation(async function* (_storage: unknown, prefix: string) {
    if (prefix !== 'snapshots') await beforeFolder?.();
    const items = [...stored.keys()].filter(key => key.startsWith(`${prefix}/`)).sort()
      .map(key => ({ key, lastModified: key.startsWith('snapshots/young/') ? new Date() : OLD }));
    if (items.length > 0) yield items;
  } as never);
  vi.spyOn(rootedStorage, 'deleteRootedObjectKeys').mockImplementation((async (_storage: unknown, keys: string[]) => {
    batches.push(keys);
    for (const key of keys) stored.delete(key);
    const action = afterDelete;
    afterDelete = undefined;
    await action?.();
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
    const providerConfig = { bucket: `bucket-${u}`, region: 'test' };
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

const run = (mode: 'on' | 'report' = 'on', deadlineMs = Date.now() + 60_000, cursor: string | null = null) =>
  drainRetiredBackupObjects({ mode, cursor, deadlineMs, hardDeadlineMs: deadlineMs + 30_000, saveCursor });

let nextCursor: string | null;
async function saveCursor(value: string | null) { nextCursor = value; }

async function fixture(count = 1) {
  stored = new Map();
  batches = [];
  fakeStorage();
  const t = await seed();
  const id = 'old-' + t.u;
  const live = 'new-' + t.u;
  const prefix = 'snapshots/' + id + '/';
  const used = prefix + 'files/shared';
  const manifest = prefix + 'manifest.json';
  const unused = Array.from({ length: count }, (_, i) => prefix + 'files/' + String(i).padStart(6, '0'));
  putSnapshot(id, [used, ...unused]);
  putSnapshot(live, [used]);
  await insertRetired(t, id);
  await insertLive(t, live);
  return { t, id, live, used, manifest, unused };
}

afterEach(() => {
  afterDelete = beforeFolder = undefined;
  nextCursor = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('retired restore point cleanup', () => {
  runDb('reports exactly the deletions beyond the buffer, oldest retirement first, leaving confirmation to the sweep', async () => {
    const { t, id, live, used, manifest, unused } = await fixture(5001);
    const later = 'aaa-' + t.u;
    putSnapshot(later, []);
    await insertRetired(t, later);
    await withSystemDbAccessContext(() => db.update(backupSnapshotRetirements).set({ retiredAt: OLD })
      .where(eq(backupSnapshotRetirements.snapshotId, id)));
    putSnapshot('orphan', ['snapshots/orphan/files/1']);
    stored.set('snapshots/' + live + '/files/loose', 'x');
    const before = new Map(stored);
    const metric = vi.spyOn(metrics, 'recordBackupGcUnit');
    const report = await run('report');
    expect(report).toEqual({ objects: 5003, snapshots: 2, partial: false });
    expect(stored).toEqual(before);
    expect(batches).toEqual([]);
    expect(await run()).toEqual(report);
    expect(batches.every(batch => batch.length <= 1000)).toBe(true);
    expect(batches.flat()).toEqual([...unused, manifest, 'snapshots/' + later + '/manifest.json']);
    expect(stored.has(used)).toBe(true);
    expect(metric).not.toHaveBeenCalled();
    const rows = await withSystemDbAccessContext(() => db.select({ swept: backupSnapshotRetirements.sweptAt }).from(backupSnapshotRetirements));
    expect(rows).toEqual([{ swept: null }, { swept: null }]);
  });

  runDb('skips storage without pending retirements', async () => {
    const { id } = await fixture();
    await withSystemDbAccessContext(() => db.update(backupSnapshotRetirements).set({ sweptAt: OLD })
      .where(eq(backupSnapshotRetirements.snapshotId, id)));
    const configs = vi.spyOn(gc, 'loadGcDestinations');
    expect(await run()).toMatchObject({ objects: 0 });
    expect(configs).not.toHaveBeenCalled();
    expect(rootedStorage.iterateRootedObjects).not.toHaveBeenCalled();
  });

  for (const phase of ['state', 'owners', 'fences', 'mark', 'batch'] as const) {
    runDb('rechecks a moved retirement after ' + phase, async () => {
      const { t, used, unused, manifest } = await fixture(1002);
      const change = async () => { await move(t, t.to); };
      if (phase === 'batch') afterDelete = change;
      else if (phase === 'mark') beforeFolder = change;
      else {
        const method = { state: 'loadIdentityGcState', owners: 'loadSnapshotOwners', fences: 'loadGcFences' } as const;
        const original = gc[method[phase]];
        vi.spyOn(gc, method[phase]).mockImplementationOnce((async (...args: never[]) => {
          const result = await (original as (...values: never[]) => Promise<unknown>)(...args);
          await change();
          return result;
        }) as never);
      }
      await run();
      expect(batches).toHaveLength(phase === 'batch' ? 1 : 0);
      expect([used, unused[1001]!, manifest].every(key => stored.has(key))).toBe(true);
    });
  }

  for (const scenario of ['removed', 'replaced', 'pin', 'lease', 'reserved', 'published', 'helper changed', 'foreign live', 'fence', 'unreadable', 'budget'] as const) {
    runDb('stops before the next batch for ' + scenario, async () => {
      const { t, id, used, unused, manifest } = await fixture(1002);
      const metric = vi.spyOn(metrics, 'recordBackupGcUnit');
      vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', '400');
      afterDelete = () => withSystemDbAccessContext(async () => {
        if (scenario === 'removed' || scenario === 'replaced') {
          await db.delete(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.snapshotId, id));
          if (scenario === 'replaced') await insertRetired(t, id);
        } else if (scenario === 'pin' || scenario === 'lease') {
          await db.insert(backupJobs).values({
            orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
            status: scenario === 'pin' ? 'running' : 'completed', baseSnapshotId: id,
            publishLeaseExpiresAt: scenario === 'lease' ? new Date(Date.now() + 60_000) : null,
          });
        } else if (scenario === 'helper changed') {
          await db.update(devices).set({ backupVersion: '0.109.0' }).where(eq(devices.id, t.deviceId));
        } else if (scenario === 'reserved' || scenario === 'published') {
          await db.insert(backupSnapshotIdReservations).values({
            orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
            snapshotId: id, source: 'server_minted', state: scenario,
          });
        } else if (scenario === 'foreign live') {
          const other = await seed();
          await insertLive(other, id);
        } else if (scenario === 'fence') {
          const subject = randomUUID();
          const fence = randomUUID();
          await db.execute(sql`INSERT INTO backup_erasure_manifests (id, subject_org_id) VALUES (${fence}, ${subject})`);
          await db.execute(sql`INSERT INTO backup_erasure_targets
            (manifest_id, subject_org_id, kind, source, storage_identity, provider, snapshot_id, key_layout, state)
            VALUES (${fence}, ${subject}, 'snapshot_prefix', 'snapshot', ${t.identity}, 's3', ${id}, 'legacy_flat', 'fenced')`);
        } else {
          const newId = 'late-' + t.u;
          await insertLive(t, newId);
          if (scenario === 'budget') putSnapshot(newId, unused.slice(-5));
        }
      });
      expect(await run()).toMatchObject({ partial: true });
      expect(batches).toHaveLength(1);
      expect([used, unused[1001]!, manifest].every(key => stored.has(key))).toBe(true);
      expect(metric).not.toHaveBeenCalled();
    });
  }

  for (const kind of ['own', 'moved', 'legacy'] as const) {
    runDb('adds only the new ' + kind + ' manifest and continues', async () => {
      const { t, live, used, unused, manifest } = await fixture(1003);
      const late = 'late-' + t.u;
      afterDelete = async () => {
        putSnapshot(late, [unused[1000]!]);
        const other = kind === 'own' ? t : await seed();
        await insertLive(other, late, {
          storageIdentity: t.identity, configId: kind === 'legacy' ? other.configId : t.configId,
          integrityStatus: kind === 'legacy' ? 'unattested_legacy' : 'attested',
        });
      };
      expect(await run()).toMatchObject({ objects: 1003, partial: false });
      expect([used, unused[1000]!].every(key => stored.has(key))).toBe(true);
      expect(stored.has(manifest)).toBe(false);
      const reads = vi.mocked(rootedStorage.openRootedObjectStream).mock.calls.map(([, key]) => key);
      expect(reads).toEqual([live, late].map(id => 'snapshots/' + id + '/manifest.json'));
    });
  }

  for (const scenario of ['foreign missing', 'null missing', 'old helper', 'bad manifest', 'cross root'] as const) {
    runDb('leaves the unit alone for ' + scenario, async () => {
      const { t, live, id } = await fixture();
      if (scenario === 'foreign missing') await insertLive(await seed(), 'other', { configId: t.configId, storageIdentity: t.identity });
      if (scenario === 'null missing') await insertLive(t, 'missing', { storageIdentity: null });
      if (scenario === 'old helper') await withSystemDbAccessContext(() => db.update(devices).set({ backupVersion: '0.109.0' }).where(eq(devices.id, t.deviceId)));
      if (scenario === 'bad manifest') stored.set('snapshots/' + live + '/manifest.json', '{');
      if (scenario === 'cross root') putSnapshot(live, []);
      if (scenario === 'cross root') await withSystemDbAccessContext(() => db.insert(backupSnapshotIdReservations).values({
        orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
        snapshotId: id, source: 'server_minted', state: 'retired', keyLayout: 'prefixed_flat', keyPrefix: 'other',
      }));
      expect(await run()).toMatchObject({ partial: true });
      expect(batches).toHaveLength(0);
      if (scenario === 'old helper') expect(rootedStorage.iterateRootedObjects).not.toHaveBeenCalled();
      if (scenario === 'foreign missing' || scenario === 'null missing') {
        expect(rootedStorage.openRootedObjectStream).not.toHaveBeenCalled();
      }
    });
  }

  runDb('keeps the manifest and its parts on a failed delete', async () => {
    const { id, manifest } = await fixture();
    const part = 'snapshots/' + id + '/manifest-parts/000001-' + 'a'.repeat(64) + '.bin';
    stored.set(part, 'x');
    vi.mocked(rootedStorage.deleteRootedObjectKeys).mockImplementationOnce(async (_, keys) =>
      ({ deletedKeys: [], failedKeys: keys.map(key => ({ key, error: 'failed' })) }));
    expect(await run()).toMatchObject({ objects: 0, partial: true });
    expect(rootedStorage.deleteRootedObjectKeys).toHaveBeenCalledTimes(1);
    expect(stored.has(manifest) && stored.has(part)).toBe(true);
  });

  runDb('stops on a listing that does not shrink', async () => {
    await fixture(5001);
    vi.mocked(rootedStorage.deleteRootedObjectKeys).mockImplementation(async (_, keys) => ({ deletedKeys: [...keys], failedKeys: [] }));
    expect(await run()).toMatchObject({ partial: true });
    expect(rootedStorage.deleteRootedObjectKeys).toHaveBeenCalledTimes(5);
  });

  runDb('stops and reports an actual reference missing from the live set', async () => {
    const { t, id, used } = await fixture();
    await withSystemDbAccessContext(() => db.update(backupJobs).set({ baseSnapshotId: id }).where(eq(backupJobs.deviceId, t.deviceId)));
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    const add = HashedLiveKeySet.prototype.add;
    vi.spyOn(HashedLiveKeySet.prototype, 'add').mockImplementation(function (this: HashedLiveKeySet, key, group) {
      if (key !== used) add.call(this, key, group);
    });
    expect(await run()).toMatchObject({ partial: true });
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('referenced file') }));
    expect(batches).toHaveLength(0);
  });

  runDb('makes progress each run even when marking takes all the remaining time', async () => {
    await fixture(3000);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const open = rootedStorage.openRootedObjectStream;
    vi.spyOn(rootedStorage, 'fetchRootedObjectText').mockImplementation(async () => {
      now += 2000;
      throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    });
    for (let i = 1; i <= 3; ++i) {
      expect(await run('on', now + 1000, nextCursor)).toMatchObject({ objects: 1000, partial: true });
      expect(open).toHaveBeenCalledTimes(i);
      expect(batches).toHaveLength(i);
      expect(nextCursor).toBeTruthy();
    }
  });

  runDb('keeps sweep calls, cap signal, result, cursor and metrics identical across modes', async () => {
    await fixture(5);
    const snapshot = new Map(stored);
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '2');
    const metric = vi.spyOn(metrics, 'recordBackupGcUnit');
    const results = [];
    for (const mode of ['off', 'report', 'on']) {
      vi.stubEnv('BACKUP_GC_DRAIN_RETIRED', mode);
      stored = new Map(snapshot);
      vi.clearAllMocks();
      const cap = vi.fn();
      const result = await sweepUnreferencedBackupObjects({ onCapReached: cap });
      expect(cap).toHaveBeenCalledWith(2);
      expect(result.deleted).toBe(2);
      results.push(structuredClone({
        result, metrics: metric.mock.calls, lists: vi.mocked(rootedStorage.iterateRootedObjects).mock.calls,
        reads: vi.mocked(rootedStorage.openRootedObjectStream).mock.calls,
        fetches: vi.mocked(rootedStorage.fetchRootedObjectText).mock.calls,
        deletes: vi.mocked(rootedStorage.deleteRootedObjectKeys).mock.calls,
      }));
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  runDb('continues to a later folder when the oldest is pinned', async () => {
    const { t, id, manifest } = await fixture();
    await withSystemDbAccessContext(async () => {
      await db.update(backupSnapshotRetirements).set({ retiredAt: OLD }).where(eq(backupSnapshotRetirements.snapshotId, id));
      await db.insert(backupJobs).values({
        orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
        status: 'running', baseSnapshotId: id,
      });
    });
    putSnapshot('later', []);
    await insertRetired(t, 'later');
    expect(await run()).toEqual({ objects: 1, snapshots: 1, partial: true });
    expect(batches.flat()).toEqual(['snapshots/later/manifest.json']);
    expect(stored.has(manifest)).toBe(true);
  });

  runDb('resumes at the next organization when a batch uses up the budget', async () => {
    const { t, id } = await fixture(1100);
    const other = await seed();
    const second = 'second-' + other.u;
    putSnapshot(second, Array.from({ length: 1100 }, (_, i) => 'snapshots/' + second + '/files/' + i));
    await insertRetired(other, second);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (let i = 0; i < 2; i++) {
      afterDelete = async () => { now += 2000; };
      await run('on', now + 1000, nextCursor);
    }
    expect(new Set(batches.map(batch => batch[0]!.split('/')[1]))).toEqual(new Set([id, second]));
    expect(nextCursor).not.toContain(t.u);
  });

  runDb('does not start a batch beyond the overrun allowance', async () => {
    await fixture();
    const now = Date.now();
    beforeFolder = async () => { vi.spyOn(Date, 'now').mockReturnValue(now + 32_000); };
    expect(await run('on', now + 1000)).toMatchObject({ partial: true });
    expect(batches).toEqual([]);
  });

  runDb('rechecks retirement after reading a newly completed manifest', async () => {
    const { t, id } = await fixture(1001);
    afterDelete = async () => {
      putSnapshot('late', []);
      await insertLive(t, 'late');
      vi.mocked(rootedStorage.fetchRootedObjectText).mockImplementationOnce(async () => {
        await withSystemDbAccessContext(() => db.delete(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.snapshotId, id)));
        throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      });
    };
    expect(await run()).toMatchObject({ objects: 1000, partial: true });
    expect(batches).toHaveLength(1);
  });

  runDb('keeps the folder when a new foreign live manifest is absent from storage listings', async () => {
    const { t } = await fixture(1001);
    afterDelete = async () => {
      await insertLive(await seed(), 'late', { configId: t.configId, storageIdentity: t.identity });
      vi.mocked(rootedStorage.openRootedObjectStream).mockResolvedValueOnce(Readable.from(['{"files":[]}']));
    };
    expect(await run()).toMatchObject({ objects: 1000, partial: true });
    expect(batches).toHaveLength(1);
  });

  runDb('includes a moved live snapshot with its original configuration and another organization’s old helper', async () => {
    const { t, unused } = await fixture(3);
    for (const [index, integrityStatus] of (['attested', 'unattested_legacy'] as const).entries()) {
      const other = await seed();
      const late = 'moved-' + index;
      putSnapshot(late, [unused[index]!]);
      await insertLive(other, late, { configId: index ? other.configId : t.configId, storageIdentity: t.identity, integrityStatus });
    }
    expect(await run()).toMatchObject({ objects: 2, partial: false });
    expect(stored.has(unused[0]!) && stored.has(unused[1]!)).toBe(true);
    expect(stored.has(unused[2]!)).toBe(false);
  });

  runDb('keeps a file used by a young unrecorded manifest', async () => {
    const { unused } = await fixture(2);
    putSnapshot('young', [unused[0]!]);
    expect(await run()).toMatchObject({ objects: 2, partial: false });
    expect(stored.has(unused[0]!)).toBe(true);
  });

  runDb('accepts a direct base rewritten except for a file from an older ancestor', async () => {
    const { t, id, live } = await fixture();
    putSnapshot(live, ['snapshots/ancestor/files/a']);
    await withSystemDbAccessContext(() => db.update(backupJobs).set({ baseSnapshotId: id }).where(eq(backupJobs.deviceId, t.deviceId)));
    expect(await run()).toEqual({ objects: 3, snapshots: 1, partial: false });
  });

  for (const kind of ['stale', 'alias', 'unreachable'] as const) {
    runDb('skips identities with ' + kind + ' storage records', async () => {
      const { t } = await fixture();
      if (kind === 'stale') await insertLive(t, 'stale', { storageIdentity: t.identity.toUpperCase().replace('S3', 's3') });
      else await withSystemDbAccessContext(async () => {
        if (kind === 'alias') await db.insert(backupConfigs).values({
          orgId: t.from.orgId, name: 'alias', type: 'file', provider: 's3', providerConfig: { bucket: ('bucket-' + t.u).toUpperCase() },
        });
        else await db.update(backupConfigs).set({ providerConfig: { bucket: 'changed-' + t.u } }).where(eq(backupConfigs.id, t.configId));
      });
      const loadState = vi.spyOn(gc, 'loadIdentityGcState');
      expect(await run()).toMatchObject({ partial: true });
      expect(loadState).not.toHaveBeenCalled();
      expect(rootedStorage.iterateRootedObjects).not.toHaveBeenCalled();
    });
  }

  runDb('keeps segmented manifest parts until a later manifestless listing', async () => {
    const { id, manifest } = await fixture();
    const part = 'snapshots/' + id + '/manifest-parts/000001-' + 'a'.repeat(64) + '.bin';
    stored.set(part, 'x');
    const report = await run('report');
    expect(await run()).toEqual(report);
    expect(stored.has(manifest)).toBe(false);
    expect(stored.has(part)).toBe(true);
    await run();
    expect(stored.has(part)).toBe(false);
  });

  runDb('signals the sweep cap even when every attempt fails', async () => {
    await fixture(3);
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '2');
    vi.mocked(rootedStorage.deleteRootedObjectKeys).mockImplementationOnce(async (_, keys) =>
      ({ deletedKeys: [], failedKeys: keys.map(key => ({ key, error: 'failed' })) }));
    const cap = vi.fn();
    expect(await sweepUnreferencedBackupObjects({ onCapReached: cap })).toMatchObject({ deleted: 0 });
    expect(cap).toHaveBeenCalledWith(2);
  });

  for (const readable of [false, true]) {
    runDb('protects erasure references without changing the sweep cache, readable=' + readable, async () => {
      const { t, unused } = await fixture(2);
      const subject = randomUUID();
      const fence = randomUUID();
      const id = 'fenced-' + t.u;
      putSnapshot(id, [unused[0]!]);
      if (!readable) stored.set('snapshots/' + id + '/manifest.json', '{');
      await withSystemDbAccessContext(async () => {
        await db.execute(sql`INSERT INTO backup_erasure_manifests (id, subject_org_id) VALUES (${fence}, ${subject})`);
        await db.execute(sql`INSERT INTO backup_erasure_targets
          (manifest_id, subject_org_id, kind, source, storage_identity, provider, snapshot_id, key_layout, state)
          VALUES (${fence}, ${subject}, 'snapshot_prefix', 'snapshot', ${t.identity}, 's3', ${id}, 'legacy_flat', 'fenced')`);
      });
      const resolved = vi.spyOn(fences, 'recordFenceRefsResolved').mockResolvedValue(undefined);
      const unreadable = vi.spyOn(fences, 'recordFenceRefsUnreadable').mockResolvedValue(1);
      const metric = vi.spyOn(metrics, 'recordBackupGcUnit');
      expect(await run('report')).toMatchObject({ objects: readable ? 2 : 0, partial: !readable });
      await run();
      expect(resolved).not.toHaveBeenCalled();
      expect(unreadable).not.toHaveBeenCalled();
      expect(stored.has(unused[0]!)).toBe(true);
      expect(stored.has(unused[1]!)).toBe(!readable);
      expect(metric).not.toHaveBeenCalled();
    });
  }
  runDb('stops a long folder listing at the overrun deadline', async () => {
    const { id } = await fixture(10);
    const now = Date.now();
    const original = vi.mocked(rootedStorage.iterateRootedObjects).getMockImplementation()!;
    let pages = 0;
    vi.mocked(rootedStorage.iterateRootedObjects).mockImplementation(async function* (storage, prefix) {
      if (prefix !== 'snapshots/' + id) return yield* original(storage, prefix);
      for await (const items of original(storage, prefix)) {
        for (const item of items) {
          pages++;
          vi.spyOn(Date, 'now').mockReturnValue(now + 32_000);
          yield [item];
        }
      }
    });
    expect(await run('on', now + 1000)).toMatchObject({ partial: true });
    expect(pages).toBe(1);
    expect(batches).toEqual([]);
  });

  runDb('checks a prefixed live chain before the legacy root', async () => {
    const { t, used } = await fixture();
    await insertLive(t, 'prefixed', { keyLayout: 'prefixed_flat', keyPrefix: 'team' });
    putSnapshot('prefixed', [used]);
    expect(await run()).toMatchObject({ partial: true });
    expect(batches).toEqual([]);
  });

  runDb('keeps other candidates and the manifest when the manifest changes during listing', async () => {
    const { manifest } = await fixture();
    const original = vi.mocked(rootedStorage.iterateRootedObjects).getMockImplementation()!;
    vi.mocked(rootedStorage.iterateRootedObjects).mockImplementation(async function* (storage, prefix) {
      for await (const items of original(storage, prefix)) {
        yield items.map(item => item.key === manifest && prefix !== 'snapshots' ? { ...item, lastModified: new Date() } : item);
      }
    });
    expect(await run()).toMatchObject({ partial: true });
    expect(batches).toEqual([]);
  });

  runDb('rechecks ownership after the batch reads current live rows', async () => {
    const { t } = await fixture();
    const original = gc.readGcLiveRows;
    vi.spyOn(gc, 'readGcLiveRows').mockImplementationOnce(((...args: Parameters<typeof original>) =>
      original(...args).then(async rows => {
        await move(t, t.to);
        return rows;
      })) as never);
    expect(await run()).toMatchObject({ partial: true });
    expect(batches).toHaveLength(0);
  });

  runDb('rechecks a folder that becomes live during the batch reads', async () => {
    const { id } = await fixture();
    const original = gc.readGcNullRows;
    vi.spyOn(gc, 'readGcNullRows').mockImplementationOnce(((...args: Parameters<typeof original>) =>
      original(...args).then(async rows => {
        await insertLive(await seed(), id);
        return rows;
      })) as never);
    expect(await run()).toMatchObject({ partial: true });
    expect(batches).toHaveLength(0);
  });

  runDb('does not use a legacy destination to read another organization’s prefix', async () => {
    const { t } = await fixture();
    const other = await seed();
    await insertLive(other, 'prefixed', {
      storageIdentity: t.identity, configId: t.configId, keyLayout: 'prefixed_flat', keyPrefix: 'other',
    });
    putSnapshot('prefixed', []);
    expect(await run()).toMatchObject({ partial: true });
    expect(rootedStorage.openRootedObjectStream).not.toHaveBeenCalled();
    expect(batches).toEqual([]);
  });
});
