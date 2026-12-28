import { describe, it, expect, vi } from 'vitest';

// #8022: both queueCommandForExecution entry points map the dispatch seam's
// result through one helper. Driven here through a mocked seam so every
// refusal code (not just the ones a DB-mock scenario can reach) is pinned.
vi.mock('./dispatchDeviceCommand', () => ({
  dispatchDeviceCommand: vi.fn(),
  dispatchDeviceCommandWithSystemPrecheck: vi.fn(),
}));
vi.mock('./agentCommandRelay', () => ({
  dispatchCommandToAgent: vi.fn(),
  agentReachability: vi.fn(),
  dispatchDisposition: vi.fn(() => 'not_delivered'),
}));

import {
  queueCommandForExecution,
  queueCommandForExecutionWithSystemPrecheck,
} from './commandQueue';
import { dispatchDeviceCommand, dispatchDeviceCommandWithSystemPrecheck } from './dispatchDeviceCommand';
import { cancelledCommandError } from './commandCancelMessage';

const REFUSAL_CODES = [
  'device_not_found',
  'device_offline',
  'device_decommissioned',
  'device_pending_assignment',
  'tenant_inactive',
  'trust_denied',
  'backup_helper_update_required',
  // #13624: a script command whose requester holds no delivery authority.
  'requester_no_authority',
] as const;

const entryPoints = [
  {
    name: 'queueCommandForExecution',
    seam: dispatchDeviceCommand,
    call: () => queueCommandForExecution('dev-1', 'reboot', {}, { expectedOrgId: 'org-1' }),
  },
  {
    name: 'queueCommandForExecutionWithSystemPrecheck',
    seam: dispatchDeviceCommandWithSystemPrecheck,
    call: () => queueCommandForExecutionWithSystemPrecheck('dev-1', 'reboot', {}, { expectedOrgId: 'org-1' }),
  },
] as const;

describe.each(entryPoints)('$name refusal class (#8022)', ({ seam, call }) => {
  it.each(REFUSAL_CODES)('carries %s as refusal beside the error text', async (code) => {
    vi.mocked(seam).mockResolvedValueOnce({ ok: false, code, error: `refused: ${code}` } as never);
    await expect(call()).resolves.toEqual({ error: `refused: ${code}`, refusal: code });
  });

  it('keeps the trust detail on a trust_denied refusal that has it', async () => {
    const trust = { capability: 'device_execute' as const, reason: 'probation_default_deny' };
    vi.mocked(seam).mockResolvedValueOnce({ ok: false, code: 'trust_denied', error: 'TRUST_PROBATION', trust } as never);
    await expect(call()).resolves.toEqual({ error: 'TRUST_PROBATION', refusal: 'trust_denied', trust });
  });

  // #13202: the patch job records the versions on its audit entry.
  it('keeps the agent and minimum versions on a bitlocker_agent_too_old refusal', async () => {
    vi.mocked(seam).mockResolvedValueOnce({
      ok: false, code: 'bitlocker_agent_too_old', error: 'too old', agentVersion: '0.130.0', minAgentVersion: '0.140.0',
    } as never);
    await expect(call()).resolves.toEqual({
      error: 'too old',
      refusal: 'bitlocker_agent_too_old',
      bitlockerAgent: { agentVersion: '0.130.0', minAgentVersion: '0.140.0' },
    });
  });

  it('classes a claim-time cancel as cancelled', async () => {
    const command = { id: 'cmd-1', status: 'cancelled' };
    vi.mocked(seam).mockResolvedValueOnce({
      ok: true, command, delivery: 'cancelled', cancelReason: 'requester_inactive', deliverBy: null,
    } as never);
    await expect(call()).resolves.toEqual({
      command, error: cancelledCommandError('requester_inactive'), refusal: 'cancelled',
    });
  });

  it('sets no refusal on a successful dispatch', async () => {
    const command = { id: 'cmd-1', status: 'sent' };
    vi.mocked(seam).mockResolvedValueOnce({ ok: true, command, delivery: 'delivered', deliverBy: null } as never);
    const result = await call();
    expect(result.refusal).toBeUndefined();
    expect(result.error).toBeUndefined();
  });
});

describe('#5137: whether the requester acts in their own session reaches the dispatch seam', () => {
  it.each([true, false])('requesterSession %s, from both entry points', async (requesterSession) => {
    const ok = { ok: true, command: { id: 'cmd-1' }, delivery: 'queued_offline', deliverBy: null } as never;
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce(ok);
    vi.mocked(dispatchDeviceCommandWithSystemPrecheck).mockResolvedValueOnce(ok);
    const options = { userId: 'u1', expectedOrgId: 'org-1', requesterSession, requesterScope: 'partner' as const };
    await queueCommandForExecution('dev-1', 'rollback_patches', {}, options);
    await queueCommandForExecutionWithSystemPrecheck('dev-1', 'rollback_patches', {}, options);
    expect(vi.mocked(dispatchDeviceCommand).mock.lastCall![0]).toMatchObject({ requesterSession, requesterScope: 'partner' });
    expect(vi.mocked(dispatchDeviceCommandWithSystemPrecheck).mock.lastCall![0]).toMatchObject({ requesterSession, requesterScope: 'partner' });
  });
});

describe('queueCommandForExecution with a deferred push', () => {
  it('asks the seam to defer and hands back its deliver continuation unrun', async () => {
    const command = { id: 'cmd-1', status: 'pending' };
    const deliver = vi.fn();
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true, command, delivery: 'queued_live', deliverBy: null, deliver,
    } as never);

    const result = await queueCommandForExecution('dev-1', 'reboot', {}, { expectedOrgId: 'org-1', deferDelivery: true });

    expect(vi.mocked(dispatchDeviceCommand)).toHaveBeenLastCalledWith(expect.objectContaining({ deferDelivery: true }));
    expect(result.deliver).toBe(deliver);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('does not defer when the caller does not ask', async () => {
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true, command: { id: 'cmd-2' }, delivery: 'delivered', deliverBy: null,
    } as never);

    await queueCommandForExecution('dev-1', 'reboot', {}, { expectedOrgId: 'org-1' });

    expect(vi.mocked(dispatchDeviceCommand).mock.lastCall?.[0]).not.toHaveProperty('deferDelivery');
  });
});
