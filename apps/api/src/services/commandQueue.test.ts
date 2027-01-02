import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-app-encryption-key-for-vitest';
import {
  queueCommand,
  waitForCommandResult,
  executeCommand,
  getPendingCommands,
  markCommandsSent,
  submitCommandResult,
  DEVICE_UNREACHABLE_ERROR,
  SEND_RETRY_ATTEMPTS,
  CommandTypes,
  queueCommandForExecution,
  rearmIdempotentCommandForDelivery,
  resolveCommandCreatedBy,
  enqueueWatchdogCommand,
  terminalCommandProvenance,
  type DeviceCommandReport,
} from './commandQueue';
import { withDeviceCommandReports } from './deviceCommandReports';
import { db } from '../db';
import { createAuditLogAsync } from './auditService';
import { sendCommandToAgent, isAgentConnected, writeCommandToLocalSocket } from '../routes/agentWs';
import { agentReachability, dispatchCommandToAgent } from './agentCommandRelay';
import {
  claimPendingCommandForDelivery,
  releaseClaimedCommandDelivery,
  expireRefusedClaimedCommandDelivery,
} from './commandDispatch';
import { deliveryRefreshers } from './commandDelivery';
import { cancelledCommandError } from './commandCancelMessage';
import { decryptCommandForDelivery } from './sensitiveCommandPayload';
import { TrustDeniedError } from './partnerTrust.commands';
import { captureException } from './sentry';
import { wasBeforeCommand } from './commandPhase';
import { RestartSuspendKeyRefusedError } from './restartSuspendFence';
import { tenantReadErrorByDevice, tenantStateByDevice } from '../__tests__/tenantWorkFixture';

const partnerTrustCommandMocks = vi.hoisted(() => ({
  assertDeviceExecuteAllowed: vi.fn(),
  assertDeviceExecuteAllowedOnHeldTransaction: vi.fn(),
}));
vi.mock('./orgTrustSnapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orgTrustSnapshot')>()),
  assertDeviceExecuteAllowedOnHeldTransaction: partnerTrustCommandMocks.assertDeviceExecuteAllowedOnHeldTransaction,
}));

vi.mock('./partnerTrust.commands', async () => {
  const actual = await vi.importActual<typeof import('./partnerTrust.commands')>(
    './partnerTrust.commands',
  );
  return {
    ...actual,
    assertDeviceExecuteAllowed: partnerTrustCommandMocks.assertDeviceExecuteAllowed,
  };
});

// Devices parked in a holding org, by id. The eligibility helper is mocked at
// its module seam (its real query is proven against Postgres in
// parkedCommandDelivery.integration.test.ts); the refusal semantics are kept.
const parkedDeviceIds = vi.hoisted(() => new Set<string>());
vi.mock('./unassignedPool/deliveryEligibility', async () => {
  const actual = await vi.importActual<typeof import('./unassignedPool/deliveryEligibility')>(
    './unassignedPool/deliveryEligibility',
  );
  return {
    ...actual,
    isParkedDevice: vi.fn(async (_reader: unknown, deviceId: string) => parkedDeviceIds.has(deviceId)),
    assertCommandDeliverable: vi.fn(async (_reader: unknown, input: { deviceId: string; commandType: string }) => {
      if (actual.isParkedDeliverableCommandType(input.commandType)) return;
      if (parkedDeviceIds.has(input.deviceId)) {
        throw new actual.ParkedDeviceCommandRefusedError(input.deviceId, input.commandType);
      }
    }),
  };
});

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn()
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  hasDbAccessContext: vi.fn(() => false),
  getCurrentDbAccessContext: vi.fn(() => undefined),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

// #13624 — the requester-authority rule is covered in
// scriptRequesterAuthority.test.ts; this file pins only the executeCommand wiring.
vi.mock('./scriptRequesterAuthority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scriptRequesterAuthority')>()),
  findDevicesOutsideRequesterScriptAuthority: vi.fn(async () => new Set<string>()),
}));
vi.mock('./auditService', () => ({
  createAuditLogAsync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../routes/agentWs', () => ({
  sendCommandToAgent: vi.fn(),
  isAgentConnected: vi.fn(),
  writeCommandToLocalSocket: vi.fn(),
}));

// #4142: commandQueue reaches agents through the relay facade. The facade mock
// bridges over the agentWs mock above (a local socket send), so the transport
// tests read as "the send succeeded / failed"; the facade-outcome tests below
// drive these mocks directly. The real mapping is pinned in agentCommandRelay.test.ts.
vi.mock('./agentCommandRelay', async () => {
  const ws = await import('../routes/agentWs');
  return {
    dispatchCommandToAgent: vi.fn(async (agentId: string, frame: unknown) => (
      vi.mocked(ws.sendCommandToAgent)(agentId, frame as never)
        ? { status: 'sent', via: 'local' }
        : { status: 'offline' }
    )),
    agentReachability: vi.fn(async (agentId: string) => (
      vi.mocked(ws.isAgentConnected)(agentId) ? 'connected' : 'absent'
    )),
    dispatchDisposition: (o: { status: string }) => (
      o.status === 'sent' ? 'delivered' : o.status === 'indeterminate' ? 'uncertain' : 'not_delivered'
    ),
  };
});

vi.mock('./commandDispatch', () => ({
  claimPendingCommandForDelivery: vi.fn(),
  releaseClaimedCommandDelivery: vi.fn(),
  expireRefusedClaimedCommandDelivery: vi.fn(),
}));

vi.mock('./sentry', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

// #12169 — the minimum-OS read is its own unit (agentOsFloorCommands.test.ts);
// here it is a seam the dispatch gate consults. Default: no refusal.
vi.mock('./agentOsFloorCommands', () => ({
  agentOsFloorRefusal: vi.fn(async () => null),
}));

vi.mock('./backupMetrics', () => ({
  recordBackupCommandTimeout: vi.fn(),
  recordRestoreTimeout: vi.fn(),
}));

vi.mock('../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/schema')>();
  return {
    ...actual,
    deviceCommands: {
      id: 'id',
      deviceId: 'deviceId',
      status: 'status',
      createdAt: 'createdAt'
    },
    devices: {
      id: 'id',
      status: 'status'
    }
  };
});

