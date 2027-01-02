import { v4Fixture } from '../services/backupManifestSource.testFixture';
import { Readable } from 'node:stream';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as live from './backupGcLiveSet';

let batchSize: number | undefined;
vi.mock('./backupGcLiveSet', async original => {
  const actual = await original<typeof import('./backupGcLiveSet')>();
  return {
    ...actual,
    HashedLiveKeySet: class extends actual.HashedLiveKeySet {
      constructor(maxBytes: number, hash: live.GcRunHasher) {
        super(maxBytes, hash, batchSize);
      }
    },
  };
});

const rows: unknown[][] = [];
const retiredSweptIds: string[] = [];
const dialect = new PgDialect();
function select() {
  const result = Promise.resolve(rows.shift() ?? []);
  const query = {
    from: () => query, where: () => query, leftJoin: () => query, innerJoin: () => query,
    groupBy: () => query, orderBy: () => query, limit: () => query, then: result.then.bind(result),
  };
  return query;
}

// Capture the actual retirement IDs confirmed by the write-back, not just its count.
function update() {
  return { set: () => ({
    where(condition: Parameters<PgDialect['sqlToQuery']>[0]) {
      retiredSweptIds.push(String(dialect.sqlToQuery(condition).params[0]));
      return { returning: async () => [] };
    },
  }) };
}

