/**
 * Extra cleanup after a sweep leaves work (#14856). No retirement, no delete.
 *
 * Share a root listing per physical directory. It can predate a sibling's
 * state, just as in the sweep: it only locates folders and adds protection.
 * An absent retirement folder is ignored, never confirmed swept. A missing
 * foreign or unresolved manifest blocks the unit. Read live rows again
 * before deletion, including any published since that listing.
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
 * Marking a moved device protects its data, but does not transfer ownership
 * of its retirement. The owner map, erasure exceptions and sweep confirmation
 * all use the row's organization. The old-agent check is also scoped to
 * jobs of this organization, so it cannot clear the device in its new one.
 *
 * Repeat that live query before every batch, including after any extra
 * manifest I/O. Only add to the live set. After the short database context
 * the last read before deletion is the sweep's fence recheck. Only the
 * ordinary sweep confirms absence on a later run and writes swept_at.
 */
import { and, asc, eq, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { assertOutsideHeldDbContext, db, withSystemDbAccessContext } from '../db';
import { backupSnapshotRetirements as retired, backupSnapshotIdReservations as reservationsTable, backupSnapshots } from '../db/schema';
import { apiLocalBackupUnavailableReason } from '../services/apiLocalBackupStorage';
import type { BackupGcSkipReason } from '../services/backupMetrics';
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
type Counts = {
  objects: number;
  snapshots: number;
  maxFolderObjects?: number;
  partial: boolean;
  skips?: Partial<Record<BackupGcSkipReason, number>>;
};

function skip(counts: Counts, reason: BackupGcSkipReason, n = 1) {
  counts.skips ??= {};
  counts.skips[reason] = (counts.skips[reason] ?? 0) + n;
  if (reason === 'no_time') counts.partial = true;
}

type Listings = Map<string, ReturnType<typeof gc.listStorageIdentityGroups>>;
type Unit = {
  identity: gc.BackupGcStorageIdentity;
  root: SnapshotKeyRoot;
  /** Every configuration that maps to the storage, of any org. */
  configIds: string[];
  otherOrgConfigIds: string[];
  token: string;
  listingKey: string;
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
    skip(counts, 'missing_configuration', unattributedRows.length);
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
    if (!identity) { skip(counts, 'missing_configuration'); continue; }
    if (!root) { skip(counts, 'invalid_root'); continue; }
    if (identity.orgId !== row.orgId) { skip(counts, 'moved_configuration'); continue; }
    if (blocked.has(identity.key)) { skip(counts, 'unsupported_layout'); continue; }
    if (!gc.BACKUP_GC_SUPPORTED_PROVIDERS.has(identity.provider)) {
      skip(counts, 'unreadable_destination');
      continue;
    }
    if (identity.key !== row.storageIdentity || aliases.suspiciousIdentityKeys.has(identity.key) ||
        aliases.unreachableCoarseSignatures.has(aliases.coarseByKey.get(identity.key)!.signature)) {
      skip(counts, 'unresolved_identity');
      continue;
    }
    const local = gc.isPerConfigurationStorage(identity.provider);
    const token = gc.backupGcResumeCursorFor(JSON.stringify([identity.key, keyRootId(root), row.orgId, local && row.configId]));
    let unit = units.get(token);
    if (!unit) {
      const listingKey = local ? token : JSON.stringify([identity.key, keyRootId(root)]);
      unit = { identity, root, token, listingKey, configIds: configs.get(identity.key)!, otherOrgConfigIds: configs.get(identity.key)!.filter(id => !identity.configIds.includes(id) && byConfig.get(id)!.orgId !== identity.orgId), rows: [] };
      units.set(token, unit);
    }
    unit.rows.push(row);
  }
  // Adjacent siblings share a summary. A cursor can split one group across
  // the wrap, so at most that group and the current one need to stay in memory.
  return [...units.values()].sort((a, b) => a.listingKey.localeCompare(b.listingKey) || a.token.localeCompare(b.token));
}

