// #13549 W00b. Shared by the database-free scanner/GC and both index formats.
// Set BREEZE_BACKUP_SEED_BASE and BREEZE_BACKUP_SEED_LARGE for a small run.
// BREEZE_BACKUP_SEED_ADDED defaults to 5% of BASE, the delta rebase boundary.
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { count } from 'drizzle-orm';
import { expect, vi } from 'vitest';

export function scaleSize(name: 'BASE' | 'LARGE' | 'ADDED', fallback: number) {
  const key = 'BREEZE_BACKUP_SEED_' + name;
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

export function seedFile(i: number, owner: string) {
  // Each hundred has 92 paths of length 107, six of 106 and two of 260.
  // Split padding between components to keep long names below 255 characters.
  const slot = i % 100;
  const length = slot >= 98 ? 260 : slot >= 92 ? 106 : 107;
  const prefix = 'C:\\' + (slot % 50 === 0 ? '文' : 'd') + '\\d'.repeat(i % 12) + '\\';
  const sourcePath = prefix + (i + '.dat').padStart(length - prefix.length, 'x');
  const backupPath = `snapshots/${owner}/files/0/${sourcePath.slice(3).replaceAll('\\', '/')}.gz`;
  const size = slot < 70 ? 32768 : slot < 95 ? 1024 ** 2 : 32 * 1024 ** 2;
  return { sourcePath, backupPath, size, modTime: '2026-12-08T12:00:00Z', checksum: i.toString(16).padStart(64, '0'), mode: 420 };
}

export type SeedBase = { id: string; entries: number };

// Recreate the same carried entries without retaining the predecessor in memory.
// GC needs only backupPath, so its projection fits even if a full manifest exceeds 2 GiB.
export function* seedManifest(id: string, entries: number, base?: SeedBase, keysOnly = false) {
  const coverage = {
    seriesId: 'b3982835-2351-4618-a21d-bdb13952cb51', ordinal: base ? 2 : 1,
    captureStartedAt: '2026-12-08T12:00:00Z', captureEndedAt: '2026-12-08T13:00:00Z',
    inventoryComplete: true, pendingRoots: [], pendingRootsTruncated: false,
    unknownSubtrees: [], rootViews: ['shadow'], outstanding: [],
  };
  let chunk = JSON.stringify({ id, coverageKind: 'seed_checkpoint', coverage }).slice(0, -1) + ',"files":[';
  for (let i = 0; i < entries; i++) {
    const file = seedFile(i, base && i < base.entries ? base.id : id);
    chunk += (i ? ',' : '') + JSON.stringify(keysOnly ? { backupPath: file.backupPath } : file);
    if (chunk.length >= 65536) {
      yield Buffer.from(chunk);
      chunk = '';
    }
  }
  yield Buffer.from(chunk + ']}\n');
}

// Load DB fixtures only in the two integration suites. No inline index and
// no direct publish: both manifests go through the worker's spool and hydrator.
export async function hydrateSeedPair(format: 'rows' | 'delta') {
  const { db, runOutsideDbContext, withDbAccessContext } = await import('../../../db');
  const { hydrateSnapshotFileIndex } = await import('../../../services/backupSnapshotFileIndex');
  const { snapshotIndexEntries } = await import('../../../services/backupSnapshotIndexEntries');
  const { seedWriteTenant, insertSnapshotRow, orgContext, seedBackupJob } = await import('../backupWriteFixtures');

  const n = scaleSize('BASE', 2_000_000);
  const added = scaleSize('ADDED', Math.ceil(n / 20));
  const tenant = await seedWriteTenant({ jobStatus: 'completed' });
  const dir = await mkdtemp(join(tmpdir(), 'breeze-seed-'));
  const path = join(dir, 'manifest.json');

  async function hydrate(entries: number, base?: SeedBase) {
    const id = 'snapshot-20261208T120000Z-' + randomBytes(12).toString('hex');
    const jobId = base
      ? await seedBackupJob(tenant.orgId, tenant.configId, tenant.deviceId, 'completed')
      : tenant.jobId;
    const snapshotDbId = await insertSnapshotRow({ ...tenant, jobId }, id);
    // Keep generation out of the wall time, as in backup-hydration-rss.ts.
    await pipeline(seedManifest(id, entries, base), createWriteStream(path));
    const start = performance.now();
    const outcome = await runOutsideDbContext(() => hydrateSnapshotFileIndex(snapshotDbId, {
      includeUnreferenced: true,
      deps: { openManifest: async () => createReadStream(path) },
    }));
    const wallMs = performance.now() - start;
    const limitMs = (base ? 5 : 30) * 60_000;
    process.stdout.write(`ACCEPTANCE ${JSON.stringify({
      format, entries, added: base ? added : 0, wallMs, limitMs, overLimit: wallMs > limitMs, outcome,
    })}\n`);
    if (outcome.status !== 'complete') throw new Error(JSON.stringify(outcome));
    expect(outcome.entryCount).toBe(entries);
    expect(outcome.externalCount).toBe(base?.entries ?? 0);
    expect(outcome.originSnapshotIds).toEqual(base ? [base.id] : []);
    const [tree] = await runOutsideDbContext(() => withDbAccessContext(orgContext(tenant.orgId), () =>
      db.select({ n: count() }).from(snapshotIndexEntries(snapshotDbId))));
    expect(tree?.n).toBe(entries);
    return { id, entries, wallMs, limitMs, rows: outcome.rowsWritten, kind: outcome.publishKind };
  }

  vi.stubEnv('BACKUP_INDEX_DELTA_PUBLISH', format === 'delta' ? 'on' : 'off');
  try {
    const base = await hydrate(n);
    const successor = await hydrate(n + added, base);
    expect(base.wallMs).toBeLessThanOrEqual(base.limitMs);
    expect(successor.wallMs).toBeLessThanOrEqual(successor.limitMs);
    return { base, successor };
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}
