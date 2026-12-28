import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';

const {
  authMiddlewareMock,
  requireScopeMock,
  requirePermissionMock,
  requireMfaMock,
  assertDeviceExecuteAllowedMock,
} = vi.hoisted(() => ({
  authMiddlewareMock: vi.fn(),
  requireScopeMock: vi.fn(() => async (_c: any, next: any) => next()),
  // Production `requirePermission` ALWAYS populates `permissions`; the
  // canAccessDeviceSite helper fails closed when it is absent (T10), so the
  // mock must mirror that with an unrestricted context.
  requirePermissionMock: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    c.set('permissions', {
      permissions: [{ resource, action }],
      partnerId: null,
      orgId: ORG_ID,
      roleId: 'role-1',
      scope: 'organization',
    });
    return next();
  }),
  requireMfaMock: vi.fn(() => async (_c: any, next: any) => next()),
  assertDeviceExecuteAllowedMock: vi.fn(),
}));

// Devices parked in a holding org, by id. The helper's query is proven against
// Postgres in parkedCommandDelivery.integration.test.ts.
const parkedDeviceIds = vi.hoisted(() => new Set<string>());
vi.mock('../../services/unassignedPool/deliveryEligibility', async () => {
  const actual = await vi.importActual<typeof import('../../services/unassignedPool/deliveryEligibility')>(
    '../../services/unassignedPool/deliveryEligibility',
  );
  return {
    ...actual,
    assertCommandDeliverable: vi.fn(async (_reader: unknown, input: { deviceId: string; commandType: string }) => {
      if (!actual.isParkedDeliverableCommandType(input.commandType) && parkedDeviceIds.has(input.deviceId)) {
        throw new actual.ParkedDeviceCommandRefusedError(input.deviceId, input.commandType);
      }
    }),
  };
});

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: authMiddlewareMock,
  requireScope: requireScopeMock,
  requirePermission: requirePermissionMock,
  requireMfa: requireMfaMock,
}));

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getDeviceWithOrgCheck: vi.fn(),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/partnerTrust.commands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/partnerTrust.commands')>()),
  assertDeviceExecuteAllowed: assertDeviceExecuteAllowedMock,
}));

import { db } from '../../db';
import { getDeviceWithOrgCheck } from './helpers';
import { writeRouteAudit } from '../../services/auditEvents';
import { actuateElevationRoutes } from './actuateElevation';
import { tenantStateByDevice } from '../../__tests__/tenantWorkFixture';
import { organizations, partners } from '../../db/schema';

// Snapshot gate registration BEFORE beforeEach's clearAllMocks. Same
// pattern as moveOrg.test.ts — middleware factories run at module-import
// time so by the first test the calls are already captured.
const registeredScopeCalls: string[][] = (
  requireScopeMock.mock.calls as unknown as unknown[][]
).map((c) => c.flat().map((v) => String(v)));
const registeredPermResources: string[] = (
  requirePermissionMock.mock.calls as unknown as unknown[][]
).map((c) => c.map((v) => String(v)).join(':'));
const registeredMfaCallCount = requireMfaMock.mock.calls.length;

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ELEVATION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const SAMPLE_DEVICE = {
  id: DEVICE_ID,
  orgId: ORG_ID,
  siteId: null,
  hostname: 'host-1',
  status: 'online' as const,
};

const SAMPLE_ELEVATION = {
  id: ELEVATION_ID,
  deviceId: DEVICE_ID,
  orgId: ORG_ID,
  status: 'approved' as const,
};

function setAuth() {
  authMiddlewareMock.mockImplementation((c: any, next: any) => {
    c.set('auth', {
      user: { id: USER_ID, email: 't@example.com' },
      scope: 'partner',
      orgId: ORG_ID,
      canAccessOrg: () => true,
    });
    return next();
  });
}

/**
 * Rig the transactional flow inside actuateElevation.ts.
 *
 * Options:
 *   - elevationRow: what tx.select(...).limit(1) returns. null = empty array
 *     (not_found path).
 *   - casWins: if true (default), the UPDATE returning() yields a row;
 *     if false, returns [] (race_lost path).
 *   - commandRow: the row returned by tx.insert(deviceCommands).returning().
 *
 * Returns:
 *   - commandValues: the values mock attached to deviceCommands inserts (last call wins)
 *   - auditInsertCalls: array of {table:'elevationAudit', values: <object>}
 *     so tests can assert which audit rows were written and with what details.
 */
