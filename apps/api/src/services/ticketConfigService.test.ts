import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbMocks } = vi.hoisted(() => ({
  dbMocks: {
    // FIFO queue of results for successive db.select()...(where|orderBy|limit) terminals
    selectResults: [] as unknown[][],
    insertResult: [] as unknown[],
    insertErrors: [] as unknown[],
    updateResult: [] as unknown[],
    insertedValues: [] as Record<string, unknown>[],
    conflictArgs: [] as Record<string, unknown>[],
    updateSetArgs: [] as Record<string, unknown>[],
    // Predicates passed to .where() on select() and update() terminals. The
    // mocked drizzle operators (and/eq/inArray below) build plain JSON sentinels,
    // so tests can introspect that a query actually filters on partnerId/parseStatus
    // — not merely that an empty result was seeded.
    whereArgs: [] as unknown[],
  },
}));

vi.mock('../db', () => {
  const dbObj: any = {
    select: vi.fn(() => ({
      from: vi.fn(() => {
        const result = () => dbMocks.selectResults.shift() ?? [];
        const chain: any = {
          where: vi.fn((predicate: unknown) => {
            dbMocks.whereArgs.push(predicate);
            const r = result();
            const orderByResult: any = Object.assign(
              // orderBy is awaitable on its own (statuses select terminates here)…
              Promise.resolve(r),
              // …and also exposes .limit().offset() for the paginated queue read.
              { limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve(r)) })) },
            );
            // .limit() is awaitable AND exposes .for('share'/'update') — the org
            // SHARE barrier (readOrgStampingDefaults, #3778) terminates on .for().
            const limitResult: any = Object.assign(
              Promise.resolve(r),
              { for: vi.fn(() => Promise.resolve(r)) },
            );
            return {
              limit: vi.fn(() => limitResult),
              orderBy: vi.fn(() => orderByResult),
              then: (res: (v: unknown) => unknown, rej: (e?: unknown) => unknown) =>
                Promise.resolve(r).then(res, rej),
            };
          }),
        };
        chain.leftJoin = vi.fn(() => chain);
        return chain;
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((vals: Record<string, unknown>) => {
        dbMocks.insertedValues.push(vals);
        const returning = () => {
          const err = dbMocks.insertErrors.shift();
          if (err) return Promise.reject(err);
          return Promise.resolve(dbMocks.insertResult);
        };
        return {
          returning: vi.fn(returning),
          onConflictDoNothing: vi.fn(() => ({ returning: vi.fn(returning) })),
          onConflictDoUpdate: vi.fn((arg: Record<string, unknown>) => {
            dbMocks.conflictArgs.push(arg);
            // priority upsert has no .returning(); make the chain awaitable AND
            // expose .returning() for the org-settings path.
            const thenable: any = {
              returning: vi.fn(returning),
              then: (res: (v: unknown) => unknown, rej: (e?: unknown) => unknown) => {
                const e = dbMocks.insertErrors.shift();
                if (e) return Promise.reject(e).then(res, rej);
                return Promise.resolve(dbMocks.insertResult).then(res, rej);
              },
            };
            return thenable;
          }),
        };
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((vals: Record<string, unknown>) => {
        dbMocks.updateSetArgs.push(vals);
        const where = (predicate?: unknown) => {
          dbMocks.whereArgs.push(predicate);
          const thenable: any = {
            returning: vi.fn(() => Promise.resolve(dbMocks.updateResult)),
            then: (res: (v: unknown) => unknown, rej: (e?: unknown) => unknown) =>
              Promise.resolve(dbMocks.updateResult).then(res, rej),
          };
          return thenable;
        };
        return { where: vi.fn(where) };
      }),
    })),
  };
  // db.transaction hands the SAME mock back, so a service that opens its own
  // transaction (upsertOrgTicketSettings, #3778) exercises the identical queue.
  dbObj.transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(dbObj));
  return {
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    db: dbObj,
    withDbTransactionIfHeld: (fn: () => unknown) => fn(),
  };
});

// Mock the drizzle-orm comparison operators so .where() predicates are plain,
// introspectable JSON sentinels. The schema mock below uses string column names
// (e.g. ticketEmailInbound.partnerId === 'partnerId'), so eq('partnerId', 'p-1')
// becomes { __op: 'eq', column: 'partnerId', value: 'p-1' }. and(...) nests the
// children so a test can assert a query references a given column. Everything
// else (asc/desc/count/sql) is preserved from the real module.
vi.mock('drizzle-orm', async (importActual) => {
  const actual = await importActual<typeof import('drizzle-orm')>();
  return {
    ...actual,
    and: vi.fn((...conds: unknown[]) => ({ __op: 'and', conds })),
    eq: vi.fn((column: unknown, value: unknown) => ({ __op: 'eq', column, value })),
    ne: vi.fn((column: unknown, value: unknown) => ({ __op: 'ne', column, value })),
    inArray: vi.fn((column: unknown, values: unknown) => ({ __op: 'inArray', column, values })),
  };
});

vi.mock('../db/schema', () => ({
  ticketStatuses: {
    id: 'id', partnerId: 'partnerId', name: 'name', coreStatus: 'coreStatus',
    color: 'color', sortOrder: 'sortOrder', isSystem: 'isSystem', isActive: 'isActive',
    updatedAt: 'updatedAt',
  },
  ticketPrioritySettings: {
    id: 'id', partnerId: 'partnerId', priority: 'priority', label: 'label',
    responseSlaMinutes: 'responseSlaMinutes', resolutionSlaMinutes: 'resolutionSlaMinutes',
    updatedAt: 'updatedAt',
  },
  orgTicketSettings: {
    id: 'id', orgId: 'orgId', slaOverrides: 'slaOverrides',
    updatedAt: 'updatedAt',
  },
  partners: {
    id: 'id', slug: 'slug', settings: 'settings', currencyCode: 'partnerCurrencyCode',
  },
  ticketEmailInbound: {
    id: 'id', partnerId: 'partnerId', fromAddress: 'fromAddress', toAddress: 'toAddress',
    subject: 'subject', parseStatus: 'parseStatus', error: 'error', ticketId: 'ticketId',
    raw: 'raw', createdAt: 'createdAt',
  },
  organizations: {
    id: 'id', partnerId: 'partnerId', currencyCode: 'orgCurrencyCode',
  },
  customerEmailDomains: {
    id: 'id', partnerId: 'partnerId', orgId: 'orgId', domain: 'domain',
    autoCreateContact: 'autoCreateContact', isActive: 'isActive', createdBy: 'createdBy',
    createdAt: 'createdAt', updatedAt: 'updatedAt',
  },
}));

// ticketStatusEnum is read at module load for CoreTicketStatus type/values.
// Spread the real module and override only the enum this suite reads: other
// schema modules (db/schema/tickets, and through it the deliverable tables)
// import real pgEnum builders from here at module-eval time, so a
// replace-everything mock breaks them.
vi.mock('../db/schema/portal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/schema/portal')>()),
  ticketStatusEnum: { enumValues: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] },
}));

