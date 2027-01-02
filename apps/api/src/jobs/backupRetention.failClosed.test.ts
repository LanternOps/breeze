import { v4Fixture } from '../services/backupManifestSource.testFixture';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Measure actual decoded work and advance the clock only after inflate starts.
let consumed = 0;
vi.mock('node:zlib', async original => {
  const zlib = await original<typeof import('node:zlib')>();
  return { ...zlib, crc32(chunk: Buffer, seed: number) {
    consumed += chunk.length;
    return zlib.crc32(chunk, seed);
  } };
});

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
  db: { update: () => ({ set: select }), select, selectDistinct: select, execute: async () => [], delete: () => ({ where: () => ({ returning: async () => [] }) }) },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  assertOutsideHeldDbContext: () => {},
}));
vi.mock('../services/redis', () => ({ isRedisAvailable: () => true, getRedis: () => ({ smembers: async () => skipped, sadd: vi.fn(), expire: vi.fn() }) }));
vi.mock('../services/backupSnapshotIdReservations', () => ({
  loadReservationGcState: async () => ({ protectedIds: new Set(), reclaimable: [] }),
  reclaimAbandonedReservations: async () => 0,
  tombstoneRetiredReservations: async () => 0,
}));
vi.mock('../services/backupKeyRoots', async original => ({
  ...await original<typeof import('../services/backupKeyRoots')>(),
  listIdentityKeyRoots: async () => ({
    roots: keyRoots, invalid,
    rootIdsBySnapshotId: origins, orgIdsByRootId: new Map(),
  }),
}));
vi.mock('../services/backupErasureFence', () => ({
  loadBackupErasureFences: async () => ({ snapshotSubjects: new Map(fenced.map(id => [id, new Set(['other'])])),
    snapshotRoots: new Map(fenced.map(id => [id, [{ keyLayout: null, keyPrefix: null }]])),
    objectKeys: new Set(fenceKeys.shift() ?? []) }),
  fencedIdsForeignTo: () => new Set(fenced),
  loadFenceRefs: async () => new Map(),
  recordFenceRefsUnreadable: async () => 1,
  recordFenceRefsResolved: resolved,
  loadOrgLiveSnapshotIds: async () => new Set(),
}));

const openStream = vi.fn<(input: { key: string; maxBytes: number }) => Promise<Readable>>();
const fetchText = vi.fn<() => Promise<string>>();
const listing = vi.fn<(input: { prefix: string }) => AsyncIterable<unknown[]>>();
const remove = vi.fn(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] as { key: string; error: string }[] }));
vi.mock('../services/backupSnapshotStorage', async original => ({
  ...await original<typeof import('../services/backupSnapshotStorage')>(),
  openBackupObjectStream: openStream,
  fetchBackupObjectText: fetchText,
  iterateBackupObjectsUnderPrefix: listing,
  deleteBackupObjectKeys: remove,
}));

const resolved = vi.fn();
const legacyRoot = { layout: 'legacy_flat', prefix: null } as const;
const prefixedRoot = { layout: 'prefixed_flat', prefix: 'p' } as const;
let keyRoots: Array<typeof legacyRoot | typeof prefixedRoot>;
const origins = new Map<string, Set<string>>();
const invalid: unknown[] = [];
const skipped: string[] = [];
const fenced: string[] = [];
const fenceKeys: string[][] = [];
const units = vi.fn();
vi.mock('../services/backupMetrics', () => ({ recordBackupGcUnit: units }));
const sentry = vi.fn();
vi.mock('../services/sentry', () => ({ captureException: sentry }));
const { __backupGcTestHooks, sweepUnreferencedBackupObjects, normalizeStorageIdentity } = await import('./backupRetention');
const { BackupObjectTooLargeError } = await import('../services/backupSnapshotStorage');
const destination = { id: 'cfg', provider: 's3', providerConfig: { bucket: 'backups', region: 'us-east-1' } };
const storageIdentity = normalizeStorageIdentity(destination.provider, destination.providerConfig);
const manifest = (id: string) => 'snapshots/' + id + '/manifest.json';
const root = manifest('R');
const dead = 'snapshots/R/files/dead';
const loose = 'snapshots/A/files/loose';
const item = (key: string, lastModified: Date | null = new Date(0)) => ({ key, lastModified });
const body = (...keys: string[]) => JSON.stringify({ files: keys.map(backupPath => ({ backupPath })) });
let objects: ReturnType<typeof item>[];
let relisted: typeof objects | undefined;
const documents = new Map<string, string>();
const retired = [{ id: 'ret', snapshotId: 'R' }];

