import './setup';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import * as drain from '../../jobs/backupRetiredDrain';
import * as redis from '../../services/redis';
import * as checkpoint from '../../services/backupTreeCheckpointGc';
import { __testOnly as worker, BACKUP_SNAPSHOT_CLEANUP_CURSOR_KEYS } from '../../jobs/backupSnapshotCleanupWorker';
import * as fences from '../../services/backupErasureFence';
import * as gc from '../../jobs/backupRetention';
import * as sentry from '../../services/sentry';
import * as metrics from '../../services/backupMetrics';
import { HashedLiveKeySet } from '../../jobs/backupGcLiveSet';
import { eq, sql } from 'drizzle-orm';
import * as rootedStorage from '../../services/backupRootedStorage';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSnapshotIdReservations, backupSnapshotRetirements, devices,
} from '../../db/schema';
import {
  sweepUnreferencedBackupObjects,
} from '../../jobs/backupRetention';

import { type Seeded, OLD, stored, batches, nextCursor, hooks, resetStored, putSnapshot, seed, insertLive, insertRetired, move, run, fixture } from './backupRetiredDrain.fixture';

const runDb = it;

async function shareBucket(t: Seeded) {
  const other = await seed();
  await withSystemDbAccessContext(() => db.update(backupConfigs).set({
    providerConfig: { bucket: 'bucket-' + t.u, region: 'test' },
  }).where(eq(backupConfigs.id, other.configId)));
  return { ...other, identity: t.identity };
}

/** Hold the change on a second connection until the helper-version read
 * waits on it. This commits after the reservation read, before the final
 * ownership query, even if the client reuses a prepared statement. */
async function heldChange(change: (tx: postgres.TransactionSql) => Promise<unknown>) {
  const [{ pid }] = await db.execute(sql`SELECT pg_backend_pid() AS pid`) as unknown as [{ pid: number }];
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  let locked!: () => void;
  const ready = new Promise<void>(resolve => { locked = resolve; });
  const done = client.begin(async tx => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await change(tx);
    await tx`LOCK TABLE devices IN ACCESS EXCLUSIVE MODE`;
    locked();
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      const [row] = await tx`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS waiting`;
      if (row?.waiting) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return false;
  }).finally(() => client.end());
  await Promise.race([ready, done]);
  return async () => expect(await done).toBe(true);
}