// getConfig() is read in getTicketConfig's inbound block to resolve the platform
// inbound domain; toggle it per-case via configRef.
const { configRef } = vi.hoisted(() => ({ configRef: { current: { TICKETS_INBOUND_DOMAIN: 'tickets.example.com' as string | undefined } } }));
vi.mock('../config/validate', () => ({ getConfig: () => configRef.current }));

// The M365 mailbox count is a separate partner-scoped query (#3598); mock it so
// the inbound tests stay on ticketConfigService's own FIFO of select results.
// countConnectedMailboxes' own filtering is covered in connectionService.test.ts.
const { countConnectedMailboxesMock } = vi.hoisted(() => ({ countConnectedMailboxesMock: vi.fn(async () => 0) }));
vi.mock('./ticketMailbox/connectionService', () => ({ countConnectedMailboxes: countConnectedMailboxesMock }));

// createTicket lives in ./ticketService — mock it so convert doesn't hit the
// real ticket-creation service (DB inserts, event emission, SLA resolution).
const replyMock = vi.hoisted(() => vi.fn());
const { createTicketMock } = vi.hoisted(() => ({ createTicketMock: vi.fn() }));
vi.mock('./ticketService', async () => {
  const actual = await vi.importActual<typeof import('./ticketService')>('./ticketService');
  return { ...actual, createTicket: createTicketMock, writeRequesterRepliedOutbox: replyMock };
});

// The domain views are built by the verification service (its own suite covers
// them); here they are a marker so the tests prove WHICH columns the CRUD paths
// select and that every returned row passes through the view builder.
const { viewSpy } = vi.hoisted(() => ({ viewSpy: vi.fn() }));
vi.mock('./portalDomainVerification', () => ({
  customerDomainRowColumns: () => ({ id: 'id', domain: 'domain', orgId: 'orgId' }),
  buildCustomerDomainViews: async (rows: Array<Record<string, unknown>>) => {
    viewSpy(rows);
    return rows.map((r) => ({ ...r, viewed: true }));
  },
}));

import {
  getTicketConfig, createTicketStatus, updateTicketStatus, reorderTicketStatuses,
  upsertPrioritySettings, upsertOrgTicketSettings, getOrgTicketSettings,
  TicketConfigServiceError, findStatusByName, listActiveStatusNames,
  listEmailInboundQueue, convertEmailInbound, dismissEmailInbound,
  createCustomerEmailDomain, updateCustomerEmailDomain, listCustomerEmailDomains,
  extractFromName,
} from './ticketConfigService';

const PARTNER = 'p-1';
const ORG = 'o-1';
const STATUS_ID = 's-1';

beforeEach(() => {
  dbMocks.selectResults.length = 0;
  dbMocks.insertedValues.length = 0;
  dbMocks.conflictArgs.length = 0;
  dbMocks.updateSetArgs.length = 0;
  dbMocks.whereArgs.length = 0;
  dbMocks.insertErrors.length = 0;
  dbMocks.insertResult = [];
  dbMocks.updateResult = [];
  countConnectedMailboxesMock.mockClear();
  countConnectedMailboxesMock.mockResolvedValue(0);
});

// Recursively flatten a predicate sentinel (eq/inArray/and) into its leaf clauses.
function flattenPredicate(p: unknown): Array<{ __op: string; column?: unknown; value?: unknown; values?: unknown }> {
  if (!p || typeof p !== 'object') return [];
  const node = p as { __op?: string; conds?: unknown[]; column?: unknown; value?: unknown; values?: unknown };
  if (node.__op === 'and') return (node.conds ?? []).flatMap(flattenPredicate);
  if (node.__op) return [node as { __op: string }];
  return [];
}

// Does any captured .where() predicate filter on the given column?
function whereHasColumn(predicate: unknown, column: string): boolean {
  return flattenPredicate(predicate).some((c) => c.column === column);
}

// Does any captured .where() predicate carry an inArray filter on the column
// against exactly the given value set (order-independent)?
function whereHasInArray(predicate: unknown, column: string, expected: string[]): boolean {
  return flattenPredicate(predicate).some(
    (c) =>
      c.__op === 'inArray' &&
      c.column === column &&
      Array.isArray(c.values) &&
      (c.values as unknown[]).length === expected.length &&
      expected.every((v) => (c.values as unknown[]).includes(v)),
  );
}

describe('getTicketConfig', () => {
  it('merges priority defaults for unset priorities', async () => {
    dbMocks.selectResults.push([{ id: 's-1', name: 'New', coreStatus: 'new', color: null, sortOrder: 0, isSystem: true, isActive: true }]); // (1) statuses
    dbMocks.selectResults.push([{ priority: 'high', label: 'High', responseSlaMinutes: 30, resolutionSlaMinutes: 120 }]); // (2) priorities
    dbMocks.selectResults.push([{ slug: 'acme', settings: {} }]); // (3) partners row (new — keeps the FIFO aligned)
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.statuses).toHaveLength(1);
    expect(cfg.priorities.high).toEqual({ label: 'High', responseSlaMinutes: 30, resolutionSlaMinutes: 120 });
    expect(cfg.priorities.low).toEqual({ label: null, responseSlaMinutes: null, resolutionSlaMinutes: null });
    expect(cfg.priorities.normal).toEqual({ label: null, responseSlaMinutes: null, resolutionSlaMinutes: null });
    expect(cfg.priorities.urgent).toEqual({ label: null, responseSlaMinutes: null, resolutionSlaMinutes: null });
  });
});

describe('getTicketConfig aiReplies block (W07 #4176)', () => {
  it('returns the stored disclosure line, or null for the default', async () => {
    dbMocks.selectResults.push([], [], [{ slug: 'acme', settings: { ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 4 } } } }]);
    expect((await getTicketConfig('p-1')).aiReplies).toEqual({ line: 'Thanks for writing in to the team!' });
    dbMocks.selectResults.push([], [], [{ slug: 'acme', settings: {} }]);
    expect((await getTicketConfig('p-1')).aiReplies).toEqual({ line: null });
  });
});

