const isolationOwner = vi.hoisted(() => vi.fn(async () => null as unknown));
vi.mock('../../services/networkIsolation/episodeStore', () => ({ findEpisodeByCommand: isolationOwner }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

vi.mock('../../services/stepUpActorAssurance', () => ({ lockActorAssurance: vi.fn(async () => true) }));

const { assertDeviceExecuteAllowedMock } = vi.hoisted(() => ({
  assertDeviceExecuteAllowedMock: vi.fn(async () => undefined),
}));

// #5128 — the bulk route, the single POST /:id/commands route, and
// POST /:id/auto-update all go through this one seam now instead of a raw
// `db.insert`. Default: delivered to an online device. Individual tests
// override with `mockResolvedValueOnce` / `mockImplementationOnce` for
// offline-queue, decommissioned, trust-denial, and insert-failure cases.
const { dispatchDeviceCommandMock } = vi.hoisted(() => ({
  dispatchDeviceCommandMock: vi.fn(
    async ({ deviceId, type }: { deviceId: string; type: string }) => ({
      ok: true,
      command: { id: 'cmd-1', deviceId, type, status: 'pending', createdAt: new Date() },
      delivery: 'delivered',
      deliverBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    }),
  ),
}));

// RMM-QA-176: ENABLE_2FA is a module constant (routes/auth/schemas.ts:10); the
// established way to flip it per test is a getter on a partial module mock
// (precedent: routes/auth/login.test.ts:271-280). T1 asserts it is TRUE by
// default so no later RED can be an "ENABLE_2FA=false" artefact.
const { enable2faState, authState } = vi.hoisted(() => ({
  enable2faState: { value: true },
  authState: {
    principalKind: 'user_session' as string,
    mfa: true as boolean,
    sid: 'sid-1' as string | undefined,
  },
}));

vi.mock('../../routes/auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../routes/auth/schemas')>();
  return {
    ...actual,
    get ENABLE_2FA() {
      return enable2faState.value;
    },
  };
});
vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  runAfterDbContextCommit: vi.fn(),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  }
}));

// Wake-on-LAN brings a long transitive import chain through the API surface
// (commands.ts -> wakeOnLan.ts -> agentWs.ts -> remoteAccessPolicy.ts ->
// configurationPolicy.ts -> the full config-policy schema set; and
// agentWs.ts -> discoveryWorker.ts -> networkBaseline.ts -> the enum surface).
// Stubbing every table by name turns into a moving target — partial-mock via
// importOriginal so the real schema satisfies the transitive imports, while
// the assertions in this file continue to use the in-test mock infrastructure
// that doesn't read these tables at all.
vi.mock('../../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/schema')>();
  return { ...actual };
});

// PARTIAL mock (RMM-QA-176): requireMfa, hasSatisfiedMfa and
// isInteractiveUserSession must be the REAL implementations — the gates this
// suite now proves are exactly those three. Only the transport-ish middlewares
// (authMiddleware) and the two authorization stubs whose behaviour this suite
// drives by header (requireScope / requirePermission) stay mocked.
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: vi.fn((c: any, next: any) => {
      c.set('auth', {
        // `principal` drives isInteractiveUserSession (middleware/auth.ts:64);
        // `token` drives hasSatisfiedMfa (middleware/auth.ts:886). API-key
        // contexts are built with `token: {}` (routes/mcpServer.ts:2246), which
        // is why T9 sets principalKind without touching `mfa`.
        principal: { kind: authState.principalKind, id: 'principal-1' },
        token: { mfa: authState.mfa, sid: authState.sid },
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: 'org-123',
        partnerId: null,
        accessibleOrgIds: ['org-123'],
        canAccessOrg: (orgId: string) => orgId === 'org-123'
      });
      return next();
    }),
    requireScope: vi.fn(() => async (_c: any, next: any) => next()),
    requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
      if (resource === 'devices' && action === 'read' && c.req.header('x-deny-read') === 'true') {
        return c.json({ error: 'Permission denied' }, 403);
      }
      if (resource === 'devices' && action === 'execute' && c.req.header('x-deny-execute') === 'true') {
        return c.json({ error: 'Permission denied' }, 403);
      }
      // Production `requirePermission` ALWAYS populates `permissions`; the
      // canAccessDeviceSite helper fails closed when it is absent (T10), so the
      // mock must mirror that — set an unrestricted context by default, and add
      // a site restriction only when the test asks for one.
      c.set('permissions', {
        permissions: [
          { resource, action },
          ...(c.req.header('x-script-reader') === 'true' ? [{ resource: 'scripts', action: 'read' }] : []),
        ],
        partnerId: null,
        orgId: 'org-123',
        roleId: 'role-123',
        scope: 'organization',
        ...(c.req.header('x-site-restricted') === 'true'
          ? { allowedSiteIds: ['site-allowed'] }
          : {}),
      });
      return next();
    }),
  };
});

vi.mock('./commandOrgScope', async () => {
  const { sql } = await import('drizzle-orm');
  return { deviceCommandsInCurrentOrg: vi.fn(async () => sql`command_org_scope`) };
});

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getPagination: vi.fn(() => ({ page: 1, limit: 50, offset: 0 })),
  getDeviceWithOrgCheck: vi.fn()
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../../services/wakeOnLan', () => ({
  dispatchWake: vi.fn(),
}));

vi.mock('../../services/wakeAvailability', () => ({
  resolveWakeAvailability: vi.fn(async () => new Map()),
  WAKE_LOOKUP_FAILED_AVAILABILITY: {
    show: false, mode: 'unknown', state: 'lookup_failed', testWakeAllowed: false, flaggedTimeouts: false,
  },
}));

vi.mock('../../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: vi.fn(() => '127.0.0.1'),
}));

vi.mock('../../services/partnerTrust.commands', async () => ({
  ...(await vi.importActual<typeof import('../../services/partnerTrust.commands')>('../../services/partnerTrust.commands')),
  assertDeviceExecuteAllowed: assertDeviceExecuteAllowedMock,
 }));

// #5128 — the ONE enqueue seam (services/dispatchDeviceCommand.ts) has its
// own dedicated test file (dispatchDeviceCommand.test.ts) covering the real
// reject/queue/deliver logic; this suite only needs to prove the ROUTE's
// wiring to it, so it's mocked at the seam rather than driven through a raw
// `db.insert`/`db.select` rig (which would also require unmocking the heavy
// transitive chain the real implementation pulls in — agentWs, commandQueue,
// etc.).
vi.mock('../../services/dispatchDeviceCommand', () => ({
  dispatchDeviceCommand: dispatchDeviceCommandMock,
}));

// #5128 — POST /:id/commands/:commandId/cancel calls this to terminalise any
// higher-level record (execution row, automation action) the cancelled
// command owned. Mocked at the seam so the route's wiring (including which
// executor it hands the propagator) is assertable without the real
// script_executions / deployment_results writes.
vi.mock('../../services/commandCancelPropagation', () => ({
  propagateCancelledDeviceCommand: vi.fn(),
  cancelDeviceCommands: vi.fn(),
}));

// #8296 — POST /:id/commands/:commandId/mark-failed terminalises the records
// that own the command through the reaper's own propagation, and resolves any
// automation action riding on it. Mocked at the seam, like cancel above.
vi.mock('../../jobs/staleCommandReaper', () => ({
  propagateTimedOutDeviceCommand: vi.fn(),
}));
vi.mock('../../services/automationActionResults', () => ({
  applyAutomationActionTerminal: vi.fn(),
}));

vi.mock('../../services/mfaStepUpGrant', async (importOriginal) => {
  // Partial: maintenanceResourceDigest stays REAL so the binding assertion in
  // T4 compares against the production canonicalization, not a stub.
  const actual = await importOriginal<typeof import('../../services/mfaStepUpGrant')>();
  return {
    ...actual,
    validateStepUpGrant: vi.fn(async () => true),
    consumeStepUpGrant: vi.fn(async () => true),
  };
});

vi.mock('../../services/authEpochs', () => ({
  getUserEpochs: vi.fn(async () => ({ authEpoch: 1, mfaEpoch: 1 })),
}));