describe('command queue service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    tenantStateByDevice.clear();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockImplementation(
      async (_deviceId, type) => {
        if (type === 'script') {
          throw new TrustDeniedError(
            'TRUST_PROBATION',
            'probation_default_deny',
            'd1',
            'script',
          );
        }
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('queueCommand refuses a gated type for a probation partner and inserts nothing', async () => {
    await expect(queueCommand('d1', 'script', {}, 'u1')).rejects.toBeInstanceOf(
      TrustDeniedError,
    );
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('queueCommand still queues self_uninstall', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'u1' }]),
        }),
      }),
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-self-uninstall' }]),
      }),
    } as any);

    await expect(
      queueCommand('d1', 'self_uninstall', { removeConfig: true }, 'u1'),
    ).resolves.toBeTruthy();
  });

  it('queueCommand refuses a parked device before inserting anything', async () => {
    parkedDeviceIds.add('d-parked');
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'u1' }]),
        }),
      }),
    } as any);

    await expect(queueCommand('d-parked', 'refresh_inventory', {}, 'u1')).rejects.toMatchObject({
      name: 'ParkedDeviceCommandRefusedError',
      code: 'DEVICE_PENDING_ASSIGNMENT',
      status: 409,
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('queueCommand still queues lifecycle removal for a parked device', async () => {
    parkedDeviceIds.add('d-parked');
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'u1' }]),
        }),
      }),
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-parked-uninstall' }]),
      }),
    } as any);

    await expect(queueCommand('d-parked', 'self_uninstall', {}, 'u1')).resolves.toMatchObject({
      id: 'cmd-parked-uninstall',
    });
  });

  it('executeCommand answers a parked device with a failed result and inserts nothing', async () => {
    parkedDeviceIds.add('d-parked');
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'd-parked', status: 'online', orgId: 'pool-org' }]),
        }),
      }),
    } as any);

    const result = await executeCommand('d-parked', 'list_services', {});

    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('waiting to be assigned') });
    expect(db.insert).not.toHaveBeenCalled();
    expect(partnerTrustCommandMocks.assertDeviceExecuteAllowed).not.toHaveBeenCalled();
  });

  describe('tenant that is not active', () => {
    const usersRead = () =>
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'u1' }]),
          }),
        }),
      } as any);

    it.each([
      ['suspended organization or non-active partner', null],
      ['offboarding (draining) tenant', 'draining'],
    ] as const)('queueCommand refuses a non-removal command for a %s and inserts nothing', async (_label, state) => {
      tenantStateByDevice.set('d-off', state);
      usersRead();
      for (const type of ['refresh_inventory', 'collect_software', 'reboot']) {
        await expect(queueCommand('d-off', type, {}, 'u1')).rejects.toMatchObject({
          name: 'TenantInactiveCommandRefusedError',
          code: 'TENANT_INACTIVE',
          status: 409,
        });
      }
      expect(db.insert).not.toHaveBeenCalled();
      expect(partnerTrustCommandMocks.assertDeviceExecuteAllowed).not.toHaveBeenCalled();
    });

    it('queueCommand still queues removal and teardown for such a tenant', async () => {
      tenantStateByDevice.set('d-off', null);
      usersRead();
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cmd-removal' }]),
        }),
      } as any);
      await expect(queueCommand('d-off', 'self_uninstall', {}, 'u1')).resolves.toMatchObject({ id: 'cmd-removal' });
      await expect(queueCommand('d-off', 'terminal_stop', {}, 'u1')).resolves.toMatchObject({ id: 'cmd-removal' });
    });

    it('queueCommand is unchanged for an active tenant', async () => {
      tenantStateByDevice.set('d-on', 'active');
      usersRead();
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cmd-active' }]),
        }),
      } as any);
      await expect(queueCommand('d-on', 'refresh_inventory', {}, 'u1')).resolves.toMatchObject({ id: 'cmd-active' });
    });

    it('executeCommand answers a failed result for such a tenant and inserts nothing', async () => {
      tenantStateByDevice.set('d-off', null);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'd-off', status: 'online', orgId: 'org-1' }]),
          }),
        }),
      } as any);

      for (const type of ['list_services', 'update_agent']) {
        const result = await executeCommand('d-off', type, {});
        expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('not active'), refusal: 'tenant_inactive' });
      }
      expect(db.insert).not.toHaveBeenCalled();
      expect(partnerTrustCommandMocks.assertDeviceExecuteAllowed).not.toHaveBeenCalled();
    });

    it('executeCommand lets a failed tenant read reject, as a failed device or holding-org read does, and inserts nothing', async () => {
      tenantReadErrorByDevice.set('d-err', new Error('status read failed'));
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'd-err', status: 'online', orgId: 'org-1' }]),
          }),
        }),
      } as any);
      await expect(executeCommand('d-err', 'list_services', {})).rejects.toThrow('status read failed');
      expect(db.insert).not.toHaveBeenCalled();
      expect(partnerTrustCommandMocks.assertDeviceExecuteAllowed).not.toHaveBeenCalled();
    });

    it('executeCommand answers not-found for a device outside the expected organization before the tenant check', async () => {
      tenantStateByDevice.set('d-off', null);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'd-off', status: 'online', orgId: 'org-2' }]),
          }),
        }),
      } as any);
      const result = await executeCommand('d-off', 'list_services', {}, { expectedOrgId: 'org-1' });
      expect(result).toMatchObject({ status: 'failed', error: 'Device not found' });
    });
  });

  it('queueCommand never persists an inline storage destination in plaintext', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'u1' }]),
        }),
      }),
    } as any);
    const values = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-dr' }]),
    });
    vi.mocked(db.insert).mockReturnValue({ values } as any);

    await queueCommand(
      'd1',
      'mssql_restore',
      {
        snapshotId: 'snap-1',
        provider: 's3',
        providerConfig: { accessKey: 'AKIA-SYNTHETIC-ACCESS', secretKey: 'synthetic-secret-value' },
      },
      'u1',
    );

    const commandRow = values.mock.calls
      .map((call) => call[0] as { id?: string; type?: string; payload?: Record<string, unknown> })
      .find((row) => row.type === 'mssql_restore')!;
    expect(JSON.stringify(commandRow.payload)).not.toContain('synthetic-secret-value');
    expect(JSON.stringify(commandRow.payload)).not.toContain('AKIA-SYNTHETIC-ACCESS');
    expect(commandRow.payload!.providerConfig).toBeUndefined();
    expect(typeof commandRow.payload!.providerConfigEnvelope).toBe('string');
    expect(typeof commandRow.id).toBe('string');
    const delivered = decryptCommandForDelivery({
      id: commandRow.id!,
      type: 'mssql_restore',
      deviceId: 'd1',
      payload: commandRow.payload,
    });
    expect((delivered?.payload as Record<string, unknown>).providerConfig).toEqual({
      accessKey: 'AKIA-SYNTHETIC-ACCESS',
      secretKey: 'synthetic-secret-value',
    });
  });

  it('queueCommandForExecution returns a structured trust error instead of throwing', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'd1', status: 'online' }]),
        }),
      }),
    } as any);

    await expect(queueCommandForExecution('d1', 'script', {})).resolves.toMatchObject({
      error: 'TRUST_PROBATION',
      trust: { reason: 'probation_default_deny' },
      // #8022: the refusal class rides beside the message, so a caller can
      // report WHY without shipping the (scrubbed) error text.
      refusal: 'trust_denied',
    });
  });

  it('executeCommand returns a failed CommandResult with the trust code', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'd1', status: 'online' }]),
        }),
      }),
    } as any);

    const result = await executeCommand('d1', 'script', {});

    expect(result).toMatchObject({
      status: 'failed',
      error: 'TRUST_PROBATION',
      trust: { reason: 'probation_default_deny' },
    });
    // Regression guard: the legacy `{ success: false }` shape must never
    // come back — callers (e.g. routes/backup/vss.ts) check
    // `result.status === 'failed'`, not `result.success`.
    expect((result as any).success).toBeUndefined();
  });

  it('refuses to re-arm a desktop stop row whose payload is not exact', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: '11111111-1111-4111-8111-111111111111',
            deviceId: '22222222-2222-4222-8222-222222222222',
            type: 'desktop_stream_stop',
            targetRole: 'agent',
            payload: {
              sessionId: '33333333-3333-4333-8333-333333333333',
              finalizationId: '11111111-1111-4111-8111-111111111111',
              changed: true,
            },
          }]),
        }),
      }),
    } as any);

    await expect(rearmIdempotentCommandForDelivery({
      commandId: '11111111-1111-4111-8111-111111111111',
      deviceId: '22222222-2222-4222-8222-222222222222',
      type: 'desktop_stream_stop',
      payload: {
        sessionId: '33333333-3333-4333-8333-333333333333',
        finalizationId: '11111111-1111-4111-8111-111111111111',
      },
    })).resolves.toEqual({
      delivered: false,
      reason: 'command_conflict',
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('reports command_cancelled (not a retryable delivery failure) when the re-armed push is cancelled', async () => {
    const commandId = '11111111-1111-4111-8111-111111111111';
    const deviceId = '22222222-2222-4222-8222-222222222222';
    const payload = { sessionId: '33333333-3333-4333-8333-333333333333', finalizationId: commandId };
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: commandId, deviceId, type: 'desktop_stream_stop', targetRole: 'agent', payload,
            }]),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ agentId: 'agent-1' }]) }),
        }),
      } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
      status: 'cancelled', id: commandId, reason: 'requester_inactive',
    });

    await expect(rearmIdempotentCommandForDelivery({
      commandId, deviceId, type: 'desktop_stream_stop', payload,
    })).resolves.toEqual({ delivered: false, reason: 'command_cancelled' });
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('re-arms and pushes to the agent id read in the claim, not the one read before it (#8318 §6.4)', async () => {
    const commandId = '11111111-1111-4111-8111-111111111111';
    const deviceId = '22222222-2222-4222-8222-222222222222';
    const payload = { sessionId: '33333333-3333-4333-8333-333333333333', finalizationId: commandId };
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: commandId, deviceId, type: 'desktop_stream_stop', targetRole: 'agent', payload,
            }]),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          // Read before the claim.
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ agentId: 'agent-1' }]) }),
        }),
      } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(isAgentConnected).mockReturnValue(true);
    // A reattach / re-enroll committed between that read and the claim.
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
      status: 'claimed', id: commandId, executedAt: new Date(), agentId: 'agent-after-reattach',
    });
    vi.mocked(sendCommandToAgent).mockReturnValue(true);

    await expect(rearmIdempotentCommandForDelivery({
      commandId, deviceId, type: 'desktop_stream_stop', payload,
    })).resolves.toEqual({ delivered: true });
    expect(sendCommandToAgent).toHaveBeenCalledTimes(1);
    expect(sendCommandToAgent).toHaveBeenCalledWith('agent-after-reattach', {
      id: commandId, type: 'desktop_stream_stop', payload,
    });
  });

  describe('rearm through the relay facade (#4142 W1.T3)', () => {
    const commandId = '11111111-1111-4111-8111-111111111111';
    const deviceId = '22222222-2222-4222-8222-222222222222';
    const payload = { sessionId: '33333333-3333-4333-8333-333333333333', finalizationId: commandId };
    const executedAt = new Date('2026-11-08T12:00:00Z');
    function rigRearm() {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: commandId, deviceId, type: 'desktop_stream_stop', targetRole: 'agent', payload,
              }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ agentId: 'agent-1' }]) }),
          }),
        } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      } as any);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'claimed', id: commandId, executedAt, agentId: 'agent-1',
      });
    }

    it('rearm: indeterminate keeps the claim and reports delivery_indeterminate', async () => {
      rigRearm();
      vi.mocked(agentReachability).mockResolvedValueOnce('connected');
      vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'indeterminate' });

      await expect(rearmIdempotentCommandForDelivery({
        commandId, deviceId, type: 'desktop_stream_stop', payload,
      })).resolves.toEqual({ delivered: false, reason: 'delivery_indeterminate' });
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
    });

    it('rearm: an agent on another instance is not agent_disconnected; a relayed send delivers', async () => {
      rigRearm();
      vi.mocked(agentReachability).mockResolvedValueOnce('connected');
      vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'sent', via: 'relay' });
      const recordUnder = new Date();
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValueOnce({ status: 'claimed', id: commandId, executedAt: recordUnder, recordUnder, agentId: 'agent-1' });

      await expect(rearmIdempotentCommandForDelivery({
        commandId, deviceId, type: 'desktop_stream_stop', payload,
      })).resolves.toEqual({ delivered: true });
      expect(vi.mocked(dispatchCommandToAgent).mock.lastCall![2]).toEqual({ recordUnder }); // for its delivery record (#14621)
    });

    it('rearm: unreadable presence proceeds to the claim; a not-delivered answer releases', async () => {
      rigRearm();
      vi.mocked(agentReachability).mockResolvedValueOnce('unknown');
      vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'offline' });

      await expect(rearmIdempotentCommandForDelivery({
        commandId, deviceId, type: 'desktop_stream_stop', payload,
      })).resolves.toEqual({ delivered: false, reason: 'delivery_failed' });
      expect(claimPendingCommandForDelivery).toHaveBeenCalled();
      expect(releaseClaimedCommandDelivery).toHaveBeenCalledWith(commandId, executedAt);
    });

    it('rearm: an absent lease is agent_disconnected without a claim', async () => {
      rigRearm();
      vi.mocked(agentReachability).mockResolvedValueOnce('absent');

      await expect(rearmIdempotentCommandForDelivery({
        commandId, deviceId, type: 'desktop_stream_stop', payload,
      })).resolves.toEqual({ delivered: false, reason: 'agent_disconnected' });
      expect(claimPendingCommandForDelivery).not.toHaveBeenCalled();
    });
  });

  it('should queue a command for a device', async () => {
    const queued = {
      id: 'cmd-1',
      deviceId: 'dev-1',
      type: 'list_processes',
      payload: { filter: 'chrome' },
      status: 'pending',
      createdBy: 'user-1',
      createdAt: new Date(),
      executedAt: null,
      completedAt: null,
      result: null
    };

    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([queued])
      })
    } as any);
    // The created_by users probe (#3978) runs before the insert. Mock it
    // explicitly rather than inheriting whatever db.select impl a previous test
    // left behind — vi.clearAllMocks() resets calls, not implementations.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'user-1' }]),
        }),
      }),
    } as any);

    const result = await queueCommand('dev-1', 'list_processes', { filter: 'chrome' }, 'user-1');

    expect(result).toEqual(queued);
    expect(db.insert).toHaveBeenCalled();
  });

  // Regression: queueCommand wraps BOTH the `devices` lookup and the
  // `audit_logs` insert in runOutsideDbContext + withSystemDbAccessContext
  // so BullMQ workers (which invoke queueCommand from system scope with no
  // request DB context) can both read `devices` and write `audit_logs`
  // under RLS. Sibling bug to #437. Prior to the fix, a naive wrapper only
  // around the insert would still silently no-op because the pre-wrapper
  // devices lookup is itself RLS-gated and returns zero rows from system
  // scope.
  it('wraps queueCommand audit block in runOutsideDbContext + withSystemDbAccessContext', async () => {
    const dbModule = await import('../db');
    const queued = {
      id: 'cmd-audit-1',
      deviceId: 'dev-1',
      type: CommandTypes.KILL_PROCESS,
      payload: { pid: 1234 },
      status: 'pending',
      createdBy: 'user-1',
      createdAt: new Date(),
      executedAt: null,
      completedAt: null,
      result: null,
    };

    // Order tracker: prove that the created_by users probe, the devices SELECT
    // and the audit INSERT each fire INSIDE a runOutsideDbContext +
    // withSystemDbAccessContext pair. If a future edit hoists any of them back
    // outside the wrapper, these calls will land before 'enter-system' and the
    // assertions below will fail.
    //
    // queueCommand opens THREE wrapped blocks: the created_by probe (#3978),
    // then the device_commands insert, then the fire-and-forget audit block.
    // All three need a context — the probe reads RLS-protected `users`, the
    // audit block reads RLS-protected `devices`, and the insert itself must not
    // be a contextless bare-pool write (#1375). A BullMQ worker has no request
    // context for any of them. Only the probe and the audit block additionally
    // need to ESCAPE a caller context, so only those two use runOutsideDbContext.
    const callOrder: string[] = [];
    // mockImplementationOnce queues single-use impls so the default passthrough
    // mock from vi.mock('../db', ...) is restored after this test's calls —
    // other tests using runOutsideDbContext / withSystemDbAccessContext via
    // runOutsideDbContextSafe keep working. Two are queued per wrapper, one per
    // block.
    const trackOutside = async (fn: () => unknown) => {
      callOrder.push('enter-outside');
      const result = await fn();
      callOrder.push('exit-outside');
      return result;
    };
    const trackSystem = async (fn: () => unknown) => {
      callOrder.push('enter-system');
      const result = await fn();
      callOrder.push('exit-system');
      return result;
    };
    vi.mocked(dbModule.runOutsideDbContext)
      .mockImplementationOnce(trackOutside)
      .mockImplementationOnce(trackOutside);
    vi.mocked(dbModule.withSystemDbAccessContext)
      .mockImplementationOnce(trackSystem)
      .mockImplementationOnce(trackSystem)
      .mockImplementationOnce(trackSystem);

    const commandInsertChain = {
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockImplementation(() => {
          callOrder.push('command-insert');
          return Promise.resolve([queued]);
        }),
      }),
    };
    const auditInsertValues = vi.fn().mockImplementation(() => {
      callOrder.push('audit-insert');
      return Promise.resolve();
    });
    const auditInsertChain = { values: auditInsertValues };

    vi.mocked(db.insert)
      .mockReturnValueOnce(commandInsertChain as any)
      .mockReturnValueOnce(auditInsertChain as any);

    // Route the two SELECTs by the table they target: the created_by probe hits
    // `users`, the audit block hits `devices`. Discriminating on the real table
    // object (rather than call order) keeps the labels honest if the sequence
    // ever changes.
    const schema = await import('../db/schema');
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => {
        const isDevices = table === schema.devices;
        return {
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              callOrder.push(isDevices ? 'devices-select' : 'users-probe');
              return Promise.resolve(
                isDevices
                  ? [{ orgId: 'org-42', hostname: 'host-1' }]
                  : [{ id: 'user-1' }],
              );
            }),
          }),
        };
      }),
    })) as any);

    await queueCommand('dev-1', CommandTypes.KILL_PROCESS, { pid: 1234 }, 'user-1');
    // The audit block is fire-and-forget, so it settles AFTER queueCommand
    // resolves. Poll for the full sequence instead of draining a fixed number
    // of microtasks: this test queues two single-use impls per wrapper (probe +
    // audit block), and a fixed drain that returns early would both fail here
    // and leak the unconsumed mockImplementationOnce entries into later tests
    // in this file.
    await vi.waitFor(() => expect(callOrder).toHaveLength(14));

    // Two context ESCAPES (probe, audit block) and three system contexts
    // (probe, insert, audit block).
    expect(dbModule.runOutsideDbContext).toHaveBeenCalledTimes(2);
    expect(dbModule.withSystemDbAccessContext).toHaveBeenCalledTimes(3);
    // The users probe, the devices lookup and the audit insert must each happen
    // between an enter-system and its exit-system — this is the contract that
    // guards the worker-path regression.
    expect(callOrder).toEqual([
      // 1. created_by probe: escapes the caller context, then system scope.
      'enter-outside',
      'enter-system',
      'users-probe',
      'exit-system',
      'exit-outside',
      // 2. the device_commands insert: system scope, no escape (it belongs on
      //    the caller's transaction when there is one).
      'enter-system',
      'command-insert',
      'exit-system',
      // 3. fire-and-forget audit block: escapes, then system scope.
      'enter-outside',
      'enter-system',
      'devices-select',
      'audit-insert',
      'exit-system',
      'exit-outside',
    ]);
    // #4225: this row is written at DISPATCH time, before the agent has
    // reported back, so it must NOT claim 'success' — that would assert an
    // outcome the command hasn't reached yet. Assert the neutral value
    // explicitly (not just objectContaining) so a regression back to
    // 'success' fails here rather than only in a UI test.
    expect(auditInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-42',
        actorType: 'user',
        actorId: 'user-1',
        action: `agent.command.${CommandTypes.KILL_PROCESS}`,
        resourceType: 'device',
        resourceId: 'dev-1',
        resourceName: 'host-1',
        result: 'dispatched',
      })
    );
  });

  // Guard the branch the codex review flagged: if the devices lookup
  // returns empty (simulating an RLS rejection or a deleted device), we
  // must NOT attempt the audit insert, and we must NOT throw — the block
  // is fire-and-forget and a no-op on missing device is correct.
  it('queueCommand audit block is a no-op when the devices lookup returns empty', async () => {
    const queued = {
      id: 'cmd-audit-2',
      deviceId: 'dev-missing',
      type: CommandTypes.KILL_PROCESS,
      payload: {},
      status: 'pending',
      createdBy: 'user-1',
      createdAt: new Date(),
      executedAt: null,
      completedAt: null,
      result: null,
    };

    const commandInsertChain = {
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([queued]),
      }),
    };
    const auditInsertValues = vi.fn();
    const auditInsertChain = { values: auditInsertValues };

    // Only queue the command-insert chain. The audit insert should never
    // be reached when the devices lookup returns empty; if it were, db.insert
    // would fall through to its default mock (undefined) and the test would
    // still fail — which is what we want.
    vi.mocked(db.insert).mockReturnValueOnce(commandInsertChain as any);
    // Keep a reference to auditInsertChain/Values so eslint-unused is happy
    // and so the negative assertion below is obviously about this spy.
    void auditInsertChain;

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    } as any);

    await expect(
      queueCommand('dev-missing', CommandTypes.KILL_PROCESS, {}, 'user-1')
    ).resolves.toMatchObject({ id: 'cmd-audit-2' });

    await Promise.resolve();
    await Promise.resolve();

    expect(auditInsertValues).not.toHaveBeenCalled();
  });

  it('should return a completed command after polling', async () => {
    vi.useFakeTimers();
    const pending = {
      id: 'cmd-2',
      status: 'pending'
    };
    const completed = {
      id: 'cmd-2',
      status: 'completed',
      result: { status: 'completed', stdout: 'ok' }
    };

    const limitMock = vi.fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([completed]);

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: limitMock
        })
      })
    } as any);

    const promise = waitForCommandResult('cmd-2', 1000, 100);
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;

    expect(result).toEqual({ ...completed, provenance: 'agent_result' });
    expect(limitMock).toHaveBeenCalledTimes(2);
  });

  it('returns within a few ms of the result, and polls a long wait no faster than the interval', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let readyAt = start + 20;
    const limitMock = vi.fn(async () => [{
      id: 'cmd-fast',
      ...(Date.now() >= readyAt ? { status: 'completed', result: { status: 'completed' } } : { status: 'sent' }),
    }]);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: limitMock }) }),
    } as any);

    let promise = waitForCommandResult('cmd-fast', 30_000);
    await vi.advanceTimersByTimeAsync(40);
    expect((await promise).status).toBe('completed');

    readyAt = Infinity;
    promise = waitForCommandResult('cmd-fast', 30_000);
    await vi.advanceTimersByTimeAsync(5_000);
    limitMock.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(limitMock).toHaveBeenCalledTimes(10);

    readyAt = 0;
    await vi.advanceTimersByTimeAsync(500);
    await promise;
  });

  it('stops waiting as soon as the command is cancelled', async () => {
    vi.useFakeTimers();
    const pending = { id: 'cmd-c', status: 'pending' };
    const cancelled = {
      id: 'cmd-c',
      status: 'cancelled',
      result: { status: 'cancelled', reason: 'requester_inactive', cancelledBy: 'claim_eligibility' },
    };
    const limitMock = vi.fn()
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([cancelled]);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: limitMock }) }),
    } as any);
    const updateSet = vi.fn();
    vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);

    const promise = waitForCommandResult('cmd-c', 10_000, 100);
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;

    expect(result).toEqual({ ...cancelled, provenance: 'server_outcome' });
    expect(limitMock).toHaveBeenCalledTimes(2);
    // Never overwritten with a timeout.
    expect(updateSet).not.toHaveBeenCalled();
  });

  it('should mark commands as failed on timeout', async () => {
    vi.useFakeTimers();
    const pending = { id: 'cmd-3', status: 'pending', type: 'mssql_backup' };
    const timedOut = {
      id: 'cmd-3',
      status: 'failed',
      result: { status: 'timeout' }
    };

    const deadline = Date.now() + 250;
    const limitMock = vi.fn(async () => [Date.now() < deadline ? pending : timedOut]);

    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-3', status: 'failed' }])
      })
    });

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: limitMock
        })
      })
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: updateSet
    } as any);

    const promise = waitForCommandResult('cmd-3', 250, 100);
    await vi.advanceTimersByTimeAsync(350);
    const result = await promise;

    // Closed while no sender held it: no device ever got it.
    expect(result).toEqual({ ...timedOut, provenance: 'server_outcome', neverSent: true });
    expect(updateSet).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      result: expect.objectContaining({ status: 'timeout' })
    }));
  });

  it('does not say never sent when a sender took the command before the wait closed it', async () => {
    vi.useFakeTimers();
    const pending = { id: 'cmd-taken', status: 'pending', type: 'mssql_backup' };
    const timedOut = { id: 'cmd-taken', status: 'failed', result: { status: 'timeout' } };
    const deadline = Date.now() + 250;
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(async () => [Date.now() < deadline ? pending : timedOut]),
        }),
      }),
    } as any);
    const returning = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'cmd-taken', status: 'failed' }]);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning }) }),
    } as any);

    const promise = waitForCommandResult('cmd-taken', 250, 100);
    await vi.advanceTimersByTimeAsync(350);

    expect(await promise).toEqual({ ...timedOut, provenance: 'server_outcome' });
    expect(returning).toHaveBeenCalledTimes(2);
  });

  // #12956 W02: `run_script` waits through `waitForCommandResult`, never through
  // `aiExecuteCommand`, so the Wisp disposition of a script hears the agent's
  // answer only from this report.
  it('reports an agent-failed terminal row into the open device-command report scope', async () => {
    const failed = {
      id: 'cmd-agent-failed',
      status: 'failed',
      result: { status: 'failed', exitCode: 1, stderr: 'Access is denied.' },
    };
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([failed]) }) }),
    } as any);
    const reports: DeviceCommandReport[] = [];

    await withDeviceCommandReports((r) => reports.push(r), () => waitForCommandResult('cmd-agent-failed', 1000, 100));

    expect(reports).toEqual([{ provenance: 'agent_result', status: 'failed', commandId: 'cmd-agent-failed' }]);
  });

  it('reports the server timeout it wrote as a server outcome', async () => {
    vi.useFakeTimers();
    const pending = { id: 'cmd-server-timeout', status: 'pending', type: 'script' };
    const timedOut = {
      id: 'cmd-server-timeout',
      status: 'failed',
      result: { status: 'timeout', error: 'Command timed out after 250ms', timedOutBy: 'server' },
    };
    const deadline = Date.now() + 250;
    const limitMock = vi.fn(async () => [Date.now() < deadline ? pending : timedOut]);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: limitMock }) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cmd-server-timeout', status: 'failed' }]),
        }),
      }),
    } as any);
    const reports: DeviceCommandReport[] = [];

    const promise = withDeviceCommandReports((r) => reports.push(r), () => waitForCommandResult('cmd-server-timeout', 250, 100));
    await vi.advanceTimersByTimeAsync(350);
    await promise;

    expect(reports).toEqual([{ provenance: 'server_outcome', status: 'failed', commandId: 'cmd-server-timeout' }]);
  });

  it('should return failed when device does not exist', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([])
        })
      })
    } as any);

    const result = await executeCommand('missing-device', 'list_services');

    expect(result.status).toBe('failed');
    expect(result.error).toBe('Device not found');
  });

  // A route may call a lost answer "not known" only when the command can exist.
  describe('executeCommand and an error before the command is written', () => {
    const selecting = (rows: () => Promise<unknown[]>) => ({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockImplementation(rows) }) }),
    }) as any;
    const inserting = (rows: () => Promise<unknown[]>) => ({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockImplementation(rows) }),
    }) as any;
    const thrown = async () => executeCommand('dev-2', 'list_services').then(() => null, (err: unknown) => err);
    const device = async () => [{ id: 'dev-2', status: 'online' }];

    it('marks one from the check of the device', async () => {
      vi.mocked(db.select).mockReturnValue(selecting(async () => { throw new Error('busy'); }));
      expect(wasBeforeCommand(await thrown())).toBe(true);
    });

    it('marks one from the insert', async () => {
      vi.mocked(db.select).mockReturnValue(selecting(device));
      vi.mocked(db.insert).mockReturnValue(inserting(async () => { throw new Error('busy'); }));
      expect(wasBeforeCommand(await thrown())).toBe(true);
    });

    it('does not mark one from waiting for the answer', async () => {
      vi.mocked(db.select).mockReturnValueOnce(selecting(device)).mockReturnValue(selecting(async () => { throw new Error('busy'); }));
      vi.mocked(db.insert).mockReturnValue(inserting(async () => [{ id: 'cmd-4' }]));
      const err = await thrown();
      expect(err).toBeInstanceOf(Error);
      expect(wasBeforeCommand(err)).toBe(false);
    });
  });

  it('should queue and return a completed result for online devices', async () => {
    const device = { id: 'dev-2', status: 'online' };
    const queued = { id: 'cmd-4' };
    const completed = {
      id: 'cmd-4',
      status: 'completed',
      result: { status: 'completed', stdout: 'done' }
    };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([device])
          })
        })
      } as any)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([completed])
          })
        })
      } as any);

    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([queued])
      })
    } as any);

    const result = await executeCommand('dev-2', 'list_services');

    // executeCommand attaches the device_commands row id so callers can
    // reference the persisted result (#2401).
    expect(result).toEqual({ ...completed.result, commandId: completed.id, provenance: 'agent_result' });
  });

  // Wave 3b (#3824): device_commands.created_by FK-references users(id), but
  // synthetic principals (ai_agent auth carries the agent's ai_agents id as
  // auth.user.id) reach executeCommand through the same tool handlers as
  // humans. The chokepoint probes users once and degrades a non-user id to
  // created_by NULL instead of aborting the dispatch with a 23503 AFTER the
  // human approval already happened.
  it('keeps created_by when the caller userId resolves to a real users row', async () => {
    const device = { id: 'dev-2', status: 'online', orgId: 'org-1', hostname: 'host-a', agentId: null };
    const completed = { id: 'cmd-user', status: 'completed', result: { status: 'completed' } };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([device]) })
        })
      } as any)
      // users existence probe — the id IS a users row.
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'user-1' }]) })
        })
      } as any)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([completed]) })
        })
      } as any);

    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-user' }])
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await executeCommand('dev-2', 'list_services', {}, { userId: 'user-1' });

    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ createdBy: 'user-1' }));
    expect(result.status).toBe('completed');
  });

  it('nulls created_by when the caller userId is not a users row (synthetic ai_agent id)', async () => {
    const device = { id: 'dev-2', status: 'online', orgId: 'org-1', hostname: 'host-a', agentId: null };
    const completed = { id: 'cmd-agent', status: 'completed', result: { status: 'completed' } };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([device]) })
        })
      } as any)
      // users existence probe — no row: the id is an ai_agents id, not a user.
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
        })
      } as any)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([completed]) })
        })
      } as any);

    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-agent' }])
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await executeCommand('dev-2', 'list_services', {}, { userId: 'agent-synthetic-1' });

    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ createdBy: null }));
    expect(result.status).toBe('completed');
  });

  // #3112: the agent's helper-IPC path bounded its own wait with a hardcoded
  // per-attempt timeout, so `timeoutMs` governed only how long the SERVER waited
  // while the device gave up underneath on its own schedule. The budget now
  // travels with the command as `timeoutSeconds`. These assert the value that
  // actually reaches the insert, not a re-derivation of the expression.
  it('publishes the caller timeout budget into the command payload', async () => {
    const device = { id: 'dev-2', status: 'online', orgId: 'org-1', hostname: 'host-a', agentId: null };
    const completed = { id: 'cmd-budget', status: 'completed', result: { status: 'completed' } };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([device]) })
        })
      } as any)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([completed]) })
        })
      } as any);

    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-budget' }])
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    await executeCommand('dev-2', CommandTypes.TAKE_SCREENSHOT, { display: 0 }, { timeoutMs: 120_000 });

    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      payload: { display: 0, timeoutSeconds: 120 },
    }));
  });

  it('does not clobber a timeoutSeconds the caller set explicitly', async () => {
    const device = { id: 'dev-2', status: 'online', orgId: 'org-1', hostname: 'host-a', agentId: null };
    const completed = { id: 'cmd-budget-2', status: 'completed', result: { status: 'completed' } };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([device]) })
        })
      } as any)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([completed]) })
        })
      } as any);

    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-budget-2' }])
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    await executeCommand('dev-2', CommandTypes.TAKE_SCREENSHOT, { timeoutSeconds: 1500 }, { timeoutMs: 30_000 });

    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      payload: { timeoutSeconds: 1500 },
    }));
  });

  // Behavioral pin for AUDITED_COMMANDS membership: capture_pprof is a
  // privileged diagnostic, so dispatching it must write an audit_logs row.
  // AUDITED_COMMANDS is module-private, so removal of the entry would be
  // invisible without this test (#2401).
  it('writes an audit log when executing capture_pprof', async () => {
    const device = { id: 'dev-2', status: 'online', orgId: 'org-1', hostname: 'host-a', agentId: null };
    const queued = { id: 'cmd-pprof' };
    const completed = {
      id: 'cmd-pprof',
      status: 'completed',
      result: { status: 'completed', stdout: '{}' }
    };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([device])
          })
        })
      } as any)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([completed])
          })
        })
      } as any);

    const auditValues = vi.fn().mockReturnValue({ execute: vi.fn().mockResolvedValue(undefined) });
    vi.mocked(db.insert)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([queued])
        })
      } as any)
      .mockReturnValueOnce({ values: auditValues } as any);

    const result = await executeCommand('dev-2', CommandTypes.CAPTURE_PPROF, { profile: 'all' }, { userId: 'user-1' });

    expect(result.status).toBe('completed');
    // #4225: the audit row is written when the command is DISPATCHED, not
    // when it completes — `result.status` above being 'completed' is the
    // polled command outcome, unrelated to the audit row's `result` field.
    // The audit insert must not claim 'success' regardless of how the
    // command ultimately resolves.
    expect(auditValues).toHaveBeenCalledWith(expect.objectContaining({
      action: 'agent.command.capture_pprof',
      actorId: 'user-1',
      resourceType: 'device',
      resourceId: 'dev-2',
      orgId: 'org-1',
      result: 'dispatched',
    }));
  });

  // #3525 behavioural pin for AUDITED_COMMANDS membership: stopping someone
  // else's running script on a customer endpoint must leave a dispatch audit
  // row, exactly as the run it interrupts does. AUDITED_COMMANDS is
  // module-private, so a source-text assertion elsewhere would not prove the
  // audit is actually written — only this does.
  it('writes an audit log when queueing script_cancel', async () => {
    const auditValues = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.insert)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cancel-cmd-1' }]),
        }),
      } as any)
      .mockReturnValueOnce({ values: auditValues } as any);

    const schema = await import('../db/schema');
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(
            table === schema.devices
              ? [{ orgId: 'org-9', hostname: 'host-9' }]
              : [{ id: 'user-9' }],
          ),
        }),
      })),
    })) as any);

    await queueCommand('dev-9', CommandTypes.SCRIPT_CANCEL, { executionId: 'orig-cmd-1' }, 'user-9');

    // The audit block is fire-and-forget, so it settles after queueCommand.
    await vi.waitFor(() => expect(auditValues).toHaveBeenCalled());
    expect(auditValues).toHaveBeenCalledWith(expect.objectContaining({
      action: 'agent.command.script_cancel',
      actorId: 'user-9',
      resourceType: 'device',
      resourceId: 'dev-9',
      orgId: 'org-9',
      result: 'dispatched',
    }));
  });

  // #14130 behavioural pin for AUDITED_COMMANDS membership: verify_packages
  // can run a restore install as SYSTEM and repair_package installs, so each
  // dispatch leaves an audit row like install_patches does.
  it.each([
    [CommandTypes.VERIFY_PACKAGES, { outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }] }],
    [CommandTypes.REPAIR_PACKAGE, { outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom' }],
  ])('writes an audit log when queueing %s', async (type, payload) => {
    const auditValues = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.insert)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'pkg-cmd-1' }]),
        }),
      } as any)
      .mockReturnValueOnce({ values: auditValues } as any);

    const schema = await import('../db/schema');
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(
            table === schema.devices
              ? [{ orgId: 'org-9', hostname: 'host-9' }]
              : [{ id: 'user-9' }],
          ),
        }),
      })),
    })) as any);

    await queueCommand('dev-9', type, payload, 'user-9');

    await vi.waitFor(() => expect(auditValues).toHaveBeenCalled());
    expect(auditValues).toHaveBeenCalledWith(expect.objectContaining({
      action: `agent.command.${type}`,
      actorId: 'user-9',
      resourceType: 'device',
      resourceId: 'dev-9',
      orgId: 'org-9',
      result: 'dispatched',
    }));
  });

  // Registry reads run on the device under devices:execute, so each one leaves
  // a dispatch audit row naming the device and the hive and path read. Pinned
  // per type because AUDITED_COMMANDS is module-private.
  it.each([
    [CommandTypes.REGISTRY_KEYS, { hive: 'HKLM', path: 'SOFTWARE\\Vendor' }],
    [CommandTypes.REGISTRY_VALUES, { hive: 'HKLM', path: 'SOFTWARE\\Vendor' }],
    [CommandTypes.REGISTRY_GET, { hive: 'HKCU', path: 'Software\\App', name: 'Setting' }],
  ])('writes an audit log naming the device, hive and path for %s', async (type, payload) => {
    const auditValues = vi.fn().mockResolvedValue(undefined);
    const schema = await import('../db/schema');
    // Keyed by table rather than queued with mockReturnValueOnce, so a missing
    // audit insert cannot leave a queued mock behind for the next case.
    vi.mocked(db.insert).mockImplementation(((table: unknown) => (
      table === schema.auditLogs
        ? { values: auditValues }
        : { values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'reg-cmd-1' }]) }) }
    )) as any);
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(
            table === schema.devices
              ? [{ orgId: 'org-7', hostname: 'host-7' }]
              : [{ id: 'user-7' }],
          ),
        }),
      })),
    })) as any);

    await queueCommand('dev-7', type, payload, 'user-7');

    await vi.waitFor(() => expect(auditValues).toHaveBeenCalled());
    expect(auditValues).toHaveBeenCalledWith(expect.objectContaining({
      action: `agent.command.${type}`,
      actorId: 'user-7',
      resourceType: 'device',
      resourceId: 'dev-7',
      resourceName: 'host-7',
      orgId: 'org-7',
      result: 'dispatched',
      details: expect.objectContaining({
        type,
        payload: expect.objectContaining({ hive: payload.hive, path: payload.path }),
      }),
    }));
  });

  it('should return pending commands for a device', async () => {
    const commands = [{ id: 'cmd-5' }, { id: 'cmd-6' }];
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(commands)
          })
        })
      })
    } as any);

    const result = await getPendingCommands('dev-3', 2);

    expect(result).toEqual(commands);
  });

  it('should mark commands as sent', async () => {
    const whereMock = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: whereMock });

    vi.mocked(db.update).mockReturnValue({
      set: updateSet
    } as any);

    await markCommandsSent(['cmd-7', 'cmd-8']);

    expect(updateSet).toHaveBeenCalledTimes(2);
    expect(whereMock).toHaveBeenCalledTimes(2);
  });

  it('should submit command result with completed status', async () => {
    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined)
    });

    vi.mocked(db.update).mockReturnValue({
      set: updateSet
    } as any);

    await submitCommandResult('cmd-9', { status: 'completed', stdout: 'ok' });

    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed',
      result: expect.objectContaining({ status: 'completed' })
    }));
  });

  describe('executeCommand interactive WS handling', () => {
    // Wires up the mocks executeCommand needs once it gets past the device
    // lookup: DB row for the command, an audit-log insert, the dispatch
    // claim, and the polling fetch that returns a completed result.
    function setupOnlineDeviceMocks(opts: {
      completedResult?: unknown;
      pollFirst?: unknown;
    } = {}) {
      const device = {
        id: 'dev-online',
        status: 'online',
        agentId: 'agent-1',
        orgId: 'org-1',
        hostname: 'host-1',
        // A helper that supports storage sessions and checks restores
        // against snapshot attestations, so storage reads and restores pass
        // the enqueue gates and reach the delivery refresher under test.
        backupReadProtocolVersion: 1,
        backupIntegrityProtocolVersion: 2,
      };
      const queued = { id: 'cmd-x' };
      const completed = opts.completedResult ?? {
        id: 'cmd-x',
        status: 'completed',
        result: { status: 'completed', stdout: 'ok' },
      };

      let pollCall = 0;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              pollCall += 1;
              if (pollCall === 1) return Promise.resolve([device]);
              if (pollCall === 2 && opts.pollFirst) return Promise.resolve([opts.pollFirst]);
              return Promise.resolve([completed]);
            }),
          }),
        }),
      }) as any);

      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([queued]),
          execute: vi.fn().mockResolvedValue(undefined),
        }),
      } as any);

      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'claimed',
        id: 'cmd-x',
        executedAt: new Date(),
        agentId: 'agent-1',
      });
      vi.mocked(releaseClaimedCommandDelivery).mockResolvedValue(undefined);
    }

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('fast-fails interactive command when WS pool has no live connection', async () => {
      const device = {
        id: 'dev-online',
        status: 'online',
        agentId: 'agent-1',
        orgId: 'org-1',
        hostname: 'host-1',
      };

      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([device]),
          }),
        }),
      } as any);
      vi.mocked(isAgentConnected).mockReturnValue(false);

      const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

      expect(result.status).toBe('failed');
      expect(result.error).toBe(DEVICE_UNREACHABLE_ERROR);
      // Must NOT have queued a row or attempted dispatch.
      expect(db.insert).not.toHaveBeenCalled();
      expect(claimPendingCommandForDelivery).not.toHaveBeenCalled();
      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });

    // #14621 W2: these run the real facade over a mocked socket write, so the
    // write result → outcome → retry/release chain is covered end to end.
    async function useRealFacade() {
      const actual = await vi.importActual<typeof import('./agentCommandRelay')>('./agentCommandRelay');
      const bridge = vi.mocked(dispatchCommandToAgent).getMockImplementation()!;
      vi.mocked(dispatchCommandToAgent).mockImplementation(actual.dispatchCommandToAgent);
      // Restored here: clearAllMocks keeps implementations.
      onTestFinished(() => { vi.mocked(dispatchCommandToAgent).mockImplementation(bridge); });
      vi.mocked(isAgentConnected).mockReturnValue(true);
    }

    it('writes a command once when the local write throws, and keeps the claim', async () => {
      setupOnlineDeviceMocks();
      await useRealFacade();
      vi.mocked(writeCommandToLocalSocket).mockReturnValue('write_failed');

      const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

      expect(writeCommandToLocalSocket).toHaveBeenCalledTimes(1);
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
      // The claim is kept, so the call goes on to poll for the result.
      expect(result.status).toBe('completed');
    });

    it('still retries and releases when the local socket is not connected', async () => {
      setupOnlineDeviceMocks();
      await useRealFacade();
      vi.mocked(writeCommandToLocalSocket).mockReturnValue('not_connected');

      const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

      expect(writeCommandToLocalSocket).toHaveBeenCalledTimes(SEND_RETRY_ATTEMPTS);
      expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(1);
      expect(result.error).toBe(DEVICE_UNREACHABLE_ERROR);
    });

    // #13624 — the executeCommand lane's twin of dispatchDeviceCommand's gate.
    it('refuses a script command whose requester holds no authority over the device, before any row', async () => {
      const authority = await import('./scriptRequesterAuthority');
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { id: 'dev-online', status: 'online', agentId: 'agent-1', orgId: 'org-1', siteId: 'site-1', hostname: 'host-1' },
            ]),
          }),
        }),
      } as any);
      vi.mocked(authority.findDevicesOutsideRequesterScriptAuthority).mockResolvedValueOnce(new Set(['dev-online']));

      const result = await executeCommand('dev-online', CommandTypes.SCRIPT, {}, { userId: 'user-1' });

      expect(result).toMatchObject({
        status: 'failed',
        error: authority.REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
        provenance: 'no_row',
      });
      expect(authority.findDevicesOutsideRequesterScriptAuthority).toHaveBeenCalledWith(
        'user-1',
        [expect.objectContaining({ id: 'dev-online', orgId: 'org-1', siteId: 'site-1' })],
      );
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('does not ask about the requester of a non-script command', async () => {
      const authority = await import('./scriptRequesterAuthority');
      setupOnlineDeviceMocks();
      await executeCommand('dev-online', CommandTypes.PATCH_SCAN, {}, { userId: 'user-1' });
      expect(authority.findDevicesOutsideRequesterScriptAuthority).not.toHaveBeenCalled();
    });

    it('does NOT fast-fail non-interactive commands when WS is dead', async () => {
      // Backup commands and similar must still queue normally so the agent
      // can pick them up via heartbeat after reconnect.
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(sendCommandToAgent).mockReturnValue(false);

      const result = await executeCommand('dev-online', CommandTypes.PATCH_SCAN);

      // It still goes through queue → dispatch attempts → poll completion.
      expect(db.insert).toHaveBeenCalled();
      expect(result.status).toBe('completed');
    });

    it('retries sendCommandToAgent and succeeds on a later attempt', async () => {
      vi.useFakeTimers();
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(sendCommandToAgent)
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(true);

      const promise = executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });
      // Advance through the 500ms retry sleep + the polling loop interval.
      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      expect(sendCommandToAgent).toHaveBeenCalledTimes(2);
      // Claim must NOT be released — the second send succeeded.
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
      expect(result.status).toBe('completed');
    });

    it('releases the claim and short-circuits with DEVICE_UNREACHABLE_ERROR after exhausting all retries', async () => {
      vi.useFakeTimers();
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(sendCommandToAgent).mockReturnValue(false);

      const promise = executeCommand(
        'dev-online',
        CommandTypes.FILE_LIST,
        { path: '/' },
        // Use a long timeout to prove we DON'T wait for it; the short-circuit
        // must return promptly after the retry loop, not after timeoutMs.
        { timeoutMs: 30000 },
      );
      // Only need to advance through the retry sleeps (~1s total).
      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      // SEND_RETRY_ATTEMPTS attempts, then release exactly once.
      expect(sendCommandToAgent).toHaveBeenCalledTimes(SEND_RETRY_ATTEMPTS);
      expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(1);
      // Caller sees the unreachable sentinel — the file browser maps this to
      // the "device unreachable" UI message rather than burning the timeout.
      expect(result.status).toBe('failed');
      expect(result.error).toBe(DEVICE_UNREACHABLE_ERROR);
    });

    describe('relay facade outcomes (#4142 W1.T3)', () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it('interactive command does not fast-fail when the agent is connected to another instance', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(false); // no local socket
        vi.mocked(agentReachability).mockResolvedValueOnce('connected'); // a lease on another instance
        vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'sent', via: 'relay' });

        const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(result.error).not.toBe(DEVICE_UNREACHABLE_ERROR);
        expect(result.status).toBe('completed');
        expect(dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
      });

      it('interactive command does not fast-fail when presence cannot be read', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(false);
        vi.mocked(agentReachability).mockResolvedValueOnce('unknown');
        vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'sent', via: 'relay' });

        const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(db.insert).toHaveBeenCalled();
        expect(result.status).toBe('completed');
      });

      it('retries only on offline and stops on indeterminate without releasing', async () => {
        vi.useFakeTimers();
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(dispatchCommandToAgent)
          .mockResolvedValueOnce({ status: 'offline' })
          .mockResolvedValueOnce({ status: 'indeterminate' });

        const promise = executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });
        await vi.advanceTimersByTimeAsync(2000);
        const result = await promise;

        expect(dispatchCommandToAgent).toHaveBeenCalledTimes(2);
        // Same command id on both attempts.
        const ids = vi.mocked(dispatchCommandToAgent).mock.calls.map((c) => (c[1] as { id: string }).id);
        expect(new Set(ids).size).toBe(1);
        expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
        expect(result.status).toBe('completed');
      });

      it('indeterminate on an interactive command polls instead of returning DEVICE_UNREACHABLE_ERROR', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'indeterminate' });

        const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
        expect(result.error).not.toBe(DEVICE_UNREACHABLE_ERROR);
        expect(result.status).toBe('completed');
      });

      it('a rejected dispatch is uncertain: claim kept, no retry, polls', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(dispatchCommandToAgent).mockRejectedValueOnce(new Error('facade contract violated'));

        const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
        expect(result.status).toBe('completed');
      });

      it.each(['expired', 'owner_mismatch'] as const)('%s is final: one attempt, one release', async (status) => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status });

        await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(1);
      });

      // #15336: an owner that does not answer. "Not reachable" at once would leave the row for a heartbeat after the caller was told no.
      it('expired on an interactive command is released and polled: the heartbeat may still bring the answer', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'expired' });

        const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(1);
        // #15350: not after the wait, also when this process stops during it.
        const deliverBy = vi.mocked(releaseClaimedCommandDelivery).mock.calls[0]![3]!;
        expect(deliverBy.getTime() - Date.now()).toBeGreaterThan(20_000);
        expect(deliverBy.getTime() - Date.now()).toBeLessThanOrEqual(30_000);
        expect(result.error).not.toBe(DEVICE_UNREACHABLE_ERROR);
        expect(result.status).toBe('completed');
      });

      it('infrastructure_error releases once and does not retry', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({
          status: 'infrastructure_error', message: 'relay refused inside a held DB context',
        });

        const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

        expect(dispatchCommandToAgent).toHaveBeenCalledTimes(1);
        expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(1);
        expect(result.status).toBe('failed');
        expect(result.error).toBe(DEVICE_UNREACHABLE_ERROR);
      });
    });

    it('pushes every attempt to the agent id read in the claim, not the device row read before it (#8318 §6.4)', async () => {
      vi.useFakeTimers();
      setupOnlineDeviceMocks(); // the device row read before the claim says agent-1
      vi.mocked(isAgentConnected).mockReturnValue(true);
      // A reattach / re-enroll committed between that read and the claim.
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'claimed', id: 'cmd-x', executedAt: new Date(), agentId: 'agent-after-reattach',
      });
      vi.mocked(sendCommandToAgent).mockReturnValueOnce(false).mockReturnValueOnce(true);

      const promise = executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;

      expect(sendCommandToAgent).toHaveBeenCalledTimes(2);
      for (const call of vi.mocked(sendCommandToAgent).mock.calls) expect(call[0]).toBe('agent-after-reattach');
      expect(result.status).toBe('completed');
    });

    it('pushes the payload the claim narrowed, not the one it queued', async () => {
      vi.useFakeTimers();
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'claimed', id: 'cmd-x', executedAt: new Date(), agentId: 'agent-1', payload: { path: '/narrowed' },
      });
      vi.mocked(sendCommandToAgent).mockReturnValueOnce(true);

      const promise = executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });
      await vi.advanceTimersByTimeAsync(2000);
      await promise;

      expect(vi.mocked(sendCommandToAgent).mock.calls[0]![1]).toMatchObject({ payload: { path: '/narrowed' } });
    });

    it('skips dispatch entirely when the push claim reports not_claimable', async () => {
      // Simulates another worker (or the heartbeat path) having already
      // claimed the command. The send path must be a no-op so we don't
      // double-dispatch, and we must still poll for the eventual result.
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({ status: 'not_claimable', id: 'cmd-x' });

      const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

      expect(sendCommandToAgent).not.toHaveBeenCalled();
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
      // Polling still happens — the other worker will fulfill the command.
      expect(result.status).toBe('completed');
    });

    it('returns a terminal failure with the reason when the push claim cancels the command, without waiting', async () => {
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'cancelled', id: 'cmd-x', reason: 'requester_inactive',
      });
      const selectCallsBefore = vi.mocked(db.select).mock.calls.length;

      const result = await executeCommand('dev-online', CommandTypes.TERMINAL_START, {});

      expect(result).toMatchObject({
        status: 'failed',
        error: cancelledCommandError('requester_inactive'),
        commandId: 'cmd-x',
      });
      expect(sendCommandToAgent).not.toHaveBeenCalled();
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
      // No result polling on a terminal row.
      expect(vi.mocked(db.select).mock.calls.length - selectCallsBefore).toBeLessThanOrEqual(1);
    });

    it('queueCommandForExecution surfaces a push the claim cancelled as an error with the reason', async () => {
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'cancelled', id: 'cmd-x', reason: 'requester_inactive',
      });

      const result = await queueCommandForExecution('dev-online', CommandTypes.FILE_LIST, { path: '/' });

      expect(result.error).toBe(cancelledCommandError('requester_inactive'));
      expect(result.refusal).toBe('cancelled');
      expect(result.command?.status).toBe('cancelled');
      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });

    // #12956 W02: `remediate_vulnerability` is a queueing tool (wispDisposition.ts,
    // WISP_DEVICE_WORK_QUEUEING_TOOLS): a released Wisp remediation is
    // completed/indeterminate only because the queue path it uses makes NO
    // device-command report. A report here would decide every such release.
    it('queueCommandForExecution makes no device-command report, queued or refused', async () => {
      const reports: unknown[] = [];
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(false);
      const queued = await withDeviceCommandReports((r) => reports.push(r), () =>
        queueCommandForExecution('dev-online', CommandTypes.FILE_LIST, { path: '/' }));
      expect(queued.command).toBeTruthy();

      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({
        status: 'cancelled', id: 'cmd-x', reason: 'requester_inactive',
      });
      const cancelled = await withDeviceCommandReports((r) => reports.push(r), () =>
        queueCommandForExecution('dev-online', CommandTypes.FILE_LIST, { path: '/' }));
      expect(cancelled.refusal).toBe('cancelled');

      expect(reports).toEqual([]);
    });

    it('reports a command the heartbeat cancelled while we waited as failed with its reason', async () => {
      setupOnlineDeviceMocks({
        completedResult: {
          id: 'cmd-x',
          status: 'cancelled',
          result: { status: 'cancelled', reason: 'device_moved_org', cancelledBy: 'claim_eligibility' },
        },
      });
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(claimPendingCommandForDelivery).mockResolvedValue({ status: 'not_claimable', id: 'cmd-x' });

      const result = await executeCommand('dev-online', CommandTypes.FILE_LIST, { path: '/' });

      expect(result).toMatchObject({
        status: 'failed',
        error: cancelledCommandError('device_moved_org'),
        commandId: 'cmd-x',
      });
    });

    // Regression guard: executeCommand with targetRole='watchdog' must
    // insert target_role='watchdog' on the row AND must skip the WS
    // dispatch path entirely — the watchdog has no WS connection and is
    // picked up by the heartbeat claim query
    // (routes/agents/heartbeat.ts -> claimPendingCommandsForDevice(..., 'watchdog')).
    // Before the fix, the AI upgrade tool queued `agent_upgrade` with default
    // target_role='agent', which dispatched to the agent WS (wrong handler)
    // and never reached the watchdog heartbeat poll.
    it('routes watchdog-targeted commands to the row insert without WS dispatch', async () => {
      const device = {
        id: 'dev-watchdog',
        status: 'online',
        agentId: 'agent-wd',
        orgId: 'org-1',
        hostname: 'host-wd',
        watchdogLastSeen: new Date(),
      };
      const queued = { id: 'cmd-wd', type: 'update_agent' };
      const completed = {
        id: 'cmd-wd',
        type: 'update_agent',
        status: 'completed',
        result: { status: 'completed', stdout: 'updated' },
      };

      let pollCall = 0;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              pollCall += 1;
              if (pollCall === 1) return Promise.resolve([device]);
              return Promise.resolve([completed]);
            }),
          }),
        }),
      }) as any);

      const insertValues = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([queued]),
        execute: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.insert).mockReturnValue({
        values: insertValues,
      } as any);

      // Even if the WS pool says the agent is connected, a watchdog-targeted
      // command must NOT hit the WS dispatch path.
      vi.mocked(isAgentConnected).mockReturnValue(true);

      const result = await executeCommand(
        'dev-watchdog',
        'update_agent',
        { version: '0.62.25-rc.2' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      // Row must be inserted with target_role='watchdog'.
      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: 'dev-watchdog',
          type: 'update_agent',
          payload: { version: '0.62.25-rc.2' },
          status: 'pending',
          targetRole: 'watchdog',
        }),
      );
      // WS dispatch path must be fully skipped.
      expect(claimPendingCommandForDelivery).not.toHaveBeenCalled();
      expect(sendCommandToAgent).not.toHaveBeenCalled();
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
      // Polling still returns the completed result (set by the watchdog's
      // command_result path, same as agent commands).
      expect(result.status).toBe('completed');
    });

    // A watchdog-targeted command must be ACCEPTED for an offline device as
    // long as the watchdog itself is still reporting — that "agent silent,
    // watchdog OK" state is precisely what watchdog restarts/upgrades recover.
    // device.status reflects the (down) main agent, so gating on it would
    // reject the entire population this path exists for.
    it('accepts a watchdog command for an OFFLINE device with a fresh watchdog', async () => {
      const device = {
        id: 'dev-silent',
        status: 'offline',
        agentId: 'agent-silent',
        orgId: 'org-1',
        hostname: 'host-silent',
        watchdogLastSeen: new Date(), // watchdog still reporting
      };
      let pollCall = 0;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              pollCall += 1;
              if (pollCall === 1) return Promise.resolve([device]);
              return Promise.resolve([{ id: 'cmd-s', status: 'completed', result: { status: 'completed' } }]);
            }),
          }),
        }),
      }) as any);
      const insertValues = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-s', type: 'restart_agent' }]),
        execute: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

      const result = await executeCommand(
        'dev-silent',
        'restart_agent',
        {},
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      // Not rejected by the offline guard — the row is written.
      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({ targetRole: 'watchdog', type: 'restart_agent' }),
      );
      expect(result.status).toBe('completed');
    });

    // Inverse guard: if the watchdog itself has gone stale (box down, or agent
    // healthy so the watchdog never failed over and isn't polling), fail fast
    // instead of queueing a command nothing will ever claim.
    it('rejects a watchdog command when watchdogLastSeen is stale', async () => {
      const device = {
        id: 'dev-dead',
        status: 'offline',
        agentId: 'agent-dead',
        orgId: 'org-1',
        hostname: 'host-dead',
        watchdogLastSeen: new Date(Date.now() - 60 * 60 * 1000), // 1h stale
      };
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([device]),
          }),
        }),
      }) as any);
      const insertValues = vi.fn();
      vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

      const result = await executeCommand(
        'dev-dead',
        'restart_agent',
        {},
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/watchdog is not reporting/i);
      // No row written — fail-fast before insert.
      expect(insertValues).not.toHaveBeenCalled();
    });

    // Regression guard: default options (no targetRole) must still insert
    // target_role='agent' so existing agent-bound commands continue working.
    // A subtle regression here would break every non-watchdog command.
    it("defaults target_role to 'agent' when targetRole is not provided", async () => {
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(sendCommandToAgent).mockReturnValue(true);

      // Capture the values passed to db.insert(...).values(...).
      const insertValues = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-x' }]),
        execute: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.insert).mockReturnValue({
        values: insertValues,
      } as any);

      await executeCommand('dev-online', CommandTypes.PATCH_SCAN);

      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({
          targetRole: 'agent',
        }),
      );
      // Normal agent path must still dispatch over WS.
      expect(sendCommandToAgent).toHaveBeenCalled();
    });

    describe('storage destination delivery on the direct push', () => {
      const saved = { ...deliveryRefreshers };
      const refPayload = {
        snapshotId: 'snap-1',
        provider: 's3',
        providerConfigRef: {
          configId: '44444444-4444-4444-8444-444444444444',
          orgId: '11111111-1111-4111-8111-111111111111',
        },
      };

      afterEach(() => {
        for (const key of Object.keys(deliveryRefreshers)) delete deliveryRefreshers[key];
        Object.assign(deliveryRefreshers, saved);
      });

      it('runs the delivery refresher before pushing, so the frame carries the destination resolved at delivery', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(sendCommandToAgent).mockReturnValue(true);
        const seen: unknown[] = [];
        deliveryRefreshers.mssql_verify = async (p, ctx) => {
          seen.push(ctx);
          const { providerConfigRef: _ref, ...rest } = p;
          return { ...rest, providerConfig: { bucket: 'b', secretKey: 'resolved-at-delivery' } };
        };

        const result = await executeCommand('dev-online', CommandTypes.MSSQL_VERIFY, refPayload);

        expect(result.status).toBe('completed');
        expect(seen).toEqual([
          expect.objectContaining({ commandId: 'cmd-x', deviceId: 'dev-online', type: 'mssql_verify' }),
        ]);
        expect(sendCommandToAgent).toHaveBeenCalledWith('agent-1', {
          id: 'cmd-x',
          type: 'mssql_verify',
          payload: {
            snapshotId: 'snap-1',
            provider: 's3',
            providerConfig: { bucket: 'b', secretKey: 'resolved-at-delivery' },
          },
        });
      });

      it('fails fast and expires the row when delivery is refused, without pushing anything', async () => {
        const { CommandDeliveryRefusedError } = await import('./commandDeliveryRefusal');
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(true);
        vi.mocked(sendCommandToAgent).mockReturnValue(true);
        deliveryRefreshers.mssql_verify = async () => {
          throw new CommandDeliveryRefusedError('destination no longer resolves');
        };

        const result = await executeCommand('dev-online', CommandTypes.MSSQL_VERIFY, refPayload, {
          timeoutMs: 30000,
        });

        expect(sendCommandToAgent).not.toHaveBeenCalled();
        expect(result.status).toBe('failed');
        expect(result.error).toContain('destination no longer resolves');
        expect(result.commandId).toBe('cmd-x');
        expect(expireRefusedClaimedCommandDelivery).toHaveBeenCalledWith(
          'cmd-x',
          expect.any(Date),
          'destination no longer resolves',
        );
      });

      it('never persists an inline storage destination in plaintext on the direct path', async () => {
        setupOnlineDeviceMocks();
        vi.mocked(isAgentConnected).mockReturnValue(false);

        await executeCommand(
          'dev-online',
          CommandTypes.HYPERV_RESTORE,
          { snapshotId: 'snap-1', provider: 's3', providerConfig: { secretKey: 'synthetic-secret-value' } },
          { preferHeartbeat: true },
        );

        const insertResult = vi.mocked(db.insert).mock.results[0]!.value as { values: ReturnType<typeof vi.fn> };
        const values = insertResult.values.mock.calls[0]![0] as { id?: string; payload: Record<string, unknown> };
        expect(JSON.stringify(values.payload)).not.toContain('synthetic-secret-value');
        expect(values.payload.providerConfig).toBeUndefined();
        expect(typeof values.id).toBe('string');
        const delivered = decryptCommandForDelivery({
          id: values.id!,
          type: 'hyperv_restore',
          deviceId: 'dev-online',
          payload: values.payload,
        });
        expect((delivered?.payload as Record<string, unknown>).providerConfig).toEqual({
          secretKey: 'synthetic-secret-value',
        });
      });
    });

    it('skips the WS pre-check when preferHeartbeat is true', async () => {
      // Heartbeat-preferred callers (e.g. Tauri helper) intentionally let the
      // command queue and wait for the next agent poll, so the WS pre-check
      // must not short-circuit them even when isAgentConnected is false.
      setupOnlineDeviceMocks();
      vi.mocked(isAgentConnected).mockReturnValue(false);

      const result = await executeCommand(
        'dev-online',
        CommandTypes.FILE_LIST,
        { path: '/' },
        { preferHeartbeat: true },
      );

      // Must NOT have fast-failed: the row should have been queued and the
      // poll should have returned the completed result.
      expect(db.insert).toHaveBeenCalled();
      expect(result.status).toBe('completed');
      // Dispatch path is skipped entirely because preferHeartbeat is true.
      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // #4093 — artifact-edition gate on agent-binary update dispatch
  // ============================================================
  //
  // #4072/#4091 taught the HEARTBEAT offer path to withhold an update from a
  // build that would refuse the served artifact edition after download. The
  // manual/AI dispatch door (`trigger_agent_upgrade` -> executeCommand with
  // type 'update_agent') bypassed it entirely — the same failure class as
  // "manual Remediate ignores enforceMode" (#3381).
  //
  // The gate lives here, at executeCommand, because that is the single point
  // every agent-binary update dispatch funnels through; gating at the one
  // known caller is how a third caller silently ships ungated.
  describe('agent-binary update edition gate (#4093)', () => {
    const ORIGINAL_EDITION = process.env.BINARY_EDITION;

    function mockDevice(device: Record<string, unknown>) {
      let pollCall = 0;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              pollCall += 1;
              if (pollCall === 1) return Promise.resolve([device]);
              return Promise.resolve([
                { id: 'cmd-e', status: 'completed', result: { status: 'completed' } },
              ]);
            }),
          }),
        }),
      }) as any);
      const insertValues = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-e', type: 'update_agent' }]),
        execute: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);
      return insertValues;
    }

    // A device stranded in the 0.105.0-0.106.x band: it carries the client-side
    // edition check but is a self-host build, and it predates edition
    // reporting, so agent_edition is NULL.
    const strandedDevice = {
      id: 'dev-stranded',
      status: 'online',
      agentId: 'agent-stranded',
      orgId: 'org-1',
      hostname: 'stranded-pc',
      watchdogLastSeen: new Date(),
      agentEdition: null,
      agentVersion: '0.105.1',
      watchdogVersion: '0.105.1',
    };

    beforeEach(() => {
      vi.clearAllMocks();
      process.env.BINARY_EDITION = 'hosted';
    });

    afterEach(() => {
      if (ORIGINAL_EDITION === undefined) delete process.env.BINARY_EDITION;
      else process.env.BINARY_EDITION = ORIGINAL_EDITION;
    });

    it('refuses update_agent for a build that would reject the served edition', async () => {
      const insertValues = mockDevice(strandedDevice);

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/edition/i);
      // The command row must never be written — a dispatched command whose
      // artifact the device refuses is a wasted one-shot the operator has to
      // decode from a raw updater error.
      expect(insertValues).not.toHaveBeenCalled();
    });

    // The refusal is the operator's only correlation signal when the dispatch
    // came from an automated caller, so it must reach the logs, not just the
    // return value.
    it('logs the refusal with the device id so ops can correlate it', async () => {
      mockDevice(strandedDevice);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('dev-stranded');
      expect(logged).toContain('#4093');
      warn.mockRestore();
    });

    // Ordering contract: the edition gate must be evaluated BEFORE the
    // watchdog-liveness gate. An edition mismatch is a permanent property of
    // the installed build; reporting the transient "watchdog is not reporting"
    // instead would send the operator back to retry a dispatch that can never
    // succeed. Swap the two blocks in executeCommand and this fails.
    it('reports the permanent edition reason ahead of a stale-watchdog reason', async () => {
      const insertValues = mockDevice({
        ...strandedDevice,
        watchdogLastSeen: new Date(Date.now() - 60 * 60 * 1000), // an hour stale
      });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/edition/i);
      expect(result.error).not.toMatch(/not reporting/i);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('refuses update_watchdog on the same grounds', async () => {
      const insertValues = mockDevice(strandedDevice);

      const result = await executeCommand(
        'dev-stranded',
        'update_watchdog',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/edition/i);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('refuses update_agent to a build above the Mac\'s minimum OS (#12169), before any row is written', async () => {
      const { agentOsFloorRefusal } = await import('./agentOsFloorCommands');
      vi.mocked(agentOsFloorRefusal).mockResolvedValueOnce('os_below_minimum');
      const insertValues = mockDevice({ ...strandedDevice, agentEdition: 'self-host', agentVersion: '0.108.0', watchdogVersion: '0.108.0' });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.140.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toBe('os_below_minimum');
      expect(agentOsFloorRefusal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ type: 'update_agent', deviceId: 'dev-stranded', payload: { version: '0.140.0' } }),
      );
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('allows update_agent when the device reports its edition (transition-capable build)', async () => {
      const insertValues = mockDevice({ ...strandedDevice, agentEdition: 'self-host', agentVersion: '0.108.0', watchdogVersion: '0.108.0' });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.109.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('completed');
      expect(insertValues).toHaveBeenCalled();
    });

    it("gates on the WATCHDOG's own reported edition, read by the device SELECT (#4297)", async () => {
      // Main agent silent inside the check band — the agent_edition proxy
      // alone would refuse — but the watchdog, the binary that downloads,
      // reported its own edition.
      const insertValues = mockDevice({
        ...strandedDevice,
        agentEdition: null,
        agentVersion: '0.105.1',
        watchdogVersion: '0.108.0',
        watchdogEdition: 'self-host',
      });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.109.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('completed');
      expect(insertValues).toHaveBeenCalled();
      // The real SELECT must project the column, or the gate silently reads
      // undefined and drops back to the proxy on every dispatch.
      const projection = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(projection).toHaveProperty('watchdogEdition');
    });

    it('allows update_agent for a pre-check build (< 0.105.0) with no reported edition', async () => {
      const insertValues = mockDevice({ ...strandedDevice, agentVersion: '0.104.0', watchdogVersion: '0.104.0' });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('completed');
      expect(insertValues).toHaveBeenCalled();
    });

    // The WATCHDOG performs the download for a targetRole:'watchdog' command
    // (agent/cmd/breeze-watchdog handleFailoverCommand -> doUpdateAgent), so
    // the band inference must key on the watchdog's version, not the main
    // agent's. Same reasoning as heartbeat.ts's failover branch.
    it('keys the version band on the WATCHDOG version for watchdog-targeted dispatch', async () => {
      const insertValues = mockDevice({
        ...strandedDevice,
        agentVersion: '0.104.0', // main agent predates the check
        watchdogVersion: '0.105.1', // but the downloading watchdog does not
      });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/edition/i);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('allows a watchdog older than the check band even when the main agent is inside it', async () => {
      // The watchdog is the downloader; a pre-0.105.0 watchdog has no edition
      // check and applies the artifact fine, whatever the wedged main agent is.
      const insertValues = mockDevice({
        ...strandedDevice,
        agentVersion: '0.105.1',
        watchdogVersion: '0.104.0',
      });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('completed');
      expect(insertValues).toHaveBeenCalled();
    });

    // The main agent has no handler for update_agent/update_watchdog: an
    // agent-targeted row is sent to the agent WebSocket and never picked up,
    // so it is a dead command, not merely an ungated one.
    it('refuses an agent-targeted agent-binary update outright', async () => {
      const insertValues = mockDevice({
        ...strandedDevice,
        agentEdition: 'hosted',
        agentVersion: '0.108.0',
        watchdogVersion: '0.108.0',
      });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.109.0' },
        { userId: 'user-1' }, // default targetRole: 'agent'
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/targetRole 'watchdog'/);
      expect(insertValues).not.toHaveBeenCalled();
    });

    // A hosted build hard-refuses a self-host artifact by design (that
    // direction would strip the host-policy allowlist), so a self-host server
    // must not push one at a hosted-edition agent either.
    it('refuses pushing a self-host artifact at a hosted-edition build', async () => {
      process.env.BINARY_EDITION = 'self-host';
      const insertValues = mockDevice({ ...strandedDevice, agentEdition: 'hosted', agentVersion: '0.108.0', watchdogVersion: '0.108.0' });

      const result = await executeCommand(
        'dev-stranded',
        'update_agent',
        { version: '0.108.0' },
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/edition/i);
      expect(insertValues).not.toHaveBeenCalled();
    });

    // The gate is scoped to agent-binary update types only. A watchdog RESTART
    // downloads nothing, so an edition-incompatible build must still be able
    // to receive it — that is the recovery path for the very devices the gate
    // withholds updates from.
    it('does not gate non-update commands (restart_agent still dispatches)', async () => {
      const insertValues = mockDevice(strandedDevice);

      const result = await executeCommand(
        'dev-stranded',
        'restart_agent',
        {},
        { userId: 'user-1', targetRole: 'watchdog' },
      );

      expect(result.status).toBe('completed');
      expect(insertValues).toHaveBeenCalled();
    });

    // queueCommand is the SIBLING device_commands insert site. It has no
    // device row (BullMQ workers call it with no DB context), so it cannot
    // evaluate the gate — it must refuse these types outright rather than
    // become an ungated back door.
    it('queueCommand refuses agent-binary update types outright', async () => {
      await expect(queueCommand('dev-stranded', 'update_agent', { version: '0.108.0' }))
        .rejects.toThrow(/executeCommand/i);
      await expect(queueCommand('dev-stranded', 'update_watchdog', { version: '0.108.0' }))
        .rejects.toThrow(/executeCommand/i);
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe('backup read helper gate on executeCommand', () => {
    function mockDevice(device: Record<string, unknown>) {
      let pollCall = 0;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => {
              pollCall += 1;
              if (pollCall === 1) return Promise.resolve([device]);
              return Promise.resolve([{ id: 'cmd-v', status: 'completed', result: { status: 'completed' } }]);
            }),
          }),
        }),
      }) as any);
      const insertValues = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'cmd-v', type: 'mssql_verify' }]),
        execute: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);
      return insertValues;
    }

    const device = {
      id: 'dev-sql',
      status: 'online',
      agentId: null,
      orgId: 'org-1',
      hostname: 'sql-01',
      watchdogLastSeen: null,
      agentEdition: null,
      agentVersion: '0.118.0',
      watchdogVersion: null,
    };
    const verifyPayload = { snapshotId: 'snap-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: 'org-1' } };

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('refuses a storage-destination read to a helper below the brokered read protocol, writing no row', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 0 });
      const result = await executeCommand('dev-sql', 'mssql_verify', verifyPayload, { userId: 'user-1' });
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/^Update the Breeze agent on this device/);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('lets the same read through to a helper that supports the protocol', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1 });
      await executeCommand('dev-sql', 'mssql_verify', verifyPayload, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'mssql_verify' }));
    });

    const backupPayload = { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: 'org-1' } };

    it('refuses a backup to S3 storage to a helper below the brokered write protocol, writing no row', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 0 });
      const result = await executeCommand('dev-sql', 'mssql_backup', backupPayload, { userId: 'user-1' });
      expect(result.status).toBe('failed');
      expect(result.error).toBe(
        'Update the Breeze agent on this device, then try again. Backups now require secure storage access, '
          + 'and the backup component on this device has not reported support for it.',
      );
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('lets a backup to S3 storage through to a helper that reports brokered writes', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 1 });
      await executeCommand('dev-sql', 'mssql_backup', backupPayload, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'mssql_backup' }));
    });

    it('refuses a Hyper-V backup with a staging location to a protocol-1 helper, writing no row (#13128)', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 1 });
      const result = await executeCommand('dev-sql', 'hyperv_backup', { ...backupPayload, vmName: 'vm', stagingDir: 'D:\\S' }, { userId: 'user-1' });
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/This device's backup policy sets a Hyper-V staging location/);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('refuses a checkpoint-method Hyper-V backup to a helper reporting capability 0, writing no row (#13125 W05a)', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 2, backupHypervCheckpointProtocolVersion: 0 });
      const result = await executeCommand('dev-sql', 'hyperv_backup', { ...backupPayload, vmName: 'vm', backupMethod: 'checkpoint' }, { userId: 'user-1' });
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/This Hyper-V backup uses the checkpoint method/);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('refuses a restore of a hyperv_checkpoint snapshot to a helper reporting capability 0, writing no row (#13125 W05a)', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 2, backupIntegrityProtocolVersion: 2, backupHypervCheckpointProtocolVersion: 0 });
      const result = await executeCommand('dev-sql', 'hyperv_restore', { snapshotId: 'snap-1', vmName: 'vm', backupKind: 'hyperv_checkpoint' }, { userId: 'user-1' });
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/This Hyper-V backup uses the checkpoint method/);
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('lets an export Hyper-V backup through to a helper reporting checkpoint capability 0 (#13125 W05a)', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 2, backupHypervCheckpointProtocolVersion: 0 });
      await executeCommand('dev-sql', 'hyperv_backup', { ...backupPayload, vmName: 'vm' }, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'hyperv_backup' }));
    });

    it('lets a Hyper-V backup with a staging location through to a protocol-2 helper (#13128)', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupWriteProtocolVersion: 2 });
      await executeCommand('dev-sql', 'hyperv_backup', { ...backupPayload, vmName: 'vm', stagingDir: 'D:\\S' }, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'hyperv_backup' }));
    });

    it('lets a backup through for a device that has not reported its helper yet (delivery waits for the report)', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: null, backupWriteProtocolVersion: null });
      await executeCommand('dev-sql', 'hyperv_backup', backupPayload, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'hyperv_backup' }));
    });

    it('refuses a privileged restore to a helper below integrity protocol 2, writing no row', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 1 });
      const result = await executeCommand('dev-sql', 'mssql_restore', verifyPayload, { userId: 'user-1' });
      expect(result.status).toBe('failed');
      expect(result.error).toBe(
        'Update the Breeze agent on this device, then try again. Restoring backups now requires integrity checks '
          + "this device's backup component does not support yet.",
      );
      expect(insertValues).not.toHaveBeenCalled();
    });

    it('lets a privileged restore through to a helper that checks attestations', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 2 });
      await executeCommand('dev-sql', 'mssql_restore', verifyPayload, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'mssql_restore' }));
    });

    it('lets a backup to a local destination through to any helper', async () => {
      const insertValues = mockDevice({ ...device, backupReadProtocolVersion: 0, backupWriteProtocolVersion: 0 });
      await executeCommand('dev-sql', 'mssql_backup', { ...backupPayload, provider: 'local' }, { userId: 'user-1', timeoutMs: 10 });
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ type: 'mssql_backup' }));
    });
  });

  describe('queueCommandForExecution expectedOrgId guard', () => {
    function mockDeviceLookup(device: unknown) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(device ? [device] : []),
          }),
        }),
      } as any);
    }

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('refuses a device whose orgId differs from expectedOrgId', async () => {
      mockDeviceLookup({ id: 'dev-foreign', status: 'online', orgId: 'org-evil' });

      const result = await queueCommandForExecution(
        'dev-foreign',
        CommandTypes.BACKUP_RESTORE,
        {},
        { expectedOrgId: 'org-victim' },
      );

      // Matches the adjacent "Device not found" contract — no info leak.
      expect(result.error).toBe('Device not found');
      expect(result.refusal).toBe('device_not_found');
      // Must not have proceeded to queue the command.
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('passes the org gate when device.orgId matches expectedOrgId', async () => {
      // offline so it short-circuits AFTER the org check passes, proving the
      // org gate did not reject a same-org device.
      mockDeviceLookup({ id: 'dev-mine', status: 'offline', orgId: 'org-victim' });

      const result = await queueCommandForExecution(
        'dev-mine',
        CommandTypes.BACKUP_RESTORE,
        {},
        { expectedOrgId: 'org-victim' },
      );

      expect(result.error).toBe('Device is offline, cannot execute command');
      expect(result.refusal).toBe('device_offline');
    });

    it('is unaffected when expectedOrgId is omitted (existing callers)', async () => {
      // Foreign org, but no expectedOrgId passed: gate is inert, falls through
      // to the normal status check.
      mockDeviceLookup({ id: 'dev-any', status: 'offline', orgId: 'org-whatever' });

      const result = await queueCommandForExecution('dev-any', CommandTypes.BACKUP_RESTORE, {});

      expect(result.error).toBe('Device is offline, cannot execute command');
    });
  });
});