describe.each(['exact', 'hashed'])('GC keeps uncertain objects (%s)', mode => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode);
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', '0');
    for (const level of ['error', 'warn', 'debug', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    rows.length = invalid.length = skipped.length = fenced.length = fenceKeys.length = 0;
    keyRoots = [legacyRoot];
    origins.clear();
    documents.clear();
    documents.set(root, body());
    objects = [item(root), item(dead)];
    relisted = undefined;
    openStream.mockImplementation(async ({ key }) => {
      if (!documents.has(key)) throw new Error('open failed');
      return Readable.from([Buffer.from(documents.get(key)!)]);
    });
    fetchText.mockImplementation(async () => { throw Object.assign(new Error('missing'), { name: 'NoSuchKey' }); });
    listing.mockImplementation(async function* ({ prefix }) {
      yield (prefix === 'snapshots' ? objects : relisted ?? objects).filter(o => o.key.startsWith(prefix + '/'));
    });
  });
  afterEach(() => { delete __backupGcTestHooks.beforeIdentityState; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  async function check(keys: string[], {
    blocked = 0, skip = blocked, roots = ['R'], retirements = [],
    legacy = false, unattributed = false, unresolved = false,
  }: {
    blocked?: number; skip?: number; roots?: string[]; retirements?: typeof retired;
    legacy?: boolean; unattributed?: boolean; unresolved?: boolean;
  } = {}) {
    rows.push(unattributed ? [{ id: 'bad' }] : [], [destination], [{ storageIdentity, count: 1 }], [], [], [],
      roots.map(snapshotId => ({ snapshotId })), unresolved ? [{ id: 'row', snapshotId: 'missing' }] : [],
      retirements, legacy ? [{ deviceId: 'dev', backupVersion: '0.109.0' }] : []);
    const result = await sweepUnreferencedBackupObjects();
    expect(remove.mock.calls.flatMap(([input]) => input.keys)).toEqual(keys);
    expect(result).toMatchObject({ blockedIdentities: blocked, skippedIdentities: skip });
    return result;
  }


  it.each([false, true])('manifest characterization v4=%s', async segmented => {
    const logical = Buffer.from(body(loose) + '\n');
    const fixture = v4Fixture('R', logical, 1);
    const bytes = segmented ? fixture.root : logical;
    const seen: Buffer[] = [];
    openStream.mockImplementation(async ({ key }) => Readable.from((function* () {
      const data = key === root ? bytes : fixture.segments.get(key)!;
      seen.push(data);
      yield data;
    })()));
    await check([dead]);
    expect(seen).toEqual(segmented ? [bytes, ...fixture.segments.values()] : [bytes]);
    expect(openStream).toHaveBeenCalledWith(expect.objectContaining({ key: root, maxBytes: 2 ** 31 }));
  });

  const large = Buffer.from(' '.repeat(2 << 20) + body(loose));
  const segmented = v4Fixture('R', large, 1);
  function serveLarge() {
    consumed = 0;
    objects = [item(root), item(dead), ...Array.from(segmented.segments.keys(), key => item(key))];
    openStream.mockImplementation(async ({ key }) => Readable.from([
      key === root ? segmented.root : key === manifest('B') ? Buffer.from(body()) : segmented.segments.get(key)!,
    ]));
  }

  it.each([
    ['manifest_bytes', 'BACKUP_MANIFEST_MAX_DECODED_BYTES'],
    ['manifest_time', 'BACKUP_MANIFEST_TIME_BUDGET_MS'],
  ])('stops v4 mid-part on %s and sweeps the next org sharing storage', async (reason, knob) => {
    serveLarge();
    const budget = 64 << 10;
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start + (consumed >= budget ? 100 : 0));
    vi.stubEnv(knob, String(reason === 'manifest_bytes' ? budget : 100));
    const other = 'snapshots/B/files/unused';
    objects.push(item(manifest('B')), item(other));
    const owners = ['R', 'B'].map(snapshotId => ({ snapshotId, orgId: snapshotId, storageIdentity }));
    rows.push([], owners.map(({ orgId }) => ({ ...destination, orgId, id: orgId })),
      [{ storageIdentity, count: 2 }], owners, [], []);
    for (const owner of owners) rows.push([owner], [], [], []);
    const result = await sweepUnreferencedBackupObjects({ deadlineMs: start + 1000 });
    expect(consumed).toBeGreaterThanOrEqual(budget);
    expect(consumed).toBeLessThanOrEqual(budget + (64 << 10));
    expect(remove.mock.calls.flatMap(([input]) => input.keys)).toEqual([other]);
    expect(result).toMatchObject({ deferredIdentities: 1, blockedIdentities: 0 });
    expect(units.mock.calls).toEqual([['deferred', reason], ['swept', 'none']]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(knob));
  });

  it.each([true, false])('replays prefixed marks after a deadline before legacy GC (crossing=%s)', async crossing => {
    keyRoots = [legacyRoot, prefixedRoot];
    origins.set('P', new Set(['prefixed:p']));
    origins.set('R', new Set(['legacy']));
    const logical = Buffer.from(' '.repeat(128 << 10) + (crossing ? body(dead) : body()));
    const fixture = v4Fixture('P', logical, crossing ? 1 : 0);
    const data = new Map([[manifest('P'), fixture.root], ...fixture.segments] as const);
    objects.push(...Array.from(data.keys(), key => item('p/' + key)));
    openStream.mockImplementation(async ({ key }) => Readable.from([
      key === root ? Buffer.from(body()) : data.get(key.slice('p/'.length))!,
    ]));
    const owners = ['P', 'R'].map(snapshotId => ({ snapshotId, orgId: snapshotId, storageIdentity }));
    const destinations = owners.map(({ orgId }) => ({
      ...destination, orgId, id: orgId,
      providerConfig: { ...destination.providerConfig, prefix: orgId === 'P' ? 'p' : '' },
    }));
    __backupGcTestHooks.beforeIdentityState = async ({ orgId }) => {
      rows.push(orgId === 'P' ? [{ snapshotId: 'P' }] : [], [], orgId === 'R' ? retired : [], []);
    };
    function run(resumeCursor?: string) {
      rows.push([], destinations, [{ storageIdentity, count: 2 }], [owners[0]], [owners[1]], []);
      return sweepUnreferencedBackupObjects({ deadlineMs: resumeCursor ? undefined : start + 100, resumeCursor });
    }
    consumed = 0;
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start + (consumed >= 65536 ? 100 : 0));
    const first = await run();
    expect(units.mock.calls).toEqual([['deferred', 'run_deadline']]);
    expect(first.resumeCursor).toContain('.');
    expect(remove).not.toHaveBeenCalled();
    vi.clearAllMocks();
    await run(first.resumeCursor);
    const deleted = remove.mock.calls.flatMap(([input]) => input.keys);
    if (crossing) {
      expect(deleted).not.toContain(dead);
      expect(units).toHaveBeenCalledWith('blocked', 'cross_root');
      expect(listing.mock.calls.map(([input]) => input.prefix)).not.toContain('snapshots');
    } else {
      expect(deleted).toContain(dead);
      expect(openStream.mock.invocationCallOrder.at(-1)).toBeLessThan(remove.mock.invocationCallOrder[0]!);
    }
    expect(openStream.mock.calls[0]?.[0].key).toBe('p/' + manifest('P'));
  });

  function sharedDeadlineRun(prefix = 'p/') {
    if (prefix) keyRoots = [legacyRoot, prefixedRoot];
    const start = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => start + (consumed >= 65536 ? 100 : 0));
    const owners = ['R', 'B', 'C'].map(snapshotId => ({ snapshotId, orgId: snapshotId, storageIdentity }));
    const data = new Map([[root, segmented.root], ...segmented.segments] as const);
    for (const id of ['B', 'C']) {
      const fixture = v4Fixture(id, Buffer.from(body()), 0);
      data.set(manifest(id), fixture.root);
      for (const [key, bytes] of fixture.segments) data.set(key, bytes);
    }
    __backupGcTestHooks.beforeIdentityState = async ({ orgId }) => {
      rows.push(owners.filter(owner => owner.orgId === orgId), [], [], []);
    };
    return async (resumeCursor?: string) => {
      consumed = 0;
      vi.clearAllMocks();
      objects = [...data.keys(), dead, 'snapshots/B/files/dead', 'snapshots/C/files/dead'].map(key => item(prefix + key));
      openStream.mockImplementation(async ({ key }) => Readable.from([data.get(key.slice(prefix.length))!]));
      rows.push([], owners.map(({ orgId }) => ({ ...destination, orgId, id: orgId,
        providerConfig: { ...destination.providerConfig, prefix } })),
        [{ storageIdentity, count: owners.length }], owners, [], []);
      return sweepUnreferencedBackupObjects({ deadlineMs: start + 100, resumeCursor });
    };
  }

  it('defers only the cut unit and leaves unread siblings uncounted', async () => {
    const run = sharedDeadlineRun();
    const result = await run();
    expect(result).toMatchObject({ deferredIdentities: 1, skippedIdentities: 1, blockedIdentities: 0 });
    expect(units.mock.calls).toEqual([['deferred', 'run_deadline']]);
    expect(remove).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('BACKUP_SNAPSHOT_CLEANUP_TIME_BUDGET_MS'));
  });

  it('restarts even a legacy-only batch when the cursor names a later sibling', async () => {
    const run = sharedDeadlineRun('');
    const first = await run();
    await run(first.resumeCursor);
    expect(openStream.mock.calls[0]![0].key).toBe(root);
    expect(remove).not.toHaveBeenCalled();
  });

  it('starts with the next sibling after a cut and sweeps it', async () => {
    const run = sharedDeadlineRun();
    const first = await run();
    await run(first.resumeCursor);
    expect(openStream.mock.calls[0]![0].key).toBe('p/' + manifest('B'));
    expect(remove.mock.calls.flatMap(([input]) => input.keys)).toContain('p/snapshots/B/files/dead');
  });

  it('keeps sweeping siblings when the first unit always exhausts the run', async () => {
    const run = sharedDeadlineRun();
    let result = await run();
    for (let cycle = 0; cycle < 2; cycle++) {
      result = await run(result.resumeCursor);
      expect(remove.mock.calls.flatMap(([input]) => input.keys)).toEqual(['p/snapshots/B/files/dead', 'p/snapshots/C/files/dead']);
      result = await run(result.resumeCursor);
      expect(openStream.mock.calls[0]![0].key).toBe('p/' + root);
      expect(remove).not.toHaveBeenCalled();
    }
  });

  it('marks a large v4 through the inclusive byte budget and defers one byte below it', async () => {
    serveLarge();
    objects.push(item(loose));
    vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', String(large.length));
    await check([dead]);
    expect(consumed).toBe(large.length);
    remove.mockClear();
    vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', String(large.length - 1));
    await check([], { skip: 1 });
    expect(units).toHaveBeenLastCalledWith('deferred', 'manifest_bytes');
  });

  it('defers budget-cut fence reads without persisting partial keys', async () => {
    serveLarge();
    fenced.push('R');
    objects.push(item(loose));
    vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', '1024');
    await check([], { roots: [], skip: 1 });
    expect(resolved).not.toHaveBeenCalled();
    expect(units).toHaveBeenCalledWith('deferred', 'manifest_bytes');
  });

  function serveV4(fault = '') {
    const fixture = v4Fixture(fault === 'id' ? 'wrong' : 'R', Buffer.from(body(dead)), fault === 'count' ? 0 : 1);
    const [part, stored] = [...fixture.segments][0]!;
    objects.push(item(part));
    openStream.mockImplementation(async ({ key }) => {
      if (key === root) return Readable.from([fixture.root]);
      if (key !== part || fault === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (fault === 'short') return Readable.from([stored.subarray(1)]);
      if (fault === 'altered') return Readable.from([stored.fill(0)]);
      if (fault === 'reset') return Readable.from((function* () { yield stored; throw new Error('reset'); })());
      return Readable.from([stored]);
    });
  }

  it.each(['missing', 'short', 'altered', 'id', 'count', 'reset'])('v4 blocks all deletes on %s', async fault => {
    serveV4(fault);
    objects.push(item(loose));
    await check([], { blocked: 1 });
    expect(units).toHaveBeenCalledWith('blocked', 'manifest_unreadable');
    if (fault === 'id') expect(openStream).toHaveBeenCalledOnce();
  });

  it.each(['"BackupPath":"snapshots/A/files/loose"', '"backupPath":"snapshots/A/files/loose","backupPath":null'])
  ('v4 refuses ambiguous file keys %s', async fields => {
    const fixture = v4Fixture('R', Buffer.from(`{"files":[{${fields}}]}`), 1);
    objects.push(item(loose));
    openStream.mockImplementation(async ({ key }) => Readable.from([key === root ? fixture.root : fixture.segments.get(key)!]));
    await check([], { blocked: 1 });
    expect(units).toHaveBeenCalledWith('blocked', 'manifest_unreadable');
  });

  it('v4 includes segments in the gap-4 skip', async () => {
    serveV4();
    await check([]);
    expect(listing).toHaveBeenCalledOnce();
  });

  it('v4 keeps root, segments and data through a re-list', async () => {
    serveV4();
    objects.push(item(dead + '-garbage'));
    await check([dead + '-garbage']);
  });

  it('v4 preserves root and parts if deleting data fails', async () => {
    serveV4();
    remove.mockResolvedValueOnce({ deletedKeys: [], failedKeys: [{ key: dead, error: 'denied' }] });
    await check([dead], { roots: [], retirements: retired });
  });

  it('v4 marks every listed root and part in deferred mode', async () => {
    serveV4();
    expect((await check([], { roots: [], legacy: true, retirements: retired })).deferredIdentities).toBe(1);
    expect(openStream).toHaveBeenCalledTimes(2);
  });

  it('reports a failed sweep with a stable message', async () => {
    remove.mockRejectedValueOnce(new Error('provider detail'));
    await check([dead], { blocked: 1 });
    expect(units).toHaveBeenCalledWith('blocked', 'sweep_error');
    expect(sentry.mock.calls[0]?.[0].message).toContain('sweep_error');
  });

  it('bounds fingerprint groups to listed prefixes while marking all keys', async () => {
    const { HashedLiveKeySet, ExactLiveKeySet } = await import('./backupGcLiveSet');
    const seal = vi.spyOn(mode === 'hashed' ? HashedLiveKeySet.prototype : ExactLiveKeySet.prototype, 'seal');
    const absent = 'snapshots/' + 'x'.repeat(16384) + '/files/a';
    documents.set(root, body(absent));
    await check([dead]);
    const marked = seal.mock.contexts[0] as InstanceType<typeof HashedLiveKeySet | typeof ExactLiveKeySet>;
    expect(marked.has(absent)).toBe(true);
    expect([...marked.fingerprints.keys()]).toEqual(['R']);
  });

  it('pins the mode even if configuration changes during the listing', async () => {
    listing.mockImplementation(async function* ({ prefix }) {
      vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode === 'exact' ? 'hashed' : 'exact');
      yield objects.filter(o => o.key.startsWith(prefix + '/'));
    });
    documents.set(root, body(dead));
    await check([]);
    expect(listing).toHaveBeenCalledOnce();
  });

  it('F1 open error', async () => {
    documents.clear();
    await check([], { blocked: 1 });
    expect(units).toHaveBeenCalledWith('blocked', 'manifest_unreadable');
  });
  it('F2 stream drops after a valid entry', async () => {
    openStream.mockResolvedValueOnce(Readable.from((function* () {
      yield Buffer.from('{"files":[{"backupPath":"snapshots/R/files/x"},');
      throw new Error('reset');
    })()));
    await check([], { blocked: 1 });
  });
  it.each([
    ['F2 truncated', '{"files":[]'],
    ['F3 invalid JSON', 'bad'],
    ['F3 non-array', '{"files":1}'],
    ['F4 primitive', '{"files":[1]}'],
    ['F4 null', '{"files":[null]}'],
    ['F4 missing', '{}'],
    ['F4 wrong id', '{"id":"other","files":[]}'],
  ])('%s', async (_, raw) => {
    documents.set(root, raw);
    await check([], { blocked: 1 });
  });
  it('blocks the whole unit on excessive nesting outside files', async () => {
    documents.set(root, `{"files":[],"extra":${'['.repeat(32)}${']'.repeat(32)}}`);
    await check([], { blocked: 1 });
  });
  it('F5 entry over limit', async () => {
    documents.set(root, body('x'.repeat(1024 ** 2)));
    await check([], { blocked: 1 });
  });
  it('F6 stream cap', async () => {
    openStream.mockImplementationOnce(async ({ key, maxBytes }) => { throw new BackupObjectTooLargeError(key, maxBytes + 1, maxBytes); });
    await check([], { blocked: 1 });
  });
  it('F7 later manifest unreadable', async () => {
    await check([], { roots: ['R', 'B'], blocked: 1 });
    expect(openStream).toHaveBeenCalledTimes(2);
  });
  it('F8 state fetch failure', async () => {
    fetchText.mockRejectedValueOnce(new Error('transport'));
    await check([], { blocked: 1 });
  });
  it('F9 state parse failure', async () => {
    fetchText.mockResolvedValueOnce('{');
    await check([], { blocked: 1 });
    expect(units).toHaveBeenCalledWith('blocked', 'system_state_unreadable');
  });
  it('F10 state artifacts exceed budget', async () => {
    vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', '500');
    fetchText.mockResolvedValueOnce(JSON.stringify({ artifacts: Array.from({ length: 40 }, (_, i) => ({ path: 'registry/' + i })) }));
    await check([], { blocked: 1 });
    expect(fetchText).toHaveBeenCalledOnce();
    expect(units).toHaveBeenCalledWith('blocked', 'live_set_budget');
  });
  it('F11 mark exceeds budget', async () => {
    vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', '15');
    await check([], { blocked: 1 });
  });
  it.each([false, true])('F11b extra fence keys exceed the unit budget (deferred %s)', async legacy => {
    vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', '500');
    fenced.push('F');
    objects.push(item(manifest('F')));
    documents.set(manifest('F'), body(loose));
    fenceKeys.push(Array.from({ length: mode === 'hashed' ? 19 : 2 }, (_, i) => 'snapshots/A/files/' + i));
    await check([], { blocked: 1, legacy });
    expect(resolved).toHaveBeenCalledWith(expect.any(String), 'F', [loose]);
    expect(units).toHaveBeenCalledWith('blocked', 'live_set_budget');
  });

  it.each(['100000', '800'])('persists only distinct external references at budget %s', async budget => {
    vi.stubEnv('BACKUP_GC_LIVE_SET_MAX_BYTES', budget);
    const refs = [loose, loose + '漢', loose + '2'];
    fenced.push('F');
    objects.push(item(manifest('F')), ...refs.map(key => item(key)));
    documents.set(manifest('F'), body('snapshots/F', ...Array.from({ length: 200 }, (_, i) => 'snapshots/F/files/' + i), ...refs, loose));
    const result = await check([dead], { roots: ['R'] });
    expect(resolved).toHaveBeenCalledWith(expect.any(String), 'F', refs);
    expect(result.deferredIdentities).toBe(0);
  });

  it('F12 cross-root reference', async () => {
    origins.set('A', new Set(['prefixed:other']));
    documents.set(root, body(loose));
    await check([], { blocked: 1 });
    expect(sentry.mock.calls[0]?.[0].message).toContain('cross_root');
    expect(units).toHaveBeenCalledWith('blocked', 'cross_root');
  });
  it('F13 re-list failure stops later groups', async () => {
    objects.push(item(loose), item('snapshots/B/files/x'));
    listing.mockImplementation(async function* ({ prefix }) {
      if (prefix === 'snapshots/A') throw new Error('relist');
      yield objects.filter(o => o.key.startsWith(prefix + '/'));
    });
    expect((await check([dead], { blocked: 1 })).deleted).toBe(1);
    expect(units).toHaveBeenCalledWith('blocked', 'relist_failed');
  });
  it.each([true, false])('F14 manifest changed or vanished (%s)', async changed => {
    relisted = changed ? [item(root, new Date(1)), item(dead)] : [item(dead)];
    await check([]);
  });
  it.each([item(manifest('A')), item(loose + '2', new Date()), item(loose + '2', null)])('F15 prefix gained $key', async extra => {
    objects = [item(loose)];
    relisted = [...objects, extra];
    await check([], { roots: [] });
  });
  it('F16 unknown-age manifest roots and unknown-age loose objects', async () => {
    objects = [item(root, null), item(dead, null), item(loose)];
    documents.set(root, body(loose));
    await check([], { roots: [] });
    expect(openStream).toHaveBeenCalledOnce();
  });
  it('F17 new object fence at recheck', async () => {
    fenceKeys.push([], [dead]);
    await check([]);
  });
  it('F18 unresolved fence defers reclamation', async () => {
    fenced.push('F');
    objects.push(item(manifest('F')), item(manifest('A')), item(loose));
    documents.set(root, body(dead));
    documents.set(manifest('A'), body(loose));
    expect((await check([], { roots: [], retirements: retired })).deferredIdentities).toBe(1);
  });
  it('F18 unresolved external references also protect loose candidates', async () => {
    fenced.push('F');
    objects.push(item(manifest('F')), item(loose));
    expect((await check([])).deferredIdentities).toBe(1);
    expect(units).not.toHaveBeenCalledWith('swept', 'none');
    expect(units.mock.calls).toEqual([['deferred', 'fence_unresolved']]);
    const message = '[BackupGC] Erasure-fenced manifest unreadable, all deletes on this identity deferred';
    const fields = { identity: expect.any(String), snapshotId: 'F', attempts: 1 };
    expect(console.error).toHaveBeenCalledWith(message, fields);
    expect(sentry).toHaveBeenCalledWith(expect.objectContaining({ message, ...fields }));
  });
  it.each([true, false])('F19 deferred roots every manifest (legacy %s)', async legacy => {
    documents.set(root, body(dead));
    objects.push(item(manifest('A')), item(loose));
    documents.set(manifest('A'), body(loose));
    expect((await check([], { roots: [], legacy, unresolved: !legacy, retirements: retired })).deferredIdentities).toBe(1);
  });
  it.each([[1, 1], [0, 5000]])('F20 cap %i and candidate buffer', async (cap, count) => {
    vi.stubEnv('BACKUP_GC_MAX_DELETES_PER_RUN', String(cap));
    const keys = Array.from({ length: count + 1 }, (_, i) => dead + i);
    objects = [item(root), ...keys.map((k, i) => item(k, new Date(i)))];
    await check(keys.slice(0, count), { roots: [], retirements: retired });
  });
  it('F21 skip set protects sibling and manifest', async () => {
    skipped.push(dead);
    await check([], { roots: [], retirements: retired });
  });
  it('F22 failed delete preserves manifest', async () => {
    remove.mockResolvedValueOnce({ deletedKeys: [], failedKeys: [{ key: dead, error: 'denied' }] });
    await check([dead], { roots: [], retirements: retired });
  });
  it('F23 root listing failure leaves retirement open', async () => {
    listing.mockImplementationOnce(() => { throw new Error('list'); });
    expect((await check([], { roots: [], retirements: retired, blocked: 1 })).retiredSwept).toBe(0);
    expect(units).toHaveBeenCalledWith('blocked', 'listing_failed');
  });
  it('F24 unattributed row', async () => {
    await check([], { unattributed: true, skip: 1 });
    expect(listing).not.toHaveBeenCalled();
  });
  it('F25 unreadable key root', async () => {
    invalid.push({ source: 'snapshot', snapshotId: 'R', keyLayout: 'bad' });
    await check([], { skip: 1 });
    expect(listing).not.toHaveBeenCalled();
  });
  it('F26 escaped and non-ASCII keys', async () => {
    const key = 'snapshots/R/files/漢字"\\é';
    documents.set(root, body(key));
    objects.push(item(key));
    await check([dead]);
  });
  it.each([0, Date.now()])('F27 a backup without a record is kept whole and protects its references (manifest at %s)', async at => {
    objects = [item(root, new Date(at)), item('snapshots/R/layout.json'), item(loose), item(dead)];
    documents.set(root, body(loose));
    expect(await check([], { roots: [] })).toMatchObject({ unrecordedKept: 1 });
    expect(units).toHaveBeenCalledWith('swept', 'none');
  });

  it('F28 a backup without a record that cannot be read stops the unit, and is still counted', async () => {
    objects.push(item(manifest('U')));
    expect(await check([], { blocked: 1 })).toMatchObject({ unrecordedKept: 1 });
  });

  it('F29 a storage that cannot be listed leaves the count unknown', async () => {
    listing.mockImplementation(() => { throw new Error('listing failed'); });
    expect(await check([], { blocked: 1 })).toMatchObject({ unrecordedKept: null });
  });
});
