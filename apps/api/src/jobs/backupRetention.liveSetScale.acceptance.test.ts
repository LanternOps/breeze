// #13549 W00b. For a small run set BREEZE_BACKUP_ACCEPTANCE=1,
// BREEZE_BACKUP_SEED_BASE=2000 and BREEZE_BACKUP_SEED_LARGE=5000.
import { Readable } from 'node:stream';
import v8 from 'node:v8';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';
import { seedFile, seedManifest, scaleSize } from '../__tests__/integration/helpers/backupSeedScale';

const run = it.runIf(process.env.BREEZE_BACKUP_ACCEPTANCE === '1');

run('models the W00 path and size distribution', () => {
  const files = Array.from({ length: 100 }, (_, i) => seedFile(i, 'base'));
  const paths = files.map(f => f.sourcePath);
  expect(new Set(paths).size).toBe(100);
  expect(paths.reduce((n, p) => n + p.length, 0)).toBe(11000);
  expect(paths.map(p => p.length).sort((a, b) => a - b)[98]).toBe(260);
  expect(paths.filter(p => Buffer.byteLength(p) !== p.length)).toHaveLength(2);
  expect(Math.max(...paths.map(p => p.split('\\').length - 2))).toBe(12);
  expect(files.filter(f => f.size < 65536)).toHaveLength(70);
  expect(files.filter(f => f.size > 16 * 1024 ** 2)).toHaveLength(5);
});

const predecessor = 'snapshot-20261208T120000Z-000000000000000000000001';
const promoted = 'snapshot-20261208T130000Z-000000000000000000000002';
const rows: unknown[][] = [];
function select() {
  const result = Promise.resolve(rows.shift() ?? []);
  const query = {
    from: () => query, where: () => query, leftJoin: () => query, innerJoin: () => query,
    groupBy: () => query, orderBy: () => query, limit: () => query, then: result.then.bind(result),
  };
  return query;
}

vi.mock('../db', () => ({
  db: { select, selectDistinct: select, delete: () => ({ where: () => ({ returning: async () => [] }) }) },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  assertOutsideHeldDbContext: () => {},
}));
vi.mock('../services/redis', () => ({ isRedisAvailable: () => false, getRedis: () => null }));
vi.mock('../services/backupSnapshotIdReservations', () => ({
  loadReservationGcState: async () => ({ protectedIds: new Set(), reclaimable: [] }),
  reclaimAbandonedReservations: async () => 0,
  tombstoneRetiredReservations: async () => 0,
}));
vi.mock('../services/backupKeyRoots', async original => ({
  ...await original<typeof import('../services/backupKeyRoots')>(),
  listIdentityKeyRoots: async () => ({
    roots: [{ layout: 'legacy_flat', prefix: null }], invalid: [],
    rootIdsBySnapshotId: new Map(), orgIdsByRootId: new Map(),
  }),
}));
vi.mock('../services/backupErasureFence', () => ({
  loadBackupErasureFences: async () => ({ snapshotSubjects: new Map(), snapshotRoots: new Map(), objectKeys: new Set() }),
  fencedIdsForeignTo: () => new Set(),
  loadOrgLiveSnapshotIds: async () => new Set(),
}));

const openStream = vi.fn<(input: { key: string; maxBytes: number }) => Promise<Readable>>();
const fetchText = vi.fn<() => Promise<string>>();
const listing = vi.fn<(input: { prefix: string }) => AsyncIterable<unknown[]>>();
const remove = vi.fn(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));
vi.mock('../services/backupSnapshotStorage', async original => ({
  ...await original<typeof import('../services/backupSnapshotStorage')>(),
  openBackupObjectStream: openStream,
  fetchBackupObjectText: fetchText,
  iterateBackupObjectsUnderPrefix: listing,
  deleteBackupObjectKeys: remove,
}));

