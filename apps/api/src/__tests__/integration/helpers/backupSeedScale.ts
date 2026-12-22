// #13549 W00b. Shared by the database-free scanner/GC and both index formats.
// Set BREEZE_BACKUP_SEED_BASE and BREEZE_BACKUP_SEED_LARGE for a small run.
// BREEZE_BACKUP_SEED_ADDED defaults to 5% of BASE, the delta rebase boundary.
import { gzipSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

export function reportSeedScale(suffix: string, report: object) {
  process.stdout.write(`ACCEPTANCE ${JSON.stringify(report)}\n`);
  writeSeedScale(suffix, report);
}

function writeSeedScale(suffix: string, report: object) {
  const path = process.env.BREEZE_BACKUP_ACCEPTANCE_OUT;
  if (path) writeFileSync(path.replace(/(\.json)?$/, `.seed.${suffix}.json`), `${JSON.stringify(report, null, 2)}\n`);
}

// Every twentieth entry has no content (four directories and one link per hundred).
function contentCount(entries: number) {
  return entries - Math.floor(entries / 20);
}

export function seedFile(i: number, snapshotId: string) {
  // Each hundred has 92 paths of length 107, six of 106 and two of 260.
  // Pad only the leaf. Even the longest paths leave at most 255 characters for it.
  const slot = i % 100;
  const length = slot >= 98 ? 260 : slot >= 92 ? 106 : 107;
  const kind = slot === 99 ? 'symlink' : slot % 20 === 19 ? 'dir' : undefined;
  const unix = slot >= 90;
  const shadow = slot < 50;
  const root = unix ? '/home/' : shadow ? '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1\\' : 'C:\\';
  const sep = unix ? '/' : '\\';
  const prefix = root + (slot % 50 === 0 ? '文' : 'd') + (sep + 'd').repeat(i % 12) + sep;
  const sourcePath = prefix + (i + (kind ? '' : '.dat')).padStart(length - prefix.length, 'x');
  const relative = sourcePath.slice(root.length);
  const backupPath = kind ? '' : `snapshots/${snapshotId}/files/0/${relative.replaceAll('\\', '/')}.gz`;
  const bucket = contentCount(i) % 100;
  const size = kind ? 0 : bucket < 70 ? 32768 : bucket < 95 ? 1024 ** 2 : 32 * 1024 ** 2;
  const mode = kind === 'dir' ? 493 : kind === 'symlink' ? 511 : 420;
  // agent/internal/backup/snapshot.go SnapshotFile omits zero/unknown metadata.
  return {
    sourcePath, backupPath, size, modTime: '2026-12-08T12:00:00.123456789Z',
    checksum: kind ? undefined : i.toString(16).padStart(64, '0'), mode,
    originalPath: shadow ? 'C:\\' + relative : undefined,
    kind, linkTarget: kind === 'symlink' ? '../target.dat' : undefined,
    modeBits: unix ? mode : undefined, owner: unix ? { uid: 1000, gid: 1000 } : undefined,
    winAttrs: !unix && slot % 10 === 0 ? 2 : undefined, sdIndex: unix ? undefined : 1 + slot % 8,
  };
}

// Skip content-less slots so a request for N GC keys still emits N object references.
export function seedKey(i: number, snapshotId: string) {
  return seedFile(i + Math.floor(i / 19), snapshotId).backupPath;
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
    const origin = base && i < base.entries ? base.id : id;
    const file = keysOnly ? { backupPath: seedKey(i, origin) } : seedFile(i, origin);
    chunk += (i ? ',' : '') + JSON.stringify(file);
    if (chunk.length >= 65536) {
      yield Buffer.from(chunk);
      chunk = '';
    }
  }
  yield Buffer.from(chunk + ']}\n');
}

