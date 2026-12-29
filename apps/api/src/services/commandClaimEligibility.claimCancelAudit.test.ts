import { beforeEach, describe, expect, it, vi } from 'vitest';

// The claim-cancel audit row: which org it is written to. The row names the
// requester and the command, so it belongs to the org that submitted the
// command, not to whichever org the device sits in when it next claims.

const { auditMock, storedCancelledMock, propagateMock, afterExitTasks } = vi.hoisted(() => ({
  auditMock: vi.fn(),
  storedCancelledMock: vi.fn(),
  propagateMock: vi.fn(),
  afterExitTasks: [] as Array<() => Promise<void>>,
}));

vi.mock('../db', () => ({
  runAfterDbContextExit: (_label: string, fn: () => Promise<void>) => {
    afterExitTasks.push(fn);
  },
}));
vi.mock('../db/schema', () => ({
  deviceCommands: {
    id: 'dc.id',
    type: 'dc.type',
    status: 'dc.status',
  },
}));
vi.mock('./auditService', () => ({ createAuditLogAsync: (...a: unknown[]) => auditMock(...(a as [])) }));
vi.mock('./commandCancelPropagation', () => ({
  commandStoredAsCancelled: (...a: unknown[]) => storedCancelledMock(...(a as [])),
  propagateCancelledDeviceCommands: (...a: unknown[]) => propagateMock(...(a as [])),
}));
vi.mock('./partnerTrust.commands', () => ({
  assertDeviceExecuteAllowed: async () => undefined,
  createDeviceExecuteBatchGate: () => async () => undefined,
  TrustDeniedError: class TrustDeniedError extends Error {},
}));
vi.mock('./sensitiveCommandPayload', () => ({ terminalPayloadErasureSet: () => ({ payload: null }) }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./agentOsFloorCommands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentOsFloorCommands')>()),
  agentOsFloorRefusal: async () => null,
}));
vi.mock('./networkIsolation/upgradeFloor', () => ({ isolationUpgradeFloorRefusal: async () => null }));

import {
  CLAIM_CANCEL_AUDIT_ACTION,
  auditClaimCancels,
  partitionClaimable,
  registerCommandRevalidation,
  __resetCommandRevalidationsForTests,
  __resetEligibilityFaultThrottleForTests,
  __resetTypeHoldsForTests,
} from './commandClaimEligibility';

const SOURCE_ORG = '22222222-2222-4222-8222-222222222222';
const NEW_ORG = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const device = {
  id: 'd1', orgId: NEW_ORG, status: 'online', orgType: 'customer', installIncarnation: 1,
  osType: 'windows', agentVersion: '1.0.0',
};

type Row = Parameters<typeof partitionClaimable>[2][number];
const row = (over: Partial<Row> = {}): Row => ({
  id: 'c1',
  type: 'software_install',
  deviceIncarnation: 1,
  createdBy: USER,
  submittedOrgId: SOURCE_ORG,
  deliverBy: null,
  payload: null,
  bitlockerSuspend: false,
  authorizationSubject: null,
  ...over,
});

function tx(opts: { requesterActive?: boolean } = {}) {
  const active = opts.requesterActive ?? true;
  const returning = vi.fn().mockResolvedValue([{ id: 'flipped' }]);
  const where = vi.fn().mockReturnValue({ returning });
  const set = vi.fn().mockReturnValue({ where });
  return {
    update: vi.fn().mockReturnValue({ set }),
    transaction: async (fn: (sp: unknown) => Promise<unknown>) =>
      fn({ execute: async () => [{ active }] }),
  } as never;
}

async function drainAfterExit(): Promise<void> {
  while (afterExitTasks.length > 0) await afterExitTasks.shift()!();
}

describe('claim-cancel audit row placement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    afterExitTasks.length = 0;
    storedCancelledMock.mockResolvedValue(true);
    __resetTypeHoldsForTests();
    __resetEligibilityFaultThrottleForTests();
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('software_install', async () => null);
    auditClaimCancels(['software_install']);
  });

  it('a command cancelled because the device moved org is audited in the org that submitted it', async () => {
    const r = await partitionClaimable(tx(), device, [row()]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'device_moved_org' }]);
    await drainAfterExit();

    expect(auditMock).toHaveBeenCalledTimes(1);
    const entry = auditMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(entry.action).toBe(CLAIM_CANCEL_AUDIT_ACTION);
    expect(entry.orgId).toBe(SOURCE_ORG);
    expect(entry.details).toMatchObject({ requesterId: USER, reason: 'device_moved_org' });
  });

  it('no audit row for a moved-org cancel lands in the device\'s current org', async () => {
    await partitionClaimable(tx(), device, [row()]);
    await drainAfterExit();
    for (const [entry] of auditMock.mock.calls) {
      expect((entry as { orgId: string }).orgId).not.toBe(NEW_ORG);
    }
  });

  it('a cancel for any other reason on a same-org row is audited in that org', async () => {
    const r = await partitionClaimable(tx({ requesterActive: false }), device, [row({ submittedOrgId: NEW_ORG })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'requester_inactive' }]);
    await drainAfterExit();
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![0]).toMatchObject({ orgId: NEW_ORG });
  });

  it('a legacy row with no submitted org is audited in the device\'s org', async () => {
    const r = await partitionClaimable(tx({ requesterActive: false }), device, [row({ submittedOrgId: null })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'requester_inactive' }]);
    await drainAfterExit();
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![0]).toMatchObject({ orgId: NEW_ORG });
  });

  // A modern row whose submitting org was deleted has no org to carry the
  // requester to. The row falls back to the device's current org, which may be
  // a different tenant after a move, so it must not name the requester there.
  it('a cancel because the submitting org was erased is audited without the requester', async () => {
    const r = await partitionClaimable(tx(), device, [row({ submittedOrgId: null, deliverBy: new Date('2026-12-10T00:00:00Z') })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'submitter_org_erased' }]);
    await drainAfterExit();
    expect(auditMock).toHaveBeenCalledTimes(1);
    const entry = auditMock.mock.calls[0]![0] as { orgId: string; details: Record<string, unknown> };
    expect(entry.orgId).toBe(NEW_ORG);
    expect(entry.details).toMatchObject({ commandType: 'software_install', deviceId: 'd1', reason: 'submitter_org_erased' });
    expect(entry.details).not.toHaveProperty('requesterId');
    expect(JSON.stringify(entry)).not.toContain(USER);
  });
});
