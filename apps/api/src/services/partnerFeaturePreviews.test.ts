import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Result = unknown[] | Error;
  const selectQueue: Result[] = [];
  const insertQueue: Result[] = [];
  const deleteQueue: Result[] = [];
  const insertCalls: Array<{ values: unknown; conflict: unknown }> = [];
  const deleteCalls: number[] = [];
  const publish = vi.fn(async () => 'published');
  const partnerForOrg = vi.fn<(orgId: string) => Promise<string | null>>();
  const partnerForDevice = vi.fn<(deviceId: string) => Promise<string | null>>();

  function thenable<T>(result: T | Error, extra: Record<string, unknown> = {}) {
    return {
      ...extra,
      then: (res: (v: T) => unknown, rej: (e: unknown) => unknown) =>
        (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)).then(res, rej)
    };
  }
  function selectChain(result: Result) {
    const chain: Record<string, unknown> = thenable(result);
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = () => chain;
    return chain;
  }
  return {
    selectQueue, insertQueue, deleteQueue, insertCalls, deleteCalls, publish,
    partnerForOrg, partnerForDevice, thenable, selectChain
  };
});

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  // The real list ships empty; these tests need one previewable key.
  return { ...actual, PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits']) };
});

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      if (h.selectQueue.length === 0) throw new Error('unexpected db.select');
      return h.selectChain(h.selectQueue.shift()!);
    }),
    insert: vi.fn(() => ({
      values: (values: unknown) => ({
        onConflictDoNothing: (conflict: unknown) => ({
          returning: () => {
            h.insertCalls.push({ values, conflict });
            return h.thenable(h.insertQueue.shift() ?? []);
          }
        })
      })
    })),
    delete: vi.fn(() => ({
      where: () => ({
        returning: () => {
          h.deleteCalls.push(1);
          return h.thenable(h.deleteQueue.shift() ?? []);
        }
      })
    }))
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); })
}));

vi.mock('./clusterCacheBus', () => ({
  getClusterCacheBus: () => ({ publish: h.publish })
}));

vi.mock('./partnerTrust', () => ({
  partnerIdForOrg: h.partnerForOrg,
  partnerIdForDevice: h.partnerForDevice
}));

vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { captureException } from './sentry';
import { getClusterCacheTarget } from './clusterCacheRegistry';
import {
  PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS,
  PARTNER_FEATURE_PREVIEW_CLUSTER_CACHE_NAME,
  __resetPartnerFeaturePreviewCacheForTests,
  disablePartnerFeaturePreview,
  enablePartnerFeaturePreview,
  invalidatePartnerFeaturePreviewCache,
  partnerPreviewGrants,
  previewKeysForAuth,
  previewKeysForDevice,
  previewKeysForGrants,
  previewKeysForOrg,
  previewKeysForPartner,
  previewPartnerIdForAuth
} from './partnerFeaturePreviews';

const PARTNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const T0 = new Date('2026-12-08T10:00:00.000Z');

function grantRow(featureKey: string, extra: Partial<{ reason: string; enabledBy: string | null; enabledAt: Date }> = {}) {
  return { featureKey, reason: 'lab tenant trial', enabledBy: ADMIN, enabledAt: T0, ...extra };
}

let savedEnv: string | undefined;

beforeEach(() => {
  h.selectQueue.length = 0;
  h.insertQueue.length = 0;
  h.deleteQueue.length = 0;
  h.insertCalls.length = 0;
  h.deleteCalls.length = 0;
  h.publish.mockClear();
  h.partnerForOrg.mockReset();
  h.partnerForDevice.mockReset();
  vi.mocked(db.select).mockClear();
  vi.mocked(runAfterDbContextCommit).mockClear();
  vi.mocked(runOutsideDbContext).mockClear();
  vi.mocked(withSystemDbAccessContext).mockClear();
  vi.mocked(captureException).mockClear();
  savedEnv = process.env.BREEZE_PREVIEW_FEATURES;
  process.env.BREEZE_PREVIEW_FEATURES = 'c2c_backup';
  __resetPartnerFeaturePreviewCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedEnv === undefined) delete process.env.BREEZE_PREVIEW_FEATURES;
  else process.env.BREEZE_PREVIEW_FEATURES = savedEnv;
});

