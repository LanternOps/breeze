import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queueCommandMock, selectMock, updateMock, approverMock, setMock } = vi.hoisted(() => ({
  approverMock: vi.fn(),
  setMock: vi.fn(),
  queueCommandMock: vi.fn(),
  selectMock: vi.fn(),
  updateMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class { close = vi.fn(); on = vi.fn(); },
  Job: class {},
}));

vi.mock('../db', () => ({
  db: { select: selectMock, update: updateMock },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  cisBaselines: {},
  cisRemediationActions: {
    id: 'cisRemediationActions.id',
    orgId: 'cisRemediationActions.orgId',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
  },
  organizations: {},
}));

vi.mock('../services/commandQueue', () => ({ queueCommand: queueCommandMock }));
vi.mock('../services/cisHardening', () => ({ normalizeCisSchedule: vi.fn() }));
vi.mock('../services/cisCatalog', () => ({ seedDefaultCisCheckCatalog: vi.fn() }));
vi.mock('../services/eventBus', () => ({ publishEvent: vi.fn() }));
vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/sensitiveDataPolicyAuthority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/sensitiveDataPolicyAuthority')>()),
  resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext: approverMock,
}));

import { __testOnly } from './cisJobs';
import { CIS_ROLLBACK_NOT_AVAILABLE_CODE, CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE } from '../services/cisRollback';
import { captureException } from '../services/sentry';
import { TenantInactiveCommandRefusedError } from '../services/tenantWorkEligibility';

const ACTION = {
  id: 'action-1',
  orgId: 'org-source',
  deviceId: 'device-1',
  baselineId: 'baseline-1',
  baselineResultId: 'result-1',
  checkId: 'check-1',
  action: 'apply',
  status: 'queued',
  approvalStatus: 'approved',
  approvedBy: 'approver-1',
  approvedAt: new Date(),
  requestedBy: 'user-1',
  details: {},
};

function selectRows(rows: unknown[], lock = false) {
  const where = vi.fn().mockReturnValue(lock
    ? { for: vi.fn().mockResolvedValue(rows) }
    : { limit: vi.fn().mockResolvedValue(rows) });
  return { from: vi.fn().mockReturnValue({ where }) };
}

