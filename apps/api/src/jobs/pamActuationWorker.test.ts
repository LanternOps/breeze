import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import canonical from '../../../../packages/shared/src/fixtures/pam-lifetime-v2-command-contract.json';

const { executeMock, resolveTechnicianNameMock, committed, commitGate, claimMock, releaseMock, connectedMock, dispatchMock, captureMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  resolveTechnicianNameMock: vi.fn(),
  committed: { value: false },
  commitGate: { value: null as Promise<void> | null },
  claimMock: vi.fn(),
  releaseMock: vi.fn(),
  connectedMock: vi.fn(),
  dispatchMock: vi.fn(),
  captureMock: vi.fn(),
}));
const { assertDeviceExecuteAllowedMock } = vi.hoisted(() => ({
  assertDeviceExecuteAllowedMock: vi.fn(async () => undefined),
}));

vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));
vi.mock('../db', () => ({
  db: { execute: executeMock },
  runOutsideDbContext: (fn: () => Promise<unknown>) => fn(),
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    const result = await fn();
    if (commitGate.value) await commitGate.value;
    committed.value = true;
    return result;
  },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('../services/pamTechnicianName', () => ({ resolvePamTechnicianName: resolveTechnicianNameMock }));
vi.mock('../services/sentry', () => ({ captureException: captureMock }));
vi.mock('../services/commandDispatch', () => ({
  claimPendingCommandForDelivery: claimMock,
  releaseClaimedCommandDelivery: releaseMock,
}));
vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: connectedMock,
  dispatchCommandToAgent: dispatchMock,
}));
vi.mock('../services/partnerTrust.commands', async () => ({
  ...(await vi.importActual<typeof import('../services/partnerTrust.commands')>('../services/partnerTrust.commands')),
  assertDeviceExecuteAllowed: assertDeviceExecuteAllowedMock,
}));

import { processPamActuationEvent } from './pamActuationWorker';
import { TrustDeniedError } from '../services/partnerTrust.commands';
import { tenantStateByDevice } from '../__tests__/tenantWorkFixture';

const current = {
  id: '30000000-0000-4000-8000-000000000001',
  org_id: '30000000-0000-4000-8000-000000000002',
  request_org_id: '30000000-0000-4000-8000-000000000002',
  device_org_id: '30000000-0000-4000-8000-000000000002',
  device_id: '30000000-0000-4000-8000-000000000003',
  agent_id: 'agent-test',
  elevation_request_id: '30000000-0000-4000-8000-000000000004',
  request_revision: 2,
  generation: 4,
  desired_state: 'active',
  current_command_id: null,
  pam_lifetime_protocol_version: 2,
  // #8206 — a never-moved device whose agent has not reported an epoch.
  ownership_epoch: 1,
  agent_identity_epoch_ack: null as number | null,
  target_executable_path: canonical.apply.targetPath,
  target_executable_hash: null,
  subject_username: canonical.apply.subjectUsername,
  expires_at: new Date(canonical.apply.expiresAt),
};

function collectStrings(value: unknown, seen = new Set<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((entry) => collectStrings(entry, seen));
}