export async function drainRetiredBackupObjects(options: Options): Promise<Counts> {
  assertOutsideHeldDbContext('backupGC.drainRetiredBackupObjects');
  const counts: Counts = { objects: 0, snapshots: 0, partial: false };
  const units = await pendingUnits(counts);
  const start = Math.max(0, units.findIndex(unit => unit.token === options.cursor));
  const stopped = new Set<string>();
  const listings: Listings = new Map();
  const order = [...units.slice(start), ...units.slice(0, start)];
  const last = new Map(order.map(unit => [unit.listingKey, unit]));
  const windowMs = Math.max(resolveBackupOrphanManifestMaxAgeMs(), resolveBackupBaseLeaseMs() + gc.resolveBackupGcGraceMs());
  for (const [i, unit] of order.entries()) {
    if (Date.now() >= options.deadlineMs) {
      skip(counts, 'no_time', units.length - i);
      await options.saveCursor(unit.token);
      return counts;
    }
    if (stopped.has(unit.identity.key)) {
      listings.delete(unit.listingKey);
      continue;
    }
    // Advance before I/O, even when the unit does not finish.
    await options.saveCursor(order[(i + 1) % order.length]!.token);
    try {
      await drainUnit(unit, options, windowMs, counts, listings);
    } catch (error) {
      const unavailable = apiLocalBackupUnavailableReason(error);
      if (unavailable === 'missing' || unavailable === 'not_configured') {
        skip(counts, 'unreadable_destination');
        continue;
      }
      counts.partial = true;
      if (error instanceof OutOfTime || (error instanceof gc.MarkFailure &&
          typeof error.reason !== 'string' && error.reason.reason === 'run_deadline')) {
        skip(counts, 'no_time', units.length - i);
        return counts;
      }
      if (error instanceof gc.BackupGcCrossRootReferenceError) stopped.add(unit.identity.key);
      console.warn('[BackupGC] Extra cleanup stopped for one destination. Cleanup will retry next run.', error);
      if (!(error instanceof gc.MarkFailure)) reportFailure(error);
    } finally {
      if (last.get(unit.listingKey) === unit) listings.delete(unit.listingKey);
    }
  }
  await options.saveCursor(null);
  return counts;
}

function reportFailure(error: unknown) {
  if (error instanceof gc.BackupGcCrossRootReferenceError) {
    const { snapshotId, originSnapshotId, rootId } = error;
    captureException(Object.assign(new Error(
      '[BackupGC] A backup refers to files under a different key root. Cleanup stopped. Contact support.',
    ), { snapshotId, originSnapshotId, rootId }));
  } else if (error instanceof BrakeFailure) {
    captureException(error);
  } else {
    captureException(Object.assign(new Error(
      '[BackupGC] Extra cleanup stopped for one destination. Cleanup will retry next run.',
    ), { snapshotId: (error as { snapshotId?: string } | null)?.snapshotId }));
  }
}

class BrakeFailure extends Error {
  constructor(readonly snapshotId: string, message: string, readonly descendantId?: string) {
    super('[BackupGC] ' + message + ' Cleanup stopped. Contact support.');
  }
}

class OutOfTime extends Error {}

function checkTime(deadline: number) {
  if (Date.now() >= deadline) throw new OutOfTime();
}

