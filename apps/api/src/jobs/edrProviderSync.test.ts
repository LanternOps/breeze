import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { pgErrorCode } from '@breeze/shared/pgErrors';

// Three-phase contract (mirrors backupProviderSync.test.ts): vendor HTTP at
// context depth 0, every read/write at depth > 0.

let contextDepth = 0;
const fetchDepths: number[] = [];
const dbCallDepths: number[] = [];
const events: string[] = [];
const updatePayloads: Array<{ depth: number; payload: Record<string, unknown> }> = [];
let connectionRow: Record<string, unknown>;
let reReadRow: Record<string, unknown> | undefined;
let tenantRows: Array<Record<string, unknown>>;

import { edrConnections, edrTenants } from '../db/schema';

function chain(resultFor: () => unknown) {
  const state: { table: unknown } = { table: null };
  const c: Record<string, unknown> = {};
  for (const m of ['where', 'limit', 'values', 'onConflictDoUpdate', 'returning']) c[m] = vi.fn(() => c);
  c.from = vi.fn((t: unknown) => { state.table = t; return c; });
  c.for = vi.fn(() => { phase3Started = true; events.push('for-update'); state.table = 'forUpdate'; return c; });
  c.set = vi.fn((payload: Record<string, unknown>) => {
    updatePayloads.push({ depth: contextDepth, payload });
    return c;
  });
  (c as { then: unknown }).then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
    let result: unknown;
    if (state.table === 'forUpdate') result = [reReadRow ?? connectionRow];
    else if (state.table === edrConnections) result = [connectionRow];
    else if (state.table === edrTenants) result = [{ n: 0 }];
    else result = resultFor();
    return Promise.resolve(result).then(res, rej);
  };
  return c;
}

// First edr_tenants select (phase 1) returns the tenant list; later ones the open-detection sum.
let tenantSelects = 0;
// Phase-3 per-tenant fence read (the first edr_tenants select after the FOR UPDATE re-read).
let phase3Started = false;
let phase3TenantSelects = 0;
let phase3TenantRows: Array<Record<string, unknown>> | undefined;
// Rows the phase-1 endpoint query (db.execute) returns.
let executeRows: Array<Record<string, unknown>> = [];
vi.mock('../db', () => ({
  db: {
    select: vi.fn((..._a: unknown[]) => {
      dbCallDepths.push(contextDepth);
      const c = chain(() => []);
      const origFrom = c.from as (t: unknown) => unknown;
      c.from = vi.fn((t: unknown) => {
        origFrom(t);
        if (t === edrConnections) tenantSelects = 0; // each run's phase-1 connection load restarts the sequence
        if (t === edrTenants) {
          if (phase3Started) {
            phase3TenantSelects += 1;
            if (phase3TenantSelects === 1) {
              (c as { then: unknown }).then = (res: (v: unknown) => unknown) =>
                Promise.resolve(phase3TenantRows ?? tenantRows).then(res);
            }
            return c;
          }
          tenantSelects += 1;
          if (tenantSelects === 1) {
            (c as { then: unknown }).then = (res: (v: unknown) => unknown) => Promise.resolve(tenantRows).then(res);
          }
        }
        return c;
      });
      return c;
    }),
    update: vi.fn(() => { dbCallDepths.push(contextDepth); return chain(() => []); }),
    insert: vi.fn(() => chain(() => [])),
    delete: vi.fn(() => chain(() => [])),
    execute: vi.fn(() => { events.push('execute'); return Promise.resolve(executeRows); }),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    contextDepth += 1;
    phase3Started = false; phase3TenantSelects = 0;
    events.push('tx-begin');
    try { return await fn(); } finally { contextDepth -= 1; }
  }),
  runOutsideDbContext: vi.fn(async (fn: () => unknown) => {
    const saved = contextDepth;
    contextDepth = 0;
    try { return await fn(); } finally { contextDepth = saved; }
  }),
}));

const { FakeEdrError } = vi.hoisted(() => {
  class FakeEdrError extends Error {
    code: string; reauth: boolean; scope: string; retryAfterMs?: number;
    constructor(message: string, o: { code: string; reauth: boolean; scope: string }) {
      super(message);
      this.name = 'EdrProviderRequestError';
      this.code = o.code; this.reauth = o.reauth; this.scope = o.scope;
    }
  }
  return { FakeEdrError };
});

const m = vi.hoisted(() => ({
  caps: {} as Record<string, unknown>,
  real: null as unknown,
  listTenants: vi.fn(),
  listEndpoints: vi.fn(),
  countEndpoints: vi.fn(),
  enrichEndpoints: vi.fn(),
  listDetections: vi.fn(),
  upsertTenants: vi.fn(),
  autoMapEdrTenants: vi.fn(),
  persistInventory: vi.fn(),
  persistDetections: vi.fn(),
  pruneMissingTenantEndpoints: vi.fn(),
  matchEdrEndpoints: vi.fn(),
  refreshDetectionDeviceLinks: vi.fn(),
  isDeadlockError: vi.fn(),
  buildEdrAdapterContext: vi.fn(),
  enqueueOrReplaceStale: vi.fn(),
  evaluateEdrAlerts: vi.fn(),
  evaluateEdrEndpointHealth: vi.fn(),
  evaluateEdrStaleTenants: vi.fn(),
  clearExpiredTenantDenials: vi.fn(),
  pollEdrActionStatus: vi.fn(),
  loadOpenDetectionRefs: vi.fn(),
  applyDetectionStatusUpdates: vi.fn(),
  persistTenantHosts: vi.fn(),
  rereadDetectionStatus: vi.fn(),
}));

vi.mock('../services/edrProviders/types', () => ({ EdrProviderRequestError: FakeEdrError }));
vi.mock('../services/edrProviders/registry', () => ({
  getEdrProvider: () => m.real ?? ({
    key: 'bitdefender',
    hostAllowlist: ['.gravityzone.bitdefender.com'],
    capabilities: {
      tenantModel: 'partner', detectionDelivery: 'poll', installer: 'none', actions: [],
      endpointIdentifiers: ['hostname', 'fqdn', 'mac', 'ip'],
      requestBudget: { perSecond: 10 }, tenantFetchConcurrency: 2,
      defaultIntervals: { detectionsMinutes: 5, inventoryMinutes: 60 },
      ...m.caps,
    },
    listTenants: m.listTenants,
    listEndpoints: m.listEndpoints,
    countEndpoints: m.countEndpoints,
    enrichEndpoints: m.enrichEndpoints,
    listDetections: m.listDetections,
    rereadDetectionStatus: m.rereadDetectionStatus,
  }),
}));
const SECRET_KEY = 'sk-distinctive-secret-9f3a';
vi.mock('../services/edrProviders/credentials', () => ({ decryptEdrSecret: vi.fn(() => ({ apiKey: SECRET_KEY })) }));
vi.mock('../services/edrProviders/context', () => ({ buildEdrAdapterContext: m.buildEdrAdapterContext }));
vi.mock('../services/edrProviders/persist', () => ({
  upsertTenants: m.upsertTenants,
  persistInventory: m.persistInventory,
  persistDetections: m.persistDetections,
  pruneMissingTenantEndpoints: m.pruneMissingTenantEndpoints,
  refreshDetectionDeviceLinks: m.refreshDetectionDeviceLinks,
  isDeadlockError: m.isDeadlockError,
  clearExpiredTenantDenials: m.clearExpiredTenantDenials,
  loadOpenDetectionRefs: m.loadOpenDetectionRefs,
  applyDetectionStatusUpdates: m.applyDetectionStatusUpdates,
  persistTenantHosts: (...a: unknown[]) => { events.push(`hosts@${contextDepth}`); return m.persistTenantHosts(...a); },
}));
vi.mock('../services/edrProviders/actionStatus', () => ({
  pollEdrActionStatus: m.pollEdrActionStatus,
  EDR_ACTION_UNKNOWN_GIVEUP_MS: 30 * 60_000,
}));
vi.mock('../services/edrProviders/mapping', () => ({ autoMapEdrTenants: m.autoMapEdrTenants }));
vi.mock('../services/edrProviders/alerts', () => ({
  evaluateEdrAlerts: (...a: unknown[]) => { events.push(`alerts@${contextDepth}`); return m.evaluateEdrAlerts(...a); },
  evaluateEdrEndpointHealth: (...a: unknown[]) => { events.push(`health@${contextDepth}`); return m.evaluateEdrEndpointHealth(...a); },
  evaluateEdrStaleTenants: m.evaluateEdrStaleTenants,
}));
vi.mock('../services/edrProviders/deviceMatching', async (orig) => ({
  ...(await orig<typeof import('../services/edrProviders/deviceMatching')>()),
  matchEdrEndpoints: m.matchEdrEndpoints,
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})), getRedis: vi.fn(() => null) }));
const h = vi.hoisted(() => ({ readEdrHints: vi.fn(), ackEdrHints: vi.fn() }));
const hintDepths: Record<string, number[]> = { read: [], ack: [] };
vi.mock('../services/edrProviders/hints', () => ({
  readEdrHints: (...a: unknown[]) => { hintDepths.read!.push(contextDepth); return h.readEdrHints(...a); },
  ackEdrHints: (...a: unknown[]) => { hintDepths.ack!.push(contextDepth); return h.ackEdrHints(...a); },
}));
vi.mock('../services/bullmqQueue', () => ({
  createInstrumentedQueue: vi.fn(() => ({
    add: vi.fn(async () => ({ id: 'job-1' })),
    getRepeatableJobs: vi.fn(async () => []),
    removeRepeatableByKey: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  })),
}));
vi.mock('../services/bullmqUtils', () => ({ enqueueOrReplaceStale: m.enqueueOrReplaceStale }));

import {
  DEFAULT_ESTIMATED_CALLS, __testOnly, edrActionStatusJobId, edrSyncJobId, enqueueEdrActionStatus, enqueueEdrSync, isFinalSyncAttempt,
  selectDueStreams, syncEdrDetections, syncEdrInventory,
} from './edrProviderSync';

const CONNECTION_ID = '00000000-0000-4000-8000-0000000000e1';
const BASE_ROW = {
  id: CONNECTION_ID,
  partnerId: '11111111-1111-4111-8111-111111111111',
  provider: 'bitdefender',
  baseUrl: null,
  region: null,
  credentialsEncrypted: 'enc',
  vendorRootId: 'root-1',
  vendorRootType: 'partner',
  isActive: true,
  status: 'connected',
  detectionIntervalMinutes: null,
  inventoryIntervalMinutes: null,
};
const MAPPED = { id: 't-mapped', vendorTenantId: 'v-mapped', orgId: 'org-1', apiHost: null, detectionCursor: 'c0' };
const MAPPED2 = { id: 't-mapped2', vendorTenantId: 'v-mapped2', orgId: 'org-2', apiHost: null, detectionCursor: null };
const UNMAPPED = { id: 't-un', vendorTenantId: 'v-un', orgId: null, apiHost: null, detectionCursor: null };
const vt = (id: string) => ({ vendorTenantId: id, name: id, parentId: null, tenantType: null, externalCode: null, apiHost: null });
const lastConnectionUpdate = () =>
  [...updatePayloads].reverse().find((u) => 'lastSyncTenants' in u.payload || 'lastDetectionSyncAt' in u.payload);

const RUN_CACHE = new Map<string, Promise<unknown>>();

