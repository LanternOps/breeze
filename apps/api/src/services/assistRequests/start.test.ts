import { subjectFromText } from '@breeze/shared';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, expect, it, vi } from 'vitest';
import { assistRequests, ticketComments } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { startTechnicianAssistRequest as start } from './start';

const mocks = vi.hoisted(() => ({
  create: vi.fn(), resolve: vi.fn(), binding: vi.fn(), lock: vi.fn(), outbox: vi.fn(),
  publish: vi.fn(), emit: vi.fn(), replay: vi.fn(), execute: vi.fn(), transaction: vi.fn(),
  afterCommit: vi.fn(),
}));
vi.mock('../ticketRowLock', () => ({ lockTicketForWrite: mocks.lock }));
vi.mock('../ticketEvents', () => ({ emitTicketEvent: mocks.emit }));
vi.mock('../ticketService', () => ({
  createTicket: mocks.create, writeTicketCommentedOutbox: mocks.outbox,
  actorAuthorFields: (actor: { userId: string; name: string }) => ({
    userId: actor.userId, authorName: actor.name, authorType: 'internal',
    originPrincipalKind: 'user', originPrincipalId: null,
  }),
}));
vi.mock('./access', () => ({ readAssistDeviceBinding: mocks.binding }));
vi.mock('./recipients', () => ({
  resolveAssistRecipient: mocks.resolve,
  assistRecipientRefMatches: (binding: typeof device, owner: string, ref: string) =>
    [binding.id, binding.agentId, binding.ownershipEpoch, owner].join('/') === ref,
}));

const rows = new Map<unknown, Record<string, unknown>>();
vi.mock('../../db', () => ({
  withDbTransaction: mocks.transaction, runAfterDbContextCommit: mocks.afterCommit,
  db: {
    execute: mocks.execute,
    select: () => ({
      from() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
      where() { return this; }, limit: mocks.replay,
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, unknown>) => ({
        returning: () => {
          expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), 'ticket');
          rows.set(table, row);
          return [{ id: table === assistRequests ? 'request' : 'comment' }];
        },
      }),
    }),
  },
}));

const caller = { user: { id: 'tech', name: 'Pat' } } as AuthContext;
const device = { id: 'device', orgId: 'org', agentId: 'agent', ownershipEpoch: 3 };
const input = { recipientRef: 'device/agent/3/account', subject: 'Printer', message: 'Please try again',
  clientNonce: '9DA20723-60BC-4B02-A6E2-C2C7AAAA23D3' };
const result = { ticketId: 'ticket', ticketNumber: 'T-1', requestId: 'request', commentId: 'comment' };
const replay = { ...result, userId: caller.user.id, content: input.message,
  originAgentId: device.agentId, originOwnershipEpoch: device.ownershipEpoch, ownerKey: 'account' };
const dialect = new PgDialect();

beforeEach(() => {
  vi.resetAllMocks();
  rows.clear();
  mocks.transaction.mockImplementation(async fn => {
    try { return await fn(); } catch (error) { rows.clear(); throw error; }
  });
  mocks.binding.mockResolvedValue({ partnerId: 'partner' });
  mocks.resolve.mockResolvedValue({ principalKey: 'account', ownerKind: 'windows_sid', displayName: 'Sam' });
  mocks.replay.mockResolvedValue([]);
  mocks.lock.mockResolvedValue({ id: 'ticket', mergedIntoTicketId: null });
  mocks.create.mockImplementation((values, _actor, _mode, audit) => {
    rows.set('ticket', values);
    audit.publish = mocks.publish;
    return { id: 'ticket', internalNumber: 'T-1', ticketNumber: 'legacy', partnerId: 'partner' };
  });
});

it('creates all three rows under one lock and advances staff activity without advancing read_seq', async () => {
  expect(await start(caller, device, input)).toEqual({ ...result, created: true });
  expect(mocks.transaction).toHaveBeenCalledTimes(1);
  const [lock, activity] = mocks.execute.mock.calls.map(([query]) => dialect.sqlToQuery(query));
  expect(lock?.sql).toContain('pg_advisory_xact_lock');
  expect(lock?.params).toEqual([JSON.stringify(['assist-request-start', device.id, input.clientNonce.toLowerCase()])]);
  expect(mocks.execute).toHaveBeenCalledBefore(mocks.replay);
  expect(mocks.resolve).toHaveBeenCalledWith(device, input.recipientRef);
  expect(rows.get('ticket')).toMatchObject({
    source: 'assist', deviceLinkSource: 'assist', orgId: 'org', deviceId: 'device', assigneeId: 'tech',
    subject: input.subject, description: input.message, responseTarget: 'none', submitterName: 'Sam',
  });
  expect(rows.get(assistRequests)).toMatchObject({
    orgId: 'org', ticketId: 'ticket', originDeviceId: 'device', originAgentId: 'agent', originOwnershipEpoch: 3,
    entryPoint: 'technician', wantsPerson: false, blocking: false, ownerKey: 'account',
    ownerKind: 'windows_sid', ownerDisplayName: 'Sam', clientNonce: input.clientNonce,
  });
  expect(rows.get(ticketComments)).toMatchObject({
    ticketId: 'ticket', userId: 'tech', authorName: 'Pat', content: input.message, clientNonce: input.clientNonce,
    channel: 'console', authorRole: 'technician', commentType: 'comment', isPublic: true,
  });
  expect(mocks.outbox).toHaveBeenCalledWith({ orgId: 'org', ticketId: 'ticket', commentId: 'comment',
    isPublic: true, originPrincipalKind: 'user', originPrincipalId: null });
  expect(activity?.sql).toContain("staff_activity_seq = nextval('assist_request_activity_seq')");
  expect(activity?.sql).not.toContain('read_seq');
  expect(activity?.params).toEqual(['ticket']);
});