function rigTransaction(opts: {
  elevationRow: typeof SAMPLE_ELEVATION | null;
  casWins?: boolean;
  commandRow?: Record<string, unknown>;
  // Second select in the happy path: the best-effort pam_rule_id -> name
  // lookup (#4913). Only reached when elevationRow.metadata.pam_rule_id is
  // a string; defaults to "no matching rule" (empty result set).
  pamRuleRow?: Record<string, unknown> | null;
  // The tenant rows the transaction reads (and locks) before the CAS.
  // Default: an active organization under an active partner.
  tenantOrgRow?: { status: string; partnerId: string; deletedAt: Date | null } | null;
  tenantPartnerRow?: { status: string; deletedAt: Date | null } | null;
}) {
  const commandValues = vi.fn();
  const auditInsertCalls: Array<{ values: Record<string, unknown> }> = [];
  const updateSetCalls: Array<Record<string, unknown>> = [];
  // Every organizations / partners read inside the transaction, in order,
  // with the row-lock mode it took (null = no lock).
  const tenantReads: Array<{ table: 'organizations' | 'partners'; lock: string | null }> = [];
  const orgRow = opts.tenantOrgRow === undefined
    ? { status: 'active', partnerId: 'partner-1', deletedAt: null }
    : opts.tenantOrgRow;
  const partnerRow = opts.tenantPartnerRow === undefined
    ? { status: 'active', deletedAt: null }
    : opts.tenantPartnerRow;
  const tenantChain = (table: 'organizations' | 'partners', row: unknown) => ({
    where: vi.fn(() => ({
      limit: vi.fn(() => {
        const rows = row ? [row] : [];
        const read = { table, lock: null as string | null };
        tenantReads.push(read);
        const result: any = Promise.resolve(rows);
        result.for = vi.fn((mode: string) => {
          read.lock = mode;
          return Promise.resolve(rows);
        });
        return result;
      }),
    })),
  });

  vi.mocked(db.transaction).mockImplementation(async (cb: any) => {
    // The route issues at most two `tx.select(...)` calls: the elevation
    // row (with LEFT JOINs for requester/approver display names, chained
    // via .leftJoin(...).leftJoin(...).where(...).limit(...)), then
    // optionally the pam-rule name lookup (.from(...).where(...).limit(...),
    // no join). Call order is what distinguishes them here, since the mock
    // doesn't introspect which table/condition was passed.
    let selectCallCount = 0;
    const tx: any = {
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => {
          if (table === organizations) return tenantChain('organizations', orgRow);
          if (table === partners) return tenantChain('partners', partnerRow);
          selectCallCount += 1;
          const isElevationSelect = selectCallCount === 1;
          const rows = isElevationSelect
            ? (opts.elevationRow ? [opts.elevationRow] : [])
            : (opts.pamRuleRow ? [opts.pamRuleRow] : []);
          const limit = vi.fn().mockResolvedValue(rows);
          const chain: any = {
            leftJoin: vi.fn(() => chain),
            where: vi.fn(() => ({ limit })),
          };
          return chain;
        }),
      })),
      update: vi.fn(() => ({
        set: vi.fn((vals: Record<string, unknown>) => {
          updateSetCalls.push(vals);
          return {
            where: vi.fn(() => ({
              returning: vi
                .fn()
                .mockResolvedValue(opts.casWins === false ? [] : [{ id: ELEVATION_ID }]),
            })),
          };
        }),
      })),
      // tx.insert is shared by deviceCommands inserts and elevationAudit inserts.
      // The route inserts elevationAudit with a different shape (no .returning())
      // and deviceCommands with .returning(). We resolve both by exposing both
      // chains and recording the values payload so tests can inspect.
      insert: vi.fn((tableRef: unknown) => {
        // The mocked schema/imports below give us identifiable table refs.
        // For the audit table, the chain is .values(...).then-able (no returning).
        // For deviceCommands the chain is .values(...).returning().
        return {
          values: vi.fn((vals: Record<string, unknown>) => {
            // Heuristic: deviceCommands rows carry `type` + `payload`, audit
            // rows carry `eventType`. Use that to bucket.
            if ((vals as any).eventType !== undefined) {
              auditInsertCalls.push({ values: vals });
              return Promise.resolve();
            }
            commandValues(vals);
            return {
              returning: vi
                .fn()
                .mockResolvedValue([
                  opts.commandRow ?? {
                    id: 'cmd-default',
                    deviceId: DEVICE_ID,
                    type: 'actuate_elevation',
                    status: 'pending',
                    createdAt: new Date(),
                  },
                ]),
            };
          }),
        };
      }),
    };
    return cb(tx);
  });

  return { commandValues, auditInsertCalls, updateSetCalls, tenantReads };
}