beforeEach(() => {
  vi.clearAllMocks();
  m.caps = {};
  m.real = null;
  contextDepth = 0; tenantSelects = 0; executeRows = [];
  fetchDepths.length = 0; dbCallDepths.length = 0; updatePayloads.length = 0; events.length = 0;
  connectionRow = { ...BASE_ROW };
  reReadRow = undefined; phase3Started = false; phase3TenantSelects = 0; phase3TenantRows = undefined;
  tenantRows = [MAPPED, UNMAPPED];
  m.buildEdrAdapterContext.mockReturnValue({ runCache: RUN_CACHE });
  m.listTenants.mockImplementation(async () => { fetchDepths.push(contextDepth); return [vt('v-mapped'), vt('v-un')]; });
  m.listEndpoints.mockImplementation(async () => { fetchDepths.push(contextDepth); return [{ vendorEndpointId: 'e1' }]; });
  m.countEndpoints.mockResolvedValue(7);
  m.enrichEndpoints.mockResolvedValue([]);
  m.listDetections.mockImplementation(async () => { fetchDepths.push(contextDepth); return { detections: [], cursor: 'c1', warnings: [] }; });
  m.upsertTenants.mockResolvedValue({ total: 2, unmapped: 1, newlyMissing: 0 });
  m.autoMapEdrTenants.mockResolvedValue({ mapped: 0, suggestions: [], skippedClaimed: 0 });
  m.persistInventory.mockResolvedValue({ endpoints: 1, failedTenants: 0 });
  m.persistDetections.mockResolvedValue({ upserted: 0, failedTenants: 0, skipped: 0 });
  m.pruneMissingTenantEndpoints.mockResolvedValue(0);
  m.matchEdrEndpoints.mockResolvedValue({ linked: 1, ambiguous: 0 });
  m.refreshDetectionDeviceLinks.mockResolvedValue(undefined);
  m.isDeadlockError.mockImplementation((e: unknown) => pgErrorCode(e) === '40P01');
  m.enqueueOrReplaceStale.mockResolvedValue({ id: 'job-1' });
  m.evaluateEdrAlerts.mockResolvedValue({ published: 0, suppressed: 0 });
  m.evaluateEdrEndpointHealth.mockResolvedValue({ raised: 0, resolved: 0 });
  m.evaluateEdrStaleTenants.mockResolvedValue({ published: 0 });
  m.clearExpiredTenantDenials.mockResolvedValue(0);
  m.loadOpenDetectionRefs.mockResolvedValue(new Map());
  m.applyDetectionStatusUpdates.mockResolvedValue(0);
  m.rereadDetectionStatus.mockResolvedValue([]);
  m.pollEdrActionStatus.mockResolvedValue({ checked: 0, settled: 0 });
  hintDepths.read = []; hintDepths.ack = [];
  h.readEdrHints.mockResolvedValue({ members: [], hints: [], markerAt: null });
  h.ackEdrHints.mockResolvedValue({ stillPending: false });
});

import { captureException } from '../services/sentry';
import { nudgeConnectionHealth } from '../services/connectionHealth/nudge';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { emsisoftAdapter } from '../services/edrProviders/emsisoft/adapter';
import { sophosAdapter } from '../services/edrProviders/sophos/adapter';
import { createEdrRateLimiter } from '../services/edrProviders/rateLimiter';
import { planCadence } from '../services/edrProviders/scheduler';
import {
  FAKE_CREDS, FAKE_TOKEN, GLOBAL, HOST_A, HOST_B, PARTNER_ID, TENANT_A, TENANT_B, TOKEN_ROUTE, fakeSophos, fixture, page, uid,
} from '../services/edrProviders/sophos/__fixtures__/fakeSophos';

describe('isFinalSyncAttempt', () => {
  // BullMQ 5 bumps attemptsMade only when an attempt finishes or is retried, so inside the
  // processor it is 0-based: the 3rd of 3 attempts runs with attemptsMade === 2.
  it('is true on the last configured attempt', () => {
    expect(isFinalSyncAttempt({ attemptsMade: 2, opts: { attempts: 3 } })).toBe(true);
  });
  it('is false on earlier attempts', () => {
    expect(isFinalSyncAttempt({ attemptsMade: 0, opts: { attempts: 3 } })).toBe(false);
    expect(isFinalSyncAttempt({ attemptsMade: 1, opts: { attempts: 3 } })).toBe(false);
  });
  it('a job with no retry budget is always on its final attempt', () => {
    expect(isFinalSyncAttempt({ attemptsMade: 0, opts: {} })).toBe(true);
  });
});

describe('selectDueStreams', () => {
  const NOW = new Date('2026-10-08T12:00:00Z');
  const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
  const row = (o: Partial<Parameters<typeof selectDueStreams>[0][number]>) => ({
    connectionId: 'a', lastInventorySyncAt: null, lastDetectionSyncAt: null,
    inventoryIntervalMinutes: 60, detectionIntervalMinutes: 5, ...o,
  });

  it('never-synced streams are due', () => {
    expect(selectDueStreams([row({})], NOW)).toEqual([
      { connectionId: 'a', stream: 'inventory' },
      { connectionId: 'a', stream: 'detections' },
    ]);
  });

  it('each stream uses its own interval', () => {
    const out = selectDueStreams([row({ lastInventorySyncAt: ago(30), lastDetectionSyncAt: ago(6) })], NOW);
    expect(out).toEqual([{ connectionId: 'a', stream: 'detections' }]);
    expect(selectDueStreams([row({ lastInventorySyncAt: ago(61), lastDetectionSyncAt: ago(2) })], NOW))
      .toEqual([{ connectionId: 'a', stream: 'inventory' }]);
  });

  describe('W03 PR-B: a pending push hint makes detections due (durable fallback when Redis lost the set)', () => {
    const base = { lastInventorySyncAt: ago(1), detectionIntervalMinutes: 10 };
    it('a hint newer than the last detection sync -> due inside the interval', () => {
      expect(selectDueStreams([row({ ...base, lastDetectionSyncAt: ago(3), pendingHintAt: ago(1) })], NOW))
        .toEqual([{ connectionId: 'a', stream: 'detections' }]);
    });
    it('an unacked hint older than a sync >= 5 min ago -> due (its rerun may have coalesced away)', () => {
      expect(selectDueStreams([row({ ...base, lastDetectionSyncAt: ago(6), pendingHintAt: ago(7) })], NOW))
        .toEqual([{ connectionId: 'a', stream: 'detections' }]);
    });
    it('an unacked hint older than a sync < 5 min ago -> not due (the run that saw it queued the rerun)', () => {
      expect(selectDueStreams([row({ ...base, lastDetectionSyncAt: ago(2), pendingHintAt: ago(3) })], NOW)).toEqual([]);
    });
    it('no hint -> interval only', () => {
      expect(selectDueStreams([row({ ...base, lastDetectionSyncAt: ago(3), pendingHintAt: null })], NOW)).toEqual([]);
    });
  });
});

describe('enqueueEdrSync', () => {
  it('uses a separate job id per stream', async () => {
    expect(edrSyncJobId('inventory', 'x')).toBe('edr-inventory-x');
    expect(edrSyncJobId('detections', 'x')).toBe('edr-detections-x');
    await enqueueEdrSync('x', 'detections');
    expect(m.enqueueOrReplaceStale).toHaveBeenCalledWith(
      expect.anything(), 'sync-detections', 'edr-detections-x',
      { type: 'sync-detections', connectionId: 'x' }, expect.anything(), expect.any(String),
    );
  });
});

describe('syncEdrInventory', () => {
  it('enriches an endpoint in the run that first stores it, ahead of the stalest known ones', async () => {
    // Live 2026-10-08: without this, a newly mapped company showed health/online/last-seen
    // as unknown until the NEXT inventory run (an hour later by default).
    executeRows = [
      { tenant_id: 't-mapped', vendor_endpoint_id: 'old-stale', rn: 1 },
      { tenant_id: 't-mapped', vendor_endpoint_id: 'old-fresh', rn: 2 },
    ];
    m.listEndpoints.mockImplementation(async () => [
      { vendorEndpointId: 'new-1' }, { vendorEndpointId: 'old-stale' }, { vendorEndpointId: 'old-fresh' },
    ]);
    await syncEdrInventory(CONNECTION_ID);
    expect(m.enrichEndpoints).toHaveBeenCalledTimes(1);
    expect(m.enrichEndpoints.mock.calls[0]![2]).toEqual(['new-1', 'old-stale', 'old-fresh']);
  });

  it('plans the cadence with the adapter\'s capabilities.estimatedCalls, else the DEFAULT_ESTIMATED_CALLS (A2)', async () => {
    // Default estimates: 2 tenants fit the 10 req/s budget at the floor intervals.
    await syncEdrInventory(CONNECTION_ID);
    expect(lastConnectionUpdate()?.payload).toMatchObject({
      effectiveInventoryIntervalMinutes: 60, effectiveDetectionIntervalMinutes: 5,
    });
    // A heavy declared estimate must lengthen the inventory interval: the declared value is the one planned with.
    m.caps = { estimatedCalls: { perTenantDetection: 1, perTenantInventory: 100_000, perConnectionOverhead: 2 } };
    updatePayloads.length = 0;
    await syncEdrInventory(CONNECTION_ID);
    const heavy = lastConnectionUpdate()!.payload as { effectiveInventoryIntervalMinutes: number };
    expect(heavy.effectiveInventoryIntervalMinutes).toBeGreaterThan(60);
  });

  it('passes strictUnique to the matcher only for adapters without mac/serial identifiers (A3)', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(m.matchEdrEndpoints.mock.calls[0]![2]).toEqual({ strictUnique: false });
    m.caps = { endpointIdentifiers: ['hostname', 'fqdn'] };
    await syncEdrInventory(CONNECTION_ID);
    expect(m.matchEdrEndpoints.mock.calls[1]![2]).toEqual({ strictUnique: true });
  });

  it('exports DEFAULT_ESTIMATED_CALLS unchanged from the pre-A2 literal', () => {
    expect(DEFAULT_ESTIMATED_CALLS).toEqual({ perTenantDetection: 1, perTenantInventory: 3, perConnectionOverhead: 2 });
  });

  it('never writes capabilities_snapshot (only a connection test does)', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(lastConnectionUpdate()?.payload).toBeDefined();
    expect(updatePayloads.some((u) => 'capabilitiesSnapshot' in u.payload)).toBe(false);
  });

  it('vendor calls run outside any db context and no db call happens between phase 1 and phase 3', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(fetchDepths.length).toBeGreaterThan(0);
    expect(fetchDepths.every((d) => d === 0)).toBe(true);
    // 2 txs total: load (tx-begin) then persist (tx-begin); the vendor fetch sits between with no db event.
    const begins = events.map((e, i) => (e === 'tx-begin' ? i : -1)).filter((i) => i >= 0);
    expect(begins).toHaveLength(2);
    expect(events.slice(begins[0]! + 1, begins[1]!).every((e) => e === 'execute')).toBe(true);
    expect(m.upsertTenants).toHaveBeenCalled();
    const upd = lastConnectionUpdate();
    expect(upd?.payload).toMatchObject({
      lastInventorySyncStatus: 'success', status: 'connected', lastSyncTenants: 2,
      lastSyncUnmappedTenants: 1, lastSyncEndpoints: 1, lastSyncLinkedEndpoints: 1,
      effectiveInventoryIntervalMinutes: 60, effectiveDetectionIntervalMinutes: 5,
    });
  });

  it('a tenant failing with scope tenant does not fail the job; others persist; connection stays connected (Review Focus 3)', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listTenants.mockResolvedValue([vt('v-mapped'), vt('v-mapped2')]);
    m.listEndpoints.mockImplementation(async (_c: unknown, t: { vendorTenantId: string }) => {
      if (t.vendorTenantId === 'v-mapped') throw new FakeEdrError('permission denied for company', { code: 'permission', reauth: false, scope: 'tenant' });
      return [{ vendorEndpointId: 'e2' }];
    });
    m.persistInventory.mockResolvedValue({ endpoints: 1, failedTenants: 1 });
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string; ok: boolean }>;
    expect(results.find((r) => r.vendorTenantId === 'v-mapped')).toMatchObject({ ok: false });
    expect(results.find((r) => r.vendorTenantId === 'v-mapped2')).toMatchObject({ ok: true });
    const upd = lastConnectionUpdate()!.payload;
    expect(upd).toMatchObject({ status: 'connected', lastInventorySyncStatus: 'partial', lastSyncFailedTenants: 1 });
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
  });

  it('a connection-scope reauth error marks reauth_required and throws UnrecoverableError on the FIRST attempt', async () => {
    m.listTenants.mockRejectedValue(new FakeEdrError('bad key', { code: 'unauthorized', reauth: true, scope: 'connection' }));
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBeInstanceOf(UnrecoverableError);
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required' && u.payload.lastInventorySyncStatus === 'error')).toBe(true);
    expect(m.upsertTenants).not.toHaveBeenCalled();
  });

  it.each(['rate_budget_exhausted', 'rate_limited'])('%s is retried by BullMQ and never marks reauth_required', async (code) => {
    const err = new FakeEdrError('slow down', { code, reauth: false, scope: 'connection' });
    m.listTenants.mockRejectedValue(err);
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBe(err);
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
    expect(updatePayloads.some((u) => u.payload.lastInventorySyncStatus === 'error')).toBe(false);
    expect(m.persistInventory).not.toHaveBeenCalled();
  });

  it('fence moved during phase 2 (credentials PATCHed) -> nothing written, no throw', async () => {
    reReadRow = { ...BASE_ROW, credentialsEncrypted: 'enc-rotated' };
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
    expect(m.upsertTenants).not.toHaveBeenCalled();
    expect(m.persistInventory).not.toHaveBeenCalled();
    expect(lastConnectionUpdate()).toBeUndefined();
  });

  it('unmapped tenants are counted via countEndpoints and never have endpoints fetched', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(m.countEndpoints).toHaveBeenCalledTimes(1);
    expect(m.listEndpoints).toHaveBeenCalledTimes(1);
    expect(m.listEndpoints.mock.calls[0]![1]).toMatchObject({ vendorTenantId: 'v-mapped' });
    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string; value: { endpoints: unknown[]; count?: number } }>;
    expect(results.find((r) => r.vendorTenantId === 'v-un')!.value).toMatchObject({ endpoints: [], count: 7 });
  });

  it('nudges connection health only when a terminal failure is recorded (W4)', async () => {
    m.listTenants.mockRejectedValue(new Error('vendor 503'));
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toThrow('vendor 503');
    expect(nudgeConnectionHealth).not.toHaveBeenCalled();

    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: true })).rejects.toThrow('vendor 503');
    expect(nudgeConnectionHealth).toHaveBeenCalledTimes(1);
    expect(nudgeConnectionHealth).toHaveBeenCalledWith('edr');
  });

  it('nudges connection health on a mid-retry reauth failure (W4)', async () => {
    m.listTenants.mockRejectedValue(new FakeEdrError('bad key', { code: 'unauthorized', reauth: true, scope: 'connection' }));
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBeInstanceOf(UnrecoverableError);
    expect(nudgeConnectionHealth).toHaveBeenCalledWith('edr');
  });

  it('an earlier attempt failure leaves status running; the final attempt records error', async () => {
    m.listTenants.mockRejectedValue(new Error('vendor 503'));
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toThrow('vendor 503');
    expect(updatePayloads.some((u) => u.payload.lastInventorySyncStatus === 'error')).toBe(false);
    expect(updatePayloads.some((u) => u.payload.lastInventorySyncStatus === 'running')).toBe(true);

    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: true })).rejects.toThrow('vendor 503');
    const rec = updatePayloads.find((u) => u.payload.lastInventorySyncStatus === 'error')!;
    expect(rec.depth).toBeGreaterThan(0);
    expect(rec.payload.status).toBeUndefined();
  });

  it('retries phase 3 on a 40P01 deadlock, re-reading the fence each time', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    m.persistInventory.mockRejectedValueOnce(deadlock).mockRejectedValueOnce(deadlock);
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
    expect(m.persistInventory).toHaveBeenCalledTimes(3);
    expect(events.filter((e) => e === 'for-update')).toHaveLength(3);
    expect(m.listTenants).toHaveBeenCalledTimes(1);
    expect(lastConnectionUpdate()!.payload).toMatchObject({ lastInventorySyncStatus: 'success' });
  });

  it('gives up after 3 deadlock retries and rethrows; non-deadlock errors are not retried', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    m.persistInventory.mockRejectedValue(deadlock);
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBe(deadlock);
    expect(m.persistInventory).toHaveBeenCalledTimes(4);

    m.persistInventory.mockReset();
    const other = new Error('boom');
    m.persistInventory.mockRejectedValue(other);
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBe(other);
    expect(m.persistInventory).toHaveBeenCalledTimes(1);
  });
});

