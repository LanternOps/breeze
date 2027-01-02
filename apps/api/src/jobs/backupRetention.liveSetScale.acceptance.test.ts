// #13549 W00b. For a small run set BREEZE_BACKUP_ACCEPTANCE=1, BREEZE_BACKUP_SEED_SCALE=1,
// BREEZE_BACKUP_SEED_BASE=2000 and BREEZE_BACKUP_SEED_LARGE=5000.
import { v4Fixture } from '../services/backupManifestSource.testFixture';
import { Readable } from 'node:stream';
import v8 from 'node:v8';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';
import { reportSeedScale, seedFile, seedKey, seedManifest, scaleSize } from '../__tests__/integration/helpers/backupSeedScale';

const run = it.runIf(process.env.BREEZE_BACKUP_ACCEPTANCE === '1' && process.env.BREEZE_BACKUP_SEED_SCALE === '1');

run('models the W00 path and size distribution', () => {
  const files = Array.from({ length: 100 }, (_, i) => seedFile(i, 'base'));
  const paths = files.map(f => f.sourcePath);
  expect(new Set(paths).size).toBe(100);
  expect(paths.reduce((n, p) => n + p.length, 0)).toBe(11000);
  expect(paths.map(p => p.length).sort((a, b) => a - b)[98]).toBe(260);
  expect(paths.filter(p => Buffer.byteLength(p) !== p.length)).toHaveLength(2);
  expect(Math.max(...files.map(f => (f.originalPath ?? f.sourcePath).split(/[\\/]/).length - (f.owner ? 3 : 2)))).toBe(12);
  expect(files.filter(f => f.kind === 'dir')).toHaveLength(4);
  expect(files.filter(f => f.kind === 'symlink')).toHaveLength(1);
  expect(files.filter(f => f.kind).every(f => !f.backupPath && !f.size && !f.checksum)).toBe(true);
  const content = Array.from({ length: 2000 }, (_, i) => seedFile(i, 'base')).filter(f => !f.kind);
  expect(content.filter(f => f.size < 65536)).toHaveLength(1330);
  expect(content.filter(f => f.size > 16 * 1024 ** 2)).toHaveLength(95);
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
  db: { select, selectDistinct: select, execute: async () => [], delete: () => ({ where: () => ({ returning: async () => [] }) }) },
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

const fullScale = 5_000_000;
let bytesPerEntry: number | undefined;

run('streams a seed checkpoint through the manifest scanner', async () => {
  const { MANIFEST_STREAM_MAX_BYTES } = await import('../services/backupSnapshotStorage');
  const { createManifestScanner } = await import('../services/backupManifestScanner');
  const expected = scaleSize('LARGE', fullScale);
  const base = { id: predecessor, entries: expected - Math.ceil(expected / 20) };
  const scanner = createManifestScanner({
    onEntry(entry, index) {
      if (index === base.entries - 1 || index === expected - 1) {
        expect(entry).toEqual(seedFile(index, index < base.entries ? predecessor : promoted));
      }
    },
  }, { fields: ['coverageKind'] });
  const { openManifestSource } = await import('../services/backupManifestSource');
  const cap = MANIFEST_STREAM_MAX_BYTES;
  const limit = cap * 0.75;
  const generate = () => seedManifest(promoted, expected, base);
  let bytes = 0;
  for (const chunk of generate()) bytes += chunk.length;
  const fixture = bytes > limit ? v4Fixture(promoted, generate(), expected) : null;
  const source = await openManifestSource({
    async open(key, maxBytes) {
      if (!fixture) return Readable.from(generate());
      const data = key === `snapshots/${promoted}/manifest.json` ? fixture.root : fixture.segments.get(key)!;
      expect(data.length).toBeLessThanOrEqual(Math.min(maxBytes, 33 << 20));
      return Readable.from([data]);
    },
  }, promoted);
  let parseMs = 0;
  for await (const chunk of source.stream) {
    const start = performance.now();
    await scanner.write(chunk);
    parseMs += performance.now() - start;
  }
  const result = scanner.finish();
  source.verifyEntries(result.entries);
  bytesPerEntry = bytes / expected;
  reportSeedScale('manifest', {
    entries: result.entries, bytes, bytesPerEntry, parseMs, cap, withinCap: bytes <= cap, limit, needsW08ab: bytes > limit,
  });
  expect(result).toMatchObject({ entries: expected, id: promoted, fields: { coverageKind: 'seed_checkpoint' } });
  expect(bytes).toBeGreaterThan(0);
  expect(source.format).toBe(bytes > limit ? 'v4' : 'single');
}, 3_600_000);

for (const size of ['BASE', 'LARGE'] as const) {
  run(`measures GC live bytes at ${size} during a checkpoint hand-off`, async () => {
    const { __testing, sweepUnreferencedBackupObjects, normalizeStorageIdentity, BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES } =
      await import('./backupRetention');
    const { MANIFEST_STREAM_MAX_BYTES, backupSnapshotManifestKey } = await import('../services/backupSnapshotStorage');
    const scanner = await import('../services/backupManifestScanner');
    const keys = scaleSize(size, size === 'BASE' ? 2_000_000 : fullScale);
    const base = { id: predecessor, entries: keys - Math.ceil(keys / 20) };
    const destination = { id: 'cfg-1', provider: 's3', providerConfig: { bucket: 'backups', region: 'us-east-1' } };
    const storageIdentity = normalizeStorageIdentity(destination.provider, destination.providerConfig);
    function resetSweep() {
      rows.length = 0;
      rows.push([], [destination], [{ storageIdentity, count: 1 }], [], [], [],
        [{ snapshotId: predecessor }, { snapshotId: promoted }], [], [], []);
      remove.mockClear();
    }
    const orphan = `snapshots/${promoted}/files/orphan.dat`;
    const successor = size === 'LARGE' ? v4Fixture(promoted, seedManifest(promoted, keys, base, true), keys) : null;
    const objects = [
      ...(successor?.segments.keys() ?? []),
      ...[predecessor, promoted].map(backupSnapshotManifestKey),
      ...Array.from(new Set([0, Math.floor(keys / 2), keys - 1]), i =>
        seedKey(i, i < base.entries ? predecessor : promoted)),
      orphan,
    ];
    listing.mockImplementation(async function* ({ prefix }) {
      yield objects.filter(key => key.startsWith(prefix + '/')).map(key => ({ key, lastModified: new Date(0) }));
    });
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const heap = () => { gc(); return process.memoryUsage().heapUsed; };
    const opened: string[] = [];
    const samples: number[] = [];
    let measuring = false;
    let baseline = 0;
    openStream.mockImplementation(async ({ key, maxBytes }) => {
      const id = key.split('/')[1]!;
      if (measuring && !opened.length) baseline = heap();
      if (successor && id === promoted) {
        const isRoot = key === backupSnapshotManifestKey(promoted);
        const data = isRoot ? successor.root : successor.segments.get(key)!;
        if (measuring && isRoot) opened.push(id);
        expect(data.length).toBeLessThanOrEqual(Math.min(maxBytes, 33 << 20));
        return Readable.from([data]);
      }
      if (measuring) opened.push(id);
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
    // After each manifest the real mark still holds its live set when it checks
    // for the optional system-state object. No listing or fixture grows with n.
    fetchText.mockImplementation(async () => {
      if (measuring) samples.push(heap() - baseline);
      throw Object.assign(new Error('not found'), { name: 'NoSuchKey' });
    });
    const defaultBudget = BACKUP_GC_LIVE_SET_DEFAULT_MAX_BYTES;
    vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', undefined);
    vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', undefined);
    try {
      resetSweep();
      const defaults = await sweepUnreferencedBackupObjects();
      const defaultOutcome = defaults.blockedIdentities ? 'blocked' : 'swept';
      expect(remove.mock.calls.map(([input]) => input.keys)).toEqual(defaults.blockedIdentities ? [] : [[orphan]]);

      resetSweep();
      measuring = true;
      vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', String(Number.MAX_SAFE_INTEGER));
      const scan = vi.spyOn(scanner, 'scanManifest');
      const result = await sweepUnreferencedBackupObjects();
      const emitted = await Promise.all(scan.mock.results.map(async r => (await r.value).entries));
      expect(result.blockedIdentities).toBe(0);
      expect(opened).toEqual([predecessor, promoted]);
      expect(emitted).toEqual([base.entries, keys]);
      expect(samples).toHaveLength(2);
      expect(remove.mock.calls.map(([input]) => input.keys)).toEqual([[orphan]]);
      // The predecessor is wholly carried forward. Each snapshot also marks manifest.json and layout.json.
      const { size: liveSetSize, chargedBytes, peakChargedBytes } = __testing.lastMarkStats!;
      const shared = Math.floor(keys * 19 / 20);
      expect(liveSetSize).toBe(base.entries + keys - shared + 4 + (successor?.segments.size ?? 0));

      // GC streams only keys. Estimate full wire bytes from the scanner run,
      // or a bounded sample of the same full fixture when run alone with -t.
      if (bytesPerEntry === undefined) {
        const n = Math.min(keys, 5000);
        let bytes = 0;
        for (const chunk of seedManifest(promoted, n, { id: predecessor, entries: Math.floor(n * 0.95) })) {
          bytes += chunk.length;
        }
        bytesPerEntry = bytes / n;
      }
      const fullManifestBytesEstimate = Math.round(bytesPerEntry * keys);
      const limit = 307 * 1024 ** 2;
      const needsW08c = peakChargedBytes > limit || defaultOutcome === 'blocked';
      reportSeedScale(`gc.${size.toLowerCase()}`, {
        keys, shared, emitted, liveSetSize, predecessorBytes: samples[0], liveBytes: samples[1],
        chargedBytes, peakChargedBytes, defaultBudget, defaultOutcome, blockedIdentities: defaults.blockedIdentities,
        limit, needsW08c, keysOnly: true, fullManifestBytesEstimate,
        fullManifestExceedsCap: fullManifestBytesEstimate > MANIFEST_STREAM_MAX_BYTES,
      });
      expect(defaults.blockedIdentities).toBe(0);
      expect(chargedBytes).toBe(16 * liveSetSize);
      expect(peakChargedBytes).toBeLessThanOrEqual(limit);
      expect(samples[1]).toBeLessThanOrEqual(384 * 1024 ** 2);
      expect(needsW08c).toBe(false);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 3_600_000);
}