run('streams a seed checkpoint through the manifest scanner', async () => {
  const { MANIFEST_STREAM_MAX_BYTES } = await import('../services/backupSnapshotStorage');
  const { createManifestScanner } = await import('../services/backupManifestScanner');
  const expected = scaleSize('LARGE', 5_000_000);
  const base = { id: predecessor, entries: expected - Math.ceil(expected / 20) };
  const scanner = createManifestScanner({
    onEntry(entry, index) {
      if (index === base.entries - 1 || index === expected - 1) {
        expect(entry).toEqual(seedFile(index, index < base.entries ? predecessor : promoted));
      }
    },
  }, { fields: ['coverageKind'] });
  let bytes = 0;
  let parseMs = 0;
  // Count the entire wire size even past the storage cap. Time only parsing.
  for (const chunk of seedManifest(promoted, expected, base)) {
    bytes += chunk.length;
    const start = performance.now();
    await scanner.write(chunk);
    parseMs += performance.now() - start;
  }
  const result = scanner.finish();
  const cap = MANIFEST_STREAM_MAX_BYTES;
  const limit = cap * 0.75;
  process.stdout.write(`ACCEPTANCE ${JSON.stringify({
    entries: result.entries, bytes, parseMs, cap, withinCap: bytes <= cap, limit, needsW08ab: bytes > limit,
  })}\n`);
  expect(result).toMatchObject({ entries: expected, id: promoted, fields: { coverageKind: 'seed_checkpoint' } });
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThanOrEqual(limit);
}, 3_600_000);

for (const size of ['BASE', 'LARGE'] as const) {
  run(`measures GC live bytes at ${size} during a checkpoint hand-off`, async () => {
    const { sweepUnreferencedBackupObjects, normalizeStorageIdentity, BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES } =
      await import('./backupRetention');
    const keys = scaleSize(size, size === 'BASE' ? 2_000_000 : 5_000_000);
    const base = { id: predecessor, entries: keys - Math.ceil(keys / 20) };
    const destination = { id: 'cfg-1', provider: 's3', providerConfig: { bucket: 'backups', region: 'us-east-1' } };
    const storageIdentity = normalizeStorageIdentity(destination.provider, destination.providerConfig);
    // Same run and identity reads as backupRetention.test.ts.
    rows.length = 0;
    rows.push([], [destination], [{ storageIdentity, count: 1 }], [], [], [],
      [{ snapshotId: predecessor }, { snapshotId: promoted }], [], [], []);
    const orphan = `snapshots/${promoted}/files/orphan.dat`;
    const objects = [
      ...[predecessor, promoted].map(id => `snapshots/${id}/manifest.json`),
      ...(base.entries ? [seedFile(0, predecessor).backupPath] : []),
      seedFile(keys - 1, promoted).backupPath, orphan,
    ];
    listing.mockImplementation(async function* ({ prefix }) {
      yield objects.filter(key => key.startsWith(prefix + '/')).map(key => ({ key, lastModified: new Date(0) }));
    });
    remove.mockClear();
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const heap = () => { gc(); return process.memoryUsage().heapUsed; };
    const opened: string[] = [];
    const samples: number[] = [];
    let baseline = 0;
    openStream.mockImplementation(async ({ key, maxBytes }) => {
      const id = key.split('/')[1]!;
      if (!opened.length) baseline = heap();
      opened.push(id);
      const n = id === predecessor ? base.entries : keys;
      return Readable.from((function* () {
        let bytes = 0;
        for (const chunk of seedManifest(id, n, id === predecessor ? undefined : base, true)) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw new Error('GC fixture exceeds stream cap');
          yield chunk;
        }
      })());
    });
    // After each manifest the real mark still holds its Set when it checks
    // for the optional system-state object. No listing or fixture grows with n.
    fetchText.mockImplementation(async () => {
      samples.push(heap() - baseline);
      throw Object.assign(new Error('not found'), { name: 'NoSuchKey' });
    });
    vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', String(Number.MAX_SAFE_INTEGER));
    try {
      const result = await sweepUnreferencedBackupObjects();
      expect(result.blockedIdentities).toBe(0);
      expect(opened).toEqual([predecessor, promoted]);
      expect(samples).toHaveLength(2);
      expect(remove.mock.calls.map(([input]) => input.keys)).toEqual([[orphan]]);
      const liveBytes = samples[1]!;
      const limit = 307 * 1024 ** 2;
      process.stdout.write(`ACCEPTANCE ${JSON.stringify({
        keys, shared: base.entries, predecessorBytes: samples[0], liveBytes,
        defaultBudget: BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES, limit, needsW08c: liveBytes > limit,
      })}\n`);
      if (keys === 5_000_000) {
        expect(liveBytes).toBeGreaterThan(0);
        expect(liveBytes).toBeLessThanOrEqual(limit);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 3_600_000);
}