describe('per-tenant host: this run\'s, validated, never the stored one (#8169)', () => {
  const OLD = 'https://eu1.gravityzone.bitdefender.com';
  const FRESH = 'https://us2.gravityzone.bitdefender.com';
  const refsSeen = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => c[1]);
  const inventoryResults = () => m.persistInventory.mock.calls[0]![2] as Array<Record<string, unknown> & { vendorTenantId: string }>;

  beforeEach(() => {
    tenantRows = [{ ...MAPPED, apiHost: OLD }, { ...MAPPED2, apiHost: OLD }, { ...UNMAPPED, apiHost: OLD }];
    m.caps = { detectionStatusModel: 'reread_open_on_inventory' };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-mapped', [{ vendorDetectionId: 'a', vendorKind: 'incident' }]]]));
  });

  it('a tenant that moved region is read at its fresh host, in every call of the run', async () => {
    m.listTenants.mockResolvedValue([{ ...vt('v-mapped'), apiHost: FRESH }, { ...vt('v-un'), apiHost: FRESH }]);
    await syncEdrInventory(CONNECTION_ID);
    expect(refsSeen(m.listEndpoints)).toEqual([{ vendorTenantId: 'v-mapped', apiHost: FRESH }]);
    expect(refsSeen(m.enrichEndpoints)).toEqual([{ vendorTenantId: 'v-mapped', apiHost: FRESH }]);
    expect(refsSeen(m.rereadDetectionStatus)).toEqual([{ vendorTenantId: 'v-mapped', apiHost: FRESH }]);
    expect(refsSeen(m.countEndpoints)).toEqual([{ vendorTenantId: 'v-un', apiHost: FRESH }]);
  });

  it('a vendor that lists no host gets null, not the stored host', async () => {
    m.listTenants.mockResolvedValue([vt('v-mapped')]);
    await syncEdrInventory(CONNECTION_ID);
    expect(refsSeen(m.listEndpoints)).toEqual([{ vendorTenantId: 'v-mapped', apiHost: null }]);
  });

  it.each([
    ['another domain', 'https://us2.gravityzone.bitdefender.com.evil.example'],
    ['plain http', 'http://us2.gravityzone.bitdefender.com'],
    ['an IP literal', 'https://127.0.0.1'],
  ])('a rejected host (%s) fails that tenant only, with no call for it at any host', async (_label, bad) => {
    m.listTenants.mockResolvedValue([
      { ...vt('v-mapped'), apiHost: bad }, { ...vt('v-mapped2'), apiHost: FRESH }, { ...vt('v-un'), apiHost: bad },
    ]);
    await syncEdrInventory(CONNECTION_ID);
    for (const fn of [m.listEndpoints, m.enrichEndpoints, m.rereadDetectionStatus, m.countEndpoints]) {
      expect(refsSeen(fn).every((r) => (r as { vendorTenantId: string }).vendorTenantId === 'v-mapped2')).toBe(true);
    }
    expect(refsSeen(m.listEndpoints)).toEqual([{ vendorTenantId: 'v-mapped2', apiHost: FRESH }]);
    const byId = new Map(inventoryResults().map((r) => [r.vendorTenantId, r]));
    for (const id of ['v-mapped', 'v-un']) {
      expect(byId.get(id)).toEqual({ vendorTenantId: id, ok: false, scope: 'tenant', error: expect.stringMatching(/^api_host rejected/) });
    }
    expect(byId.get('v-mapped2')).toMatchObject({ ok: true });
    // Phase 3 ran, so upsertTenants stored the hosts.
    expect(m.persistTenantHosts).not.toHaveBeenCalled();
  });

  describe('when every tenant failed, Phase 3 does not run, but the stored hosts still move', () => {
    // The detection stream and response actions call the STORED host.
    it('a rejected host is cleared and a moved one replaced, then the run fails as before', async () => {
      m.listTenants.mockResolvedValue([{ ...vt('v-mapped'), apiHost: 'http://evil.example' }, { ...vt('v-mapped2'), apiHost: FRESH }]);
      m.listEndpoints.mockRejectedValue(new FakeEdrError('down', { code: 'vendor_error', reauth: false, scope: 'tenant' }));
      await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/^All 2 tenant fetch\(es\) failed: api_host rejected/);
      expect(m.persistTenantHosts).toHaveBeenCalledTimes(1);
      // The unlisted tenant (v-un) keeps its host: this run says nothing about it.
      expect(m.persistTenantHosts.mock.calls[0]![1]).toEqual([
        { tenantId: 't-mapped', apiHost: null }, { tenantId: 't-mapped2', apiHost: FRESH },
      ]);
      expect(events).toContain('hosts@1');
      expect(m.upsertTenants).not.toHaveBeenCalled();
      expect(m.persistInventory).not.toHaveBeenCalled();
      expect(updatePayloads.some((u) => u.payload.lastInventorySyncStatus === 'error')).toBe(true);
    });

    it('a failing host write is logged, and the run still records why its tenants failed', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      m.listTenants.mockResolvedValue([{ ...vt('v-mapped'), apiHost: 'http://evil.example' }]);
      m.persistTenantHosts.mockRejectedValueOnce(new Error('connection terminated'));
      await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/^All 1 tenant fetch\(es\) failed: api_host rejected/);
      const recorded = updatePayloads.find((u) => u.payload.lastInventorySyncStatus === 'error')!.payload;
      expect(recorded.lastInventorySyncError).toMatch(/^All 1 tenant fetch\(es\) failed/);
      expect(error.mock.calls.filter((c) => String(c[0]).includes(CONNECTION_ID) && String(c[0]).includes('hosts'))).toHaveLength(1);
      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'connection terminated' }));
    });

    it('nothing is written when no host changed, or when the connection changed mid-fetch (the fence)', async () => {
      m.listTenants.mockResolvedValue([{ ...vt('v-mapped'), apiHost: OLD }]);
      m.listEndpoints.mockRejectedValue(new Error('down'));
      await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/All 1/);
      expect(m.persistTenantHosts).not.toHaveBeenCalled();

      m.listTenants.mockResolvedValue([{ ...vt('v-mapped'), apiHost: FRESH }]);
      reReadRow = { ...BASE_ROW, credentialsEncrypted: 'rotated' };
      await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/All 1/);
      expect(m.persistTenantHosts).not.toHaveBeenCalled();
    });
  });
});

describe('auto-map skips a vendor tenant another connection maps (#8169)', () => {
  it('says so once, with the count only, and nothing when none was skipped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('another connection'));
    await syncEdrInventory(CONNECTION_ID);
    expect(lines()).toEqual([]);
    m.autoMapEdrTenants.mockResolvedValue({ mapped: 0, suggestions: [], skippedClaimed: 2 });
    await syncEdrInventory(CONNECTION_ID);
    expect(lines()).toEqual([expect.stringContaining('2 tenant(s)')]);
  });
});

