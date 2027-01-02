import { beforeEach, describe, expect, it, vi } from 'vitest';

// #5137: the claim-time check of a row's captured requester. The SQL half (who
// holds what) is proven on Postgres in
// __tests__/integration/commandAuthorizationSubject.integration.test.ts; here
// the statements are counted and faults are injected.

const { auditMock, propagateMock, captureExceptionMock, afterExitTasks } = vi.hoisted(() => ({
  auditMock: vi.fn(),
  propagateMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  afterExitTasks: [] as Array<() => Promise<void>>,
}));

vi.mock('../db', () => ({
  db: {},
  runAfterDbContextExit: (_label: string, fn: () => Promise<void>) => { afterExitTasks.push(fn); },
}));
vi.mock('./auditService', () => ({ createAuditLogAsync: (...a: unknown[]) => auditMock(...(a as [])) }));
vi.mock('./commandCancelPropagation', () => ({
  commandStoredAsCancelled: async () => true,
  propagateCancelledDeviceCommands: (...a: unknown[]) => propagateMock(...(a as [])),
}));
vi.mock('./partnerTrust.commands', () => ({
  createDeviceExecuteBatchGate: () => async () => undefined,
  TrustDeniedError: class TrustDeniedError extends Error {},
}));
vi.mock('./sentry', () => ({ captureException: (...a: unknown[]) => captureExceptionMock(...(a as [])) }));

import { PgDialect } from 'drizzle-orm/pg-core';
import {
  CLAIM_CANCEL_AUDIT_ACTION,
  partitionClaimable,
  registerCommandRevalidation,
  __resetCommandRevalidationsForTests,
  __resetEligibilityFaultThrottleForTests,
  __resetTypeHoldsForTests,
} from './commandClaimEligibility';
import { authorizationSubjectFor } from './commandAuthorizationSubject';
import { PERMISSIONS } from './permissions';

const ORG = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const HOLDER = '44444444-4444-4444-8444-444444444444';
const REVOKED = '55555555-5555-4555-8555-555555555555';
const device = {
  id: '11111111-1111-4111-8111-111111111111', orgId: ORG, status: 'online', orgType: 'customer', installIncarnation: 1,
  osType: 'windows', agentVersion: '1.0.0',
};
const EXECUTE = PERMISSIONS.DEVICES_EXECUTE;

type Row = Parameters<typeof partitionClaimable>[2][number];
const row = (over: Partial<Row> = {}): Row => ({
  id: 'c1',
  type: 'rollback_patches',
  deviceIncarnation: 1,
  createdBy: HOLDER,
  submittedOrgId: ORG,
  deliverBy: null,
  payload: null,
  bitlockerSuspend: false,
  authorizationSubject: null,
  ...over,
});
const issuedBy = (userId: string, over: Partial<Row> = {}): Row =>
  row({ createdBy: userId, authorizationSubject: authorizationSubjectFor(userId, { permission: EXECUTE }), ...over });

const membership = (permissions: Array<{ resource: string; action: string }>) => ({
  scope: 'partner', roleId: 'r1', orgAccess: 'all', allowedOrgIds: null, allowedSiteIds: null, permissions,
});

/** A transaction handle that answers the two resolvers and counts what each was asked. */
function tx(opts: { subjects?: () => unknown[] } = {}) {
  const active: string[] = [];
  const subjects: unknown[][] = [];
  const set = vi.fn().mockReturnValue({ where: () => ({ returning: async () => [{ id: 'flipped' }] }) });
  const handle = {
    update: vi.fn().mockReturnValue({ set }),
    transaction: async (fn: (sp: unknown) => Promise<unknown>) => fn({
      execute: async (q: unknown) => {
        const { sql: text, params } = new PgDialect().sqlToQuery(q as never);
        if (text.includes('breeze_command_requester_is_active')) {
          active.push(String(params[0]));
          return [{ active: true }];
        }
        if (text.includes('breeze_command_requester_memberships')) {
          subjects.push(params);
          if (opts.subjects) return opts.subjects();
          return [{ org_id: ORG, site_id: SITE, requesters: {
            [HOLDER]: { platformAdmin: false, memberships: [membership([{ resource: 'devices', action: 'execute' }])] },
            [REVOKED]: { platformAdmin: false, memberships: [membership([{ resource: 'devices', action: 'read' }])] },
          } }];
        }
        throw new Error(`unexpected statement: ${text}`);
      },
    }),
  };
  return { handle: handle as never, active, subjects, set };
}

