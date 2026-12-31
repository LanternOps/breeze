import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  deviceCommands: {
    id: 'deviceCommands.id',
    deviceId: 'deviceCommands.deviceId',
    status: 'deviceCommands.status',
    type: 'deviceCommands.type',
    targetRole: 'deviceCommands.targetRole',
    createdAt: 'deviceCommands.createdAt',
    executedAt: 'deviceCommands.executedAt',
    deliverBy: 'deviceCommands.deliverBy',
    submittedOrgId: 'deviceCommands.submittedOrgId',
    createdBy: 'deviceCommands.createdBy',
    payload: 'deviceCommands.payload',
    completedAt: 'deviceCommands.completedAt',
    result: 'deviceCommands.result',
    deviceIncarnation: 'deviceCommands.deviceIncarnation',
    bitlockerSuspend: 'deviceCommands.bitlockerSuspend',
    authorizationSubject: 'deviceCommands.authorizationSubject',
  },
  peripheralPolicyDeviceStates: {
    deviceId: 'peripheralPolicyDeviceStates.deviceId',
    deliveryStatus: 'peripheralPolicyDeviceStates.deliveryStatus',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    status: 'devices.status',
    partnerId: 'devices.partnerId',
    agentId: 'devices.agentId',
    installIncarnation: 'devices.installIncarnation',
    osType: 'devices.osType',
    agentVersion: 'devices.agentVersion',
  },
  users: {
    id: 'users.id',
    status: 'users.status',
  },
  organizations: {
    id: 'organizations.id',
    type: 'organizations.type',
  },
}));

// Spy on inArray/notInArray/isNull (pass-through to the real implementation)
// so both the #2774 drain-mode type filter and the #5128 deliver-by predicate
// are assertable without mocking all of drizzle.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    inArray: vi.fn((...args: Parameters<typeof actual.inArray>) => actual.inArray(...args)),
    notInArray: vi.fn((...args: Parameters<typeof actual.notInArray>) => actual.notInArray(...args)),
    isNull: vi.fn((...args: Parameters<typeof actual.isNull>) => actual.isNull(...args)),
    // #5128: spied so the deliver_by predicate's DISJUNCTION is assertable —
    // `and(...)` in its place would call isNull identically but withhold
    // every row that has a deadline.
    or: vi.fn((...args: Parameters<typeof actual.or>) => actual.or(...args)),
  };
});

const { partitionClaimableMock } = vi.hoisted(() => ({ partitionClaimableMock: vi.fn() }));

const revalidateCommandForDeliveryMock = vi.hoisted(() => vi.fn<() => Promise<string | null>>(async () => null));
// #7268: the lock-free preparation the claim runs BEFORE its transaction locks
// a row. Each test gets a fresh empty preparation (see beforeEach), so the
// assertions on what reaches partitionClaimable can name it.
const { prepareCommandRevalidationsMock } = vi.hoisted(() => ({ prepareCommandRevalidationsMock: vi.fn() }));
let PREPARED: ReadonlyMap<string, unknown>;
vi.mock('./commandClaimEligibility', () => ({
  partitionClaimable: partitionClaimableMock,
  prepareCommandRevalidations: prepareCommandRevalidationsMock,
  POWER_STATE_BARRIER_TYPES: new Set(['reboot', 'shutdown', 'reboot_safe_mode']),
  typeHolds: {},
  // The delivery-time revalidation seam. Registered for real by
  // services/topology/diagnosticDispatch; here it defaults to "deliver" so the
  // existing dispatch assertions keep exercising the claim path itself.
  registerCommandRevalidation: vi.fn(),
  registerTypeHold: vi.fn(),
  auditClaimCancels: vi.fn(),
  revalidateCommandForDelivery: revalidateCommandForDeliveryMock,
}));

const { syncOpenRemovalTargetsMock } = vi.hoisted(() => ({ syncOpenRemovalTargetsMock: vi.fn() }));
const lockInstallRowMock = vi.hoisted(() => vi.fn());
vi.mock('./softwareInstallRowLock', () => ({ lockInstallRowOfCommand: lockInstallRowMock }));
vi.mock('./softwareRemoval/outcomes', () => ({ syncOpenRemovalTargets: syncOpenRemovalTargetsMock }));

import { inArray, isNull, notInArray, or } from 'drizzle-orm';

import { db } from '../db';
import { TYPES_DELIVERED_IN_ORDER } from './commandReconcilePolicy';
import {
  claimPendingCommandForDelivery,
  claimPendingCommandsForDevice,
  releaseClaimedCommandDelivery,
  expireRefusedClaimedCommandDelivery,
  stripPamApplyDecidedByForClaim,
} from './commandDispatch';

const DEVICE_ROW = { id: 'dev-1', orgId: 'org-1', status: 'online', partnerId: 'partner-1' };

// #5128: the claim transaction now issues two extra lookups (the device row for
// claim-time eligibility, then a count of in-flight rows for the power-state
// barrier), so `where()` exposes BOTH the pending-scan chain
// (`.orderBy().limit().for()`) and a directly-awaitable `.limit()`.
function selectChain(pending: unknown[], opts: { device?: unknown; inFlight?: number } = {}) {
  const device = 'device' in opts ? opts.device : DEVICE_ROW;
  // Shared across every `where()` invocation: the device-row lookup consumes
  // the first queued value, the in-flight-count lookup the second. A fresh
  // `vi.fn()` per `where()` call would reset the once-queue and hand the
  // device row back to both lookups instead of advancing.
  const limit = vi.fn()
    .mockResolvedValueOnce(device === undefined ? [] : [device])
    .mockResolvedValueOnce([{ inFlight: opts.inFlight ?? 0 }]);
  const where = vi.fn(() => ({
    orderBy: vi.fn(() => ({
      limit: vi.fn(() => ({ for: vi.fn().mockResolvedValue(pending) })),
    })),
    limit,
  }));
  // The device-row lookup joins `organizations` for the org type.
  return vi.fn(() => ({
    from: vi.fn(() => ({ where, innerJoin: vi.fn(() => ({ where })) })),
  }));
}