describe('getTicketConfig inbound block', () => {
  beforeEach(() => { configRef.current.TICKETS_INBOUND_DOMAIN = 'tickets.example.com'; });

  function enqueueForInbound(partnerRow: unknown) {
    dbMocks.selectResults.push([]); // (1) statuses
    dbMocks.selectResults.push([]); // (2) priorities
    dbMocks.selectResults.push([partnerRow]); // (3) partners row
  }

  it('derives the platform inbound address from slug when no override', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { enabled: true, autoresponderEnabled: false } } } });
    const cfg = await getTicketConfig('p-1');
    expect(cfg.inbound.enabled).toBe(true);
    expect(cfg.inbound.address).toBe('acme@tickets.example.com');
    expect(cfg.inbound.addressOverride).toBeNull();
    expect(cfg.inbound.autoresponderEnabled).toBe(false);
    expect(cfg.inbound.slug).toBe('acme');
    expect(cfg.inbound.domainConfigured).toBe(true);
  });
  it('prefers an explicit address override (self-hosted) and exposes it as addressOverride', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { address: 'support@tickets.acme.com' } } } });
    const cfg = await getTicketConfig('p-1');
    expect(cfg.inbound.address).toBe('support@tickets.acme.com');
    expect(cfg.inbound.addressOverride).toBe('support@tickets.acme.com');
  });
  // #3597: `enabled` must read back with the SAME default the ingestion gate uses
  // (loadPartnerInboundPolicy: absent → true), or the card renders an "off" toggle
  // for a partner whose mail is still being ingested — the original bug.
  it('defaults enabled=true, autoresponderEnabled=true, addressOverride=null when config absent', async () => {
    enqueueForInbound({ slug: 'acme', settings: {} });
    const cfg = await getTicketConfig('p-1');
    expect(cfg.inbound.enabled).toBe(true);
    expect(cfg.inbound.autoresponderEnabled).toBe(true);
    expect(cfg.inbound.defaultTriageOrgId).toBeNull();
    expect(cfg.inbound.addressOverride).toBeNull();
  });
  it('surfaces an explicit enabled=false (the gate honors it)', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { enabled: false } } } });
    const cfg = await getTicketConfig('p-1');
    expect(cfg.inbound.enabled).toBe(false);
  });
  it('surfaces auto-reply subject/body from partner settings, defaulting to null', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { autoresponseSubject: 'Hi {{ticket_number}}', autoresponseBody: 'Body' } } } });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.autoresponseSubject).toBe('Hi {{ticket_number}}');
    expect(cfg.inbound.autoresponseBody).toBe('Body');
  });
  it('defaults auto-reply subject/body to null when unset', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: {} } } });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.autoresponseSubject).toBeNull();
    expect(cfg.inbound.autoresponseBody).toBeNull();
  });
  it('reports domainConfigured=false and empty address when TICKETS_INBOUND_DOMAIN is unset', async () => {
    configRef.current.TICKETS_INBOUND_DOMAIN = undefined;
    enqueueForInbound({ slug: 'acme', settings: {} });
    const cfg = await getTicketConfig('p-1');
    expect(cfg.inbound.domainConfigured).toBe(false);
    expect(cfg.inbound.address).toBe('');
  });
  // #3599: the card's "no inbound domain" copy branches on this — self-hosted
  // readers get the TICKETS_INBOUND_DOMAIN variable name, hosted partners don't.
  it.each([
    ['true', true],
    ['false', false],
    [undefined, false],
  ] as const)('reports isHosted=%s → %s', async (raw, expected) => {
    const prev = process.env.IS_HOSTED;
    if (raw === undefined) delete process.env.IS_HOSTED;
    else process.env.IS_HOSTED = raw;
    try {
      enqueueForInbound({ slug: 'acme', settings: {} });
      const cfg = await getTicketConfig('p-1');
      expect(cfg.inbound.isHosted).toBe(expected);
    } finally {
      if (prev === undefined) delete process.env.IS_HOSTED;
      else process.env.IS_HOSTED = prev;
    }
  });
  // #3598: an M365-only partner has no inbound domain by design. The card needs
  // the mailbox count to tell that apart from "nothing is configured".
  it('reports connectedMailboxCount for the partner alongside domainConfigured=false', async () => {
    configRef.current.TICKETS_INBOUND_DOMAIN = undefined;
    countConnectedMailboxesMock.mockResolvedValue(2);
    enqueueForInbound({ slug: 'acme', settings: {} });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.domainConfigured).toBe(false);
    expect(cfg.inbound.connectedMailboxCount).toBe(2);
    expect(countConnectedMailboxesMock).toHaveBeenCalledWith(PARTNER);
  });
  it('reports connectedMailboxCount=0 when no mailbox is connected', async () => {
    enqueueForInbound({ slug: 'acme', settings: {} });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.connectedMailboxCount).toBe(0);
  });
  it('defaults unknownSenderMode=quarantine and dropUnverifiedSenders=false when absent', async () => {
    enqueueForInbound({ slug: 'acme', settings: {} });
    const cfg = await getTicketConfig('p-1');
    expect(cfg.inbound.unknownSenderMode).toBe('quarantine');
    expect(cfg.inbound.dropUnverifiedSenders).toBe(false);
    expect(cfg.inbound.staffForwardRouting).toBe(false);
    expect(cfg.inbound.triageUnknownSenders).toBe(false);
  });
  it('surfaces staffForwardRouting=true so the card can read it back and preserve it', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { staffForwardRouting: true } } } });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.staffForwardRouting).toBe(true);
  });
  it('surfaces defaultAssigneeUserId (null when unset) so the card can show and preserve it', async () => {
    enqueueForInbound({ slug: 'acme', settings: {} });
    expect((await getTicketConfig(PARTNER)).inbound.defaultAssigneeUserId).toBeNull();
    const user = '55555555-5555-4555-8555-555555555555';
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { defaultAssigneeUserId: user } } } });
    expect((await getTicketConfig(PARTNER)).inbound.defaultAssigneeUserId).toBe(user);
  });
  it('surfaces an explicit unknownSenderMode=drop and dropUnverifiedSenders=true', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { unknownSenderMode: 'drop', dropUnverifiedSenders: true } } } });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.unknownSenderMode).toBe('drop');
    expect(cfg.inbound.dropUnverifiedSenders).toBe(true);
    expect(cfg.inbound.triageUnknownSenders).toBe(false);
  });
  it('maps legacy triageUnknownSenders=true -> unknownSenderMode=triage (back-compat)', async () => {
    enqueueForInbound({ slug: 'acme', settings: { ticketing: { inbound: { triageUnknownSenders: true } } } });
    const cfg = await getTicketConfig(PARTNER);
    expect(cfg.inbound.unknownSenderMode).toBe('triage');
    expect(cfg.inbound.triageUnknownSenders).toBe(true);
  });
});

describe('createTicketStatus', () => {
  it('inserts a non-system active row', async () => {
    dbMocks.insertResult = [{ id: 's-9', name: 'Triage' }];
    const row = await createTicketStatus(PARTNER, { name: 'Triage', coreStatus: 'open' });
    expect(row).toEqual({ id: 's-9', name: 'Triage' });
    const vals = dbMocks.insertedValues[0]!;
    expect(vals).toMatchObject({ partnerId: PARTNER, name: 'Triage', coreStatus: 'open', sortOrder: 0, isSystem: false, isActive: true, color: null });
  });

  it('maps a suppressed conflict (onConflictDoNothing returns zero rows) to STATUS_NAME_TAKEN 409', async () => {
    // The insert uses .onConflictDoNothing().returning() so a name collision never
    // raises at the statement level (see the comment on createTicketStatus) — it
    // surfaces as an empty .returning() result instead of a thrown 23505.
    dbMocks.insertResult = [];
    await expect(createTicketStatus(PARTNER, { name: 'New', coreStatus: 'new' }))
      .rejects.toMatchObject({ status: 409, code: 'STATUS_NAME_TAKEN' });
  });
});