describe('reread_open_on_inventory (A5)', () => {
  const REREAD = { detectionStatusModel: 'reread_open_on_inventory' };
  const ref = (id: string) => ({ vendorDetectionId: id, vendorKind: 'incident', vendorRef: `sha-${id}`, groupKey: `g-${id}` });
  const update = (id: string) => ({
    vendorDetectionId: id, vendorKind: 'incident', status: 'false_positive', vendorStatus: 'ConfirmedBenign/None', severity: 'low',
    vendorSeverity: 'Unwanted', resolvedAt: new Date('2026-10-01T00:00:00Z'), lastVendorUpdateAt: null,
  });

  it('a delta_with_updates adapter (GravityZone) loads nothing and makes no re-read call', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(m.loadOpenDetectionRefs).not.toHaveBeenCalled();
    expect(m.rereadDetectionStatus).not.toHaveBeenCalled();
    expect(m.applyDetectionStatusUpdates).not.toHaveBeenCalled();
  });

  it('loads open rows for MAPPED tenants only, capped by rereadOpenPerRun (default 20), and passes them to the adapter', async () => {
    m.caps = { ...REREAD };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-mapped', [ref('a'), ref('b')]]]));
    await syncEdrInventory(CONNECTION_ID);
    const [, connId, tenantIds, cap] = m.loadOpenDetectionRefs.mock.calls[0]!;
    expect(connId).toBe(CONNECTION_ID);
    expect(tenantIds).toEqual(['t-mapped']);
    expect(cap).toBe(20);
    expect(m.rereadDetectionStatus).toHaveBeenCalledTimes(1);
    expect(m.rereadDetectionStatus.mock.calls[0]![2]).toEqual([ref('a'), ref('b')]);

    m.caps = { ...REREAD, rereadOpenPerRun: 5 };
    await syncEdrInventory(CONNECTION_ID);
    expect(m.loadOpenDetectionRefs.mock.calls[1]![3]).toBe(5);
  });

  it('the re-read runs in Phase 2 (outside any db context) and its updates are applied in Phase 3 scoped to the tenant row and org', async () => {
    m.caps = { ...REREAD };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-mapped', [ref('a'), ref('b')]]]));
    m.rereadDetectionStatus.mockImplementation(async () => { fetchDepths.push(contextDepth); return [update('a')]; });
    await syncEdrInventory(CONNECTION_ID);
    expect(fetchDepths.every((d) => d === 0)).toBe(true);
    expect(m.applyDetectionStatusUpdates).toHaveBeenCalledTimes(1);
    const [, o] = m.applyDetectionStatusUpdates.mock.calls[0]!;
    expect(o).toMatchObject({ connectionId: CONNECTION_ID, tenantId: 't-mapped', orgId: 'org-1' });
    expect(o.updates).toEqual([update('a')]);
    // 'b' was asked about and omitted -> rotated (not closed) by the writer
    expect(o.attempted).toEqual([
      { vendorDetectionId: 'a', vendorKind: 'incident' }, { vendorDetectionId: 'b', vendorKind: 'incident' },
    ]);
  });

  it('a throwing re-read fails THAT tenant\'s inventory (skip semantics): nothing is applied for it, the other tenant persists', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listTenants.mockResolvedValue([vt('v-mapped'), vt('v-mapped2')]);
    m.caps = { ...REREAD };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-mapped', [ref('a')]], ['t-mapped2', [ref('z')]]]));
    m.rereadDetectionStatus.mockImplementation(async (_c: unknown, t: { vendorTenantId: string }) => {
      if (t.vendorTenantId === 'v-mapped') throw new FakeEdrError('forbidden', { code: 'forbidden', reauth: false, scope: 'tenant' });
      return [update('z')];
    });
    m.persistInventory.mockResolvedValue({ endpoints: 1, failedTenants: 1 });
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string; ok: boolean }>;
    expect(results.find((r) => r.vendorTenantId === 'v-mapped')).toMatchObject({ ok: false });
    expect(m.applyDetectionStatusUpdates).toHaveBeenCalledTimes(1);
    expect(m.applyDetectionStatusUpdates.mock.calls[0]![1]).toMatchObject({ tenantId: 't-mapped2' });
  });

  it('a connection-scope error from the re-read fails the whole run like any other connection error', async () => {
    m.caps = { ...REREAD };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-mapped', [ref('a')]]]));
    m.rereadDetectionStatus.mockRejectedValue(new FakeEdrError('bad key', { code: 'auth', reauth: true, scope: 'connection' }));
    await expect(syncEdrInventory(CONNECTION_ID)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(m.applyDetectionStatusUpdates).not.toHaveBeenCalled();
  });

  describe('closed updates need the capability (#8169)', () => {
    const closed = (id: string) => ({
      kind: 'closed', vendorDetectionId: id, vendorKind: 'incident', status: 'resolved', vendorStatus: 'gone', resolvedAt: new Date('2026-10-01T00:00:00Z'),
    });
    let warn: MockInstance<typeof console.warn>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      tenantRows = [MAPPED, MAPPED2];
      m.listTenants.mockResolvedValue([vt('v-mapped'), vt('v-mapped2')]);
      m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-mapped', [ref('a'), ref('b')]], ['t-mapped2', [ref('z')]]]));
      m.rereadDetectionStatus.mockImplementation(async (_c: unknown, t: { vendorTenantId: string }) =>
        (t.vendorTenantId === 'v-mapped' ? [update('a'), closed('b')] : [closed('z')]));
    });
    const dropWarnings = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('closesAbsentDetections'));

    it('an adapter that does not declare it: closed updates are dropped, the rest apply, one warning with counts only', async () => {
      m.caps = { ...REREAD };
      // A deadlock retry re-runs Phase 3; the warning must still be said once per run.
      m.persistInventory.mockRejectedValueOnce(Object.assign(new Error('deadlock'), { code: '40P01' })).mockResolvedValue({ endpoints: 1, failedTenants: 0 });
      await syncEdrInventory(CONNECTION_ID);
      const applied = m.applyDetectionStatusUpdates.mock.calls.map((c) => c[1] as { tenantId: string; updates: unknown[]; attempted: unknown[] });
      expect(applied.map((a) => [a.tenantId, a.updates])).toEqual([['t-mapped', [update('a')]], ['t-mapped2', []]]);
      // Still attempted, so the writer rotates them like any ref the adapter had no answer for.
      expect(applied[0]!.attempted).toHaveLength(2);
      expect(applied[1]!.attempted).toHaveLength(1);
      expect(dropWarnings()).toEqual([expect.stringMatching(/dropped 2 closed update\(s\) for 2 tenant\(s\)/)]);
      expect(dropWarnings()[0]).not.toMatch(/v-mapped|sha-|gone/);
    });

    it('an adapter that declares it: closed updates reach the writer, no warning', async () => {
      m.caps = { ...REREAD, closesAbsentDetections: true };
      await syncEdrInventory(CONNECTION_ID);
      expect(m.applyDetectionStatusUpdates.mock.calls.map((c) => (c[1] as { updates: unknown[] }).updates))
        .toEqual([[update('a'), closed('b')], [closed('z')]]);
      expect(dropWarnings()).toEqual([]);
    });
  });

  it('a tenant with no open rows makes no re-read call', async () => {
    m.caps = { ...REREAD };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map());
    await syncEdrInventory(CONNECTION_ID);
    expect(m.rereadDetectionStatus).not.toHaveBeenCalled();
    expect(m.applyDetectionStatusUpdates).not.toHaveBeenCalled();
  });
});

describe('syncEdrDetections', () => {
  it('only mapped tenants are fetched, with their cursor; unmapped never are', async () => {
    await syncEdrDetections(CONNECTION_ID);
    expect(m.listDetections).toHaveBeenCalledTimes(1);
    expect(m.listDetections.mock.calls[0]![1]).toMatchObject({ vendorTenantId: 'v-mapped' });
    expect(m.listDetections.mock.calls[0]![2]).toBe('c0');
    expect(fetchDepths.every((d) => d === 0)).toBe(true);
    expect(m.persistDetections).toHaveBeenCalled();
    expect(lastConnectionUpdate()!.payload).toMatchObject({ lastDetectionSyncStatus: 'success' });
  });

  it('passes the SAME runCache Map to listDetections for every tenant in a run', async () => {
    tenantRows = [MAPPED, MAPPED2];
    await syncEdrDetections(CONNECTION_ID);
    expect(m.buildEdrAdapterContext).toHaveBeenCalledTimes(1);
    expect(m.listDetections).toHaveBeenCalledTimes(2);
    const caches = m.listDetections.mock.calls.map((c) => (c[0] as { runCache: unknown }).runCache);
    expect(caches[0]).toBe(RUN_CACHE);
    expect(caches[1]).toBe(caches[0]);
  });

  it('a tenant-scope failure does not fail the run; rate_limited at connection scope does and advances nothing', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listDetections.mockImplementation(async (_c: unknown, t: { vendorTenantId: string }) => {
      if (t.vendorTenantId === 'v-mapped') throw new FakeEdrError('denied', { code: 'permission', reauth: false, scope: 'tenant' });
      return { detections: [], cursor: 'c1', warnings: [] };
    });
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
    const results = m.persistDetections.mock.calls[0]![2] as Array<{ ok: boolean }>;
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);

    m.persistDetections.mockClear();
    const limited = new FakeEdrError('429', { code: 'rate_limited', reauth: false, scope: 'connection' });
    m.listDetections.mockRejectedValue(limited);
    await expect(syncEdrDetections(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBe(limited);
    expect(m.persistDetections).not.toHaveBeenCalled();
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
  });

  it('fence moved -> nothing written', async () => {
    reReadRow = { ...BASE_ROW, baseUrl: 'https://other.gravityzone.bitdefender.com' };
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
    expect(m.persistDetections).not.toHaveBeenCalled();
  });
});

describe('phase-3 per-tenant fence (review #1)', () => {
  const REMAPPED = { ...MAPPED, orgId: 'org-NEW' };

  it('inventory: a tenant remapped between phases is not persisted and the stream is re-enqueued', async () => {
    tenantRows = [MAPPED, MAPPED2];
    phase3TenantRows = [REMAPPED, MAPPED2];
    m.listTenants.mockResolvedValue([vt('v-mapped'), vt('v-mapped2')]);
    await syncEdrInventory(CONNECTION_ID);
    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string }>;
    expect(results.map((r) => r.vendorTenantId)).toEqual(['v-mapped2']);
    expect(m.enqueueOrReplaceStale).toHaveBeenCalledWith(
      expect.anything(), 'sync-inventory', `edr-inventory-${CONNECTION_ID}-rerun`,
      expect.anything(), expect.anything(), expect.any(String),
    );
    // NOT the running job's own id: enqueueOrReplaceStale returns an ACTIVE job unchanged, so
    // re-using it would queue nothing (review finding).
    expect(m.enqueueOrReplaceStale.mock.calls.map((c) => c[2])).not.toContain(`edr-inventory-${CONNECTION_ID}`);
  });

  it('inventory: unchanged tenants are all persisted and nothing is re-enqueued', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listTenants.mockResolvedValue([vt('v-mapped'), vt('v-mapped2')]);
    await syncEdrInventory(CONNECTION_ID);
    expect((m.persistInventory.mock.calls[0]![2] as unknown[]).length).toBe(2);
    expect(m.enqueueOrReplaceStale).not.toHaveBeenCalled();
  });

  it('inventory: a tenant auto-mapped in phase 3 (was unmapped in phase 1) is dropped too', async () => {
    phase3TenantRows = [MAPPED, { ...UNMAPPED, orgId: 'org-auto' }];
    await syncEdrInventory(CONNECTION_ID);
    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string }>;
    expect(results.map((r) => r.vendorTenantId)).toEqual(['v-mapped']);
    expect(m.enqueueOrReplaceStale).toHaveBeenCalledTimes(1);
  });

  it('detections: a remapped org OR a reset cursor drops that tenant; the other persists; re-enqueued', async () => {
    const A = { ...MAPPED, id: 'a', vendorTenantId: 'va', detectionCursor: 'c0' };
    const B = { ...MAPPED, id: 'b', vendorTenantId: 'vb', detectionCursor: 'c0' };
    const C = { ...MAPPED, id: 'c', vendorTenantId: 'vc', detectionCursor: 'c0' };
    tenantRows = [A, B, C];
    phase3TenantRows = [{ ...A, orgId: 'org-NEW' }, { ...B, detectionCursor: null }, C];
    await syncEdrDetections(CONNECTION_ID);
    const results = m.persistDetections.mock.calls[0]![2] as Array<{ vendorTenantId: string }>;
    expect(results.map((r) => r.vendorTenantId)).toEqual(['vc']);
    expect(m.enqueueOrReplaceStale).toHaveBeenCalledWith(
      expect.anything(), 'sync-detections', `edr-detections-${CONNECTION_ID}-rerun`,
      expect.anything(), expect.anything(), expect.any(String),
    );
  });

  it('detections: unchanged tenants persist and nothing is re-enqueued; an enqueue failure does not fail the run', async () => {
    await syncEdrDetections(CONNECTION_ID);
    expect(m.enqueueOrReplaceStale).not.toHaveBeenCalled();
    phase3TenantRows = [{ ...MAPPED, orgId: 'org-NEW' }];
    m.enqueueOrReplaceStale.mockRejectedValue(new Error('redis down'));
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
  });
});