/**
 * The single-command (WebSocket push) claim reads its candidate row inside a
 * savepoint transaction, joined to the device and its org and locked
 * `FOR UPDATE OF device_commands SKIP LOCKED`, then hands it to the SAME
 * claim-time eligibility (`partitionClaimable`) the heartbeat batch uses. The
 * savepoint's tx is `db` itself here.
 */
const DEFAULT_CANDIDATE = {
  id: 'cmd-1',
  type: 'script',
  deviceId: 'dev-1',
  payload: null,
  createdBy: 'user-1',
  submittedOrgId: 'org-1',
  deliverBy: null,
  targetRole: 'agent',
  deviceOrgId: 'org-1',
  deviceStatus: 'online',
  orgType: 'customer',
  deviceIncarnation: 1,
  deviceInstallIncarnation: 1,
  deviceAgentId: 'agent-1',
};
let candidateFor: ReturnType<typeof vi.fn>;
function stubSingleClaimCandidate(
  row: Record<string, unknown> | null = {},
  opts: { inFlight?: number } = {},
) {
  const candidate = row === null ? null : { ...DEFAULT_CANDIDATE, ...row };
  candidateFor = vi.fn().mockResolvedValue(candidate ? [candidate] : []);
  // `.limit(1)` is either locked (`.for(...)`, the candidate read) or awaited
  // directly (the in-flight count for the power-state barrier).
  const where = vi.fn(() => ({
    limit: vi.fn(() => Object.assign(Promise.resolve([{ inFlight: opts.inFlight ?? 0 }]), { for: candidateFor })),
  }));
  const joined: Record<string, unknown> = { where };
  joined.innerJoin = vi.fn(() => joined);
  vi.mocked(db.select).mockReturnValue({ from: vi.fn(() => joined) } as any);
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(db));
}

/** The note that a release adds to `result`. The merge itself runs in softwareInstallDeadline.integration.test.ts. */
const addedNote = (result: unknown): unknown => {
  const { sql: text, params } = new PgDialect().sqlToQuery(result as never);
  expect(text).toMatch(/\|\| \$\d+::jsonb$/);
  return JSON.parse(params.at(-1) as string);
};