describe('CIS remediation device organization authority', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queueCommandMock.mockResolvedValue({ id: 'command-1' });
    setMock.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    updateMock.mockReturnValue({ set: setMock });
    approverMock.mockResolvedValue({ kind: 'organization_unrestricted', siteIds: null, userId: 'approver-1' });
  });

  it('refuses a queued source-org action when the target device is now in another org', async () => {
    selectMock
      .mockReturnValueOnce(selectRows([ACTION]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: 'org-destination' }], true))
      .mockReturnValueOnce(selectRows([ACTION], true));

    const result = await __testOnly.processRemediationAction({
      type: 'remediate-action',
      actionId: ACTION.id,
    });

    expect(result).toEqual({ actionId: ACTION.id, queued: false, commandId: null });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('queues an eligible action when the locked device still belongs to its admitted org', async () => {
    selectMock
      .mockReturnValueOnce(selectRows([ACTION]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId }], true))
      .mockReturnValueOnce(selectRows([ACTION], true));

    const result = await __testOnly.processRemediationAction({
      type: 'remediate-action',
      actionId: ACTION.id,
    });

    expect(result).toEqual({ actionId: ACTION.id, queued: true, commandId: 'command-1' });
    expect(queueCommandMock).toHaveBeenCalledOnce();
    // The command it creates carries claim-time provenance (#5128). A row with
    // both submitted_org_id and deliver_by NULL is read by
    // commandClaimEligibility as a pre-#5128 LEGACY row and delivered
    // unconditionally, which would leave this lane with no post-creation move
    // fence at all.
    expect(queueCommandMock).toHaveBeenCalledWith(
      ACTION.deviceId,
      expect.any(String),
      expect.any(Object),
      ACTION.requestedBy,
      { submittedOrgId: ACTION.orgId },
    );
  });

  it('fails the action with the refusal recorded, without an error report, when the tenant is not active', async () => {
    selectMock
      .mockReturnValueOnce(selectRows([ACTION]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId }], true))
      .mockReturnValueOnce(selectRows([ACTION], true));
    queueCommandMock.mockRejectedValueOnce(new TenantInactiveCommandRefusedError(ACTION.deviceId, 'cis_remediation'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });

      expect(result).toMatchObject({ actionId: ACTION.id, queued: false, commandId: null });
      expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
      expect(captureException).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('returns an approved action to pending when its approver no longer holds devices:execute', async () => {
    approverMock.mockResolvedValue(null);
    selectMock
      .mockReturnValueOnce(selectRows([ACTION]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId, siteId: 'site-1' }], true))
      .mockReturnValueOnce(selectRows([ACTION], true));

    const result = await __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });

    expect(result.queued).toBe(false);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(approverMock).toHaveBeenCalledWith({ orgId: ACTION.orgId, partnerId: null }, 'approver-1');
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'pending_approval',
      approvalStatus: 'pending',
      approvedBy: null,
    }));
  });

  it('returns the action to pending when the device is outside the approver\'s site ceiling', async () => {
    approverMock.mockResolvedValue({ kind: 'organization_restricted', siteIds: ['site-2'], userId: 'approver-1' });
    selectMock
      .mockReturnValueOnce(selectRows([ACTION]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId, siteId: 'site-1' }], true))
      .mockReturnValueOnce(selectRows([ACTION], true));

    const result = await __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });

    expect(result.queued).toBe(false);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('returns an approval older than the max age to pending without dispatching', async () => {
    const stale = {
      ...ACTION,
      approvedAt: new Date(Date.now() - __testOnly.REMEDIATION_APPROVAL_MAX_AGE_MS - 60_000),
    };
    selectMock
      .mockReturnValueOnce(selectRows([stale]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId, siteId: 'site-1' }], true))
      .mockReturnValueOnce(selectRows([stale], true));

    const result = await __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });

    expect(result).toEqual({ actionId: ACTION.id, queued: false, commandId: null });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'pending_approval',
      approvalStatus: 'pending',
      approvedBy: null,
      approvedAt: null,
      details: expect.objectContaining({ returnedForReapprovalReason: 'approval_expired' }),
    }));
  });

  it('treats an approved action with no approval time as expired', async () => {
    const undated = { ...ACTION, approvedAt: null };
    selectMock
      .mockReturnValueOnce(selectRows([undated]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId, siteId: 'site-1' }], true))
      .mockReturnValueOnce(selectRows([undated], true));

    const result = await __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });

    expect(result.queued).toBe(false);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ returnedForReapprovalReason: 'approval_expired' }),
    }));
  });

  it('still dispatches an approval just inside the max age', async () => {
    const fresh = {
      ...ACTION,
      approvedAt: new Date(Date.now() - __testOnly.REMEDIATION_APPROVAL_MAX_AGE_MS + 60_000),
    };
    selectMock
      .mockReturnValueOnce(selectRows([fresh]))
      .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId, siteId: 'site-1' }], true))
      .mockReturnValueOnce(selectRows([fresh], true));

    const result = await __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });

    expect(result.queued).toBe(true);
    expect(queueCommandMock).toHaveBeenCalledOnce();
  });

  // #15501: the agent applies the fix whatever `action` it is sent.
  describe('only an apply is ever sent to a device', () => {
    const run = async (row: typeof ACTION | (Omit<typeof ACTION, 'action'> & { action: unknown })) => {
      selectMock
        .mockReturnValueOnce(selectRows([row]))
        .mockReturnValueOnce(selectRows([{ id: ACTION.deviceId, orgId: ACTION.orgId, siteId: 'site-1' }], true))
        .mockReturnValueOnce(selectRows([row], true));
      return __testOnly.processRemediationAction({ type: 'remediate-action', actionId: ACTION.id });
    };

    it('closes a rollback as failed with the reason, and queues no command', async () => {
      const result = await run({ ...ACTION, action: 'rollback', details: { source: 'api' } as never });
      expect(result).toEqual({ actionId: ACTION.id, queued: false, commandId: null });
      expect(queueCommandMock).not.toHaveBeenCalled();
      expect(setMock).toHaveBeenCalledTimes(1);
      expect(setMock).toHaveBeenCalledWith({
        status: 'failed',
        details: {
          source: 'api',
          error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE,
          errorCode: CIS_ROLLBACK_NOT_AVAILABLE_CODE,
          failedAt: expect.any(String),
        },
      });
    });

    it.each(['', 'Apply', ' apply', 'undo', null])('closes the unknown action %j as failed too', async (action) => {
      const result = await run({ ...ACTION, action });
      expect(result.queued).toBe(false);
      expect(queueCommandMock).not.toHaveBeenCalled();
      expect(setMock).toHaveBeenCalledTimes(1);
      const set = setMock.mock.calls[0]![0];
      expect(set.status).toBe('failed');
      expect(set.details.error).toMatch(/Nothing was changed/);
      expect(set.details.error).not.toBe(CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE);
    });

    it('closes an expired rollback instead of returning it for an approval it cannot get', async () => {
      await run({ ...ACTION, action: 'rollback', approvedAt: new Date(0) });
      expect(setMock.mock.calls.map(([s]) => s.status)).toEqual(['failed']);
    });
  });
});