describe('POST /devices/:id/actuate-elevation', () => {
  let app: Hono;
  let savedPamEnv: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: enable the PAM actuator so existing tests continue to pass.
    savedPamEnv = process.env.PAM_ACTUATOR_ENABLED;
    process.env.PAM_ACTUATOR_ENABLED = 'true';
    assertDeviceExecuteAllowedMock.mockResolvedValue(undefined);
    setAuth();
    app = new Hono();
    app.route('/devices', actuateElevationRoutes);
  });

  afterEach(() => {
    if (savedPamEnv === undefined) {
      delete process.env.PAM_ACTUATOR_ENABLED;
    } else {
      process.env.PAM_ACTUATOR_ENABLED = savedPamEnv;
    }
  });

  describe('env guard (PAM_ACTUATOR_ENABLED)', () => {
    it('returns 403 and does NOT call db.transaction when PAM_ACTUATOR_ENABLED is unset', async () => {
      delete process.env.PAM_ACTUATOR_ENABLED;

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe('PAM actuator is disabled');
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    it('returns 403 and does NOT call db.transaction when PAM_ACTUATOR_ENABLED is "false"', async () => {
      process.env.PAM_ACTUATOR_ENABLED = 'false';

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe('PAM actuator is disabled');
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    it('passes through to route logic when PAM_ACTUATOR_ENABLED is "true"', async () => {
      process.env.PAM_ACTUATOR_ENABLED = 'true';
      // Device lookup returns nothing → 404, but crucially the guard did NOT block (403).
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(undefined as never);

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      // 404 means the guard passed and route logic ran (device not found).
      expect(res.status).toBe(404);
    });
  });

  describe('gate registration', () => {
    it('requires organization+ scope, devices:execute, and MFA', () => {
      expect(
        registeredScopeCalls.some(
          (a) => a.includes('organization') && a.includes('partner') && a.includes('system'),
        ),
      ).toBe(true);
      expect(registeredPermResources).toContain('devices:execute');
      expect(registeredMfaCallCount).toBeGreaterThan(0);
    });
  });

  describe('input validation', () => {
    it('accepts a slim go-signal body without username/password', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(undefined as never);

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ elevationRequestId: ELEVATION_ID }),
      });
      // 404 means validation passed and route logic ran (device not found).
      expect(res.status).toBe(404);
    });

    it('rejects missing elevationRequestId', async () => {
      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'u', password: 'p' }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects non-UUID elevationRequestId', async () => {
      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: 'not-a-uuid',
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects timeoutMs above 60000', async () => {
      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
          timeoutMs: 999999,
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('authorization', () => {
    it('returns 404 when device not visible to caller', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(undefined as never);

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'svc-admin',
          password: 'super-secret',
        }),
      });
      expect(res.status).toBe(404);
    });

    it('rejects decommissioned devices', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue({
        ...SAMPLE_DEVICE,
        status: 'decommissioned',
      } as never);

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('elevation row preconditions', () => {
    beforeEach(() => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(SAMPLE_DEVICE as never);
    });

    it('returns 409 DEVICE_PENDING_ASSIGNMENT for a parked device and queues nothing', async () => {
      const { commandValues, updateSetCalls } = rigTransaction({ elevationRow: SAMPLE_ELEVATION });
      parkedDeviceIds.add(DEVICE_ID);
      try {
        const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify({ elevationRequestId: ELEVATION_ID, username: 'u', password: 'p' }),
        });
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'DEVICE_PENDING_ASSIGNMENT' });
      } finally {
        parkedDeviceIds.clear();
      }
      expect(commandValues).not.toHaveBeenCalled();
      // Refused first in the transaction: the approved -> actuating flip never runs.
      expect(updateSetCalls).toEqual([]);
    });

    it('returns 409 TENANT_INACTIVE for a device whose tenant is not active and queues nothing', async () => {
      const { commandValues, updateSetCalls } = rigTransaction({ elevationRow: SAMPLE_ELEVATION });
      tenantStateByDevice.set(DEVICE_ID, null);
      try {
        const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify({ elevationRequestId: ELEVATION_ID, username: 'u', password: 'p' }),
        });
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'TENANT_INACTIVE' });
      } finally {
        tenantStateByDevice.clear();
      }
      expect(commandValues).not.toHaveBeenCalled();
      expect(updateSetCalls).toEqual([]);
    });

    describe('tenant state re-read under row locks inside the transaction', () => {
      const send = () =>
        app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify({ elevationRequestId: ELEVATION_ID }),
        });

      it('locks the partner row, then the organization row, FOR SHARE before queueing', async () => {
        const { commandValues, tenantReads } = rigTransaction({ elevationRow: SAMPLE_ELEVATION });

        const res = await send();

        expect(res.status).toBe(201);
        expect(commandValues).toHaveBeenCalledTimes(1);
        expect(tenantReads.filter((r) => r.lock !== null)).toEqual([
          { table: 'partners', lock: 'share' },
          { table: 'organizations', lock: 'share' },
        ]);
      });

      it('refuses with 409 TENANT_INACTIVE when the organization is suspended by the time its row is locked', async () => {
        const { commandValues, updateSetCalls } = rigTransaction({
          elevationRow: SAMPLE_ELEVATION,
          tenantOrgRow: { status: 'suspended', partnerId: 'partner-1', deletedAt: null },
        });

        const res = await send();

        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'TENANT_INACTIVE' });
        expect(commandValues).not.toHaveBeenCalled();
        expect(updateSetCalls).toEqual([]);
      });

      it('refuses with 409 TENANT_INACTIVE when the partner is suspended by the time its row is locked', async () => {
        const { commandValues, updateSetCalls } = rigTransaction({
          elevationRow: SAMPLE_ELEVATION,
          tenantPartnerRow: { status: 'suspended', deletedAt: null },
        });

        const res = await send();

        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'TENANT_INACTIVE' });
        expect(commandValues).not.toHaveBeenCalled();
        expect(updateSetCalls).toEqual([]);
      });

      it('for an organization-scoped caller locks only the organization row (the partner row is not visible to it)', async () => {
        authMiddlewareMock.mockImplementation((c: any, next: any) => {
          c.set('auth', {
            user: { id: USER_ID, email: 't@example.com' },
            scope: 'organization',
            orgId: ORG_ID,
            canAccessOrg: () => true,
          });
          return next();
        });
        const { commandValues, tenantReads } = rigTransaction({
          elevationRow: SAMPLE_ELEVATION,
          tenantPartnerRow: null,
        });

        const res = await send();

        expect(res.status).toBe(201);
        expect(commandValues).toHaveBeenCalledTimes(1);
        expect(tenantReads).toEqual([{ table: 'organizations', lock: 'share' }]);
      });

      it('for an organization-scoped caller still refuses a suspended organization', async () => {
        authMiddlewareMock.mockImplementation((c: any, next: any) => {
          c.set('auth', {
            user: { id: USER_ID, email: 't@example.com' },
            scope: 'organization',
            orgId: ORG_ID,
            canAccessOrg: () => true,
          });
          return next();
        });
        const { commandValues, updateSetCalls } = rigTransaction({
          elevationRow: SAMPLE_ELEVATION,
          tenantOrgRow: { status: 'suspended', partnerId: 'partner-1', deletedAt: null },
          tenantPartnerRow: null,
        });

        const res = await send();

        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'TENANT_INACTIVE' });
        expect(commandValues).not.toHaveBeenCalled();
        expect(updateSetCalls).toEqual([]);
      });
    });

    it('returns 404 when elevation row is missing', async () => {
      rigTransaction({ elevationRow: null });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(404);
    });

    it('returns 409 when elevation is not approved, and writes wrong_status audit', async () => {
      const { auditInsertCalls } = rigTransaction({
        elevationRow: { ...SAMPLE_ELEVATION, status: 'pending' as never },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('pending');

      // elevation_audit insert with rejected_wrong_status outcome
      expect(auditInsertCalls).toHaveLength(1);
      expect(auditInsertCalls[0]!.values).toMatchObject({
        orgId: ORG_ID,
        elevationRequestId: ELEVATION_ID,
        eventType: 'command_executed',
        actor: 'technician',
        actorUserId: USER_ID,
        details: expect.objectContaining({
          deviceId: DEVICE_ID,
          outcome: 'rejected_wrong_status',
          actualStatus: 'pending',
        }),
      });
    });

    it('returns 404 on elevation/device org mismatch (WHERE clause filters at DB)', async () => {
      // New transactional flow puts orgId in the WHERE clause, so an
      // elevation row in a different org never comes back from the select.
      // The handler treats that as not_found (404), not 409 — the previous
      // post-query org-mismatch branch is gone.
      rigTransaction({ elevationRow: null });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(404);
    });

    it('returns 409 with race_lost and writes audit when the CAS update returns 0 rows', async () => {
      const { auditInsertCalls, commandValues } = rigTransaction({
        elevationRow: SAMPLE_ELEVATION,
        casWins: false,
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'u',
          password: 'p',
        }),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe(ERROR_CODES.RACE_LOST);

      // No command was queued
      expect(commandValues).not.toHaveBeenCalled();

      // Audit row with race_lost outcome was written
      expect(auditInsertCalls).toHaveLength(1);
      expect(auditInsertCalls[0]!.values).toMatchObject({
        orgId: ORG_ID,
        elevationRequestId: ELEVATION_ID,
        eventType: 'command_executed',
        actor: 'technician',
        actorUserId: USER_ID,
        details: expect.objectContaining({
          deviceId: DEVICE_ID,
          outcome: 'race_lost',
        }),
      });

      // Route-level audit also fired with race_lost
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      const routeAudit = vi.mocked(writeRouteAudit).mock.calls[0]![1] as any;
      expect(routeAudit.details.outcome).toBe('race_lost');
    });
  });

  describe('happy path', () => {
    beforeEach(() => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValue(SAMPLE_DEVICE as never);
    });

    it('returns a trust probation denial without inserting a device command', async () => {
      const { TrustDeniedError } = await import('../../services/partnerTrust.commands');
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(
        new TrustDeniedError(
          'TRUST_PROBATION',
          'probation_default_deny',
          DEVICE_ID,
          'actuate_elevation',
        ),
      );
      const { commandValues } = rigTransaction({ elevationRow: SAMPLE_ELEVATION });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ elevationRequestId: ELEVATION_ID }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: 'TRUST_PROBATION',
        capability: 'device_execute',
        reason: 'probation_default_deny',
      });
      expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(
        DEVICE_ID,
        'actuate_elevation',
        USER_ID,
      );
      expect(commandValues).not.toHaveBeenCalled();
    });

    it('queues actuate_elevation with go-signal payload only', async () => {
      const { commandValues } = rigTransaction({
        elevationRow: SAMPLE_ELEVATION,
        commandRow: {
          id: 'cmd-1',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          timeoutMs: 5000,
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body).toMatchObject({
        id: 'cmd-1',
        type: 'actuate_elevation',
        status: 'pending',
        elevationRequestId: ELEVATION_ID,
        enforcementStatus: 'legacy_untracked',
        enforcementGeneration: null,
        manualRemediationDisposition: 'blocked_manual_remediation',
      });
      expect(commandValues).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdBy: USER_ID,
          payload: expect.objectContaining({
            elevationRequestId: ELEVATION_ID,
            timeoutMs: 5000,
          }),
        }),
      );
      expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(
        DEVICE_ID,
        'actuate_elevation',
        USER_ID,
      );
      const queued = commandValues.mock.calls[0]![0] as any;
      expect(queued.payload).not.toHaveProperty('username');
      expect(queued.payload).not.toHaveProperty('password');
    });

    it('echoes target path, command line and subject username from the elevation row into the payload', async () => {
      const { commandValues } = rigTransaction({
        elevationRow: {
          ...SAMPLE_ELEVATION,
          targetExecutablePath: 'C:\\Windows\\System32\\mmc.exe',
          targetExecutableHash: 'a'.repeat(64),
          subjectUsername: 'CORP\\alice',
          metadata: { command_line: 'mmc.exe devmgmt.msc' },
        } as never,
        commandRow: {
          id: 'cmd-target',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          timeoutMs: 8000,
        }),
      });

      expect(res.status).toBe(201);
      expect(commandValues).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            targetPath: 'C:\\Windows\\System32\\mmc.exe',
            targetHash: 'a'.repeat(64),
            commandLine: 'mmc.exe devmgmt.msc',
            subjectUsername: 'CORP\\alice',
          }),
        }),
      );
    });

    it('resolves requester/approver display identity and context into the payload (#4913)', async () => {
      const approvedAt = new Date('2026-09-05T10:00:00.000Z');
      const expiresAt = new Date('2026-09-05T10:30:00.000Z');
      const { commandValues } = rigTransaction({
        elevationRow: {
          ...SAMPLE_ELEVATION,
          requestedByName: 'Alice Requester',
          approvedByName: 'Bob Approver',
          approvedByEmail: 'bob@example.com',
          approvedAt,
          expiresAt,
          riskTier: 2,
          metadata: { pam_rule_id: 'rule-1' },
        } as never,
        pamRuleRow: { name: 'Allow devmgmt.msc' },
        commandRow: {
          id: 'cmd-identity',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ elevationRequestId: ELEVATION_ID }),
      });

      expect(res.status).toBe(201);
      expect(commandValues).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            requestedByName: 'Alice Requester',
            approvedByName: 'Bob Approver',
            approvedByEmail: 'bob@example.com',
            approvedAt: approvedAt.toISOString(),
            riskTier: 2,
            matchedRuleName: 'Allow devmgmt.msc',
            windowEndsAt: expiresAt.toISOString(),
          }),
        }),
      );
      // Never a user id, token, or credential on the wire (CLAUDE.md, #4913).
      const queued = commandValues.mock.calls[0]![0] as any;
      expect(queued.payload).not.toHaveProperty('subjectUserId');
      expect(queued.payload).not.toHaveProperty('approvedByUserId');
      expect(queued.payload).not.toHaveProperty('softwarePolicyMatchId');
      expect(JSON.stringify(queued.payload)).not.toContain('rule-1');
    });

    it('nulls out identity/context fields when the elevation row carries none of them', async () => {
      const { commandValues } = rigTransaction({
        elevationRow: SAMPLE_ELEVATION,
        commandRow: {
          id: 'cmd-noidentity',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ elevationRequestId: ELEVATION_ID }),
      });

      expect(res.status).toBe(201);
      expect(commandValues).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            requestedByName: null,
            approvedByName: null,
            approvedByEmail: null,
            approvedAt: null,
            riskTier: null,
            matchedRuleName: null,
            windowEndsAt: null,
          }),
        }),
      );
    });

    it('falls back to empty strings when the elevation row has no target metadata', async () => {
      const { commandValues } = rigTransaction({
        elevationRow: SAMPLE_ELEVATION,
        commandRow: {
          id: 'cmd-notarget',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ elevationRequestId: ELEVATION_ID }),
      });

      expect(res.status).toBe(201);
      expect(commandValues).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            targetPath: '',
            targetHash: '',
            commandLine: '',
            subjectUsername: '',
          }),
        }),
      );
    });

    it('applies the default 8000ms timeout when omitted', async () => {
      const { commandValues } = rigTransaction({
        elevationRow: SAMPLE_ELEVATION,
        commandRow: {
          id: 'cmd-2',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
        }),
      });

      expect(res.status).toBe(201);
      expect(commandValues).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ timeoutMs: 8000 }),
        }),
      );
    });

    it('writes audit without credentials and an elevation_audit happy-path row', async () => {
      const { auditInsertCalls } = rigTransaction({
        elevationRow: SAMPLE_ELEVATION,
        commandRow: {
          id: 'cmd-3',
          deviceId: DEVICE_ID,
          type: 'actuate_elevation',
          status: 'pending',
          createdAt: new Date(),
        },
      });

      await app.request(`/devices/${DEVICE_ID}/actuate-elevation`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevationRequestId: ELEVATION_ID,
          username: 'deprecated-payload-user',
          password: 'deprecated-payload-password',
        }),
      });

      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      const auditPayload = vi.mocked(writeRouteAudit).mock.calls[0]![1] as any;
      expect(auditPayload.action).toBe('device.elevation.actuate');
      expect(auditPayload.details).not.toHaveProperty('username');
      expect(JSON.stringify(auditPayload)).not.toContain('deprecated-payload-user');
      expect(JSON.stringify(auditPayload)).not.toContain('deprecated-payload-password');

      // elevation_audit row written inside the transaction, also credential-free
      expect(auditInsertCalls).toHaveLength(1);
      const txAudit = auditInsertCalls[0]!.values as any;
      expect(txAudit.eventType).toBe('command_executed');
      expect(txAudit.details).toMatchObject({
        deviceId: DEVICE_ID,
        commandId: 'cmd-3',
        timeoutMs: 8000,
      });
      expect(txAudit.details).not.toHaveProperty('username');
      expect(JSON.stringify(txAudit)).not.toContain('deprecated-payload-user');
      expect(JSON.stringify(txAudit)).not.toContain('deprecated-payload-password');
    });
  });
});