// ---------------------------------------------------------------------------
// created_by FK guard (#3978)
// ---------------------------------------------------------------------------
// device_commands.created_by carries a FK to users(id). queueCommand used to
// stamp the caller's id verbatim, so an `ai_agent` principal (auth.user.id is
// an ai_agents id) or a helper session (auth.user.id IS the device id) blew up
// with SQLSTATE 23503 — after a human had already approved the intent.
//
// The 23503 itself is proved against real Postgres in
// src/__tests__/integration/commandQueueCreatedBy.integration.test.ts; a mocked
// suite has no FK to violate. These tests instead pin the resolution CONTRACT
// in the fast unit job: what lands in the insert, that the probe predicate is
// real, and that the probe escapes the caller's DB context.
describe('created_by FK guard (#3978)', () => {
  const DEVICE_ID = '44444444-4444-4444-8444-444444444444';
  const HUMAN_ID = '55555555-5555-4555-8555-555555555555';
  const AGENT_ID = '66666666-6666-4666-8666-666666666666';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Capture the object actually handed to `.values()` so assertions read the
   * real insert payload rather than a hand-shaped fixture the driver would
   * never produce.
   */
  function captureCommandInsert(): Record<string, unknown>[] {
    const captured: Record<string, unknown>[] = [];
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn((values: Record<string, unknown>) => {
        captured.push(values);
        return { returning: vi.fn().mockResolvedValue([{ id: 'cmd-guard', ...values }]) };
      }),
    } as any);
    return captured;
  }

  /** The single captured insert payload, or a hard failure if none was made. */
  function onlyInsert(captured: Record<string, unknown>[]): Record<string, unknown> {
    expect(captured).toHaveLength(1);
    const values = captured[0];
    if (!values) {
      throw new Error('queueCommand made no insert');
    }
    return values;
  }

  /**
   * Stand in for the `users` existence probe. Resolves a row only for ids in
   * `existingUserIds`, decided by COMPILING the real `.where()` argument and
   * reading its bound params — so a helper that probed a constant, or dropped
   * the predicate, cannot pass.
   */
  function mockUsersProbe(existingUserIds: string[]): { wheres: unknown[] } {
    const wheres: unknown[] = [];
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn((condition: unknown) => {
          wheres.push(condition);
          const { params } = new PgDialect().sqlToQuery(condition as never);
          const probedId = params.find((p): p is string => typeof p === 'string');
          return {
            limit: vi.fn().mockResolvedValue(
              probedId && existingUserIds.includes(probedId) ? [{ id: probedId }] : [],
            ),
          };
        }),
      }),
    })) as any);
    return { wheres };
  }

  // #15416: the script dispatch core holds locks on the device by now.
  describe('preread facts', () => {
    const preread = { tenantAccepts: true, orgId: 'org-1', createdBy: HUMAN_ID };

    it('stamps the resolved id and reads neither tenant, users nor trust on another connection', async () => {
      // No users row: a probe made here would degrade the id to NULL.
      mockUsersProbe([]);
      const inserted = captureCommandInsert();
      tenantReadErrorByDevice.set(DEVICE_ID, new Error('must not be read'));
      await queueCommand(DEVICE_ID, 'script', {}, HUMAN_ID, { preread });
      tenantReadErrorByDevice.delete(DEVICE_ID);
      expect(onlyInsert(inserted).createdBy).toBe(HUMAN_ID);
      expect(partnerTrustCommandMocks.assertDeviceExecuteAllowed).not.toHaveBeenCalled();
      expect(partnerTrustCommandMocks.assertDeviceExecuteAllowedOnHeldTransaction)
        .toHaveBeenCalledWith({ id: DEVICE_ID, orgId: 'org-1' }, 'script', HUMAN_ID);
    });

    it('still refuses a tenant that is not active', async () => {
      const inserted = captureCommandInsert();
      await expect(queueCommand(DEVICE_ID, 'script', {}, HUMAN_ID, { preread: { ...preread, tenantAccepts: false } }))
        .rejects.toMatchObject({ name: 'TenantInactiveCommandRefusedError' });
      expect(inserted).toHaveLength(0);
    });

    it('still refuses on partner trust, before the insert', async () => {
      const inserted = captureCommandInsert();
      partnerTrustCommandMocks.assertDeviceExecuteAllowedOnHeldTransaction.mockRejectedValueOnce(new Error('trust denied'));
      await expect(queueCommand(DEVICE_ID, 'script', {}, HUMAN_ID, { preread })).rejects.toThrow('trust denied');
      expect(inserted).toHaveLength(0);
    });
  });

  it('stamps created_by NULL for an ai_agent id that is not a users row', async () => {
    mockUsersProbe([]); // no matching users row — the agent case
    const inserted = captureCommandInsert();

    await queueCommand(DEVICE_ID, CommandTypes.LIST_PROCESSES, {}, AGENT_ID);

    const values = onlyInsert(inserted);
    expect(values.createdBy).toBeNull();
    // Never the raw agent id — that is the value that violated the FK.
    expect(values.createdBy).not.toBe(AGENT_ID);
  });

  it('probes users for the caller id itself, as a real bound predicate', async () => {
    const probe = mockUsersProbe([HUMAN_ID]);
    captureCommandInsert();

    await queueCommand(DEVICE_ID, CommandTypes.LIST_PROCESSES, {}, HUMAN_ID);

    expect(probe.wheres).toHaveLength(1);
    const { sql: sqlText, params } = new PgDialect().sqlToQuery(probe.wheres[0] as never);
    // Real column identifier + the caller id as a bound param: proves the probe
    // asks "is THIS id a users row", not something incidental.
    expect(sqlText).toContain('"users"."id"');
    expect(params).toContain(HUMAN_ID);
  });

  it('preserves a real human id — attribution must survive the guard', async () => {
    mockUsersProbe([HUMAN_ID]);
    const inserted = captureCommandInsert();

    await queueCommand(DEVICE_ID, CommandTypes.LIST_PROCESSES, {}, HUMAN_ID);

    expect(onlyInsert(inserted).createdBy).toBe(HUMAN_ID);
  });

  it('#5137: stores the requester\'s subject for a real user, and only when the caller names a permission', async () => {
    mockUsersProbe([HUMAN_ID]);
    const inserted = captureCommandInsert();
    await queueCommand(DEVICE_ID, CommandTypes.ROLLBACK_PATCHES, {}, HUMAN_ID, {
      requester: { permission: { resource: 'devices', action: 'execute' }, scope: 'partner' },
    });
    expect(onlyInsert(inserted).authorizationSubject).toEqual({
      v: 1, kind: 'user', userId: HUMAN_ID, permission: { resource: 'devices', action: 'execute' }, scope: 'partner',
    });
  });

  it.each([
    ['no permission named', HUMAN_ID, {}],
    ['a requester that is not a users row', AGENT_ID, { requester: { permission: { resource: 'devices', action: 'execute' } } }],
  ])('#5137: %s leaves the subject out', async (_label, userId, options) => {
    mockUsersProbe([HUMAN_ID]);
    const inserted = captureCommandInsert();
    await queueCommand(DEVICE_ID, CommandTypes.ROLLBACK_PATCHES, {}, userId, options);
    expect(onlyInsert(inserted)).not.toHaveProperty('authorizationSubject');
  });

  it('short-circuits a helper session (userId === deviceId) without probing', async () => {
    const probe = mockUsersProbe([]);
    const inserted = captureCommandInsert();

    await queueCommand(DEVICE_ID, CommandTypes.LIST_PROCESSES, {}, DEVICE_ID);

    expect(onlyInsert(inserted).createdBy).toBeNull();
    // The device id can never be a users row, so the DB round-trip is skipped.
    expect(probe.wheres).toHaveLength(0);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('short-circuits an absent userId without probing', async () => {
    const probe = mockUsersProbe([]);
    const inserted = captureCommandInsert();

    await queueCommand(DEVICE_ID, CommandTypes.LIST_PROCESSES, {});

    expect(onlyInsert(inserted).createdBy).toBeNull();
    expect(probe.wheres).toHaveLength(0);
  });

  it('runs the probe OUTSIDE the caller DB context, in a system context', async () => {
    // The load-bearing part of the fix. `users` is RLS-protected and
    // withSystemDbAccessContext is a no-op when a caller context is already
    // open, so the probe must first exit that context via runOutsideDbContext.
    // Without this, an org-scoped worker dispatch would read zero rows and
    // degrade a REAL human to created_by NULL.
    const dbModule = await import('../db');
    const order: string[] = [];
    vi.mocked(dbModule.runOutsideDbContext).mockImplementationOnce(async (fn: () => unknown) => {
      order.push('enter-outside');
      const result = await fn();
      order.push('exit-outside');
      return result;
    });
    vi.mocked(dbModule.withSystemDbAccessContext).mockImplementationOnce(async (fn: () => unknown) => {
      order.push('enter-system');
      const result = await fn();
      order.push('exit-system');
      return result;
    });
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockImplementation(() => {
            order.push('users-probe');
            return Promise.resolve([{ id: HUMAN_ID }]);
          }),
        }),
      }),
    })) as any);

    await expect(resolveCommandCreatedBy(DEVICE_ID, HUMAN_ID)).resolves.toBe(HUMAN_ID);

    // Nesting matters: outside must open before system, and the read must land
    // between them.
    expect(order).toEqual([
      'enter-outside',
      'enter-system',
      'users-probe',
      'exit-system',
      'exit-outside',
    ]);
  });
});

