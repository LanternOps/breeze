/**
 * Extra cleanup after a capped sweep (#14856). No retirement, no delete.
 *
 * Read this unit's own state first, then its current owner map, then erasure
 * fences, then mark. Erasure records fences before removing rows. A device
 * move changes the org on both snapshots and retirements, but preserves the
 * configuration. The sweep's single live query covers both sides of a move
 * and old helpers in other orgs. We require the retirement's configuration to
 * belong to this unit: backupWorker chooses a base within the same device,
 * configuration, storage and key root. An attested backup dispatched through
 * another configuration cannot choose this retirement as its base. Include
 * unresolved identities on shared storage and listed local claims as well.
 *
 * Repeat that live query before every batch, including after any extra
 * manifest I/O. Only add to the live set. After the short database context
 * the last read before deletion is the sweep's fence recheck. Only the
 * ordinary sweep confirms absence on a later run and writes swept_at.
 */
import { and, asc, eq, inArray, isNull, notExists } from 'drizzle-orm';
import { assertOutsideHeldDbContext, db, withSystemDbAccessContext } from '../db';
import { backupSnapshotRetirements as retired, backupSnapshotIdReservations as reservationsTable, backupSnapshots } from '../db/schema';
import { keyRootId, snapshotKeyRootOf, type SnapshotKeyRoot } from '../services/backupKeyLayout';
import { listIdentityKeyRoots, type IdentityKeyRoots } from '../services/backupKeyRoots';
import { resolveBackupBaseLeaseMs, resolveBackupOrphanManifestMaxAgeMs, resolveBackupPublishMarginMs } from '../services/backupGcKnobs';
import { loadReservationGcState } from '../services/backupSnapshotIdReservations';
import { backupSnapshotManifestKey, type BackupObjectListing } from '../services/backupSnapshotStorage';
import { iterateRootedObjects } from '../services/backupRootedStorage';
import { parseBackupObjectKey } from '../services/backupObjectKey';
import { captureException } from '../services/sentry';
import { createGcRunHasher, ExactLiveKeySet, HashedLiveKeySet, resolveBackupGcLiveSetMode } from './backupGcLiveSet';
import * as gc from './backupRetention';

type Options = {
  mode: 'on' | 'report';
  deadlineMs: number;
  hardDeadlineMs: number;
  cursor: string | null;
  saveCursor: (cursor: string | null) => Promise<void>;
};
type Counts = { objects: number; snapshots: number; partial: boolean };
type Unit = {
  identity: gc.BackupGcStorageIdentity;
  root: SnapshotKeyRoot;
  configIds: string[];
  token: string;
  rows: Array<{ snapshotId: string; id: string }>;
};

async function pendingUnits(counts: Counts): Promise<Unit[]> {
  const pending = await withSystemDbAccessContext(() => db.select({
    id: retired.id, snapshotId: retired.snapshotId, orgId: retired.orgId, configId: retired.configId,
    storageIdentity: retired.storageIdentity, keyLayout: retired.keyLayout, keyPrefix: retired.keyPrefix,
  }).from(retired).where(isNull(retired.sweptAt)).orderBy(asc(retired.retiredAt), asc(retired.id)));
  if (!pending.length) return [];

  const { identitiesInner: identities, unreachable, unattributedRows, identityKeysOnly } =
    await withSystemDbAccessContext(gc.loadGcDestinations);
  if (unattributedRows.length) {
    counts.partial = true;
    return [];
  }
  const blocked = await withSystemDbAccessContext(() => gc.loadGcLayoutBlocks(identities, [...identityKeysOnly]));
  const aliases = await gc.gcAliases(identities, unreachable.keys);
  const byConfig = new Map<string, gc.BackupGcStorageIdentity>();
  const configs = new Map<string, string[]>();
  for (const identity of identities.values()) {
    for (const id of identity.configIds) byConfig.set(id, identity);
    const ids = configs.get(identity.key) ?? [];
    ids.push(...identity.configIds);
    configs.set(identity.key, ids);
  }
  const units = new Map<string, Unit>();
  for (const row of pending) {
    const identity = row.configId && byConfig.get(row.configId);
    const root = snapshotKeyRootOf(row);
    if (!identity || !root || identity.orgId !== row.orgId || identity.key !== row.storageIdentity ||
        blocked.has(identity.key) || !gc.BACKUP_GC_SUPPORTED_PROVIDERS.has(identity.provider) ||
        aliases.suspiciousIdentityKeys.has(identity.key) ||
        aliases.unreachableCoarseSignatures.has(aliases.coarseByKey.get(identity.key)!.signature)) {
      counts.partial = true;
      continue;
    }
    const local = gc.isPerConfigurationStorage(identity.provider);
    const token = gc.backupGcResumeCursorFor(JSON.stringify([identity.key, keyRootId(root), row.orgId, local && row.configId]));
    let unit = units.get(token);
    if (!unit) {
      unit = { identity, root, token, configIds: configs.get(identity.key)!, rows: [] };
      units.set(token, unit);
    }
    unit.rows.push(row);
  }
  return [...units.values()].sort((a, b) => a.token.localeCompare(b.token));
}