// Emit the wire fixture a part at a time, including cuts inside UTF-8 or JSON.
async function segmentedSeed(dir: string, id: string, entries: number, base?: SeedBase) {
  const decoded = createHash('sha256');
  const block = Buffer.allocUnsafe(32 << 20);
  const parts: Array<{ ordinal: number; bytes: number; decodedBytes: number; sha256: string }> = [];
  const objects = new Map<string, string>();
  let used = 0;
  let decodedBytes = 0;
  async function flush() {
    const stored = gzipSync(block.subarray(0, used));
    const sha256 = createHash('sha256').update(stored).digest('hex');
    const ordinal = parts.length;
    const path = join(dir, String(ordinal));
    await writeFile(path, stored);
    objects.set(`snapshots/${id}/manifest-parts/${String(ordinal).padStart(6, '0')}-${sha256}.bin`, path);
    parts.push({ ordinal, bytes: stored.length, decodedBytes: used, sha256 });
    used = 0;
  }
  for (const chunk of seedManifest(id, entries, base)) {
    decoded.update(chunk);
    decodedBytes += chunk.length;
    for (let offset = 0; offset < chunk.length;) {
      const copied = chunk.copy(block, used, offset);
      used += copied;
      offset += copied;
      if (used === block.length) await flush();
    }
  }
  if (used) await flush();
  const rootPath = join(dir, 'manifest.json');
  await writeFile(rootPath, JSON.stringify({
    id, formatVersion: 4,
    files: { encoding: 'gzip-snapshot-json-v1', entries, decodedBytes, decodedSha256: decoded.digest('hex'), parts },
  }) + '\n');
  objects.set(`snapshots/${id}/manifest.json`, rootPath);
  return {
    openManifest: async ({ key }: { key: string }) => createReadStream(objects.get(key)!),
    storedBytes: parts.reduce((n, p) => n + p.bytes, 0),
  };
}

// Load DB fixtures only in the two integration suites. No inline index and
// no direct publish: both manifests go through the worker's spool and hydrator.
export async function hydrateSeedPair(format: 'rows' | 'delta', manifestFormat: 'single' | 'v4' = 'single') {
  const { db, runOutsideDbContext, withDbAccessContext } = await import('../../../db');
  const { hydrateSnapshotFileIndex } = await import('../../../services/backupSnapshotFileIndex');
  const { snapshotIndexEntries } = await import('../../../services/backupSnapshotIndexEntries');
  const { seedWriteTenant, insertSnapshotRow, orgContext, seedBackupJob } = await import('../backupWriteFixtures');

  const n = scaleSize('BASE', 2_000_000);
  const added = scaleSize('ADDED', Math.ceil(n / 20));
  const tenant = await seedWriteTenant({ jobStatus: 'completed' });
  const dir = await mkdtemp(join(tmpdir(), 'breeze-seed-'));
  const path = join(dir, 'manifest.json');

  const reports: { base?: object; successor?: object } = {};
  async function hydrate(entries: number, base?: SeedBase) {
    const id = 'snapshot-20261208T120000Z-' + randomBytes(12).toString('hex');
    const jobId = base
      ? await seedBackupJob(tenant.orgId, tenant.configId, tenant.deviceId, 'completed')
      : tenant.jobId;
    const snapshotDbId = await insertSnapshotRow({ ...tenant, jobId }, id);
    // Keep generation out of the wall time, as in backup-hydration-rss.ts.
    const segmented = manifestFormat === 'v4' ? await segmentedSeed(dir, id, entries, base) : null;
    if (!segmented) await pipeline(seedManifest(id, entries, base), createWriteStream(path));
    // One append-only file. Its final byte count is the peak.
    const writers: ReturnType<typeof createWriteStream>[] = [];
    const start = performance.now();
    const outcome = await runOutsideDbContext(() => hydrateSnapshotFileIndex(snapshotDbId, {
      includeUnreferenced: true,
      deps: {
        openManifest: segmented?.openManifest ?? (async () => createReadStream(path)),
        openSpoolWriter: (file) => {
          const writer = createWriteStream(file, { flags: 'wx', mode: 0o600 });
          writers.push(writer);
          return writer;
        },
      },
    }));
    const wallMs = performance.now() - start;
    const limitMs = (base ? 5 : 30) * 60_000;
    const report = {
      manifestFormat, peakSpoolBytes: writers[0]?.bytesWritten, storedBytes: segmented?.storedBytes,
      format, entries, added: base ? added : 0, wallMs, limitMs, overLimit: wallMs > limitMs, outcome,
    };
    process.stdout.write(`ACCEPTANCE ${JSON.stringify(report)}\n`);
    reports[base ? 'successor' : 'base'] = report;
    writeSeedScale(segmented ? `hydrate.${format}.v4` : `hydrate.${format}`, reports);
    expect(writers).toHaveLength(1);
    if (segmented) expect(report.peakSpoolBytes).toBe(segmented.storedBytes);
    if (outcome.status !== 'complete') throw new Error(JSON.stringify(outcome));
    expect(outcome.entryCount).toBe(entries);
    expect(outcome.externalCount).toBe(contentCount(base?.entries ?? 0));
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
    if (n >= 2_000_000) expect(base.wallMs).toBeLessThanOrEqual(base.limitMs);
    if (added >= 100_000) expect(successor.wallMs).toBeLessThanOrEqual(successor.limitMs);
    return { base, successor };
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}