// ============================================================================
// #5022 W01 — the aiOrigin conduit.
//
// `queueCommand` is one of the five insert chokepoints. The origin arrives on
// the options bag (no chokepoint receives an AuthContext) and must be stamped
// onto the device_commands row verbatim, with all three columns explicitly
// NULL when no origin was supplied. Asserted against the VALUES object the
// insert actually received — never with a deep-search matcher over the mock.
// ============================================================================
describe('aiOrigin conduit (#5022 W01)', () => {
  async function captureQueueCommandInsert(
    run: () => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-ai' }]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as never);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'user-1' }]),
        }),
      }),
    } as never);

    await run();

    expect(insertValues).toHaveBeenCalledTimes(1);
    return insertValues.mock.calls[0]![0] as Record<string, unknown>;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockResolvedValue(undefined);
  });

  it('queueCommand stamps the three AI columns from options.aiOrigin', async () => {
    const values = await captureQueueCommandInsert(() =>
      queueCommand('dev-1', 'list_processes', {}, 'user-1', {
        aiOrigin: { kind: 'ai_assistant', sessionId: 'sess-1' },
      }),
    );

    expect(values).toMatchObject({
      aiInitiatorKind: 'ai_assistant',
      aiSessionId: 'sess-1',
      aiAgentRunId: null,
    });
  });

  it('leaves all three NULL when no origin is supplied', async () => {
    const values = await captureQueueCommandInsert(() =>
      queueCommand('dev-1', 'list_processes', {}, 'user-1'),
    );

    expect(values).toMatchObject({
      aiInitiatorKind: null,
      aiSessionId: null,
      aiAgentRunId: null,
    });
  });
});

