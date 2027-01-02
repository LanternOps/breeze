import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbMocks, contextMocks } = vi.hoisted(() => ({
  dbMocks: {
    selectResults: [] as unknown[][],
    insertResults: [] as unknown[][],
    updateResults: [] as unknown[][],
    selectedFields: [] as Array<Record<string, unknown> | undefined>,
    insertedValues: [] as Record<string, unknown>[],
    conflictUpdates: [] as Record<string, unknown>[],
    updatedValues: [] as Record<string, unknown>[],
    updateWheres: [] as unknown[],
    selectWheres: [] as unknown[],
    selectLocks: [] as string[],
    innerJoins: [] as Array<{ table: unknown; condition: unknown }>,
    selectOrders: [] as unknown[][],
    transactionCalls: [] as string[],
    transaction: vi.fn(),
  },
  contextMocks: {
    runOutside: vi.fn(<T>(fn: () => T) => fn()),
    withSystem: vi.fn(<T>(fn: () => Promise<T>) => fn()),
  },
}));

vi.mock('../../db', () => {
  const select = vi.fn((fields?: Record<string, unknown>) => {
    dbMocks.selectedFields.push(fields);
    return {
      from: vi.fn(() => {
        const finish = () => dbMocks.selectResults.shift() ?? [];
        const joined = {
          where: vi.fn((condition: unknown) => {
            dbMocks.selectWheres.push(condition);
            return {
              orderBy: vi.fn(async (...order: unknown[]) => {
                dbMocks.selectOrders.push(order);
                return finish();
              }),
              then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(finish()).then(resolve),
            };
          }),
        };
        return {
          where: vi.fn((condition: unknown) => {
            dbMocks.selectWheres.push(condition);
            const whereChain = {
              limit: vi.fn(async () => finish()),
              then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(finish()).then(resolve),
              for: vi.fn((mode: string) => {
                dbMocks.selectLocks.push(mode);
                return whereChain;
              }),
            };
            return whereChain;
          }),
          innerJoin: vi.fn((table: unknown, condition: unknown) => {
            dbMocks.innerJoins.push({ table, condition });
            return joined;
          }),          leftJoin: vi.fn(() => joined),
        };
      }),
    };
  });

  const insert = vi.fn(() => ({
    values: vi.fn((values: Record<string, unknown>) => {
      dbMocks.insertedValues.push(values);
      return {
        onConflictDoUpdate: vi.fn(({ set }: { set: Record<string, unknown> }) => {
          dbMocks.conflictUpdates.push(set);
          return { returning: vi.fn(async () => dbMocks.insertResults.shift() ?? []) };
        }),
        onConflictDoNothing: vi.fn(() => {
          dbMocks.transactionCalls.push('claim-or-verify-global-tenant');
          return { returning: vi.fn(async () => dbMocks.insertResults.shift() ?? []) };
        }),
      };
    }),
  }));

  const update = vi.fn(() => ({
    set: vi.fn((values: Record<string, unknown>) => {
      dbMocks.updatedValues.push(values);
      return {
        where: vi.fn((condition: unknown) => {
          dbMocks.updateWheres.push(condition);
          dbMocks.transactionCalls.push('mark-connected');
          const rows = dbMocks.updateResults.shift() ?? [];
          return {
            returning: vi.fn(async () => rows),
            then: (resolve: (value: undefined) => unknown) => Promise.resolve(undefined).then(resolve),
          };
        }),
      };
    }),
  }));

  const dbInner = { select, insert, update };
  const txInner = {
    ...dbInner,
    select: vi.fn((fields?: Record<string, unknown>) => {
      dbMocks.transactionCalls.push('bind-same-partner-connection');
      return select(fields);
    }),
  };
  dbMocks.transaction.mockImplementation(async (fn: (tx: typeof txInner) => Promise<unknown>) => fn(txInner));

  return {
    db: { ...dbInner, transaction: dbMocks.transaction },
    runOutsideDbContext: contextMocks.runOutside,
    withSystemDbAccessContext: contextMocks.withSystem,
  };
});

vi.mock('drizzle-orm', async (importActual) => {
  const actual = await importActual<typeof import('drizzle-orm')>();
  return {
    ...actual,
    and: vi.fn((...conditions: unknown[]) => ({ op: 'and', conditions })),
    eq: vi.fn((column: unknown, value: unknown) => ({ op: 'eq', column, value })),
    inArray: vi.fn((column: unknown, values: unknown[]) => ({ op: 'inArray', column, values })),
  };
});

vi.mock('./mailboxToken', () => ({ getMailboxToken: vi.fn(async () => 'tok') }));
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ticketMailboxConnections, ticketMailboxTenantOwnerships } from '../../db/schema/ticketMailbox';
import {
  bindVerifiedTenant,
  countConnectedMailboxes,
  createPendingConnection,
  disableConnection,
  isConnectedMailboxSnapshotCurrent,
  isMailboxConnectionSnapshotCurrent,
  listConnectedMailboxes,
  listMailboxConnections,
  markPendingConsentFailed,
  probeMailbox,
  recordPollAttempt,
  recordTransientPollFailure,
  resetDeltaCursor,
  restoreVerifiedConnection,
  seedDeltaFloor,
  setConnectedMailboxStatus,
  updateDeltaCursor,
} from './connectionService';