describe('command dispatch helpers', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    revalidateCommandForDeliveryMock.mockResolvedValue(null);
    PREPARED = new Map();
    prepareCommandRevalidationsMock.mockImplementation(async () => PREPARED);
    partitionClaimableMock.mockImplementation(async (_tx: unknown, _dev: unknown, rows: any[]) => ({
      claimable: rows,
      cancelled: [],
      held: [],
    }));
  });

  it('claims a pending command for delivery only when the conditional update succeeds', async () => {
    stubSingleClaimCandidate();
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]),
        }),
      }),
    } as any);

    const result = await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

    expect(result).toEqual({
      status: 'claimed',
      id: 'cmd-1',
      executedAt: new Date('2026-03-31T00:00:00Z'),
      agentId: 'agent-1',
    });
  });

  it('hands the pusher the payload a revalidation narrowed', async () => {
    const payload = { patchIds: ['p1', 'p2'] };
    stubSingleClaimCandidate({ type: 'install_patches', payload });
    partitionClaimableMock.mockImplementationOnce(async (_tx: unknown, _dev: unknown, rows: any[]) => ({
      claimable: rows.map((row) => ({ ...row, payload: { patchIds: ['p2'] } })), cancelled: [], held: [],
    }));
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }) }),
    } as any);

    expect(await claimPendingCommandForDelivery('cmd-1')).toMatchObject({ status: 'claimed', payload: { patchIds: ['p2'] } });
  });

  // #8959 W3b: a claimed removal-run uninstall marks its run target running,
  // on the claim transaction (the helper contains its own failure).
  it('the push claim hands a claimed command to the removal target sync', async () => {
    const payload = { name: 'App', removalRunId: 'run-1' };
    stubSingleClaimCandidate({ type: 'software_uninstall', payload });
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }) }),
    } as any);

    await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

    expect(syncOpenRemovalTargetsMock).toHaveBeenCalledWith(db, [{ type: 'software_uninstall', deviceId: 'dev-1', payload }]);
  });

  it('the push claim marks nothing when the flip claimed nothing', async () => {
    stubSingleClaimCandidate({ type: 'software_uninstall', payload: { removalRunId: 'run-1' } });
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }),
    } as any);

    await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

    expect(syncOpenRemovalTargetsMock).not.toHaveBeenCalled();
  });

  it('the batch claim hands the claimed rows to the removal target sync, on its transaction', async () => {
    const claimedRow = { id: 'cmd-1', deviceId: 'dev-1', type: 'software_uninstall', payload: { removalRunId: 'run-1' }, status: 'sent' };
    const tx = {
      select: selectChain([{ id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:00Z') }]),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([claimedRow]) }) }),
      }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    expect(syncOpenRemovalTargetsMock).toHaveBeenCalledWith(tx, [claimedRow]);
  });

  // #8318 §6.4: an in-place F3 re-enroll changes the device's agent_id without
  // advancing its incarnation, so the flip itself re-checks the agent_id the
  // candidate read returned; a 0-row flip is not a claim and nothing is pushed.
  it('the single-command flip re-checks the agent_id read with the candidate, in the same statement', async () => {
    stubSingleClaimCandidate({ deviceAgentId: 'agent-read-in-claim' });
    const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where }) } as any);

    expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
      status: 'not_claimable', id: 'cmd-1',
    });
    const { sql: text, params } = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(text).toMatch(/EXISTS \(SELECT 1 FROM .+ WHERE .+ = .+ AND .+ = \$\d+\)/);
    expect(params).toContain('agent-read-in-claim');
  });

  it('returns only commands that were successfully claimed from pending state', async () => {
    const returning = vi.fn()
      .mockResolvedValueOnce([{ id: 'cmd-1', deviceId: 'dev-1', status: 'sent', createdAt: new Date('2026-03-31T00:00:00Z') }])
      .mockResolvedValueOnce([]);

    const tx = {
      select: selectChain([
        { id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:00Z') },
        { id: 'cmd-2', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:01Z') },
      ]),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning,
          }),
        }),
      }),
    };

    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.id).toBe('cmd-1');
    // No drain allowlist → no type filter applied.
    const typeLists = vi.mocked(inArray).mock.calls.filter(([column]) => (column as unknown) === 'deviceCommands.type').map(([, types]) => types);
    expect(typeLists).toEqual([TYPES_DELIVERED_IN_ORDER]); // in the ORDER BY only
  });

  // #8318 §6.4 (review of wave 1b-1): the batch flip re-checks the agent_id
  // the CALLER authenticated with, in the same statement, like the push flip.
  // An in-place F3 re-enroll changes it without advancing the incarnation.
  it('the batch flip re-checks the caller\'s authenticated agent_id in the same statement', async () => {
    partitionClaimableMock.mockImplementationOnce(async (_tx: unknown, _device: unknown, rows: Array<{ id: string }>) => ({
      claimable: rows, cancelled: [], held: [],
    }));
    const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
    const tx = {
      select: selectChain([
        { id: 'cmd-1', deviceId: 'dev-1', status: 'pending', deviceIncarnation: 1, createdAt: new Date('2026-03-31T00:00:00Z') },
      ]),
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where }) }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-authenticated', installIncarnation: 1 },
      10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    // The device changed hands since auth: the flip matched nothing, nothing is delivered.
    expect(claimed).toEqual([]);
    expect(where).toHaveBeenCalledTimes(1);
    const { sql: text, params } = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(text).toMatch(/EXISTS \(SELECT 1 FROM .+ WHERE .+ = .+ AND .+ = \$\d+\)/);
    expect(params).toContain('agent-authenticated');
  });

  // #2774 — during an offboarding drain the claim narrows to self_uninstall.
  it('applies the type allowlist to the claim query when provided', async () => {
    const tx = {
      select: selectChain([]),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', ['self_uninstall'], { peripheralPolicyProtocolVersion: 2 },
    );

    expect(claimed).toEqual([]);
    expect(vi.mocked(inArray)).toHaveBeenCalledWith('deviceCommands.type', ['self_uninstall']);
  });

  it('does not mutate unrelated protocol work during a self-uninstall-only claim', async () => {
    const tx = {
      select: selectChain([]),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 },
      10,
      'agent',
      ['self_uninstall'],
    );

    expect(claimed).toEqual([]);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('cancels queued peripheral v2 work when the claiming heartbeat omits capability 2', async () => {
    const cancelWhere = vi.fn().mockResolvedValue(undefined);
    const rejectWhere = vi.fn().mockResolvedValue(undefined);
    const tx = {
      select: selectChain([]),
      update: vi.fn()
        .mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: cancelWhere }) })
        .mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: rejectWhere }) }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 },
      10,
      'agent',
      undefined,
      { peripheralPolicyProtocolVersion: 0 },
    );

    expect(claimed).toEqual([]);
    expect(tx.update).toHaveBeenCalledTimes(2);
    expect(cancelWhere).toHaveBeenCalledTimes(1);
    expect(rejectWhere).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notInArray)).toHaveBeenCalledWith(
      'deviceCommands.type',
      ['peripheral_policy_sync_v2', 'agent_rollback_v1', 'pam_apply_v2', 'pam_cleanup_v2', 'pam_reconcile_v2', 'pam_request_notify'],
    );
  });

  it('withholds rollback when this heartbeat does not report protocol v1', async () => {
    const tx = {
      select: selectChain([]),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, {
      peripheralPolicyProtocolVersion: 2,
      rollbackProtocolVersion: 0,
      pamLifetimeProtocolVersion: 2,
    });

    expect(vi.mocked(notInArray)).toHaveBeenCalledWith(
      'deviceCommands.type',
      ['agent_rollback_v1', 'pam_reconcile_v2', 'pam_request_notify'],
    );
  });

  it('withholds PAM lifetime commands when this heartbeat does not report protocol v2', async () => {
    const tx = {
      select: selectChain([]),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, {
      peripheralPolicyProtocolVersion: 2,
      rollbackProtocolVersion: 1,
      pamLifetimeProtocolVersion: 0,
    });

    expect(vi.mocked(notInArray)).toHaveBeenCalledWith(
      'deviceCommands.type',
      ['pam_apply_v2', 'pam_cleanup_v2', 'pam_reconcile_v2', 'pam_request_notify'],
    );
  });

  it.each([undefined, 0, 2, 1])('gates reset on its independent protocol capability %s while PAM is unavailable', async (resetVersion) => {
    const tx = { select: selectChain([]), update: vi.fn() };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
    await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, {
      peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1,
      pamLifetimeProtocolVersion: 0, pamReconciliationResetProtocolVersion: resetVersion,
    });
    expect(vi.mocked(notInArray)).toHaveBeenCalledWith('deviceCommands.type',
      resetVersion === 1
        // A build that reports the reset capability knows the cleanup, which only
        // takes rights away, and runs it while its own check is unavailable.
        ? ['pam_apply_v2', 'pam_request_notify']
        : ['pam_apply_v2', 'pam_cleanup_v2', 'pam_reconcile_v2', 'pam_request_notify']);
  });

  // #8928 — the user-outcome notice is claimable only by agents that report
  // pamUserNotifyProtocolVersion 1 or 2 (#10190 W07) on THIS heartbeat.
  // Unsupported rows stay pending and expire at deliverBy.
  it.each([undefined, 0, 3, 1, 2])('gates pam_request_notify on pamUserNotifyProtocolVersion %s', async (notifyVersion) => {
    const tx = { select: selectChain([]), update: vi.fn() };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
    await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, {
      peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1,
      pamLifetimeProtocolVersion: 2, pamReconciliationResetProtocolVersion: 1,
      pamUserNotifyProtocolVersion: notifyVersion,
    });
    if (notifyVersion === 1 || notifyVersion === 2) {
      expect(vi.mocked(notInArray)).not.toHaveBeenCalledWith('deviceCommands.type', expect.arrayContaining(['pam_request_notify']));
    } else {
      expect(vi.mocked(notInArray)).toHaveBeenCalledWith('deviceCommands.type', ['pam_request_notify']);
    }
  });

  // #10190 W07: a pam_apply_v2 built with decidedBy for a notify-v2 agent
  // can be claimed after the device rolled back to an agent whose strict
  // decoder rejects the key. The claim hands such a caller the payload
  // without it.
  it.each([
    [2, true], [1, false], [0, false], [undefined, false],
  ])('pam_apply_v2 claimed with pamUserNotifyProtocolVersion %s keeps decidedBy: %s', async (notifyVersion, keeps) => {
    expect(stripPamApplyDecidedByForClaim([
      { id: 'c1', type: 'pam_apply_v2', payload: { protocolVersion: 2, requestId: 'r1', decidedBy: { technicianName: 'Dana' } } },
      { id: 'c2', type: 'pam_cleanup_v2', payload: { protocolVersion: 2, decidedBy: 'untouched' } },
      { id: 'c3', type: 'pam_apply_v2', payload: { protocolVersion: 2, requestId: 'r2' } },
    ] as never, { pamUserNotifyProtocolVersion: notifyVersion }).map((c) => (c as { payload: unknown }).payload)).toEqual([
      keeps
        ? { protocolVersion: 2, requestId: 'r1', decidedBy: { technicianName: 'Dana' } }
        : { protocolVersion: 2, requestId: 'r1' },
      { protocolVersion: 2, decidedBy: 'untouched' },
      { protocolVersion: 2, requestId: 'r2' },
    ]);
  });

  it('expires a refused claim so no heartbeat claims it again and the reaper reports why', async () => {
    const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
    const set = vi.fn().mockReturnValue({ where });
    vi.mocked(db.update).mockReturnValue({ set } as any);
    const claimedAt = new Date('2026-03-31T00:00:00Z');

    await expireRefusedClaimedCommandDelivery('cmd-1', claimedAt, 'later', 'destination no longer resolves');

    const setArg = set.mock.calls[0]![0] as {
      status: string;
      executedAt: null;
      deliverBy: unknown;
      result: unknown;
    };
    expect(setArg.status).toBe('pending');
    expect(setArg.executedAt).toBeNull();
    // A deadline at "now" is excluded by every claim query (deliver_by > now)
    // and picked up by the reaper's delivery clock, which owns propagation to
    // restore jobs and DR executions.
    expect(new PgDialect().sqlToQuery(setArg.deliverBy as never)).toMatchObject({ sql: 'clock_timestamp()' });
    expect(addedNote(setArg.result)).toEqual({ deliveryRefusal: 'destination no longer resolves' });
    // CAS on the observed claim, exactly like a release.
    const { params } = new PgDialect().sqlToQuery(where.mock.calls[0]![0] as never);
    expect(params).toEqual(expect.arrayContaining([
      'deviceCommands.id', 'cmd-1',
      'deviceCommands.status', 'sent',
      'deviceCommands.executedAt',
    ]));
  });

  it('releases a claimed command back to pending state', async () => {
    const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where,
      }),
    } as any);

    await releaseClaimedCommandDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'), 'later');

    expect(where).toHaveBeenCalledTimes(1);
  });

  it('asks for the result row of an install only when the claim has committed', async () => {
    const at = new Date('2026-03-31T00:00:00Z');
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }),
    } as any);
    lockInstallRowMock.mockClear();

    await releaseClaimedCommandDelivery('cmd-1', at, 'same_transaction');
    await expireRefusedClaimedCommandDelivery('cmd-1', at, 'same_transaction', 'refused');
    expect(lockInstallRowMock).not.toHaveBeenCalled();

    vi.mocked(db.update).mockClear();
    await releaseClaimedCommandDelivery('cmd-1', at, 'later');
    await expireRefusedClaimedCommandDelivery('cmd-1', at, 'later', 'refused');
    expect(lockInstallRowMock.mock.calls).toEqual([[db, 'cmd-1'], [db, 'cmd-1']]);
    const [firstLock, secondLock] = lockInstallRowMock.mock.invocationCallOrder;
    const [firstWrite, secondWrite] = vi.mocked(db.update).mock.invocationCallOrder;
    expect(firstLock).toBeLessThan(firstWrite!);
    expect(secondLock).toBeLessThan(secondWrite!);
  });

  // #8959 W3b: a released (or refused) claim hands its row back to the removal
  // target sync, so a target marked running at claim returns to queued.
  it('a release and a refused-claim expiry hand the released row to the removal target sync', async () => {
    const released = [{ type: 'software_uninstall', deviceId: 'dev-1', payload: { removalRunId: 'run-1' } }];
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(released) }) }),
    } as any);

    await releaseClaimedCommandDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'), 'later');
    expect(syncOpenRemovalTargetsMock).toHaveBeenLastCalledWith(db, released);
    await expireRefusedClaimedCommandDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'), 'later', 'refused');
    expect(syncOpenRemovalTargetsMock).toHaveBeenCalledTimes(2);
  });

  it('records why delivery was deferred when a released command carries a reason, and nothing otherwise', async () => {
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) });
    vi.mocked(db.update).mockReturnValue({ set } as any);

    await releaseClaimedCommandDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'), 'later', 'index still being prepared');
    expect(set).toHaveBeenLastCalledWith({ status: 'pending', executedAt: null, result: expect.anything() });
    expect(addedNote(set.mock.lastCall![0].result)).toEqual({ deliveryDeferred: 'index still being prepared' });

    await releaseClaimedCommandDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'), 'later');
    expect(set).toHaveBeenLastCalledWith({ status: 'pending', executedAt: null });
  });

  // #5128: the pending-scan predicate must exclude rows whose deadline has
  // already passed — those belong to the reaper, not to a claiming heartbeat.
  it('excludes a command whose deliver_by has already passed from the claim query', async () => {
    const tx = {
      select: selectChain([]),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, {
      peripheralPolicyProtocolVersion: 2,
    });

    expect(vi.mocked(isNull)).toHaveBeenCalledWith('deviceCommands.deliverBy');

    // Asserting that the helper was CALLED is not enough: swapping the `or(...)`
    // that joins the two halves for an `and(...)` calls it all the same while excluding
    // every row that HAS a deliver_by from delivery. Compile the actual joined
    // predicate and require the DISJUNCTION.
    expect(vi.mocked(or)).toHaveBeenCalled();
    const deadlineArm = vi.mocked(or).mock.results[0]!.value;
    const { sql: sqlText } = new PgDialect().sqlToQuery(deadlineArm as never);
    expect(sqlText).toMatch(/is null or /i);
    // The clock of the database at the statement, never a time that this process read.
    expect(sqlText).toMatch(/> clock_timestamp\(\)/);
  });

  // #5128 §G: claim-time eligibility can veto rows the pending scan returned
  // (e.g. the device moved org since the command was queued) — only the rows
  // it marks claimable may proceed to the per-row claim UPDATE.
  it('claims only the rows claim-time eligibility returns', async () => {
    const pendingRows = [
      { id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:00Z') },
      { id: 'cmd-2', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:01Z') },
    ];
    partitionClaimableMock.mockResolvedValue({
      claimable: [pendingRows[0]],
      cancelled: [{ id: 'cmd-2', reason: 'device_moved_org' }],
      held: [],
    });

    const returning = vi.fn().mockResolvedValue([
      { id: 'cmd-1', deviceId: 'dev-1', status: 'sent', createdAt: new Date('2026-03-31T00:00:00Z') },
    ]);
    const tx = {
      select: selectChain(pendingRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
        }),
      }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.id).toBe('cmd-1');
    expect(returning).toHaveBeenCalledTimes(1);
  });

  // #5128: if the device vanished (deleted / moved) between the pending scan
  // and the eligibility check, nothing in the batch may be delivered.
  it('returns nothing when the device row has vanished mid-claim', async () => {
    const tx = {
      select: selectChain(
        [{ id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:00Z') }],
        { device: undefined },
      ),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    expect(claimed).toEqual([]);
    expect(tx.update).not.toHaveBeenCalled();
    expect(partitionClaimableMock).not.toHaveBeenCalled();
  });

  // #5128: the power-state barrier inside partitionClaimable needs the count
  // of already-`sent` rows for this device/role — that count must reach it.
  it('passes the in-flight sent count to claim-time eligibility', async () => {
    const pendingRows = [
      { id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:00Z') },
    ];
    const returning = vi.fn().mockResolvedValue([
      { id: 'cmd-1', deviceId: 'dev-1', status: 'sent', createdAt: new Date('2026-03-31T00:00:00Z') },
    ]);
    const tx = {
      select: selectChain(pendingRows, { inFlight: 3 }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
        }),
      }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    expect(partitionClaimableMock).toHaveBeenCalledWith(
      tx,
      DEVICE_ROW,
      pendingRows,
      { inFlight: 3, prepared: PREPARED },
    );
  });

  // #5128: the single-command delivery UPDATE carries the same deadline
  // predicate as the batch scan, so a stale row can't be delivered directly.
  it('the single-command claim refuses a row past its delivery deadline', async () => {
    stubSingleClaimCandidate();
    const where = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]),
    });
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where }),
    } as any);

    await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

    expect(where).toHaveBeenCalledTimes(1);
    expect(vi.mocked(isNull)).toHaveBeenCalledWith('deviceCommands.deliverBy');
    const { sql: sqlText } = new PgDialect().sqlToQuery(where.mock.calls[0]![0] as never);
    expect(sqlText).toMatch(/is null or \$\d+ > clock_timestamp\(\)/i);
  });
  it('the batch claim hands the device org type to claim-time eligibility', async () => {
    const pendingRows = [
      { id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date('2026-03-31T00:00:00Z') },
    ];
    const parkedDevice = { ...DEVICE_ROW, orgType: 'unassigned_pool' };
    partitionClaimableMock.mockResolvedValue({
      claimable: [],
      cancelled: [{ id: 'cmd-1', reason: 'device_pending_assignment' }],
      held: [],
    });
    const tx = {
      select: selectChain(pendingRows, { device: parkedDevice }),
      update: vi.fn(),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
    );

    expect(claimed).toEqual([]);
    expect(partitionClaimableMock).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ orgType: 'unassigned_pool' }),
      pendingRows,
      { inFlight: 0, prepared: PREPARED },
    );
  });

  describe('the WebSocket push claim applies the heartbeat claim-time eligibility', () => {
    function stubSentUpdate() {
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }),
      });
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return set;
    }

    it('hands the candidate and the device\'s CURRENT org/status/org type to partitionClaimable on the claim tx', async () => {
      stubSingleClaimCandidate({ deviceOrgId: 'org-2', deviceStatus: 'online', orgType: 'customer' });
      stubSentUpdate();

      await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

      expect(partitionClaimableMock).toHaveBeenCalledTimes(1);
      const [tx, device, rows] = partitionClaimableMock.mock.calls[0]!;
      expect(tx).toBe(db);
      expect(device).toEqual({ id: 'dev-1', orgId: 'org-2', status: 'online', orgType: 'customer', installIncarnation: 1 });
      expect(rows).toEqual([
        expect.objectContaining({ id: 'cmd-1', type: 'script', createdBy: 'user-1', submittedOrgId: 'org-1' }),
      ]);
      // Locked like the heartbeat scan, and only the command row.
      expect(candidateFor).toHaveBeenCalledWith('update', expect.objectContaining({ skipLocked: true }));
    });

    it('does not push a command whose requester is no longer active', async () => {
      stubSingleClaimCandidate();
      partitionClaimableMock.mockResolvedValue({
        claimable: [],
        cancelled: [{ id: 'cmd-1', reason: 'requester_inactive' }],
        held: [],
      });
      const set = stubSentUpdate();

      expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
        status: 'cancelled', id: 'cmd-1', reason: 'requester_inactive',
      });
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));
    });

    it('does not push a command queued before the device moved to another org', async () => {
      stubSingleClaimCandidate({ submittedOrgId: 'org-1', deviceOrgId: 'org-2' });
      partitionClaimableMock.mockResolvedValue({
        claimable: [],
        cancelled: [{ id: 'cmd-1', reason: 'device_moved_org' }],
        held: [],
      });
      const set = stubSentUpdate();

      expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
        status: 'cancelled', id: 'cmd-1', reason: 'device_moved_org',
      });
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'sent' }));
    });

    it('leaves a held command pending (not pushed, not cancelled)', async () => {
      stubSingleClaimCandidate({ type: 'install_patches' });
      partitionClaimableMock.mockResolvedValue({
        claimable: [],
        cancelled: [],
        held: [{ id: 'cmd-1', reason: 'held_maintenance_suppression' }],
      });
      const set = stubSentUpdate();

      expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
        status: 'held', id: 'cmd-1', reason: 'held_maintenance_suppression',
      });
      expect(set).not.toHaveBeenCalled();
    });

    it('passes the device\'s in-flight count for a power-state command', async () => {
      stubSingleClaimCandidate({ type: 'reboot' }, { inFlight: 2 });
      partitionClaimableMock.mockResolvedValue({
        claimable: [],
        cancelled: [],
        held: [{ id: 'cmd-1', reason: 'power_state_barrier' }],
      });
      stubSentUpdate();

      expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
        status: 'held', id: 'cmd-1', reason: 'power_state_barrier',
      });
      expect(partitionClaimableMock.mock.calls[0]![3]).toEqual({ inFlight: 2, prepared: PREPARED });
    });

    it('control: a command every check admits is still pushed', async () => {
      stubSingleClaimCandidate();
      const set = stubSentUpdate();

      const at = new Date('2026-03-31T00:00:00Z');
      expect(await claimPendingCommandForDelivery('cmd-1', at)).toEqual({
        status: 'claimed', id: 'cmd-1', executedAt: at, agentId: 'agent-1',
      });
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent', executedAt: at }));
    });

    it('a lost lock race (40P01) inside the claim is reported as held, not thrown, and nothing is pushed', async () => {
      stubSingleClaimCandidate();
      partitionClaimableMock.mockRejectedValue(
        Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      );
      const set = stubSentUpdate();

      expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
        status: 'held', id: 'cmd-1', reason: 'claim_lock_conflict',
      });
      expect(set).not.toHaveBeenCalled();
    });

    it('any other error inside the claim still propagates', async () => {
      stubSingleClaimCandidate();
      partitionClaimableMock.mockRejectedValue(Object.assign(new Error('boom'), { code: '42P01' }));
      stubSentUpdate();

      await expect(claimPendingCommandForDelivery('cmd-1')).rejects.toThrow('boom');
    });

    it('reports not_claimable without consulting eligibility when the row is gone, locked or not pending', async () => {
      stubSingleClaimCandidate(null);
      const set = stubSentUpdate();

      expect(await claimPendingCommandForDelivery('cmd-1')).toEqual({ status: 'not_claimable', id: 'cmd-1' });
      expect(partitionClaimableMock).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });
  });
  it('a parked device claimed under the removal allowlist hands its refused rows to eligibility to cancel', async () => {
    const refusedRows = [{ id: 'cmd-script', type: 'script', deviceId: 'dev-1', status: 'pending' }];
    const allowedRows = [{ id: 'cmd-uninstall', type: 'self_uninstall', deviceId: 'dev-1', status: 'pending' }];
    const parkedDevice = { ...DEVICE_ROW, orgType: 'unassigned_pool' };
    const forMock = vi.fn()
      .mockResolvedValueOnce(refusedRows) // the refused-work scan
      .mockResolvedValueOnce(allowedRows); // the allowlisted pending scan
    const limit = vi.fn()
      .mockResolvedValueOnce([parkedDevice]) // parked check (org type)
      .mockResolvedValueOnce([parkedDevice]) // claim-time eligibility device read
      .mockResolvedValueOnce([{ inFlight: 0 }]);
    const where = vi.fn(() => ({
      orderBy: vi.fn(() => ({ limit: vi.fn(() => ({ for: forMock })) })),
      limit,
    }));
    const tx = {
      select: vi.fn(() => ({ from: vi.fn(() => ({ where, innerJoin: vi.fn(() => ({ where })) })) })),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([allowedRows[0]]) }),
        }),
      }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
    partitionClaimableMock.mockImplementation(async (_tx: unknown, _dev: unknown, rows: any[]) => ({
      claimable: rows.filter((r) => r.type === 'self_uninstall'),
      cancelled: rows.filter((r) => r.type !== 'self_uninstall').map((r) => ({ id: r.id, reason: 'device_pending_assignment' })),
      held: [],
    }));

    const claimed = await claimPendingCommandsForDevice(
      { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', ['self_uninstall'], { peripheralPolicyProtocolVersion: 2 },
    );

    expect(partitionClaimableMock).toHaveBeenCalledWith(tx, parkedDevice, refusedRows);
    expect(vi.mocked(notInArray)).toHaveBeenCalledWith('deviceCommands.type', ['self_uninstall']);
    expect(claimed.map((c: any) => c.id)).toEqual(['cmd-uninstall']);
  });

  // #13202 — a restart the server marked to suspend BitLocker is delivered only
  // to a Windows device whose CURRENT agent can suspend, so every claim path
  // reads the device's OS and agent version, and the push path the marker.
  describe('#13202: every claim path reads os type and agent version for eligibility', () => {
    const selectedShapes = (select: ReturnType<typeof vi.fn>) =>
      select.mock.calls
        .map((c) => c[0] as Record<string, unknown> | undefined)
        .filter((shape): shape is Record<string, unknown> => shape !== undefined);

    it('the push claim selects the device os/agent version and the row marker, and hands them on', async () => {
      stubSingleClaimCandidate({
        type: 'reboot', deviceOsType: 'windows', deviceAgentVersion: '0.140.0', bitlockerSuspend: true,
      });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }),
        }),
      } as any);

      await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

      expect(selectedShapes(vi.mocked(db.select) as any)[0]).toMatchObject({
        deviceOsType: 'devices.osType',
        deviceAgentVersion: 'devices.agentVersion',
        bitlockerSuspend: 'deviceCommands.bitlockerSuspend',
      });
      const [, device, rows] = partitionClaimableMock.mock.calls[0]!;
      expect(device).toMatchObject({ osType: 'windows', agentVersion: '0.140.0' });
      expect(rows).toEqual([expect.objectContaining({ id: 'cmd-1', bitlockerSuspend: true })]);
    });

    it('#5137: the push claim selects the captured requester and hands it on', async () => {
      const authorizationSubject = { v: 1, kind: 'user', userId: 'user-1', permission: { resource: 'devices', action: 'execute' } };
      stubSingleClaimCandidate({ authorizationSubject });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }),
        }),
      } as any);

      await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'));

      expect(selectedShapes(vi.mocked(db.select) as any)[0]).toMatchObject({
        authorizationSubject: 'deviceCommands.authorizationSubject',
      });
      expect(partitionClaimableMock.mock.calls[0]![2]).toEqual([expect.objectContaining({ id: 'cmd-1', authorizationSubject })]);
    });

    it('the heartbeat batch claim reads os type and agent version on its device read', async () => {
      const pendingRows = [{ id: 'cmd-1', deviceId: 'dev-1', status: 'pending', createdAt: new Date() }];
      const tx = {
        select: selectChain(pendingRows),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
          }),
        }),
      };
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

      await claimPendingCommandsForDevice(
        { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
      );

      const deviceRead = selectedShapes(tx.select).find((shape) => 'orgType' in shape);
      expect(deviceRead).toMatchObject({ osType: 'devices.osType', agentVersion: 'devices.agentVersion' });
    });

    it('the parked-device path reads os type and agent version on its device read', async () => {
      const parkedDevice = { ...DEVICE_ROW, orgType: 'unassigned_pool' };
      const forMock = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      const limit = vi.fn().mockResolvedValueOnce([parkedDevice]);
      const where = vi.fn(() => ({ orderBy: vi.fn(() => ({ limit: vi.fn(() => ({ for: forMock })) })), limit }));
      const tx = {
        select: vi.fn((_shape?: unknown) => ({ from: vi.fn(() => ({ where, innerJoin: vi.fn(() => ({ where })) })) })),
        update: vi.fn(),
      };
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

      await claimPendingCommandsForDevice(
        { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', ['self_uninstall'], { peripheralPolicyProtocolVersion: 2 },
      );

      expect(selectedShapes(tx.select)[0]).toMatchObject({
        orgType: 'organizations.type', osType: 'devices.osType', agentVersion: 'devices.agentVersion',
      });
    });
  });

  it('a drain allowlist on a device in an ordinary org leaves refused rows alone', async () => {
    const tx = { select: selectChain([]), update: vi.fn() };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

    await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', ['self_uninstall'], { peripheralPolicyProtocolVersion: 2 });

    expect(partitionClaimableMock).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  // #7268: a revalidation input that lives outside Postgres (the topology arm
  // actor's permission-authority version, in Redis) is resolved BEFORE the
  // claim transaction opens, so no network wait happens while the claim holds
  // `device_commands` row locks. Pinned as an ordering: the preparation runs,
  // THEN the transaction begins and locks rows, and eligibility gets the
  // already-resolved preparation instead of reaching for Redis itself.
  describe('#7268: revalidation inputs are prepared before the claim locks any row', () => {
    function recordTransaction(events: string[], tx: unknown) {
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => {
        events.push('tx:begin');
        try {
          return await fn(tx);
        } finally {
          events.push('tx:end');
        }
      });
    }

    it('heartbeat claim: prepare, then lock, then eligibility with the preparation', async () => {
      const events: string[] = [];
      const prepared = new Map([['topology_interface_poll', new Map([['user-1', '["1","2"]']])]]);
      prepareCommandRevalidationsMock.mockImplementation(async () => {
        events.push('prepare');
        return prepared;
      });
      const pending = [{ id: 'cmd-1', type: 'topology_interface_poll', deviceId: 'dev-1', status: 'pending', deviceIncarnation: 1 }];
      const limit = vi.fn()
        .mockResolvedValueOnce([DEVICE_ROW])
        .mockResolvedValueOnce([{ inFlight: 0 }]);
      const lock = vi.fn(async () => {
        events.push('lock');
        return pending;
      });
      const where = vi.fn(() => ({ orderBy: vi.fn(() => ({ limit: vi.fn(() => ({ for: lock })) })), limit }));
      const tx = {
        select: vi.fn(() => ({ from: vi.fn(() => ({ where, innerJoin: vi.fn(() => ({ where })) })) })),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }),
        }),
      };
      recordTransaction(events, tx);
      partitionClaimableMock.mockImplementation(async (_tx: unknown, _dev: unknown, rows: any[]) => {
        events.push('eligibility');
        return { claimable: rows, cancelled: [], held: [] };
      });

      await claimPendingCommandsForDevice(
        { deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
      );

      expect(events).toEqual(['prepare', 'tx:begin', 'lock', 'eligibility', 'tx:end']);
      expect(prepareCommandRevalidationsMock).toHaveBeenCalledWith(db, { deviceId: 'dev-1', targetRole: 'agent', typeAllowlist: undefined });
      expect(partitionClaimableMock).toHaveBeenCalledWith(tx, DEVICE_ROW, pending, { inFlight: 0, prepared });
    });

    it('heartbeat claim: the drain allowlist scopes the preparation too', async () => {
      const tx = { select: selectChain([]), update: vi.fn() };
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));

      await claimPendingCommandsForDevice({ deviceId: 'dev-1', agentId: 'agent-1', installIncarnation: 1 }, 10, 'watchdog', ['self_uninstall']);

      expect(prepareCommandRevalidationsMock).toHaveBeenCalledWith(db, { deviceId: 'dev-1', targetRole: 'watchdog', typeAllowlist: ['self_uninstall'] });
    });

    it('push claim: prepare the one command, then lock it, then eligibility with the preparation', async () => {
      const events: string[] = [];
      const prepared = new Map([['topology_interface_poll', new Map([['user-1', '["1","2"]']])]]);
      prepareCommandRevalidationsMock.mockImplementation(async () => {
        events.push('prepare');
        return prepared;
      });
      stubSingleClaimCandidate({ type: 'topology_interface_poll' });
      const locked = candidateFor;
      candidateFor.mockImplementation(async () => {
        events.push('lock');
        return [{ ...DEFAULT_CANDIDATE, type: 'topology_interface_poll' }];
      });
      recordTransaction(events, db);
      partitionClaimableMock.mockImplementation(async (_tx: unknown, _dev: unknown, rows: any[]) => {
        events.push('eligibility');
        return { claimable: [], cancelled: [], held: rows.map((r) => ({ id: r.id, reason: 'revalidation_unprepared' })) };
      });

      expect(await claimPendingCommandForDelivery('cmd-1', new Date('2026-03-31T00:00:00Z'))).toEqual({
        status: 'held', id: 'cmd-1', reason: 'revalidation_unprepared',
      });

      expect(locked).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['prepare', 'tx:begin', 'lock', 'eligibility', 'tx:end']);
      expect(prepareCommandRevalidationsMock).toHaveBeenCalledWith(db, { commandId: 'cmd-1' });
      expect(partitionClaimableMock).toHaveBeenCalledWith(db, expect.anything(), expect.anything(), { inFlight: 0, prepared });
    });
  });
});