describe('previewKeysForPartner', () => {
  it('previewKeysForPartner(null) returns the server-wide keys only and reads nothing', async () => {
    expect(await previewKeysForPartner(null)).toEqual(['c2c_backup']);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('adds a granted key only while it is hidden and partner-previewable', async () => {
    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup', 'asset_circuits']);
    // The read runs in its own system context outside the request context.
    expect(runOutsideDbContext).toHaveBeenCalled();
    expect(withSystemDbAccessContext).toHaveBeenCalledWith(expect.any(Function), 'partnerFeaturePreviews.read');
  });

  it('a stored row whose key left the registry or the previewable list is ignored and the other rows still resolve', async () => {
    h.selectQueue.push([
      grantRow('retired_feature'), // left the registry
      grantRow('remote_multi_monitor'), // generally available since #15033
      grantRow('linux_agent'), // beta, no longer hidden
      grantRow('device_compare'), // hidden, not partner-previewable
      grantRow('toString'),
      grantRow('asset_circuits')
    ]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup', 'asset_circuits']);
    const grants = await partnerPreviewGrants(PARTNER);
    expect(grants.map((g) => g.key)).toEqual(['asset_circuits']);
    expect(grants[0]).toEqual({ key: 'asset_circuits', reason: 'lab tenant trial', enabledBy: ADMIN, enabledAt: T0 });
  });

  it('second call within 60 s does not read the database; after 60 s it reads again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    h.selectQueue.push([grantRow('asset_circuits')]);
    await previewKeysForPartner(PARTNER);
    vi.setSystemTime(T0.getTime() + PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS - 1);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup', 'asset_circuits']);
    expect(db.select).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0.getTime() + PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS + 1);
    h.selectQueue.push([]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup']);
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS).toBe(60_000);
  });

  it('a read failure answers the server-wide keys, is reported at most once a minute per partner, and is not cached', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.selectQueue.push(new Error('connection reset'));
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup']);
    h.selectQueue.push(new Error('connection reset'));
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup']);
    // Not cached: each call read again.
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledTimes(1);

    // Another partner is reported on its own.
    h.selectQueue.push(new Error('connection reset'));
    expect(await previewKeysForPartner(OTHER)).toEqual(['c2c_backup']);
    expect(captureException).toHaveBeenCalledTimes(2);

    // A minute later the same partner is reported again; a success after it is used.
    vi.setSystemTime(T0.getTime() + 60_001);
    h.selectQueue.push(new Error('connection reset'));
    await previewKeysForPartner(PARTNER);
    expect(captureException).toHaveBeenCalledTimes(3);
    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup', 'asset_circuits']);
    expect(await partnerPreviewGrants(PARTNER)).toHaveLength(1);
  });

  it('never throws, even when the env list cannot be read as expected', async () => {
    delete process.env.BREEZE_PREVIEW_FEATURES;
    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['asset_circuits']);
  });
});