import { commandsRoutes } from './commands';
import { deviceCommandsInCurrentOrg } from './commandOrgScope';
import { db, runAfterDbContextCommit, withDbAccessContext } from '../../db';
import { getDeviceWithOrgCheck } from './helpers';
import { writeRouteAudit } from '../../services/auditEvents';
import { dispatchWake, type WakePrepared, type WakeSuccess } from '../../services/wakeOnLan';
import { resolveWakeAvailability } from '../../services/wakeAvailability';
import { TrustDeniedError } from '../../services/partnerTrust.commands';
import { consumeStepUpGrant, maintenanceResourceDigest, validateStepUpGrant } from '../../services/mfaStepUpGrant';
import { propagateCancelledDeviceCommand, cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { propagateTimedOutDeviceCommand } from '../../jobs/staleCommandReaper';
import { applyAutomationActionTerminal } from '../../services/automationActionResults';
import { MARK_FAILED_MIN_AGE_MS } from './commands';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';

/** The answer of `db.select().from().where().limit()`, with the condition it was asked with. */
function pendingRows(rows: Array<{ id: string }>, seen?: (where: unknown) => void) {
  return { from: () => ({ where: (where: unknown) => { seen?.(where); return { limit: async () => rows }; } }) };
}

describe('device commands routes', () => {
  let app: Hono;

  beforeEach(() => {
    enable2faState.value = true;
    authState.principalKind = 'user_session';
    authState.mfa = true;
    authState.sid = 'sid-1';
    vi.clearAllMocks();
    // RMM-QA-176: vi.clearAllMocks() clears call HISTORY but not queued
    // `...Once` implementations. Several cases in this file now deny BEFORE the
    // device lookup (the interactive/MFA/step-up gates), leaving their
    // `mockResolvedValueOnce` unconsumed — which the NEXT test would then be
    // served, silently inverting its result. Reset the two mocks whose values
    // decide a route's outcome so every case starts from an empty queue.
    vi.mocked(getDeviceWithOrgCheck).mockReset();
    vi.mocked(db.transaction).mockReset();
    // The look for a reboot that is already waiting; no row unless a case says so.
    vi.mocked(db.select).mockReset().mockImplementation(() => pendingRows([]) as never);
    // Same hazard on the two grant mocks: a bulk case that denies BEFORE the
    // consume (the missing-grant and shadowed-route paths) leaves its
    // `mockResolvedValueOnce(false)` queued, and the next test to actually
    // reach the consume is served it. That silently inverted T4 (a 403 where a
    // 200 was expected) during Task 8's first RED run, masking the real
    // finding — reset both and restore the module-factory default explicitly.
    vi.mocked(validateStepUpGrant).mockReset().mockResolvedValue(true);
    vi.mocked(consumeStepUpGrant).mockReset().mockResolvedValue(true);
    // Same hazard on the trust gate: a trust-denial case that is refused
    // earlier (e.g. a payload the schema rejects) leaves its
    // `mockRejectedValueOnce` queued for the next test that reaches the gate.
    assertDeviceExecuteAllowedMock.mockReset().mockResolvedValue(undefined);
    // Same hazard on the #5128 dispatch seam — restore the delivered-by-default
    // implementation explicitly rather than relying on clearAllMocks.
    dispatchDeviceCommandMock.mockReset().mockImplementation(
      async ({ deviceId, type }: { deviceId: string; type: string }) => ({
        ok: true,
        command: { id: 'cmd-1', deviceId, type, status: 'pending', createdAt: new Date() },
        delivery: 'delivered',
        deliverBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      }),
    );
    app = new Hono();
    app.route('/devices', commandsRoutes);
  });

  describe('network isolation route ownership', () => {
    const deviceId = '11111111-1111-4111-8111-111111111111';
    it.each([
      ['single', 'execute_containment'], ['bulk', 'execute_containment'],
      ['single', 'release_containment'], ['bulk', 'release_containment'],
    ])('rejects %s %s before dispatch', async (kind, type) => {
      const response = await app.request(kind === 'bulk' ? '/devices/bulk/commands' : `/devices/${deviceId}/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload: { actionType: 'network_isolation' }, ...(kind === 'bulk' ? { deviceIds: [deviceId] } : {}) }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'use_network_isolation_routes' });
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });
    it('preserves process_kill admission', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'online' } as never);
      const payload = { actionType: 'process_kill', parameters: { pid: 1234 } };
      const response = await app.request(`/devices/${deviceId}/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'execute_containment', payload }),
      });
      expect(response.status).toBe(201);
      expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'execute_containment', payload }));
    });
  });

  describe('time management command admission', () => {
    const deviceId = '11111111-1111-4111-8111-111111111111';
    const cases = [
      ['time_resync', {}],
      ['time_set_timezone', { windowsId: 'Eastern Standard Time' }],
      ['time_apply_policy', {}],
    ] as const;
    const request = (type: string, payload: unknown) =>
      app.request(`/devices/${deviceId}/commands`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token',
        },
        body: JSON.stringify({ type, payload }),
      });
    it.each(cases)(
      'queues %s only through the execute gate and dispatcher',
      async (type, payload) => {
        const command = { id: 'cmd-1', deviceId, type, status: 'pending', createdAt: new Date() };
        const deliver = vi.fn(async () => ({ ok: true as const, command, delivery: 'delivered', deliverBy: new Date() }));
        dispatchDeviceCommandMock.mockImplementationOnce(async () => ({
          ok: true,
          command,
          delivery: 'queued_live',
          deliverBy: new Date(),
          deliver,
        }));
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
          id: deviceId,
          orgId: 'org-123',
          status: 'online',
        } as never);
        expect((await request(type, payload)).status).toBe(201);
        expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(
          deviceId,
          type,
          'user-123',
        );
        expect(dispatchDeviceCommandMock).toHaveBeenCalledWith({
          deviceId,
          type,
          payload,
          userId: 'user-123',
          deferDelivery: true,
        });
        expect(deliver).toHaveBeenCalledOnce();
        const { writeRouteAudit } = await import('../../services/auditEvents');
        expect(writeRouteAudit).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            action: 'device.command.queue',
            resourceType: 'device_command',
          }),
        );
      },
    );
    it.each(['delivered', 'cancelled', 'queued_live', 'indeterminate'] as const)(
      'returns and audits the real %s outcome after the transaction commits',
      async (delivery) => {
        const events: string[] = [];
        const command = { id: 'cmd-1', deviceId, type: 'time_resync', status: 'pending', createdAt: new Date() };
        const deliverBy = new Date();
        const cancelReason = delivery === 'cancelled' ? 'requester_inactive' : undefined;
        const deliver = vi.fn(async () => {
          events.push('deliver');
          return { ok: true as const, command, delivery, deliverBy, ...(cancelReason ? { cancelReason } : {}) };
        });
        vi.mocked(withDbAccessContext).mockImplementationOnce(async (_ctx, fn) => {
          events.push('begin');
          const result = await fn();
          events.push('commit');
          return result;
        });
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'online' } as never);
        dispatchDeviceCommandMock.mockImplementationOnce(async () => {
          events.push('prepare');
          return { ok: true, command, delivery: 'queued_live', deliverBy, deliver };
        });
        vi.mocked(writeRouteAudit).mockImplementationOnce(() => { events.push('audit'); });

        const response = await request('time_resync', {});
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          id: command.id, delivery, deliverBy: deliverBy.toISOString(), ...(cancelReason ? { cancelReason } : {}),
        });
        expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          details: expect.objectContaining({ delivery, ...(cancelReason ? { cancelReason } : {}) }),
        }));
        expect(events).toEqual(['begin', 'prepare', 'commit', 'deliver', 'audit']);
        expect(deliver).toHaveBeenCalledOnce();
      },
    );
    it('does not deliver or audit when the transaction fails to commit', async () => {
      const deliver = vi.fn();
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'online' } as never);
      dispatchDeviceCommandMock.mockImplementationOnce(async () => ({
        ok: true,
        command: { id: 'cmd-1', deviceId, type: 'time_resync', status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      }));
      vi.mocked(withDbAccessContext).mockImplementationOnce(async (_ctx, fn) => {
        await fn();
        throw new Error('commit failed');
      });
      const response = await request('time_resync', {});
      expect(response.status).toBe(500);
      expect(deliver).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
    it.each(cases)(
      'denies a foreign-org device for %s',
      async (type, payload) => {
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(null as never);
        expect((await request(type, payload)).status).toBe(404);
        expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
      },
    );
    it.each(cases)('requires MFA for %s', async (type, payload) => {
      authState.mfa = false;
      expect((await request(type, payload)).status).toBe(403);
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });
    it.each(cases)('propagates a trust denial for %s', async (type, payload) => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: deviceId,
        orgId: 'org-123',
        status: 'online',
      } as never);
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(
        new TrustDeniedError(
          'TRUST_RESTRICTED',
          'Partner access is restricted.',
          deviceId,
          type,
        ),
      );
      expect((await request(type, payload)).status).toBe(403);
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });
    it('rejects malformed timezone before device lookup', async () => {
      expect(
        (await request('time_set_timezone', { windowsId: 'unknown' })).status,
      ).toBe(400);
      expect(getDeviceWithOrgCheck).not.toHaveBeenCalled();
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });
  });

  describe('POST /devices/bulk/commands', () => {
    const bulkIds = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
    const sendBulk = (deviceIds = bulkIds) => app.request('/devices/bulk/commands', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds, type: 'reboot' }),
    });

    it.each(['delivered', 'indeterminate', 'queued_live'] as const)(
      'commits the entire batch before delivery and preserves the %s outcome', async (delivery) => {
        const events: string[] = [];
        const command = (deviceId: string) => ({ id: `cmd-${deviceId}`, deviceId, type: 'reboot', status: 'pending', createdAt: new Date() });
        const deliver = vi.fn(async () => {
          events.push('deliver');
          return { ok: true as const, command: command(bulkIds[0]!), delivery, deliverBy: new Date() };
        });
        vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => ({ id, orgId: 'org-123', status: 'online' }) as never);
        dispatchDeviceCommandMock
          .mockImplementationOnce(async ({ deviceId }) => {
            events.push('prepare-online');
            return { ok: true, command: command(deviceId), delivery: 'queued_live', deliverBy: new Date(), deliver };
          })
          .mockImplementationOnce(async ({ deviceId }) => {
            events.push('prepare-offline');
            return { ok: true, command: command(deviceId), delivery: 'queued_offline', deliverBy: new Date() };
          });
        vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
          events.push('begin');
          const result = await fn();
          events.push('commit');
          return result;
        });
        vi.mocked(writeRouteAudit).mockImplementation(() => { events.push('audit'); });
        try {
          const response = await sendBulk();
          expect(response.status).toBe(201);
          expect(await response.json()).toMatchObject({ commands: bulkIds.map(deviceId => ({ deviceId })), failed: [], skipped: [], queuedOffline: [bulkIds[1]] });
          expect(events).toEqual(['begin', 'prepare-online', 'prepare-offline', 'commit', 'deliver', 'audit', 'audit']);
          const audits = vi.mocked(writeRouteAudit).mock.calls.map(([, e]) => e);
          expect(audits.map(e => e.details?.delivery)).toEqual([delivery, 'queued_offline']);
          expect(deliver).toHaveBeenCalledOnce();
          for (const deviceId of bulkIds) {
            expect(dispatchDeviceCommandMock).toHaveBeenCalledWith({ deviceId, type: 'reboot', payload: {}, userId: 'user-123', deferDelivery: true });
          }
        } finally {
          vi.mocked(withDbAccessContext).mockReset().mockImplementation(async (_ctx, fn) => fn());
          vi.mocked(writeRouteAudit).mockReset();
        }
      },
    );

    it('reports post-commit cancellation before a later admission failure in selection order', async () => {
      const deliver = vi.fn(async () => ({
        ok: true as const,
        command: { id: 'cmd-cancelled', deviceId: bulkIds[0]!, type: 'reboot', status: 'cancelled', createdAt: new Date() },
        delivery: 'cancelled' as const, deliverBy: new Date(), cancelReason: 'requester_inactive',
      }));
      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: bulkIds[0], orgId: 'org-123', status: 'online' } as never)
        .mockResolvedValueOnce(null);
      dispatchDeviceCommandMock.mockImplementationOnce(async () => ({
        ok: true,
        command: { id: 'cmd-cancelled', deviceId: bulkIds[0]!, type: 'reboot', status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      }));
      const response = await sendBulk();
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ commands: [], skipped: [], queuedOffline: [], failed: [
        { deviceId: bulkIds[0], code: 'CANCELLED', message: expect.stringContaining('requester_inactive') },
        { deviceId: bulkIds[1], code: 'TARGET_NOT_FOUND', message: 'Device not found or access denied.' },
      ] });
      expect(deliver).toHaveBeenCalledOnce();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('does not deliver or audit any prepared command if the batch commit fails', async () => {
      const deliver = vi.fn();
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => ({ id, orgId: 'org-123', status: 'online' }) as never);
      dispatchDeviceCommandMock.mockImplementation(async ({ deviceId, type }) => ({
        ok: true, command: { id: `cmd-${deviceId}`, deviceId, type, status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      }));
      vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
        await fn();
        throw new Error('commit failed');
      });
      try {
        expect((await sendBulk()).status).toBe(500);
        expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(2);
        expect(deliver).not.toHaveBeenCalled();
        expect(writeRouteAudit).not.toHaveBeenCalled();
      } finally {
        vi.mocked(withDbAccessContext).mockReset().mockImplementation(async (_ctx, fn) => fn());
      }
    });

    it('keeps a delivery exception local to that committed device', async () => {
      const deliver = vi.fn(async () => { throw new Error('delivery failed'); });
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => ({ id, orgId: 'org-123', status: 'online' }) as never);
      dispatchDeviceCommandMock.mockImplementationOnce(async ({ deviceId, type }) => ({
        ok: true, command: { id: 'cmd-first', deviceId, type, status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      }));
      const response = await sendBulk();
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        commands: [{ deviceId: bulkIds[1] }],
        failed: [{ deviceId: bulkIds[0], code: 'INSERT_FAILED', message: 'delivery failed' }],
      });
      expect(writeRouteAudit).toHaveBeenCalledOnce();
    });

    it("marks a device whose organization or partner is not active TENANT_INACTIVE and still queues the others", async () => {
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => ({ id, orgId: 'org-123', status: 'online' }) as never);
      dispatchDeviceCommandMock.mockImplementationOnce(async () => ({
        ok: false, code: 'tenant_inactive', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      }) as never);

      const response = await sendBulk();

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        commands: [{ deviceId: bulkIds[1] }],
        failed: [{ deviceId: bulkIds[0], code: 'TENANT_INACTIVE', message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE }],
        skipped: [],
        queuedOffline: [],
      });
      expect(writeRouteAudit).toHaveBeenCalledOnce();
    });

    it('marks a device TENANT_INACTIVE when its delivery is refused because the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => ({ id, orgId: 'org-123', status: 'online' }) as never);
      const deliver = vi.fn(async () => ({ ok: false as const, code: 'tenant_inactive' as const, error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE }));
      dispatchDeviceCommandMock.mockImplementationOnce(async ({ deviceId, type }) => ({
        ok: true, command: { id: 'cmd-first', deviceId, type, status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      }) as never);

      const response = await sendBulk();

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        commands: [{ deviceId: bulkIds[1] }],
        failed: [{ deviceId: bulkIds[0], code: 'TENANT_INACTIVE', message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE }],
      });
    });

    it('keeps INSERT_FAILED for a device waiting to be assigned', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => ({ id, orgId: 'org-123', status: 'online' }) as never);
      dispatchDeviceCommandMock.mockImplementationOnce(async () => ({
        ok: false,
        code: 'device_pending_assignment',
        error: 'This device is waiting to be assigned to an organization and can only receive removal commands',
      }) as never);

      const response = await sendBulk();

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        failed: [{
          deviceId: bulkIds[0],
          code: 'INSERT_FAILED',
          message: 'This device is waiting to be assigned to an organization and can only receive removal commands',
        }],
      });
    });

    it('queues commands for accessible, non-decommissioned devices', async () => {
      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: 'device-a', orgId: 'org-123', status: 'online', hostname: 'host-a' } as never)
        .mockResolvedValueOnce({ id: 'device-b', orgId: 'org-123', status: 'decommissioned', hostname: 'host-b' } as never);

      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: 'cmd-1',
            deviceId: '11111111-1111-1111-1111-111111111111',
            type: 'reboot',
            status: 'pending',
            createdAt: new Date()
          }])
        })
      } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceIds: ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'],
          type: 'reboot'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands).toHaveLength(1);
      expect(body.failed).toEqual([
        {
          deviceId: '22222222-2222-2222-2222-222222222222',
          code: 'DECOMMISSIONED',
          message: 'Cannot send commands to a decommissioned device.',
        },
      ]);
      expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111',
        'reboot',
        'user-123',
      );
    });

    it('reports trust-denied devices per-device without inserting or aborting the bulk request', async () => {
      const deniedId = '11111111-1111-1111-1111-111111111111';
      const allowedId = '22222222-2222-2222-2222-222222222222';
      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: deniedId, orgId: 'org-123', hostname: 'denied', status: 'online' } as never)
        .mockResolvedValueOnce({ id: allowedId, orgId: 'org-123', hostname: 'allowed', status: 'online' } as never);
      assertDeviceExecuteAllowedMock
        .mockRejectedValueOnce(new TrustDeniedError('TRUST_PROBATION', 'Partner verification is required.', deniedId, 'reboot'))
        .mockResolvedValueOnce(undefined);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [deniedId, allowedId], type: 'reboot' }),
      });

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({
        commands: [{ deviceId: allowedId }],
        failed: [{ deviceId: deniedId, code: 'TRUST_PROBATION', message: 'Partner verification is required.' }],
      });
      // #5128: the trust denial short-circuits BEFORE the dispatch seam, so
      // only the allowed device reaches it.
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(1);
    });

    it('#12321: reports a suspendBitLocker refusal per device as BITLOCKER_SUSPEND_NOT_ALLOWED', async () => {
      const deviceId = '33333333-3333-3333-3333-333333333333';
      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', hostname: 'pc', status: 'online' } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: false, code: 'bitlocker_suspend_not_allowed', error: 'refused by the fence',
      } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [deviceId], type: 'reboot', payload: { suspendBitLocker: true } }),
      });

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({
        commands: [],
        failed: [{ deviceId, code: 'BITLOCKER_SUSPEND_NOT_ALLOWED', message: 'refused by the fence' }],
      });
    });

    it('#13202: reports the BitLocker restart refusals per device', async () => {
      const oldId = '33333333-3333-3333-3333-333333333333';
      const delayedId = '44444444-4444-4444-4444-444444444444';
      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: oldId, orgId: 'org-123', hostname: 'pc', status: 'online' } as never)
        .mockResolvedValueOnce({ id: delayedId, orgId: 'org-123', hostname: 'pc2', status: 'online' } as never);
      dispatchDeviceCommandMock
        .mockResolvedValueOnce({
          ok: false, code: 'bitlocker_agent_too_old', error: 'agent too old',
          agentVersion: '0.139.0', minAgentVersion: '0.140.0',
        } as never)
        .mockResolvedValueOnce({ ok: false, code: 'bitlocker_suspend_delay', error: 'no delay' } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [oldId, delayedId], type: 'reboot', payload: { delay: 5 } }),
      });

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({
        commands: [],
        failed: [
          { deviceId: oldId, code: 'AGENT_UPGRADE_REQUIRED', message: 'agent too old' },
          { deviceId: delayedId, code: 'BITLOCKER_SUSPEND_DELAY', message: 'no delay' },
        ],
      });
    });

    describe('#13203 bitLockerChoice', () => {
      const DID = '11111111-1111-4111-8111-111111111111';
      const send = (body: Record<string, unknown>) => app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [DID], ...body }),
      });
      const device = () => vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({
        id: DID, orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      const queueAudits = () => vi.mocked(writeRouteAudit).mock.calls
        .map(([, e]) => e as { action: string; details: Record<string, unknown> })
        .filter((e) => e.action === 'device.command.queue');

      it.each(['reboot', 'reboot_safe_mode'])('passes none on %s to the dispatch seam, audits it and echoes it', async (type) => {
        device();
        const res = await send({ type, bitLockerChoice: 'none' });
        expect(res.status).toBe(201);
        expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(expect.objectContaining({ type, bitLockerChoice: 'none' }));
        expect((await res.json()).bitLockerChoice).toBe('none');
        const audits = queueAudits();
        expect(audits).toHaveLength(1);
        expect(audits[0]?.details.bitLockerChoice).toBe('none');
      });

      it('passes and echoes policy but does not put it in the audit details', async () => {
        device();
        const res = await send({ type: 'reboot', bitLockerChoice: 'policy' });
        expect(res.status).toBe(201);
        expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(expect.objectContaining({ bitLockerChoice: 'policy' }));
        expect((await res.json()).bitLockerChoice).toBe('policy');
        expect(queueAudits()[0]?.details).not.toHaveProperty('bitLockerChoice');
      });

      it('leaves the body, the audit and the dispatch input unchanged when the choice is absent', async () => {
        device();
        const res = await send({ type: 'reboot' });
        expect(res.status).toBe(201);
        expect(await res.json()).not.toHaveProperty('bitLockerChoice');
        expect(queueAudits()[0]?.details).not.toHaveProperty('bitLockerChoice');
        expect((dispatchDeviceCommandMock.mock.calls[0]?.[0] as { bitLockerChoice?: string } | undefined)?.bitLockerChoice).toBeUndefined();
      });

      // Every row pins its code: an unknown or wrong-case value is a plain
      // validation 400 with no code; the rest name the BitLocker refusal.
      it.each<[string, Record<string, unknown>, string | undefined]>([
        ['a script', { type: 'script', bitLockerChoice: 'none' }, 'BITLOCKER_CHOICE_NOT_APPLICABLE'],
        ['a shutdown', { type: 'shutdown', bitLockerChoice: 'none' }, 'BITLOCKER_CHOICE_NOT_APPLICABLE'],
        ['an unknown value', { type: 'reboot', bitLockerChoice: 'suspend' }, undefined],
        ['a wrong-case value', { type: 'reboot', bitLockerChoice: 'None' }, undefined],
        ['a wrong-case key', { type: 'reboot', bitlockerChoice: 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a short key', { type: 'reboot', bitLocker: 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a snake_case key', { type: 'reboot', bit_locker_choice: 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a hyphenated key', { type: 'reboot', 'bit-locker': 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a payload copy', { type: 'reboot', payload: { bitLockerChoice: 'none' } }, 'BITLOCKER_CHOICE_MISPLACED'],
      ])('refuses %s with 400 and dispatches nothing', async (_name, reqBody, expectedCode) => {
        device();
        const res = await send(reqBody);
        expect(res.status).toBe(400);
        expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
        const body = (await res.json()) as { error?: unknown; code?: string };
        expect(typeof body.error).toBe('string');
        expect(body.code).toBe(expectedCode);
      });

      it.each([
        ['bitLocker', { type: 'reboot', payload: { bitLocker: 'none' } }],
        ['skipBitLocker', { type: 'reboot_safe_mode', payload: { skipBitLocker: true } }],
      ])('refuses a BitLocker-like payload key (%s) on a restart with 400', async (_n, reqBody) => {
        device();
        const res = await send(reqBody);
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code?: string }).code).toBe('BITLOCKER_CHOICE_MISPLACED');
        expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
      });

      it('maps bitlocker_choice_not_applicable to a per-device BITLOCKER_CHOICE_NOT_APPLICABLE failure', async () => {
        device();
        dispatchDeviceCommandMock.mockResolvedValueOnce({
          ok: false, code: 'bitlocker_choice_not_applicable', error: 'not a restart',
        } as never);
        const res = await send({ type: 'reboot', bitLockerChoice: 'none' });
        expect(res.status).toBe(201);
        expect((await res.json()).failed).toEqual([
          { deviceId: DID, code: 'BITLOCKER_CHOICE_NOT_APPLICABLE', message: 'not a restart' },
        ]);
      });

      it('audits none on every per-device entry', async () => {
        const second = '22222222-2222-4222-8222-222222222222';
        vi.mocked(getDeviceWithOrgCheck).mockImplementation((async (id: string) => ({
          id, orgId: 'org-123', hostname: id, status: 'online',
        })) as never);
        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceIds: [DID, second], type: 'reboot', bitLockerChoice: 'none' }),
        });
        expect(res.status).toBe(201);
        const audits = queueAudits();
        expect(audits).toHaveLength(2);
        for (const a of audits) expect(a.details.bitLockerChoice).toBe('none');
      });
    });

    it('bulk refresh_inventory dedups already-pending devices, skips silently (caught by @xxiaoxiong on #831)', async () => {
      // Two devices: A has a pending refresh_inventory already, B does not.
      // Expected: A is silently skipped (not added to `failed`), B gets a
      // new pending row. The single-device endpoint (#856) returns 409
      // on duplicate; the bulk path can't 409 per-device, so silent skip
      // is the right behavior — already-queued isn't an error.
      const deviceA = '11111111-1111-1111-1111-111111111111';
      const deviceB = '22222222-2222-2222-2222-222222222222';

      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: deviceA, orgId: 'org-123', hostname: 'a', status: 'online' } as never)
        .mockResolvedValueOnce({ id: deviceB, orgId: 'org-123', hostname: 'b', status: 'online' } as never);

      // Dedup pre-check: A returns an existing pending row, B returns empty.
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: 'cmd-existing-a' }])
            })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceIds: [deviceA, deviceB],
          type: 'refresh_inventory'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands).toHaveLength(1);
      expect(body.commands[0].deviceId).toBe(deviceB);
      // A was deduped — surfaced via `skipped` (NOT `failed`) so the caller
      // can say "1 queued, 1 already pending" instead of treating it as a
      // failure.
      expect(body.failed).toEqual([]);
      expect(body.skipped).toEqual([
        { deviceId: deviceA, code: 'ALREADY_PENDING', commandId: 'cmd-existing-a' },
      ]);
      // #5128: the dispatch seam was only reached once (for B), not twice.
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(1);
    });

    it('bulk reboot skips a device on which one is already waiting, with its command (#14905)', async () => {
      const deviceA = '11111111-1111-1111-1111-111111111111';
      const deviceB = '22222222-2222-2222-2222-222222222222';
      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: deviceA, orgId: 'org-123', hostname: 'a', status: 'offline' } as never)
        .mockResolvedValueOnce({ id: deviceB, orgId: 'org-123', hostname: 'b', status: 'online' } as never);
      vi.mocked(db.select)
        .mockReturnValueOnce(pendingRows([{ id: 'cmd-waiting' }]) as never)
        .mockReturnValueOnce(pendingRows([]) as never);
      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [deviceA, deviceB], type: 'reboot' }),
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands.map((command: { deviceId: string }) => command.deviceId)).toEqual([deviceB]);
      expect(body.failed).toEqual([]);
      expect(body.skipped).toEqual([{ deviceId: deviceA, code: 'ALREADY_PENDING', commandId: 'cmd-waiting' }]);
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(1);
    });

    it('rejects generic script command requests before device lookup', async () => {
      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceIds: ['11111111-1111-1111-1111-111111111111'],
          type: 'script',
          payload: {
            scriptId: '33333333-3333-3333-3333-333333333333',
            language: 'bash',
            content: 'whoami'
          }
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('scripts endpoint');
      expect(vi.mocked(getDeviceWithOrgCheck)).not.toHaveBeenCalled();
    });

    it('marks site-denied devices as failed for bulk generic commands', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: '11111111-1111-1111-1111-111111111111',
        orgId: 'org-123',
        hostname: 'host-a',
        siteId: 'site-denied',
        status: 'online',
      } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token',
          'x-site-restricted': 'true',
        },
        body: JSON.stringify({
          deviceIds: ['11111111-1111-1111-1111-111111111111'],
          type: 'reboot',
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands).toHaveLength(0);
      expect(body.failed).toEqual([
        {
          deviceId: '11111111-1111-1111-1111-111111111111',
          code: 'SITE_ACCESS_DENIED',
          message: 'Access to this site denied.',
        },
      ]);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('mixed batch: succeeds for allowed device and reports per-device failure for site-denied device', async () => {
      const allowedId = '11111111-1111-1111-1111-111111111111';
      const deniedId = '22222222-2222-2222-2222-222222222222';

      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({
          id: allowedId,
          orgId: 'org-123',
          hostname: 'allowed-host',
          siteId: 'site-allowed',
          status: 'online',
        } as never)
        .mockResolvedValueOnce({
          id: deniedId,
          orgId: 'org-123',
          hostname: 'denied-host',
          siteId: 'site-denied',
          status: 'online',
        } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token',
          'x-site-restricted': 'true',
        },
        body: JSON.stringify({
          deviceIds: [allowedId, deniedId],
          type: 'reboot',
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      // The allowed device got a queued command.
      expect(body.commands).toHaveLength(1);
      expect(body.commands[0].deviceId).toBe(allowedId);
      // The denied device got a typed failure entry, not silent drop.
      expect(body.failed).toEqual([
        {
          deviceId: deniedId,
          code: 'SITE_ACCESS_DENIED',
          message: 'Access to this site denied.',
        },
      ]);
      // #5128: exactly one dispatch — the denial short-circuited before the
      // seam for the second device, but did NOT abort the batch.
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(1);
    });

    it('mixed batch with denied FIRST: subsequent allowed device still gets queued (defends against early-abort refactor)', async () => {
      // Reverse-order companion to the test above. A future refactor that
      // does `if (anyDenied) return early` would pass the [allowed, denied]
      // case but fail this one — the allowed device is processed AFTER the
      // denial, so it would never reach the dispatch seam.
      const deniedId = '11111111-1111-1111-1111-111111111111';
      const allowedId = '22222222-2222-2222-2222-222222222222';

      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({
          id: deniedId,
          orgId: 'org-123',
          hostname: 'denied-host',
          siteId: 'site-denied',
          status: 'online',
        } as never)
        .mockResolvedValueOnce({
          id: allowedId,
          orgId: 'org-123',
          hostname: 'allowed-host',
          siteId: 'site-allowed',
          status: 'online',
        } as never);

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token',
          'x-site-restricted': 'true',
        },
        body: JSON.stringify({
          deviceIds: [deniedId, allowedId],
          type: 'reboot',
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands).toHaveLength(1);
      expect(body.commands[0].deviceId).toBe(allowedId);
      expect(body.failed).toEqual([
        { deviceId: deniedId, code: 'SITE_ACCESS_DENIED', message: 'Access to this site denied.' },
      ]);
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(1);
    });

    it('records INSERT_FAILED per-device when the dispatch seam throws and the batch continues', async () => {
      // Defends against a refactor that drops the try/catch around dispatch
      // and lets one device's DB error 500 the whole batch (losing every
      // prior success).
      const failingId = '11111111-1111-1111-1111-111111111111';
      const succeedingId = '22222222-2222-2222-2222-222222222222';

      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: failingId, orgId: 'org-123', hostname: 'host-fail', status: 'online' } as never)
        .mockResolvedValueOnce({ id: succeedingId, orgId: 'org-123', hostname: 'host-ok', status: 'online' } as never);

      // First dispatch throws (constraint violation, pool exhaustion, etc.),
      // second succeeds via the default mock implementation.
      dispatchDeviceCommandMock.mockRejectedValueOnce(
        new Error('duplicate key value violates unique constraint'),
      );

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceIds: [failingId, succeedingId],
          type: 'reboot',
        }),
      });

      // Status is still 201; INSERT_FAILED is a per-device failure, not a
      // batch-level error.
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands).toHaveLength(1);
      expect(body.commands[0].deviceId).toBe(succeedingId);
      expect(body.failed).toEqual([
        {
          deviceId: failingId,
          code: 'INSERT_FAILED',
          message: 'duplicate key value violates unique constraint',
        },
      ]);
    });

    it('bulk: an offline device is reported under queuedOffline, not failed', async () => {
      const onlineId = '11111111-1111-1111-1111-111111111111';
      const offlineId = '22222222-2222-2222-2222-222222222222';

      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: onlineId, orgId: 'org-123', hostname: 'host-online', status: 'online' } as never)
        .mockResolvedValueOnce({ id: offlineId, orgId: 'org-123', hostname: 'host-offline', status: 'offline' } as never);

      dispatchDeviceCommandMock.mockImplementationOnce(
        async ({ deviceId, type }: { deviceId: string; type: string }) => ({
          ok: true,
          command: { id: 'cmd-online', deviceId, type, status: 'pending', createdAt: new Date() },
          delivery: 'delivered',
          deliverBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
        }),
      ).mockImplementationOnce(
        async ({ deviceId, type }: { deviceId: string; type: string }) => ({
          ok: true,
          command: { id: 'cmd-offline', deviceId, type, status: 'pending', createdAt: new Date() },
          delivery: 'queued_offline',
          deliverBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
        }),
      );

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [onlineId, offlineId], type: 'reboot' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands).toHaveLength(2);
      expect(body.failed).toEqual([]);
      expect(body.queuedOffline).toEqual([offlineId]);
    });

    it('bulk: a command cancelled before delivery is reported under failed (CANCELLED + reason), not commands', async () => {
      const okId = '11111111-1111-1111-1111-111111111111';
      const cancelledId = '22222222-2222-2222-2222-222222222222';

      vi.mocked(getDeviceWithOrgCheck)
        .mockResolvedValueOnce({ id: okId, orgId: 'org-123', hostname: 'host-ok', status: 'online' } as never)
        .mockResolvedValueOnce({ id: cancelledId, orgId: 'org-123', hostname: 'host-x', status: 'online' } as never);

      dispatchDeviceCommandMock.mockImplementationOnce(
        async ({ deviceId, type }: { deviceId: string; type: string }) => ({
          ok: true,
          command: { id: 'cmd-ok', deviceId, type, status: 'sent', createdAt: new Date() },
          delivery: 'delivered',
          deliverBy: new Date(),
        }) as never,
      ).mockImplementationOnce(
        async ({ deviceId, type }: { deviceId: string; type: string }) => ({
          ok: true,
          command: { id: 'cmd-x', deviceId, type, status: 'cancelled', createdAt: new Date() },
          delivery: 'cancelled',
          cancelReason: 'requester_inactive',
          deliverBy: new Date(),
        }) as never,
      );

      const res = await app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceIds: [okId, cancelledId], type: 'reboot' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands.map((c: { id: string }) => c.id)).toEqual(['cmd-ok']);
      expect(body.failed).toEqual([
        { deviceId: cancelledId, code: 'CANCELLED', message: expect.stringContaining('requester_inactive') },
      ]);
      expect(body.queuedOffline).toEqual([]);
    });

    describe('single wake (type=wake)', () => {
      const id = '11111111-1111-1111-1111-111111111111';
      const prepared = { ok: true as const, commandId: 'cmd', wakeAttemptId: 'attempt', targetDeviceId: id,
        targetHostname: 'target', relayDeviceId: 'relay', relayHostname: 'relay', network: '192.0.2.0',
        broadcast: '192.0.2.255', maskSource: 'agent' as const, macs: ['02:00:00:00:00:01'] };
      const send = () => app.request(`/devices/${id}/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'wake' }),
      });

      beforeEach(() => {
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({ id, orgId: 'org-123', status: 'offline', hostname: 'target' } as never);
      });

      it('commits the attempt and command before delivering to the relay', async () => {
        const events: string[] = [];
        vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
          events.push('begin');
          const value = await fn();
          events.push('commit');
          return value;
        });
        vi.mocked(dispatchWake).mockImplementationOnce(async () => {
          events.push('prepare');
          return { ...prepared, deliver: async () => { events.push('send'); return prepared; } };
        });
        try {
          const res = await send();
          expect(res.status).toBe(202);
          expect(await res.json()).toMatchObject({ id: 'cmd', status: 'sent', wakeAttemptId: 'attempt' });
          expect(events).toEqual(['begin', 'prepare', 'commit', 'send']);
        } finally {
          vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => fn());
        }
      });

      it('answers an unconfirmed delivery as sent, with the attempt id and delivery: "unconfirmed"', async () => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ...prepared, deliver: async () => ({ ...prepared, delivery: 'unconfirmed' as const }) });
        const res = await send();
        expect(res.status).toBe(202);
        expect(await res.json()).toMatchObject({ id: 'cmd', status: 'sent', wakeAttemptId: 'attempt', delivery: 'unconfirmed' });
      });

      it('a confirmed delivery carries no delivery field', async () => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ...prepared, deliver: async () => prepared });
        expect(await (await send()).json()).not.toHaveProperty('delivery');
      });

      it('returns 412 when delivery fails after the commit', async () => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ...prepared, deliver: async () => (
          { ok: false as const, code: 'WS_SEND_FAILED' as const, message: 'Relay agent went offline' }
        ) });
        const res = await send();
        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'Relay agent went offline', code: 'WS_SEND_FAILED' });
      });

      it.each([
        [{ type: 'wake', payload: { testWake: true } }, true],
        [{ type: 'wake', payload: { testWake: 'true' } }, false],
        [{ type: 'wake', payload: { testWake: 1 } }, false],
        [{ type: 'wake' }, false],
      ])('passes testWake only for boolean true (%j)', async (body, expected) => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ...prepared, deliver: async () => prepared });
        const res = await app.request(`/devices/${id}/commands`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        expect(res.status).toBe(202);
        expect(vi.mocked(dispatchWake).mock.calls.at(-1)![2]).toMatchObject({ testWake: expected });
      });

      it('returns 412 WAKE_NOT_READY from the gate', async () => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ok: false, code: 'WAKE_NOT_READY', message: 'not ready' });
        const res = await send();
        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'not ready', code: 'WAKE_NOT_READY' });
      });

      it('returns 503 (transient, retryable) for WAKE_LOOKUP_FAILED, not 412', async () => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ok: false, code: 'WAKE_LOOKUP_FAILED', message: 'Could not check. Try again.' });
        const res = await send();
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: 'Could not check. Try again.', code: 'WAKE_LOOKUP_FAILED' });
      });

      it('returns 412 without delivering when preparation refuses', async () => {
        vi.mocked(dispatchWake).mockResolvedValueOnce({ ok: false, code: 'TARGET_ONLINE', message: 'Device is online' });
        const res = await send();
        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'Device is online', code: 'TARGET_ONLINE' });
      });
    });

    describe('bulk-wake (type=wake)', () => {
      const prepared = (result: WakeSuccess): WakePrepared => ({ ...result, deliver: async () => result });
      const onlineDevice = (id: string) =>
        ({ id, orgId: 'org-123', status: 'online', hostname: `host-${id.slice(0, 4)}` } as never);

      it('commits each wake before delivery and before preparing the next device', async () => {
        const ids = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
        const events: string[] = [];
        vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
          events.push('begin');
          const value = await fn();
          events.push('commit');
          return value;
        });
        vi.mocked(getDeviceWithOrgCheck).mockImplementation(async id => onlineDevice(id));
        vi.mocked(dispatchWake).mockImplementation(async (id) => {
          events.push(`prepare:${id}`);
          const result = { ok: true as const, commandId: id, wakeAttemptId: id, targetDeviceId: id,
            targetHostname: 'target', relayDeviceId: 'relay', relayHostname: 'relay', network: '192.0.2.0',
            broadcast: '192.0.2.255', maskSource: 'agent' as const, macs: ['02:00:00:00:00:01'] };
          return { ...result, deliver: async () => { events.push(`send:${id}`); return result; } };
        });
        try {
          const response = await app.request('/devices/bulk/commands', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceIds: ids, type: 'wake' }),
          });
          expect(response.status).toBe(202);
          expect((await response.json()).succeeded).toHaveLength(2);
          // The leading begin/commit is the single batch availability lookup.
          expect(events).toEqual(['begin', 'commit', ...ids.flatMap(id => ['begin', `prepare:${id}`, 'commit', `send:${id}`])]);
        } finally {
          vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => fn());
        }
      });

      it('lists an unconfirmed delivery as succeeded, marked, and never as failed', async () => {
        const ids = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
        vi.mocked(getDeviceWithOrgCheck).mockImplementation(async id => onlineDevice(id));
        vi.mocked(dispatchWake).mockImplementation(async (id) => {
          const result = { ok: true as const, commandId: id, wakeAttemptId: `attempt-${id}`, targetDeviceId: id,
            targetHostname: 'target', relayDeviceId: 'relay', relayHostname: 'relay', network: '192.0.2.0',
            broadcast: '192.0.2.255', maskSource: 'agent' as const, macs: ['02:00:00:00:00:01'] };
          return { ...result, deliver: async () => (id === ids[0] ? { ...result, delivery: 'unconfirmed' as const } : result) };
        });
        const res = await app.request('/devices/bulk/commands', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceIds: ids, type: 'wake' }),
        });
        expect(res.status).toBe(202);
        const body = await res.json();
        expect(body.failed).toEqual([]);
        expect(body.succeeded[0]).toMatchObject({ deviceId: ids[0], wakeAttemptId: `attempt-${ids[0]}`, delivery: 'unconfirmed' });
        expect(body.succeeded[1]).not.toHaveProperty('delivery');
      });

      it('iterates dispatchWake per device and returns per-device outcomes with a shared bulkId', async () => {
        // 3 devices: 2 wake-able, 1 with no relay
        vi.mocked(getDeviceWithOrgCheck)
          .mockResolvedValueOnce(onlineDevice('11111111-1111-1111-1111-111111111111'))
          .mockResolvedValueOnce(onlineDevice('22222222-2222-2222-2222-222222222222'))
          .mockResolvedValueOnce(onlineDevice('33333333-3333-3333-3333-333333333333'));

        vi.mocked(dispatchWake)
          .mockResolvedValueOnce(prepared({
            ok: true,
            commandId: 'cmd-1',
            wakeAttemptId: 'wake-1',
            targetDeviceId: '11111111-1111-1111-1111-111111111111',
            targetHostname: 'host-1111',
            relayDeviceId: 'relay-1',
            relayHostname: 'relay-host-1',
            network: '10.10.10.0',
            broadcast: '10.10.10.255',
            maskSource: 'agent',
            macs: ['aa:bb:cc:dd:ee:01'],
          }))
          .mockResolvedValueOnce({
            ok: false,
            code: 'NO_RELAY',
            message: 'No online peer agent is available at the target\'s site and subnet to relay the Wake-on-LAN packet.',
          })
          .mockResolvedValueOnce(prepared({
            ok: true,
            commandId: 'cmd-3',
            wakeAttemptId: 'wake-3',
            targetDeviceId: '33333333-3333-3333-3333-333333333333',
            targetHostname: 'host-3333',
            relayDeviceId: 'relay-2',
            relayHostname: 'relay-host-2',
            network: '10.10.20.0',
            broadcast: '10.10.20.255',
            maskSource: 'agent',
            macs: ['aa:bb:cc:dd:ee:03'],
          }));

        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({
            deviceIds: [
              '11111111-1111-1111-1111-111111111111',
              '22222222-2222-2222-2222-222222222222',
              '33333333-3333-3333-3333-333333333333',
            ],
            type: 'wake',
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json();
        expect(body.bulkId).toMatch(/^[0-9a-f-]{36}$/);
        expect(body.succeeded).toHaveLength(2);
        expect(body.failed).toHaveLength(1);
        expect(body.failed[0]).toMatchObject({
          deviceId: '22222222-2222-2222-2222-222222222222',
          code: 'NO_RELAY',
        });

        // Every dispatchWake call received the same bulkId so audit
        // rows can be correlated to one user click.
        const calls = vi.mocked(dispatchWake).mock.calls;
        expect(calls).toHaveLength(3);
        const bulkIds = new Set(calls.map(([, , opts]) => (opts as any).bulkId));
        expect(bulkIds.size).toBe(1);
        expect(bulkIds.has(body.bulkId)).toBe(true);
      });

      it('resolves wake availability once for all devices and never honours testWake in bulk', async () => {
        const ids = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
        const verifiedHidden = { show: false, mode: 'verified', state: 'not_configured', testWakeAllowed: false, flaggedTimeouts: false };
        vi.mocked(resolveWakeAvailability).mockClear();
        vi.mocked(resolveWakeAvailability).mockResolvedValueOnce(new Map([[ids[0]!, verifiedHidden as never]]));
        vi.mocked(getDeviceWithOrgCheck).mockImplementation(async id => onlineDevice(id));
        vi.mocked(dispatchWake).mockImplementation(async (id, _u, opts) => (
          (opts as { availability?: { show: boolean } }).availability?.show === false
            ? { ok: false as const, code: 'WAKE_NOT_READY' as const, message: 'not ready' }
            : { ok: false as const, code: 'NO_RELAY' as const, message: `no relay ${id}` }
        ));
        const res = await app.request('/devices/bulk/commands', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceIds: ids, type: 'wake', payload: { testWake: true } }),
        });
        expect(res.status).toBe(202);
        expect(resolveWakeAvailability).toHaveBeenCalledTimes(1);
        expect(resolveWakeAvailability).toHaveBeenCalledWith(ids);
        const calls = vi.mocked(dispatchWake).mock.calls;
        expect(calls[0]![2]).toMatchObject({ availability: verifiedHidden });
        expect(calls[0]![2]).not.toHaveProperty('testWake');
        // Missing from the map: fail closed.
        expect(calls[1]![2]).toMatchObject({ availability: { state: 'lookup_failed', show: false } });
        const body = await res.json();
        expect(body.failed).toEqual(expect.arrayContaining([
          expect.objectContaining({ deviceId: ids[0], code: 'WAKE_NOT_READY' }),
        ]));
      });

      it('returns DECOMMISSIONED for decommissioned devices without calling dispatchWake', async () => {
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(
          { id: '11111111-1111-1111-1111-111111111111', orgId: 'org-123', status: 'decommissioned', hostname: 'host-1111' } as never,
        );

        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({
            deviceIds: ['11111111-1111-1111-1111-111111111111'],
            type: 'wake',
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json();
        expect(body.succeeded).toHaveLength(0);
        expect(body.failed).toEqual([
          {
            deviceId: '11111111-1111-1111-1111-111111111111',
            code: 'DECOMMISSIONED',
            message: 'Cannot wake a decommissioned device.',
          },
        ]);
        expect(vi.mocked(dispatchWake)).not.toHaveBeenCalled();
      });

      it('returns TARGET_NOT_FOUND when getDeviceWithOrgCheck filters out a cross-org device', async () => {
        // null = either not found OR partner-scope access denied. Either way,
        // partner-scope safety: dispatchWake is never invoked.
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(null as never);

        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({
            deviceIds: ['11111111-1111-1111-1111-111111111111'],
            type: 'wake',
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json();
        expect(body.failed[0]).toMatchObject({
          deviceId: '11111111-1111-1111-1111-111111111111',
          code: 'TARGET_NOT_FOUND',
        });
        expect(vi.mocked(dispatchWake)).not.toHaveBeenCalled();
      });

      it('returns SITE_ACCESS_DENIED for site-denied wake targets without dispatching', async () => {
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
          id: '11111111-1111-1111-1111-111111111111',
          orgId: 'org-123',
          siteId: 'site-denied',
          status: 'online',
          hostname: 'host-1111',
        } as never);

        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer token',
            'x-site-restricted': 'true',
          },
          body: JSON.stringify({
            deviceIds: ['11111111-1111-1111-1111-111111111111'],
            type: 'wake',
          }),
        });

        expect(res.status).toBe(202);
        const body = await res.json();
        expect(body.failed).toEqual([
          {
            deviceId: '11111111-1111-1111-1111-111111111111',
            code: 'SITE_ACCESS_DENIED',
            message: 'Access to this site denied.',
          },
        ]);
        expect(vi.mocked(dispatchWake)).not.toHaveBeenCalled();
      });

      it('schema rejects deviceIds.length > 500 (BULK_COMMAND_MAX_DEVICES cap)', async () => {
        const tooManyIds = Array.from({ length: 501 }, (_, i) => {
          const hex = i.toString(16).padStart(12, '0');
          return `00000000-0000-0000-0000-${hex}`;
        });
        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceIds: tooManyIds, type: 'wake' }),
        });
        expect(res.status).toBe(400);
        expect(vi.mocked(getDeviceWithOrgCheck)).not.toHaveBeenCalled();
        expect(vi.mocked(dispatchWake)).not.toHaveBeenCalled();
      });

      it('schema accepts type=wake', async () => {
        // Sanity check that the enum is in fact extended; the dispatchWake
        // path is mocked to a single failure to avoid setting up successful
        // returns — we only care that validation passes.
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(
          onlineDevice('11111111-1111-1111-1111-111111111111'),
        );
        vi.mocked(dispatchWake).mockResolvedValueOnce({
          ok: false,
          code: 'NO_MACS',
          message: 'no mac',
        });

        const res = await app.request('/devices/bulk/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({
            deviceIds: ['11111111-1111-1111-1111-111111111111'],
            type: 'wake',
          }),
        });
        expect(res.status).toBe(202);
      });
    });
  });

  describe('POST /devices/:id/commands', () => {
    it('returns the shared trust denial body without inserting', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(
        new TrustDeniedError('TRUST_RESTRICTED', 'Partner access is restricted.', 'device-a', 'reboot'),
      );

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'reboot' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: 'TRUST_RESTRICTED',
        capability: 'device_execute',
        reason: 'Partner access is restricted.',
        reviewRequested: false,
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('#12321: answers a suspendBitLocker refusal with 400 BITLOCKER_SUSPEND_NOT_ALLOWED', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: false, code: 'bitlocker_suspend_not_allowed', error: 'refused by the fence',
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'reboot', payload: { suspendBitLocker: true } }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'refused by the fence', code: 'BITLOCKER_SUSPEND_NOT_ALLOWED' });
    });

    it('#13202: answers an agent too old to suspend BitLocker with 409 AGENT_UPGRADE_REQUIRED', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: false, code: 'bitlocker_agent_too_old', error: 'agent too old',
        agentVersion: '0.139.0', minAgentVersion: '0.140.0',
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'reboot', payload: {} }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'agent too old',
        code: 'AGENT_UPGRADE_REQUIRED',
        agentVersion: '0.139.0',
        minAgentVersion: '0.140.0',
      });
    });

    it('#13202: answers a delayed restart under the BitLocker policy with 400 BITLOCKER_SUSPEND_DELAY', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: false, code: 'bitlocker_suspend_delay', error: 'no delay',
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'reboot', payload: { delay: 5 } }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'no delay', code: 'BITLOCKER_SUSPEND_DELAY' });
    });

    describe('#13203 bitLockerChoice', () => {
      const DID = 'device-a';
      const send = (body: Record<string, unknown>) => app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(body),
      });
      const device = () => vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({
        id: DID, orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      const queueAudits = () => vi.mocked(writeRouteAudit).mock.calls
        .map(([, e]) => e as { action: string; details: Record<string, unknown> })
        .filter((e) => e.action === 'device.command.queue');

      it.each(['reboot', 'reboot_safe_mode'])('passes none on %s to the dispatch seam, audits it and echoes it', async (type) => {
        device();
        const res = await send({ type, bitLockerChoice: 'none' });
        expect(res.status).toBe(201);
        expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(expect.objectContaining({ type, bitLockerChoice: 'none' }));
        expect((await res.json()).bitLockerChoice).toBe('none');
        const audits = queueAudits();
        expect(audits).toHaveLength(1);
        expect(audits[0]?.details.bitLockerChoice).toBe('none');
      });

      it('passes and echoes policy but does not put it in the audit details', async () => {
        device();
        const res = await send({ type: 'reboot', bitLockerChoice: 'policy' });
        expect(res.status).toBe(201);
        expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(expect.objectContaining({ bitLockerChoice: 'policy' }));
        expect((await res.json()).bitLockerChoice).toBe('policy');
        expect(queueAudits()[0]?.details).not.toHaveProperty('bitLockerChoice');
      });

      it('leaves the body, the audit and the dispatch input unchanged when the choice is absent', async () => {
        device();
        const res = await send({ type: 'reboot' });
        expect(res.status).toBe(201);
        expect(await res.json()).not.toHaveProperty('bitLockerChoice');
        expect(queueAudits()[0]?.details).not.toHaveProperty('bitLockerChoice');
        expect((dispatchDeviceCommandMock.mock.calls[0]?.[0] as { bitLockerChoice?: string } | undefined)?.bitLockerChoice).toBeUndefined();
      });

      // Every row pins its code: an unknown or wrong-case value is a plain
      // validation 400 with no code; the rest name the BitLocker refusal.
      it.each<[string, Record<string, unknown>, string | undefined]>([
        ['a script', { type: 'script', bitLockerChoice: 'none' }, 'BITLOCKER_CHOICE_NOT_APPLICABLE'],
        ['a shutdown', { type: 'shutdown', bitLockerChoice: 'none' }, 'BITLOCKER_CHOICE_NOT_APPLICABLE'],
        ['an unknown value', { type: 'reboot', bitLockerChoice: 'suspend' }, undefined],
        ['a wrong-case value', { type: 'reboot', bitLockerChoice: 'None' }, undefined],
        ['a wrong-case key', { type: 'reboot', bitlockerChoice: 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a short key', { type: 'reboot', bitLocker: 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a snake_case key', { type: 'reboot', bit_locker_choice: 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a hyphenated key', { type: 'reboot', 'bit-locker': 'none' }, 'BITLOCKER_CHOICE_MISPLACED'],
        ['a payload copy', { type: 'reboot', payload: { bitLockerChoice: 'none' } }, 'BITLOCKER_CHOICE_MISPLACED'],
      ])('refuses %s with 400 and dispatches nothing', async (_name, reqBody, expectedCode) => {
        device();
        const res = await send(reqBody);
        expect(res.status).toBe(400);
        expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
        const body = (await res.json()) as { error?: unknown; code?: string };
        expect(typeof body.error).toBe('string');
        expect(body.code).toBe(expectedCode);
      });

      it.each([
        ['bitLocker', { type: 'reboot', payload: { bitLocker: 'none' } }],
        ['skipBitLocker', { type: 'reboot_safe_mode', payload: { skipBitLocker: true } }],
      ])('refuses a BitLocker-like payload key (%s) on a restart with 400', async (_n, reqBody) => {
        device();
        const res = await send(reqBody);
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code?: string }).code).toBe('BITLOCKER_CHOICE_MISPLACED');
        expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
      });

      it('maps bitlocker_choice_not_applicable to 400 BITLOCKER_CHOICE_NOT_APPLICABLE', async () => {
        device();
        dispatchDeviceCommandMock.mockResolvedValueOnce({
          ok: false, code: 'bitlocker_choice_not_applicable', error: 'not a restart',
        } as never);
        const res = await send({ type: 'reboot', bitLockerChoice: 'none' });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'not a restart', code: 'BITLOCKER_CHOICE_NOT_APPLICABLE' });
      });
    });

    const sendSingle = (headers: Record<string, string> = {}) => app.request('/devices/device-a/commands', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token', ...headers },
      body: JSON.stringify({ type: 'reboot' }),
    });
    const tenantInactiveRefusal = { ok: false, code: 'tenant_inactive', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } as const;

    it("answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce(tenantInactiveRefusal as never);

      const res = await sendSingle();

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('answers 409 TENANT_INACTIVE when delivery is refused because the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      const deliver = vi.fn(async () => tenantInactiveRefusal);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: true,
        command: { id: 'cmd-a', deviceId: 'device-a', type: 'reboot', status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      } as never);

      const res = await sendSingle();

      expect(deliver).toHaveBeenCalledOnce();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('keeps answering 500 with the refusal text for a device waiting to be assigned', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: false,
        code: 'device_pending_assignment',
        error: 'This device is waiting to be assigned to an organization and can only receive removal commands',
      } as never);

      const res = await sendSingle();

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: 'This device is waiting to be assigned to an organization and can only receive removal commands',
      });
    });

    it('keeps answering 403 for a caller without devices.execute when the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({
        id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValue(tenantInactiveRefusal as never);

      const res = await sendSingle({ 'x-deny-execute': 'true' });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Permission denied' });
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it("keeps answering 404 for a device outside the caller's organizations when the tenant is not active", async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(null);
      dispatchDeviceCommandMock.mockResolvedValue(tenantInactiveRefusal as never);

      const res = await sendSingle();

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Device not found' });
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('keeps answering 403 for a device on a site the caller cannot access when the tenant is not active', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', siteId: 'site-denied', hostname: 'host-a', status: 'online',
      } as never);
      dispatchDeviceCommandMock.mockResolvedValue(tenantInactiveRefusal as never);

      const res = await sendSingle({ 'x-site-restricted': 'true' });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('writes sanitized command payload details to audit logs', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online'
      } as never);

      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: true,
        command: {
          id: 'cmd-raw',
          deviceId: 'device-a',
          type: 'collect_evidence',
          status: 'pending',
          createdAt: new Date(),
        },
        delivery: 'delivered',
        deliverBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          type: 'collect_evidence',
          payload: {
            path: '/tmp/secret.txt',
            content: 'super-secret-file-body',
            token: 'abc123'
          }
        })
      });

      expect(res.status).toBe(201);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({
          deviceId: 'device-a',
          commandId: 'cmd-raw',
          type: 'collect_evidence',
          payload: expect.objectContaining({
            path: '/tmp/secret.txt',
            content: expect.objectContaining({ redacted: true })
          })
        })
      }));
      const auditPayload = JSON.stringify(vi.mocked(writeRouteAudit).mock.calls[0]?.[1]);
      expect(auditPayload).not.toContain('super-secret-file-body');
      expect(auditPayload).not.toContain('abc123');
    });

    it('queues a refresh_inventory command as a pending row when none exists', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online'
      } as never);

      // Dedup pre-check: no existing pending refresh_inventory for this device.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as never);

      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: 'cmd-refresh',
            deviceId: 'device-a',
            type: 'refresh_inventory',
            status: 'pending',
            createdAt: new Date()
          }])
        })
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'refresh_inventory' })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.type).toBe('refresh_inventory');
      expect(body.status).toBe('pending');
    });

    it('rejects a duplicate refresh_inventory with 409 when one is already pending (#830)', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online'
      } as never);

      // Dedup pre-check: an existing pending refresh_inventory blocks a new one.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'cmd-existing' }])
          })
        })
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'refresh_inventory' })
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('ALREADY_PENDING');
      expect(body.commandId).toBe('cmd-existing');
      // Crucial: no new row was queued.
      expect(db.insert).not.toHaveBeenCalled();
    });

    describe('a reboot while one is already waiting (#14905)', () => {
      const send = (type: string) => app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type }),
      });
      beforeEach(() => {
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({ id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'offline' } as never);
      });

      it('answers 409 with the id of the waiting one, and queues nothing', async () => {
        vi.mocked(db.select).mockReturnValueOnce(pendingRows([{ id: 'cmd-waiting' }]) as never);
        const res = await send('reboot');
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: 'A reboot is already waiting for this device',
          code: 'ALREADY_PENDING',
          commandId: 'cmd-waiting',
        });
        expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
        expect(writeRouteAudit).not.toHaveBeenCalled();
      });

      it('queues when none waits', async () => {
        expect((await send('reboot')).status).toBe(201);
        expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(1);
      });

      it('looks only at pending reboots of the device that can still be delivered', async () => {
        const conditions: unknown[] = [];
        vi.mocked(db.select).mockImplementation(() => pendingRows([], (where) => conditions.push(where)) as never);
        const before = Date.now();
        await send('reboot');
        expect(conditions).toHaveLength(1);
        const { sql, params } = new PgDialect().sqlToQuery(conditions[0] as never);
        expect(sql).toContain('"device_commands"."status" = ');
        expect(sql).toContain('("device_commands"."deliver_by" is null or "device_commands"."deliver_by" > ');
        expect(params.slice(0, 3)).toEqual(['device-a', 'reboot', 'pending']);
        expect(params).toContain('org-123');
        const deadline = params.map((param) => Date.parse(String(param))).find((at) => at >= before - 1000);
        expect(deadline).toBeLessThanOrEqual(Date.now());
      });

      it.each(['shutdown', 'reboot_safe_mode'])('does not look for %s', async (type) => {
        expect((await send(type)).status).toBe(201);
        expect(db.select).not.toHaveBeenCalled();
      });
    });

    it('rejects an unknown command type with 400', async () => {
      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'definitely_not_a_command' })
      });

      expect(res.status).toBe(400);
      expect(vi.mocked(getDeviceWithOrgCheck)).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects generic script command requests with caller-controlled content', async () => {
      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          type: 'script',
          payload: {
            scriptId: '33333333-3333-3333-3333-333333333333',
            language: 'bash',
            content: 'id',
            timeoutSeconds: 5,
            runAs: 'root'
          }
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('scripts endpoint');
      expect(vi.mocked(getDeviceWithOrgCheck)).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('denies single generic commands when site scope excludes the device', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        siteId: 'site-denied',
        status: 'online',
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token',
          'x-site-restricted': 'true',
        },
        body: JSON.stringify({ type: 'reboot' }),
      });

      expect(res.status).toBe(403);
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  /**
   * tx stub for db.transaction: the lease service takes a FOR UPDATE lock, then
   * issues one UPDATE … RETURNING. `calls` gives tests the ordered trace so
   * "no write on denial" and "exactly one UPDATE" are real assertions.
   */
  function mockMaintenanceTx(row: Record<string, unknown> | null) {
    const calls: string[] = [];
    const captured: Array<Record<string, unknown>> = [];
    // The predicate handed to the lease UPDATE, kept so a test can COMPILE it.
    // It is the only place the route's choice of device id is observable here:
    // the digest folds case internally, and the audit reads the returned row.
    const updateWheres: unknown[] = [];
    const txSelect = vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => ({ for: vi.fn(async () => { calls.push('select-for-update'); return row ? [row] : []; }) })),
        })),
      })),
    }));
    const txUpdate = vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        captured.push(values);
        calls.push('update');
        return { where: vi.fn((cond: unknown) => { updateWheres.push(cond); return { returning: vi.fn(async () => [{ ...row, ...values }]) }; }) };
      }),
    }));
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ select: txSelect, update: txUpdate }));
    return { calls, captured, txSelect, txUpdate, updateWheres };
  }

  // #14375: lock is admitted with reboot's permission, trust and offline
  // handling, and never sent to a device whose agent cannot lock its session.
  describe('lock (#14375)', () => {
    const winId = '11111111-1111-4111-8111-111111111111';
    const macId = '22222222-2222-4222-8222-222222222222';
    const oldId = '33333333-3333-4333-8333-333333333333';
    const offId = '44444444-4444-4444-8444-444444444444';
    const devicesById: Record<string, Record<string, unknown>> = {
      [winId]: { id: winId, orgId: 'org-123', status: 'online', osType: 'windows', agentVersion: '0.134.0' },
      [macId]: { id: macId, orgId: 'org-123', status: 'online', osType: 'macos', agentVersion: '0.140.0' },
      [oldId]: { id: oldId, orgId: 'org-123', status: 'online', osType: 'windows', agentVersion: '0.133.0' },
      [offId]: { id: offId, orgId: 'org-123', status: 'offline', osType: 'linux', agentVersion: '0.134.1' },
    };
    const single = (deviceId: string, headers: Record<string, string> = {}) =>
      app.request(`/devices/${deviceId}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token', ...headers },
        body: JSON.stringify({ type: 'lock' }),
      });
    const bulk = (deviceIds: string[], headers: Record<string, string> = {}) =>
      app.request('/devices/bulk/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token', ...headers },
        body: JSON.stringify({ deviceIds, type: 'lock' }),
      });

    beforeEach(() => {
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id) => (devicesById[id] ?? null) as never);
    });

    it('single: queues lock for a supported device through the execute gate and dispatcher', async () => {
      const res = await single(winId);
      expect(res.status).toBe(201);
      expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(winId, 'lock', 'user-123');
      expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: winId, type: 'lock', payload: {}, userId: 'user-123' }),
      );
      expect(vi.mocked(writeRouteAudit).mock.calls[0]?.[1]).toMatchObject({
        action: 'device.command.queue', resourceName: 'lock',
      });
    });

    it('single: refuses without devices:execute, before any device lookup', async () => {
      const res = await single(winId, { 'x-deny-execute': 'true' });
      expect(res.status).toBe(403);
      expect(getDeviceWithOrgCheck).not.toHaveBeenCalled();
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('single: refuses a partner-trust denial like reboot', async () => {
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(new TrustDeniedError('TRUST_RESTRICTED', 'partner_probation', winId, 'lock'));
      const res = await single(winId);
      expect(res.status).toBe(403);
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('single: refuses an agent older than the helper-based lock, with the minimum version', async () => {
      const res = await single(oldId);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'AGENT_UPGRADE_REQUIRED', reason: 'lockAgentUpgrade', agentVersion: '0.133.0', minAgentVersion: '0.134.0',
      });
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('single: refuses macOS whatever the agent version', async () => {
      const res = await single(macId);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('LOCK_NOT_SUPPORTED');
      expect(body.error).toContain('macOS');
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('single and bulk: a lock waits at most 15 minutes for an offline device; reboot keeps its own window', async () => {
      const fifteenMinutes = { offlinePolicy: { kind: 'queue', deliverWithinMs: 15 * 60 * 1000 } };
      expect((await single(offId)).status).toBe(201);
      expect(dispatchDeviceCommandMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ deviceId: offId, type: 'lock', ...fifteenMinutes }),
      );
      dispatchDeviceCommandMock.mockClear();
      expect((await bulk([winId, offId])).status).toBe(201);
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(2);
      for (const [input] of dispatchDeviceCommandMock.mock.calls) {
        expect(input).toMatchObject({ type: 'lock', ...fifteenMinutes });
      }
      // Only lock is capped: reboot still takes its registry default.
      dispatchDeviceCommandMock.mockClear();
      await app.request(`/devices/${winId}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ type: 'reboot' }),
      });
      expect(dispatchDeviceCommandMock.mock.calls[0]?.[0]).not.toHaveProperty('offlinePolicy');
    });

    it('single: an offline device is queued for 15 minutes', async () => {
      const deliverBy = new Date(Date.now() + 15 * 60 * 1000);
      dispatchDeviceCommandMock.mockImplementationOnce(async ({ deviceId, type }: { deviceId: string; type: string }) => ({
        ok: true,
        command: { id: 'cmd-off', deviceId, type, status: 'pending', createdAt: new Date() },
        delivery: 'queued_offline',
        deliverBy,
      }));
      const res = await single(offId);
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ type: 'lock', delivery: 'queued_offline', deliverBy: deliverBy.toISOString() });
    });

    it('bulk: queues supported devices and skips the rest, each with its reason', async () => {
      dispatchDeviceCommandMock
        .mockImplementationOnce(async ({ deviceId, type }: { deviceId: string; type: string }) => ({
          ok: true, command: { id: 'cmd-win', deviceId, type, status: 'pending', createdAt: new Date() },
          delivery: 'delivered', deliverBy: new Date(),
        }))
        .mockImplementationOnce(async ({ deviceId, type }: { deviceId: string; type: string }) => ({
          ok: true, command: { id: 'cmd-off', deviceId, type, status: 'pending', createdAt: new Date() },
          delivery: 'queued_offline', deliverBy: new Date(),
        }));
      const res = await bulk([winId, macId, oldId, offId]);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commands.map((cmd: { deviceId: string }) => cmd.deviceId)).toEqual([winId, offId]);
      expect(body.queuedOffline).toEqual([offId]);
      expect(body.failed).toEqual([]);
      expect(body.skipped).toEqual([
        { deviceId: macId, code: 'LOCK_NOT_SUPPORTED', reason: 'lockMacos', message: expect.stringContaining('macOS') },
        { deviceId: oldId, code: 'AGENT_UPGRADE_REQUIRED', reason: 'lockAgentUpgrade', message: expect.stringContaining('0.134.0'), minAgentVersion: '0.134.0' },
      ]);
      expect(dispatchDeviceCommandMock).toHaveBeenCalledTimes(2);
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ deviceId: macId }));
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ deviceId: oldId }));
    });

    it('bulk: refuses without devices:execute', async () => {
      const res = await bulk([winId], { 'x-deny-execute': 'true' });
      expect(res.status).toBe(403);
      expect(dispatchDeviceCommandMock).not.toHaveBeenCalled();
    });

    it('bulk: a trust denial is a failure, checked before the lock support check', async () => {
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(new TrustDeniedError('TRUST_RESTRICTED', 'partner_probation', winId, 'lock'));
      const res = await bulk([macId]);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.failed).toEqual([{ deviceId: macId, code: 'TRUST_RESTRICTED', message: 'partner_probation' }]);
      expect(body.skipped).toEqual([]);
    });
  });

  describe('POST /devices/bulk/maintenance', () => {
    const GRANT = '22222222-2222-4222-8222-222222222222';
    const ids = {
      ok: '00000000-0000-4000-8000-00000000000a',
      missing: '00000000-0000-4000-8000-00000000000b',
      denied: '00000000-0000-4000-8000-00000000000c',
      quarantined: '00000000-0000-4000-8000-00000000000d',
      ok2: '00000000-0000-4000-8000-00000000000e',
    };
    const row = (id: string, over: Record<string, unknown> = {}) => ({
      id, orgId: 'org-123', hostname: `host-${id.slice(-1)}`, siteId: 'site-allowed',
      status: 'online', lastSeenAt: new Date(Date.now() - 60_000),
      maintenanceStartedAt: null, maintenanceUntil: null, maintenanceReason: null, maintenanceStartedBy: null,
      ...over,
    });
    const bulkPost = (body: unknown, headers: Record<string, string> = {}) =>
      app.request('/devices/bulk/maintenance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token', ...headers },
        body: JSON.stringify(body),
      });
    const validBody = (over: Record<string, unknown> = {}) => ({
      // NOTE the duplicate: the digest must be computed over the DEDUPED set.
      deviceIds: [ids.ok, ids.missing, ids.denied, ids.quarantined, ids.ok],
      reason: 'scheduled patching', durationHours: 2, stepUpGrant: GRANT, ...over,
    });

    function stubLookups() {
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id: string) => {
        if (id === ids.missing) return null as never;
        if (id === ids.denied) return row(id, { siteId: 'site-denied' }) as never;
        if (id === ids.quarantined) return row(id, { status: 'quarantined' }) as never;
        return row(id) as never;
      });
    }

    /**
     * Multi-row variant of mockMaintenanceTx: the bulk route locks each eligible
     * device in turn inside ONE transaction, so the stub must hand back a
     * DIFFERENT row per FOR UPDATE. Without this the "exactly one transaction"
     * control cannot discriminate — with a single eligible device, per-device
     * transactions and one batch transaction both call db.transaction once.
     */
    function mockBulkTx(rows: Array<Record<string, unknown>>) {
      const queue = [...rows];
      const calls: string[] = [];
      let current: Record<string, unknown> | null = null;
      const txSelect = vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => ({
              for: vi.fn(async () => {
                calls.push('select-for-update');
                current = queue.shift() ?? null;
                return current ? [current] : [];
              }),
            })),
          })),
        })),
      }));
      const txUpdate = vi.fn(() => ({
        set: vi.fn((values: Record<string, unknown>) => {
          calls.push('update');
          const locked = current;
          return { where: vi.fn(() => ({ returning: vi.fn(async () => [{ ...locked, ...values }]) })) };
        }),
      }));
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ select: txSelect, update: txUpdate }));
      return { calls };
    }

    it('validates the grant over the SORTED, DEDUPED device set and consumes it exactly once, after preflight', async () => {
      stubLookups();
      mockMaintenanceTx(row(ids.ok));
      const res = await bulkPost(validBody(), { 'x-site-restricted': 'true' });
      expect(res.status).toBe(200);
      const expectedDigest = maintenanceResourceDigest({
        deviceIds: [ids.ok, ids.missing, ids.denied, ids.quarantined],
        reason: 'scheduled patching', durationHours: 2,
      });
      expect(validateStepUpGrant).toHaveBeenCalledWith(GRANT, expect.objectContaining({ operation: 'device_maintenance', resourceDigest: expectedDigest }));
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(consumeStepUpGrant).toHaveBeenCalledWith(GRANT, expect.objectContaining({ resourceDigest: expectedDigest }));
    });

    // The digest canonicalizer dedupes internally, so a digest-only assertion
    // CANNOT prove the route deduped. These two do: the repeated id must cost
    // exactly one lookup and produce exactly one success.
    it('deduplicates the device set before the preflight loop, not just inside the digest', async () => {
      stubLookups();
      mockMaintenanceTx(row(ids.ok));
      const res = await bulkPost(validBody(), { 'x-site-restricted': 'true' });
      expect(res.status).toBe(200);
      expect(vi.mocked(getDeviceWithOrgCheck).mock.calls.map((c) => c[0])).toEqual([
        ids.ok, ids.missing, ids.denied, ids.quarantined,
      ]);
      const body = await res.json();
      expect(body.succeeded).toHaveLength(1);
    });

    it('reports per-device failures with codes and enters only the eligible devices, in ONE transaction', async () => {
      stubLookups();
      mockMaintenanceTx(row(ids.ok));
      const res = await bulkPost(validBody(), { 'x-site-restricted': 'true' });
      const body = await res.json();
      expect(body.succeeded.map((s: any) => s.deviceId)).toEqual([ids.ok]);
      expect(body.succeeded[0]).toMatchObject({ action: 'enable' });
      expect(body.failed.map((f: any) => [f.deviceId, f.code]).sort()).toEqual([
        [ids.denied, 'SITE_ACCESS_DENIED'],
        [ids.missing, 'TARGET_NOT_FOUND'],
        [ids.quarantined, 'STATE_CONFLICT'],
      ].sort());
      expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    it('applies a MULTI-device eligible set inside exactly ONE transaction', async () => {
      stubLookups();
      const { calls } = mockBulkTx([row(ids.ok), row(ids.ok2)]);
      const res = await bulkPost(validBody({ deviceIds: [ids.ok, ids.ok2] }), { 'x-site-restricted': 'true' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.succeeded.map((s: any) => s.deviceId)).toEqual([ids.ok, ids.ok2]);
      expect(calls).toEqual(['select-for-update', 'update', 'select-for-update', 'update']);
      expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    it('locks overlapping bulk selections in canonical device order regardless of request order', async () => {
      stubLookups();
      mockBulkTx([row(ids.ok), row(ids.ok2)]);
      const response = await bulkPost(validBody({ deviceIds: [ids.ok2, ids.ok, ids.ok2] }), { 'x-site-restricted': 'true' });
      expect(response.status).toBe(200);
      expect(vi.mocked(getDeviceWithOrgCheck).mock.calls.map(([id]) => id)).toEqual([ids.ok, ids.ok2].sort());
      expect((await response.json()).succeeded.map((item: { deviceId: string }) => item.deviceId)).toEqual([ids.ok, ids.ok2].sort());
    });

    it('writes one audit row per succeeded device (per-resource trail, like bulk wake)', async () => {
      stubLookups();
      mockMaintenanceTx(row(ids.ok));
      await bulkPost(validBody(), { 'x-site-restricted': 'true' });
      const maintenanceAudits = vi.mocked(writeRouteAudit).mock.calls
        .filter(([, e]: any) => String(e.action).startsWith('device.maintenance.'));
      expect(maintenanceAudits).toHaveLength(1);
      expect(maintenanceAudits[0]![1]).toMatchObject({ action: 'device.maintenance.enable' });
    });

    it('returns 200 with all failures and NEVER burns the grant when no device is eligible', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(null as never);
      const res = await bulkPost(validBody());
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.succeeded).toEqual([]);
      expect(body.failed).toHaveLength(4);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('returns 403 STEP_UP_REQUIRED with no writes when the consume loses a race', async () => {
      stubLookups();
      const { captured } = mockMaintenanceTx(row(ids.ok));
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(false);
      const res = await bulkPost(validBody());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
      expect(captured).toEqual([]);
    });

    it('returns 403 STEP_UP_REQUIRED before any lookup when the grant is missing', async () => {
      stubLookups();
      const res = await bulkPost(validBody({ stepUpGrant: undefined }));
      expect(res.status).toBe(403);
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('requires MFA unconditionally — this route is entry only', async () => {
      authState.mfa = false;
      const res = await bulkPost(validBody());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each([[true], [false]])('denies an api_key principal with ENABLE_2FA=%s and no state change', async (twoFactorOn) => {
      // Everything else is staged for SUCCESS — lookups resolve, the tx stub is
      // armed, the grant validates — so the ONLY thing standing between this
      // machine principal and a written row is the interactive gate. With
      // ENABLE_2FA=false, hasSatisfiedMfa short-circuits to true for the
      // production `token: {}` shape, so requireMfa() would ADMIT this caller.
      enable2faState.value = twoFactorOn;
      authState.principalKind = 'api_key';
      authState.mfa = false;
      authState.sid = undefined;
      stubLookups();
      const { calls } = mockBulkTx([row(ids.ok)]);
      const res = await bulkPost(validBody(), { 'x-site-restricted': 'true' });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Interactive user session required' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(getDeviceWithOrgCheck).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('rejects a body over the shared device cap with 400 and no state change', async () => {
      const res = await bulkPost(validBody({ deviceIds: Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) }));
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    // ---- #10119: the route dedups through the same helper the digest uses, so
    // two spellings of one device are one device — one lease, one audit row,
    // and a digest equal to the single-spelling set.
    it('#10119 treats two spellings of one device as one device', async () => {
      const HEX = 'abcdef12-3456-4789-8abc-def012345678';
      vi.mocked(getDeviceWithOrgCheck).mockImplementation(async (id: string) => row(id) as never);
      mockBulkTx([row(HEX)]);

      const res = await bulkPost({
        deviceIds: [HEX, HEX.toUpperCase()],
        reason: 'scheduled patching', durationHours: 2, stepUpGrant: GRANT,
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.succeeded).toHaveLength(1);
      expect(body.failed).toEqual([]);
      expect(validateStepUpGrant).toHaveBeenCalledWith(GRANT, expect.objectContaining({
        resourceDigest: maintenanceResourceDigest({ deviceIds: [HEX], reason: 'scheduled patching', durationHours: 2 }),
      }));
      const deviceAudits = vi.mocked(writeRouteAudit).mock.calls
        .map((call) => call[1] as any)
        .filter((r) => r.resourceId === HEX);
      expect(deviceAudits).toHaveLength(1);
    });

    it('is registered BEFORE /:id/maintenance so "bulk" is not read as a device id', async () => {
      stubLookups();
      mockMaintenanceTx(row(ids.ok));
      const res = await bulkPost(validBody(), { 'x-site-restricted': 'true' });
      // A 200 is half the proof: if /:id/maintenance shadowed this path, its
      // maintenanceModeSchema would 400 the bulk body before any lookup ran,
      // so the id assertion alone could not tell shadowing from success.
      expect(res.status).toBe(200);
      expect(vi.mocked(getDeviceWithOrgCheck).mock.calls.map((c) => c[0])).not.toContain('bulk');
    });
  });

  describe('POST /devices/:id/maintenance', () => {
    const deviceRow = (over: Record<string, unknown> = {}) => ({
      id: 'device-a', orgId: 'org-123', hostname: 'host-a', siteId: 'site-allowed',
      status: 'online', lastSeenAt: new Date(Date.now() - 60_000),
      maintenanceStartedAt: null, maintenanceUntil: null, maintenanceReason: null, maintenanceStartedBy: null,
      agentTokenHash: 'current-agent-hash', pendingTokenHash: 'pending-agent-hash',
      pendingWatchdogTokenHash: 'pending-watchdog-hash', pendingHelperTokenHash: 'pending-helper-hash',
      pendingTokenExpiresAt: new Date(Date.now() + 60_000), mtlsCertCfId: 'internal-cert-id',
      agentTokenSuspendedReason: 'internal-reason',
      ...over,
    });
    const enterBody = (over: Record<string, unknown> = {}) => JSON.stringify({
      enable: true, reason: 'scheduled patching', durationHours: 2, stepUpGrant: '11111111-1111-4111-8111-111111111111', ...over,
    });
    const post = (body: string, headers: Record<string, string> = {}) =>
      app.request('/devices/device-a/maintenance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token', ...headers },
        body,
      });

    // ---- T1: precondition. Without this every later RED could be an
    // "ENABLE_2FA is off in tests" artefact rather than a real gate.
    it('runs with ENABLE_2FA true and the REAL MFA gate (precondition for every case below)', async () => {
      const { ENABLE_2FA } = await import('../../routes/auth/schemas');
      expect(ENABLE_2FA).toBe(true);
      const { requireMfa, hasSatisfiedMfa, isInteractiveUserSession } = await import('../../middleware/auth');
      expect(vi.isMockFunction(requireMfa)).toBe(false);
      expect(hasSatisfiedMfa({ token: { mfa: false } } as never)).toBe(false);
      expect(isInteractiveUserSession({ principal: { kind: 'api_key' } } as never)).toBe(false);
    });

    // ---- T2: non-assured session denied, zero writes.
    it('denies entry from a session that has not satisfied MFA, with no state change', async () => {
      authState.mfa = false;
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow() as never);
      const res = await post(enterBody());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    // ---- T3: grant required; missing and stale are indistinguishable.
    it('denies entry with no step-up grant, with no state change', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow() as never);
      const res = await post(enterBody({ stepUpGrant: undefined }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });

    it('denies entry with a stale or mismatched grant, indistinguishably from a missing one', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow() as never);
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(false);
      const res = await post(enterBody());
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    // ---- T4: happy path (this REPLACES "enables maintenance mode for eligible
    // devices" and asserts strictly more: the grant binding and the audit).
    it('enters maintenance with a valid grant, consuming it with the exact binding, and audits actor/reason/window', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow() as never);
      const { captured, calls } = mockMaintenanceTx(deviceRow());
      const res = await post(enterBody());
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ success: true, action: 'enable' });
      expect(body.maintenance).toMatchObject({ reason: 'scheduled patching' });
      expect(body.device).not.toHaveProperty('agentTokenHash');
      expect(body.device).not.toHaveProperty('pendingTokenHash');
      expect(body.device).not.toHaveProperty('pendingWatchdogTokenHash');
      expect(body.device).not.toHaveProperty('pendingHelperTokenHash');
      expect(body.device).not.toHaveProperty('pendingTokenExpiresAt');
      expect(body.device).not.toHaveProperty('mtlsCertCfId');
      expect(body.device).not.toHaveProperty('agentTokenSuspendedReason');
      expect(calls).toEqual(['select-for-update', 'update']);
      expect(captured[0]).toMatchObject({ status: 'maintenance', maintenanceReason: 'scheduled patching', maintenanceStartedBy: 'user-123' });
      expect(consumeStepUpGrant).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', {
        userId: 'user-123',
        operation: 'device_maintenance',
        authEpoch: 1,
        mfaEpoch: 1,
        sid: 'sid-1',
        resourceDigest: maintenanceResourceDigest({ deviceIds: ['device-a'], reason: 'scheduled patching', durationHours: 2 }),
      });
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.maintenance.enable',
        details: expect.objectContaining({ reason: 'scheduled patching', durationHours: 2, stepUp: 'grant' }),
      }));
    });

    // ---- #10119: an uppercase uuid in the path must bind, lease and audit the
    // CANONICAL id. Hex LETTERS are required: this file's other ids are
    // digit-only, and `toUpperCase()` on those is a no-op, so a case test built
    // on them would pass against unfixed code (*Quality review* rule 7).
    it('#10119 binds, leases and audits the canonical device id on an uppercase path', async () => {
      const HEX = 'abcdef12-3456-4789-8abc-def012345678';
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow({ id: HEX }) as never);
      const { captured, updateWheres } = mockMaintenanceTx(deviceRow({ id: HEX }));

      const res = await app.request(`/devices/${HEX.toUpperCase()}/maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: enterBody(),
      });

      expect(res.status).toBe(200);
      // The lookup still receives the RAW spelling — that is what resolves it.
      expect(getDeviceWithOrgCheck).toHaveBeenCalledWith(HEX.toUpperCase(), expect.anything());
      // Everything after the lookup uses device.id.
      const binding = {
        userId: 'user-123', operation: 'device_maintenance', authEpoch: 1, mfaEpoch: 1, sid: 'sid-1',
        resourceDigest: maintenanceResourceDigest({ deviceIds: [HEX], reason: 'scheduled patching', durationHours: 2 }),
      };
      expect(validateStepUpGrant).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', binding);
      expect(consumeStepUpGrant).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', binding);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resourceId: HEX }));
      expect(captured[0]).toMatchObject({ status: 'maintenance' });
      // The discriminating assertion. The digest folds case internally and the
      // audit reads the id off the returned row, so neither notices which
      // spelling the route used; the lease predicate does. Compile it.
      const { params } = new PgDialect().sqlToQuery(updateWheres[0] as never);
      expect(params).toContain(HEX);
      expect(params).not.toContain(HEX.toUpperCase());
    });

    // ---- T5: extension semantics.
    it('extends an ACTIVE lease from now (never compounding), keeping the original actor, and audits device.maintenance.extend', async () => {
      const originalStart = new Date(Date.now() - 3_600_000);
      const row = deviceRow({
        status: 'maintenance', maintenanceUntil: new Date(Date.now() + 3_600_000),
        maintenanceStartedAt: originalStart, maintenanceReason: 'old reason', maintenanceStartedBy: 'user-original',
      });
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(row as never);
      const { captured } = mockMaintenanceTx(row);
      const res = await post(enterBody({ reason: 'still patching' }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.action).toBe('extend');
      // now + 2h, not (now + 1h) + 2h
      expect(new Date(body.maintenance.until).getTime() - Date.now()).toBeGreaterThan(1.9 * 3_600_000);
      expect(new Date(body.maintenance.until).getTime() - Date.now()).toBeLessThan(2.1 * 3_600_000);
      expect(captured[0]).not.toHaveProperty('maintenanceStartedBy');
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.maintenance.extend',
        details: expect.objectContaining({ previousReason: 'old reason' }),
      }));
    });

    it('treats an EXPIRED lease as a fresh entry and still requires the grant', async () => {
      authState.mfa = false;
      const row = deviceRow({ status: 'maintenance', maintenanceUntil: new Date(Date.now() - 3_600_000), maintenanceStartedAt: new Date(Date.now() - 7_200_000), maintenanceReason: 'old', maintenanceStartedBy: 'user-original' });
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(row as never);
      const res = await post(enterBody());
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it.each(['quarantined', 'pending', 'updating'])(
      'refuses entry for a %s device with 409 MAINTENANCE_STATE_CONFLICT and no state change', async (status) => {
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow({ status }) as never);
        const res = await post(enterBody());
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: 'MAINTENANCE_STATE_CONFLICT' });
        expect(db.transaction).not.toHaveBeenCalled();
      });

    // ---- REPLACES "rejects maintenance mode changes for decommissioned devices"
    it('rejects maintenance mode changes for decommissioned devices, with no state change', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow({ status: 'decommissioned' }) as never);
      const res = await post(enterBody());
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
      // A request denied on AUTHORIZATION grounds must not burn the grant:
      // validate/consume sit after the device checks precisely so a technician
      // does not have to re-step-up because they aimed at the wrong device.
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });

    // ---- REPLACES "denies maintenance changes when site scope excludes the device"
    it('denies maintenance changes when site scope excludes the device, with no state change', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow({ siteId: 'site-denied' }) as never);
      const res = await post(enterBody(), { 'x-site-restricted': 'true' });
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });

    // ---- T6: consume race.
    it('returns 403 STEP_UP_REQUIRED and issues no UPDATE when the grant is consumed by a racing request', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow() as never);
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(false);
      const { calls } = mockMaintenanceTx(deviceRow());
      const res = await post(enterBody());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
      expect(calls).not.toContain('update');
    });

    // ---- T7: exit stays un-gated and truthful.
    it('exits maintenance without MFA or a grant and resolves status from FRESH liveness (offline)', async () => {
      authState.mfa = false;
      const row = deviceRow({ status: 'maintenance', lastSeenAt: new Date(Date.now() - 10 * 60_000), maintenanceUntil: new Date(Date.now() + 3_600_000), maintenanceStartedAt: new Date(Date.now() - 3_600_000), maintenanceReason: 'r', maintenanceStartedBy: 'user-123' });
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(row as never);
      const { captured } = mockMaintenanceTx(row);
      const res = await post(JSON.stringify({ enable: false }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ success: true, changed: true });
      expect(body.device).not.toHaveProperty('agentTokenHash');
      expect(body.device).not.toHaveProperty('pendingTokenHash');
      expect(body.device).not.toHaveProperty('pendingTokenExpiresAt');
      expect(body.device).not.toHaveProperty('mtlsCertCfId');
      expect(captured[0]).toMatchObject({ status: 'offline', maintenanceUntil: null });
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'device.maintenance.disable',
        details: expect.objectContaining({ resolvedStatus: 'offline', endedEarly: true }),
      }));
    });

    it('resolves a recently-seen device to online on exit', async () => {
      const row = deviceRow({ status: 'maintenance', lastSeenAt: new Date(Date.now() - 60_000), maintenanceUntil: new Date(Date.now() + 3_600_000), maintenanceStartedAt: new Date(Date.now() - 3_600_000), maintenanceReason: 'r', maintenanceStartedBy: 'user-123' });
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(row as never);
      const { captured } = mockMaintenanceTx(row);
      await post(JSON.stringify({ enable: false }));
      expect(captured[0]).toMatchObject({ status: 'online' });
    });

    it('is a 200 no-op with changed:false and NO audit row when there is nothing to end', async () => {
      const row = deviceRow({ status: 'online' });
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(row as never);
      const { calls } = mockMaintenanceTx(row);
      const res = await post(JSON.stringify({ enable: false }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ changed: false });
      expect(calls).not.toContain('update');
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    // ---- T8: body contract.
    it.each([
      ['missing reason', { enable: true, durationHours: 2 }],
      ['reason under 3 chars', { enable: true, reason: 'ab', durationHours: 2 }],
      ['durationHours 0', { enable: true, reason: 'scheduled patching', durationHours: 0 }],
      ['durationHours 169', { enable: true, reason: 'scheduled patching', durationHours: 169 }],
      ['unknown field on entry', { enable: true, reason: 'scheduled patching', durationHours: 2, sneaky: 1 }],
      ['durationHours on exit (strict)', { enable: false, durationHours: 2 }],
    ])('rejects %s with 400 and no state change', async (_label, body) => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(deviceRow() as never);
      const res = await post(JSON.stringify(body));
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    // ---- T9: machine-principal denial that does NOT depend on the MFA gate.
    it.each([[true], [false]])(
      'denies an api_key principal on ENTRY with ENABLE_2FA=%s, with no state change', async (twoFactorOn) => {
        // With ENABLE_2FA=false, hasSatisfiedMfa returns true for ANY context and
        // API-key contexts carry token:{} (routes/mcpServer.ts:2246) — so if the
        // interactive gate were removed, this case would 200. That is exactly why
        // it runs with 2FA OFF as well as on.
        enable2faState.value = twoFactorOn;
        authState.principalKind = 'api_key';
        // Faithful to the PRODUCTION shape: API-key/MCP-OAuth contexts are
        // built with `token: {}` (routes/mcpServer.ts:2246), i.e. no `mfa`
        // claim at all. That is what makes the ENABLE_2FA=false variant the
        // load-bearing one: hasSatisfiedMfa short-circuits to TRUE when 2FA is
        // off, so requireMfa() would ADMIT this caller and only the
        // interactive gate denies it.
        authState.mfa = false;
        authState.sid = undefined;
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(deviceRow() as never);
        const res = await post(enterBody());
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Interactive user session required' });
        expect(db.transaction).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
        expect(getDeviceWithOrgCheck).not.toHaveBeenCalled();
      });

    it.each([[true], [false]])(
      'denies an api_key principal on EXIT with ENABLE_2FA=%s, with no state change', async (twoFactorOn) => {
        enable2faState.value = twoFactorOn;
        authState.principalKind = 'api_key';
        authState.mfa = false;
        authState.sid = undefined;
        const res = await post(JSON.stringify({ enable: false }));
        expect(res.status).toBe(403);
        expect(db.transaction).not.toHaveBeenCalled();
      });

    it('denies an oauth_grant principal — acting FOR a user is not acting AS an interactive session', async () => {
      authState.principalKind = 'oauth_grant';
      authState.mfa = false;
      authState.sid = undefined;
      const res = await post(enterBody());
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('skips the grant requirement when ENABLE_2FA is off, and records stepUp: disabled_2fa', async () => {
      enable2faState.value = false;
      authState.mfa = false;
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(deviceRow() as never);
      mockMaintenanceTx(deviceRow());
      const res = await post(JSON.stringify({ enable: true, reason: 'scheduled patching', durationHours: 2 }));
      expect(res.status).toBe(200);
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({ stepUp: 'disabled_2fa' }),
      }));
    });
  });

  describe('GET /devices/:id/commands/:commandId', () => {
    it('requires devices.read before returning command details', async () => {
      const res = await app.request('/devices/device-a/commands/cmd-123', {
        headers: { Authorization: 'Bearer token', 'x-deny-read': 'true' }
      });

      expect(res.status).toBe(403);
      expect(getDeviceWithOrgCheck).not.toHaveBeenCalled();
    });

    it('returns a single command for the device', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online'
      } as never);

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'cmd-123',
              deviceId: 'device-a',
              type: 'script',
              status: 'sent',
              payload: {
                content: 'Write-Host secret',
                parameters: { password: 'hunter2' }
              },
              result: { status: 'completed', stdout: 'token=abc123' }
            }])
          })
        })
      } as never);

      const res = await app.request('/devices/device-a/commands/cmd-123', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe('cmd-123');
      expect(body.data.status).toBe('sent');
      expect(JSON.stringify(body.data)).not.toContain('Write-Host secret');
      expect(JSON.stringify(body.data)).not.toContain('hunter2');
      expect(JSON.stringify(body.data)).not.toContain('abc123');
    });

    it('passes through raw stdout for capture_pprof so profiles are retrievable (#2401)', async () => {
      const pprofStdout = JSON.stringify({
        capturedAt: '2026-07-12T10:00:00Z',
        heapProfileBase64: 'aGVhcC1wcm9maWxlLWJ5dGVz',
        heapProfileBytes: 2048,
      });

      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online'
      } as never);

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'cmd-pprof',
              deviceId: 'device-a',
              type: 'capture_pprof',
              status: 'completed',
              payload: { profile: 'heap' },
              result: { status: 'completed', stdout: pprofStdout }
            }])
          })
        })
      } as never);

      const res = await app.request('/devices/device-a/commands/cmd-pprof', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.result.stdout).toBe(pprofStdout);
    });
  });

  describe('script commands in both history answers', () => {
    const row = {
      id: 'cmd-s', deviceId: 'device-a', type: 'script', status: 'failed',
      payload: { scriptId: 's-1', parameters: { path: 'C:/Temp' } },
      result: { status: 'failed', exitCode: 3, error: 'boom' },
    };
    const read = async (path: string, headers: Record<string, string>) => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online' } as never);
      const page = { orderBy: () => ({ limit: () => ({ offset: async () => [row] }) }), limit: async () => [row] };
      if (path === '') vi.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: async () => [{ count: 1 }] }) } as never);
      vi.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: () => page }) } as never);
      const res = await app.request(`/devices/device-a/commands${path}`, { headers: { Authorization: 'Bearer token', ...headers } });
      expect(res.status).toBe(200);
      const { data } = await res.json();
      return Array.isArray(data) ? data[0] : data;
    };

    it.each([['the list', ''], ['the single command', '/cmd-s']])('%s gives parameters and failure text to script readers only', async (_label, path) => {
      const limited = await read(path, {});
      expect(limited.payload).toMatchObject({ scriptId: 's-1', parameters: null });
      expect(limited.result).toMatchObject({ status: 'failed', exitCode: 3, error: null });

      const full = await read(path, { 'x-script-reader': 'true' });
      expect(full.payload.parameters).toEqual({ path: 'C:/Temp' });
      expect(full.result.error).toBe('boom');
    });
  });

  describe('the names of the scripts in the list', () => {
    const script = (id: string, scriptId: unknown) => ({ id, deviceId: 'device-a', type: 'script', status: 'pending', payload: { scriptId, executionId: `run-${id}` }, result: null });
    const S1 = '33333333-3333-3333-3333-333333333331';
    const S2 = '33333333-3333-3333-3333-333333333332';
    /** The list with these rows; `named` is what the database gives for the scripts. */
    const list = async (rows: unknown[], headers: Record<string, string>, named: unknown[] = []) => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: 'device-a', orgId: 'org-123', hostname: 'host-a', status: 'online' } as never);
      const where = vi.fn(async (_condition: unknown) => named);
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: () => ({ where: async () => [{ count: rows.length }] }) } as never)
        .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: async () => rows }) }) }) }) } as never)
        .mockReturnValueOnce({ from: () => ({ where }) } as never);
      const res = await app.request('/devices/device-a/commands?status=pending', { headers: { Authorization: 'Bearer token', ...headers } });
      expect(res.status).toBe(200);
      return { data: (await res.json()).data as Array<Record<string, unknown>>, where };
    };
    const reader = { 'x-script-reader': 'true' };

    it('come from one read for all rows, in the order of the list', async () => {
      const { data, where } = await list(
        [script('1', S1), { ...script('2', null), type: 'reboot', payload: {} }, script('3', S2), script('4', S1)],
        reader,
        [{ id: S2, name: 'Collect logs' }, { id: S1, name: 'Clean temp files' }],
      );
      expect(data.map((row) => [row.id, row.scriptName])).toEqual([['1', 'Clean temp files'], ['2', undefined], ['3', 'Collect logs'], ['4', 'Clean temp files']]);
      expect(where).toHaveBeenCalledTimes(1);
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    it('are neither read nor sent without scripts:read', async () => {
      const { data, where } = await list([script('1', S1)], {}, [{ id: S1, name: 'Clean temp files' }]);
      expect(data[0]).not.toHaveProperty('scriptName');
      expect(where).not.toHaveBeenCalled();
    });

    it('are left out for a script that is not there for this person, and asked for only with an id the database takes', async () => {
      const { data } = await list([script('1', S1)], reader, []);
      expect(data[0]).not.toHaveProperty('scriptName');
      const odd = await list([script('1', 'not-an-id'), script('2', undefined), { ...script('3', S1), payload: null }], reader);
      expect(odd.data.every((row) => !('scriptName' in row))).toBe(true);
      expect(odd.where).not.toHaveBeenCalled();
    });
  });

  describe('GET /devices/:id/commands', () => {
    it('keeps capture_pprof stdout redacted in the LIST endpoint (no raw pass-through)', async () => {
      // The raw stdout pass-through is deliberately scoped to the
      // single-command GET; history pages must never balloon by megabytes of
      // base64 per capture_pprof row (#2401).
      const pprofStdout = JSON.stringify({
        heapProfileBase64: 'aGVhcC1wcm9maWxlLWJ5dGVz',
        heapProfileBytes: 2048,
      });

      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online'
      } as never);

      vi.mocked(db.select)
        // count query
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as never)
        // page query
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([{
                    id: 'cmd-pprof',
                    deviceId: 'device-a',
                    type: 'capture_pprof',
                    status: 'completed',
                    payload: { profile: 'heap' },
                    result: { status: 'completed', stdout: pprofStdout }
                  }])
                })
              })
            })
          })
        } as never);

      const res = await app.request('/devices/device-a/commands', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].result.stdout).toContain('stdout omitted');
      expect(JSON.stringify(body)).not.toContain('aGVhcC1wcm9maWxlLWJ5dGVz');
    });

    it('denies command history when the device is outside the caller site restriction', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        siteId: 'site-denied',
        status: 'online'
      } as never);

      const res = await app.request('/devices/device-a/commands', {
        headers: { Authorization: 'Bearer token', 'x-site-restricted': 'true' }
      });

      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    // #5128 — the device page's "Queued actions" section reads
    // ?status=pending; anything not in the known set is a 400 rather than a
    // silently empty list.
    it('list: ?status=pending filters, and an unknown status is a 400', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online',
      } as never);

      vi.mocked(db.select)
        // count query
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }]),
          }),
        } as never)
        // page query
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([{
                    id: 'cmd-pending',
                    deviceId: 'device-a',
                    type: 'reboot',
                    status: 'pending',
                    payload: {},
                    result: null,
                  }]),
                }),
              }),
            }),
          }),
        } as never);

      const res = await app.request('/devices/device-a/commands?status=pending', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe('pending');

      // An unrecognized status value is a 400 — validated BEFORE the device
      // lookup, so no getDeviceWithOrgCheck mock is needed for this call.
      const badRes = await app.request('/devices/device-a/commands?status=bogus', {
        headers: { Authorization: 'Bearer token' },
      });
      expect(badRes.status).toBe(400);
    });
  });

  describe('POST /devices/:id/commands/:commandId/cancel', () => {
    const DEVICE_ID = 'device-a';
    const COMMAND_ID = 'cmd-pending-1';

    // #5128 review round 2 — the read, the CAS and the propagation now run in
    // ONE `db.transaction`, so the rig drives `tx.select` / `tx.update` rather
    // than the ambient db. `txSelect`/`txUpdate` are exposed so the CAS-lost
    // branch can assert the propagator was never reached.
    let txSelect = vi.fn();
    let txUpdate = vi.fn();
    let txHandle: unknown = null;

    const rigCancelTransaction = (opts: {
      existing?: Record<string, unknown> | undefined;
      updated?: { id: string } | undefined;
    }) => {
      txSelect = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(opts.existing ? [opts.existing] : []),
          }),
        }),
      });
      // The flip + hooks live in cancelDeviceCommands (#9719); `txUpdate` is
      // kept as the "was a flip attempted" probe the assertions below use.
      txUpdate = vi.mocked(cancelDeviceCommands);
      txUpdate.mockReset();
      txUpdate.mockResolvedValue(
        opts.updated ? [{ id: opts.updated.id, type: 'reboot', payload: null }] : [],
      );
      txHandle = { select: txSelect };
      vi.mocked(db.transaction).mockImplementation(async (cb: any) => cb(txHandle));
    };

    beforeEach(() => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: DEVICE_ID,
        orgId: 'org-123',
        hostname: 'host-a',
        status: 'online',
      } as never);
    });

    it('cancel: flips a pending command to cancelled, propagating on the SAME transaction', async () => {
      rigCancelTransaction({
        existing: { id: COMMAND_ID, type: 'reboot', payload: {}, status: 'pending' },
        updated: { id: COMMAND_ID },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/commands/${COMMAND_ID}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: COMMAND_ID, status: 'cancelled' });
      // A crash between the flip and the propagation would otherwise leave a
      // cancelled command owning a still-`pending` script_executions /
      // deployment_results row that nothing ever revisits.
      expect(cancelDeviceCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          executor: txHandle,
          result: expect.objectContaining({ reason: 'user_cancelled' }),
        }),
      );
    });

    it('cancel: a session that has not satisfied MFA is refused with no state change', async () => {
      authState.mfa = false;
      rigCancelTransaction({
        existing: { id: COMMAND_ID, type: 'reboot', payload: {}, status: 'pending' },
        updated: { id: COMMAND_ID },
      });
      const res = await app.request(`/devices/${DEVICE_ID}/commands/${COMMAND_ID}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(cancelDeviceCommands).not.toHaveBeenCalled();
    });

    it('cancel: refuses episode-owned isolation and directs the operator to Release', async () => {
      rigCancelTransaction({ existing: { id: COMMAND_ID, type: 'execute_containment', payload: { actionType: 'network_isolation' }, status: 'pending' }, updated: { id: COMMAND_ID } });
      isolationOwner.mockResolvedValueOnce({ id: 'episode' });
      const res = await app.request(`/devices/${DEVICE_ID}/commands/${COMMAND_ID}/cancel`, { method: 'POST', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Use Release to release this network isolation' });
      expect(cancelDeviceCommands).not.toHaveBeenCalled();
    });

    it('cancel: 409s when the command is not pending', async () => {
      rigCancelTransaction({ existing: { id: COMMAND_ID, type: 'reboot', payload: {}, status: 'sent' } });

      const res = await app.request(`/devices/${DEVICE_ID}/commands/${COMMAND_ID}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.status).toBe('sent');
      expect(txUpdate).not.toHaveBeenCalled();
      expect(cancelDeviceCommands).not.toHaveBeenCalled();
    });

    it('cancel: 409s and does NOT propagate when the CAS loses the race', async () => {
      // The SELECT saw `pending`, but the agent claimed the row before the
      // UPDATE landed. That command is now being DELIVERED — terminalising its
      // owning script execution would cancel work about to run on the machine.
      rigCancelTransaction({
        existing: { id: COMMAND_ID, type: 'script', payload: { executionId: 'exec-1' }, status: 'pending' },
        updated: undefined,
      });

      const res = await app.request(`/devices/${DEVICE_ID}/commands/${COMMAND_ID}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Command is not pending' });
      expect(txUpdate).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('cancel: 404s for a command belonging to another device', async () => {
      // The lookup scopes the SELECT to (commandId AND deviceId), so a
      // command that belongs to a different device simply isn't found.
      rigCancelTransaction({ existing: undefined });

      const res = await app.request(`/devices/${DEVICE_ID}/commands/${COMMAND_ID}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
      expect(txUpdate).not.toHaveBeenCalled();
      expect(cancelDeviceCommands).not.toHaveBeenCalled();
      expect(deviceCommandsInCurrentOrg).toHaveBeenCalledWith(expect.objectContaining({ id: DEVICE_ID }));
    });
  });

  describe('POST /devices/:id/commands/:commandId/mark-failed (#8296)', () => {
    const DEVICE_ID = 'device-a';
    const COMMAND_ID = 'cmd-sent-1';
    const url = `/devices/${DEVICE_ID}/commands/${COMMAND_ID}/mark-failed`;
    const post = (headers: Record<string, string> = {}) =>
      app.request(url, { method: 'POST', headers: { Authorization: 'Bearer token', ...headers } });

    let txUpdate = vi.fn();
    let txSet = vi.fn();

    const rig = (opts: {
      existing?: Record<string, unknown> | undefined;
      updated?: { id: string } | undefined;
    }) => {
      const txSelect = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(opts.existing ? [opts.existing] : []),
          }),
        }),
      });
      txSet = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue(opts.updated ? [opts.updated] : []),
        }),
      });
      txUpdate = vi.fn().mockReturnValue({ set: txSet });
      vi.mocked(db.transaction).mockImplementation(async (cb: any) => cb({ select: txSelect, update: txUpdate }));
    };

    const stale = () => new Date(Date.now() - MARK_FAILED_MIN_AGE_MS - 60_000);

    beforeEach(() => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: DEVICE_ID,
        orgId: 'org-123',
        siteId: 'site-allowed',
        hostname: 'host-a',
        status: 'online',
      } as never);
    });

    it('a session that has not satisfied MFA is refused with no state change', async () => {
      authState.mfa = false;
      rig({
        existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: stale() },
        updated: { id: COMMAND_ID },
      });
      const res = await post();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(txUpdate).not.toHaveBeenCalled();
    });

    it('waits ten minutes before a sent command can be marked failed', () => {
      expect(MARK_FAILED_MIN_AGE_MS).toBe(10 * 60 * 1000);
    });

    it('fails a stale sent command with a reopenable server-timeout result, propagates, and audits', async () => {
      const executedAt = stale();
      rig({
        existing: { id: COMMAND_ID, type: 'install_patches', payload: { patchJobId: 'pj-1' }, status: 'sent', executedAt },
        updated: { id: COMMAND_ID },
      });

      const res = await post();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: COMMAND_ID, status: 'failed' });

      const set = txSet.mock.calls[0]![0] as Record<string, any>;
      expect(set.status).toBe('failed');
      // The reopen marker: a late REAL result from the agent must still win
      // over the operator's verdict (commandAcceptsAgentResultCondition keys on
      // result.status='timeout' AND timedOutBy IS NOT NULL).
      expect(set.result).toMatchObject({
        status: 'timeout',
        timedOutBy: 'server',
        reason: 'operator_marked_failed',
        markedFailedBy: 'user-123',
      });
      expect(typeof set.result.error).toBe('string');

      expect(propagateTimedOutDeviceCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          commandId: COMMAND_ID,
          payload: { patchJobId: 'pj-1' },
          kind: 'timeout',
          commandType: 'install_patches',
          deviceId: DEVICE_ID,
        }),
      );
      // The automation ledger opens its own system-scope connection; doing that
      // while this request still holds its transaction deadlocks the pool
      // (#1105), and a rolled-back mark must not time the action out. So it
      // is deferred until the request's transaction commits.
      expect(applyAutomationActionTerminal).not.toHaveBeenCalled();
      expect(runAfterDbContextCommit).toHaveBeenCalledTimes(1);
      await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<void>)();
      // Same ledger transition as a reaper timeout, so a late real result can
      // still repair the automation action (REAL_TERMINAL_SOURCES repair path).
      expect(applyAutomationActionTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ commandId: COMMAND_ID, source: 'reaper', terminalStatus: 'timed_out' }),
      );
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: 'org-123',
          action: 'device.command.mark_failed',
          resourceType: 'device_command',
          resourceId: COMMAND_ID,
          resourceName: 'install_patches',
          details: expect.objectContaining({ deviceId: DEVICE_ID, commandType: 'install_patches' }),
        }),
      );
    });

    it('does not swallow a propagation fault: the request fails (and its transaction rolls back) with no audit', async () => {
      rig({
        existing: { id: COMMAND_ID, type: 'script', payload: { executionId: 'exec-1' }, status: 'sent', executedAt: stale() },
        updated: { id: COMMAND_ID },
      });
      vi.mocked(propagateTimedOutDeviceCommand).mockRejectedValueOnce(new Error('db down'));

      const res = await post();

      expect(res.status).toBe(500);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('409s TOO_RECENT for a sent command younger than ten minutes, without writing', async () => {
      rig({
        existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: new Date(Date.now() - 60_000) },
      });

      const res = await post();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('TOO_RECENT');
      expect(typeof body.eligibleAt).toBe('string');
      expect(txUpdate).not.toHaveBeenCalled();
      expect(propagateTimedOutDeviceCommand).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it.each(['pending', 'completed', 'failed', 'cancelled'])('409s NOT_SENT for a %s command', async (status) => {
      rig({ existing: { id: COMMAND_ID, type: 'reboot', payload: {}, status, executedAt: stale() } });

      const res = await post();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('NOT_SENT');
      expect(body.status).toBe(status);
      expect(txUpdate).not.toHaveBeenCalled();
      expect(propagateTimedOutDeviceCommand).not.toHaveBeenCalled();
    });

    it('a legacy sent row with no executed_at is aged from created_at, like the reaper does', async () => {
      rig({
        existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: null, createdAt: stale() },
        updated: { id: COMMAND_ID },
      });

      const res = await post();

      expect(res.status).toBe(200);
      expect(txUpdate).toHaveBeenCalledTimes(1);
    });

    it('a legacy sent row with no executed_at and a recent created_at is TOO_RECENT, with a reachable eligibleAt', async () => {
      const createdAt = new Date(Date.now() - 60_000);
      rig({ existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: null, createdAt } });

      const res = await post();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('TOO_RECENT');
      expect(body.eligibleAt).toBe(new Date(createdAt.getTime() + MARK_FAILED_MIN_AGE_MS).toISOString());
      expect(txUpdate).not.toHaveBeenCalled();
    });

    it('is refused just under ten minutes and allowed at ten', async () => {
      rig({
        existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: new Date(Date.now() - MARK_FAILED_MIN_AGE_MS + 5_000) },
      });
      expect((await post()).status).toBe(409);

      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: DEVICE_ID, orgId: 'org-123', siteId: 'site-allowed', hostname: 'host-a', status: 'online',
      } as never);
      rig({
        existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: new Date(Date.now() - MARK_FAILED_MIN_AGE_MS) },
        updated: { id: COMMAND_ID },
      });
      expect((await post()).status).toBe(200);
    });

    it('409s and does NOT propagate or audit when the CAS loses (the result landed first)', async () => {
      rig({
        existing: { id: COMMAND_ID, type: 'script', payload: { executionId: 'exec-1' }, status: 'sent', executedAt: stale() },
        updated: undefined,
      });

      const res = await post();

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('NOT_SENT');
      expect(txUpdate).toHaveBeenCalledTimes(1);
      expect(propagateTimedOutDeviceCommand).not.toHaveBeenCalled();
      expect(applyAutomationActionTerminal).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('404s for a command that is not on this device', async () => {
      rig({ existing: undefined });

      const res = await post();

      expect(res.status).toBe(404);
      expect(txUpdate).not.toHaveBeenCalled();
    });

    it('403s when the caller cannot access the device site', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockReset().mockResolvedValueOnce({
        id: DEVICE_ID,
        orgId: 'org-123',
        siteId: 'site-denied',
        hostname: 'host-a',
        status: 'online',
      } as never);
      rig({ existing: { id: COMMAND_ID, type: 'install_patches', payload: {}, status: 'sent', executedAt: stale() } });

      const res = await post({ 'x-site-restricted': 'true' });

      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  describe('POST /devices/:id/auto-update', () => {
    const deviceId = '11111111-1111-4111-8111-111111111111';
    const send = (enabled = true) => app.request(`/devices/${deviceId}/auto-update`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });

    it.each(['delivered', 'cancelled', 'indeterminate'] as const)(
      'commits before delivering and returns the real %s outcome', async (delivery) => {
        const events: string[] = [];
        const command = { id: 'cmd-auto-update', deviceId, type: 'set_auto_update', status: 'pending', createdAt: new Date() };
        const deliverBy = new Date();
        const cancelReason = delivery === 'cancelled' ? 'requester_inactive' : undefined;
        const deliver = vi.fn(async () => {
          events.push('deliver');
          return { ok: true as const, command, delivery, deliverBy, ...(cancelReason ? { cancelReason } : {}) };
        });
        vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
          events.push('begin');
          const result = await fn();
          events.push('commit');
          return result;
        });
        vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'online' } as never);
        dispatchDeviceCommandMock.mockImplementationOnce(async () => {
          events.push('prepare');
          return { ok: true, command, delivery: 'queued_live', deliverBy, deliver };
        });
        vi.mocked(writeRouteAudit).mockImplementationOnce(() => { events.push('audit'); });
        try {
          const response = await send();
          expect(response.status).toBe(201);
          expect(await response.json()).toMatchObject({ id: command.id, delivery, ...(cancelReason ? { cancelReason } : {}) });
          expect(dispatchDeviceCommandMock).toHaveBeenCalledWith({
            deviceId, type: 'set_auto_update', payload: { enabled: true }, userId: 'user-123', deferDelivery: true,
          });
          expect(events).toEqual(['begin', 'prepare', 'commit', 'deliver', 'audit']);
          expect(deliver).toHaveBeenCalledOnce();
          expect(writeRouteAudit).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              action: 'device.auto_update.set',
              details: expect.objectContaining({ delivery, ...(cancelReason ? { cancelReason } : {}) }),
            }),
          );
        } finally {
          vi.mocked(withDbAccessContext).mockReset().mockImplementation(async (_ctx, fn) => fn());
        }
      },
    );

    it.each(['queued_offline', 'queued_live'] as const)('preserves %s without a delivery continuation', async (delivery) => {
      const command = { id: 'cmd-auto-update', deviceId, type: 'set_auto_update', status: 'pending', createdAt: new Date() };
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'offline' } as never);
      dispatchDeviceCommandMock.mockImplementationOnce(async () => ({ ok: true, command, delivery, deliverBy: new Date() }));
      const response = await send(false);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ id: command.id, delivery });
      expect(dispatchDeviceCommandMock).toHaveBeenCalledWith(expect.objectContaining({ payload: { enabled: false }, deferDelivery: true }));
    });

    it('never delivers or audits when the command transaction fails to commit', async () => {
      const deliver = vi.fn();
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'online' } as never);
      dispatchDeviceCommandMock.mockImplementationOnce(async () => ({
        ok: true,
        command: { id: 'cmd-auto-update', deviceId, type: 'set_auto_update', status: 'pending', createdAt: new Date() },
        delivery: 'queued_live', deliverBy: new Date(), deliver,
      }));
      vi.mocked(withDbAccessContext).mockImplementation(async (_ctx, fn) => {
        await fn();
        throw new Error('commit failed');
      });
      try {
        expect((await send()).status).toBe(500);
        expect(deliver).not.toHaveBeenCalled();
        expect(writeRouteAudit).not.toHaveBeenCalled();
      } finally {
        vi.mocked(withDbAccessContext).mockReset().mockImplementation(async (_ctx, fn) => fn());
      }
    });

    it('returns a trust denial without inserting an auto-update command', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a', orgId: 'org-123', hostname: 'test-host', status: 'online',
      } as never);
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(
        new TrustDeniedError('TRUST_PROBATION', 'Partner verification is required.', 'device-a', 'set_auto_update'),
      );

      const res = await app.request('/devices/device-a/auto-update', {
        method: 'POST',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'TRUST_PROBATION', capability: 'device_execute' });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('queues set_auto_update command when enabled=true', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        hostname: 'test-host',
        status: 'online'
      } as never);

      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: true,
        command: {
          id: 'cmd-456',
          deviceId: 'device-a',
          type: 'set_auto_update',
          status: 'pending',
          createdAt: new Date(),
        },
        delivery: 'delivered',
        deliverBy: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });

      const res = await app.request('/devices/device-a/auto-update', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ enabled: true })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('cmd-456');
      expect(body.deviceId).toBe('device-a');
      expect(body.type).toBe('set_auto_update');
      expect(body.status).toBe('pending');
      expect(body.createdAt).toBeDefined();  // Date handling in response
      expect(dispatchDeviceCommandMock).toHaveBeenCalled();
    });

    it('rejects command for decommissioned device', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        status: 'decommissioned'
      } as never);

      const res = await app.request('/devices/device-a/auto-update', {
        method: 'POST',
        headers: { 
          Authorization: 'Bearer token',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ enabled: true })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('decommissioned');

    });

    it('denies auto-update commands when site scope excludes the device', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-a',
        orgId: 'org-123',
        siteId: 'site-denied',
        status: 'online'
      } as never);

      const res = await app.request('/devices/device-a/auto-update', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'x-site-restricted': 'true',
        },
        body: JSON.stringify({ enabled: true })
      });

      expect(res.status).toBe(403);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it("answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: deviceId, orgId: 'org-123', status: 'online' } as never);
      dispatchDeviceCommandMock.mockResolvedValueOnce({
        ok: false, code: 'tenant_inactive', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      } as never);

      const res = await send();

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });
});
