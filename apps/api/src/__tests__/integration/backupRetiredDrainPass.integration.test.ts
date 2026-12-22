import './setup';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshotRetirements, devices } from '../../db/schema';
import { __drainLimits } from '../../jobs/backupRetiredDrain';
import * as gc from '../../jobs/backupRetention';
import * as roots from '../../services/backupKeyRoots';
import * as storage from '../../services/backupRootedStorage';
import * as sentry from '../../services/sentry';
import { OLD, batches, fixture, hooks, insertLive, insertRetired, move, putSnapshot, run, seed, stored } from './backupRetiredDrain.fixture';

describe('retired folder passes', () => {
  for (const mode of ['report', 'on'] as const) {
    it('streams one listing and at most one short confirmation in ' + mode, async () => {
      const { id, manifest } = await fixture(16_000);
      const original = vi.mocked(storage.iterateRootedObjects).getMockImplementation()!;
      let pages = 0;
      let listings = 0;
      vi.mocked(storage.iterateRootedObjects).mockImplementation(async function* (unit, prefix) {
        if (prefix !== 'snapshots/' + id) return yield* original(unit, prefix);
        listings++;
        for await (const keys of original(unit, prefix)) {
          for (let offset = 0; offset < keys.length; offset += 1000) {
            pages++;
            yield keys.slice(offset, offset + 1000);
          }
        }
      });
      expect(await run(mode)).toMatchObject({ objects: 16_001, partial: false });
      expect(pages).toBeLessThanOrEqual(18);
      expect(listings).toBe(mode === 'on' ? 2 : 1);
      expect(stored.has(manifest)).toBe(mode === 'report');
    });
  }

  it('shares one root across ten organizations', async () => {
    const { t } = await fixture();
    for (let i = 1; i < 10; ++i) {
      const other = await seed();
      await withSystemDbAccessContext(() => db.update(backupConfigs)
        .set({ providerConfig: { bucket: 'bucket-' + t.u, region: 'test' } }).where(eq(backupConfigs.id, other.configId)));
      putSnapshot('other-' + i, []);
      await insertRetired({ ...other, identity: t.identity }, 'other-' + i);
    }
    expect(await run()).toMatchObject({ snapshots: 10 });
    expect(vi.mocked(storage.iterateRootedObjects).mock.calls.filter(([, prefix]) => prefix === 'snapshots')).toHaveLength(1);
  });

  it('confirms the folder is clear before deleting the manifest', async () => {
    const { id, manifest } = await fixture();
    hooks.afterDelete = async () => { stored.set('snapshots/' + id + '/files/late', 'x'); };
    expect(await run()).toMatchObject({ partial: true });
    expect(stored.has(manifest)).toBe(true);
  });

  for (const indirect of [false, true]) {
    it('stops if marking omitted a descendant, retired middle job=' + indirect, async () => {
      const { t, id, live, unused } = await fixture();
      await withSystemDbAccessContext(async () => {
        await db.update(backupJobs).set({ baseSnapshotId: indirect ? 'middle' : id }).where(eq(backupJobs.snapshotId, live));
        if (indirect) {
          await db.insert(backupJobs).values({
            orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
            status: 'completed', snapshotId: 'middle', baseSnapshotId: id,
          });
          await insertRetired(t, 'middle');
        }
      });
      const mark = gc.markLiveBackupObjects;
      vi.spyOn(gc, 'markLiveBackupObjects').mockImplementationOnce((unit, ids, ...args) =>
        mark(unit, [...ids].filter(key => key !== live), ...args));
      const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
      expect(await run()).toMatchObject({ partial: true });
      expect(batches).toEqual([]);
      expect(stored.has(unused[0]!)).toBe(true);
      expect(capture).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: id, descendantId: live }));
    });
  }

  it('drains the start of a chain of 400 later backups', async () => {
    const { t, id, live, unused } = await fixture(2);
    await withSystemDbAccessContext(async () => {
      await db.insert(backupJobs).values(Array.from({ length: 400 }, (_, i) => ({
        orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
        status: 'completed' as const, snapshotId: 'chain-' + i, baseSnapshotId: i ? 'chain-' + (i - 1) : id,
      })));
      await db.update(backupJobs).set({ baseSnapshotId: 'chain-399' }).where(eq(backupJobs.snapshotId, live));
    });
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    // The far end of the chain is found: leaving it unmarked stops the unit.
    const mark = gc.markLiveBackupObjects;
    vi.spyOn(gc, 'markLiveBackupObjects').mockImplementationOnce((unit, ids, ...args) =>
      mark(unit, [...ids].filter(key => key !== live), ...args));
    await run();
    expect(batches).toEqual([]);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: id, descendantId: live }));
    capture.mockClear();
    expect(await run()).toMatchObject({ objects: 3, partial: false });
    expect(unused.some(key => stored.has(key))).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  });

  it('leaves only the folder whose chain is too large, says so, and raises no incident', async () => {
    const { t, id, live, unused } = await fixture(2);
    await insertRetired(t, 'small');
    putSnapshot('small', ['snapshots/small/files/a']);
    await withSystemDbAccessContext(async () => {
      await db.insert(backupJobs).values(Array.from({ length: 6 }, (_, i) => ({
        orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
        status: 'completed' as const, snapshotId: 'chain-' + i, baseSnapshotId: i ? 'chain-' + (i - 1) : id,
      })));
      // A cycle in damaged data ends as well.
      await db.update(backupJobs).set({ baseSnapshotId: 'chain-5' }).where(eq(backupJobs.snapshotId, live));
      await db.insert(backupJobs).values({
        orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
        status: 'completed', snapshotId: id, baseSnapshotId: 'chain-5',
      });
    });
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    const limit = __drainLimits.chainJobs;
    __drainLimits.chainJobs = 5;
    try {
      expect(await run()).toMatchObject({ objects: 2, partial: false, skips: { long_chain: 1 } });
    } finally { __drainLimits.chainJobs = limit; }
    expect(unused.every(key => stored.has(key))).toBe(true);
    expect(stored.has('snapshots/small/manifest.json')).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({ objects: 3, partial: false });
  });

  it('takes no false alarm from a backup that finishes between its evidence and the live rows', async () => {
    const { t, id } = await fixture(2);
    const read = gc.readGcLiveRows;
    let done = false;
    vi.spyOn(gc, 'readGcLiveRows').mockImplementation(((...args: Parameters<typeof read>) => {
      const rows = read(...args);
      // The first call belongs to the unit's own state, before the first batch.
      return (async () => {
        const found = await rows;
        if (!done) {
          done = true;
          putSnapshot('late', []);
          await insertLive(t, 'late');
          await withSystemDbAccessContext(() => db.update(backupJobs).set({ baseSnapshotId: id }).where(eq(backupJobs.snapshotId, 'late')));
        }
        return found;
      })();
    }) as unknown as typeof read);
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    expect(await run()).toMatchObject({ objects: 3, partial: false });
    expect(done).toBe(true);
    expect(capture).not.toHaveBeenCalled();
  });

  it('stops a folder after a request that failed as a whole, without recording its keys', async () => {
    const { unused } = await fixture(1500);
    const record = vi.spyOn(gc, 'recordGcFailedKeys').mockResolvedValue(undefined);
    vi.mocked(storage.deleteRootedObjectKeys).mockImplementationOnce(async (_unit, keys) =>
      ({ deletedKeys: [], failedKeys: keys.map(key => ({ key, error: 'refused', requestFailed: true })) }));
    expect(await run()).toMatchObject({ objects: 0, partial: true });
    expect(storage.deleteRootedObjectKeys).toHaveBeenCalledTimes(1);
    expect(record.mock.calls.flatMap(([, failures]) => failures)).toEqual([]);
    expect(unused.every(key => stored.has(key))).toBe(true);
    expect(await run()).toMatchObject({ objects: 1501, partial: false });
  });

  it('is not held up by another organization\'s backup under a key prefix it does not use', async () => {
    const { t } = await fixture(2);
    const other = await seed();
    await withSystemDbAccessContext(() => db.update(backupConfigs)
      .set({ providerConfig: { bucket: 'bucket-' + t.u, region: 'test' } }).where(eq(backupConfigs.id, other.configId)));
    await insertLive(other, 'adopted', {
      storageIdentity: t.identity, integrityStatus: 'unattested', keyLayout: 'prefixed_flat', keyPrefix: 'team',
    });
    expect(await run()).toMatchObject({ objects: 3, partial: false });
  });

  it('refreshes the prefix index for two completed backups', async () => {
    const { t } = await fixture(0);
    const root = { keyLayout: 'prefixed_flat', keyPrefix: 'team' };
    await withSystemDbAccessContext(async () => {
      await db.delete(backupSnapshotRetirements).where(eq(backupSnapshotRetirements.configId, t.configId));
      await db.insert(backupSnapshotRetirements).values({
        ...root, orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, snapshotId: 'base',
        storageIdentity: t.identity, backupType: 'file', reason: 'expired',
      });
    });
    putSnapshot('base', Array.from({ length: 1002 }, (_, i) => 'snapshots/base/files/' + i));
    hooks.afterDelete = async () => {
      putSnapshot('first', ['snapshots/first/files/a']);
      putSnapshot('second', ['snapshots/first/files/a']);
      await insertLive(t, 'first', root);
      await insertLive(t, 'second', root);
    };
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    expect(await run()).toMatchObject({ objects: 1003, partial: false });
    expect(capture).not.toHaveBeenCalled();
  });

  it('keeps going past a skipped key and keeps the manifest', async () => {
    const { manifest, unused } = await fixture(5100);
    vi.spyOn(gc, 'loadGcFailedKeySkipSet').mockResolvedValue(new Set([unused[0]!]));
    expect(await run()).toMatchObject({ objects: 5099, partial: false, skips: { failed_key: 1 } });
    expect(stored.has(manifest) && stored.has(unused[0]!)).toBe(true);
  });

  it('continues after an individual rejection in this run', async () => {
    const { manifest, unused } = await fixture(1100);
    vi.mocked(storage.deleteRootedObjectKeys).mockImplementationOnce(async (_, keys) => {
      for (const key of keys.slice(1)) stored.delete(key);
      return { deletedKeys: keys.slice(1), failedKeys: [{ key: keys[0]!, error: 'locked' }] };
    });
    expect(await run()).toMatchObject({ objects: 1099, partial: true });
    expect(stored.has(manifest) && stored.has(unused[0]!)).toBe(true);
  });

  it('signals backlog after an unlimited sweep hit the folder buffer', async () => {
    await fixture(5001);
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '0');
    const backlog = vi.fn();
    expect(await gc.sweepUnreferencedBackupObjects({ onCapReached: backlog })).toMatchObject({ deleted: 5000 });
    expect(backlog).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);
  });

  it('drains a paginated local directory and keeps the live file', async () => {
    const { t, used, manifest } = await fixture(2100, 'local');
    vi.restoreAllMocks();
    const root = await mkdtemp(join(tmpdir(), 'retired-local-'));
    try {
      vi.stubEnv('BACKUP_LOCAL_ROOT', root);
      const destination = join(root, t.from.orgId, t.configId);
      const files = [...stored.entries()];
      for (const dir of new Set(files.map(([key]) => dirname(key)))) {
        await mkdir(join(destination, dir), { recursive: true });
      }
      for (let i = 0; i < files.length; i += 50) {
        await Promise.all(files.slice(i, i + 50).map(([key, value]) => writeFile(join(destination, key), value)));
      }
      expect(await run('report')).toMatchObject({ objects: 2101, partial: false });
      expect(await run()).toMatchObject({ objects: 2101, partial: false });
      expect(await readdir(join(destination, dirname(used)))).toEqual(['shared']);
      expect(await readdir(join(destination, dirname(manifest)))).toEqual(['files']);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it('skips missing API-side local storage without an incident', async () => {
    await fixture(1, 'local');
    vi.mocked(storage.iterateRootedObjects).mockRestore();
    vi.stubEnv('BACKUP_LOCAL_ROOT', '');
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    expect(await run()).toMatchObject({ partial: false, skips: { unreadable_destination: 1 } });
    expect(capture).not.toHaveBeenCalled();
  });

  for (const reason of ['moved_configuration', 'legacy_helper', 'missing_manifest', 'no_time'] as const) {
    it('explains a skip for ' + reason, async () => {
      const { t } = await fixture();
      if (reason === 'moved_configuration') await move(t, t.to);
      if (reason === 'legacy_helper') await withSystemDbAccessContext(() =>
        db.update(devices).set({ backupVersion: '0.109.0' }).where(eq(devices.id, t.deviceId)));
      if (reason === 'missing_manifest') await insertLive(await seed(), 'other', { configId: t.configId, storageIdentity: t.identity });
      expect(await run('on', reason === 'no_time' ? 0 : undefined)).toMatchObject({
        objects: 0, partial: reason === 'no_time', skips: { [reason]: 1 },
      });
    });
  }

  it('groups alerts for a reference across prefixes and keeps both ids as context', async () => {
    const { t, id, used } = await fixture();
    await insertLive(t, 'prefixed', { keyLayout: 'prefixed_flat', keyPrefix: 'team' });
    putSnapshot('prefixed', [used]);
    const capture = vi.spyOn(sentry, 'captureException').mockImplementation(() => undefined);
    await run();
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({
      snapshotId: 'prefixed', originSnapshotId: id, message: expect.not.stringContaining(id),
    }));
  });

  it('keeps the count complete when a later folder is pinned', async () => {
    const { t, id } = await fixture();
    await insertRetired(t, 'later');
    putSnapshot('later', []);
    await withSystemDbAccessContext(async () => {
      await db.update(backupSnapshotRetirements).set({ retiredAt: OLD }).where(eq(backupSnapshotRetirements.snapshotId, id));
      await db.insert(backupJobs).values({
        orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, storageIdentity: t.identity,
        status: 'running', baseSnapshotId: 'later',
      });
    });
    expect(await run()).toMatchObject({ objects: 2, partial: false, skips: { protected: 1 } });
  });

  it('checks the manifest time again after deleting files', async () => {
    const { manifest } = await fixture();
    const original = vi.mocked(storage.iterateRootedObjects).getMockImplementation()!;
    vi.mocked(storage.iterateRootedObjects).mockImplementation(async function* (unit, prefix) {
      for await (const page of original(unit, prefix)) {
        yield page.map(item => batches.length && item.key === manifest ? { ...item, lastModified: new Date() } : item);
      }
    });
    expect(await run()).toMatchObject({ objects: 1, partial: true });
    expect(stored.has(manifest)).toBe(true);
  });

  it('marks a newly published descendant and ignores matching base names on other storage', async () => {
    const { id, t, unused } = await fixture(2);
    await insertLive(await seed(), 'unrelated');
    hooks.beforeFolder = async () => {
      hooks.beforeFolder = undefined;
      putSnapshot('late', [unused[1]!]);
      await insertLive(t, 'late');
      for (const child of ['unrelated', 'late']) {
        await withSystemDbAccessContext(() => db.update(backupJobs).set({ baseSnapshotId: id }).where(eq(backupJobs.snapshotId, child)));
      }
    };
    expect(await run()).toMatchObject({ objects: 2, partial: false });
    expect(stored.has(unused[1]!)).toBe(true);
  });

  it('refreshes a prefixed chain completed while checking the legacy folder', async () => {
    const { t } = await fixture();
    const root = { keyLayout: 'prefixed_flat', keyPrefix: 'team' };
    putSnapshot('existing', []);
    await insertLive(t, 'existing', root);
    const read = roots.listIdentityKeyRoots;
    vi.spyOn(roots, 'listIdentityKeyRoots').mockImplementationOnce(async input => {
      const index = await read(input);
      putSnapshot('first', ['snapshots/first/files/a']);
      putSnapshot('second', ['snapshots/first/files/a']);
      await insertLive(t, 'first', root);
      await insertLive(t, 'second', root);
      return index;
    });
    expect(await run()).toMatchObject({ objects: 2, partial: false });
  });

  for (const reason of ['old agent', 'interrupted listing']) {
    it('signals a listed retirement left by an ' + reason, async () => {
      const { t } = await fixture();
      vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '0');
      if (reason === 'old agent') {
        await withSystemDbAccessContext(() => db.update(devices)
          .set({ backupVersion: '0.109.0' }).where(eq(devices.id, t.deviceId)));
      } else {
        const original = vi.mocked(storage.iterateRootedObjects).getMockImplementation()!;
        vi.mocked(storage.iterateRootedObjects).mockImplementation(async function* (unit, prefix) {
          if (prefix !== 'snapshots') throw new Error('listing interrupted');
          yield* original(unit, prefix);
        });
      }
      const backlog = vi.fn();
      await gc.sweepUnreferencedBackupObjects({ onCapReached: backlog });
      expect(backlog).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);
      expect(batches).toHaveLength(0);
    });
  }

  it('signals an interrupted folder even before reaching the sweep cap', async () => {
    const { manifest } = await fixture();
    const original = vi.mocked(storage.iterateRootedObjects).getMockImplementation()!;
    vi.mocked(storage.iterateRootedObjects).mockImplementation(async function* (unit, prefix) {
      for await (const page of original(unit, prefix)) {
        yield page.map(item => prefix !== 'snapshots' && item.key === manifest ? { ...item, lastModified: new Date() } : item);
      }
    });
    const backlog = vi.fn();
    await gc.sweepUnreferencedBackupObjects({ onCapReached: backlog });
    expect(backlog).toHaveBeenCalledTimes(1);
    expect(batches).toHaveLength(0);
  });
});