// ============================================================================
// #5022 W01 Task 10 — the silent agent-actor drop.
//
// `device_commands.created_by` is a real FK to `users` and an `ai_agents.id` is
// not a users row, so degrading to NULL is CORRECT. What was wrong is that the
// drop was silent and nothing else on the row recorded that an agent acted, so
// agent-issued device work had no actor at all. The row now carries
// ai_initiator_kind / ai_agent_run_id, and the degrade is logged once.
// ============================================================================
describe('agent principals are attributed, not silently dropped (#5022 W01)', () => {
  const AI_AGENT_ID = 'agent-synthetic-1';

  async function captureDegradedInsert(): Promise<Record<string, unknown>> {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-agent' }]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as never);
    // users probe misses: the id is an ai_agents id, not a user.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as never);

    await queueCommand('dev-1', 'list_processes', {}, AI_AGENT_ID, {
      aiOrigin: { kind: 'ai_agent', agentRunId: 'run-1' },
    });

    return insertValues.mock.calls[0]![0] as Record<string, unknown>;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockResolvedValue(undefined);
  });

  it('degrades created_by to NULL but leaves the row attributed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const values = await captureDegradedInsert();
    warn.mockRestore();

    expect(values.createdBy).toBeNull(); // FK reality: not a users row
    expect(values.aiInitiatorKind).toBe('ai_agent'); // …but NOT anonymous
    expect(values.aiAgentRunId).toBe('run-1');
  });

  it('logs the degrade exactly once instead of dropping it silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await captureDegradedInsert();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]!.map(String).join(' ')).toContain('created_by');
    warn.mockRestore();
  });

  it('does not warn when the actor IS a users row', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-user' }]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as never);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'user-1' }]) }),
      }),
    } as never);

    await queueCommand('dev-1', 'list_processes', {}, 'user-1');

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // Review fix (#5789): the degrade warn now branches on `hasAiOrigin` — an
  // expected ai_agent/synthetic-principal degrade stays console-only, but an
  // ANOMALOUS degrade (a plain user id that just doesn't resolve — a stale or
  // deleted user) also reports to Sentry so it gets triaged instead of only
  // logged.
  it('does NOT captureException for the expected ai_agent degrade', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await captureDegradedInsert();
    warn.mockRestore();

    expect(captureException).not.toHaveBeenCalled();
  });

  it('DOES captureException for an anomalous degrade with no aiOrigin (stale/deleted user id)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-stale' }]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as never);
    // users probe misses, and this call carries no aiOrigin at all — a plain
    // user id that no longer resolves, not the expected agent case.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as never);

    await queueCommand('dev-1', 'list_processes', {}, 'stale-user-1');
    warn.mockRestore();

    expect(captureException).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// #5022 W01 Task 11 — ai.command.executed.