describe('W03 PR-B: push hints coordinate with the detections run', () => {
  const SNAP = { members: ['t:v-mapped'], hints: [{ vendorTenantId: 'v-mapped' }], markerAt: '2026-10-16 10:00:00.123456+00' };
  const rerunCalls = () => m.enqueueOrReplaceStale.mock.calls.filter((c) => c[2] === `edr-detections-${CONNECTION_ID}-rerun`);

  it('snapshots BEFORE the vendor fetch and acks that exact snapshot only AFTER Phase 3, outside any DB context', async () => {
    h.readEdrHints.mockResolvedValue(SNAP);
    await syncEdrDetections(CONNECTION_ID);
    expect(h.readEdrHints).toHaveBeenCalledWith(CONNECTION_ID, null);
    expect(h.readEdrHints.mock.invocationCallOrder[0]!).toBeLessThan(m.listDetections.mock.invocationCallOrder[0]!);
    expect(h.ackEdrHints).toHaveBeenCalledTimes(1);
    expect(h.ackEdrHints).toHaveBeenCalledWith(CONNECTION_ID, SNAP, null);
    expect(h.ackEdrHints.mock.invocationCallOrder[0]!).toBeGreaterThan(m.persistDetections.mock.invocationCallOrder[0]!);
    expect(hintDepths.ack).toEqual([0]);
    expect(hintDepths.read).toEqual([0]);
    expect(rerunCalls()).toEqual([]);
  });

  it('a hint that arrived mid-run (marker survives the CAS) -> exactly one rerun enqueue', async () => {
    h.readEdrHints.mockResolvedValue(SNAP);
    h.ackEdrHints.mockResolvedValue({ stillPending: true });
    await syncEdrDetections(CONNECTION_ID);
    expect(rerunCalls()).toHaveLength(1);
  });

  it('still pending AND a dropped tenant -> still one rerun enqueue', async () => {
    h.ackEdrHints.mockResolvedValue({ stillPending: true });
    phase3TenantRows = [{ ...MAPPED, orgId: 'org-NEW' }];
    await syncEdrDetections(CONNECTION_ID);
    expect(rerunCalls()).toHaveLength(1);
  });

  it('a failed run never acks (the hint survives for the next run)', async () => {
    m.listDetections.mockRejectedValue(new FakeEdrError('boom', { code: 'upstream_error', reauth: false, scope: 'operation' }));
    h.readEdrHints.mockResolvedValue(SNAP);
    await syncEdrDetections(CONNECTION_ID, { isFinalAttempt: false }).catch(() => {});
    expect(h.ackEdrHints).not.toHaveBeenCalled();
  });

  it('a fence trip (nothing persisted) never acks', async () => {
    h.readEdrHints.mockResolvedValue(SNAP);
    reReadRow = { ...BASE_ROW, isActive: false };
    await syncEdrDetections(CONNECTION_ID);
    expect(m.persistDetections).not.toHaveBeenCalled();
    expect(h.ackEdrHints).not.toHaveBeenCalled();
  });

  it('a snapshot read failure does not fail the run and skips the ack', async () => {
    h.readEdrHints.mockRejectedValue(new Error('db blip'));
    await syncEdrDetections(CONNECTION_ID);
    expect(m.persistDetections).toHaveBeenCalled();
    expect(h.ackEdrHints).not.toHaveBeenCalled();
    expect(lastConnectionUpdate()!.payload).toMatchObject({ lastDetectionSyncStatus: 'success' });
  });

  it('an ack failure keeps the sync result (the marker stays; sync-all picks it up)', async () => {
    h.readEdrHints.mockResolvedValue(SNAP);
    h.ackEdrHints.mockRejectedValue(new Error('db blip'));
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
    expect(lastConnectionUpdate()!.payload).toMatchObject({ lastDetectionSyncStatus: 'success' });
  });

  it('the inventory stream never reads or acks hints', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(h.readEdrHints).not.toHaveBeenCalled();
    expect(h.ackEdrHints).not.toHaveBeenCalled();
  });

  it('sync-all: a pending hint newer than the last detection sync enqueues detections inside the interval', async () => {
    const recent = new Date(Date.now() - 60_000);
    connectionRow = {
      ...BASE_ROW, lastInventorySyncAt: recent, lastDetectionSyncAt: recent,
      pendingHintAt: new Date(Date.now() - 10_000),
    };
    await __testOnly.processSyncAll();
    const det = m.enqueueOrReplaceStale.mock.calls.filter((c) => c[1] === 'sync-detections');
    expect(det.map((c) => c[2])).toEqual([`edr-detections-${CONNECTION_ID}`]);

    m.enqueueOrReplaceStale.mockClear();
    connectionRow = { ...connectionRow, pendingHintAt: null };
    await __testOnly.processSyncAll();
    expect(m.enqueueOrReplaceStale.mock.calls.filter((c) => c[1] === 'sync-detections')).toEqual([]);
  });
});

describe('a connection-level fence trip releases the running status (review)', () => {
  const lastStatusWrite = (key: string) => [...updatePayloads].reverse().find((u) => key in u.payload)?.payload;

  it('inventory: deactivated mid-fetch -> nothing persisted, status restored from running to its prior value', async () => {
    connectionRow = { ...BASE_ROW, lastInventorySyncStatus: 'success', lastInventorySyncError: null };
    reReadRow = { ...BASE_ROW, isActive: false };
    await syncEdrInventory(CONNECTION_ID);
    expect(m.persistInventory).not.toHaveBeenCalled();
    expect(lastStatusWrite('lastInventorySyncStatus')).toMatchObject({ lastInventorySyncStatus: 'success', lastInventorySyncError: null });
  });

  it('detections: re-credentialled mid-fetch -> status restored, prior error kept', async () => {
    connectionRow = { ...BASE_ROW, lastDetectionSyncStatus: 'partial', lastDetectionSyncError: '1 tenant(s) failed to sync' };
    reReadRow = { ...BASE_ROW, credentialsEncrypted: 'enc-rotated' };
    await syncEdrDetections(CONNECTION_ID);
    expect(m.persistDetections).not.toHaveBeenCalled();
    expect(lastStatusWrite('lastDetectionSyncStatus')).toMatchObject({
      lastDetectionSyncStatus: 'partial', lastDetectionSyncError: '1 tenant(s) failed to sync',
    });
  });
});

describe('all tenants failed -> fail closed (H3)', () => {
  const tenantErr = (m_: string) => new FakeEdrError(m_, { code: 'permission', reauth: false, scope: 'tenant' });

  it('inventory: every fetch failing throws with the first tenant error; final attempt records error', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listTenants.mockResolvedValue([vt('v-mapped'), vt('v-mapped2')]);
    m.listEndpoints.mockRejectedValue(tenantErr('company denied'));
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: true })).rejects.toThrow('company denied');
    expect(m.persistInventory).not.toHaveBeenCalled();
    const rec = updatePayloads.find((u) => u.payload.lastInventorySyncStatus === 'error')!;
    expect(rec.payload.lastInventorySyncError).toContain('company denied');
    expect(updatePayloads.some((u) => u.payload.status === 'connected')).toBe(false);
  });

  it('inventory: zero tenants is not "all failed"', async () => {
    tenantRows = [];
    m.listTenants.mockResolvedValue([]);
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
    expect(m.persistInventory).toHaveBeenCalled();
  });

  it('detections: every fetch failing throws with the first tenant error; zero mapped tenants is fine', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listDetections.mockRejectedValue(tenantErr('incidents denied'));
    await expect(syncEdrDetections(CONNECTION_ID, { isFinalAttempt: true })).rejects.toThrow('incidents denied');
    expect(m.persistDetections).not.toHaveBeenCalled();
    expect(updatePayloads.find((u) => u.payload.lastDetectionSyncStatus === 'error')!.payload.lastDetectionSyncError)
      .toContain('incidents denied');

    tenantRows = [UNMAPPED];
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
  });
});

describe('detection warnings + skipped (M1, M3)', () => {
  it('page warnings make the connection partial with de-duplicated warnings as the error', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listDetections.mockImplementation(async () => ({ detections: [], cursor: 'c1', warnings: ['quarantine: API not enabled', 'x'] }));
    await syncEdrDetections(CONNECTION_ID);
    expect(lastConnectionUpdate()!.payload).toMatchObject({
      lastDetectionSyncStatus: 'partial',
      lastDetectionSyncError: 'quarantine: API not enabled; x',
    });
  });

  it('tenant failures and warnings combine', async () => {
    m.persistDetections.mockResolvedValue({ upserted: 0, failedTenants: 1, skipped: 0 });
    m.listDetections.mockImplementation(async () => ({ detections: [], cursor: 'c1', warnings: ['w1'] }));
    await syncEdrDetections(CONNECTION_ID);
    expect(lastConnectionUpdate()!.payload).toMatchObject({
      lastDetectionSyncStatus: 'partial',
      lastDetectionSyncError: '1 tenant(s) failed to sync; w1',
    });
  });

  it('skipped detections are warned about with the connection id and count only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    m.persistDetections.mockResolvedValue({ upserted: 0, failedTenants: 0, skipped: 3 });
    await syncEdrDetections(CONNECTION_ID);
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('skipped'));
    expect(line).toContain(CONNECTION_ID);
    expect(line).toContain('3');
    warn.mockRestore();
  });
});

describe('failure writes are fenced on the credential tuple (review #4)', () => {
  it('a stale job cannot flip a re-credentialled connection to reauth_required / error', async () => {
    reReadRow = { ...BASE_ROW, credentialsEncrypted: 'enc-rotated' };
    m.listTenants.mockRejectedValue(new FakeEdrError('bad key', { code: 'unauthorized', reauth: true, scope: 'connection' }));
    await expect(syncEdrInventory(CONNECTION_ID)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
    expect(updatePayloads.some((u) => u.payload.lastInventorySyncStatus === 'error')).toBe(false);

    m.listDetections.mockRejectedValue(new Error('vendor 503'));
    await expect(syncEdrDetections(CONNECTION_ID, { isFinalAttempt: true })).rejects.toThrow('vendor 503');
    expect(updatePayloads.some((u) => u.payload.lastDetectionSyncStatus === 'error')).toBe(false);
  });
});

describe('detections resilience + secret scrubbing (test gap)', () => {
  it('retries a 40P01 deadlock twice then succeeds: 3 persist calls, one connection write', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    m.persistDetections.mockRejectedValueOnce(deadlock).mockRejectedValueOnce(deadlock);
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
    expect(m.persistDetections).toHaveBeenCalledTimes(3);
    expect(updatePayloads.filter((u) => 'lastDetectionSyncAt' in u.payload)).toHaveLength(1);
    expect(m.listDetections).toHaveBeenCalledTimes(1);
  });

  it('never persists the decrypted credential, even when a vendor error echoes it', async () => {
    tenantRows = [MAPPED, MAPPED2];
    m.listDetections.mockImplementation(async (_c: unknown, t: { vendorTenantId: string }) => {
      if (t.vendorTenantId === 'v-mapped') throw new FakeEdrError(`bad auth ${SECRET_KEY} here`, { code: 'permission', reauth: false, scope: 'tenant' });
      return { detections: [], cursor: 'c1', warnings: [] };
    });
    await syncEdrDetections(CONNECTION_ID);
    const results = m.persistDetections.mock.calls[0]![2];
    expect(JSON.stringify(results)).not.toContain(SECRET_KEY);

    m.listTenants.mockRejectedValue(new Error(`GET failed with key=${SECRET_KEY}`));
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: true })).rejects.toThrow();
    expect(JSON.stringify(updatePayloads)).not.toContain(SECRET_KEY);
    expect(updatePayloads.find((u) => u.payload.lastInventorySyncStatus === 'error')).toBeDefined();
  });
});