async function drainUnit(unit: Unit, options: Options, windowMs: number, counts: Counts, listings: Listings) {
  const { identity, root, configIds, otherOrgConfigIds } = unit;
  const now = Date.now();
  const storage = gc.gcUnitStorage(identity, root);
  const loadRoots = () => listIdentityKeyRoots({ storageIdentity: identity.key, nullIdentityConfigIds: configIds });
  const valid = (index: IdentityKeyRoots) => !index.invalid.length && gc.orgRunsUnderRoot(identity, root, index) &&
    (identity.provider === 's3' || index.roots.every(r => r.layout === 'legacy_flat'));
  const state = await gc.loadIdentityGcState(identity, now, root, otherOrgConfigIds);
  if (state.legacyHelper.deferred) return skip(counts, 'legacy_helper');
  if (!state.retiredSnapshotIds.size) return skip(counts, 'protected');
  let roots = await loadRoots();
  if (!valid(roots)) return skip(counts, 'invalid_root');
  // A resume cursor cannot bypass rule 5. Verify prefixed live manifests
  // before touching the legacy tree, even if those roots have no retirements.
  if (root.layout === 'legacy_flat') await checkPrefixedRoots(unit, roots, options.hardDeadlineMs);
  const owners = await withSystemDbAccessContext(() => gc.loadSnapshotOwners([identity.key]));
  const reservations = await withSystemDbAccessContext(() => loadReservationGcState(now, windowMs));
  const { listingKey } = unit;
  if (!listings.has(listingKey)) {
    listings.set(listingKey, gc.listStorageIdentityGroups(null, storage, () => checkTime(options.hardDeadlineMs)));
  }
  const groups = await listings.get(listingKey)!;
  const crossRoot = new Set([...groups.keys()].filter(id => gc.otherRecordedRoots(roots, id, keyRootId(root)).length));
  const { fencedForeignIds, fenceProtection } = await gc.loadGcFences(
    identity, state, storage, groups, new Map(), now, options.hardDeadlineMs, false,
  );
  const claims = await gc.gcUnitClaims(storage, identity, state, groups, owners, reservations, fencedForeignIds, crossRoot);
  const foreign = claims.foreignOwnedSnapshotIds;
  if (fenceProtection.unresolved) return skip(counts, 'unresolved_fence');
  if (claims.manifestMissing.length) return skip(counts, 'missing_manifest');
  if (state.nullIdentityRows.some(row => foreign.has(row.snapshotId) || !groups.get(row.snapshotId)?.manifestItem)) {
    return skip(counts, 'unresolved_identity');
  }

  const retained = new Set([
    ...claims.unitRetainedSnapshotIds, ...claims.markedOtherOrgIds, ...state.nullIdentityRows.map(row => row.snapshotId),
  ]);
  const own = new Map([...groups].filter(([id]) => !foreign.has(id)));
  // Finished backups this database does not know may use the files of a retired one.
  const givenUp = new Set(reservations.reclaimable.map(row => row.snapshotId));
  const ended = await withSystemDbAccessContext(() => gc.loadEndedSnapshotIds(identity,
    new Map([...own].filter(([id, group]) => group.manifestItem && !retained.has(id) && !claims.unitRetiredSnapshotIds.has(id))), givenUp));
  const unrecorded = gc.unrecordedManifestSnapshotIds(own, retained, claims.unitRetiredSnapshotIds, ended, now, windowMs);
  // Reserved with a manifest: perhaps finished, with the result still to come.
  const reserved = [...reservations.protectedIds].filter(id => groups.get(id)?.manifestItem && !crossRoot.has(id));
  const live = newLiveSet();
  let guard = gc.originGuardFor(root, roots);
  // Only successful scans count. Membership in the requested set alone
  // cannot prove a snapshot was marked. Compare this with job history below.
  const marked = new Set<string>();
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
    }, deadline(), id => marked.add(id));
    if (result instanceof gc.MarkFailure) throw result;
  }
  await mark(new Set([...retained, ...unrecorded, ...reserved]));
  for (const key of fenceProtection.extraLiveKeys) live.addExtra(key);
  live.seal();
  const skippedKeys = await gc.loadGcFailedKeySkipSet(storage.skipSetKey);

  for (const row of unit.rows) {
    const id = row.snapshotId;
    const summary = groups.get(id);
    if (!summary) continue;
    if (claims.unitRetiredSnapshotIds.get(id) !== row.id || foreign.has(id) || retained.has(id)) {
      skip(counts, 'protected');
      continue;
    }
    let folderCount = 0;
    let started = false;
    const batch = async (items: BackupObjectListing[]) => {
      for (;;) {
        checkTime(deadline());
        const current = await batchState(unit, row, groups, !started);
        if (current === 'long_chain') {
          skip(counts, 'long_chain');
          return false;
        }
        if (!current) {
          skip(counts, 'protected');
          if (started) counts.partial = true;
          return false;
        }
        const added = [...current.ids].filter(key => !retained.has(key));
        for (const descendant of current.descendants) {
          // A new row belongs to the supplementary mark below. A descendant
          // absent from that query, or previously selected but never scanned,
          // is a disagreement between the job history and our live set.
          if (marked.has(descendant) && live.has(backupSnapshotManifestKey(descendant))) continue;
          if (!retained.has(descendant) && current.ids.has(descendant)) continue;
          throw new BrakeFailure(id, 'A live backup was missing from the list of backups to keep.', descendant);
        }
        if (!added.length) break;
        roots = await loadRoots();
        if (!valid(roots) || gc.otherRecordedRoots(roots, id, keyRootId(root)).length) {
          skip(counts, 'invalid_root');
          throw new gc.MarkFailure('manifest_unreadable');
        }
        guard = gc.originGuardFor(root, roots);
        for (const snapshot of added) {
          if (current.mustList.has(snapshot) && !groups.get(snapshot)?.manifestItem &&
              !await manifestListed(storage, snapshot, deadline())) {
            skip(counts, 'missing_manifest');
            throw new gc.MarkFailure('manifest_unreadable');
          }
          retained.add(snapshot);
        }
        await mark(added);
        // The reads above may have taken minutes. Revalidate everything.
      }
      const witness = witnesses.get(id);
      if (witness && !live.has(witness)) {
        throw new BrakeFailure(id, 'A referenced file was missing from the list of files to keep.');
      }
      const selected = items.filter(item => !live.has(item.key));
      if (!selected.length) return true;
      const keys = selected.map(item => item.key);
      const fresh = await fenceProtection.recheck([id], keys);
      checkTime(deadline());
      if (fresh.snapshotIds.size || fresh.objectKeys.size) {
        skip(counts, 'protected');
        counts.partial = true;
        return false;
      }
      started = true;
      attempted = true;
      const result = options.mode === 'on'
        ? await gc.deleteSelectedCandidates(storage, selected)
        : { deletedKeys: keys, failedKeys: [] };
      const missing = gc.remainingAfterDeletes(selected.length, selected, result.deletedKeys);
      counts.objects += selected.length - missing;
      if (!folderCount && missing < selected.length) counts.snapshots++;
      folderCount += selected.length - missing;
      if (folderCount > gc.BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP) {
        counts.maxFolderObjects = Math.max(counts.maxFolderObjects ?? 0, folderCount);
      }
      if (result.failedKeys.length || missing) {
        counts.partial = true;
        skip(counts, 'failed_key', Math.max(missing, result.failedKeys.length));
        // A request refused as a whole says nothing about its keys: they are
        // not recorded here, and the next run tries them again.
        await gc.recordGcFailedKeys(storage.skipSetKey, result.failedKeys.filter(failure => !failure.requestFailed));
        if (result.failedKeys.some(failure => failure.requestFailed)) return false;
        return 'failed' as const;
      }
      return true;
    };
    await drainFolder(storage, id, summary, live, skippedKeys, batch, options.mode, deadline, counts);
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
      const live = await gc.readGcLiveRows(unit.identity, root, unit.otherOrgConfigIds);
      const unresolved = await gc.readGcNullRows(unit.configIds, root);
      return new Set([...live, ...unresolved].map(row => row.snapshotId));
    });
    if (!ids.size) continue;
    checkTime(deadline);
    // Another org's snapshots only, under a root this unit does not use: that
    // org's own unit checks them.
    if (!gc.orgRunsUnderRoot(unit.identity, root, roots)) continue;
    if ([...ids].some(id => !roots.rootIdsBySnapshotId.has(id))) {
      roots = await listIdentityKeyRoots({ storageIdentity: unit.identity.key, nullIdentityConfigIds: unit.configIds });
      if (roots.invalid.length) throw new gc.MarkFailure('manifest_unreadable');
    }
    const result = await gc.markLiveBackupObjects(gc.gcUnitStorage(unit.identity, root), ids, newLiveSet(),
      undefined, gc.originGuardFor(root, roots), deadline);
    if (result instanceof gc.MarkFailure) throw result;
  }
}