vi.mock('../db', () => ({
  // execute: the record and shared storage checks; no other organization is here.
  db: { update, select, selectDistinct: select, execute: async () => [], delete: () => ({ where: () => ({ returning: async () => [] }) }) },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  assertOutsideHeldDbContext: () => {},
}));
vi.mock('../services/redis', () => ({ isRedisAvailable: () => false }));
vi.mock('../services/sentry', () => ({ captureException: () => {} }));
vi.mock('../services/backupSnapshotIdReservations', () => ({
  loadReservationGcState: async () => ({ protectedIds: new Set(), reclaimable: givenUp.map(snapshotId => ({ snapshotId, storageIdentity: 'any', root: null })) }),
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

const givenUp: string[] = [];
const fenced = new Map<string, string>();
vi.mock('../services/backupErasureFence', () => ({
  loadBackupErasureFences: async (ids: Iterable<string>) => {
    const matches = [...ids].filter(id => fenced.has(id));
    return {
      snapshotSubjects: new Map(matches.map(id => [id, new Set(['other'])])),
      snapshotRoots: new Map(matches.map(id => [id, [{ keyLayout: null, keyPrefix: null }]])),
      objectKeys: new Set(),
    };
  },
  fencedIdsForeignTo: (subjects: Map<string, Set<string>>) => new Set(subjects.keys()),
  loadFenceRefs: async () => new Map([...fenced].map(([id, key]) => [id, { state: 'resolved', referencedKeys: [key] }])),
  loadOrgLiveSnapshotIds: async () => new Set(),
}));

type Listing = { key: string; lastModified: Date }[];
const open = vi.fn<(input: { key: string }) => Promise<Readable>>();
const list = vi.fn<(input: { prefix: string; providerConfig: { bucket: string } }) => AsyncIterable<Listing>>();
const remove = vi.fn<(input: { keys: string[] }) => Promise<{ deletedKeys: string[]; failedKeys: { key: string; error: string }[] }>>();
vi.mock('../services/backupSnapshotStorage', async original => ({
  ...await original<typeof import('../services/backupSnapshotStorage')>(),
  openBackupObjectStream: open,
  fetchBackupObjectText: async () => { throw Object.assign(new Error('missing'), { name: 'NoSuchKey' }); },
  iterateBackupObjectsUnderPrefix: list,
  deleteBackupObjectKeys: remove,
}));
const { sweepUnreferencedBackupObjects, normalizeStorageIdentity } = await import('./backupRetention');

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function fixture(seed: number, identities = 3, groups = 40) {
  const next = random(seed);
  const protectedKeys = new Set<string>();
  const manifests = new Map<string, string | Buffer>();
  const listings = new Map<string, Listing>();
  const state: unknown[][] = [];
  const now = Date.now();
  fenced.clear();
  givenUp.length = 0;
  const configs = Array.from({ length: identities }, (_, index) => {
    const bucket = 'bucket-' + index;
    const objects: Listing = [];
    listings.set(bucket, objects);
    const roots: { snapshotId: string }[] = [];
    const retired = [{ id: 'gone-' + index, snapshotId: bucket + '-gone' }];
    const add = (key: string, young = false) => {
      objects.push({ key, lastModified: new Date((young ? now - 1000 : 0) + Math.floor(next() * 1000)) });
    };
    for (let i = 0; i < groups; i++) {
      const id = bucket + '-' + i;
      const kind = i % 8;
      const base = 'snapshots/' + id + '/';
      const manifest = base + 'manifest.json';
      const layout = base + 'layout.json';
      const own = base + 'files/文"\\é-' + Math.floor(next() * 10000);
      const shared = 'snapshots/' + bucket + '-' + (i - kind + 1) + '/files/shared';
      const external = shared + '-fence';
      if (kind === 0 || kind === 7) roots.push({ snapshotId: id });
      if (kind === 1) {
        retired.push({ snapshotId: id, id: 'ret-' + id });
        add(shared);
        add(external);
      }
      if (kind === 6) {
        fenced.set(id, external);
        protectedKeys.add(external);
      }
      if (kind === 4 || kind === 5) {
        // Old and fresh manifest-less prefixes.
        add(own, kind === 5);
        continue;
      }
      // Without a record: 2 (young) and every other 3 (old) are kept whole, the rest of 3 were given up.
      const kept = kind === 2 || i % 16 === 11;
      if (kind === 3 && !kept) givenUp.push(id);
      add(manifest, kind === 2);
      add(layout);
      add(own);
      add(base + 'files/garbage');
      add(base + 'files/recent', true);
      const refs = kind === 6 ? [own, external] : [own, shared, own];
      manifests.set(manifest, JSON.stringify({ id, files: refs.map(backupPath => ({ backupPath })) }));
      if (index === 0 && i === 0) {
        const v4 = v4Fixture(id, Buffer.from(manifests.get(manifest)!), refs.length);
        manifests.set(manifest, v4.root);
        for (const [key, segment] of v4.segments) {
          manifests.set(key, segment);
          protectedKeys.add(key);
          add(key);
        }
      }
      if (kept || [0, 6, 7].includes(kind)) {
        for (const key of [manifest, layout, ...refs]) protectedKeys.add(key);
      }
      if (kept) protectedKeys.add(base + 'files/garbage');
    }
    // The last three: what is over among the ids without a record (no retirement elsewhere, issued until now, no live row).
    state.push(roots, [], retired, [], [], givenUp.filter(id => id.startsWith(bucket + '-')).map(snapshotId => ({ snapshotId, until: new Date(now) })), []);
    return { id: 'cfg-' + index, orgId: 'org-' + index, provider: 's3', providerConfig: { bucket, region: 'us-east-1' } };
  });
  const usage = configs.map(c => ({ storageIdentity: normalizeStorageIdentity(c.provider, c.providerConfig), count: 1 }));
  return { queries: [[], configs, usage, [], [], [], ...state], protectedKeys, manifests, listings };
}

beforeEach(() => {
  for (const level of ['error', 'warn', 'debug', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  batchSize = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type Fault = 'open' | 'stream' | 'relist' | 'delete';
async function run(data: ReturnType<typeof fixture>, mode: 'exact' | 'hashed' | undefined, cap = 0, faultSeed?: number) {
  const next = random(faultSeed ?? 0);
  const injected = new Set<Fault>();
  function fail(kind: Fault) {
    if (faultSeed === undefined || next() > 0.12) return false;
    injected.add(kind);
    return true;
  }
  vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode);
  vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', String(cap));
  retiredSweptIds.length = rows.length = 0;
  rows.push(...data.queries);
  open.mockClear().mockImplementation(async ({ key }) => {
    if (fail('open')) throw new Error('open failed');
    const json = data.manifests.get(key)!;
    if (!fail('stream')) return Readable.from([Buffer.from(json)]);
    return Readable.from((async function* () {
      yield Buffer.from(json.slice(0, json.lastIndexOf(',') + 1));
      throw new Error('connection reset');
    })());
  });
  list.mockClear().mockImplementation(async function* ({ prefix, providerConfig }) {
    const objects = data.listings.get(providerConfig.bucket)!;
    const matches = objects.filter(o => o.key.startsWith(prefix + '/'));
    yield matches.slice(0, 2);
    if (prefix !== 'snapshots' && fail('relist')) throw new Error('re-list failed');
    yield matches.slice(2);
  });
  remove.mockClear().mockImplementation(async ({ keys }) => {
    const deletedKeys = keys.filter(() => !fail('delete'));
    const failedKeys = keys.filter(key => !deletedKeys.includes(key)).map(key => ({ key, error: 'failed' }));
    return { deletedKeys, failedKeys };
  });
  const counters = await sweepUnreferencedBackupObjects();
  const attempts = remove.mock.calls.flatMap(([input]) => input.keys);
  expect(attempts.filter(key => data.protectedKeys.has(key)), 'seed ' + faultSeed).toEqual([]);
  return { attempts, retiredSweptIds: [...retiredSweptIds], counters, injected };
}

it('matches exact decisions in listing order across three identities through a binding cap', async () => {
  const data = fixture(14087);
  const all = await run(data, 'exact');
  expect(all.retiredSweptIds).toEqual(['gone-0', 'gone-1', 'gone-2']);
  expect(all.counters.blockedIdentities).toBe(0);
  expect(all.counters.orphansSwept).toBe(9);
  expect(all.counters.unrecordedKept).toBe(21);
  expect(all.attempts.length).toBeGreaterThan(10);
  const cap = all.attempts.length - 2;
  const exact = await run(data, 'exact', cap);
  expect(exact.counters.deleted).toBe(cap);
  const hasher = vi.spyOn(live, 'createGcRunHasher');
  expect(await run(data, undefined, cap)).toEqual(exact);
  expect(hasher).toHaveBeenCalledOnce();
  expect(await run(data, 'hashed')).toEqual(all);
});

it('keeps only the colliding garbage, then reclaims it with a fresh salt', async () => {
  const data = fixture(870);
  const exact = await run(data, 'exact');
  const dead = 'snapshots/bucket-0-0/files/garbage';
  const marked = 'snapshots/bucket-0-0/manifest.json';
  expect(exact.attempts).toContain(dead);
  const hash = live.createGcRunHasher();
  const hasher = vi.spyOn(live, 'createGcRunHasher').mockReturnValueOnce(key => hash(key === dead ? marked : key));
  const collision = await run(data, 'hashed');
  expect(collision).toEqual({
    ...exact, attempts: exact.attempts.filter(key => key !== dead),
    counters: { ...exact.counters, deleted: exact.counters.deleted - 1 },
  });
  expect(await run(data, 'hashed')).toEqual(exact);
  expect(hasher).toHaveBeenCalledTimes(2);
});

it('never submits rooted keys for deletion across 500 seeded fault combinations in both modes', async () => {
  const next = random(14087);
  const exercised = new Set<Fault>();
  let attempts = 0;
  for (let i = 0; i < 500; i++) {
    const seed = Math.floor(next() * 2 ** 32);
    const data = fixture(seed, 1, 8);
    const exact = await run(data, 'exact', 0, seed);
    const hashed = await run(data, 'hashed', 0, seed);
    expect(hashed, 'seed ' + seed).toEqual(exact);
    for (const kind of hashed.injected) exercised.add(kind);
    attempts += hashed.attempts.length;
  }
  expect(attempts).toBeGreaterThan(0);
  expect(exercised).toEqual(new Set(['open', 'stream', 'relist', 'delete']));
}, 120_000);

it('matches the exact delete list through multiple full batches in one unit', async () => {
  const data = fixture(14087, 1);
  const exact = await run(data, 'exact');
  expect(exact.attempts.length).toBeGreaterThan(0);
  batchSize = 5;
  const seal = vi.spyOn(live.HashedLiveKeySet.prototype, 'seal');
  const hashed = await run(data, 'hashed');
  expect(seal.mock.calls.length).toBeGreaterThan(4);
  expect(hashed.attempts).toEqual(exact.attempts);
});

it('matches exact reclamation through a generated 95% checkpoint hand-off', async () => {
  const data = fixture(14070, 1, 0);
  const next = random(14070);
  const shared = Array.from({ length: 95 }, (_, i) => 'snapshots/C/files/' + i + '-' + Math.floor(next() * 10000));
  const exclusive = (id: string) => Array.from({ length: 5 }, (_, i) => 'snapshots/' + id + '/files/only-' + i);
  const retained = data.queries[6]!;
  const retired = data.queries[8]!;
  const listing = data.listings.get('bucket-0')!;
  const parts: string[] = [];
  for (const id of ['C', 'S']) {
    const coverageKind = 'seed_checkpoint';
    retained.push({ snapshotId: id, coverageKind });
    const files = [...shared, ...exclusive(id)].map(backupPath => ({ backupPath }));
    const root = 'snapshots/' + id + '/manifest.json';
    const v4 = v4Fixture(id, Buffer.from(JSON.stringify({ id, coverageKind, files })), files.length);
    data.manifests.set(root, v4.root);
    for (const [key, bytes] of v4.segments) data.manifests.set(key, bytes);
    if (id === 'C') parts.push(...v4.segments.keys());
    for (const key of [root, ...v4.segments.keys(), ...exclusive(id), ...(id === 'C' ? shared : [])]) {
      listing.push({ key, lastModified: new Date(0) });
      data.protectedKeys.add(key);
    }
  }
  async function sweep(expected: string[]) {
    for (const key of expected) data.protectedKeys.delete(key);
    const exact = await run(data, 'exact');
    expect(exact.counters.blockedIdentities).toBe(0);
    expect(exact.attempts).toEqual(expected);
    expect(await run(data, 'hashed')).toEqual(exact);
    data.listings.set('bucket-0', data.listings.get('bucket-0')!.filter(item => !expected.includes(item.key)));
  }
  await sweep([]);
  retained.shift();
  retired.push({ snapshotId: 'C', id: 'ret-C' });
  await sweep([...exclusive('C'), 'snapshots/C/manifest.json']);
  await sweep(parts);
});