//
// AUDITED_COMMANDS answers "is this command type interesting in general". The
// device page asks a different question: "what touched this machine". So an
// AI-initiated dispatch is audited regardless of type. Best effort, like every
// other audit caller here: a lost row must never fail a dispatch that already
// succeeded.
// ============================================================================
describe('ai.command.executed (#5022 W01)', () => {
  function mockQueueCommandDb(deviceRow: Record<string, unknown> | null = { orgId: 'org-1', hostname: 'host-a' }) {
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-ai' }]) }),
    } as never);
    vi.mocked(db.select)
      // users probe
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'user-1' }]) }),
        }),
      } as never)
      // devices lookup inside the audit block
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(deviceRow ? [deviceRow] : []),
          }),
        }),
      } as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockResolvedValue(undefined);
  });

  it('writes ai.command.executed for an AI-dispatched command that is NOT in AUDITED_COMMANDS', async () => {
    mockQueueCommandDb();

    await queueCommand('dev-1', 'get_processes', {}, 'user-1', {
      aiOrigin: { kind: 'ai_assistant', sessionId: 'sess-1' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ai.command.executed',
        initiatedBy: 'ai',
        actorType: 'user',
        actorId: 'user-1',
        resourceType: 'device',
        resourceId: 'dev-1',
        resourceName: 'host-a',
        result: 'dispatched',
        details: expect.objectContaining({
          deviceId: 'dev-1',
          commandId: 'cmd-ai',
          commandType: 'get_processes',
          aiInitiatorKind: 'ai_assistant',
          aiSessionId: 'sess-1',
          aiAgentRunId: null,
        }),
      }),
    );
  });

  it('uses the agent principal when the origin is an autonomous run', async () => {
    mockQueueCommandDb();

    await queueCommand('dev-1', 'get_processes', {}, 'agent-7', {
      aiOrigin: { kind: 'ai_agent', agentRunId: 'run-1' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({ actorType: 'ai_agent', actorId: 'agent-7' }),
    );
  });

  // Tool catalog W04 (#5219), Decision 16: a flow-origin command is audited as
  // system automation carrying its run — never as the flow's synthetic user id
  // with actorType 'user', and never as an AI decision.
  it('audits a flow origin as system automation with its run id', async () => {
    mockQueueCommandDb();

    await queueCommand('dev-1', 'get_processes', {}, 'flow-1', {
      aiOrigin: { kind: 'flow', flowRunId: 'flow-run-1' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ai.command.executed',
        actorType: 'system',
        actorId: '00000000-0000-0000-0000-000000000000',
        initiatedBy: 'automation',
        details: expect.objectContaining({ aiInitiatorKind: 'flow', flowRunId: 'flow-run-1' }),
      }),
    );
  });

  it('writes no ai.command.executed row when there is no AI origin', async () => {
    mockQueueCommandDb();

    await queueCommand('dev-1', 'get_processes', {}, 'user-1');
    await new Promise((resolve) => setImmediate(resolve));

    const actions = vi.mocked(createAuditLogAsync).mock.calls.map((c) => c[0]!.action);
    expect(actions).not.toContain('ai.command.executed');
  });

  it('writes no ai.command.executed row when the caller suppresses it', async () => {
    mockQueueCommandDb();

    await queueCommand('dev-1', 'get_processes', {}, 'user-1', {
      aiOrigin: { kind: 'ai_assistant', sessionId: 'sess-1' },
      suppressAiCommandAudit: true,
    });
    await new Promise((resolve) => setImmediate(resolve));

    const actions = vi.mocked(createAuditLogAsync).mock.calls.map((c) => c[0]!.action);
    expect(actions).not.toContain('ai.command.executed');
  });

  it('does not fail the dispatch when the audit write rejects', async () => {
    mockQueueCommandDb();
    vi.mocked(createAuditLogAsync).mockRejectedValueOnce(new Error('audit down'));

    await expect(
      queueCommand('dev-1', 'get_processes', {}, 'user-1', {
        aiOrigin: { kind: 'ai_agent', agentRunId: 'run-1' },
      }),
    ).resolves.toBeDefined();
  });
});