const CONNECTION_ID = '11111111-1111-1111-1111-111111111111';
const PARTNER_ID = '22222222-2222-2222-2222-222222222222';
const OTHER_PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const TENANT_ID_UPPER = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const TENANT_ID = TENANT_ID_UPPER.toLowerCase();
const MICROSOFT_OID_UPPER = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
const MICROSOFT_OID = MICROSOFT_OID_UPPER.toLowerCase();
const USER_ID = '44444444-4444-4444-8444-444444444444';
const ATTEMPT_ID = '55555555-5555-4555-8555-555555555555';

const fullRow = {
  id: CONNECTION_ID,
  consentAttemptId: ATTEMPT_ID,
  partnerId: PARTNER_ID,
  tenantId: TENANT_ID,
  mailboxAddress: 'support@example.com',
  displayName: 'Support',
  status: 'connected',
  deltaLink: 'secret-cursor',
  strictSenderAuth: false,
  lastPolledAt: new Date('2026-07-11T10:00:00.000Z'),
  lastMessageAt: new Date('2026-07-11T09:00:00.000Z'),
  lastError: 'legacy error',
  createdBy: USER_ID,
  createdAt: new Date('2026-07-10T10:00:00.000Z'),
  updatedAt: new Date('2026-07-11T10:00:00.000Z'),
};