it('preserves the self-assignment suppression in ticket.created and queues only the comment after commit', async () => {
  await start(caller, device, { ...input, subject: '  ' });
  const [ticket, actor] = mocks.create.mock.calls[0]!;
  expect(ticket.subject).toBe(subjectFromText(input.message));
  expect(actor).toMatchObject({ kind: 'user', userId: ticket.assigneeId });
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.emit).not.toHaveBeenCalled();
  for (const [, work] of mocks.afterCommit.mock.calls) await work();
  expect(mocks.publish).toHaveBeenCalledTimes(1);
  expect(mocks.emit).toHaveBeenCalledExactlyOnceWith({
    type: 'ticket.commented', ticketId: 'ticket', orgId: 'org', partnerId: 'partner',
    actorUserId: 'tech', payload: { commentId: 'comment', isPublic: true },
  });
});

it('returns the original start before resolving a stale account and rejects another caller', async () => {
  await start(caller, device, input);
  mocks.replay.mockResolvedValue([replay]);
  mocks.resolve.mockResolvedValue(null);
  expect(await start(caller, device, input)).toEqual({ ...result, created: false });
  expect(await start({ user: { id: 'other' } } as AuthContext, device, input)).toEqual({ code: 'nonce_conflict' });
  expect(mocks.resolve).toHaveBeenCalledTimes(1);
  expect(mocks.create).toHaveBeenCalledTimes(1);
});

it.each(['assist_requests_nonce_uq', 'ticket_comments_client_nonce_uq'])('recovers a %s race', async constraint_name => {
  mocks.outbox.mockRejectedValue({ code: '23505', constraint_name });
  mocks.replay.mockResolvedValueOnce([]).mockResolvedValueOnce([replay]);
  expect(await start(caller, device, input)).toEqual({ ...result, created: false });
  expect(mocks.afterCommit).not.toHaveBeenCalled();
});

it.each(['resolve', 'binding'] as const)('writes nothing if %s no longer matches', async key => {
  mocks[key].mockResolvedValue(null);
  expect(await start(caller, device, input)).toEqual({ code: 'recipient_changed' });
  expect(rows.size).toBe(0);
});

it.each([
  ['quarantined', null], ['decommissioned', null], ['online', new Date()],
] as const)('refuses a %s device (token suspended: %s) under the binding lock and writes nothing', async (status, suspended) => {
  mocks.binding.mockResolvedValue({ partnerId: 'partner', status, agentTokenSuspendedAt: suspended });
  expect(await start(caller, device, input)).toEqual({ code: 'device_unreachable' });
  expect(mocks.binding).toHaveBeenCalledWith(device, true);
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(rows.size).toBe(0);
});

it('still returns an earlier start after the device stops being reachable', async () => {
  await start(caller, device, input);
  mocks.replay.mockResolvedValue([replay]);
  mocks.binding.mockResolvedValue({ partnerId: 'partner', status: 'quarantined', agentTokenSuspendedAt: null });
  expect(await start(caller, device, input)).toEqual({ ...result, created: false });
});

it('rolls back all three rows without scheduling work on outbox failure', async () => {
  mocks.outbox.mockImplementation(() => {
    expect(rows.size).toBe(3);
    throw new Error('outbox failed');
  });
  await expect(start(caller, device, input)).rejects.toThrow('outbox failed');
  expect(rows.size).toBe(0);
  expect(mocks.afterCommit).not.toHaveBeenCalled();
  expect(mocks.emit).not.toHaveBeenCalled();
});

it('does not queue losing work when a nonce race surfaces on savepoint release', async () => {
  mocks.replay.mockResolvedValueOnce([]).mockResolvedValueOnce([replay]);
  mocks.transaction.mockImplementationOnce(async work => {
    await work();
    throw { code: '23505', constraint_name: 'assist_requests_nonce_uq' };
  });
  expect(await start(caller, device, input)).toEqual({ ...result, created: false });
  expect(mocks.afterCommit).not.toHaveBeenCalled();
});

it('does not register commit work when the savepoint fails to release', async () => {
  mocks.transaction.mockImplementation(async fn => {
    await fn();
    throw new Error('release failed');
  });
  await expect(start(caller, device, input)).rejects.toThrow('release failed');
  expect(mocks.afterCommit).not.toHaveBeenCalled();
});

it.each([{ recipientRef: 'different' }, { message: 'Different message' }])(
  'rejects a nonce reused by the same caller with %j', async change => {
    mocks.replay.mockResolvedValue([replay]);
    expect(await start(caller, device, { ...input, ...change })).toEqual({ code: 'nonce_conflict' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

it('replays the original recipient binding after re-enrollment', async () => {
  mocks.replay.mockResolvedValue([replay]);
  const moved = { ...device, agentId: 'new', ownershipEpoch: 4 };
  expect(await start(caller, moved, input)).toEqual({ ...result, created: false });
  expect(mocks.resolve).not.toHaveBeenCalled();
});

it('reports a missing opening comment as an inconsistent request', async () => {
  mocks.replay.mockResolvedValue([{ ...replay, commentId: null, userId: null }]);
  await expect(start(caller, device, input)).rejects.toThrow('Technician-started request has no opening comment');
});