// The SECOND emission site: `dispatchPreparedCommand` (reached via
// `executeCommand`) has its own copy, because it already holds the device row
// from its precheck and must not repeat the lookup. A test on `queueCommand`
// alone would leave that copy unguarded.
describe('ai.command.executed — the executeCommand path (#5022 W01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockResolvedValue(undefined);
  });

  function mockExecuteCommandDb() {
    const device = { id: 'dev-2', status: 'online', orgId: 'org-1', hostname: 'host-a', agentId: null };
    const completed = { id: 'cmd-ai-exec', status: 'completed', result: { status: 'completed' } };

    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([device]) }),
        }),
      } as never)
      // users probe
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'user-1' }]) }),
        }),
      } as never)
      .mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([completed]) }),
        }),
      } as never);

    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-ai-exec' }]) }),
    } as never);
  }

  it('writes the row for an AI-dispatched command, using the device already loaded by the precheck', async () => {
    mockExecuteCommandDb();

    await executeCommand('dev-2', 'list_services', {}, {
      userId: 'user-1',
      aiOrigin: { kind: 'ai_agent', agentRunId: 'run-1' },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(createAuditLogAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ai.command.executed',
        initiatedBy: 'ai',
        actorType: 'ai_agent',
        resourceType: 'device',
        resourceId: 'dev-2',
        resourceName: 'host-a',
        result: 'dispatched',
        details: expect.objectContaining({
          deviceId: 'dev-2',
          commandType: 'list_services',
          aiInitiatorKind: 'ai_agent',
          aiAgentRunId: 'run-1',
          aiSessionId: null,
        }),
      }),
    );
  });

  it('writes nothing when the dispatch carries no AI origin', async () => {
    mockExecuteCommandDb();

    await executeCommand('dev-2', 'list_services', {}, { userId: 'user-1' });
    await new Promise((resolve) => setImmediate(resolve));

    const actions = vi.mocked(createAuditLogAsync).mock.calls.map((c) => c[0]!.action);
    expect(actions).not.toContain('ai.command.executed');
  });
});