// #8166 A6: Phase 4 runs after the Phase 3 commit, outside any db context, and
// can never fail the sync job or mark the connection errored.
describe('Phase 4 notifier wiring (#8166)', () => {
  it('detections: evaluateEdrAlerts runs after Phase 3, outside the db context', async () => {
    await syncEdrDetections(CONNECTION_ID);
    expect(m.evaluateEdrAlerts).toHaveBeenCalledWith(CONNECTION_ID, expect.objectContaining({ now: expect.any(Date) }));
    expect(events).toContain('alerts@0');
    expect(events.indexOf('alerts@0')).toBeGreaterThan(events.indexOf('for-update'));
  });

  it('detections: a fence trip (nothing persisted) publishes nothing', async () => {
    reReadRow = { ...BASE_ROW, baseUrl: 'https://other.gravityzone.bitdefender.com' };
    await syncEdrDetections(CONNECTION_ID);
    expect(m.evaluateEdrAlerts).not.toHaveBeenCalled();
  });

  it('detections: a throwing notifier never fails the job nor writes an error status', async () => {
    m.evaluateEdrAlerts.mockRejectedValueOnce(new Error('alert path down'));
    await expect(syncEdrDetections(CONNECTION_ID)).resolves.toBeUndefined();
    expect(updatePayloads.some((u) => u.payload.lastDetectionSyncStatus === 'error' || u.payload.status === 'error')).toBe(false);
  });

  it('inventory: evaluateEdrEndpointHealth runs after Phase 3; a throw never fails the job', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(m.evaluateEdrEndpointHealth).toHaveBeenCalledWith(CONNECTION_ID);
    expect(events).toContain('health@0');
    m.evaluateEdrEndpointHealth.mockRejectedValueOnce(new Error('down'));
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
  });

  it('sync-all tick runs the stale-tenant check; a throw there still enqueues due streams', async () => {
    m.evaluateEdrStaleTenants.mockRejectedValueOnce(new Error('redis down'));
    await expect(__testOnly.processSyncAll()).resolves.toEqual(expect.objectContaining({ queued: expect.any(Number) }));
    expect(m.evaluateEdrStaleTenants).toHaveBeenCalledTimes(1);
  });
});

describe('W03 (#8167): action status job', () => {
  it('has a stable per-connection job id and enqueues sync-action-status', async () => {
    expect(edrActionStatusJobId('x')).toBe('edr-action-status-x');
    await enqueueEdrActionStatus('x');
    expect(m.enqueueOrReplaceStale).toHaveBeenCalledWith(
      expect.anything(), 'sync-action-status', 'edr-action-status-x',
      { type: 'sync-action-status', connectionId: 'x' }, expect.anything(), expect.any(String),
    );
  });

  it('the worker routes sync-action-status to pollEdrActionStatus (never a sync stream)', async () => {
    await __testOnly.processJob({ type: 'sync-action-status', connectionId: 'c-9' }, true);
    expect(m.pollEdrActionStatus).toHaveBeenCalledWith('c-9', expect.any(Date));
    expect(m.listTenants).not.toHaveBeenCalled();
    expect(m.listDetections).not.toHaveBeenCalled();
  });

  it('sync-all enqueues an action-status job only for active connections that have open actions', async () => {
    // The open-actions scan returns this connection only.
    executeRows = [{ connection_id: CONNECTION_ID }];
    await __testOnly.processSyncAll();
    const statusCalls = m.enqueueOrReplaceStale.mock.calls.filter((c) => c[1] === 'sync-action-status');
    expect(statusCalls.map((c) => c[2])).toEqual([`edr-action-status-${CONNECTION_ID}`]);
    // The scan ran inside a system context.
    expect(events).toContain('execute');

    m.enqueueOrReplaceStale.mockClear();
    executeRows = [];
    await __testOnly.processSyncAll();
    expect(m.enqueueOrReplaceStale.mock.calls.filter((c) => c[1] === 'sync-action-status')).toEqual([]);
  });

  it('an action-status enqueue failure never fails the sync-all tick', async () => {
    executeRows = [{ connection_id: CONNECTION_ID }];
    m.enqueueOrReplaceStale.mockImplementation(async (_q: unknown, name: string) => {
      if (name === 'sync-action-status') throw new Error('redis down');
      return { id: 'job-1' };
    });
    await expect(__testOnly.processSyncAll()).resolves.toEqual(expect.objectContaining({ queued: expect.any(Number) }));
  });

  it('the inventory Phase 3 clears expired tenant licence denials for this connection', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(m.clearExpiredTenantDenials).toHaveBeenCalledWith(expect.anything(), CONNECTION_ID, expect.any(Date));
  });
});

