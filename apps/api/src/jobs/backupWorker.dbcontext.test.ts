/**
 * backupWorker DB-context scoping (#1105 class, final-review fix for wave
 * 3.5b #4084).
 *
 * The regression this locks down: the ENTIRE worker-handler switch — every
 * job type, including `dispatch-backup` — used to run inside one blanket
 * `runWithSystemDbAccess` wrap. `dispatch-backup`'s per-target loop then
 * called `recordDispatchedExpectation` (Redis SET) and `dispatchCommandToAgent`
 * (Redis/WS I/O via the agentCommandRelay facade, with an ack-wait poll loop
 * up to RELAY_DELIVERY_DEADLINE_MS) once PER TARGET, so a pooled Postgres
 * connection sat idle-in-transaction for up to `targets.length *
 * RELAY_DELIVERY_DEADLINE_MS`.
 *
 * An identity `fn => fn()` mock of the context helper (what
 * backupWorker.test.ts uses, since it isn't asserting context depth) can
 * never catch that, so the mock below tracks real enter/exit depth and the
 * tests assert WHICH depth each DB read/write and each facade call happened
 * at — mirroring snmpWorker.dbcontext.test.ts's harness. Exercised directly
 * against `__testOnly.processDispatchBackup`, same as backupWorker.test.ts's
 * existing facade-dispatch suite (single-target case only — the fix's own
 * comment documents that a cancellation flag flipped mid-Phase-4 no longer
 * aborts remaining sends early, which this file does not re-litigate).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DispatchOutcome } from '../services/agentCommandRelay';

vi.mock('../services/auditService', () => ({ createAuditLogAsync: vi.fn() }));

const { mockDb, ctxState } = vi.hoisted(() => {
  const db = {
    select: vi.fn(),
    selectDistinct: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    // D18 W01: stampDispatchPinAndIdentity opens `db.transaction(...)` for a
    // file/system_image target -- transparent passthrough, since this file's
    // depth tracking is about withSystemDbAccessContext, not the transaction.
    // Assigned below (self-reference) rather than inline so the object
    // literal's own type isn't `unknown`.
    transaction: vi.fn() as unknown as (cb: (tx: unknown) => unknown) => unknown,
  };
  db.transaction = vi.fn((cb: (tx: unknown) => unknown) => cb(db));
  return {
    mockDb: db,
    // DB-access-context depth + an ordered event log, so a test can prove
    // which work runs inside a held transaction and which runs after it
    // closes.
    ctxState: { depth: 0, events: [] as string[] },
  };
});

// A device parked in a holding org is covered in backupWorker.test.ts; here
// every device is an ordinary customer device.
vi.mock('../services/unassignedPool/deliveryEligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/unassignedPool/deliveryEligibility')>()),
  isParkedDevice: vi.fn(async () => false),
}));

vi.mock('../db', () => ({
  withDbTransactionIfHeld: async (fn: () => Promise<unknown>) => fn(),
  db: mockDb,
  // Real-ish context wrapper: tracks depth around fn so the tests can assert
  // what runs inside the context vs after it closes. Unlike
  // backupWorker.test.ts (which sets this to `undefined` for an identity
  // fallback), this is the whole point of this file.
  withSystemDbAccessContext: async (fn: () => unknown) => {
    ctxState.depth++;
    ctxState.events.push('ctx:enter');
    try {
      return await fn();
    } finally {
      ctxState.depth--;
      ctxState.events.push('ctx:exit');
    }
  },
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, partnerId: null },
}));

// D18 W02: recording stubs (not plain vi.fn()) so this file's REAL ctxState
// can prove WHERE each call happens -- specifically that
// sweepUnreferencedBackupObjects runs at depth 0, never nested inside a held
// DB context (see the describe block below).
const cleanupExpiredSnapshotsMock = vi.fn(async () => {
  ctxState.events.push(`cleanupExpiredSnapshots@depth${ctxState.depth}`);
  return { deleted: 0, skippedLegalHold: 0, skippedImmutable: 0, skippedPinned: 0, skippedUnresolved: 0, skippedChainBase: 0, skippedNeededBackup: 0, prunedByMaxVersions: 0, failed: 0 };
});
const sweepUnreferencedBackupObjectsMock = vi.fn(async () => {
  ctxState.events.push(`sweepUnreferencedBackupObjects@depth${ctxState.depth}`);
  return {
    deleted: 0, skippedIdentities: 0, blockedIdentities: 0,
    retiredSwept: 0, orphansSwept: 0, unrecordedKept: 0, deferredIdentities: 0, unreachableIdentities: 0,
  };
});
vi.mock('./backupRetention', () => ({
  cleanupExpiredSnapshots: cleanupExpiredSnapshotsMock,
  sweepUnreferencedBackupObjects: sweepUnreferencedBackupObjectsMock,
  // D18 W01: real (not mocked) identity logic -- stampDispatchPinAndIdentity
  // calls this for every dispatched target.
  normalizeStorageIdentity: (provider: string, providerConfig: Record<string, unknown>): string => {
    if (provider === 'local') {
      const rawPath = typeof providerConfig.path === 'string' ? providerConfig.path : '';
      return `local::${rawPath}`;
    }
    const endpoint = typeof providerConfig.endpoint === 'string' ? providerConfig.endpoint : '';
    const bucket = typeof providerConfig.bucket === 'string' ? providerConfig.bucket : '';
    return `${provider}::${endpoint}::${bucket}`;
  },
}));

vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

vi.mock('../services/backupResultPersistence', () => ({
  applyBackupCommandResultToJob: vi.fn(async () => ({ applied: true, snapshotDbId: null, providerSnapshotId: null })),
  markBackupJobFailedIfInFlight: vi.fn(),
}));

const recordDispatchedExpectationMock = vi.fn(async () => {
  ctxState.events.push(`recordExpectation@depth${ctxState.depth}`);
});
vi.mock('../services/agentWorkExpectation', () => ({
  recordDispatchedExpectation: recordDispatchedExpectationMock,
}));

const agentRelayMock = {
  isAgentConnectedAnywhere: vi.fn(async () => true),
  dispatchCommandToAgent: vi.fn(async (): Promise<DispatchOutcome> => ({ status: 'sent', via: 'local' })),
};
// Brokered write delivery is covered by backupStorageWriteDelivery.test.ts and
// the write-session integration suites; here the helper never reports it
// unless a test says otherwise.
const writeDeliveryMock = vi.hoisted(() => ({
  broker: vi.fn(async (input: { provider: string; payload: Record<string, unknown> }) => ({
    mode: input.provider === 'local' ? 'local' : 'legacy',
    reason: input.provider === 'local' ? 'no_credential' : 'helper_unsupported',
    payload: input.payload,
  })),
}));
vi.mock('../services/backupStorageWriteDelivery', () => ({
  brokerWorkerBackupPayload: writeDeliveryMock.broker,
  backupWriteRefusalMessage: (reason: string) => (reason === 'mint_failed'
    ? 'The backup was not started: a secure storage session could not be issued for it. Run the backup again.'
    : reason),
}));

vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: agentRelayMock.isAgentConnectedAnywhere,
  dispatchCommandToAgent: agentRelayMock.dispatchCommandToAgent,
}));

const { __testOnly } = await import('./backupWorker');

describe('processDispatchBackup DB-context scoping (final-review fix, #4084/#1105)', () => {
  const DATA = { type: 'dispatch-backup' as const, jobId: 'job-1', configId: 'config-1', orgId: 'org-1', deviceId: 'device-1' };
  const CONFIG_ROW = { id: 'config-1', orgId: 'org-1', provider: 'local', providerConfig: {}, encryption: false };
  const JOB_ROW = { featureLinkId: null, backupMode: 'file', modeTargets: { paths: ['/data'] } };

  // Route every db.select() call by the shape of its column-selector argument
  // (mirrors backupWorker.test.ts's wireSelects), logging the depth each read
  // ran at. `cancelled` is a live flag so a test can flip mid-run if needed;
  // none currently do.
  function wireSelects(opts: { cancelled?: boolean; configFound?: boolean } = {}) {
    const cancelled = opts.cancelled ?? false;
    const configFound = opts.configFound ?? true;
    mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
      const keys = cols ? Object.keys(cols) : [];
      let rows: unknown[];
      let label: string;
      if (keys.length === 0) {
        rows = configFound ? [CONFIG_ROW] : []; label = 'configSelect'; // config load: db.select() with no arg
      } else if (keys.length === 1 && keys[0] === 'status') {
        rows = cancelled ? [{ status: 'cancelled' }] : []; label = 'cancelledSelect'; // isBackupJobCancelled
      } else if (keys.length === 1 && keys[0] === 'orgId') {
        rows = [{ orgId: 'org-1' }]; label = 'deviceOrgSelect';
      } else if (keys[0] === 'agentId') {
        // device -> agent lookup + the helper protocols it reported (an older helper)
        rows = [{ agentId: 'agent-1', backupWriteProtocolVersion: 0, backupIntegrityProtocolVersion: 0 }]; label = 'deviceSelect';
      } else if (keys.includes('featureLinkId')) {
        rows = [JOB_ROW]; label = 'jobSelect'; // job mode lookup
      } else if (keys.length === 2 && keys.includes('id') && keys.includes('snapshotId')) {
        // D18 W01: stampDispatchPinAndIdentity's base-candidate lookup --
        // no eligible base for these depth-scoping tests (irrelevant to what
        // this file asserts).
        rows = []; label = 'baseCandidateSelect';
      } else if (keys.includes('retirementId')) {
        // #6351: fallback-reason probe -- runs in the same transaction as the
        // (empty) candidate select and only feeds the log line.
        rows = []; label = 'baseFallbackProbeSelect';
      } else if (keys.length === 1 && keys[0] === 'id') {
        rows = []; label = 'baseLockOrRetirementSelect';
      } else if (keys.length === 1 && keys[0] === 'seedSeriesId') {
        rows = [{ seedSeriesId: null }]; label = 'jobSeriesSelect';
      } else if (keys.length === 3 && keys[0] === 'integrityVersion' && keys[1] === 'manifestVersion' && keys[2] === 'incarnationStartedAt') {
        // stampDispatchPinAndIdentity's helper-capability read: an older
        // helper, so the legacy base selection runs.
        rows = []; label = 'deviceIntegritySelect';
      } else {
        throw new Error(`unexpected select shape: ${JSON.stringify(keys)}`);
      }
      const limitFn = vi.fn().mockImplementation(async () => {
        ctxState.events.push(`${label}@depth${ctxState.depth}`);
        return rows;
      });
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: limitFn }) }),
            }),
          }),
          where: vi.fn().mockReturnValue({ limit: limitFn, for: limitFn }),
        }),
      };
    }) as never);
  }

  function wireUpdates() {
    mockDb.update.mockImplementation((() => ({
      set: (payload: Record<string, unknown>) => ({
        where: () => {
          const label =
            'dispatchClaimedAt' in payload ? 'dispatchClaim'
            : payload.status === 'running' ? 'statusRunning'
            : payload.status === 'failed' ? 'markFailed'
            : 'errorLog' in payload ? 'partialErrorLog'
            : 'update';
          ctxState.events.push(`${label}@depth${ctxState.depth}`);
          return Object.assign(Promise.resolve([]), { returning: async () => [{ id: 'job-1' }] });
        },
      }),
    })) as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    ctxState.depth = 0;
    ctxState.events = [];
    wireSelects();
    wireUpdates();
    agentRelayMock.isAgentConnectedAnywhere.mockImplementation(async () => {
      ctxState.events.push(`isAgentConnected@depth${ctxState.depth}`);
      return true;
    });
    agentRelayMock.dispatchCommandToAgent.mockImplementation(async () => {
      ctxState.events.push(`wsDispatch@depth${ctxState.depth}`);
      return { status: 'sent', via: 'local' };
    });
  });

  it('runs precheck reads, prepare reads/writes and the final settle in short contexts, with connectivity + dispatch OUTSIDE all of them', async () => {
    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: true });
    expect(ctxState.events).toEqual([
      // Phase 1 (precheck): cancellation guard, config load, cancellation
      // guard again, agent lookup — ONE short context.
      'ctx:enter',
      'cancelledSelect@depth1',
      'configSelect@depth1',
      'cancelledSelect@depth1',
      'deviceSelect@depth1',
      'ctx:exit',
      // Phase 2: connectivity check, NO context held.
      'isAgentConnected@depth0',
      // Phase 3 (prepare): mode resolution, cancellation guards, the
      // single-target loop's own cancellation check and
      // recordDispatchedExpectation — ONE short context, closed before any
      // send.
      'ctx:enter',
      'cancelledSelect@depth1',
      'dispatchClaim@depth1',
      'jobSelect@depth1',
      'cancelledSelect@depth1',
      'cancelledSelect@depth1',
      // D18 W01: stampDispatchPinAndIdentity's base-candidate lookup + the
      // tentative identity/lease stamp UPDATE, both inside this same short
      // context (no eligible base -> one candidate select, one update).
      'deviceIntegritySelect@depth1',
      'jobSeriesSelect@depth1',
      'baseCandidateSelect@depth1',
      'update@depth1',
      'baseFallbackProbeSelect@depth1',
      // #11027: the diagnosed fallback reason, still in this short context.
      'update@depth1',
      'recordExpectation@depth1',
      'ctx:exit',
      // Phase 4: the actual send, NO context held. This is the #1105 fix —
      // this call used to run at depth1, pinning a pooled connection across
      // dispatchCommandToAgent's ack-wait poll.
      'ctx:enter',
      'deviceOrgSelect@depth1',
      'ctx:exit',
      'wsDispatch@depth0',
      // Ownership re-read once the command is out (a move can land between
      // the pre-send read and the send) — its own short context.
      'ctx:enter',
      'deviceOrgSelect@depth1',
      'ctx:exit',
      // Phase 5 (settle): final cancellation guard + status flip — ONE short
      // context.
      'ctx:enter',
      'cancelledSelect@depth1',
      'statusRunning@depth1',
      'ctx:exit',
    ]);
  });

  it('marks the job failed with "Agent not connected" inside its own short context when no agent is connected anywhere, without dispatching', async () => {
    agentRelayMock.isAgentConnectedAnywhere.mockImplementation(async () => {
      ctxState.events.push(`isAgentConnected@depth${ctxState.depth}`);
      return false;
    });

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(recordDispatchedExpectationMock).not.toHaveBeenCalled();
    expect(ctxState.events).toEqual([
      'ctx:enter',
      'cancelledSelect@depth1',
      'configSelect@depth1',
      'cancelledSelect@depth1',
      'deviceSelect@depth1',
      'ctx:exit',
      'isAgentConnected@depth0',
      // markJobFailed reopens its own short context — it must NOT run inside
      // Phase 1's (already-closed) context.
      'ctx:enter',
      'markFailed@depth1',
      'ctx:exit',
    ]);
  });

  it('holds no context past Phase 1 when the config is missing', async () => {
    wireSelects({ configFound: false });

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.isAgentConnectedAnywhere).not.toHaveBeenCalled();
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(ctxState.events).toEqual([
      'ctx:enter',
      'cancelledSelect@depth1',
      'configSelect@depth1',
      'markFailed@depth1',
      'ctx:exit',
    ]);
  });

  // #11027: the reason is explanatory. Dispatch has committed by the time it is
  // stored, so losing it must not turn an accepted full copy into a failed job.
  it('stores the diagnosed fallback reason, and only over a NULL', async () => {
    const realUpdate = mockDb.update.getMockImplementation()!;
    const payloads: Array<Record<string, unknown>> = [];
    mockDb.update.mockImplementation(((...args: unknown[]) => {
      const chain = (realUpdate as (...a: unknown[]) => { set: (p: Record<string, unknown>) => unknown })(...args);
      return { set: (payload: Record<string, unknown>) => { if (!('dispatchClaimedAt' in payload)) payloads.push(payload); return chain.set(payload); } };
    }) as never);

    await __testOnly.processDispatchBackup(DATA as any);

    // In the dispatch transaction: no base, so no reason yet (an older helper).
    expect(payloads[0]).toMatchObject({ baseSnapshotId: null, fullBackupReason: null });
    // After commit: the probe found no snapshot at all.
    expect(payloads[1]).toEqual({ fullBackupReason: 'no_prior_snapshot' });
  });

  it('still dispatches when storing the diagnosed fallback reason fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realUpdate = mockDb.update.getMockImplementation()!;
    let updates = 0;
    mockDb.update.mockImplementation(((...args: unknown[]) => {
      updates += 1;
      // The third UPDATE is the post-commit reason stamp (see the order above).
      if (updates === 3) throw new Error('reason stamp failed');
      return (realUpdate as (...a: unknown[]) => unknown)(...args);
    }) as never);

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: true });
    expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('diagnosing or recording the reason failed: reason stamp failed'));
    warn.mockRestore();
  });

  it('marks the job failed in Phase 5 (its own short context) when the outcome is offline', async () => {
    agentRelayMock.dispatchCommandToAgent.mockImplementation(async () => {
      ctxState.events.push(`wsDispatch@depth${ctxState.depth}`);
      return { status: 'offline' };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as any);

    expect(result).toEqual({ dispatched: false });
    expect(ctxState.events).toEqual([
      'ctx:enter',
      'cancelledSelect@depth1',
      'configSelect@depth1',
      'cancelledSelect@depth1',
      'deviceSelect@depth1',
      'ctx:exit',
      'isAgentConnected@depth0',
      'ctx:enter',
      'cancelledSelect@depth1',
      'dispatchClaim@depth1',
      'jobSelect@depth1',
      'cancelledSelect@depth1',
      'cancelledSelect@depth1',
      // D18 W01: stampDispatchPinAndIdentity's base-candidate lookup + the
      // tentative identity/lease stamp UPDATE, both inside this same short
      // context (no eligible base -> one candidate select, one update).
      'deviceIntegritySelect@depth1',
      'jobSeriesSelect@depth1',
      'baseCandidateSelect@depth1',
      'update@depth1',
      'baseFallbackProbeSelect@depth1',
      // #11027: the diagnosed fallback reason, still in this short context.
      'update@depth1',
      'recordExpectation@depth1',
      'ctx:exit',
      'ctx:enter',
      'deviceOrgSelect@depth1',
      'ctx:exit',
      'wsDispatch@depth0',
      'ctx:enter',
      'cancelledSelect@depth1',
      'markFailed@depth1',
      'ctx:exit',
    ]);
    warn.mockRestore();
  });
});

describe('processCleanupExpiredSnapshots DB-context scoping (D18 §3.7 / W02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ctxState.depth = 0;
    ctxState.events = [];
    mockDb.selectDistinct.mockReturnValue({
      from: vi.fn().mockImplementation(async () => {
        ctxState.events.push(`orgRowsSelect@depth${ctxState.depth}`);
        return [];
      }),
    });
  });

  it('calls sweepUnreferencedBackupObjects at depth 0 — never nested inside a held DB context', async () => {
    const { processCleanupExpiredSnapshots } = await import('./backupWorker');
    await processCleanupExpiredSnapshots();

    expect(sweepUnreferencedBackupObjectsMock).toHaveBeenCalledTimes(1);
    const sweepEvent = ctxState.events.find((e) => e.startsWith('sweepUnreferencedBackupObjects@'));
    expect(sweepEvent).toBe('sweepUnreferencedBackupObjects@depth0');
  });

  it('runs the org-row read inside a short context that closes before the sweep', async () => {
    const { processCleanupExpiredSnapshots } = await import('./backupWorker');
    await processCleanupExpiredSnapshots();

    const orgReadIndex = ctxState.events.indexOf('orgRowsSelect@depth1');
    const sweepIndex = ctxState.events.indexOf('sweepUnreferencedBackupObjects@depth0');
    expect(orgReadIndex).toBeGreaterThanOrEqual(0);
    expect(sweepIndex).toBeGreaterThan(orgReadIndex);
  });
});