function mockWorkerRedis() {
  const cursors = new Map<string, string>();
  vi.spyOn(redis, 'getRedis').mockReturnValue({
    set: async (key: string, value: string) => { cursors.set(key, value); return 'OK'; },
    get: async (key: string) => cursors.get(key) ?? null,
    del: async (key: string) => cursors.delete(key),
    smembers: async () => [],
    eval: async () => 1,
  } as never);
  return cursors;
}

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
    expect(report).toMatchObject({ objects: 5003, snapshots: 2, partial: false });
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
      if (phase === 'batch') hooks.afterDelete = change;
      else if (phase === 'mark') hooks.beforeFolder = change;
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
      hooks.afterDelete = () => withSystemDbAccessContext(async () => {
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
      hooks.afterDelete = async () => {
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
      expect(await run()).toMatchObject({ partial: scenario === 'bad manifest' });
      expect(batches).toHaveLength(0);
      if (scenario === 'old helper') expect(rootedStorage.iterateRootedObjects).not.toHaveBeenCalled();
      if (scenario === 'foreign missing' || scenario === 'null missing') {
        expect(rootedStorage.openRootedObjectStream).not.toHaveBeenCalled();
      }
    });
  }

  runDb('keeps the manifest and its parts on a failed delete', async () => {
    const { t, id, unused, manifest } = await fixture();
    const record = vi.spyOn(gc, 'recordGcFailedKeys').mockResolvedValue(undefined);
    const part = 'snapshots/' + id + '/manifest-parts/000001-' + 'a'.repeat(64) + '.bin';
    stored.set(part, 'x');
    vi.mocked(rootedStorage.deleteRootedObjectKeys).mockImplementationOnce(async (_, keys) =>
      ({ deletedKeys: [], failedKeys: keys.map(key => ({ key, error: 'failed' })) }));
    expect(await run()).toMatchObject({ objects: 0, partial: true });
    expect(rootedStorage.deleteRootedObjectKeys).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(t.identity, [{ key: unused[0], error: 'failed' }]);
    expect(stored.has(manifest) && stored.has(part)).toBe(true);
  });

  runDb('stops on a listing that does not shrink', async () => {
    const { manifest } = await fixture(5001);
    vi.mocked(rootedStorage.deleteRootedObjectKeys).mockImplementation(async (_, keys) => ({ deletedKeys: [...keys], failedKeys: [] }));
    expect(await run()).toMatchObject({ partial: true });
    expect(rootedStorage.deleteRootedObjectKeys).toHaveBeenCalledTimes(6);
    expect(vi.mocked(rootedStorage.deleteRootedObjectKeys).mock.calls.flatMap(([, keys]) => keys)).not.toContain(manifest);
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

  runDb('removes a batch on each of four runs when marking needs 60 percent of the budget after checkpoints', async () => {
    const { used, unused } = await fixture(12_001);
    mockWorkerRedis();
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '');
    vi.stubEnv('BACKUP_GC_DRAIN_RETIRED', 'on');
    vi.stubEnv('BACKUP_SNAPSHOT_CLEANUP_TIME_BUDGET_MS', '600000');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(checkpoint, 'collectUnreferencedCheckpoints').mockImplementation(async options => {
      now = options.deadlineMs;
      vi.mocked(rootedStorage.fetchRootedObjectText).mockImplementationOnce(async () => {
        now += 360_000;
        throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      });
      return { deleted: 0, refused: 0, timedOut: 0, failed: 0 };
    });
    for (let i = 1; i <= 4; i++) {
      await worker.processCleanupJob({ name: 'cleanup-expired-snapshots', data: { type: 'cleanup-expired-snapshots' } } as never);
      expect(unused.filter(key => stored.has(key))).toHaveLength(12_001 - 3000 * i);
      expect(stored.has(used)).toBe(true);
    }
  });

  runDb('keeps sweep calls, cap signal, result, cursor and metrics identical across modes', async () => {
    const { manifest } = await fixture(2002);
    const snapshot = new Map(stored);
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '');
    const metric = vi.spyOn(metrics, 'recordBackupGcUnit');
    const pass = vi.spyOn(drain, 'drainRetiredBackupObjects');
    const completed = vi.spyOn(checkpoint, 'collectUnreferencedCheckpoints').mockResolvedValue({ deleted: 0, refused: 0, timedOut: 0, failed: 0 });
    const results: unknown[] = [];
    const sweepUnreferencedBackupObjectsOriginal = gc.sweepUnreferencedBackupObjects;
    const cursors = mockWorkerRedis();
    // Snapshot the sweep's calls before the independent pass does any I/O.
    const sweep = vi.spyOn(gc, 'sweepUnreferencedBackupObjects').mockImplementation(async options => {
      const cap = vi.fn(options?.onCapReached);
      const result = await sweepUnreferencedBackupObjectsOriginal({ ...options, onCapReached: cap });
      results.push(structuredClone({
        result, cap: cap.mock.calls, metrics: metric.mock.calls, lists: vi.mocked(rootedStorage.iterateRootedObjects).mock.calls,
        reads: vi.mocked(rootedStorage.openRootedObjectStream).mock.calls,
        fetches: vi.mocked(rootedStorage.fetchRootedObjectText).mock.calls,
        deletes: vi.mocked(rootedStorage.deleteRootedObjectKeys).mock.calls,
      }));
      return result;
    });
    for (const mode of ['off', 'report', 'on']) {
      vi.stubEnv('BACKUP_GC_DRAIN_RETIRED', mode);
      resetStored(new Map(snapshot));
      cursors.clear();
      vi.clearAllMocks();
      const job = await worker.processCleanupJob({ name: 'cleanup-expired-snapshots', data: { type: 'cleanup-expired-snapshots' } } as never);
      expect(job).toMatchObject({ gcDeleted: 2000 });
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(pass).toHaveBeenCalledTimes(mode === 'off' ? 0 : 1);
      if (mode !== 'off') expect(pass).toHaveBeenCalledWith(expect.objectContaining({ mode }));
      expect(stored.has(manifest)).toBe(mode !== 'on');
      const cursor = cursors.get(BACKUP_SNAPSHOT_CLEANUP_CURSOR_KEYS.gc);
      results.push(structuredClone({ job, cursor, metrics: metric.mock.calls }));
    }
    expect(results[0]).toMatchObject({ cap: [[2000]], result: { deleted: 2000 } });
    expect(results.slice(2, 4)).toEqual(results.slice(0, 2));
    expect(results.slice(4, 6)).toEqual(results.slice(0, 2));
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
    expect(await run()).toMatchObject({ objects: 1, snapshots: 1, partial: false });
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
      hooks.afterDelete = async () => { now += 2000; };
      await run('on', now + 1000, nextCursor);
    }
    expect(new Set(batches.map(batch => batch[0]!.split('/')[1]))).toEqual(new Set([id, second]));
    expect(nextCursor).not.toContain(t.u);
  });

  runDb('does not start a batch beyond the overrun allowance', async () => {
    await fixture();
    const now = Date.now();
    hooks.beforeFolder = async () => { vi.spyOn(Date, 'now').mockReturnValue(now + 32_000); };
    expect(await run('on', now + 1000)).toMatchObject({ partial: true });
    expect(batches).toEqual([]);
  });

  runDb('rechecks retirement after reading a newly completed manifest', async () => {
    const { t, id } = await fixture(1001);
    hooks.afterDelete = async () => {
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
    hooks.afterDelete = async () => {
      await insertLive(await seed(), 'late', { configId: t.configId, storageIdentity: t.identity });
      vi.mocked(rootedStorage.openRootedObjectStream).mockResolvedValueOnce(Readable.from(['{"files":[]}']));
    };
    expect(await run()).toMatchObject({ objects: 1000, partial: true });
    expect(batches).toHaveLength(1);
  });

  runDb('includes every live snapshot of another organization that may use the files', async () => {
    const { t, unused } = await fixture(6);
    const bucket = { bucket: `bucket-${t.u}`, region: 'test' };
    const cases = [
      { configId: t.configId, integrityStatus: 'attested' }, // its device moved away
      { integrityStatus: 'unattested_legacy' }, // an old helper
      { integrityStatus: 'unattested' }, // adopted from storage, whichever helper
      { integrityStatus: 'unattested_legacy', storageIdentity: null }, // storage not recorded yet
    ];
    for (const [index, extra] of cases.entries()) {
      const other = await seed();
      await withSystemDbAccessContext(() => db.update(backupConfigs).set({ providerConfig: bucket }).where(eq(backupConfigs.id, other.configId)));
      putSnapshot('other-' + index, [unused[index]!]);
      await insertLive(other, 'other-' + index, { storageIdentity: t.identity, ...extra } as Parameters<typeof insertLive>[2]);
    }
    // Two unused files and the retired manifest.
    expect(await run()).toMatchObject({ objects: 3, partial: false });
    expect(unused.map(key => stored.has(key))).toEqual([true, true, true, true, false, false]);
  });

  runDb('keeps a file used by an unrecorded manifest, whatever its age', async () => {
    const { unused } = await fixture(2);
    putSnapshot('unrecorded', [unused[0]!]);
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
      expect(await run()).toMatchObject({ partial: false });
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
      expect(await run('report')).toMatchObject({ objects: readable ? 2 : 0, partial: false });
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
    let finish!: () => Promise<void>;
    const original = gc.readGcLiveRows;
    vi.spyOn(gc, 'readGcLiveRows').mockImplementationOnce(((...args: Parameters<typeof original>) =>
      original(...args).then(async rows => {
        finish = await heldChange(tx =>
          tx`UPDATE devices SET org_id = ${t.to.orgId}, site_id = ${t.to.siteId} WHERE id = ${t.deviceId}`);
        return rows;
      })) as never);
    const result = await run();
    await finish();
    expect(result).toMatchObject({ objects: 0, partial: false, skips: { protected: 1 } });
    expect(batches).toHaveLength(0);
  });

  runDb('rechecks a folder that becomes live during the batch reads', async () => {
    const { id } = await fixture();
    const other = await seed();
    let finish!: () => Promise<void>;
    const original = gc.readGcNullRows;
    vi.spyOn(gc, 'readGcNullRows').mockImplementationOnce(((...args: Parameters<typeof original>) =>
      original(...args).then(async rows => {
        finish = await heldChange(async tx => {
          await tx`WITH published AS (
            INSERT INTO backup_jobs (org_id, config_id, device_id, status, snapshot_id, storage_identity)
            VALUES (${other.from.orgId}, ${other.configId}, ${other.deviceId}, 'completed', ${id}, ${other.identity})
            RETURNING id, org_id, device_id, config_id, snapshot_id, storage_identity
          ) INSERT INTO backup_snapshots (job_id, org_id, device_id, config_id, snapshot_id, storage_identity, integrity_status)
            SELECT id, org_id, device_id, config_id, snapshot_id, storage_identity, 'attested' FROM published`;
        });
        return rows;
      })) as never);
    const result = await run();
    await finish();
    expect(result).toMatchObject({ objects: 0, partial: false, skips: { protected: 1 } });
    expect(batches).toHaveLength(0);
  });

  runDb('does not read another organization’s prefix through a legacy destination, and drains its own folder', async () => {
    const { t, live, used } = await fixture();
    const other = await seed();
    await insertLive(other, 'prefixed', {
      storageIdentity: t.identity, configId: t.configId, keyLayout: 'prefixed_flat', keyPrefix: 'other',
    });
    putSnapshot('prefixed', []);
    expect(await run()).toMatchObject({ partial: false });
    expect(vi.mocked(rootedStorage.openRootedObjectStream).mock.calls.map(([unit, key]) => [unit.root.layout, key]))
      .toEqual([['legacy_flat', 'snapshots/' + live + '/manifest.json']]);
    expect(batches.flat()).toHaveLength(2);
    expect(stored.has(used)).toBe(true);
  });

  runDb('keeps skipped data and the manifest across runs and retries the other files', async () => {
    const { t, manifest, unused } = await fixture(2);
    const load = vi.spyOn(gc, 'loadGcFailedKeySkipSet').mockResolvedValue(new Set([unused[0]!]));
    expect(await run('report')).toMatchObject({ objects: 1 });
    expect(await run()).toMatchObject({ objects: 1 });
    expect(load).toHaveBeenCalledWith(t.identity);
    expect(batches.flat()).toEqual([unused[1]]);
    expect(stored.has(manifest)).toBe(true);
    expect(stored.has(unused[0]!)).toBe(true);
    load.mockResolvedValue(new Set([manifest]));
    expect(await run()).toMatchObject({ objects: 1 });
    expect(stored.has(manifest)).toBe(true);
  });

  for (const claim of ['owner map', 'reservation'] as const) {
    runDb('excludes a young folder protected by the ' + claim, async () => {
      const { t, unused } = await fixture();
      putSnapshot('young', [unused[0]!]);
      if (claim === 'owner map') {
        await insertLive(await shareBucket(t), 'young');
      } else {
        await withSystemDbAccessContext(() => db.insert(backupSnapshotIdReservations).values({
          orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
          snapshotId: 'young', source: 'server_minted', state: 'reserved',
        }));
      }
      // A reserved id with a manifest may be a finished backup whose result is still to come: what it uses stays too.
      const reserved = claim === 'reservation';
      expect(await run()).toMatchObject({ objects: reserved ? 1 : 2 });
      expect(rootedStorage.openRootedObjectStream).toHaveBeenCalledTimes(reserved ? 2 : 1);
      expect(stored.has(unused[0]!)).toBe(reserved);
      expect(stored.has('snapshots/young/manifest.json')).toBe(true);
    });
  }

  for (const scenario of ['unreadable layout', 'invalid key root', 'missing configuration'] as const) {
    runDb('leaves the destination alone for a row with ' + scenario, async () => {
      const { t } = await fixture();
      if (scenario === 'unreadable layout') {
        // A previous destination of this configuration. Only the layout
        // check attributes the old row to the current destination.
        await insertLive(t, 'previous', { storageIdentity: (await seed()).identity, keyLayout: 'device_scoped' });
      } else if (scenario === 'invalid key root') {
        await withSystemDbAccessContext(() => db.insert(backupSnapshotIdReservations).values({
          orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
          snapshotId: 'previous', source: 'server_minted', state: 'retired', keyLayout: 'device_scoped',
        }));
      } else {
        await insertLive(await seed(), 'previous', { configId: null });
      }
      await run();
      expect(batches).toEqual([]);
      expect(rootedStorage.openRootedObjectStream).not.toHaveBeenCalled();
    });
  }

  runDb('marks a sibling configuration’s NULL identity row added between batches', async () => {
    const { t, unused, manifest } = await fixture(1002);
    const other = await shareBucket(t);
    hooks.afterDelete = async () => {
      putSnapshot('late', [unused[1000]!]);
      await insertLive(other, 'late', { storageIdentity: null });
    };
    expect(await run()).toMatchObject({ objects: 1002 });
    expect(stored.has(unused[1000]!)).toBe(true);
    expect(stored.has(unused[1001]!)).toBe(false);
    expect(stored.has(manifest)).toBe(false);
  });

  runDb('marks local claims on another destination before each batch', async () => {
    const { t, unused, manifest } = await fixture(1002, 'local');
    const other = await seed();
    // Both manifests are on disk when listed, only one has been published.
    putSnapshot('first', [unused[0]!]);
    putSnapshot('second', [unused[1001]!]);
    await insertLive(other, 'first');
    hooks.afterDelete = async () => { await insertLive(other, 'second'); };
    expect(await run()).toMatchObject({ objects: 1001 });
    expect(rootedStorage.deleteRootedObjectKeys).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'local', configId: t.configId }), expect.any(Array),
    );
    expect(stored.has(unused[0]!)).toBe(true);
    expect(stored.has(unused[1001]!)).toBe(true);
    expect(stored.has(manifest)).toBe(false);
  });

  runDb('stops sibling units when marking finds a cross-root reference', async () => {
    const { t, live } = await fixture();
    const other = await shareBucket(t);
    putSnapshot('sibling', []);
    await insertRetired(other, 'sibling');
    putSnapshot(live, ['snapshots/prefixed/files/1']);
    await withSystemDbAccessContext(() => db.insert(backupSnapshotIdReservations).values({
      orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
      snapshotId: 'prefixed', source: 'server_minted', state: 'retired', keyLayout: 'prefixed_flat', keyPrefix: 'team',
    }));
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    const state = vi.spyOn(gc, 'loadIdentityGcState');
    // Start in the unit with the cross-root manifest regardless of the random org IDs.
    const cursor = gc.backupGcResumeCursorFor(JSON.stringify([t.identity, 'legacy', t.from.orgId, false]));
    expect(await run('on', Date.now() + 60_000, cursor)).toMatchObject({ partial: true });
    expect(state).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(batches).toEqual([]);
  });
});