export async function drainRetiredBackupObjects(options: Options): Promise<Counts> {
  assertOutsideHeldDbContext('backupGC.drainRetiredBackupObjects');
  const counts = { objects: 0, snapshots: 0, partial: false };
  const units = await pendingUnits(counts);
  const start = Math.max(0, units.findIndex(unit => unit.token === options.cursor));
  const stopped = new Set<string>();
  const windowMs = Math.max(resolveBackupOrphanManifestMaxAgeMs(), resolveBackupBaseLeaseMs() + gc.resolveBackupGcGraceMs());
  for (let i = 0; i < units.length; i++) {
    const unit = units[(start + i) % units.length]!;
    if (Date.now() >= options.deadlineMs) {
      counts.partial = true;
      await options.saveCursor(unit.token);
      return counts;
    }
    if (stopped.has(unit.identity.key)) continue;
    // Advance before I/O, even when the unit does not finish.
    await options.saveCursor(units[(start + i + 1) % units.length]!.token);
    try {
      await drainUnit(unit, options, windowMs, counts);
    } catch (error) {
      counts.partial = true;
      if (error instanceof OutOfTime) return counts;
      if (error instanceof gc.BackupGcCrossRootReferenceError) stopped.add(unit.identity.key);
      console.warn('[BackupGC] Extra cleanup stopped for one destination. Cleanup will retry next run.', error);
      if (!(error instanceof gc.MarkFailure)) captureException(error instanceof Error ? error : new Error(String(error)));
    }
    if (Date.now() >= options.deadlineMs) {
      counts.partial = true;
      return counts;
    }
  }
  await options.saveCursor(null);
  return counts;
}

class OutOfTime extends Error {}

function checkTime(deadline: number) {
  if (Date.now() >= deadline) throw new OutOfTime();
}