describe('ticket mailbox connection service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.selectResults.length = 0;
    dbMocks.insertResults.length = 0;
    dbMocks.updateResults.length = 0;
    dbMocks.selectedFields.length = 0;
    dbMocks.insertedValues.length = 0;
    dbMocks.conflictUpdates.length = 0;
    dbMocks.updatedValues.length = 0;
    dbMocks.updateWheres.length = 0;
    dbMocks.selectWheres.length = 0;
    dbMocks.selectLocks.length = 0;
    dbMocks.innerJoins.length = 0;
    dbMocks.selectOrders.length = 0;
    dbMocks.transactionCalls.length = 0;
    fetchMock.mockReset();
  });

  it('clears all stale tenant, cursor, error, polling, and message state on reconnect', async () => {
    dbMocks.insertResults.push([{ ...fullRow, status: 'pending_consent', tenantId: null }]);

    await createPendingConnection({
      partnerId: PARTNER_ID,
      mailboxAddress: ' Support@Example.com ',
      displayName: 'Support desk',
      createdBy: USER_ID,
    });

    expect(dbMocks.conflictUpdates[0]).toMatchObject({
      status: 'pending_consent',
      tenantId: null,
      deltaLink: null,
      lastError: null,
      lastPolledAt: null,
      lastMessageAt: null,
    });
    expect(dbMocks.conflictUpdates[0]?.consentAttemptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(dbMocks.insertedValues[0]?.consentAttemptId).toBe(
      dbMocks.conflictUpdates[0]?.consentAttemptId,
    );
  });

  it('atomically confirms ownership, binds the same-partner connection, and activates it', async () => {
    dbMocks.insertResults.push([]);
    dbMocks.selectResults.push([{ partnerId: PARTNER_ID }]);
    dbMocks.updateResults.push([{ id: CONNECTION_ID }]);

    await bindVerifiedTenant(CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID_UPPER, {
      microsoftOid: MICROSOFT_OID_UPPER,
      breezeUserId: USER_ID,
    });

    expect(dbMocks.transaction).toHaveBeenCalledOnce();
    expect(dbMocks.transactionCalls).toEqual([
      'claim-or-verify-global-tenant',
      'bind-same-partner-connection',
      'mark-connected',
    ]);
    expect(dbMocks.insertedValues[0]).toEqual({
      tenantId: TENANT_ID,
      partnerId: PARTNER_ID,
      verifiedBy: USER_ID,
      verifiedMicrosoftOid: MICROSOFT_OID,
    });
    expect(dbMocks.updatedValues[0]).toMatchObject({
      tenantId: TENANT_ID,
      status: 'connected',
      lastError: null,
      consecutiveTransientFailures: 0,
      lastTransientFailureAt: null,
    });
    expect(dbMocks.updateWheres[0]).toEqual({
      op: 'and',
      conditions: [
        { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
        { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
        { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
        { op: 'eq', column: ticketMailboxConnections.status, value: 'pending_consent' },
      ],
    });
  });

  it('rejects a globally claimed tenant owned by another partner', async () => {
    dbMocks.insertResults.push([]);
    dbMocks.selectResults.push([{ partnerId: OTHER_PARTNER_ID }]);

    await expect(bindVerifiedTenant(CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID, {
      microsoftOid: MICROSOFT_OID,
      breezeUserId: null,
    })).rejects.toThrow(/another partner/i);

    expect(dbMocks.updatedValues).toHaveLength(0);
  });

  it('fails closed when the pending same-partner connection does not exist', async () => {
    dbMocks.insertResults.push([{ partnerId: PARTNER_ID }]);
    dbMocks.selectResults.push([{ partnerId: PARTNER_ID }]);
    dbMocks.updateResults.push([]);

    await expect(bindVerifiedTenant(CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID, {
      microsoftOid: MICROSOFT_OID,
      breezeUserId: USER_ID,
    })).rejects.toThrow(/pending mailbox connection/i);
  });

  it('callback failure changes only its matching pending consent attempt', async () => {
    dbMocks.updateResults.push([{ id: CONNECTION_ID }]);
    await expect(markPendingConsentFailed(
      CONNECTION_ID,
      PARTNER_ID,
      ATTEMPT_ID,
      'Mailbox verification failed',
    )).resolves.toBe(true);

    expect(dbMocks.updatedValues[0]).toMatchObject({
      status: 'reauth_required',
      lastError: 'Mailbox verification failed',
    });
    expect(dbMocks.updateWheres[0]).toEqual({
      op: 'and',
      conditions: [
        { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
        { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
        { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
        { op: 'eq', column: ticketMailboxConnections.status, value: 'pending_consent' },
      ],
    });
  });

  it('reports a stale callback as a no-op when its generation no longer matches', async () => {
    dbMocks.updateResults.push([]);
    await expect(markPendingConsentFailed(
      CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, 'Mailbox verification failed',
    )).resolves.toBe(false);
  });

  it('restores only the matching previously verified error connection', async () => {
    dbMocks.updateResults.push([{ id: CONNECTION_ID }]);

    await expect(restoreVerifiedConnection({
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    })).resolves.toBe(true);

    expect(dbMocks.updatedValues[0]).toMatchObject({
      status: 'connected',
      lastError: null,
      consecutiveTransientFailures: 0,
      lastTransientFailureAt: null,
    });
    expect(dbMocks.updateWheres[0]).toEqual({
      op: 'and',
      conditions: [
        { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
        { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
        { op: 'eq', column: ticketMailboxConnections.tenantId, value: TENANT_ID },
        { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
        { op: 'eq', column: ticketMailboxConnections.status, value: 'error' },
      ],
    });
  });

  // #8308: a transient poll failure is counted under the same connected-generation
  // CAS as every other worker write, and a completed poll or a 410 ends the run.
  it('records a transient poll failure as a counter and time, never error text', async () => {
    const snapshot = {
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    };
    const failedAt = new Date('2026-10-11T12:00:00Z');
    dbMocks.updateResults.push([{ count: 4 }]);

    await expect(recordTransientPollFailure(snapshot, failedAt)).resolves.toBe(4);

    const set = dbMocks.updatedValues[0]!;
    expect(Object.keys(set).sort()).toEqual(['consecutiveTransientFailures', 'lastTransientFailureAt', 'updatedAt']);
    expect(set.lastTransientFailureAt).toBe(failedAt);
    expect(set.lastError).toBeUndefined();
    expect(set.status).toBeUndefined();
    expect(dbMocks.updateWheres[0]).toEqual(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
        { op: 'eq', column: ticketMailboxConnections.tenantId, value: TENANT_ID },
        { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
        { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
      ]),
    }));
    expect(contextMocks.withSystem).toHaveBeenCalled();
  });

  it('stamps a poll attempt with the database clock, monotonically, under the connected-generation guard (#8308)', async () => {
    dbMocks.updateResults.push([{ id: CONNECTION_ID }]);

    await expect(recordPollAttempt({
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID, consentAttemptId: ATTEMPT_ID,
    }, 30_000)).resolves.toBe(true);

    const set = dbMocks.updatedValues[0]!;
    expect(Object.keys(set)).toEqual(['lastPollAttemptAt']);
    // The database clock at statement time, never moving backward.
    expect(new PgDialect().sqlToQuery(set.lastPollAttemptAt as SQL)).toEqual({
      sql: 'GREATEST("ticket_mailbox_connections"."last_poll_attempt_at", clock_timestamp())',
      params: [],
    });
    expect(dbMocks.updateWheres[0]).toEqual(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
        { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
        { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
      ]),
    }));
    // The claim: only a mailbox not stamped within the window.
    const claim = (dbMocks.updateWheres[0] as { conditions: unknown[] }).conditions.at(-1) as SQL;
    expect(new PgDialect().sqlToQuery(claim)).toMatchObject({
      sql: '("ticket_mailbox_connections"."last_poll_attempt_at" IS NULL OR "ticket_mailbox_connections"."last_poll_attempt_at" <= clock_timestamp() - make_interval(secs => $1))',
      params: [30],
    });
    expect(contextMocks.runOutside).toHaveBeenCalled();
    expect(contextMocks.withSystem).toHaveBeenCalled();
  });

  it('reports false when a poll attempt stamps no row', async () => {
    dbMocks.updateResults.push([]);
    await expect(recordPollAttempt({
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID, consentAttemptId: ATTEMPT_ID,
    }, 30_000)).resolves.toBe(false);
  });

  it('returns null when a transient failure lands on a stale generation', async () => {
    dbMocks.updateResults.push([]);
    await expect(recordTransientPollFailure({
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID, consentAttemptId: ATTEMPT_ID,
    }, new Date())).resolves.toBeNull();
  });

  it('a completed poll clears the transient failure fields; a 410 cursor reset leaves them', async () => {
    const snapshot = {
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    };
    dbMocks.updateResults.push([{ id: CONNECTION_ID }], [{ id: CONNECTION_ID }]);

    await updateDeltaCursor(snapshot, null, 'delta-next', new Date(), null);
    await resetDeltaCursor(snapshot, 'delta-next');

    expect(dbMocks.updatedValues[0]).toMatchObject({ deltaLink: 'delta-next', consecutiveTransientFailures: 0, lastTransientFailureAt: null });
    expect(dbMocks.updatedValues[1]).toEqual({
      deltaLink: null,
      baselineSkippedCount: expect.anything(),
      updatedAt: expect.any(Date),
    });
    // The walk restarts, so an open baseline's count restarts; a finished one stays.
    expect(new PgDialect().sqlToQuery(dbMocks.updatedValues[1]!.baselineSkippedCount as SQL).sql.replace(/\s+/g, ' ')).toBe(
      'CASE WHEN "ticket_mailbox_connections"."baseline_completed_at" IS NULL THEN 0 ELSE "ticket_mailbox_connections"."baseline_skipped_count" END',
    );
  });

  // #10863. The real SQL runs in ticketMailboxCursor.rls.integration.test.ts; these
  // pin the shape of each write without a database.
  describe('connect baseline (#10863)', () => {
    const snapshot = {
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID, consentAttemptId: ATTEMPT_ID,
    };
    const rendered = (value: unknown) => new PgDialect().sqlToQuery(value as SQL);

    it('binding a tenant stamps the connect floor, keeping one a re-consent preserved', async () => {
      dbMocks.insertResults.push([]);
      dbMocks.selectResults.push([{ partnerId: PARTNER_ID }]);
      dbMocks.updateResults.push([{ id: CONNECTION_ID }]);

      await bindVerifiedTenant(CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID, {
        microsoftOid: MICROSOFT_OID, breezeUserId: USER_ID,
      });

      const floor = rendered(dbMocks.updatedValues[0]!.eligibleAfter);
      expect(floor.sql).toContain('COALESCE("ticket_mailbox_connections"."eligible_after", $1::timestamptz)');
      expect(new Date(floor.params[0] as string).toISOString()).toBe(floor.params[0]);
    });

    it('stamps the floor on a bind that lands in error too, so mail before the Re-test is not lost', async () => {
      dbMocks.insertResults.push([]);
      dbMocks.selectResults.push([{ partnerId: PARTNER_ID }]);
      dbMocks.updateResults.push([{ id: CONNECTION_ID }]);

      await bindVerifiedTenant(CONNECTION_ID, PARTNER_ID, ATTEMPT_ID, TENANT_ID, {
        microsoftOid: MICROSOFT_OID, breezeUserId: USER_ID,
      }, { status: 'error', lastError: 'Mailbox verification failed' });

      expect(dbMocks.updatedValues[0]!.status).toBe('error');
      expect(rendered(dbMocks.updatedValues[0]!.eligibleAfter).sql).toContain('COALESCE');
    });

    it('a reconnect clears the cursor but decides the floor from what the row was', async () => {
      dbMocks.insertResults.push([{ ...fullRow, status: 'pending_consent', tenantId: null }]);

      await createPendingConnection({
        partnerId: PARTNER_ID, mailboxAddress: 'support@example.com', displayName: null, createdBy: USER_ID,
      });

      const conflict = dbMocks.conflictUpdates[0]!;
      expect(conflict.deltaLink).toBeNull();
      const floor = rendered(conflict.eligibleAfter).sql;
      expect(floor).toContain(`"ticket_mailbox_connections"."provider" = 'm365'`);
      expect(floor).toContain(`"ticket_mailbox_connections"."status" <> 'disabled'`);
      // Kept as is, or, for a row from before the floor, taken from its last poll.
      expect(floor.replace(/\s+/g, ' ')).toContain(
        `THEN COALESCE("ticket_mailbox_connections"."eligible_after", ("ticket_mailbox_connections"."last_polled_at" - interval '5 minutes')) END`,
      );
    });

    it('a completed baseline round adds its count and closes; an unfinished one only adds', async () => {
      const polledAt = new Date('2026-11-04T10:00:00Z');
      dbMocks.updateResults.push([{ id: CONNECTION_ID }], [{ id: CONNECTION_ID }]);

      await updateDeltaCursor(snapshot, null, 'resume', polledAt, null, { skipped: 7, completed: false });
      await updateDeltaCursor(snapshot, 'resume', 'delta', polledAt, null, { skipped: 3, completed: true });

      const added = rendered(dbMocks.updatedValues[0]!.baselineSkippedCount);
      expect(added.sql).toContain('"ticket_mailbox_connections"."baseline_skipped_count" + $1');
      expect(added.params).toEqual([7]);
      expect(dbMocks.updatedValues[0]).not.toHaveProperty('baselineCompletedAt');
      expect(rendered(dbMocks.updatedValues[1]!.baselineSkippedCount).params).toEqual([3]);
      expect(dbMocks.updatedValues[1]!.baselineCompletedAt).toBe(polledAt);
    });

    it('a poll outside a baseline leaves the baseline columns alone', async () => {
      dbMocks.updateResults.push([{ id: CONNECTION_ID }]);

      await updateDeltaCursor(snapshot, 'a', 'b', new Date(), null);

      expect(dbMocks.updatedValues[0]).not.toHaveProperty('baselineSkippedCount');
      expect(dbMocks.updatedValues[0]).not.toHaveProperty('baselineCompletedAt');
    });

    it('seeds a floor only on a connected row with neither cursor nor floor', async () => {
      const at = new Date('2026-11-04T10:00:00Z');
      dbMocks.updateResults.push([{ eligibleAfter: at, baselineCompletedAt: null }]);

      await expect(seedDeltaFloor(snapshot, at)).resolves.toEqual({ eligibleAfter: at, baselineCompletedAt: null });

      const set = dbMocks.updatedValues[0]!;
      expect(rendered(set.eligibleAfter).sql).toBe(
        `COALESCE(("ticket_mailbox_connections"."last_polled_at" - interval '5 minutes'), $1::timestamptz)`,
      );
      expect(rendered(set.baselineCompletedAt).sql).toContain('"ticket_mailbox_connections"."last_polled_at" IS NOT NULL');
      const where = dbMocks.updateWheres[0] as { conditions: unknown[] };
      expect(where.conditions).toEqual(expect.arrayContaining([
        { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
        { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
      ]));
      const nullChecks = where.conditions
        .filter((condition) => !(condition as { op?: string }).op)
        .map((condition) => rendered(condition).sql);
      expect(nullChecks).toEqual([
        '"ticket_mailbox_connections"."delta_link" is null',
        '"ticket_mailbox_connections"."eligible_after" is null',
      ]);
      expect(contextMocks.withSystem).toHaveBeenCalled();
    });

    it('reports no floor when the seed lands on no row', async () => {
      dbMocks.updateResults.push([]);
      await expect(seedDeltaFloor(snapshot, new Date())).resolves.toBeNull();
    });

    it('exposes the connect baseline on floored m365 rows only', async () => {
      const base = { mailboxAddress: 'help@example.com', displayName: null, status: 'connected', lastPolledAt: null, lastMessageAt: null, lastError: null };
      const floor = new Date('2026-11-01T12:00:00Z');
      const done = new Date('2026-11-01T12:10:00Z');
      dbMocks.selectResults.push([
        { ...base, id: 'done', provider: 'm365', eligibleAfter: floor, baselineSkippedCount: 9487, baselineCompletedAt: done },
        { ...base, id: 'running', provider: 'm365', eligibleAfter: floor, baselineSkippedCount: 200, baselineCompletedAt: null },
        { ...base, id: 'legacy', provider: 'm365', eligibleAfter: null, baselineSkippedCount: 0, baselineCompletedAt: null },
        { ...base, id: 'g', provider: 'gmail', eligibleAfter: floor, baselineSkippedCount: 0, baselineCompletedAt: null },
      ]);

      const result = await listMailboxConnections(PARTNER_ID);

      expect(result.map((r) => r.connectBaseline)).toEqual([
        { skippedCount: 9487, completedAt: done },
        { skippedCount: 200, completedAt: null },
        null,
        null,
      ]);
    });
  });

  it('fails closed rather than activating a connection without matching verified ownership', async () => {
    dbMocks.updateResults.push([]);

    await expect(restoreVerifiedConnection({
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    })).resolves.toBe(false);
  });

  it('uses connected tenant and generation CAS for worker state and cursor writes', async () => {
    const snapshot = {
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    };
    dbMocks.selectResults.push([{ id: CONNECTION_ID }]);
    dbMocks.updateResults.push([{ id: CONNECTION_ID }], [{ id: CONNECTION_ID }]);

    await expect(isConnectedMailboxSnapshotCurrent(snapshot)).resolves.toBe(true);
    await expect(setConnectedMailboxStatus(snapshot, 'error', 'poll failed')).resolves.toBe(true);
    await expect(updateDeltaCursor(snapshot, null, 'delta-next', new Date(), null)).resolves.toBe(true);

    for (const where of [dbMocks.selectWheres.at(-1), ...dbMocks.updateWheres.slice(-2)]) {
      expect(where).toEqual(expect.objectContaining({
        op: 'and',
        conditions: expect.arrayContaining([
          { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
          { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
          { op: 'eq', column: ticketMailboxConnections.tenantId, value: TENANT_ID },
          { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
          { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
        ]),
      }));
    }
  });

  it('cursor writes compare-and-swap on the cursor the sweep started from (#8400)', async () => {
    const snapshot = {
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    };
    dbMocks.updateResults.push([]);

    // Another sweep already moved the cursor: the update matches no row.
    await expect(updateDeltaCursor(snapshot, 'delta-old', 'delta-next', new Date(), null)).resolves.toBe(false);
    expect(dbMocks.updateWheres.at(-1)).toEqual(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        { op: 'eq', column: ticketMailboxConnections.deltaLink, value: 'delta-old' },
      ]),
    }));
  });

  it('rechecks no-transition retests against the original status and exact generation', async () => {
    const snapshot = {
      id: CONNECTION_ID, partnerId: PARTNER_ID, tenantId: TENANT_ID,
      consentAttemptId: ATTEMPT_ID,
    };
    dbMocks.selectResults.push([{ id: CONNECTION_ID }], []);

    await expect(isMailboxConnectionSnapshotCurrent(snapshot, 'connected')).resolves.toBe(true);
    await expect(isMailboxConnectionSnapshotCurrent(snapshot, 'error')).resolves.toBe(false);

    expect(dbMocks.selectLocks).toEqual(['update', 'update']);

    expect(dbMocks.selectWheres).toEqual([
      {
        op: 'and',
        conditions: [
          { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
          { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
          { op: 'eq', column: ticketMailboxConnections.tenantId, value: TENANT_ID },
          { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
          { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
        ],
      },
      {
        op: 'and',
        conditions: [
          { op: 'eq', column: ticketMailboxConnections.id, value: CONNECTION_ID },
          { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
          { op: 'eq', column: ticketMailboxConnections.tenantId, value: TENANT_ID },
          { op: 'eq', column: ticketMailboxConnections.consentAttemptId, value: ATTEMPT_ID },
          { op: 'eq', column: ticketMailboxConnections.status, value: 'error' },
        ],
      },
    ]);
  });

  it('disable rotates the generation so in-flight snapshots cannot write afterward', async () => {
    dbMocks.updateResults.push([{ id: CONNECTION_ID }]);
    await expect(disableConnection(CONNECTION_ID, PARTNER_ID)).resolves.toBe(true);
    expect(dbMocks.updatedValues[0]?.status).toBe('disabled');
    expect(dbMocks.updatedValues[0]?.consentAttemptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('returns an exact public list DTO (incl. provider) with no tenant or processing internals', async () => {
    const publicRow = {
      id: CONNECTION_ID,
      provider: 'm365',
      orgId: null,
      orgName: null,
      mailboxAddress: 'support@example.com',
      displayName: 'Support',
      status: 'connected',
      lastPolledAt: fullRow.lastPolledAt,
      lastMessageAt: fullRow.lastMessageAt,
    };
    dbMocks.selectResults.push([{ ...publicRow, lastError: null, consentSessionLive: false, trustedArcSealers: [] }]);

    const result = await listMailboxConnections(PARTNER_ID);

    expect(result).toEqual([{ ...publicRow, verificationError: null, transientPollFailures: null, consentExpired: false, trustedArcSealers: [], gmailHandling: null, connectBaseline: null }]);
    expect(Object.keys(result[0]!)).toEqual([
      'id', 'provider', 'orgId', 'orgName', 'mailboxAddress', 'displayName', 'status', 'lastPolledAt', 'lastMessageAt', 'verificationError', 'transientPollFailures', 'consentExpired', 'trustedArcSealers', 'gmailHandling', 'connectBaseline',
    ]);
    expect(Object.keys(dbMocks.selectedFields[0] ?? {})).toEqual([
      'id', 'provider', 'orgId', 'orgName', 'mailboxAddress', 'displayName', 'status',
      'imapHost', 'imapUsername', 'imapFolder', 'lastPolledAt', 'lastMessageAt', 'lastError',
      'consecutiveTransientFailures', 'lastTransientFailureAt',
      'gmailHandledLabel', 'gmailArchiveOnHandle', 'gmailHandledError', 'gmailHandledErrorAt',
      'eligibleAfter', 'baselineSkippedCount', 'baselineCompletedAt', 'trustedArcSealers', 'consentSessionLive',
    ]);
  });

  it('surfaces the provider discriminator so a client can keep gmail rows out of the Microsoft card', async () => {
    const base = { mailboxAddress: 'help@example.com', displayName: null, status: 'connected', lastPolledAt: null, lastMessageAt: null, lastError: null };
    dbMocks.selectResults.push([
      { ...base, id: 'm', provider: 'm365' },
      { ...base, id: 'g', provider: 'gmail' },
    ]);
    const result = await listMailboxConnections(PARTNER_ID);
    expect(result.map((r) => [r.id, r.provider])).toEqual([['m', 'm365'], ['g', 'gmail']]);
  });

  it('exposes the Gmail mark-handled setting and failure code on gmail rows only', async () => {
    const base = { mailboxAddress: 'help@example.com', displayName: null, status: 'connected', lastPolledAt: null, lastMessageAt: null, lastError: null };
    const at = new Date('2026-10-05T07:00:00Z');
    dbMocks.selectResults.push([
      { ...base, id: 'm', provider: 'm365', gmailHandledLabel: null, gmailArchiveOnHandle: true, gmailHandledError: null, gmailHandledErrorAt: null },
      { ...base, id: 'g', provider: 'gmail', gmailHandledLabel: 'Breeze', gmailArchiveOnHandle: false, gmailHandledError: 'access_denied', gmailHandledErrorAt: at },
    ]);
    const result = await listMailboxConnections(PARTNER_ID);
    expect(result[0]!.gmailHandling).toBeNull();
    expect(result[1]!.gmailHandling).toEqual({ label: 'Breeze', archive: false, error: 'access_denied', errorAt: at });
  });

  it('exposes the transient poll failure count and time on m365 rows only (#8308)', async () => {
    const base = { mailboxAddress: 'help@example.com', displayName: null, status: 'connected', lastPolledAt: null, lastMessageAt: null, lastError: null };
    const at = new Date('2026-10-11T12:00:00Z');
    dbMocks.selectResults.push([
      { ...base, id: 'failing', provider: 'm365', consecutiveTransientFailures: 5, lastTransientFailureAt: at },
      { ...base, id: 'healthy', provider: 'm365', consecutiveTransientFailures: 0, lastTransientFailureAt: at },
      { ...base, id: 'g', provider: 'gmail', consecutiveTransientFailures: 2, lastTransientFailureAt: at },
    ]);
    const result = await listMailboxConnections(PARTNER_ID);
    expect(result.map((r) => r.transientPollFailures)).toEqual([{ count: 5, lastAt: at }, null, null]);
  });

  it('exposes lastError only when it is our sanitized verification reason, never poller error text', async () => {
    const base = {
      mailboxAddress: 'support@example.com', displayName: null, lastPolledAt: null, lastMessageAt: null,
    };
    dbMocks.selectResults.push([
      { ...base, id: 'a', status: 'error', lastError: 'Mailbox verification failed: Graph 403 (ErrorAccessDenied)' },
      { ...base, id: 'b', status: 'error', lastError: 'Graph GET https://graph.microsoft.com/x -> 500: {"body":"leak"}' },
    ]);
    const result = await listMailboxConnections(PARTNER_ID);
    expect(result.map((r) => r.verificationError)).toEqual([
      'Mailbox verification failed: Graph 403 (ErrorAccessDenied)',
      null,
    ]);
  });

  // #6936: a pending_consent row whose consent attempt has no live (unexpired)
  // state left can never complete — the user abandoned the flow, Microsoft never
  // redirected back, or the callback was turned away before touching the row.
  // The card renders it as "Consent not completed" instead of pending forever.
  it('flags a pending row as consentExpired only when no live consent session remains', async () => {
    const base = {
      mailboxAddress: 'support@example.com', displayName: null, lastPolledAt: null, lastMessageAt: null, lastError: null,
    };
    dbMocks.selectResults.push([
      { ...base, id: 'live', status: 'pending_consent', consentSessionLive: true },
      { ...base, id: 'dead', status: 'pending_consent', consentSessionLive: false },
      { ...base, id: 'conn', status: 'connected', consentSessionLive: false },
      { ...base, id: 'err', status: 'error', consentSessionLive: false },
    ]);
    const result = await listMailboxConnections(PARTNER_ID);
    expect(result.map((r) => [r.id, r.consentExpired])).toEqual([
      ['live', false], ['dead', true], ['conn', false], ['err', false],
    ]);
  });

  it('exposes the bare no-reason message too (exact-prefix match, no suffix)', async () => {
    dbMocks.selectResults.push([{
      id: 'c', status: 'error', mailboxAddress: 'a@a.com', displayName: null,
      lastPolledAt: null, lastMessageAt: null, lastError: 'Mailbox verification failed',
    }]);
    const result = await listMailboxConnections(PARTNER_ID);
    expect(result[0]!.verificationError).toBe('Mailbox verification failed');
  });

  // #3598: the inbound-email card uses this count to tell "no native address"
  // apart from "no inbound path at all". A count that ignored `status` would
  // report a pending/errored mailbox as a working path.
  it('counts only connected mailboxes with a live poller in the partner', async () => {
    dbMocks.selectResults.push([{ id: CONNECTION_ID }, { id: OTHER_PARTNER_ID }]);

    await expect(countConnectedMailboxes(PARTNER_ID)).resolves.toBe(2);

    expect(dbMocks.selectWheres.at(-1)).toEqual({
      op: 'and',
      conditions: [
        { op: 'eq', column: ticketMailboxConnections.partnerId, value: PARTNER_ID },
        { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
        { op: 'inArray', column: ticketMailboxConnections.provider, values: ['m365', 'gmail', 'imap'] },
      ],
    });
  });

  it('returns 0 when the partner has no connected mailboxes', async () => {
    dbMocks.selectResults.push([]);
    await expect(countConnectedMailboxes(PARTNER_ID)).resolves.toBe(0);
  });

  it('only lists active mailboxes whose tenant ownership matches both tenant and partner', async () => {
    const connectedRow = {
      id: CONNECTION_ID,
      partnerId: PARTNER_ID,
      tenantId: TENANT_ID,
      mailboxAddress: 'support@example.com',
      deltaLink: 'secret-cursor',
      consentAttemptId: ATTEMPT_ID,
    };
    dbMocks.selectResults.push([connectedRow]);

    await expect(listConnectedMailboxes()).resolves.toEqual([connectedRow]);

    expect(dbMocks.innerJoins).toEqual([{
      table: ticketMailboxTenantOwnerships,
      condition: {
        op: 'and',
        conditions: [
          { op: 'eq', column: ticketMailboxConnections.tenantId, value: ticketMailboxTenantOwnerships.tenantId },
          { op: 'eq', column: ticketMailboxConnections.partnerId, value: ticketMailboxTenantOwnerships.partnerId },
        ],
      },
    }]);
    expect(dbMocks.selectWheres).toEqual([
      {
        op: 'and',
        conditions: [
          { op: 'eq', column: ticketMailboxConnections.provider, value: 'm365' },
          { op: 'eq', column: ticketMailboxConnections.status, value: 'connected' },
        ],
      },
    ]);
    expect(Object.keys(dbMocks.selectedFields[0] ?? {})).toEqual([
      'id', 'partnerId', 'tenantId', 'mailboxAddress', 'deltaLink',
      'consentAttemptId', 'eligibleAfter', 'baselineCompletedAt', 'trustedArcSealers',
    ]);
    // #8308: oldest attempt first, never-attempted first of all, id as tie-breaker.
    expect(dbMocks.selectOrders).toHaveLength(1);
    const [byAttempt, byId] = dbMocks.selectOrders[0]!;
    expect(new PgDialect().sqlToQuery(byAttempt as SQL).sql)
      .toBe('"ticket_mailbox_connections"."last_poll_attempt_at" ASC NULLS FIRST');
    expect(byId).toBe(ticketMailboxConnections.id);
    expect(contextMocks.runOutside).toHaveBeenCalledOnce();
    expect(contextMocks.withSystem).toHaveBeenCalledOnce();
  });
});

describe('probeMailbox', () => {
  beforeEach(() => fetchMock.mockReset());

  it('returns ok on a 200 from the mailbox messages endpoint', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ value: [] }) });
    const r = await probeMailbox(TENANT_ID, 'support@a.com');
    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/users/support%40a.com/messages?%24top=1'),
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  it('returns an error string on 403 (access policy not scoped)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => 'denied' });
    const r = await probeMailbox(TENANT_ID, 'support@a.com');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/403/);
  });

  it.each([
    [401, 'auth'], [403, 'policy'], [404, 'policy'], [429, 'transient'], [503, 'transient'],
  ])('#7569: classifies Graph %i as %s', async (status, kind) => {
    fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({}) });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).kind).toBe(kind);
  });

  it('exposes a sanitized reason: status + Graph error.code, never the message body', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: { code: 'ErrorAccessDenied', message: 'Access is denied for tenant secret-stuff' } }),
    });
    const r = await probeMailbox(TENANT_ID, 'support@a.com');
    expect(r.reason).toBe('Graph 403 (ErrorAccessDenied)');
    expect(JSON.stringify(r)).not.toContain('secret-stuff');
  });

  it('reason is status-only when the body is not JSON or the code is not a plain identifier', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: async () => { throw new Error('bad json'); } });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).reason).toBe('Graph 404');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ error: { code: 'has spaces & <script>' } }) });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).reason).toBe('Graph 404');
  });

  it('reason is status-only when error.code is not a string (malformed Graph body)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: { code: 12345 } }) });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).reason).toBe('Graph 500');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: { code: ['x'] } }) });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).reason).toBe('Graph 500');
  });

  it('accepts a 64-char code at the length boundary, rejects 65', async () => {
    const at = 'A'.repeat(64);
    const over = 'A'.repeat(65);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: { code: at } }) });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).reason).toBe(`Graph 400 (${at})`);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: { code: over } }) });
    expect((await probeMailbox(TENANT_ID, 'a@a.com')).reason).toBe('Graph 400');
  });

  it('reports a stable, non-leaking reason when token acquisition fails', async () => {
    const { getMailboxToken } = await import('./mailboxToken');
    vi.mocked(getMailboxToken).mockRejectedValueOnce(new Error('AADSTS700016: app not found in tenant secret-xyz'));
    const r = await probeMailbox(TENANT_ID, 'a@a.com');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('token acquisition failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