// #9234 step 1 — the device-page "Restart agent" button. Same precheck and the
// same row as executeCommand(..., { targetRole: 'watchdog' }), but it returns as
// soon as the row exists: the watchdog polls every ~30s, so a request that
// waited (and, on timeout, marked the row failed) would cancel restarts the
// watchdog had not yet had a chance to claim.
describe('enqueueWatchdogCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    tenantStateByDevice.clear();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockResolvedValue(undefined);
  });

  function mockDevice(device: Record<string, unknown>) {
    const limit = vi.fn().mockResolvedValue([device]);
    vi.mocked(db.select).mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit }),
      }),
    }) as any);
    return limit;
  }

  const silentDevice = {
    id: 'dev-silent',
    status: 'offline',
    agentId: 'agent-silent',
    orgId: 'org-1',
    hostname: 'host-silent',
    watchdogLastSeen: new Date(),
  };

  it('writes a watchdog-targeted row and returns without waiting for a result', async () => {
    const deviceLookup = mockDevice(silentDevice);
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'cmd-w', type: 'restart_agent', status: 'pending' }]),
      execute: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);
    vi.mocked(isAgentConnected).mockReturnValue(true);

    const result = await enqueueWatchdogCommand('dev-silent', 'restart_agent', {
      userId: 'user-1',
      expectedOrgId: 'org-1',
    });

    expect(result).toEqual({ status: 'queued', commandId: 'cmd-w' });
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'dev-silent',
        type: 'restart_agent',
        payload: {},
        status: 'pending',
        targetRole: 'watchdog',
      }),
    );
    // Same delivery clock as executeCommand's reject rows (no deliver_by).
    expect(insertValues.mock.calls[0]![0]).toMatchObject({ deliverBy: null });
    // No WS push, and no poll. Had it polled, every read returns the device
    // row (no terminal status), so the call would spin until its 30s timeout
    // (past this test's) and then write the timeout marker below.
    expect(claimPendingCommandForDelivery).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(deviceLookup).toHaveBeenCalled();
    // Never marks the row failed on a timeout it did not wait for.
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses before inserting when the watchdog is not reporting', async () => {
    mockDevice({ ...silentDevice, watchdogLastSeen: new Date(Date.now() - 60 * 60 * 1000) });
    const insertValues = vi.fn();
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await enqueueWatchdogCommand('dev-silent', 'start_agent', { userId: 'user-1' });

    expect(result).toMatchObject({ status: 'failed', reason: 'refused' });
    expect(result.status === 'failed' && result.error).toMatch(/watchdog is not reporting/i);
    expect(insertValues).not.toHaveBeenCalled();
  });

  it('refuses a device parked in a holding org', async () => {
    mockDevice(silentDevice);
    parkedDeviceIds.add('dev-silent');
    const insertValues = vi.fn();
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await enqueueWatchdogCommand('dev-silent', 'restart_agent', { userId: 'user-1' });

    expect(result).toMatchObject({ status: 'failed', reason: 'refused' });
    expect(insertValues).not.toHaveBeenCalled();
  });

  it('names a tenant that is not active as its own reason, and keeps parked and watchdog refusals as refused', async () => {
    mockDevice(silentDevice);
    tenantStateByDevice.set('dev-silent', null);
    const insertValues = vi.fn();
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await enqueueWatchdogCommand('dev-silent', 'restart_agent', { userId: 'user-1' });

    expect(result).toMatchObject({ status: 'failed', reason: 'tenant_inactive', error: expect.stringContaining('not active') });
    expect(insertValues).not.toHaveBeenCalled();
  });

  it('reports insert_failed when the INSERT returns no row', async () => {
    mockDevice(silentDevice);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
    } as any);

    const result = await enqueueWatchdogCommand('dev-silent', 'restart_agent', { userId: 'user-1' });

    expect(result).toEqual({ status: 'failed', reason: 'insert_failed', error: 'Failed to create command' });
  });

  it('refuses a device that left the deciding organization', async () => {
    mockDevice({ ...silentDevice, orgId: 'org-other' });
    const insertValues = vi.fn();
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await enqueueWatchdogCommand('dev-silent', 'restart_agent', {
      userId: 'user-1',
      expectedOrgId: 'org-1',
    });

    expect(result).toEqual({ status: 'failed', reason: 'not_found', error: 'Device not found' });
    expect(insertValues).not.toHaveBeenCalled();
  });

  it('carries a partner-trust denial back to the caller', async () => {
    mockDevice(silentDevice);
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockRejectedValue(
      new TrustDeniedError('TRUST_PROBATION', 'probation_default_deny', 'dev-silent', 'start_agent'),
    );
    const insertValues = vi.fn();
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const result = await enqueueWatchdogCommand('dev-silent', 'start_agent', { userId: 'user-1' });

    expect(result).toMatchObject({
      status: 'failed',
      reason: 'trust_denied',
      error: 'TRUST_PROBATION',
      trust: { capability: 'device_execute' },
    });
    expect(insertValues).not.toHaveBeenCalled();
  });
});

// #12956 W02 review: a parked row (commandResultProcessingFailure.ts) keeps the
// agent's own answer as `agentStatus`; it is an agent answer, not a server outcome.
describe('terminalCommandProvenance — a row parked after its result could not be recorded', () => {
  const parked = (agentStatus: unknown, extra: Record<string, unknown> = {}) => ({
    status: 'failed',
    result: {
      status: 'result_processing_failed',
      agentStatus,
      processingFailedAt: '2026-12-01T10:00:00.000Z',
      processingError: 'The agent reported a result, but the server could not record it. Run the command again.',
      exitCode: 1,
      stderr: 'access denied',
      error: 'access denied',
      ...extra,
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    parkedDeviceIds.clear();
    tenantStateByDevice.clear();
    partnerTrustCommandMocks.assertDeviceExecuteAllowed.mockResolvedValue(undefined);
    vi.mocked(db.select).mockReset();
  });

  it('a parked agent `failed` answer is agent_result', () => {
    expect(terminalCommandProvenance(parked('failed'))).toBe('agent_result');
  });

  it('a parked agent `completed` answer is agent_result', () => {
    expect(terminalCommandProvenance(parked('completed'))).toBe('agent_result');
  });

  it('a parked row with no valid agent status is server_outcome', () => {
    expect(terminalCommandProvenance(parked(null))).toBe('server_outcome');
    expect(terminalCommandProvenance(parked('timeout'))).toBe('server_outcome');
    expect(terminalCommandProvenance(parked(undefined))).toBe('server_outcome');
  });

  it('a parked row with another server marker, or without its stamp, is server_outcome', () => {
    expect(terminalCommandProvenance(parked('failed', { timedOutBy: 'wait_deadline' }))).toBe('server_outcome');
    expect(terminalCommandProvenance(parked('failed', { processingFailedAt: undefined }))).toBe('server_outcome');
    expect(terminalCommandProvenance({ ...parked('failed'), status: 'completed' })).toBe('server_outcome');
  });

  it('`agentStatus` on a result that is not parked is server_outcome', () => {
    expect(terminalCommandProvenance({ status: 'failed', result: { status: 'failed', agentStatus: 'failed' } }))
      .toBe('server_outcome');
  });

  it('executeCommand returns the agent\'s own status as agentStatus (status unchanged) and agent_result for a parked row', async () => {
    for (const agentStatus of ['failed', 'completed'] as const) {
      const row = { id: `cmd-parked-${agentStatus}`, ...parked(agentStatus) };
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dev-p', status: 'online' }]) }),
          }),
        } as any)
        .mockReturnValue({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([row]) }) }),
        } as any);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: row.id }]) }),
      } as any);

      const result = await executeCommand('dev-p', 'list_services');

      expect({ status: result.status, agentStatus: result.agentStatus, provenance: result.provenance, commandId: result.commandId })
        .toEqual({ status: row.result.status, agentStatus, provenance: 'agent_result', commandId: row.id });
    }
  });
});

// #12321 — the BitLocker-suspend key may only ever be added by the server's own
// restart rules. Both insert lanes refuse a caller payload that carries it,
// before any read, so no route or AI tool can write such a row.
describe('#12321 suspendBitLocker fence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queueCommand refuses a payload carrying suspendBitLocker before any read or insert', async () => {
    await expect(queueCommand('d1', 'reboot', { suspendBitLocker: true }, 'u1')).rejects.toBeInstanceOf(
      RestartSuspendKeyRefusedError,
    );
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  // #13202 — the server's decision asks for a suspend through a queueCommand
  // OPTION; the key is put on the payload here, after the fence has checked
  // the caller's own payload, and the row gets the server-only marker.
  function stubInsert() {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'u1' }]) }),
      }),
    } as any);
    const values = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-suspend' }]) });
    vi.mocked(db.insert).mockReturnValue({ values } as any);
    return values;
  }

  it('#13202: the bitlockerSuspend option writes the key as true and the marker', async () => {
    const values = stubInsert();
    await queueCommand('d1', 'schedule_reboot', { delayMinutes: 15 }, 'u1', { bitlockerSuspend: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      payload: { delayMinutes: 15, suspendBitLocker: true },
      bitlockerSuspend: true,
    }));
  });

  it('#13202: without the option the row is unmarked and the payload untouched', async () => {
    const values = stubInsert();
    await queueCommand('d1', 'reboot', { delay: 0 }, 'u1');
    const written = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(written.payload).toEqual({ delay: 0 });
    expect(written.bitlockerSuspend).toBeUndefined();
  });

  it('#13202: the option does not lift the fence on a caller payload carrying the key', async () => {
    await expect(
      queueCommand('d1', 'reboot', { suspendBitLocker: true }, 'u1', { bitlockerSuspend: true }),
    ).rejects.toBeInstanceOf(RestartSuspendKeyRefusedError);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('#13202: the option on a non-restart type is refused before any read or insert', async () => {
    await expect(queueCommand('d1', 'script', {}, 'u1', { bitlockerSuspend: true })).rejects.toThrow(/restart/);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('executeCommand refuses a payload carrying suspendBitLocker with no row written', async () => {
    const result = await executeCommand('d1', 'reboot', { suspendBitLocker: false });
    expect(result).toMatchObject({ status: 'failed', provenance: 'no_row' });
    expect(result.error).toMatch(/suspendBitLocker/);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });
});