// ---------------------------------------------------------------------------
// Emsisoft through the REAL sync job (W04 PR-A, Task A9): the real adapter + client + normalizer
// behind a fixture fetch; persistence is the mocked boundary (real rows: edrProviderSync.integration).
// ---------------------------------------------------------------------------
describe('Emsisoft through the real sync job (A9)', () => {
  const fxDir = join(__dirname, '..', 'services', 'edrProviders', 'emsisoft', '__fixtures__');
  const fx = (name: string) => readFileSync(join(fxDir, name), 'utf8');
  const WS1 = '00000000-0000-4000-8000-0000000000b1';
  const WS2 = '00000000-0000-4000-8000-0000000000b2';
  const D1 = '00000000-0000-4000-8000-0000000000d1';
  const D2 = '00000000-0000-4000-8000-0000000000d2';
  const INC = '00000000-0000-4000-8000-0000000000c1';
  const SHA1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709';
  const T1 = { id: 't-ws1', vendorTenantId: WS1, orgId: 'org-1', apiHost: null, detectionCursor: null };
  const T2 = { id: 't-ws2', vendorTenantId: WS2, orgId: 'org-2', apiHost: null, detectionCursor: null };
  const T2_UNMAPPED = { ...T2, orgId: null };

  type Reply = { status?: number; body: string };
  let routes: Record<string, Reply | Reply[]>;
  let paths: string[];
  const list = (data: unknown[]): Reply => ({ body: JSON.stringify({ data, totalCount: data.length }) });

  beforeEach(() => {
    paths = [];
    const counters: Record<string, number> = {};
    routes = {
      '/v1/account': { body: fx('account-partner.json') },
      '/v1/workspaces': list([{ guid: WS1, name: 'One' }, { guid: WS2, name: 'Two' }]),
    };
    m.real = emsisoftAdapter;
    connectionRow = { ...BASE_ROW, provider: 'emsisoft' };
    m.buildEdrAdapterContext.mockImplementation(() => ({
      creds: { apiKey: SECRET_KEY }, baseUrl: null, region: null, runCache: new Map(), limiter: { acquire: async () => {} },
      fetch: async (rawUrl: string) => {
        const path = new URL(rawUrl).pathname;
        paths.push(path);
        const route = routes[path];
        if (!route) throw new Error(`unrouted ${path}`);
        const i = (counters[path] = (counters[path] ?? -1) + 1);
        const r = Array.isArray(route) ? route[Math.min(i, route.length - 1)]! : route;
        return { status: r.status ?? 200, headers: new Headers(), text: async () => r.body };
      },
    }));
    m.listTenants.mockImplementation((...a: unknown[]) => emsisoftAdapter.listTenants(...(a as Parameters<typeof emsisoftAdapter.listTenants>)));
  });

  it('two workspaces, one mapped: endpoints (and their details) for the mapped one, only a COUNT for the other (D5)', async () => {
    tenantRows = [T1, T2_UNMAPPED];
    routes[`/v1/workspaces/${WS1}/devices`] = { body: fx('devices-page1.json') };
    routes[`/v1/workspaces/${WS2}/devices`] = list([{ guid: D1, name: 'A' }, { guid: D2, name: 'B' }, { guid: '00000000-0000-4000-8000-0000000000d3', name: 'C' }]);
    routes[`/v1/devices/${D1}/details`] = { body: fx('device-details.json') };
    routes[`/v1/devices/${D2}/details`] = { body: fx('device-details-workgroup.json') };
    await syncEdrInventory(CONNECTION_ID);

    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string; ok: boolean; value: { endpoints: unknown[]; details: Array<{ vendorEndpointId: string }>; count?: number } }>;
    const one = results.find((r) => r.vendorTenantId === WS1)!;
    const two = results.find((r) => r.vendorTenantId === WS2)!;
    expect(one.value.endpoints).toHaveLength(2);
    expect(one.value.details.map((d) => d.vendorEndpointId)).toEqual([D1, D2]);
    expect(two.value).toMatchObject({ endpoints: [], details: [], count: 3 });
    expect(paths.filter((p) => p.startsWith('/v1/devices/'))).toHaveLength(2);
    expect(m.matchEdrEndpoints.mock.calls[0]![2]).toEqual({ strictUnique: true });
    expect(lastConnectionUpdate()!.payload).toMatchObject({ status: 'connected', lastInventorySyncStatus: 'success' });
  });

  it('a workspace /devices 401 fails THAT tenant only: the connection stays connected and the other workspace syncs (Review Focus 2)', async () => {
    tenantRows = [T1, T2];
    routes[`/v1/workspaces/${WS1}/devices`] = { status: 401, body: '{}' };
    routes[`/v1/workspaces/${WS2}/devices`] = list([{ guid: D1, name: 'A' }]);
    routes[`/v1/devices/${D1}/details`] = { body: fx('device-details.json') };
    m.persistInventory.mockResolvedValue({ endpoints: 1, failedTenants: 1 });
    await expect(syncEdrInventory(CONNECTION_ID)).resolves.toBeUndefined();
    const results = m.persistInventory.mock.calls[0]![2] as Array<{ vendorTenantId: string; ok: boolean; error?: string }>;
    expect(results.find((r) => r.vendorTenantId === WS1)).toMatchObject({ ok: false });
    expect(results.find((r) => r.vendorTenantId === WS1)!.error).toBe('Emsisoft GET /v1/workspaces/{ws}/devices: HTTP 401');
    expect(results.find((r) => r.vendorTenantId === WS2)).toMatchObject({ ok: true });
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
    expect(lastConnectionUpdate()!.payload).toMatchObject({ status: 'connected', lastInventorySyncStatus: 'partial', lastSyncFailedTenants: 1 });
  });

  it('/account 401 (a dead key) -> reauth_required + UnrecoverableError, nothing written', async () => {
    tenantRows = [T1];
    routes['/v1/workspaces'] = { status: 401, body: '{}' };
    routes['/v1/account'] = { status: 401, body: '{}' };
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBeInstanceOf(UnrecoverableError);
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(true);
    expect(m.upsertTenants).not.toHaveBeenCalled();
  });

  it('/workspaces 403 with a live /account is a missing PERMISSION, not a dead key: no reauth_required', async () => {
    tenantRows = [T1];
    routes['/v1/workspaces'] = { status: 403, body: '{}' };
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: true })).rejects.toMatchObject({ code: 'forbidden' });
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
  });

  it('a detection run writes one row per involved device; a second run with a changed verdict keeps the SAME ids (no duplicates)', async () => {
    tenantRows = [T1];
    const incident = (verdict: string) => ({
      guid: INC, type: 'File', verdict, actionTaken: 'None', actionsTaken: ['None'], highestSeverity: 'Suspicious',
      lastDetectionAt: '2026-10-24T07:00:00Z', involvedDevices: ['PC01', 'srv01.corp.example.test'], involvedDeviceUsers: ['user1'], sha1: SHA1,
    });
    routes[`/v1/workspaces/${WS1}/incidents`] = [list([incident('New')]), list([incident('ConfirmedBenign')])];
    routes[`/v1/workspaces/${WS1}/devices`] = { body: fx('devices-page1.json') };

    await syncEdrDetections(CONNECTION_ID);
    await syncEdrDetections(CONNECTION_ID);
    type Row = { vendorDetectionId: string; status: string; vendorEndpointId: string | null };
    const pageOf = (n: number) => (m.persistDetections.mock.calls[n]![2] as Array<{ value: { detections: Row[] } }>)[0]!.value.detections;
    const first = pageOf(0);
    const second = pageOf(1);
    expect(first.map((d) => d.vendorDetectionId)).toEqual([`${INC}:pc01`, `${INC}:srv01.corp.example.test`]);
    expect(first.map((d) => d.vendorEndpointId)).toEqual([D1, D2]);
    expect(first.every((d) => d.status === 'open')).toBe(true);
    expect(second.map((d) => d.vendorDetectionId)).toEqual(first.map((d) => d.vendorDetectionId));
    expect(second.every((d) => d.status === 'false_positive')).toBe(true);
  });

  it('an inventory run re-reads an open row older than the discovery window and flips it to false_positive (Review Focus 3)', async () => {
    tenantRows = [T1];
    routes[`/v1/workspaces/${WS1}/devices`] = { body: fx('devices-page1.json') };
    routes[`/v1/devices/${D1}/details`] = { body: fx('device-details.json') };
    routes[`/v1/devices/${D2}/details`] = { body: fx('device-details-workgroup.json') };
    routes[`/v1/workspaces/${WS1}/incidents/${SHA1}`] = { body: fx('incident-detail.json') };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([[
      't-ws1', [{ vendorDetectionId: `${INC}:pc01`, vendorKind: 'incident', vendorRef: SHA1, groupKey: INC }],
    ]]));
    await syncEdrInventory(CONNECTION_ID);
    expect(m.loadOpenDetectionRefs.mock.calls[0]![3]).toBe(20);
    expect(m.applyDetectionStatusUpdates).toHaveBeenCalledTimes(1);
    const o = m.applyDetectionStatusUpdates.mock.calls[0]![1];
    expect(o).toMatchObject({ tenantId: 't-ws1', orgId: 'org-1' });
    expect(o.updates).toHaveLength(1);
    expect(o.updates[0]).toMatchObject({ vendorDetectionId: `${INC}:pc01`, status: 'false_positive' });
  });

  it('a re-read 403 on the workspace fails that tenant\'s inventory, never as a reauth', async () => {
    tenantRows = [T1];
    routes[`/v1/workspaces/${WS1}/devices`] = { body: fx('devices-page1.json') };
    routes[`/v1/devices/${D1}/details`] = { body: fx('device-details.json') };
    routes[`/v1/devices/${D2}/details`] = { body: fx('device-details.json') };
    routes[`/v1/workspaces/${WS1}/incidents/${SHA1}`] = { status: 403, body: '{}' };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([[
      't-ws1', [{ vendorDetectionId: INC, vendorKind: 'incident', vendorRef: SHA1, groupKey: INC }],
    ]]));
    // The only tenant failed -> the all-failed guard fails the run closed, but never as a reauth.
    await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/tenant fetch/);
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
    expect(m.applyDetectionStatusUpdates).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Sophos Central through the REAL sync job (W05.2, #8169): the real adapter + client + normalizer
// behind a fake vendor at the fetch layer; persistence is the mocked boundary (real rows:
// edrProviderSync.integration).
// ---------------------------------------------------------------------------
describe('Sophos Central through the real sync job (#8169)', () => {
  const TA = { id: 't-a', vendorTenantId: TENANT_A, orgId: 'org-1', apiHost: HOST_A, detectionCursor: null as string | null };
  const TB = { id: 't-b', vendorTenantId: TENANT_B, orgId: 'org-2', apiHost: HOST_B, detectionCursor: null as string | null };
  const WHOAMI = `GET ${GLOBAL}/whoami/v1`;
  const TENANTS = `GET ${GLOBAL}/partner/v1/tenants`;
  const eps = (host: string) => `GET ${host}/endpoint/v1/endpoints`;
  const alerts = (host: string) => `GET ${host}/common/v1/alerts`;
  const ep = (n: number, tenant: string) => ({ ...fixture('endpoints-page.json').items[0], id: uid(n), tenant: { id: tenant } });
  const alertOf = (n: number, tenant: string, o: Record<string, unknown> = {}) => ({ ...fixture('alerts-page.json').items[0], id: uid(n), tenant: { id: tenant }, ...o });
  const SECRETS = new RegExp(`${FAKE_CREDS.clientSecret}|${FAKE_TOKEN}`);
  type Result = { vendorTenantId: string; ok: boolean; error?: string; value: Record<string, any> };
  const inventory = () => new Map((m.persistInventory.mock.calls[0]![2] as Result[]).map((r) => [r.vendorTenantId, r]));
  const detections = () => new Map((m.persistDetections.mock.calls[0]![2] as Result[]).map((r) => [r.vendorTenantId, r]));
  let vendor: ReturnType<typeof fakeSophos>;
  const depths: number[] = [];

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // full jitter 0: retries do not wait
    depths.length = 0;
    vendor = fakeSophos({
      [WHOAMI]: { body: fixture('whoami-partner.json') },
      [TENANTS]: { body: fixture('tenants-page.json') },
      [eps(HOST_A)]: page([ep(11, TENANT_A)]),
      [eps(HOST_B)]: page([ep(21, TENANT_B)]),
      [alerts(HOST_A)]: page([]),
      [alerts(HOST_B)]: page([]),
    });
    m.real = sophosAdapter;
    connectionRow = { ...BASE_ROW, provider: 'sophos', vendorRootId: PARTNER_ID };
    tenantRows = [TA, TB];
    m.buildEdrAdapterContext.mockImplementation(() => ({
      creds: FAKE_CREDS, baseUrl: null, region: null, runCache: new Map(), limiter: { acquire: async () => {} },
      fetch: (...a: Parameters<typeof vendor.fetch>) => { depths.push(contextDepth); return vendor.fetch(...a); },
    }));
    return () => vi.restoreAllMocks();
  });

  it('two tenants in two regions: each is read at its own host, with its own header, outside any DB context', async () => {
    await syncEdrInventory(CONNECTION_ID);
    expect(inventory().get(TENANT_A)!.value.endpoints.map((e: { vendorEndpointId: string }) => e.vendorEndpointId)).toEqual([uid(11)]);
    expect(inventory().get(TENANT_B)!.value.endpoints.map((e: { vendorEndpointId: string }) => e.vendorEndpointId)).toEqual([uid(21)]);
    expect(vendor.to(eps(HOST_A)).map((c) => c.headers['X-Tenant-ID'])).toEqual([TENANT_A]);
    expect(vendor.to(eps(HOST_B)).map((c) => c.headers['X-Tenant-ID'])).toEqual([TENANT_B]);
    expect(m.upsertTenants.mock.calls[0]![2]).toEqual([
      expect.objectContaining({ vendorTenantId: TENANT_A, apiHost: HOST_A }), expect.objectContaining({ vendorTenantId: TENANT_B, apiHost: HOST_B }),
    ]);
    expect(depths.length).toBeGreaterThan(0);
    expect(depths.every((d) => d === 0)).toBe(true);
    expect(lastConnectionUpdate()!.payload).toMatchObject({ status: 'connected', lastInventorySyncStatus: 'success' });
  });

  it.each(['suspended', 'canceled'])('a tenant Sophos lists as %s is not asked for anything, and the run is a success', async (status) => {
    const [a, b] = fixture('tenants-page.json').items;
    vendor.routes[TENANTS] = { body: { items: [{ ...a, status }, b], pages: { total: 1 } } };
    vendor.routes[eps(HOST_A)] = vendor.routes[alerts(HOST_A)] = { status: 403 };
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-a', [{ vendorDetectionId: uid(51), vendorKind: 'alert', vendorRef: null, groupKey: null }]]]));
    await syncEdrInventory(CONNECTION_ID);
    expect(m.upsertTenants.mock.calls[0]![2][0]).toMatchObject({ vendorTenantId: TENANT_A, inactive: status === 'suspended' ? 'suspended' : 'cancelled' });
    expect([...inventory().keys()]).toEqual([TENANT_B]); // no result: its stored rows are not touched
    expect(m.applyDetectionStatusUpdates).not.toHaveBeenCalled();
    expect(lastConnectionUpdate()!.payload).toMatchObject({ lastInventorySyncStatus: 'success', lastSyncFailedTenants: 0 });

    tenantRows = [{ ...TA, vendorInactiveStatus: 'suspended' }, TB];
    await syncEdrDetections(CONNECTION_ID);
    expect([...detections().keys()]).toEqual([TENANT_B]);
    expect(vendor.calls.some((c) => c.url.origin === HOST_A)).toBe(false);
  });

  describe('beside a tenant that is suspended', () => {
    const list = (...status: string[]) => { vendor.routes[TENANTS] = { body: { items: fixture('tenants-page.json').items.map((t: object, i: number) => ({ ...t, status: status[i] })), pages: { total: 1 } } }; };

    it('the status is stored even when every tenant that was asked failed', async () => {
      list('suspended', 'active');
      vendor.routes[eps(HOST_B)] = { status: 403 };
      await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/^All 1 tenant fetch/);
      expect(m.persistTenantHosts.mock.calls[0]![1]).toEqual([{ tenantId: 't-a', apiHost: HOST_A, vendorInactiveStatus: 'suspended' }]);
    });

    it('suspended tenants do not lengthen the intervals', async () => {
      const [a] = fixture('tenants-page.json').items;
      tenantRows = [TA]; // the one served tenant
      m.upsertTenants.mockResolvedValue({ total: 10_000, unmapped: 0, newlyMissing: 0 });
      vendor.routes[TENANTS] = { body: { items: [a, ...Array.from({ length: 9_999 }, (_, i) => ({ ...a, id: uid(5000 + i), status: 'cancelled' }))], pages: { total: 1 } } };
      await syncEdrInventory(CONNECTION_ID);
      expect(lastConnectionUpdate()!.payload).toMatchObject({ lastSyncTenants: 10_000, effectiveDetectionIntervalMinutes: 15, effectiveInventoryIntervalMinutes: 60 });
    });

    it('a tenant that is active again gets a detection run at once, not at the next interval', async () => {
      list('active', 'active');
      await syncEdrInventory(CONNECTION_ID);
      expect(m.enqueueOrReplaceStale).not.toHaveBeenCalled();
      tenantRows = [{ ...TA, vendorInactiveStatus: 'suspended' }, TB];
      await syncEdrInventory(CONNECTION_ID);
      expect(m.enqueueOrReplaceStale).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(m.enqueueOrReplaceStale.mock.calls[0])).toContain('detections');
    });
  });

  it('access lost to one tenant (403) fails that tenant only', async () => {
    vendor.routes[eps(HOST_A)] = { status: 403, body: fixture('error-echo.json') };
    m.persistInventory.mockResolvedValue({ endpoints: 1, failedTenants: 1 });
    await syncEdrInventory(CONNECTION_ID);
    expect(inventory().get(TENANT_A)).toMatchObject({ ok: false, error: 'Sophos GET /endpoint/v1/endpoints: HTTP 403' });
    expect(inventory().get(TENANT_B)).toMatchObject({ ok: true });
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
    expect(lastConnectionUpdate()!.payload).toMatchObject({ status: 'connected', lastInventorySyncStatus: 'partial', lastSyncFailedTenants: 1 });
  });

  it('a hostile listed host: stored as null, that tenant fails, no request to it or to the old host', async () => {
    const [a, b] = fixture('tenants-page.json').items;
    vendor.routes[TENANTS] = { body: { items: [{ ...a, apiHost: `${HOST_A}.evil.test` }, b], pages: { total: 1 } } };
    await syncEdrInventory(CONNECTION_ID);
    expect(m.upsertTenants.mock.calls[0]![2][0]).toMatchObject({ vendorTenantId: TENANT_A, apiHost: null });
    expect(inventory().get(TENANT_A)).toMatchObject({ ok: false, error: expect.stringContaining('no valid data-region host') });
    expect(inventory().get(TENANT_B)).toMatchObject({ ok: true });
    expect(vendor.calls.some((c) => c.url.hostname.endsWith('evil.test') || c.url.origin === HOST_A)).toBe(false);
  });

  it('the detection run after a rejected host (stored null) makes no request for that tenant', async () => {
    tenantRows = [{ ...TA, apiHost: null }, TB];
    await syncEdrDetections(CONNECTION_ID);
    expect(detections().get(TENANT_A)).toMatchObject({ ok: false });
    expect(detections().get(TENANT_B)).toMatchObject({ ok: true });
    expect(vendor.calls.some((c) => c.url.origin === HOST_A)).toBe(false);
  });

  it('one foreign item fails the whole tenant, in both streams, and nothing of it is handed on', async () => {
    vendor.routes[eps(HOST_A)] = page([ep(11, TENANT_A), ep(12, TENANT_B)]);
    vendor.routes[alerts(HOST_A)] = page([alertOf(51, TENANT_A), alertOf(52, TENANT_B)]);
    await syncEdrInventory(CONNECTION_ID);
    await syncEdrDetections(CONNECTION_ID);
    for (const r of [inventory().get(TENANT_A)!, detections().get(TENANT_A)!]) {
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('does not belong to the requested tenant') });
      expect(r).not.toHaveProperty('value');
      expect(JSON.stringify(r)).not.toContain(uid(11));
      expect(JSON.stringify(r)).not.toContain(uid(51));
    }
  });

  it('an alert acknowledged in Sophos reaches the writer as closed, with no severity', async () => {
    m.loadOpenDetectionRefs.mockResolvedValue(new Map([['t-a', [{ vendorDetectionId: uid(51), vendorKind: 'alert', vendorRef: null, groupKey: null }]]]));
    vendor.routes[`${alerts(HOST_A)}/${uid(51)}`] = { status: 404 };
    await syncEdrInventory(CONNECTION_ID);
    expect(m.loadOpenDetectionRefs.mock.calls[0]![3]).toBe(50);
    const [, written] = m.applyDetectionStatusUpdates.mock.calls[0]!;
    expect(written).toMatchObject({ tenantId: 't-a', orgId: 'org-1' });
    expect(written.updates).toEqual([{
      kind: 'closed', vendorDetectionId: uid(51), vendorKind: 'alert', status: 'resolved', vendorStatus: 'no_longer_listed', resolvedAt: expect.any(Date),
    }]);
  });

  it('a tenant credential syncs its single tenant at the host whoami reports', async () => {
    connectionRow = { ...connectionRow, vendorRootId: TENANT_A, vendorRootType: 'tenant' };
    tenantRows = [TA];
    vendor.routes[WHOAMI] = { body: fixture('whoami-tenant.json') };
    await syncEdrInventory(CONNECTION_ID);
    expect([...inventory().keys()]).toEqual([TENANT_A]);
    expect(vendor.to(TENANTS)).toHaveLength(0);
  });

  it('a credential that now answers for another account -> reauth_required, nothing written', async () => {
    connectionRow = { ...connectionRow, vendorRootId: uid(9) };
    await expect(syncEdrInventory(CONNECTION_ID, { isFinalAttempt: false })).rejects.toBeInstanceOf(UnrecoverableError);
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(true);
    expect(m.upsertTenants).not.toHaveBeenCalled();
  });

  it('a 429 fails the run for a later retry and never asks for new credentials', async () => {
    vendor.routes[eps(HOST_A)] = { status: 429 };
    await expect(syncEdrInventory(CONNECTION_ID)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(updatePayloads.some((u) => u.payload.status === 'reauth_required')).toBe(false);
    expect(m.persistInventory).not.toHaveBeenCalled();
  });

  it('neither the secret nor the token reaches a log line or a stored error when Sophos echoes them', async () => {
    const logged: string[] = [];
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logged.push(a.map((x) => (x instanceof Error ? `${x.stack} ${JSON.stringify(x)}` : JSON.stringify(x))).join(' ')); });
    }
    const echo = fixture('error-echo.json');
    for (const status of [400, 401, 403, 500]) {
      vendor.routes[TOKEN_ROUTE] = { status, body: echo };
      const e = await syncEdrInventory(CONNECTION_ID).then(() => null, (x) => x as Error);
      expect(`${e!.message} ${e!.stack}`).not.toMatch(SECRETS);
    }
    vendor.routes[TOKEN_ROUTE] = { body: fixture('token.json') };
    vendor.routes[eps(HOST_A)] = vendor.routes[eps(HOST_B)] = { status: 500, body: echo };
    await expect(syncEdrInventory(CONNECTION_ID)).rejects.toThrow(/tenant fetch/);
    expect(updatePayloads.some((u) => typeof u.payload.lastInventorySyncError === 'string')).toBe(true);
    expect(JSON.stringify(updatePayloads)).not.toMatch(SECRETS);
    expect(logged.join('\n')).not.toMatch(SECRETS);
  });
});