/** Incremental chains have no planned full backup, so they grow with every run. Bounds memory, not depth. */
export const __drainLimits = { chainJobs: 50_000 };

/**
 * The live snapshots that descend from `id`: its base -> job edges, followed
 * through jobs whose own snapshot has retired. Live rows are joined by job id,
 * not by a possibly reused name. UNION ends cycles. Null when the chain is
 * larger than the limit: the folder is then left to the ordinary sweep, never
 * drained on half a proof.
 */
async function liveDescendants(storageIdentity: string, id: string): Promise<string[] | null> {
  const limit = __drainLimits.chainJobs;
  const rows = await db.execute(sql`
    WITH RECURSIVE chain(id) AS (
      SELECT ${id}::text
      UNION
      SELECT j.snapshot_id::text FROM chain c
        JOIN backup_jobs j ON j.base_snapshot_id = c.id AND j.storage_identity = ${storageIdentity}
       WHERE j.snapshot_id IS NOT NULL
    ), bounded AS MATERIALIZED (SELECT id FROM chain LIMIT ${limit + 1})
    SELECT (SELECT count(*)::int FROM bounded) AS size,
           (SELECT coalesce(jsonb_agg(DISTINCT s.snapshot_id), '[]'::jsonb)
              FROM bounded b
              JOIN backup_jobs j ON j.base_snapshot_id = b.id AND j.storage_identity = ${storageIdentity}
              JOIN backup_snapshots s ON s.job_id = j.id AND s.storage_identity = ${storageIdentity}) AS live
  `) as unknown as Array<{ size: number; live: string[] }>;
  const [chain] = rows;
  if (!chain) throw new Error('The backup chain could not be read.');
  return chain.size > limit ? null : chain.live;
}