describe('updateTicketStatus', () => {
  it('throws STATUS_NOT_FOUND when no row belongs to the partner', async () => {
    dbMocks.selectResults.push([]); // load
    await expect(updateTicketStatus(PARTNER, STATUS_ID, { name: 'X' }))
      .rejects.toMatchObject({ status: 404, code: 'STATUS_NOT_FOUND' });
  });

  it('rejects remapping a system row coreStatus (SYSTEM_STATUS_IMMUTABLE)', async () => {
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'new', isSystem: true }]);
    await expect(updateTicketStatus(PARTNER, STATUS_ID, { coreStatus: 'closed' }))
      .rejects.toMatchObject({ status: 400, code: 'SYSTEM_STATUS_IMMUTABLE' });
  });

  it('rejects deactivating a system row (SYSTEM_STATUS_REQUIRED)', async () => {
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'new', isSystem: true }]);
    await expect(updateTicketStatus(PARTNER, STATUS_ID, { isActive: false }))
      .rejects.toMatchObject({ status: 400, code: 'SYSTEM_STATUS_REQUIRED' });
  });

  it('allows renaming + recoloring a system row (same coreStatus is fine)', async () => {
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'new', isSystem: true }]); // load
    dbMocks.selectResults.push([]); // name pre-check: no duplicate
    dbMocks.updateResult = [{ id: STATUS_ID, name: 'Brand New' }];
    const row = await updateTicketStatus(PARTNER, STATUS_ID, { name: 'Brand New', color: '#112233', coreStatus: 'new' });
    expect(row).toEqual({ id: STATUS_ID, name: 'Brand New' });
    const patch = dbMocks.updateSetArgs[0]!;
    expect(patch).toMatchObject({ name: 'Brand New', color: '#112233' });
    expect(patch.updatedAt).toBeInstanceOf(Date);
  });

  it('allows deactivating a non-system row', async () => {
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'open', isSystem: false }]);
    dbMocks.updateResult = [{ id: STATUS_ID, isActive: false }];
    const row = await updateTicketStatus(PARTNER, STATUS_ID, { isActive: false });
    expect(row).toEqual({ id: STATUS_ID, isActive: false });
    expect(dbMocks.updateSetArgs[0]!).toMatchObject({ isActive: false });
  });

  it('throws STATUS_NAME_TAKEN 409 from the pre-check when another status already has that name', async () => {
    // The pre-check SELECT finds a conflicting row before the UPDATE ever runs —
    // this is the fix for the 23505-clobbers-409 bug (see the comment on
    // updateTicketStatus): no statement-level unique violation is raised.
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'open', isSystem: false }]); // load
    dbMocks.selectResults.push([{ one: 'other-status-id' }]); // pre-check: conflicting row found
    await expect(updateTicketStatus(PARTNER, STATUS_ID, { name: 'New' }))
      .rejects.toMatchObject({ status: 409, code: 'STATUS_NAME_TAKEN' });
    // The pre-check excludes the row being updated and scopes to the partner.
    const dupWhere = dbMocks.whereArgs[dbMocks.whereArgs.length - 1];
    expect(whereHasColumn(dupWhere, 'partnerId')).toBe(true);
  });

  it('maps a name unique violation on update to STATUS_NAME_TAKEN (concurrent-writer backstop)', async () => {
    // The pre-check SELECT finds no duplicate, but a concurrent writer inserts the
    // same name between the pre-check and the UPDATE — the isUniqueNameViolation
    // catch is the backstop for that race.
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'open', isSystem: false }]); // load
    dbMocks.selectResults.push([]); // pre-check: no duplicate at check time
    dbMocks.updateResult = []; // unused; error path
    // force the update returning to reject
    const { db } = await import('../db');
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.reject(Object.assign(new Error('dup'), { code: '23505', constraint: 'ticket_statuses_partner_name_uq' }))),
        })),
      })),
    }) as any);
    await expect(updateTicketStatus(PARTNER, STATUS_ID, { name: 'New' }))
      .rejects.toMatchObject({ code: 'STATUS_NAME_TAKEN', status: 409 });
  });

  it('throws STATUS_NOT_FOUND 404 when the UPDATE affects no rows (TOCTOU guard)', async () => {
    // Row exists at load time but is deleted before the UPDATE executes.
    dbMocks.selectResults.push([{ id: STATUS_ID, coreStatus: 'open', isSystem: false }]); // load
    dbMocks.selectResults.push([]); // pre-check: no duplicate
    dbMocks.updateResult = []; // UPDATE returns empty — row was deleted between SELECT and UPDATE
    await expect(updateTicketStatus(PARTNER, STATUS_ID, { name: 'X' }))
      .rejects.toMatchObject({ status: 404, code: 'STATUS_NOT_FOUND' });
  });
});

describe('reorderTicketStatuses', () => {
  it('assigns sortOrder=index and skips ids that do not belong to the partner', async () => {
    // ownership query returns only s-1 and s-3 (s-2 belongs to another partner)
    dbMocks.selectResults.push([{ id: 's-1' }, { id: 's-3' }]);
    const res = await reorderTicketStatuses(PARTNER, ['s-1', 's-2', 's-3']);
    expect(res).toEqual({ updated: 2 });
    // two updates fired, with sortOrder 0 and 2 (index positions of the owned ids)
    expect(dbMocks.updateSetArgs).toHaveLength(2);
    expect(dbMocks.updateSetArgs[0]!).toMatchObject({ sortOrder: 0 });
    expect(dbMocks.updateSetArgs[1]!).toMatchObject({ sortOrder: 2 });
  });
});

describe('upsertPrioritySettings', () => {
  it('upserts each provided priority via onConflictDoUpdate on (partnerId, priority)', async () => {
    // re-read at end:
    dbMocks.selectResults.push([{ priority: 'high', label: 'High', responseSlaMinutes: 30, resolutionSlaMinutes: 90 }]);
    const result = await upsertPrioritySettings(PARTNER, {
      priorities: {
        high: { label: 'High', responseSlaMinutes: 30, resolutionSlaMinutes: 90 },
        urgent: { responseSlaMinutes: 15 },
      },
    });
    expect(dbMocks.conflictArgs).toHaveLength(2);
    expect(dbMocks.conflictArgs[0]!.target).toEqual(['partnerId', 'priority']);
    expect(result.high).toEqual({ label: 'High', responseSlaMinutes: 30, resolutionSlaMinutes: 90 });
    // urgent only set responseSlaMinutes; label not provided => not in set patch
    expect(dbMocks.conflictArgs[1]!.set).not.toHaveProperty('label');
    expect(dbMocks.conflictArgs[1]!.set).toMatchObject({ responseSlaMinutes: 15 });
  });
});