describe('Sophos Central: a partner with 1,500 tenants, 600 of them mapped (#8169)', () => {
  const TENANTS = 1500;
  const MAPPED_TENANTS = 600;
  const LATENCY_MS = 200;
  const tenantId = (i: number) => uid(100_000 + i);
  const alertId = (i: number, n: number) => uid(1_000_000 + i * 10 + n);

  /** The sorted-set commands the limiter uses, over arrays that are appended to in time order. */
  function memoryRedis() {
    const sets = new Map<string, Array<[number, string]>>();
    const of = (k: string) => sets.get(k) ?? sets.set(k, []).get(k)!;
    return {
      multi() {
        const out: Array<[null, unknown]> = [];
        const c = {
          zremrangebyscore(k: string, _min: string, max: number) { const z = of(k); while (z.length > 0 && z[0]![0] <= max) z.shift(); out.push([null, 0]); return c; },
          zadd(k: string, ...a: Array<string | number>) { for (let i = 0; i < a.length; i += 2) of(k).push([a[i] as number, a[i + 1] as string]); out.push([null, 1]); return c; },
          zcard(k: string) { out.push([null, of(k).length]); return c; },
          zrange(k: string) { const z = of(k); out.push([null, z.length > 0 ? [z[0]![1], String(z[0]![0])] : []]); return c; },
          expire() { out.push([null, 1]); return c; },
          exec: async () => out,
        };
        return c;
      },
      async zrem(k: string, ...members: string[]) { sets.set(k, of(k).filter(([, x]) => !members.includes(x))); return members.length; },
    };
  }

  /** `openAlerts` per mapped tenant; `gone` = they left the list, so each is confirmed by id. */
  async function run(o: { openAlerts: number; gone: boolean }, sync = syncEdrInventory) {
    const base = fixture('tenants-page.json').items[0];
    const tenants = Array.from({ length: TENANTS }, (_, i) => ({ ...base, id: tenantId(i), name: `Example ${i}` }));
    const sent: number[] = [];
    const fetch = async (raw: string, init: { headers: Record<string, string> }) => {
      const url = new URL(raw);
      const reply = (status: number, body: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
      if (url.hostname !== 'id.sophos.com') sent.push(Date.now());
      await new Promise((r) => setTimeout(r, LATENCY_MS));
      if (url.hostname === 'id.sophos.com') return reply(200, fixture('token.json'));
      if (url.pathname === '/whoami/v1') return reply(200, fixture('whoami-partner.json'));
      if (url.pathname === '/partner/v1/tenants') {
        const n = Number(url.searchParams.get('page') ?? 1);
        return reply(200, { items: tenants.slice((n - 1) * 100, n * 100), pages: { current: n, size: 100, total: TENANTS / 100, maxSize: 100 } });
      }
      const tenant = { id: init.headers['X-Tenant-ID'] };
      const items = url.pathname === '/endpoint/v1/endpoints' ? [{ ...fixture('endpoints-page.json').items[0], tenant }]
        : url.pathname === '/common/v1/alerts' && url.searchParams.has('ids') && !o.gone
          ? url.searchParams.get('ids')!.split(',').map((id) => ({ ...fixture('alerts-page.json').items[0], id, tenant })) : [];
      if (url.pathname.startsWith('/common/v1/alerts/')) return reply(404, {});
      return reply(200, { items, pages: { size: items.length, total: 1, items: items.length, maxSize: 100 } });
    };
    const redis = memoryRedis();
    m.real = sophosAdapter;
    connectionRow = { ...BASE_ROW, provider: 'sophos', vendorRootId: PARTNER_ID };
    tenantRows = tenants.map((t, i) => ({
      id: `t-${i}`, vendorTenantId: t.id, orgId: i < MAPPED_TENANTS ? `org-${i}` : null, apiHost: HOST_A,
      detectionCursor: JSON.stringify({ v: 1, from: new Date().toISOString() }),
    }));
    m.loadOpenDetectionRefs.mockResolvedValue(new Map(tenantRows.slice(0, MAPPED_TENANTS).map((t, i) => [t.id, Array.from(
      { length: o.openAlerts }, (_, n) => ({ vendorDetectionId: alertId(i, n), vendorKind: 'alert', vendorRef: null, groupKey: null }),
    )])));
    m.buildEdrAdapterContext.mockImplementation(() => ({
      creds: FAKE_CREDS, baseUrl: null, region: null, runCache: new Map(), fetch,
      limiter: createEdrRateLimiter({
        redis: redis as never, fingerprint: 'fp', budget: sophosAdapter.capabilities.requestBudget,
        operationBudgets: sophosAdapter.capabilities.operationBudgets,
        providerKey: 'sophos', providerBudget: sophosAdapter.capabilities.providerBudget,
      }),
    }));

    vi.useFakeTimers({ now: new Date('2026-12-22T12:00:00Z'), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const started = Date.now();
      let done = false;
      const job = sync(CONNECTION_ID).then(() => null, (e: unknown) => e).finally(() => { done = true; });
      while (!done) await vi.advanceTimersToNextTimerAsync();
      const error = await job;
      const busiest = Math.max(...sent.map((t, i) => { let n = 0; while (i + n < sent.length && sent[i + n]! < t + 60_000) n += 1; return n; }));
      return { error, minutes: (Date.now() - started) / 60_000, calls: sent.length, busiest };
    } finally {
      vi.useRealTimers();
    }
  }

  const saved = () => (m.persistInventory.mock.calls[0]?.[2] ?? []) as Array<{ ok: boolean }>;

  it.each([
    ['one open alert per mapped tenant', { openAlerts: 1, gone: false }, 16 + 900 + 600 + 600, 27],
    ['the most calls a run can make: five closures to confirm in every mapped tenant', { openAlerts: 5, gone: true }, 16 + 900 + 600 * 7, 65],
  ] as const)('completes an inventory inside the enforced minute limit: %s', async (_l, o, calls, withinMinutes) => {
    const r = await run(o);
    expect(r.error).toBeNull();
    expect(saved()).toHaveLength(TENANTS);
    expect(saved().every((t) => t.ok)).toBe(true);
    expect(r.calls).toBe(calls);
    expect(r.busiest).toBeLessThanOrEqual(100);
    expect(r.minutes).toBeLessThanOrEqual(withinMinutes);
  }, 30_000);

  it('the daily look-back doubles one detection run and stays inside the minute limit', async () => {
    const r = await run({ openAlerts: 0, gone: false }, syncEdrDetections);
    expect(r.error).toBeNull();
    expect(m.persistDetections.mock.calls[0]![2]).toHaveLength(MAPPED_TENANTS);
    expect(r.calls).toBe(2 * MAPPED_TENANTS);
    expect(r.busiest).toBeLessThanOrEqual(100);
    expect(r.minutes).toBeLessThanOrEqual(16);
  }, 30_000);

  it('is planned at the recommended 1,000 calls an hour, and still inside the 24 hours after which a tenant reads as stale', () => {
    const { capabilities } = sophosAdapter;
    const plan = planCadence({
      tenants: TENANTS, mappedTenants: MAPPED_TENANTS, capabilities, requested: { detectionsMinutes: null, inventoryMinutes: null },
      estimatedCalls: capabilities.estimatedCalls!,
    });
    expect(plan).toEqual({ detectionsMinutes: 120, inventoryMinutes: 480, lengthened: true });
    const perHour = (MAPPED_TENANTS + 16) / (plan.detectionsMinutes / 60) + (16 + 900 + 600 * 2) / (plan.inventoryMinutes / 60);
    expect(perHour).toBeLessThanOrEqual(1000);
    expect(plan.inventoryMinutes * 60_000).toBeLessThan(24 * 60 * 60_000); // EDR_TENANT_STALE_MS
  });
});