beforeEach(() => {
  vi.clearAllMocks();
  afterExitTasks.length = 0;
  __resetTypeHoldsForTests();
  __resetEligibilityFaultThrottleForTests();
  __resetCommandRevalidationsForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('claim-time check of the captured requester (#5137)', () => {
  it('cancels the command of a requester who lost the permission; delivers the rest of the batch', async () => {
    const t = tx();
    const r = await partitionClaimable(t.handle, device, [
      issuedBy(REVOKED, { id: 'lost' }), issuedBy(HOLDER, { id: 'kept' }), row({ id: 'legacy', createdBy: REVOKED }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'lost', reason: 'authorization_revoked' }]);
    expect(r.held).toEqual([]);
    // 'legacy' has no captured subject: today's checks only.
    expect(r.claimable.map((c) => c.id)).toEqual(['kept', 'legacy']);
    expect(t.set).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cancelled',
      result: { status: 'cancelled', reason: 'authorization_revoked', cancelledBy: 'claim_eligibility' },
    }));
  });

  it('a batch with no captured subject costs no extra statement', async () => {
    const t = tx();
    await partitionClaimable(t.handle, device, [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c', authorizationSubject: undefined })]);
    expect(t.active).toEqual([HOLDER]);
    expect(t.subjects).toEqual([]);
  });

  it('ten commands from two requesters cost one statement, asking once per requester', async () => {
    const t = tx();
    const rows = Array.from({ length: 10 }, (_, i) => issuedBy(i % 2 ? HOLDER : REVOKED, { id: `c${i}` }));
    await partitionClaimable(t.handle, device, rows);
    expect(t.subjects).toHaveLength(1);
    expect(t.subjects[0]).toEqual([`{${[REVOKED, HOLDER].join(',')}}`, device.id]);
  });

  it('a read failure holds the rows for the next claim: not cancelled, not delivered, and asked once', async () => {
    const t = tx({ subjects: () => { throw new Error('connection reset'); } });
    const r = await partitionClaimable(t.handle, device, [
      issuedBy(REVOKED, { id: 'x' }), issuedBy(HOLDER, { id: 'y' }), row({ id: 'plain' }),
    ]);
    expect(r.cancelled).toEqual([]);
    expect(r.held).toEqual([
      { id: 'x', reason: 'eligibility_check_failed' }, { id: 'y', reason: 'eligibility_check_failed' },
    ]);
    expect(r.claimable.map((c) => c.id)).toEqual(['plain']);
    expect(t.set).not.toHaveBeenCalled();
    expect(t.subjects).toHaveLength(1);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('an answer that names nobody because the caller could not ask is a fault, not a denial', async () => {
    const t = tx({ subjects: () => [{ org_id: ORG, site_id: SITE, requesters: null }] });
    const r = await partitionClaimable(t.handle, device, [issuedBy(HOLDER)]);
    expect(r.cancelled).toEqual([]);
    expect(r.held).toEqual([{ id: 'c1', reason: 'eligibility_check_failed' }]);
  });

  it('a subject this server cannot read holds that row only', async () => {
    const t = tx();
    const r = await partitionClaimable(t.handle, device, [
      row({ id: 'newer', authorizationSubject: { v: 2, kind: 'user', userId: HOLDER, permission: EXECUTE } }),
      issuedBy(HOLDER, { id: 'ok' }),
    ]);
    expect(r.held).toEqual([{ id: 'newer', reason: 'eligibility_check_failed' }]);
    expect(r.cancelled).toEqual([]);
    expect(r.claimable.map((c) => c.id)).toEqual(['ok']);
    // The unreadable row's id never reaches the statement.
    expect(t.subjects[0]).toEqual([`{${HOLDER}}`, device.id]);
  });

  it('teardown and removal rows are delivered whatever their requester holds', async () => {
    const t = tx();
    const r = await partitionClaimable(t.handle, device, [
      issuedBy(REVOKED, { id: 'stop', type: 'terminal_stop' }), issuedBy(REVOKED, { id: 'gone', type: 'self_uninstall' }),
    ]);
    expect(r.cancelled).toEqual([]);
    expect(r.claimable.map((c) => c.id)).toEqual(['stop', 'gone']);
    expect(t.subjects).toEqual([]);
  });

  it('runs before the type\'s own delivery check, so a revoked row never reaches it', async () => {
    const revalidate = vi.fn(async () => null);
    registerCommandRevalidation('oem_update_run', revalidate);
    const r = await partitionClaimable(tx().handle, device, [issuedBy(REVOKED, { type: 'oem_update_run' })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'authorization_revoked' }]);
    expect(revalidate).not.toHaveBeenCalled();
  });

  it('writes one audit row naming the requester, and gives the owning record the reason, for any type', async () => {
    await partitionClaimable(tx().handle, device, [issuedBy(REVOKED, { type: 'vault_sync', payload: { vaultId: 'v1' } })]);
    expect(propagateMock).toHaveBeenCalledWith(
      [{ id: 'c1', type: 'vault_sync', payload: { vaultId: 'v1' }, claimCancelReason: 'authorization_revoked' }],
      expect.any(Date),
      expect.anything(),
    );
    while (afterExitTasks.length > 0) await afterExitTasks.shift()!();
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![0]).toMatchObject({
      orgId: ORG,
      action: CLAIM_CANCEL_AUDIT_ACTION,
      resourceId: 'c1',
      result: 'denied',
      details: { commandType: 'vault_sync', deviceId: device.id, requesterId: REVOKED, reason: 'authorization_revoked' },
    });
  });
});