async function drainUnit(unit: Unit, options: Options, windowMs: number, counts: Counts) {
  const { identity, root, configIds } = unit;
  const now = Date.now();
  const storage = gc.gcUnitStorage(identity, root);
  const roots = await listIdentityKeyRoots({ storageIdentity: identity.key, nullIdentityConfigIds: configIds });
  if (roots.invalid.length || !gc.orgRunsUnderRoot(identity, root, roots) ||
      (identity.provider !== 's3' && roots.roots.some(r => r.layout !== 'legacy_flat'))) {
    counts.partial = true;
    return;
  }
  // A resume cursor cannot bypass rule 5. Verify prefixed live manifests
  // before touching the legacy tree, even if those roots have no retirements.
  if (root.layout === 'legacy_flat') await checkPrefixedRoots(unit, roots, options.hardDeadlineMs);
  const state = await gc.loadIdentityGcState(identity, now, root);
  if (state.legacyHelper.deferred || !state.retiredSnapshotIds.size) {
    counts.partial = true;
    return;
  }
  const owners = await withSystemDbAccessContext(() => gc.loadSnapshotOwners([identity.key]));
  const reservations = await withSystemDbAccessContext(() => loadReservationGcState(now, windowMs));
  const groups = await gc.listStorageIdentityGroups(null, storage, () => checkTime(options.hardDeadlineMs));
  const crossRoot = new Set([...groups.keys()].filter(id => gc.otherRecordedRoots(roots, id, keyRootId(root)).length));
  const { fencedForeignIds, fenceProtection } = await gc.loadGcFences(
    identity, state, storage, groups, new Map(), now, options.hardDeadlineMs, false,
  );
  const claims = await gc.gcUnitClaims(storage, identity, state, groups, owners, reservations, fencedForeignIds, crossRoot);
  const foreign = claims.foreignOwnedSnapshotIds;
  if (fenceProtection.unresolved || claims.manifestMissing.length ||
      state.nullIdentityRows.some(row => foreign.has(row.snapshotId) || !groups.get(row.snapshotId)?.manifestItem)) {
    counts.partial = true;
    return;
  }

  const retained = new Set([
    ...claims.unitRetainedSnapshotIds, ...claims.markedOtherOrgIds, ...state.nullIdentityRows.map(row => row.snapshotId),
  ]);
  const own = new Map([...groups].filter(([id]) => !foreign.has(id)));
  const young = gc.orphanManifestSnapshotIds(own, retained, claims.unitRetiredSnapshotIds, now, windowMs);
  const live = newLiveSet();
  const guard = gc.originGuardFor(root, roots);
  // A direct base can be fully rewritten or carry paths from an older
  // ancestor. Check an actual reference per retired folder, independently
  // observed by the scanner before insertion, regardless of the job's base.
  const witnesses = new Map<string, string>();
  let attempted = false;
  const deadline = () => attempted ? options.deadlineMs : options.hardDeadlineMs;
  async function mark(ids: Iterable<string>) {
    function* withinBudget() {
      for (const id of ids) {
        checkTime(deadline());
        yield id;
      }
    }
    const result = await gc.markLiveBackupObjects(storage, withinBudget(), live, undefined, (id, path) => {
      if (retained.has(id)) guard(id, path);
      const origin = gc.snapshotIdOfKey(path);
      if (origin && state.retiredSnapshotIds.has(origin) && !witnesses.has(origin)) witnesses.set(origin, path);
    }, deadline());
    if (result instanceof gc.MarkFailure) throw result;
  }
  await mark(new Set([...retained, ...young]));
  for (const key of fenceProtection.extraLiveKeys) live.addExtra(key);
  live.seal();
  const skip = await gc.loadGcFailedKeySkipSet(storage.skipSetKey);

  for (const row of unit.rows) {
    const id = row.snapshotId;
    const summary = groups.get(id);
    if (!summary) continue;
    if (claims.unitRetiredSnapshotIds.get(id) !== row.id || foreign.has(id) || retained.has(id)) {
      counts.partial = true;
      continue;
    }
    let counted = false;
    const batch = async (items: BackupObjectListing[]) => {
      for (;;) {
        if (Date.now() >= deadline()) return false;
        const current = await batchState(unit, row, groups);
        if (!current) return false;
        const added = [...current.ids].filter(key => !retained.has(key));
        if (!added.length) break;
        for (const snapshot of added) {
          if (current.mustList.has(snapshot) && !groups.get(snapshot)?.manifestItem &&
              !await manifestListed(storage, snapshot, deadline())) {
            counts.partial = true;
            throw new gc.MarkFailure('manifest_unreadable');
          }
          retained.add(snapshot);
        }
        await mark(added);
        // The reads above may have taken minutes. Revalidate everything.
      }
      const witness = witnesses.get(id);
      if (witness && !live.has(witness)) {
        throw new Error('[BackupGC] A referenced file was missing from the list of files to keep. Cleanup stopped. Contact support.');
      }
      const selected = items.filter(item => !live.has(item.key));
      if (!selected.length) return true;
      const keys = selected.map(item => item.key);
      const fresh = await fenceProtection.recheck([id], keys);
      if (fresh.snapshotIds.size || fresh.objectKeys.size || Date.now() >= deadline()) return false;
      attempted = true;
      const result = options.mode === 'on'
        ? await gc.deleteSelectedCandidates(storage, selected)
        : { deletedKeys: keys, failedKeys: [] };
      const missing = gc.remainingAfterDeletes(selected.length, selected, result.deletedKeys);
      counts.objects += selected.length - missing;
      if (!counted && missing < selected.length) {
        counted = true;
        counts.snapshots++;
      }
      if (result.failedKeys.length) await gc.recordGcFailedKeys(storage.skipSetKey, result.failedKeys);
      return !result.failedKeys.length && !missing;
    };
    if (!await drainFolder(storage, id, summary, live, skip, batch, options.mode, deadline)) {
      counts.partial = true;
      if (Date.now() >= deadline()) return;
    }
  }
}

function newLiveSet() {
  const budget = gc.resolveBackupGcLiveSetMaxBytes();
  return resolveBackupGcLiveSetMode() === 'hashed'
    ? new HashedLiveKeySet(budget, createGcRunHasher()) : new ExactLiveKeySet(budget);
}

async function checkPrefixedRoots(unit: Unit, roots: IdentityKeyRoots, deadline: number) {
  for (const root of roots.roots) {
    if (root.layout === 'legacy_flat') continue;
    const ids = await withSystemDbAccessContext(async () => {
      const live = await gc.readGcLiveRows(unit.identity, root);
      const unresolved = await gc.readGcNullRows(unit.configIds, root);
      return new Set([...live, ...unresolved].map(row => row.snapshotId));
    });
    if (!ids.size) continue;
    checkTime(deadline);
    if (!gc.orgRunsUnderRoot(unit.identity, root, roots)) throw new gc.MarkFailure('manifest_unreadable');
    const result = await gc.markLiveBackupObjects(gc.gcUnitStorage(unit.identity, root), ids, newLiveSet(),
      undefined, gc.originGuardFor(root, roots), deadline);
    if (result instanceof gc.MarkFailure) throw result;
  }
}