function commandPayloadAt(callIndex: number): Record<string, unknown> {
  const values = collectStrings(executeMock.mock.calls[callIndex]?.[0]);
  const raw = values.find((value) => value.startsWith('{"protocolVersion":2'));
  if (!raw) throw new Error(`command payload missing from execute call ${callIndex}`);
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('processPamActuationEvent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    committed.value = false;
    commitGate.value = null;
    connectedMock.mockResolvedValue(true);
    claimMock.mockImplementation(async (id: string) => {
      expect(committed.value).toBe(true);
      return { status: 'claimed', id, executedAt: new Date(), recordUnder: new Date(), agentId: current.agent_id };
    });
    dispatchMock.mockResolvedValue({ status: 'sent', via: 'local' });
    vi.useFakeTimers();
    vi.setSystemTime(canonical.apply.serverTime);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('inserts and binds one v2 command for duplicate outbox delivery', async () => {
    executeMock
      .mockResolvedValueOnce({ rows: [current] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('dispatched');
    expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(current.device_id, 'pam_apply_v2', null);
    expect(commandPayloadAt(1)).toEqual(canonical.apply);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(current.agent_id, {
      id: expect.any(String), type: 'pam_apply_v2', payload: canonical.apply,
    }, { recordUnder: new Date(canonical.apply.serverTime) });
    expect(claimMock).toHaveBeenCalledWith(dispatchMock.mock.calls[0]![1].id);

    executeMock.mockReset().mockResolvedValueOnce({
      rows: [{ ...current, current_command_id: '40000000-0000-4000-8000-000000000001' }],
    });
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('duplicate');
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  describe('decidedBy (#10190 W07)', () => {
    const APPROVER = '60000000-0000-4000-8000-000000000001';

    it('a device without the capability gets the frozen payload byte for byte (its agent decodes apply strictly)', async () => {
      executeMock.mockResolvedValueOnce({ rows: [{ ...current, approved_by_user_id: APPROVER }] }).mockResolvedValue({ rows: [] });
      await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 })).resolves.toBe('dispatched');
      expect(commandPayloadAt(1)).toEqual(canonical.apply);
      expect(resolveTechnicianNameMock).not.toHaveBeenCalled();
    });

    it.each([0, 1, null])('pam_user_notify_protocol_version %s (< 2): payload keys are exactly today\'s', async (version) => {
      executeMock.mockResolvedValueOnce({ rows: [{ ...current, pam_user_notify_protocol_version: version, approved_by_user_id: APPROVER }] })
        .mockResolvedValue({ rows: [] });
      await processPamActuationEvent({ actuationId: current.id, generation: 4 });
      expect(Object.keys(commandPayloadAt(1)).sort()).toEqual(Object.keys(canonical.apply).sort());
      expect(resolveTechnicianNameMock).not.toHaveBeenCalled();
    });

    it('pam_user_notify_protocol_version 2: carries the approver name the resolver allows (never an email)', async () => {
      resolveTechnicianNameMock.mockResolvedValue('Dana Tech');
      executeMock.mockResolvedValueOnce({ rows: [{ ...current, pam_user_notify_protocol_version: 2, approved_by_user_id: APPROVER }] })
        .mockResolvedValue({ rows: [] });
      await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 })).resolves.toBe('dispatched');
      expect(resolveTechnicianNameMock).toHaveBeenCalledWith(current.device_id, { userId: APPROVER });
      expect(commandPayloadAt(1)).toEqual({ ...canonical.apply, decidedBy: { technicianName: 'Dana Tech' } });
      expect(dispatchMock.mock.calls[0]![1].payload).toEqual({ ...canonical.apply, decidedBy: { technicianName: 'Dana Tech' } });
    });

    it('pam_user_notify_protocol_version 2 with no approver (policy auto-approval) or a generic level: technicianName null', async () => {
      resolveTechnicianNameMock.mockResolvedValue(null);
      executeMock.mockResolvedValueOnce({ rows: [{ ...current, pam_user_notify_protocol_version: 2, approved_by_user_id: null }] })
        .mockResolvedValue({ rows: [] });
      await processPamActuationEvent({ actuationId: current.id, generation: 4 });
      expect(commandPayloadAt(1)).toEqual({ ...canonical.apply, decidedBy: { technicianName: null } });
    });

    it('a redelivered generation (cleanup→apply bump) builds decidedBy from the same rule', async () => {
      resolveTechnicianNameMock.mockResolvedValue('Dana Tech');
      executeMock.mockResolvedValueOnce({ rows: [{ ...current, generation: 5, pam_user_notify_protocol_version: 2, approved_by_user_id: APPROVER }] })
        .mockResolvedValue({ rows: [] });
      await processPamActuationEvent({ actuationId: current.id, generation: 5 });
      expect(commandPayloadAt(1)).toEqual({ ...canonical.apply, generation: 5, decidedBy: { technicianName: 'Dana Tech' } });
      expect(JSON.stringify(commandPayloadAt(1))).not.toMatch(/email/i);
    });

    it('cleanup never carries decidedBy, even for a capable device', async () => {
      executeMock.mockResolvedValueOnce({ rows: [{ ...current, generation: 5, desired_state: 'cleanup', pam_user_notify_protocol_version: 2, approved_by_user_id: APPROVER }] })
        .mockResolvedValue({ rows: [] });
      await processPamActuationEvent({ actuationId: current.id, generation: 5 });
      expect(resolveTechnicianNameMock).not.toHaveBeenCalled();
      const raw = (executeMock.mock.calls[1]?.[0] ? JSON.stringify(executeMock.mock.calls[1][0]) : '');
      expect(raw).not.toContain('decidedBy');
    });

    it('the select reads the capability and the approver', async () => {
      executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
      await processPamActuationEvent({ actuationId: current.id, generation: 4 });
      const firstSql = JSON.stringify(executeMock.mock.calls[0]![0]);
      expect(firstSql).toContain('pam_user_notify_protocol_version');
      expect(firstSql).toContain('approved_by_user_id');
    });
  });

  it('does not dispatch a lower generation or regress cleanup to apply', async () => {
    executeMock.mockResolvedValueOnce({ rows: [{ ...current, generation: 5, desired_state: 'cleanup' }] });
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('stale');
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(executeMock).toHaveBeenCalledTimes(1);

    executeMock.mockReset()
      .mockResolvedValueOnce({ rows: [{ ...current, generation: 5, desired_state: 'cleanup' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 5 }))
      .resolves.toBe('dispatched');
    expect(commandPayloadAt(1)).toEqual(canonical.cleanup);
    const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
    expect(sqlText).toContain('pam_cleanup_v2');
    expect(sqlText).not.toContain('pam_apply_v2');
  });

  it('waits for the queue transaction to commit before claiming or pushing', async () => {
    let commit!: () => void;
    commitGate.value = new Promise<void>((resolve) => { commit = resolve; });
    let queueWritten!: () => void;
    const written = new Promise<void>((resolve) => { queueWritten = resolve; });
    executeMock.mockResolvedValueOnce({ rows: [current] })
      .mockResolvedValueOnce({ rows: [] })
      .mockImplementationOnce(async () => { queueWritten(); return { rows: [] }; });
    const work = processPamActuationEvent({ actuationId: current.id, generation: 4 });
    await written;
    expect(claimMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    commit();
    await expect(work).resolves.toBe('dispatched');
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it('pushes to the agent id read in the claim, not the one read with the actuation (#8318 §6.4)', async () => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
    // A reattach / re-enroll committed between the actuation read and the claim.
    claimMock.mockImplementation(async (id: string) => ({
      status: 'claimed', id, executedAt: new Date(), agentId: 'agent-after-reattach',
    }));
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('dispatched');
    // The pre-claim id only gates whether a claim is worth taking.
    expect(connectedMock).toHaveBeenCalledWith(current.agent_id);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith('agent-after-reattach', expect.objectContaining({ type: 'pam_apply_v2' }), { recordUnder: undefined });
    expect(dispatchMock).not.toHaveBeenCalledWith(current.agent_id, expect.anything());
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it.each(['offline', 'expired', 'owner_mismatch', 'infrastructure_error'])('returns a %s push to heartbeat delivery', async (status) => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
    dispatchMock.mockResolvedValue({ status });
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 })).resolves.toBe('dispatched');
    expect(releaseMock).toHaveBeenCalledWith(dispatchMock.mock.calls[0]![1].id, expect.any(Date), 'later');
  });

  it('keeps an indeterminate relay claim to prevent duplicate execution', async () => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
    dispatchMock.mockResolvedValue({ status: 'indeterminate' });
    await processPamActuationEvent({ actuationId: current.id, generation: 4 });
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('keeps a thrown send claim and reports the transport failure', async () => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
    const error = new Error('uncertain send');
    dispatchMock.mockRejectedValue(error);
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 })).resolves.toBe('dispatched');
    expect(releaseMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(error);
  });

  it('leaves offline commands pending without claiming them', async () => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
    connectedMock.mockResolvedValue(false);
    await processPamActuationEvent({ actuationId: current.id, generation: 4 });
    expect(claimMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(['held', 'cancelled', 'not_claimable'])('does not push when the delivery claim is %s', async (status) => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValue({ rows: [] });
    claimMock.mockResolvedValue({ status });
    await processPamActuationEvent({ actuationId: current.id, generation: 4 });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('does not send a command when queue binding rolls back', async () => {
    executeMock.mockResolvedValueOnce({ rows: [current] }).mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('commit failed'));
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 })).rejects.toThrow('commit failed');
    expect(claimMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('fails closed on ownership mismatch without inserting a command', async () => {
    executeMock
      .mockResolvedValueOnce({ rows: [{ ...current, device_org_id: '90000000-0000-4000-8000-000000000001' }] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('blocked');
    const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
    expect(sqlText).toContain('identity_mismatch');
    expect(sqlText).not.toContain('INSERT INTO device_commands');
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('marks a trust-denied actuation failed without inserting a command', async () => {
    executeMock
      .mockResolvedValueOnce({ rows: [current] })
      .mockResolvedValueOnce({ rows: [] });
    assertDeviceExecuteAllowedMock.mockRejectedValueOnce(
      new TrustDeniedError('TRUST_RESTRICTED', 'Partner access is restricted.', current.device_id, 'pam_apply_v2'),
    );

    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('blocked');

    expect(executeMock).toHaveBeenCalledTimes(2);
    const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
    expect(sqlText).toContain('TRUST_RESTRICTED');
    expect(sqlText).not.toContain('INSERT INTO device_commands');
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('marks an actuation for a device parked in a holding org failed without inserting a command', async () => {
    executeMock
      .mockResolvedValueOnce({ rows: [{ ...current, device_org_type: 'unassigned_pool' }] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('blocked');

    expect(executeMock).toHaveBeenCalledTimes(2);
    const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
    expect(sqlText).toContain('device_pending_assignment');
    expect(sqlText).not.toContain('INSERT INTO device_commands');
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(assertDeviceExecuteAllowedMock).not.toHaveBeenCalled();
  });

  it('marks an actuation for a device whose tenant is not active failed without inserting a command', async () => {
    tenantStateByDevice.set(current.device_id, null);
    try {
      executeMock
        .mockResolvedValueOnce({ rows: [current] })
        .mockResolvedValueOnce({ rows: [] });

      await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
        .resolves.toBe('blocked');

      expect(executeMock).toHaveBeenCalledTimes(2);
      const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
      expect(sqlText).toContain('tenant_inactive');
      expect(sqlText).not.toContain('INSERT INTO device_commands');
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(assertDeviceExecuteAllowedMock).not.toHaveBeenCalled();
    } finally {
      tenantStateByDevice.clear();
    }
  });

  it('reads the device org type with the actuation row', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    await processPamActuationEvent({ actuationId: current.id, generation: 4 });
    const firstQuery = JSON.stringify(executeMock.mock.calls[0]?.[0]);
    expect(firstQuery).toContain('JOIN organizations');
    expect(firstQuery).toContain('device_org_type');
  });

  it('uses the builder as the only expired-apply authority', async () => {
    executeMock
      .mockResolvedValueOnce({ rows: [{ ...current, expires_at: new Date(canonical.apply.serverTime) }] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('blocked');
    expect(executeMock).toHaveBeenCalledTimes(2);
    const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
    expect(sqlText).toContain('expired_before_dispatch');
    expect(sqlText).not.toContain('INSERT INTO device_commands');
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  // PAM ownership epochs W4 (#8206): dispatch waits until the agent has
  // acknowledged the identity of the device's current ownership epoch.
  describe('identity epoch ack gate (#8206)', () => {
    it('reads the ownership epoch and the ack with the actuation row', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      await processPamActuationEvent({ actuationId: current.id, generation: 4 });
      const firstQuery = JSON.stringify(executeMock.mock.calls[0]?.[0]);
      expect(firstQuery).toContain('ownership_epoch');
      expect(firstQuery).toContain('agent_identity_epoch_ack');
    });

    it.each([
      { epoch: 1, ack: null },
      { epoch: 1, ack: 1 },
      { epoch: 3, ack: 3 },
    ])('dispatches at epoch $epoch with ack $ack', async ({ epoch, ack }) => {
      executeMock
        .mockResolvedValueOnce({ rows: [{ ...current, ownership_epoch: epoch, agent_identity_epoch_ack: ack }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });
      await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
        .resolves.toBe('dispatched');
    });

    it.each([
      { epoch: 2, ack: null },
      { epoch: 3, ack: 2 },
      { epoch: 2, ack: 1 },
    ])('fails closed without a command at epoch $epoch with ack $ack', async ({ epoch, ack }) => {
      executeMock
        .mockResolvedValueOnce({ rows: [{ ...current, ownership_epoch: epoch, agent_identity_epoch_ack: ack }] })
        .mockResolvedValueOnce({ rows: [] });
      await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
        .resolves.toBe('blocked');
      expect(executeMock).toHaveBeenCalledTimes(2);
      const sqlText = executeMock.mock.calls.map(([query]) => JSON.stringify(query)).join('\n');
      expect(sqlText).toContain('agent_identity_epoch_unacknowledged');
      expect(sqlText).not.toContain('INSERT INTO device_commands');
      expect(assertDeviceExecuteAllowedMock).not.toHaveBeenCalled();
    });

    it('still dispatches cleanup to a device whose ack lags (de-escalation is never held back)', async () => {
      executeMock
        .mockResolvedValueOnce({
          rows: [{ ...current, desired_state: 'cleanup', ownership_epoch: 2, agent_identity_epoch_ack: null }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });
      await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
        .resolves.toBe('dispatched');
    });
  });

  it.each([undefined, 0])('fails closed when PAM capability is %s', async (version) => {
    executeMock.mockResolvedValueOnce({
      rows: [{ ...current, pam_lifetime_protocol_version: version }],
    }).mockResolvedValueOnce({ rows: [] });
    await expect(processPamActuationEvent({ actuationId: current.id, generation: 4 }))
      .resolves.toBe('unsupported');
    expect(executeMock).toHaveBeenCalledTimes(2);
  });
});