describe('cache invalidation', () => {
  it("invalidatePartnerFeaturePreviewCache(partnerId) drops the entry and publishes ('partner-feature-previews', partnerId); with no argument it publishes null", async () => {
    h.selectQueue.push([grantRow('asset_circuits')]);
    await previewKeysForPartner(PARTNER);
    invalidatePartnerFeaturePreviewCache(PARTNER);
    expect(h.publish).toHaveBeenCalledWith('partner-feature-previews', PARTNER);
    expect(PARTNER_FEATURE_PREVIEW_CLUSTER_CACHE_NAME).toBe('partner-feature-previews');
    h.selectQueue.push([]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup']);
    expect(db.select).toHaveBeenCalledTimes(2);

    invalidatePartnerFeaturePreviewCache();
    expect(h.publish).toHaveBeenLastCalledWith('partner-feature-previews', null);
    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup', 'asset_circuits']);
    expect(db.select).toHaveBeenCalledTimes(3);
  });

  it('a cluster invalidation from another process drops the local entry without re-publishing', async () => {
    h.selectQueue.push([grantRow('asset_circuits')]);
    await previewKeysForPartner(PARTNER);
    const target = getClusterCacheTarget('partner-feature-previews');
    expect(target).toBeDefined();
    target!.invalidate(PARTNER);
    expect(h.publish).not.toHaveBeenCalled();
    h.selectQueue.push([]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup']);
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('a read that started before an invalidate is returned but not stored', async () => {
    let release!: (rows: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => { release = resolve; });
    vi.mocked(db.select).mockImplementationOnce(() => {
      const chain: Record<string, unknown> = {
        then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => pending.then(res, rej)
      };
      chain.from = () => chain;
      chain.where = () => chain;
      return chain as never;
    });
    const inFlight = previewKeysForPartner(PARTNER);
    invalidatePartnerFeaturePreviewCache(PARTNER);
    release([grantRow('asset_circuits')]);
    expect(await inFlight).toEqual(['c2c_backup', 'asset_circuits']);
    h.selectQueue.push([]);
    expect(await previewKeysForPartner(PARTNER)).toEqual(['c2c_backup']);
    expect(db.select).toHaveBeenCalledTimes(2);
  });
});

describe('tenant source', () => {
  it('previewPartnerIdForAuth: partner and organization scope give auth.partnerId; system scope and a null partnerId give null', async () => {
    expect(previewPartnerIdForAuth({ scope: 'partner', partnerId: PARTNER })).toBe(PARTNER);
    expect(previewPartnerIdForAuth({ scope: 'organization', partnerId: PARTNER })).toBe(PARTNER);
    expect(previewPartnerIdForAuth({ scope: 'system', partnerId: PARTNER })).toBeNull();
    expect(previewPartnerIdForAuth({ scope: 'partner', partnerId: null })).toBeNull();
    expect(previewPartnerIdForAuth({ scope: 'organization', partnerId: null })).toBeNull();

    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForAuth({ scope: 'organization', partnerId: PARTNER })).toEqual(['c2c_backup', 'asset_circuits']);
    expect(await previewKeysForAuth({ scope: 'system', partnerId: PARTNER })).toEqual(['c2c_backup']);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("previewKeysForDevice resolves the device's partner; a failed lookup answers the server-wide keys", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.partnerForDevice.mockResolvedValueOnce(PARTNER);
    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForDevice('dev-1')).toEqual(['c2c_backup', 'asset_circuits']);
    expect(h.partnerForDevice).toHaveBeenCalledWith('dev-1');

    h.partnerForDevice.mockRejectedValueOnce(new Error('db down'));
    expect(await previewKeysForDevice('dev-2')).toEqual(['c2c_backup']);
    h.partnerForDevice.mockResolvedValueOnce(null);
    expect(await previewKeysForDevice('dev-3')).toEqual(['c2c_backup']);
  });

  it('failed partner lookups are reported once a minute per kind, not once per device', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.partnerForDevice.mockRejectedValue(new Error('db down'));
    for (const id of ['dev-a', 'dev-b', 'dev-c']) expect(await previewKeysForDevice(id)).toEqual(['c2c_backup']);
    expect(captureException).toHaveBeenCalledTimes(1);
    h.partnerForOrg.mockRejectedValue(new Error('db down'));
    await previewKeysForOrg('org-a');
    await previewKeysForOrg('org-b');
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it('previewKeysForGrants answers the server-wide keys plus the given grants, filtered and in registry order', () => {
    expect(previewKeysForGrants([])).toEqual(['c2c_backup']);
    expect(previewKeysForGrants([
      { key: 'device_compare', reason: 'r', enabledBy: null, enabledAt: T0 },
      { key: 'asset_circuits', reason: 'r', enabledBy: null, enabledAt: T0 }
    ])).toEqual(['c2c_backup', 'asset_circuits']);
  });

  it("previewKeysForOrg resolves the organization's partner; a null org or a failed lookup answers the server-wide keys", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await previewKeysForOrg(null)).toEqual(['c2c_backup']);
    expect(h.partnerForOrg).not.toHaveBeenCalled();
    h.partnerForOrg.mockResolvedValueOnce(PARTNER);
    h.selectQueue.push([grantRow('asset_circuits')]);
    expect(await previewKeysForOrg('org-1')).toEqual(['c2c_backup', 'asset_circuits']);
    h.partnerForOrg.mockRejectedValueOnce(new Error('db down'));
    expect(await previewKeysForOrg('org-2')).toEqual(['c2c_backup']);
  });
});

describe('writes', () => {
  it('enable inserts ON CONFLICT DO NOTHING in system context and invalidates after commit; a repeat returns the existing grant as before', async () => {
    h.insertQueue.push([grantRow('asset_circuits', { reason: 'first grant reason', enabledAt: T0 })]);
    const first = await enablePartnerFeaturePreview({ partnerId: PARTNER, key: 'asset_circuits', reason: 'first grant reason', enabledBy: ADMIN });
    expect(first).toEqual({ before: null });
    expect(h.insertCalls[0]!.values).toEqual({ partnerId: PARTNER, featureKey: 'asset_circuits', reason: 'first grant reason', enabledBy: ADMIN });
    expect(h.insertCalls[0]!.conflict).toBeDefined();
    expect(runOutsideDbContext).toHaveBeenCalled();
    expect(withSystemDbAccessContext).toHaveBeenCalledWith(expect.any(Function), 'partnerFeaturePreviews.write');
    expect(runAfterDbContextCommit).toHaveBeenCalledWith('partnerFeaturePreviews.invalidate', expect.any(Function));
    expect(h.publish).toHaveBeenCalledWith('partner-feature-previews', PARTNER);

    // Repeat: the insert conflicts (no row returned); the existing grant is read back as `before`.
    h.insertQueue.push([]);
    h.selectQueue.push([grantRow('asset_circuits', { reason: 'first grant reason', enabledAt: T0 })]);
    const second = await enablePartnerFeaturePreview({ partnerId: PARTNER, key: 'asset_circuits', reason: 'second reason text', enabledBy: ADMIN });
    expect(second).toEqual({
      before: { key: 'asset_circuits', reason: 'first grant reason', enabledBy: ADMIN, enabledAt: T0 }
    });
  });

  it('enable refuses a key that is not partner-previewable and writes nothing', async () => {
    await expect(
      enablePartnerFeaturePreview({ partnerId: PARTNER, key: 'device_compare', reason: 'not previewable yet', enabledBy: ADMIN })
    ).rejects.toThrow(/not partner-previewable/);
    expect(h.insertCalls).toHaveLength(0);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('disable deletes and invalidates after commit; a repeat returns before: null', async () => {
    h.deleteQueue.push([grantRow('asset_circuits')]);
    expect(await disablePartnerFeaturePreview({ partnerId: PARTNER, key: 'asset_circuits' })).toEqual({
      before: { key: 'asset_circuits', reason: 'lab tenant trial', enabledBy: ADMIN, enabledAt: T0 }
    });
    expect(withSystemDbAccessContext).toHaveBeenCalledWith(expect.any(Function), 'partnerFeaturePreviews.write');
    expect(runAfterDbContextCommit).toHaveBeenCalledWith('partnerFeaturePreviews.invalidate', expect.any(Function));
    expect(h.publish).toHaveBeenCalledWith('partner-feature-previews', PARTNER);

    h.deleteQueue.push([]);
    expect(await disablePartnerFeaturePreview({ partnerId: PARTNER, key: 'asset_circuits' })).toEqual({ before: null });
    expect(h.deleteCalls).toHaveLength(2);
  });

  it('disable accepts a hidden key that is no longer previewable, so old rows can be removed', async () => {
    h.deleteQueue.push([grantRow('device_compare')]);
    const { before } = await disablePartnerFeaturePreview({ partnerId: PARTNER, key: 'device_compare' });
    expect(before?.key).toBe('device_compare');
  });

  it('a failed write does not invalidate', async () => {
    h.insertQueue.push(new Error('insert failed'));
    await expect(
      enablePartnerFeaturePreview({ partnerId: PARTNER, key: 'asset_circuits', reason: 'reason long enough', enabledBy: ADMIN })
    ).rejects.toThrow('insert failed');
    h.deleteQueue.push(new Error('delete failed'));
    await expect(disablePartnerFeaturePreview({ partnerId: PARTNER, key: 'asset_circuits' })).rejects.toThrow('delete failed');
    expect(runAfterDbContextCommit).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });
});