async function batchState(
  { identity, root, configIds, otherOrgConfigIds }: Unit, row: Unit['rows'][number],
  groups: Map<string, gc.BackupGcSnapshotSummary>, first: boolean,
) {
  return withSystemDbAccessContext(async () => {
    // Read evidence first: a backup published between the two queries will
    // appear as an ordinary addition, never as an unexplained descendant.
    const descendants = first ? await liveDescendants(identity.key, row.snapshotId) : [];
    if (!descendants) return 'long_chain' as const;
    const live = await gc.readGcLiveRows(identity, root, otherOrgConfigIds);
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
    return { ids, mustList, descendants };
  });
}

async function manifestListed(storage: gc.GcUnitStorage, id: string, deadline: number) {
  const manifest = backupSnapshotManifestKey(id);
  if (parseBackupObjectKey(manifest)?.snapshotId !== id) return false;
  for await (const page of iterateRootedObjects(storage, manifest.slice(0, manifest.lastIndexOf('/')))) {
    checkTime(deadline);
    if (page.some(item => item.key === manifest)) return true;
  }
  return false;
}

class StopFolder extends Error {}

async function drainFolder(
  storage: gc.GcUnitStorage, id: string, summary: gc.BackupGcSnapshotSummary,
  live: ReturnType<typeof newLiveSet>, skippedKeys: Set<string>,
  batch: (items: BackupObjectListing[]) => Promise<boolean | 'failed'>,
  mode: Options['mode'], deadline: () => number, counts: Counts,
) {
  const manifest = backupSnapshotManifestKey(id);
  const pending: BackupObjectListing[] = [];
  let keepManifest = false;
  const flush = async () => {
    const result = await batch(pending.splice(0, 1000));
    if (!result) throw new StopFolder();
    if (result === 'failed') keepManifest = true;
  };
  const check = () => checkTime(deadline());
  check();
  try {
    // S3 resumes by key. Local opendir walks can change while unlinking:
    // read ahead at least one provider page (1,000) before removing entries.
    // Any omitted entry still prevents manifest removal on the fresh pass.
    const { current } = await gc.listUnrootedCandidates(storage, id, summary, live, {
      offer(item) {
        if (skippedKeys.has(item.key)) {
          keepManifest = true;
          skip(counts, 'failed_key');
          return;
        }
        pending.push(item);
        if (pending.length >= 2000) return flush();
      },
    }, check);
    if (!gc.sameManifestState(summary.manifestItem, current.manifestItem)) {
      counts.partial = true;
      return;
    }
    while (pending.length) await flush();
    if (keepManifest || !current.manifestItem || live.has(manifest)) return;
    if (skippedKeys.has(manifest)) return skip(counts, 'failed_key');
    if (mode === 'on') {
      check();
      // A bare key sits outside the prefix. It was either live, skipped
      // (which already kept the manifest), or confirmed deleted above.
      const confirmation = await gc.listUnrootedCandidates(storage, id, { ...summary, bareItem: null },
        live, { offer() {} }, check);
      if (confirmation.nonManifestNonLiveCount ||
          !gc.sameManifestState(summary.manifestItem, confirmation.current.manifestItem)) {
        counts.partial = true;
        return;
      }
    }
    await batch([current.manifestItem]);
  } catch (error) {
    if (!(error instanceof StopFolder)) throw error;
  }
}