async function batchState(
  { identity, root, configIds }: Unit, row: Unit['rows'][number],
  groups: Map<string, gc.BackupGcSnapshotSummary>,
) {
  return withSystemDbAccessContext(async () => {
    const live = await gc.readGcLiveRows(identity, root);
    const unresolved = await gc.readGcNullRows(configIds, root);
    const ids = new Set([...live, ...unresolved].map(r => r.snapshotId));
    if (gc.isPerConfigurationStorage(identity.provider)) {
      for (const claim of await gc.loadListedSnapshotClaims([...groups.keys()])) {
        if (claim.kind === 'snapshot') ids.add(claim.snapshotId);
      }
    }
    const mustList = new Set([
      ...live.filter(r => r.otherOrg).map(r => r.snapshotId),
      ...unresolved.map(r => r.snapshotId),
    ]);
    if (await gc.findBackupBasePin(row.snapshotId, identity.key, new Date(Date.now() - resolveBackupPublishMarginMs()))) return null;
    const [reservation] = await db.select({ state: reservationsTable.state }).from(reservationsTable)
      .where(eq(reservationsTable.snapshotId, row.snapshotId)).limit(1);
    if (reservation && reservation.state !== 'retired') return null;
    if ((await gc.identityHasLegacyHelper(identity, Date.now())).deferred) return null;

    // A move or a new claim can commit during the reads above. Check
    // ownership and absence together in the last statement of this context.
    const [same] = await db.select({ id: retired.id }).from(retired).where(and(
      eq(retired.id, row.id), eq(retired.orgId, identity.orgId), eq(retired.snapshotId, row.snapshotId),
      eq(retired.storageIdentity, identity.key), inArray(retired.configId, identity.configIds),
      isNull(retired.sweptAt), gc.recordedUnderRoot(retired, root),
      notExists(db.select({ id: backupSnapshots.id }).from(backupSnapshots)
        .where(eq(backupSnapshots.snapshotId, row.snapshotId))),
    ));
    if (!same) return null;
    return { ids, mustList };
  });
}

async function manifestListed(storage: gc.GcUnitStorage, id: string, deadline: number) {
  const manifest = backupSnapshotManifestKey(id);
  if (parseBackupObjectKey(manifest)?.snapshotId !== id) return false;
  for await (const page of iterateRootedObjects(storage, manifest.slice(0, manifest.lastIndexOf('/')))) {
    if (Date.now() >= deadline) return false;
    if (page.some(item => item.key === manifest)) return true;
  }
  return false;
}

async function drainFolder(
  storage: gc.GcUnitStorage, id: string, summary: gc.BackupGcSnapshotSummary,
  live: ReturnType<typeof newLiveSet>, skip: Set<string>, batch: (items: BackupObjectListing[]) => Promise<boolean>,
  mode: Options['mode'], deadline: () => number,
): Promise<boolean> {
  let previous = Infinity;
  let reportedThrough: string | undefined;
  const manifest = backupSnapshotManifestKey(id);
  for (;;) {
    if (Date.now() >= deadline()) return false;
    const selected: BackupObjectListing[] = [];
    let more = false;
    let skipped = false;
    // Report walks the same listing again without retaining an unbounded
    // history of counted objects. Resume after the previous buffer's last key.
    let resume = reportedThrough;
    const { current, nonManifestNonLiveCount } = await gc.listUnrootedCandidates(storage, id, summary, live, {
      offer(item) {
        if (resume) {
          if (item.key === resume) resume = undefined;
          return;
        }
        if (skip.has(item.key)) skipped = true;
        else if (selected.length < gc.BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP) selected.push(item);
        else more = true;
      },
    }, () => checkTime(deadline()));
    if (resume || !gc.sameManifestState(summary.manifestItem, current.manifestItem)) return false;
    if (mode === 'on' && nonManifestNonLiveCount >= previous) return false;
    previous = nonManifestNonLiveCount;
    for (let offset = 0; offset < selected.length; offset += 1000) {
      if (!await batch(selected.slice(offset, offset + 1000))) return false;
    }
    if (skipped) return false;
    if (more) {
      if (mode === 'report') reportedThrough = selected.at(-1)!.key;
      else summary = { ...summary, bareItem: null };
      continue;
    }
    if (!current.manifestItem || live.has(manifest)) return true;
    if (skip.has(manifest)) return false;
    return batch([current.manifestItem]);
  }
}