describe('getOrgTicketSettings', () => {
  it('returns defaults when no row exists', async () => {
    dbMocks.selectResults.push([{
      partnerId: 'p-1',
      orgCurrency: 'USD',
      slaOverrides: null,
    }]); // (1) organizations ⟕ org_ticket_settings (caller RLS)
    dbMocks.selectResults.push([{ currencyCode: 'USD' }]); // (2) partners (system context)
    const res = await getOrgTicketSettings(ORG);
    expect(res).toEqual({
      orgId: ORG,
      slaOverrides: {},
      orgCurrency: 'USD',
      partnerCurrency: 'USD',
    });
  });

  it('reports org and partner currencies separately after an org currency change', async () => {
    dbMocks.selectResults.push([{
      partnerId: 'p-1',
      orgCurrency: 'EUR',
      slaOverrides: {},
    }]);
    dbMocks.selectResults.push([{ currencyCode: 'USD' }]);
    const res = await getOrgTicketSettings(ORG);
    expect(res).toMatchObject({ orgCurrency: 'EUR', partnerCurrency: 'USD' });
    // The partner lookup is keyed by the org's partner id, not by the caller's
    // accessible-partner list (org-scoped tokens have none).
    expect(JSON.stringify(dbMocks.whereArgs.at(-1))).toContain('p-1');
  });
});

describe('upsertOrgTicketSettings', () => {
  it('replaces the SLA map on conflict and returns only ticket settings', async () => {
    const slaOverrides = { high: { responseMinutes: 30 } };
    dbMocks.insertResult = [{ slaOverrides }];
    dbMocks.selectResults.push([{ currencyCode: 'EUR' }]);
    const res = await upsertOrgTicketSettings(ORG, { slaOverrides });
    expect(dbMocks.insertedValues[0]).toEqual({ orgId: ORG, slaOverrides });
    expect(dbMocks.conflictArgs[0]).toEqual({
      target: 'orgId', set: { slaOverrides, updatedAt: expect.any(Date) },
    });
    expect(res).toEqual({ orgId: ORG, slaOverrides });
  });

  it('preserves the SLA map when no supported setting is provided', async () => {
    dbMocks.insertResult = [{ slaOverrides: { high: { responseMinutes: 30 } } }];
    dbMocks.selectResults.push([{ currencyCode: 'EUR' }]);
    await upsertOrgTicketSettings(ORG, {});
    expect(dbMocks.insertedValues[0]).toEqual({ orgId: ORG });
    expect(dbMocks.conflictArgs[0]!.set).toEqual({ updatedAt: expect.any(Date) });
  });

  it('allows explicitly clearing all SLA overrides', async () => {
    dbMocks.insertResult = [{ slaOverrides: {} }];
    dbMocks.selectResults.push([{ currencyCode: 'JPY' }]);
    expect(await upsertOrgTicketSettings(ORG, { slaOverrides: {} }))
      .toEqual({ orgId: ORG, slaOverrides: {} });
    expect(dbMocks.insertedValues[0]).toEqual({ orgId: ORG, slaOverrides: {} });
  });

  it('maps an inaccessible or missing org to 404 before writing', async () => {
    dbMocks.selectResults.push([]);
    await expect(upsertOrgTicketSettings(ORG, { slaOverrides: {} }))
      .rejects.toMatchObject({ code: 'ORG_NOT_FOUND', status: 404 });
    expect(dbMocks.insertedValues).toEqual([]);
  });
});

describe('TicketConfigServiceError', () => {
  it('defaults to status 400', () => {
    const e = new TicketConfigServiceError('x');
    expect(e.status).toBe(400);
    expect(e.name).toBe('TicketConfigServiceError');
  });
});

// ── findStatusByName ──────────────────────────────────────────────────────

const ACTIVE_STATUS_ROWS = [
  { id: 's-1', partnerId: PARTNER, coreStatus: 'new' as const, name: 'New', isActive: true, isSystem: true },
  { id: 's-2', partnerId: PARTNER, coreStatus: 'open' as const, name: 'Waiting on vendor', isActive: true, isSystem: false },
  { id: 's-3', partnerId: PARTNER, coreStatus: 'pending' as const, name: 'Pending', isActive: true, isSystem: true },
];

describe('findStatusByName', () => {
  it('returns the matching row when the name exists (exact case)', async () => {
    dbMocks.selectResults.push(ACTIVE_STATUS_ROWS);
    const row = await findStatusByName(PARTNER, 'Waiting on vendor');
    expect(row).not.toBeNull();
    expect(row!.id).toBe('s-2');
    expect(row!.coreStatus).toBe('open');
  });

  it('matches case-insensitively', async () => {
    dbMocks.selectResults.push(ACTIVE_STATUS_ROWS);
    const row = await findStatusByName(PARTNER, 'WAITING ON VENDOR');
    expect(row).not.toBeNull();
    expect(row!.id).toBe('s-2');
  });

  it('returns null for an unknown name', async () => {
    dbMocks.selectResults.push(ACTIVE_STATUS_ROWS);
    const row = await findStatusByName(PARTNER, 'Nonexistent status');
    expect(row).toBeNull();
  });

  it('returns null when the partner has no active statuses', async () => {
    dbMocks.selectResults.push([]);
    const row = await findStatusByName(PARTNER, 'New');
    expect(row).toBeNull();
  });
});

// ── listActiveStatusNames ─────────────────────────────────────────────────

describe('listActiveStatusNames', () => {
  it('returns the names of all active rows', async () => {
    dbMocks.selectResults.push(ACTIVE_STATUS_ROWS.map((r) => ({ name: r.name })));
    const names = await listActiveStatusNames(PARTNER);
    expect(names).toEqual(['New', 'Waiting on vendor', 'Pending']);
  });

  it('returns an empty array when the partner has no active rows', async () => {
    dbMocks.selectResults.push([]);
    const names = await listActiveStatusNames(PARTNER);
    expect(names).toEqual([]);
  });
});

// ── listEmailInboundQueue ─────────────────────────────────────────────────

describe('listEmailInboundQueue', () => {
  it('returns quarantined+failed rows scoped to the partner with pagination', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', fromAddress: 'jane@x.com', toAddress: 'acme@tickets.example.com', subject: 'printer', parseStatus: 'quarantined', error: null, ticketId: null, createdAt: new Date('2026-06-13T00:00:00Z') }]); // rows
    dbMocks.selectResults.push([{ total: 1 }]); // count
    const res = await listEmailInboundQueue('p-1', { page: 1, limit: 50 });
    expect(res.data).toHaveLength(1);
    expect(res.data[0]!.parseStatus).toBe('quarantined');
    expect(res.pagination).toEqual({ page: 1, limit: 50, total: 1 });
    // The query filters on partnerId AND limits parseStatus to exactly the two
    // review statuses — a widened filter (e.g. dropping the inArray) would fail.
    expect(whereHasColumn(dbMocks.whereArgs[0], 'partnerId')).toBe(true);
    expect(whereHasInArray(dbMocks.whereArgs[0], 'parseStatus', ['quarantined', 'failed'])).toBe(true);
  });
  it('caps limit at 100 and floors page at 1', async () => {
    dbMocks.selectResults.push([]); // rows
    dbMocks.selectResults.push([{ total: 0 }]); // count
    const res = await listEmailInboundQueue('p-1', { page: 0, limit: 9999 });
    expect(res.pagination.limit).toBe(100);
    expect(res.pagination.page).toBe(1);
  });
});

// ── convertEmailInbound / dismissEmailInbound ─────────────────────────────

const ACTOR = { kind: 'user' as const, userId: 'admin-u-1', name: 'Ada Admin' };

describe('convertEmailInbound', () => {
  beforeEach(() => createTicketMock.mockReset());

  it('creates a source:email ticket for the chosen org and links the row', async () => {
    // raw is the UNTRANSFORMED Mailgun form body: stripped-text + full From header.
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 'printer', toAddress: 'acme@tickets.example.com', raw: { 'stripped-text': 'help me', from: '"Jane Doe" <jane@x.com>', sender: 'jane@x.com' } }]); // row read
    dbMocks.selectResults.push([{ id: 'o-1' }]); // org guard read
    dbMocks.updateResult = [{ id: 'r-1', fromAddress: 'jane@x.com', toAddress: 'acme@tickets.example.com', subject: 'printer', parseStatus: 'created', error: null, ticketId: 't-9', createdAt: new Date() }];
    createTicketMock.mockResolvedValue({ id: 't-9', internalNumber: 'T-2026-0007' });
    const row = await convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR);
    // Body comes from stripped-text and the submitter name is parsed from the
    // From header — NOT the non-existent raw.text / raw.fromName keys.
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'o-1', source: 'email', submitterEmail: 'jane@x.com', description: 'help me', submitterName: 'Jane Doe' }),
      ACTOR,
    );
    expect(replyMock).not.toHaveBeenCalled();
    expect(row.ticketId).toBe('t-9');
    expect(row.parseStatus).toBe('created');
  });
  it('reads the From header of a converted row in linear time', async () => {
    dbMocks.selectResults.push([{ id: 'r-2', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 's', toAddress: 'acme@tickets.example.com', raw: { 'stripped-text': 'help', from: `${' '.repeat(2000)}x` } }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = [{ id: 'r-2', fromAddress: 'jane@x.com', toAddress: 'acme@tickets.example.com', subject: 's', parseStatus: 'created', error: null, ticketId: 't-9', createdAt: new Date() }];
    createTicketMock.mockResolvedValue({ id: 't-9' });
    const started = performance.now();
    await convertEmailInbound('p-1', 'r-2', 'o-1', ACTOR);
    expect(performance.now() - started).toBeLessThan(100);
    expect(createTicketMock).toHaveBeenCalledWith(expect.objectContaining({ submitterName: undefined }), ACTOR);
  });

  it('extractFromName reads the display name exactly as the previous pattern did', () => {
    const reference = (header: string) => {
      const m = header.match(/^\s*"?([^"<]+?)"?\s*</);
      return m ? (m[1] ?? '').trim() : '';
    };
    const fixed = ['"Jane Doe" <jane@x.com>', 'Jane Doe <jane@x.com>', 'jane@x.com', '<jane@x.com>', '  "<x>', '"" <x>', ' " a " <x>', 'a"b <x>', '"a" "b" <x>', '"a"  \t<x>', 'a\u00a0<x>', ''];
    for (const header of fixed) expect([header, extractFromName(header)]).toEqual([header, reference(header)]);
    const alphabet = ['"', '<', '>', ' ', '\t', 'a', 'b', '@', '\u00a0'];
    const random = (seed: number) => () => {
      // mulberry32: 32-bit integer steps (Math.imul), so the sequence does not
      // collapse the way a float LCG does.
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };
    const next = random(0x1f2e3d);
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i += 1) {
      let header = '';
      for (let j = next() % 18; j > 0; j -= 1) header += alphabet[next() % alphabet.length];
      seen.add(header);
      expect([header, extractFromName(header)]).toEqual([header, reference(header)]);
    }
    expect(seen.size).toBeGreaterThan(15_000);
  });

  it('converts a MICROSOFT 365 row with its body and sender name (#8299)', async () => {
    // Build `raw` with the real Graph normalizer, so the Convert path and the
    // normalizer cannot drift apart again: Convert must read what Graph writes.
    const { normalizeGraphMessage } = await import('./ticketMailbox/normalizeGraphMessage');
    const raw = normalizeGraphMessage({
      id: 'graph-1',
      subject: 'printer down',
      from: { emailAddress: { address: 'cust@client.example', name: 'Chris Customer' } },
      body: { contentType: 'html', content: '<p>the printer is on fire</p>' },
    }, 'p-1', 'help@client.example').raw;
    dbMocks.selectResults.push([{ id: 'm-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'cust@client.example', subject: 'printer down', toAddress: 'help@client.example', raw }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = [{ id: 'm-1', fromAddress: 'cust@client.example', toAddress: 'help@client.example', subject: 'printer down', parseStatus: 'created', error: null, ticketId: 't-9', createdAt: new Date() }];
    createTicketMock.mockResolvedValue({ id: 't-9' });
    await convertEmailInbound('p-1', 'm-1', 'o-1', ACTOR);
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'the printer is on fire', submitterName: 'Chris Customer', submitterEmail: 'cust@client.example' }),
      ACTOR,
    );
  });

  it('converts a GMAIL row from its neutral raw keys (bodyText/fromName), not the Mailgun keys', async () => {
    // A Gmail row's raw has no stripped-text/body-plain/from; it carries neutral
    // bodyText + fromName (normalizeGmailMessage). Reading only the Mailgun keys
    // produced an empty description and no submitter name for every Gmail convert.
    dbMocks.selectResults.push([{ id: 'g-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'cust@client.example', subject: 'printer down', toAddress: 'help@client.example', raw: { gmailMessageId: 'gm-1', bodyText: 'the printer is on fire', fromName: 'Chris Customer' } }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = [{ id: 'g-1', fromAddress: 'cust@client.example', toAddress: 'help@client.example', subject: 'printer down', parseStatus: 'created', error: null, ticketId: 't-9', createdAt: new Date() }];
    createTicketMock.mockResolvedValue({ id: 't-9' });
    await convertEmailInbound('p-1', 'g-1', 'o-1', ACTOR);
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'the printer is on fire', submitterName: 'Chris Customer', submitterEmail: 'cust@client.example' }),
      ACTOR,
    );
  });
  it('falls back to body-plain when stripped-text is absent', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 'printer', toAddress: 'acme@tickets.example.com', raw: { 'body-plain': 'plain body only', from: 'jane@x.com' } }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = [{ id: 'r-1', fromAddress: 'jane@x.com', toAddress: null, subject: 'printer', parseStatus: 'created', error: null, ticketId: 't-9', createdAt: new Date() }];
    createTicketMock.mockResolvedValue({ id: 't-9' });
    await convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR);
    // bare-address From header yields no display name → undefined.
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'plain body only', submitterName: undefined }),
      ACTOR,
    );
  });
  it('claims the row out of the review state BEFORE creating the ticket (claim-first ordering)', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 'printer', toAddress: 'acme@tickets.example.com', raw: { 'stripped-text': 'help' } }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = [{ id: 'r-1', fromAddress: 'jane@x.com', toAddress: null, subject: 'printer', parseStatus: 'created', error: null, ticketId: 't-9', createdAt: new Date() }];
    createTicketMock.mockResolvedValue({ id: 't-9' });
    await convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR);
    // First UPDATE is the claim: set parse_status='created', gated on the row
    // still being in a review status (quarantined/failed) and scoped to the partner.
    expect(dbMocks.updateSetArgs[0]).toEqual({ parseStatus: 'created' });
    const claimWhere = dbMocks.whereArgs.find((p) => whereHasInArray(p, 'parseStatus', ['quarantined', 'failed']));
    expect(claimWhere).toBeDefined();
    expect(whereHasColumn(claimWhere, 'partnerId')).toBe(true);
    // Second UPDATE links the ticket id.
    expect(dbMocks.updateSetArgs[1]).toEqual({ ticketId: 't-9' });
  });
  it('does NOT create a ticket when the claim UPDATE races to zero rows (raced dismiss)', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 'printer', toAddress: 'acme@tickets.example.com', raw: { 'stripped-text': 'help' } }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = []; // claim UPDATE affects 0 rows — a concurrent dismiss won the race
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'ignored' }]); // read again: handled meanwhile
    await expect(convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR)).rejects.toMatchObject({ code: 'INBOUND_ROW_ALREADY_RESOLVED', status: 409 });
    // Critical: no ticket was created — the lost race never orphans a ticket.
    expect(createTicketMock).not.toHaveBeenCalled();
  });
  it('propagates a createTicket rejection without leaving the row half-updated', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 'printer', toAddress: 'acme@tickets.example.com', raw: { 'stripped-text': 'help' } }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]);
    dbMocks.updateResult = [{ id: 'r-1', fromAddress: 'jane@x.com', toAddress: null, subject: 'printer', parseStatus: 'created', error: null, ticketId: null, createdAt: new Date() }];
    createTicketMock.mockRejectedValueOnce(new Error('ticket service boom'));
    // The error propagates (non-service error) so handleServiceError rethrows and
    // the request transaction rolls the claim back. Convert must reject.
    await expect(convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR)).rejects.toThrow('ticket service boom');
    // Only the claim UPDATE ran; the ticket-link UPDATE never fired.
    expect(dbMocks.updateSetArgs).toHaveLength(1);
    expect(dbMocks.updateSetArgs[0]).toEqual({ parseStatus: 'created' });
  });
  it('throws INBOUND_ROW_NOT_FOUND when the row is not under this partner', async () => {
    dbMocks.selectResults.push([]); // scoped row read → []
    await expect(convertEmailInbound('p-1', 'r-x', 'o-1', ACTOR)).rejects.toMatchObject({ code: 'INBOUND_ROW_NOT_FOUND' });
    expect(createTicketMock).not.toHaveBeenCalled();
    // The row read filtered on partnerId (defense-in-depth atop partner-axis RLS).
    expect(whereHasColumn(dbMocks.whereArgs[0], 'partnerId')).toBe(true);
  });
  it('throws INBOUND_ROW_ALREADY_RESOLVED for a non-queue row (idempotency)', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'created' }]);
    await expect(convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR)).rejects.toMatchObject({ code: 'INBOUND_ROW_ALREADY_RESOLVED' });
    expect(createTicketMock).not.toHaveBeenCalled();
  });
  it('throws INBOUND_ROW_NO_SENDER when the row has no from address', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: null, subject: 'x', toAddress: 'acme@tickets.example.com', raw: {} }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]); // org guard (still read before the sender check; order tolerant)
    await expect(convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR)).rejects.toMatchObject({ code: 'INBOUND_ROW_NO_SENDER' });
    expect(createTicketMock).not.toHaveBeenCalled();
  });
  it('throws INBOUND_ROW_NO_SENDER for a whitespace-only from address', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: '   ', subject: 'x', toAddress: 'acme@tickets.example.com', raw: {} }]);
    dbMocks.selectResults.push([{ id: 'o-1' }]); // org guard
    await expect(convertEmailInbound('p-1', 'r-1', 'o-1', ACTOR)).rejects.toMatchObject({ code: 'INBOUND_ROW_NO_SENDER', status: 400 });
    expect(createTicketMock).not.toHaveBeenCalled();
  });
  it('throws ORG_NOT_ACCESSIBLE when the chosen org is not under the partner', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined', fromAddress: 'jane@x.com', subject: 'x', toAddress: 'acme@tickets.example.com', raw: {} }]);
    dbMocks.selectResults.push([]); // org guard read → []
    await expect(convertEmailInbound('p-1', 'r-1', 'o-other', ACTOR)).rejects.toMatchObject({ code: 'ORG_NOT_ACCESSIBLE' });
    expect(createTicketMock).not.toHaveBeenCalled();
  });
});

describe('dismissEmailInbound', () => {
  it("sets parse_status='ignored' scoped to (id, partnerId)", async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'failed' }]); // row read
    dbMocks.updateResult = [{ id: 'r-1', fromAddress: null, toAddress: null, subject: null, parseStatus: 'ignored', error: null, ticketId: null, createdAt: new Date() }];
    const row = await dismissEmailInbound('p-1', 'r-1');
    expect(row.parseStatus).toBe('ignored');
    // Both the read and the UPDATE filter on partnerId (the tenant boundary).
    expect(dbMocks.whereArgs.every((p) => whereHasColumn(p, 'partnerId'))).toBe(true);
    expect(dbMocks.whereArgs.length).toBeGreaterThanOrEqual(2);
  });
  it('throws INBOUND_ROW_NOT_FOUND for a foreign-partner row', async () => {
    dbMocks.selectResults.push([]); // scoped read returns []
    await expect(dismissEmailInbound('p-1', 'r-x')).rejects.toMatchObject({ code: 'INBOUND_ROW_NOT_FOUND' });
    // The read that returned [] actually filtered on partnerId — it isn't NOT_FOUND
    // merely because an empty result was seeded.
    expect(whereHasColumn(dbMocks.whereArgs[0], 'partnerId')).toBe(true);
  });
  it('leaves an email alone that became a ticket after it was read', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'quarantined' }]);
    dbMocks.updateResult = []; // the convert won
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'created' }]);
    await expect(dismissEmailInbound('p-1', 'r-1')).rejects.toMatchObject({ code: 'INBOUND_ROW_ALREADY_RESOLVED', status: 409 });
    expect(dbMocks.whereArgs.some((p) => whereHasInArray(p, 'parseStatus', ['quarantined', 'failed']))).toBe(true);
  });
  it('throws INBOUND_ROW_ALREADY_RESOLVED for an already-ignored row', async () => {
    dbMocks.selectResults.push([{ id: 'r-1', partnerId: 'p-1', parseStatus: 'ignored' }]);
    await expect(dismissEmailInbound('p-1', 'r-1')).rejects.toMatchObject({ code: 'INBOUND_ROW_ALREADY_RESOLVED' });
  });
});

// ── createCustomerEmailDomain ─────────────────────────────────────────────

describe('createCustomerEmailDomain', () => {
  const DOMAIN_ACTOR = { userId: 'u-1' };

  it('creates a domain mapping for an org under the partner', async () => {
    dbMocks.selectResults.push([{ id: 'o-1' }]); // org guard
    dbMocks.insertResult = [{ id: 'd-1', domain: 'acme.com', orgId: 'o-1' }];
    const row = await createCustomerEmailDomain(
      PARTNER,
      { orgId: 'o-1', domain: 'acme.com', autoCreateContact: true },
      DOMAIN_ACTOR,
    );
    // returned through the explicit projection + view builder, never the raw row
    expect(row).toEqual({ id: 'd-1', domain: 'acme.com', orgId: 'o-1', viewed: true });
    expect(viewSpy).toHaveBeenCalledTimes(1);
  });

  it('throws ORG_NOT_ACCESSIBLE when the org is not under the partner', async () => {
    dbMocks.selectResults.push([]); // org guard fails
    await expect(
      createCustomerEmailDomain(PARTNER, { orgId: 'o-x', domain: 'acme.com', autoCreateContact: true }, DOMAIN_ACTOR),
    ).rejects.toMatchObject({ status: 400, code: 'ORG_NOT_ACCESSIBLE' });
  });

  it('refuses a Breeze-managed org (the partner\'s Quick Support org) with 409 ORG_PROTECTED, before any write', async () => {
    dbMocks.selectResults.push([{ id: 'o-qs', type: 'quick_support' }]); // org guard
    dbMocks.insertResult = [{ id: 'dom-qs', domain: 'acme.com', orgId: 'o-qs' }];
    await expect(
      createCustomerEmailDomain(PARTNER, { orgId: 'o-qs', domain: 'acme.com', autoCreateContact: true }, DOMAIN_ACTOR),
    ).rejects.toMatchObject({ status: 409, code: 'ORG_PROTECTED' });
  });

  it('maps a suppressed conflict (onConflictDoNothing returns zero rows) to DOMAIN_ALREADY_MAPPED 409', async () => {
    // The insert uses .onConflictDoNothing().returning() so a domain collision
    // never raises at the statement level (see the comment on
    // createCustomerEmailDomain) — it surfaces as an empty .returning() result.
    dbMocks.selectResults.push([{ id: 'o-1' }]); // org guard
    dbMocks.insertResult = [];
    await expect(
      createCustomerEmailDomain(PARTNER, { orgId: 'o-1', domain: 'acme.com', autoCreateContact: true }, DOMAIN_ACTOR),
    ).rejects.toMatchObject({ status: 409, code: 'DOMAIN_ALREADY_MAPPED' });
  });
});

// ── updateCustomerEmailDomain / listCustomerEmailDomains ──────────────────

describe('updateCustomerEmailDomain', () => {
  it('writes only orgId / autoCreateContact / isActive, even if the input carries verification columns', async () => {
    dbMocks.updateResult = [{ id: 'd-1', domain: 'acme.com', orgId: 'o-1' }];
    const hostile = {
      isActive: false,
      verifiedAt: new Date(), verifiedMethod: 'dns_txt', verificationToken: 'x', verifiedEvidence: { via: 'x' },
    } as unknown as Parameters<typeof updateCustomerEmailDomain>[2];
    const row = await updateCustomerEmailDomain(PARTNER, 'd-1', hostile);
    expect(Object.keys(dbMocks.updateSetArgs[0]!).sort()).toEqual(['isActive', 'updatedAt']);
    expect(row).toMatchObject({ id: 'd-1', viewed: true });
  });

  it('picks orgId (the repoint) and autoCreateContact when given', async () => {
    dbMocks.selectResults.push([{ id: 'o-2' }]); // org guard
    dbMocks.updateResult = [{ id: 'd-1', domain: 'acme.com', orgId: 'o-2' }];
    await updateCustomerEmailDomain(PARTNER, 'd-1', { orgId: 'o-2', autoCreateContact: false });
    expect(Object.keys(dbMocks.updateSetArgs[0]!).sort()).toEqual(['autoCreateContact', 'orgId', 'updatedAt']);
  });

  it('refuses to repoint a mapping at a Breeze-managed org', async () => {
    dbMocks.selectResults.push([{ id: 'o-qs', type: 'quick_support' }]); // org guard
    dbMocks.updateResult = [{ id: 'dom-qs', domain: 'acme.com', orgId: 'o-qs' }];
    await expect(updateCustomerEmailDomain(PARTNER, 'dom-qs', { orgId: 'o-qs' })).rejects.toMatchObject({ status: 409, code: 'ORG_PROTECTED' });
    expect(dbMocks.updateSetArgs).toEqual([]);
  });

  it('still throws DOMAIN_MAPPING_NOT_FOUND 404 when no row matches', async () => {
    dbMocks.updateResult = [];
    await expect(updateCustomerEmailDomain(PARTNER, 'd-x', { isActive: true })).rejects.toMatchObject({ status: 404, code: 'DOMAIN_MAPPING_NOT_FOUND' });
  });
});

describe('listCustomerEmailDomains', () => {
  it('returns viewed rows carrying the org name (additive over the old list shape)', async () => {
    dbMocks.selectResults.push([{ id: 'd-1', domain: 'acme.com', orgId: 'o-1', orgName: 'ACME' }]);
    const rows = await listCustomerEmailDomains(PARTNER);
    expect(rows).toEqual([{ id: 'd-1', domain: 'acme.com', orgId: 'o-1', orgName: 'ACME', viewed: true }]);
  });

  it('adds an org filter for the org-scoped list', async () => {
    dbMocks.selectResults.push([]);
    await listCustomerEmailDomains(PARTNER, { orgId: 'o-1' });
    const predicate = JSON.stringify(dbMocks.whereArgs.at(-1));
    expect(predicate).toContain('o-1');
    expect(predicate).toContain(PARTNER);
  });
});
