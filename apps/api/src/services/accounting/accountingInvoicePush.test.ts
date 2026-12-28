import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Guarded invoice-push coordinator (Phase C, Task 3 —
 * .superpowers/sdd/2026-09-01-quickbooks-phase-c-invoice-push/task-3-brief.md).
 *
 * Mirrors the mocking pattern in accountingMappingService.test.ts: mock `db`,
 * `resolveConnectionAndToken`/`syncMappedEntity` (accountingMappingService),
 * the provider registry, and Sentry, then exercise the real coordinator logic
 * against those mocks.
 */
const {
  selectMock,
  insertMock,
  updateMock,
  resolveConnectionMock,
  resolveLiveConnectionMock,
  assertConnectionStillLiveMock,
  syncMappedEntityMock,
  enqueueAccountingInvoiceVoidMock,
  enqueuePaymentPushMock,
  fanOutOwedPaymentsMock,
  pushInvoiceMock,
  voidInvoiceMock,
  captureExceptionMock,
  AccountingMappingError,
  providerExtras,
} = vi.hoisted(() => {
  // Mirrors the real 4-arg signature (status includes 429; opts.retryAfterMs / throttleSource / cause).
  class AccountingMappingError extends Error {
    readonly retryAfterMs?: number;
    readonly throttleSource?: string;
    constructor(
      public readonly code: string,
      public readonly status: 404 | 409 | 429 | 502,
      message: string,
      opts: { retryAfterMs?: number; throttleSource?: string; cause?: unknown } = {},
    ) {
      super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
      this.name = 'AccountingMappingError';
      this.retryAfterMs = opts.retryAfterMs;
      this.throttleSource = opts.throttleSource;
    }
  }
  return {
    selectMock: vi.fn(),
    insertMock: vi.fn(),
    updateMock: vi.fn(),
    resolveConnectionMock: vi.fn(),
    resolveLiveConnectionMock: vi.fn(),
    assertConnectionStillLiveMock: vi.fn(),
    syncMappedEntityMock: vi.fn(),
    enqueueAccountingInvoiceVoidMock: vi.fn(),
    enqueuePaymentPushMock: vi.fn(),
    fanOutOwedPaymentsMock: vi.fn(),
    pushInvoiceMock: vi.fn(),
    voidInvoiceMock: vi.fn(),
    captureExceptionMock: vi.fn(),
    AccountingMappingError,
    providerExtras: {} as Record<string, unknown>,
  };
});

vi.mock('../../db', () => ({
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  db: { select: selectMock, insert: insertMock, update: updateMock },
  hasDbAccessContext: () => ctx.depth > 0,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

vi.mock('./accountingMappingService', () => ({
  resolveConnection: resolveConnectionMock,
  resolveLiveConnection: resolveLiveConnectionMock,
  assertConnectionStillLive: assertConnectionStillLiveMock,
  syncMappedEntity: syncMappedEntityMock,
  AccountingMappingError,
}));

vi.mock('../../jobs/accountingSyncWorker', () => ({
  enqueueAccountingInvoiceVoid: enqueueAccountingInvoiceVoidMock,
  enqueueAccountingPaymentPush: enqueuePaymentPushMock,
}));

// Phase D2, spec decision 10: a landed invoice push fans its payments out. The
// coordinator's own suite proves what fanOutOwedPayments selects; this file
// proves the invoice push CALLS it, in the right place, and survives it failing.
// #15344: the coordinator makes sure that a void found after a push is owed.
// The writes themselves run on real Postgres in accountingInvoiceOutbox.integration.test.ts.
const { oweInvoiceVoidMock } = vi.hoisted(() => ({ oweInvoiceVoidMock: vi.fn(async () => {}) }));
vi.mock('./accountingInvoiceOutbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./accountingInvoiceOutbox')>()),
  oweInvoiceVoid: oweInvoiceVoidMock,
}));

vi.mock('./accountingPaymentPush', () => ({
  fanOutOwedPayments: fanOutOwedPaymentsMock,
}));

/**
 * Stands in for the real AsyncLocalStorage context stack. `runCtx` is the
 * `DbContextRunner` the coordinator now takes; it logs enter/exit and tracks
 * depth so a test can prove each DB phase ran in its own short context and
 * that nothing was held across a QuickBooks call. The db mock's
 * `hasDbAccessContext` reads the same depth, so the real (unmocked)
 * `dbContextGuard.assertNoAmbientDbContext` runs its real logic.
 */
const ctx = vi.hoisted(() => ({ depth: 0, events: [] as string[] }));
const runCtx = async <T>(fn: () => Promise<T>): Promise<T> => {
  ctx.depth++;
  ctx.events.push('ctx:enter');
  try {
    return await fn();
  } finally {
    ctx.events.push('ctx:exit');
    ctx.depth--;
  }
};

vi.mock('./providerRegistry', () => ({
  getAccountingProvider: () => ({
    pushInvoice: pushInvoiceMock,
    voidInvoice: voidInvoiceMock,
    ...providerExtras,
  }),
  // An unknown id returns a sentinel, never 'QuickBooks', so a caller that
  // passes the wrong value (a display name, undefined) cannot pass by default.
  accountingProviderDisplayName: (id: string) =>
    ({ quickbooks: 'QuickBooks', xero: 'Xero' } as Record<string, string>)[id] ?? `UNKNOWN_PROVIDER:${String(id)}`,
}));

vi.mock('../sentry', () => ({ captureException: captureExceptionMock }));

import { InvoicePushQuestion } from './accountingInvoiceMatch';
import { invoices, invoiceLines, accountingEntityMappings } from '../../db/schema';
import {
  pushInvoiceToAccounting,
  voidInvoiceInAccounting,
  AccountingInvoicePushError,
} from './accountingInvoicePush';
import { qboErrorToProviderError } from './quickbooksFault';
import { AccountingProviderError } from './accountingProviderError';

const PARTNER = 'p1';
const ORG = 'org-a';
const INVOICE = 'inv-1';
const CONN_ID = 'c1';

function conn(overrides: Record<string, unknown> = {}) {
  return {
    id: CONN_ID, partnerId: PARTNER, provider: 'quickbooks', realmId: 'r1',
    environment: 'sandbox', status: 'connected', homeCurrency: 'USD', multiCurrencyEnabled: false,
    defaultIncomeAccountRef: '79', defaultTaxCodeRef: 'TAX-1',
    realmIdFingerprint: null, pullPayments: true, pushPayments: true, lastReconcileAt: null, cdcCursor: null,
    ...overrides,
  };
}

function liveConn(overrides: Record<string, unknown> = {}) {
  return { ...conn(overrides), accessToken: 'fresh-token' };
}

interface InvRow {
  id: string; partnerId: string; orgId: string; invoiceNumber: string | null; status: string;
  currencyCode: string; issueDate: string | null; dueDate: string | null;
  subtotal: string; taxTotal: string; total: string;
  /** #8604 W03: line detail frozen at issue — optional; NULL/absent = a
   *  pre-W03 row, which renders (and pushes) with the defaults. */
  lineGrouping?: string | null; lineShowDate?: boolean | null;
  lineShowNote?: boolean | null; lineShowWorkedTime?: boolean | null;
}
interface LineRow {
  id: string; invoiceId: string; catalogItemId: string | null; name: string | null; description: string | null;
  quantity: string; unitPrice: string; lineTotal: string; taxable: boolean; sortOrder: number;
  customerVisible: boolean;
  /** #6467: worked minutes for a time_entry line — optional so existing
   *  fixtures (all non-time-entry) are unaffected. */
  workedMinutes?: number | null;
  /** #8604: 'time_entry' marks the lines the note toggle applies to. */
  sourceType?: string | null;
  /** #8603: partner-local work day of a time-entry line (YYYY-MM-DD). */
  workDate?: string | null;
}
interface MappingRow {
  id: string; integrationId: string; partnerId: string; breezeEntityType: string; breezeEntityId: string;
  remoteEntityType: string; remoteEntityId: string | null; remoteSyncToken: string | null;
  remoteCurrencyCode: string | null; remoteDocNumber: string | null;
  linkStatus: string; syncStatus: string; lastError: string | null;
  updatedAt?: Date; createUnclearSince?: Date | null; createCheckedAt?: Date | null; pushQuestion?: unknown; pendingOp?: string | null; pendingSince?: Date | null;
}

function conditionContainsValue(obj: unknown, value: string, seen = new Set<unknown>()): boolean {
  if (obj === value) return true;
  if (obj && typeof obj === 'object') {
    if (seen.has(obj)) return false;
    seen.add(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) {
      if (conditionContainsValue(v, value, seen)) return true;
    }
  }
  return false;
}

function pgUniqueViolation(constraint: string) {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint_name: constraint,
  });
}

let currentInvoices: InvRow[] = [];
let currentLines: LineRow[] = [];
let currentMappings: MappingRow[] = [];
const insertedValues: Array<Record<string, unknown>> = [];
const updatedPatches: Array<{ table: unknown; patch: Record<string, unknown> }> = [];

function defaultInvoice(overrides: Partial<InvRow> = {}): InvRow {
  return {
    id: INVOICE, partnerId: PARTNER, orgId: ORG, invoiceNumber: 'INV-2026-0001', status: 'sent',
    currencyCode: 'USD', issueDate: '2026-09-01', dueDate: '2026-10-01',
    subtotal: '100.00', taxTotal: '7.00', total: '107.00',
    ...overrides,
  };
}

function defaultLines(overrides: Partial<LineRow>[] = []): LineRow[] {
  if (overrides.length === 0) {
    return [{
      id: 'line-1', invoiceId: INVOICE, catalogItemId: null, name: 'Widget', description: null,
      quantity: '1', unitPrice: '100.00', lineTotal: '100.00', taxable: true, sortOrder: 0,
      customerVisible: true,
    }];
  }
  return overrides.map((o, i) => ({
    id: `line-${i + 1}`, invoiceId: INVOICE, catalogItemId: null, name: `Line ${i + 1}`, description: null,
    quantity: '1', unitPrice: '100.00', lineTotal: '100.00', taxable: true, sortOrder: i,
    customerVisible: true,
    ...o,
  }));
}

/**
 * Walks a REAL (unmocked) drizzle-orm compiled SQL tree — invoices/
 * invoiceLines/accountingEntityMappings are real schema imports here, not
 * mocked, so `eq(...)`/`and(...)` produce genuine SQL objects with a
 * `queryChunks` tree. Mirrors the `flattenSql` technique in
 * ticketService.test.ts (memory/vacuous_drizzle_where_clause_assertions):
 * walking the COMPILED SQL proves a real `eq(column, value)` call happened
 * against a real Column, rather than trusting a mock that ignores its `where`/
 * `orderBy` arguments entirely (the vacuity a mutation-test caught here —
 * adding a stray `customerVisible` filter or swapping `orderBy(sortOrder)`
 * for `orderBy(id)` left every assertion green because nothing inspected the
 * compiled condition).
 */
function sqlColumnsAndValues(node: unknown): { columns: string[]; values: unknown[] } {
  const columns: string[] = [];
  const values: unknown[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const rec = n as Record<string, unknown>;
    if (Array.isArray(rec.queryChunks)) {
      for (const c of rec.queryChunks as unknown[]) walk(c);
      return;
    }
    if (Array.isArray(rec.value)) return; // StringChunk punctuation (" = ", " and ", …) — not data
    if (typeof rec.name === 'string' && 'columnType' in rec) { columns.push(rec.name); return; } // Column ref
    if ('value' in rec && 'encoder' in rec) { values.push(rec.value); return; } // bound Param
  };
  walk(node);
  return { columns, values };
}

// Captured verbatim from the mocked `where`/`orderBy` calls issued against
// `invoiceLines` specifically, so tests can prove (not assume) what the
// coordinator actually queried for — reset on every setup().
let lastLinesWhereCond: unknown = null;
let lastLinesOrderByArg: unknown = null;

function orgMappingRow(overrides: Partial<MappingRow> = {}): MappingRow {
  return {
    id: 'map-org-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'org', breezeEntityId: ORG,
    remoteEntityType: 'Customer', remoteEntityId: 'qb-cust-1', remoteSyncToken: '0',
    remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
    ...overrides,
  };
}

// #4544: the exact shape `markInvoiceDeletedRemotely` (accountingPaymentPull.ts)
// leaves behind — sync_status flipped to 'error', last_error the sentinel
// literal, remote_entity_id deliberately NOT cleared (Phase D decision 2).
function remoteDeletedInvoiceMappingRow(overrides: Partial<MappingRow> = {}): MappingRow {
  return {
    id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
    remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
    remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'error',
    lastError: 'Deleted in QuickBooks',
    ...overrides,
  };
}

function setup(opts: {
  invoice?: Partial<InvRow>;
  lines?: Partial<LineRow>[];
  mappings?: MappingRow[];
} = {}) {
  currentLines = defaultLines(opts.lines);
  // Mirror the real invariant (`computeInvoiceTotals`): an invoice's subtotal
  // is the sum of its CUSTOMER-VISIBLE line totals. A test that supplies its
  // own lines gets a matching subtotal unless it overrides `subtotal` on
  // purpose (the #7161 totals-mismatch refusal tests do exactly that).
  const derivedSubtotal = opts.lines && opts.invoice?.subtotal === undefined
    ? (currentLines
      .filter((l) => l.customerVisible)
      .reduce((sum, l) => sum + Math.round(Number(l.lineTotal) * 100), 0) / 100).toFixed(2)
    : undefined;
  currentInvoices = [defaultInvoice({
    ...(derivedSubtotal !== undefined ? { subtotal: derivedSubtotal } : {}),
    ...opts.invoice,
  })];
  currentMappings = (opts.mappings ?? [orgMappingRow()]).map((m) => ({ updatedAt: new Date(), ...m }));
  lastLinesWhereCond = null;
  lastLinesOrderByArg = null;

  selectMock.mockImplementation(() => ({
    from: (table: unknown) => ({
      where: (cond: unknown) => {
        // invoiceLines is scoped by invoiceId (already partner-verified via the
        // invoice row lookup), mirroring invoiceService.getInvoice's own
        // unscoped `where(eq(invoiceLines.invoiceId, invoiceId))` — every OTHER
        // table's read must still carry the partner id.
        if (table !== invoiceLines && !conditionContainsValue(cond, PARTNER)) {
          throw new Error('query issued without partner scoping — every read must filter by partnerId');
        }
        let rows: unknown[];
        if (table === invoices) rows = currentInvoices;
        else if (table === invoiceLines) { lastLinesWhereCond = cond; rows = currentLines; }
        else if (table === accountingEntityMappings) rows = currentMappings;
        else rows = [];
        return {
          orderBy: (arg: unknown) => {
            if (table === invoiceLines) lastLinesOrderByArg = arg;
            return Promise.resolve(rows);
          },
          limit: () => Promise.resolve(rows),
          for: () => Promise.resolve(rows),
          then: (resolve: (v: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
        };
      },
    }),
  }));
}

function stubInsert() {
  let n = 0;
  insertMock.mockImplementation(() => ({
    values: (v: Record<string, unknown>) => {
      n++;
      const row = { id: `gen-${n}`, lastError: null, createdAt: new Date(), updatedAt: new Date(), ...v };
      const finalize = () => {
        insertedValues.push(row);
        currentMappings.push(row as unknown as MappingRow);
        return Promise.resolve([row]);
      };
      return { returning: finalize };
    },
  }));
}

function stubUpdate() {
  updateMock.mockImplementation((table: unknown) => ({
    set: (patch: Record<string, unknown>) => ({
      where: (cond: unknown) => ({
        returning: () => {
          if (!conditionContainsValue(cond, PARTNER)) {
            throw new Error('update issued without partner scoping — every write must filter by partnerId');
          }
          updatedPatches.push({ table, patch });
          const idx = currentMappings.findIndex((row) => conditionContainsValue(cond, row.id));
          if (idx === -1) return Promise.resolve([]);
          // A CASE over the row's own columns: the real database runs it in
          // accountingInvoiceOutbox.integration.test.ts. Here the row keeps its value.
          const { createUnclearSince, ...plain } = patch;
          const settled = createUnclearSince === null || createUnclearSince instanceof Date ? { createUnclearSince } : {};
          currentMappings[idx] = { createUnclearSince: null, ...currentMappings[idx], ...plain, ...settled } as MappingRow;
          return Promise.resolve([currentMappings[idx]]);
        },
      }),
    }),
  }));
}

// Row-level "insert would violate accounting_entity_mappings_breeze_uniq"
// simulation, toggled per-test.
let insertUniqueViolation: string | null = null;

function stubInsertWithViolation() {
  insertMock.mockImplementation(() => ({
    values: () => ({
      returning: () => {
        if (insertUniqueViolation) return Promise.reject(pgUniqueViolation(insertUniqueViolation));
        return Promise.resolve([]);
      },
    }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  ctx.depth = 0;
  ctx.events.length = 0;
  insertedValues.length = 0;
  updatedPatches.length = 0;
  insertUniqueViolation = null;
  for (const k of Object.keys(providerExtras)) delete providerExtras[k];
  stubInsert();
  stubUpdate();
  setup();
  resolveConnectionMock.mockResolvedValue(conn());
  resolveLiveConnectionMock.mockResolvedValue(liveConn());
  syncMappedEntityMock.mockImplementation(async ({ breezeEntityType, breezeEntityId }: { breezeEntityType: string; breezeEntityId: string }) => {
    const idx = currentMappings.findIndex((m) => m.breezeEntityType === breezeEntityType && m.breezeEntityId === breezeEntityId);
    if (idx === -1) throw new Error('syncMappedEntity called for an unmapped entity in test setup');
    const existing = currentMappings[idx] as MappingRow;
    const updated: MappingRow = {
      ...existing,
      remoteEntityId: existing.remoteEntityId ?? 'qb-synced',
      remoteSyncToken: existing.remoteSyncToken ?? '0',
      syncStatus: 'synced',
    };
    currentMappings[idx] = updated;
    return updated;
  });
  pushInvoiceMock.mockResolvedValue({
    id: 'qb-inv-1', remoteVersion: '0', docNumber: 'INV-2026-0001',
    remoteTaxTotal: '7.00', remoteTotal: '107.00',
  });
  voidInvoiceMock.mockResolvedValue({ remoteVersion: null });
  fanOutOwedPaymentsMock.mockResolvedValue([]);
  enqueuePaymentPushMock.mockResolvedValue(true);
});

// ---------------------------------------------------------------------------
// Review round 3 — DB-context phase split (#1105 / lost-sync-state class).
// ---------------------------------------------------------------------------

describe('DB access context contract', () => {
  it.each([
    ['pushInvoiceToAccounting', (): Promise<unknown> => pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)],
    ['voidInvoiceInAccounting', (): Promise<unknown> => voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)],
  ] as const)('%s refuses to run inside an ambient DB access context', async (_name, coordinator) => {
    await expect(runCtx(coordinator)).rejects.toThrow(/no ambient DB access context/i);
    expect(pushInvoiceMock).not.toHaveBeenCalled();
    expect(voidInvoiceMock).not.toHaveBeenCalled();
  });

  it('runs the currency guard BEFORE resolving a token, so an expired grant never refreshes for an unpushable invoice', async () => {
    // The realm is USD and the invoice is EUR: the push can never succeed. If
    // the token were resolved first (the old shape resolved connection+token
    // up front), an expired access token would fire a QuickBooks refresh —
    // network I/O, token rotation and possibly a `reauth_required` flip — for
    // work that was always going to 409.
    setup({ invoice: { currencyCode: 'EUR' } });
    resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));
    resolveLiveConnectionMock.mockRejectedValue(new Error('token refresh must not be reached'));

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'currency_mismatch' });
    expect(resolveLiveConnectionMock).not.toHaveBeenCalled();
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('calls QuickBooks with NO context open, and marks the failure in a FRESH context that commits before the throw', async () => {
    let depthAtProviderCall = -1;
    pushInvoiceMock.mockImplementationOnce(async () => {
      depthAtProviderCall = ctx.depth;
      ctx.events.push('provider');
      throw Object.assign(new Error('boom'), { status: 500 });
    });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error' });

    expect(depthAtProviderCall).toBe(0);
    // Phase 1, Phase 1b, then the provider call with nothing held, then the
    // error marker in a context opened AFTER it — a real transaction that
    // commits, not a savepoint the throw rolls back.
    expect(ctx.events).toEqual([
      'ctx:enter', 'ctx:exit', // phase 1: connection, invoice, guards, mappings
      'ctx:enter', 'ctx:exit', // phase 1b: pending mapping row claim
      'provider',
      'ctx:enter', 'ctx:exit', // phase 2: markInvoiceMappingError
    ]);
    expect(ctx.depth).toBe(0);
  });
});

describe('pushInvoiceToAccounting', () => {
  it('rejects a draft invoice with invoice_not_pushable and never calls the provider', async () => {
    setup({ invoice: { status: 'draft', invoiceNumber: null } });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'invoice_not_pushable', status: 409,
    });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('rejects a voided invoice with invoice_not_pushable', async () => {
    setup({ invoice: { status: 'void' } });
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'invoice_not_pushable', status: 409,
    });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  // #4544: markInvoiceDeletedRemotely leaves the invoice's mapping row
  // sync_status='error' — pushable per PUSHABLE_STATUSES/isPushable on its
  // own — so the remote-deleted marker must be its own guard, not folded
  // into invoice_not_pushable.
  it('rejects with remote_deleted (never re-creating the invoice in QuickBooks) when the mapping carries the remote-deleted marker, without ever calling org sync', async () => {
    setup({ mappings: [orgMappingRow(), remoteDeletedInvoiceMappingRow()] });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'remote_deleted', status: 409,
    });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
    // Phase 1's early exit (before the currency/dependency-sync work) — the
    // org mapping is already 'synced' in this fixture, so a call here would
    // mean the guard fired too late to matter for THIS assertion; the
    // ordering itself is covered by the "before any provider call" describe
    // block's pattern elsewhere in this file.
    expect(syncMappedEntityMock).not.toHaveBeenCalled();
  });

  it('rejects with remote_deleted even when the marker appears only after Phase 1 (closes the Phase-1b re-check race)', async () => {
    // Org mapping starts 'pending' so the coordinator actually calls
    // syncMappedEntity between Phase 1 (no invoice mapping yet — passes) and
    // Phase 1b (re-reads the mapping row to claim it 'pending'). The marker
    // lands mid-sync, as if the reconcile worker ran concurrently.
    setup({ mappings: [orgMappingRow({ syncStatus: 'pending' })] });
    syncMappedEntityMock.mockImplementationOnce(async (...args: unknown[]) => {
      currentMappings.push(remoteDeletedInvoiceMappingRow());
      const [{ breezeEntityType, breezeEntityId }] = args as [{ breezeEntityType: string; breezeEntityId: string }];
      const existing = currentMappings.find((m) => m.breezeEntityType === breezeEntityType && m.breezeEntityId === breezeEntityId)!;
      const updated = { ...existing, syncStatus: 'synced' as const };
      const idx = currentMappings.findIndex((m) => m.id === existing.id);
      currentMappings[idx] = updated;
      return updated;
    });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'remote_deleted', status: 409,
    });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
    // The row must still carry the original marker — upsertInvoiceMappingPending
    // must never have run and cleared it.
    const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
    expect(row?.lastError).toBe('Deleted in QuickBooks');
  });

  // The two tests above prove the OUTCOME (the checked-then-thrown JS path).
  // Neither can prove the row-claiming UPDATE itself is conditioned on the
  // marker at the SQL level — this mock harness applies a patch synchronously
  // against the same `currentMappings` array both the JS check and the UPDATE
  // read, so there is no way to make the marker "invisible to the JS check but
  // visible to the UPDATE" the way two genuinely concurrent Postgres
  // transactions would be. Proving THAT requires a live database (out of
  // scope for this fully-mocked unit file). This test instead proves the
  // UPDATE's compiled WHERE clause — a REAL (unmocked) drizzle-orm SQL tree,
  // same technique as `sqlColumnsAndValues` elsewhere in this file — actually
  // carries the remote-deleted guard predicate, so a future edit that quietly
  // drops the `or(isNull(...), ne(...))` condition (leaving only the
  // check-then-write JS guard, reopening the TOCTOU code review flagged) fails
  // this test instead of shipping silently.
  it('the claiming UPDATE conditions on the row NOT already carrying the remote-deleted marker (SQL-level regression guard)', async () => {
    setup({
      mappings: [
        orgMappingRow(),
        { ...remoteDeletedInvoiceMappingRow(), lastError: null, syncStatus: 'synced' }, // marker cleared — claimable
      ],
    });
    // Capture only the FIRST update (the claim-pending write) — a successful
    // push issues a second one later (persistInvoiceRemoteRef) whose WHERE
    // clause has no reason to carry this predicate and would overwrite the
    // capture if not guarded against.
    let capturedWhereCond: unknown;
    let captured = false;
    updateMock.mockImplementation(() => ({
      set: (patch: Record<string, unknown>) => ({
        where: (cond: unknown) => ({
          returning: () => {
            if (!captured) { capturedWhereCond = cond; captured = true; }
            const idx = currentMappings.findIndex((row) => conditionContainsValue(cond, row.id));
            currentMappings[idx] = { ...currentMappings[idx], ...patch } as MappingRow;
            return Promise.resolve([currentMappings[idx]]);
          },
        }),
      }),
    }));

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(conditionContainsValue(capturedWhereCond, 'Deleted in QuickBooks')).toBe(true);
  });

  describe('currency guard runs before any provider call', () => {
    it('blocks with home_currency_unknown when the realm home currency is unavailable', async () => {
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: null }));
      resolveLiveConnectionMock.mockResolvedValue(liveConn({ homeCurrency: null }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'home_currency_unknown', status: 409,
      });
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('blocks a currency mismatch with a single-currency-realm message when multiCurrencyEnabled !== true', async () => {
      setup({ invoice: { currencyCode: 'EUR' } });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));
      resolveLiveConnectionMock.mockResolvedValue(liveConn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));

      let caught: AccountingInvoicePushError | undefined;
      try {
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      } catch (err) {
        caught = err as AccountingInvoicePushError;
      }
      expect(caught?.code).toBe('currency_mismatch');
      expect(caught?.status).toBe(409);
      expect(caught?.message).toContain('Enable multi-currency in QuickBooks or invoice in USD');
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('blocks a currency mismatch with a multi-currency-realm message when multiCurrencyEnabled === true', async () => {
      setup({ invoice: { currencyCode: 'EUR' } });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: true }));
      resolveLiveConnectionMock.mockResolvedValue(liveConn({ homeCurrency: 'USD', multiCurrencyEnabled: true }));

      let caught: AccountingInvoicePushError | undefined;
      try {
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      } catch (err) {
        caught = err as AccountingInvoicePushError;
      }
      expect(caught?.code).toBe('currency_mismatch');
      expect(caught?.status).toBe(409);
      expect(caught?.message).toContain('foreign-currency invoice push is not yet supported');
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });
  });

  // #4498: the currency guard used to throw with no trace at all — no
  // accounting_entity_mappings row for the invoice, so getInvoiceAccountingSync
  // had nothing to read and the AccountingSyncCard showed nothing. It now
  // persists an error-only mapping row so the card's existing
  // syncStatus:'error' branch (no new UI plumbing) surfaces it.
  describe('currency_mismatch persists an error-only mapping row (#4498)', () => {
    it('inserts a new error-only mapping row (no remoteEntityId) naming both currencies, in a FRESH context opened AFTER Phase 1 rolled back', async () => {
      setup({ invoice: { currencyCode: 'EUR' } });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'currency_mismatch', status: 409,
      });
      expect(pushInvoiceMock).not.toHaveBeenCalled();

      // Phase 1 enters/exits (and throws inside), THEN a separate context opens
      // for the persist — never inside the same enter/exit pair Phase 1 used,
      // which is exactly the shape that would roll back on a real Postgres
      // transaction (see the DB ACCESS CONTRACT doc comment).
      expect(ctx.events).toEqual(['ctx:enter', 'ctx:exit', 'ctx:enter', 'ctx:exit']);

      const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
      expect(row).toMatchObject({
        integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
        remoteEntityType: 'Invoice', linkStatus: 'create_new', syncStatus: 'error',
      });
      expect(row?.remoteEntityId ?? null).toBeNull(); // omitted from the insert -> nullable column, no remote id
      expect(row?.lastError).toContain('EUR');
      expect(row?.lastError).toContain('USD');
    });

    it('does NOT persist any mapping row for home_currency_unknown (scoped to currency_mismatch only)', async () => {
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: null }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'home_currency_unknown', status: 409,
      });

      expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toBeUndefined();
      expect(insertedValues).toHaveLength(0);
    });

    it('UPDATEs an existing invoice mapping row in place (never a duplicate insert) and never touches remoteEntityId/linkStatus of an already-synced row', async () => {
      // Simulates the invoice having synced successfully in the past, then the
      // connection's home currency changing so this push attempt now 409s.
      setup({
        invoice: { currencyCode: 'EUR' },
        mappings: [
          orgMappingRow(),
          {
            id: 'map-inv-old', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
            remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-old', remoteSyncToken: '2',
            remoteCurrencyCode: null, remoteDocNumber: 'INV-QBO-1', linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
          },
        ],
      });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'GBP', multiCurrencyEnabled: false }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'currency_mismatch' });

      expect(insertedValues).toHaveLength(0); // updated in place, never inserted a second row
      const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
      expect(row).toMatchObject({
        id: 'map-inv-old', syncStatus: 'error', remoteEntityId: 'qb-inv-old', remoteDocNumber: 'INV-QBO-1', linkStatus: 'confirmed',
      });
      expect(row?.lastError).toContain('EUR');
    });

    // Same rationale/technique as the remote-deleted claiming-UPDATE test above:
    // the mock harness can't fake a genuine concurrent-transaction race, but it
    // CAN prove the compiled WHERE clause carries the same never-clobber guard,
    // so a future edit that quietly drops it fails this test instead of shipping
    // a currency-guard write that can resurrect a remote-deleted invoice.
    it('the error-row UPDATE conditions on the row NOT already carrying the remote-deleted marker (SQL-level regression guard)', async () => {
      setup({
        invoice: { currencyCode: 'EUR' },
        mappings: [orgMappingRow(), { ...remoteDeletedInvoiceMappingRow(), lastError: null, syncStatus: 'synced' }],
      });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));

      let capturedWhereCond: unknown;
      updateMock.mockImplementation(() => ({
        set: (patch: Record<string, unknown>) => ({
          where: (cond: unknown) => ({
            returning: () => {
              capturedWhereCond = cond;
              const idx = currentMappings.findIndex((row) => conditionContainsValue(cond, row.id));
              if (idx !== -1) currentMappings[idx] = { ...currentMappings[idx], ...patch } as MappingRow;
              return Promise.resolve(idx === -1 ? [] : [currentMappings[idx]]);
            },
          }),
        }),
      }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'currency_mismatch' });

      expect(conditionContainsValue(capturedWhereCond, 'Deleted in QuickBooks')).toBe(true);
    });

    it('is best-effort: a failure persisting the error row still raises the original currency_mismatch, and reports to Sentry', async () => {
      setup({ invoice: { currencyCode: 'EUR' } });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));
      insertMock.mockImplementation(() => ({ values: () => ({ returning: () => Promise.reject(new Error('db down')) }) }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'currency_mismatch', status: 409,
      });
      expect(captureExceptionMock).toHaveBeenCalled();
    });

    it('a concurrent-insert race (unique violation) on the error-row insert is swallowed silently — NOT reported to Sentry — since another write already owns the row', async () => {
      // Two auto-push attempts for the same invoice racing to insert the
      // FIRST invoice mapping row: whichever loses the race must not treat
      // "someone else already recorded a row here" as a failure worth paging
      // on, distinct from a genuine DB error (covered by the test above).
      setup({ invoice: { currencyCode: 'EUR' } });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));
      insertMock.mockImplementation(() => ({
        values: () => ({ returning: () => Promise.reject(pgUniqueViolation('accounting_entity_mappings_breeze_uniq')) }),
      }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'currency_mismatch', status: 409,
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    it('a DIFFERENT insert failure (not the unique-violation race) still reports to Sentry rather than being swallowed like the race above', async () => {
      // Guards the `isPgUniqueViolation` branch from silently widening: only
      // THIS exact constraint name is treated as benign; any other error
      // (wrong constraint, or no constraint at all) must still surface.
      setup({ invoice: { currencyCode: 'EUR' } });
      resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));
      insertMock.mockImplementation(() => ({
        values: () => ({ returning: () => Promise.reject(pgUniqueViolation('some_other_unrelated_constraint')) }),
      }));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'currency_mismatch', status: 409,
      });
      expect(captureExceptionMock).toHaveBeenCalled();
    });
  });

  it('rejects with customer_currency_mismatch when the mapped customer currency differs from the invoice', async () => {
    setup({ mappings: [orgMappingRow({ remoteCurrencyCode: 'EUR' })] });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'customer_currency_mismatch', status: 409,
    });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('allows a null remoteCurrencyCode (unknown is not a mismatch)', async () => {
    setup({ mappings: [orgMappingRow({ remoteCurrencyCode: null })] });
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).resolves.toMatchObject({ syncStatus: 'synced' });
  });

  it.each([
    ['unlinked' as const],
    ['suggested' as const],
  ])('rejects with customer_not_mapped when the org mapping linkStatus is %s', async (linkStatus) => {
    setup({ mappings: [orgMappingRow({ linkStatus, remoteEntityId: null, syncStatus: 'pending' })] });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'customer_not_mapped', status: 409,
    });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('rejects with customer_not_mapped when no org mapping row exists at all', async () => {
    setup({ mappings: [] });
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'customer_not_mapped', status: 409,
    });
  });

  it('syncs a create_new/pending org mapping before pushing, and syncs mapped catalog lines too, but pushes an unmapped line ad-hoc', async () => {
    setup({
      mappings: [
        orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' }),
        {
          id: 'map-item-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'catalog_item',
          breezeEntityId: 'item-1', remoteEntityType: 'Item', remoteEntityId: null, remoteSyncToken: null,
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'pending', lastError: null,
        },
      ],
      lines: [
        { id: 'line-1', catalogItemId: 'item-1', name: 'Mapped item' },
        { id: 'line-2', catalogItemId: 'item-2', name: 'Unmapped item' },
      ],
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(syncMappedEntityMock).toHaveBeenCalledWith(expect.objectContaining({ breezeEntityType: 'org', breezeEntityId: ORG }), runCtx);
    expect(syncMappedEntityMock).toHaveBeenCalledWith(expect.objectContaining({ breezeEntityType: 'catalog_item', breezeEntityId: 'item-1' }), runCtx);
    expect(syncMappedEntityMock).not.toHaveBeenCalledWith(expect.objectContaining({ breezeEntityId: 'item-2' }), runCtx);
    // Step 3 order (brief): the org sync must land BEFORE the line-item sync,
    // not just "both happened" — a bundle-child sync racing ahead of the
    // customer that owns it would build lineMappings for a customer QuickBooks
    // doesn't know about yet.
    const orgCallOrder = syncMappedEntityMock.mock.invocationCallOrder[
      syncMappedEntityMock.mock.calls.findIndex((c) => (c[0] as { breezeEntityType: string }).breezeEntityType === 'org')
    ];
    const itemCallOrder = syncMappedEntityMock.mock.invocationCallOrder[
      syncMappedEntityMock.mock.calls.findIndex((c) => (c[0] as { breezeEntityType: string }).breezeEntityType === 'catalog_item')
    ];
    expect(orgCallOrder).toBeLessThan(itemCallOrder!);

    const [, , lineMappings] = pushInvoiceMock.mock.calls[0]!;
    expect(lineMappings).toContainEqual({ invoiceLineId: 'line-1', remoteItemRef: { id: 'qb-synced', remoteVersion: '0' } });
    expect(lineMappings).toContainEqual({ invoiceLineId: 'line-2', remoteItemRef: null });
  });

  it('sends all lines including hidden zero-priced bundle children, stamps currencyCode and ISO dates, and upserts the mapping row create_new -> confirmed/synced', async () => {
    setup({
      lines: [
        { id: 'line-1', name: 'Bundle parent', lineTotal: '100.00' },
        // customerVisible: false is the actual "hidden" signal (matches the
        // real invoice_lines.customer_visible column) — the assertions below
        // prove the coordinator's WHERE clause carries no predicate on it.
        { id: 'line-2', name: 'Hidden child', lineTotal: '0.00', unitPrice: '0.00', customerVisible: false },
      ],
    });

    const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    const [, payload] = pushInvoiceMock.mock.calls[0]!;
    expect(payload.lines).toHaveLength(2);
    expect(payload.lines.map((l: { invoiceLineId: string }) => l.invoiceLineId)).toEqual(['line-1', 'line-2']);
    expect(payload.currencyCode).toBe('USD');
    expect(payload.txnDate).toBe('2026-09-01');
    expect(payload.dueDate).toBe('2026-10-01');
    expect(payload.mapping).toBeNull(); // no prior invoice mapping row -> create path

    // Prove "all lines including hidden" isn't vacuous: walk the REAL compiled
    // SQL the coordinator issued for invoiceLines and assert it filters by
    // invoice_id ONLY — no customer_visible predicate exists to have excluded
    // the hidden line (a mutation-proof: adding one here made this fail before
    // this assertion existed, while the mock silently kept returning both rows).
    const { columns, values } = sqlColumnsAndValues(lastLinesWhereCond);
    expect(columns).toEqual(['invoice_id']);
    expect(values).toEqual([INVOICE]);
    // Prove "ORDER BY sortOrder": the actual invoiceLines.sortOrder Column
    // object was passed to .orderBy(), by reference — not a different column
    // (e.g. `id`) that would happen to produce the same order in this fixture.
    expect(lastLinesOrderByArg).toBe(invoiceLines.sortOrder);

    expect(insertedValues).toContainEqual(expect.objectContaining({
      breezeEntityType: 'invoice', breezeEntityId: INVOICE, linkStatus: 'create_new', syncStatus: 'pending',
    }));
    expect(outcome).toMatchObject({ remoteEntityId: 'qb-inv-1', syncStatus: 'synced', taxVarianceCents: null });
  });

  // #6467: the worked-vs-billed disclosure (§3.5) used to reach the accounting
  // push BY ACCIDENT (baked into `description`). Now that it lives in
  // `workedMinutes` (structured data), the push must append it explicitly or
  // the accounting copy of the invoice silently loses the disclosure.
  it('appends the worked-vs-billed disclosure to a time_entry line pushed to accounting', async () => {
    setup({
      lines: [
        { id: 'line-1', name: 'On-site', quantity: '1.00', lineTotal: '225.00', workedMinutes: 30 },
      ],
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    const [, payload] = pushInvoiceMock.mock.calls[0]!;
    expect(payload.lines[0].description).toBe('On-site — 0.50 h worked, 1.00 h billed');
  });

  it('omits the disclosure when worked minutes equal the billed quantity', async () => {
    setup({
      lines: [
        { id: 'line-1', name: 'Remote', quantity: '1.00', lineTotal: '150.00', workedMinutes: 60 },
      ],
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    const [, payload] = pushInvoiceMock.mock.calls[0]!;
    expect(payload.lines[0].description).toBe('Remote');
  });

  // #8604 W03: the accounting copy honours the invoice's FROZEN line detail,
  // the same as the PDF and the customer surfaces. A withheld technician note
  // must not reach Xero/QuickBooks, and neither must a withheld worked-time
  // disclosure. Defaults (and pre-W03 all-NULL rows) push exactly as before.
  describe('frozen invoice line detail (#8604)', () => {
    const detailLines: Partial<LineRow>[] = [
      // Assembled time-entry line: no name, the note IS the description.
      { id: 'line-1', name: null, description: 'Rebuilt the print queue', sourceType: 'time_entry', quantity: '1.00', lineTotal: '150.00', workedMinutes: 30 },
      // Named time-entry line (editor-renamed).
      { id: 'line-2', name: 'On-site visit', description: 'Swapped the switch', sourceType: 'time_entry', quantity: '2.00', lineTotal: '300.00', workedMinutes: 150 },
      // Manual (non-time) line: never affected by either toggle.
      { id: 'line-3', name: null, description: 'Patch cable', sourceType: 'manual', quantity: '1.00', lineTotal: '10.00', workedMinutes: null },
    ];
    const pushedDescriptions = () => {
      const [, payload] = pushInvoiceMock.mock.calls[0]!;
      return payload.lines.map((l: { description: string }) => l.description);
    };
    const BASELINE = [
      'Rebuilt the print queue — 0.50 h worked, 1.00 h billed',
      'On-site visit — 2.50 h worked, 2.00 h billed',
      'Patch cable',
    ];

    it('baseline: a pre-W03 invoice (all line_* NULL) pushes the pre-#8604 descriptions', async () => {
      setup({ lines: detailLines });
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      expect(pushedDescriptions()).toEqual(BASELINE);
    });

    it('baseline: explicitly frozen defaults push the same descriptions', async () => {
      setup({
        invoice: { lineGrouping: 'entry', lineShowDate: false, lineShowNote: true, lineShowWorkedTime: true },
        lines: detailLines,
      });
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      expect(pushedDescriptions()).toEqual(BASELINE);
    });

    it('note off: an unnamed time-entry line pushes the generic label, never the note', async () => {
      setup({ invoice: { lineShowNote: false }, lines: detailLines });
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      expect(pushedDescriptions()).toEqual([
        'Labor — 0.50 h worked, 1.00 h billed',
        'On-site visit — 2.50 h worked, 2.00 h billed',
        'Patch cable',
      ]);
      expect(JSON.stringify(pushInvoiceMock.mock.calls[0]![1])).not.toContain('print queue');
    });

    it('worked time off: no worked-vs-billed text on any line', async () => {
      setup({ invoice: { lineShowWorkedTime: false }, lines: detailLines });
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      expect(pushedDescriptions()).toEqual(['Rebuilt the print queue', 'On-site visit', 'Patch cable']);
    });

    it('both off: label only on the time-entry line, names and manual lines untouched', async () => {
      setup({ invoice: { lineShowNote: false, lineShowWorkedTime: false }, lines: detailLines });
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      expect(pushedDescriptions()).toEqual(['Labor', 'On-site visit', 'Patch cable']);
    });

    // #8605 W04 oracle (captured on the pre-W04 code): lines that CARRY a
    // work date push exactly the pre-W04 payload whenever the frozen showDate
    // is off — same descriptions, and no service date on the neutral line.
    describe('dated lines with the date off (#8605 oracle)', () => {
      const datedLines: Partial<LineRow>[] = detailLines.map((l) =>
        l.sourceType === 'time_entry' ? { ...l, workDate: '2026-09-16' } : l);
      const pushedLines = () => pushInvoiceMock.mock.calls[0]![1].lines as Array<Record<string, unknown>>;

      it.each<[string, Partial<InvRow>, string[]]>([
        ['pre-W03 row (all line_* NULL)', {}, BASELINE],
        ['frozen defaults (showDate false)', { lineGrouping: 'entry', lineShowDate: false, lineShowNote: true, lineShowWorkedTime: true }, BASELINE],
        ['note off, date off', { lineShowDate: false, lineShowNote: false }, [
          'Labor — 0.50 h worked, 1.00 h billed', 'On-site visit — 2.50 h worked, 2.00 h billed', 'Patch cable',
        ]],
      ])('%s: descriptions unchanged, no service date', async (_name, invoice, expected) => {
        setup({ invoice, lines: datedLines });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedDescriptions()).toEqual(expected);
        for (const l of pushedLines()) expect(l.serviceDate ?? null).toBeNull();
        expect(JSON.stringify(pushedLines())).not.toContain('2026-09-16');
      });
    });

    // #8605 W04: with the frozen showDate ON, a dated time-entry line carries
    // its partner-local work date as a structured `serviceDate` on the neutral
    // line. The neutral description does not change (each provider decides how
    // to show the date), and the worked-vs-billed disclosure is marked as the
    // suffix a provider cap must keep.
    describe('date on (#8605)', () => {
      const lines: Partial<LineRow>[] = [
        { ...detailLines[0], workDate: '2026-09-16' },
        { ...detailLines[1], workDate: '2026-09-17' },
        detailLines[2]!, // manual line: no work date
        // Time-entry line with no work date (held/block-drawn, or pre-W02).
        { id: 'line-4', name: null, description: 'Remote check', sourceType: 'time_entry', quantity: '1.00', lineTotal: '150.00', workedMinutes: 60, workDate: null },
      ];
      const pushedLines = () => pushInvoiceMock.mock.calls[0]![1].lines as Array<Record<string, unknown>>;

      it('dated lines carry serviceDate; undated lines do not; descriptions unchanged', async () => {
        setup({ invoice: { lineShowDate: true }, lines });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedLines().map((l) => l.serviceDate ?? null)).toEqual(['2026-09-16', '2026-09-17', null, null]);
        expect(pushedDescriptions()).toEqual([...BASELINE, 'Remote check']);
        expect(pushedLines().map((l) => l.descriptionSuffix ?? '')).toEqual([
          ' — 0.50 h worked, 1.00 h billed', ' — 2.50 h worked, 2.00 h billed', '', '',
        ]);
      });

      it('note off + date on: the Labor line still gets its date', async () => {
        setup({ invoice: { lineShowDate: true, lineShowNote: false }, lines });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedLines()[0]).toMatchObject({ description: 'Labor — 0.50 h worked, 1.00 h billed', serviceDate: '2026-09-16' });
      });

      it('worked time off + date on: no disclosure suffix, date kept', async () => {
        setup({ invoice: { lineShowDate: true, lineShowWorkedTime: false }, lines });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedLines()[0]).toMatchObject({ description: 'Rebuilt the print queue', serviceDate: '2026-09-16' });
        expect(pushedLines()[0]!.descriptionSuffix ?? '').toBe('');
      });

      // A hidden line is kept with its text and quantity but pushed at zero
      // (#7161); the date follows the same frozen gate as a visible line.
      it('a hidden dated line keeps its date and its zeroed amounts', async () => {
        setup({
          invoice: { lineShowDate: true },
          lines: [
            { id: 'line-1', name: null, description: 'Visible work', sourceType: 'time_entry', quantity: '1.00', unitPrice: '100.00', lineTotal: '100.00', workDate: '2026-09-16' },
            { id: 'line-2', name: null, description: 'Hidden work', sourceType: 'time_entry', quantity: '1.00', unitPrice: '100.00', lineTotal: '100.00', workDate: '2026-09-17', customerVisible: false },
          ],
        });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedLines()[1]).toMatchObject({ description: 'Hidden work', serviceDate: '2026-09-17', unitPrice: '0.00', lineTotal: '0.00' });
      });

      it('per-day grouping: descriptions are the per-entry ones', async () => {
        setup({ invoice: { lineShowDate: true, lineGrouping: 'day' }, lines });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedDescriptions()).toEqual([...BASELINE, 'Remote check']);
      });

      it('per-day grouping does not drop the per-line date from the accounting copy', async () => {
        setup({ invoice: { lineShowDate: true, lineGrouping: 'day' }, lines });
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
        expect(pushedLines()[0]!.serviceDate).toBe('2026-09-16');
      });
    });
  });

  it('flags synced_with_tax_variance when remoteTaxTotal differs from invoice taxTotal by more than 1 cent', async () => {
    pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: null, remoteTaxTotal: '7.02', remoteTotal: '107.02' });

    const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(outcome.syncStatus).toBe('synced_with_tax_variance');
    expect(outcome.taxVarianceCents).toBe(2);
  });

  // #7161: a hidden (customer_visible = false) line is excluded from Breeze's
  // subtotal, so pushing it at full price inflated the QuickBooks invoice over
  // what the customer was billed. The line is KEPT (the accounting view exposes
  // every line) but carries no money.
  describe('hidden priced lines and totals reconciliation (#7161)', () => {
    it('sends a hidden PRICED line at zero unit price and zero total, keeping the line, its quantity and its description', async () => {
      setup({
        lines: [
          { id: 'line-1', name: 'Visible labour', quantity: '1.00', unitPrice: '100.00', lineTotal: '100.00' },
          { id: 'line-2', name: 'Hidden priced line', quantity: '2.00', unitPrice: '25.00', lineTotal: '50.00', customerVisible: false },
        ],
      });
      expect(currentInvoices[0]!.subtotal).toBe('100.00'); // fixture sanity: hidden line excluded

      const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

      const [, payload] = pushInvoiceMock.mock.calls[0]!;
      expect(payload.lines).toHaveLength(2);
      expect(payload.lines[0]).toMatchObject({ invoiceLineId: 'line-1', unitPrice: '100.00', lineTotal: '100.00' });
      expect(payload.lines[1]).toMatchObject({
        invoiceLineId: 'line-2',
        description: 'Hidden priced line',
        quantity: '2.00',
        unitPrice: '0.00',
        lineTotal: '0.00',
      });
      expect(outcome.syncStatus).toBe('synced');
    });

    it('refuses with invoice_totals_mismatch — never calling QuickBooks or refreshing a token — when the pushed lines do not sum to the invoice subtotal, and records the error on the mapping row', async () => {
      setup({
        invoice: { subtotal: '100.00' },
        lines: [
          { id: 'line-1', lineTotal: '100.00', unitPrice: '100.00' },
          { id: 'line-2', lineTotal: '50.00', unitPrice: '50.00' },
        ],
      });

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'invoice_totals_mismatch', status: 409,
      });
      expect(pushInvoiceMock).not.toHaveBeenCalled();
      expect(resolveLiveConnectionMock).not.toHaveBeenCalled();
      expect(syncMappedEntityMock).not.toHaveBeenCalled();

      const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
      expect(row).toMatchObject({ syncStatus: 'error', linkStatus: 'create_new' });
      expect(row?.remoteEntityId ?? null).toBeNull();
      expect(row?.lastError).toContain('150.00');
      expect(row?.lastError).toContain('100.00');
      expect(row?.lastError).toContain('sent to QuickBooks would total 150.00');
    });

    it('refuses with invoice_totals_mismatch on an existing synced mapping without touching its remote link', async () => {
      setup({
        invoice: { subtotal: '99.99' },
        mappings: [
          orgMappingRow(),
          {
            id: 'map-inv-old', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
            remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-old', remoteSyncToken: '2',
            remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
          },
        ],
      });

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'invoice_totals_mismatch' });
      expect(pushInvoiceMock).not.toHaveBeenCalled();
      expect(insertedValues).toHaveLength(0);
      const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
      expect(row).toMatchObject({ id: 'map-inv-old', syncStatus: 'error', remoteEntityId: 'qb-inv-old', linkStatus: 'confirmed' });
    });

    it('fails closed with invoice_totals_mismatch when a line amount is not a plain 2-decimal number, even if a float sum would match', async () => {
      // '1e2' is 100 to Number() — a float-based sum would call this a match
      // against the 100.00 subtotal. The exact-cents parser rejects it and the
      // guard must refuse rather than skip the comparison.
      setup({
        invoice: { subtotal: '100.00' },
        lines: [{ id: 'line-1', lineTotal: '1e2', unitPrice: '100.00' }],
      });

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'invoice_totals_mismatch', status: 409,
      });
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('compares totals in exact cents, not floats (0.10 + 0.20 equals a 0.30 subtotal)', async () => {
      setup({
        invoice: { subtotal: '0.30', taxTotal: '0.00', total: '0.30' },
        lines: [
          { id: 'line-1', lineTotal: '0.10', unitPrice: '0.10' },
          { id: 'line-2', lineTotal: '0.20', unitPrice: '0.20' },
        ],
      });
      pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: null, remoteTaxTotal: '0.00', remoteTotal: '0.30' });

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).resolves.toMatchObject({ syncStatus: 'synced' });
      expect(pushInvoiceMock).toHaveBeenCalledTimes(1);
    });

    it('marks the mapping drifted (synced_with_tax_variance), not synced, when QuickBooks TotalAmt differs from the Breeze total even though tax matches', async () => {
      pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: null, remoteTaxTotal: '7.00', remoteTotal: '157.00' });

      const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

      expect(outcome.syncStatus).toBe('synced_with_tax_variance');
      expect(outcome.totalVarianceCents).toBe(5000);
      expect(outcome.taxVarianceCents).toBeNull();
      const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
      expect(row?.syncStatus).toBe('synced_with_tax_variance');
    });

    it('treats a 1-cent TotalAmt difference as plain synced (same tolerance as tax)', async () => {
      pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: null, remoteTaxTotal: '7.00', remoteTotal: '107.01' });

      const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

      expect(outcome.syncStatus).toBe('synced');
      expect(outcome.totalVarianceCents).toBeNull();
    });

    it('treats an absent TotalAmt as no total drift (same as an absent tax total)', async () => {
      pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: null, remoteTaxTotal: '7.00', remoteTotal: null });

      const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

      expect(outcome.syncStatus).toBe('synced');
      expect(outcome.totalVarianceCents).toBeNull();
    });
  });

  it('treats a 1-cent tax difference as plain synced (within tolerance)', async () => {
    pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: null, remoteTaxTotal: '7.01', remoteTotal: '107.01' });

    const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(outcome.syncStatus).toBe('synced');
    expect(outcome.taxVarianceCents).toBeNull();
  });

  it('persists remote_doc_number only when the QBO DocNumber differs from the Breeze invoice number', async () => {
    pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: 'INV-2026-9999', remoteTaxTotal: '7.00', remoteTotal: '107.00' });

    const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(outcome.docNumber).toBe('INV-2026-9999');
    const mappingUpdate = updatedPatches.find((u) => 'remoteDocNumber' in u.patch);
    expect(mappingUpdate?.patch.remoteDocNumber).toBe('INV-2026-9999');
  });

  it('does not persist remote_doc_number when the QBO DocNumber matches the Breeze invoice number', async () => {
    pushInvoiceMock.mockResolvedValue({ id: 'qb-inv-1', remoteVersion: '0', docNumber: 'INV-2026-0001', remoteTaxTotal: '7.00', remoteTotal: '107.00' });

    const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(outcome.docNumber).toBe('INV-2026-0001');
    const mappingUpdate = updatedPatches.find((u) => 'remoteDocNumber' in u.patch);
    expect(mappingUpdate?.patch.remoteDocNumber).toBeNull();
  });

  it('on provider failure, marks the mapping error with the exact sanitized message and rethrows provider_error 502', async () => {
    pushInvoiceMock.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));

    let caught: AccountingInvoicePushError | undefined;
    try {
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
    } catch (err) {
      caught = err as AccountingInvoicePushError;
    }

    expect(caught?.code).toBe('provider_error');
    expect(caught?.status).toBe(502);
    expect(caught?.message).toBe('QuickBooks rejected the invoice sync (HTTP 500)');
    const errorUpdate = updatedPatches.find((u) => u.patch.syncStatus === 'error');
    expect(errorUpdate?.patch.lastError).toBe('QuickBooks rejected the invoice sync (HTTP 500)');
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it('on provider failure, tags the Sentry event with the QBO fault code (qbo_fault_code) beside the core keys', async () => {
    pushInvoiceMock.mockRejectedValue(qboErrorToProviderError(Object.assign(new Error('QuickBooks invoice push failed with 400'), {
      status: 400,
      qboFaultCode: '6240',
      qboFaultMessage: 'Duplicate Name Exists Error',
    }), 'QuickBooks invoice push'));

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error' });

    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      qbo_fault_code: '6240',
      service: 'accountingInvoicePush',
      invoice_id: INVOICE,
    });
  });

  it('on a zero-row persist after a successful remote push, throws record_failed 502 embedding the remote id and never retries', async () => {
    // Simulate the update-after-push finding no matching row (id/partner mismatch
    // — the same "remote succeeded but Breeze failed to record it" seam as
    // accountingMappingService's persistRemoteRef).
    const originalUpdate = updateMock.getMockImplementation();
    let pushed = false;
    updateMock.mockImplementation((table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (cond: unknown) => ({
          returning: () => {
            if (patch.remoteEntityId === 'qb-inv-1') { pushed = true; return Promise.resolve([]); }
            return originalUpdate!(table).set(patch).where(cond).returning();
          },
        }),
      }),
    }));

    let caught: AccountingInvoicePushError | undefined;
    try {
      await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
    } catch (err) {
      caught = err as AccountingInvoicePushError;
    }

    expect(pushed).toBe(true);
    expect(caught?.code).toBe('record_failed');
    expect(caught?.status).toBe(502);
    expect(caught?.message).toContain('qb-inv-1');
    expect(caught?.message).toMatch(/do not retry/i);

    // Review finding 3: the row must NOT be left at sync_status='pending' with
    // no remote id — a stale-pending reaper would re-push and duplicate the
    // QuickBooks invoice. It should be marked 'error' with the record_failed
    // text (best-effort — the update above is separate from the one that just
    // failed, so it can succeed even though that one didn't).
    const invoiceMapping = currentMappings.find((m) => m.breezeEntityType === 'invoice');
    expect(invoiceMapping?.syncStatus).toBe('error');
    expect(invoiceMapping?.lastError).toContain('qb-inv-1');
    expect(invoiceMapping?.lastError).toMatch(/do not retry/i);
  });

  it('enqueues a void when the invoice was voided while the push was in flight', async () => {
    // The invoice flips to void between Phase 1 and Phase 2. The void job that
    // fired at that moment saw a pending row with no remote id and backed off
    // with sync_in_progress, so nothing else will re-drive it — this push must.
    let pushed = false;
    pushInvoiceMock.mockImplementationOnce(async () => {
      pushed = true;
      currentInvoices = [defaultInvoice({ status: 'void' })];
      return { id: 'qb-inv-1', remoteVersion: '0', docNumber: 'INV-2026-0001', remoteTaxTotal: '7.00', remoteTotal: '107.00' };
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(pushed).toBe(true);
    expect(enqueueAccountingInvoiceVoidMock).toHaveBeenCalledWith(INVOICE, PARTNER, CONN_ID);
  });

  it('does NOT enqueue a void when the invoice is still issued after the push', async () => {
    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
    expect(enqueueAccountingInvoiceVoidMock).not.toHaveBeenCalled();
  });

  it('re-pushes an already-synced invoice mapping via the sparse update path (no duplicate insert)', async () => {
    setup({
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(insertedValues.some((v) => v.breezeEntityType === 'invoice')).toBe(false);
    const [, payload] = pushInvoiceMock.mock.calls[0]!;
    expect(payload.mapping).toEqual({ remoteEntityId: 'qb-inv-1', remoteSyncToken: '3' });
  });

  // Phase C bug (#4624 follow-up): QuickBooks bumps an Invoice's SyncToken on
  // every payment applied to or removed from it, so the token Breeze stored at
  // push time is routinely behind. The provider re-reads the live revision and
  // retries; the coordinator's half of that contract is that the token it
  // persists comes from the RESPONSE, never from what it happened to send.
  it('persists the SyncToken the provider returned, not the stale one it held, on a re-push', async () => {
    setup({
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '0',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });
    pushInvoiceMock.mockResolvedValue({
      id: 'qb-inv-1', remoteVersion: '5', docNumber: 'INV-2026-0001',
      remoteTaxTotal: '7.00', remoteTotal: '107.00',
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    const mappingUpdate = updatedPatches.find((u) => 'remoteSyncToken' in u.patch && u.patch.remoteEntityId === 'qb-inv-1');
    expect(mappingUpdate?.patch.remoteSyncToken).toBe('5');
    expect(mappingUpdate?.patch.syncStatus).toBe('synced');
  });

  it('maps a concurrent-insert race (unique violation on first push) to provider_error instead of a raw 500', async () => {
    setup({ mappings: [orgMappingRow()] });
    stubInsertWithViolation();
    insertUniqueViolation = 'accounting_entity_mappings_breeze_uniq';

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  describe('nested dependency-sync failures (syncMappedEntity)', () => {
    it('maps a permanent pre-flight 409 from the ORG sync (e.g. a create-time currency_mismatch) to dependency_not_ready, never provider_error', async () => {
      setup({
        mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' })],
      });
      syncMappedEntityMock.mockRejectedValueOnce(
        new AccountingMappingError('currency_mismatch', 409, 'This organization is priced in EUR, but the connected QuickBooks company\'s home currency is USD.'),
      );

      let caught: AccountingInvoicePushError | undefined;
      try {
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      } catch (err) {
        caught = err as AccountingInvoicePushError;
      }

      expect(caught?.code).toBe('dependency_not_ready');
      expect(caught?.status).toBe(409);
      expect(caught?.message).toContain('home currency is USD');
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('maps a permanent pre-flight 409 from a CATALOG-ITEM sync (e.g. income_account_required) to dependency_not_ready', async () => {
      setup({
        mappings: [
          orgMappingRow(), // already synced — only the item sync should fire
          {
            id: 'map-item-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'catalog_item',
            breezeEntityId: 'item-1', remoteEntityType: 'Item', remoteEntityId: null, remoteSyncToken: null,
            remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'pending', lastError: null,
          },
        ],
        lines: [{ id: 'line-1', catalogItemId: 'item-1' }],
      });
      syncMappedEntityMock.mockRejectedValueOnce(
        new AccountingMappingError('income_account_required', 409, 'Select a default QuickBooks income account before creating catalog items in QuickBooks'),
      );

      let caught: AccountingInvoicePushError | undefined;
      try {
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      } catch (err) {
        caught = err as AccountingInvoicePushError;
      }

      expect(caught?.code).toBe('dependency_not_ready');
      expect(caught?.status).toBe(409);
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('translates a code-less provider validation rejection (provider_rejected/409, #7292) to terminal dependency_not_ready/409 with the message intact', async () => {
      setup({
        mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' })],
      });
      const message = "Xero rejected the customer sync — check this organization's details in Breeze, then sync again";
      syncMappedEntityMock.mockRejectedValueOnce(new AccountingMappingError('provider_rejected', 409, message));

      let caught: AccountingInvoicePushError | undefined;
      try {
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      } catch (err) {
        caught = err as AccountingInvoicePushError;
      }

      // Not the retryable provider_error/502: re-sending the same payload can never succeed.
      expect(caught?.code).toBe('dependency_not_ready');
      expect(caught?.code).not.toBe('provider_error');
      expect(caught?.status).toBe(409);
      expect(caught?.message).toBe(message);
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('preserves a genuine provider_error/502 from a nested sync as provider_error — not conflated with dependency_not_ready', async () => {
      setup({
        mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' })],
      });
      syncMappedEntityMock.mockRejectedValueOnce(
        new AccountingMappingError('provider_error', 502, 'QuickBooks rejected the customer sync (HTTP 500)'),
      );

      let caught: AccountingInvoicePushError | undefined;
      try {
        await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
      } catch (err) {
        caught = err as AccountingInvoicePushError;
      }

      expect(caught?.code).toBe('provider_error');
      expect(caught?.status).toBe(502);
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('keeps concurrent mapping sync contention retryable for invoice jobs', async () => {
      setup({ mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, syncStatus: 'pending' })] });
      syncMappedEntityMock.mockRejectedValueOnce(new AccountingMappingError('sync_in_progress', 409, 'Mapping sync is already in progress'));
      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
      expect(pushInvoiceMock).not.toHaveBeenCalled();
    });

    it('re-types reauth_required/not_connected from a nested sync to their exact counterparts', async () => {
      setup({
        mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' })],
      });
      syncMappedEntityMock.mockRejectedValueOnce(new AccountingMappingError('reauth_required', 409, 'QuickBooks needs to be reconnected'));

      await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'reauth_required', status: 409 });
    });
  });
});

describe('each write door re-reads the connection right before the provider call', () => {
  const refusals = [
    ['disconnected', () => new AccountingMappingError('not_connected', 404, 'QuickBooks is not connected for this partner'), 'not_connected'],
    ['reconnected to another company', () => new AccountingMappingError('not_connected', 404, 'QuickBooks was reconnected to a different company; this sync was stopped'), 'not_connected'],
    ['needs reconnecting', () => new AccountingMappingError('reauth_required', 409, 'QuickBooks needs to be reconnected'), 'reauth_required'],
  ] as const;

  it.each(refusals)('invoice push: no provider call when the connection was %s right before the write', async (_case, error, code) => {
    resolveLiveConnectionMock.mockImplementation(async (c: { id: string }) => {
      // Runs after the prep phase committed, with no context held.
      expect(ctx.depth).toBe(0);
      expect(c.id).toBe(CONN_ID);
      throw error();
    });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code });
    expect(resolveLiveConnectionMock).toHaveBeenCalledOnce();
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('invoice push: writes with the re-read connection when it is still live', async () => {
    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
    expect(resolveLiveConnectionMock).toHaveBeenCalledOnce();
    expect(pushInvoiceMock).toHaveBeenCalledOnce();
    expect(pushInvoiceMock.mock.calls[0]![0]).toMatchObject({ accessToken: liveConn().accessToken });
  });

  const pushedVoidSetup = () => setup({ invoice: { status: 'void' },
    mappings: [
      orgMappingRow(),
      {
        id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
        remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
        remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
      },
    ],
  });

  it.each(refusals)('invoice void: no provider call when the connection was %s right before the write', async (_case, error, code) => {
    pushedVoidSetup();
    resolveLiveConnectionMock.mockImplementation(async (c: { id: string }) => {
      expect(ctx.depth).toBe(0);
      expect(c.id).toBe(CONN_ID);
      throw error();
    });

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code });
    expect(resolveLiveConnectionMock).toHaveBeenCalledOnce();
    expect(voidInvoiceMock).not.toHaveBeenCalled();
  });

  it('invoice void: writes with the re-read connection when it is still live', async () => {
    pushedVoidSetup();
    await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);
    expect(resolveLiveConnectionMock).toHaveBeenCalledOnce();
    expect(voidInvoiceMock).toHaveBeenCalledOnce();
    expect(voidInvoiceMock.mock.calls[0]![0]).toMatchObject({ accessToken: liveConn().accessToken });
  });
});

describe('an invoice push rechecks the connection before each retried provider write', () => {
  it('hands the provider a recheck of the connection it resolved, run with no context held', async () => {
    assertConnectionStillLiveMock.mockImplementation(async () => { expect(ctx.depth).toBe(0); });
    pushInvoiceMock.mockImplementation(async (_c: unknown, _p: unknown, _l: unknown, hooks?: { beforeRetry?: () => Promise<void> }) => {
      expect(hooks?.beforeRetry, 'the provider is given a recheck').toBeTypeOf('function');
      await hooks!.beforeRetry!();
      return { id: 'qb-inv-1', remoteVersion: '0', docNumber: 'INV-2026-0001', remoteTaxTotal: '7.00', remoteTotal: '107.00' };
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(assertConnectionStillLiveMock).toHaveBeenCalledOnce();
    expect(assertConnectionStillLiveMock.mock.calls[0]![0]).toMatchObject({ id: CONN_ID });
  });

  it('a recheck that finds another company stops the push as not_connected, even through the provider error wrapper', async () => {
    assertConnectionStillLiveMock.mockRejectedValue(
      new AccountingMappingError('not_connected', 404, 'QuickBooks was reconnected to a different company; this sync was stopped'),
    );
    pushInvoiceMock.mockImplementation(async (_c: unknown, _p: unknown, _l: unknown, hooks?: { beforeRetry?: () => Promise<void> }) => {
      // The QuickBooks transport wraps anything thrown inside it.
      try { await hooks!.beforeRetry!(); } catch (cause) { throw Object.assign(new Error('QuickBooks invoice push failed'), { cause }); }
      return { id: 'never' };
    });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'not_connected', message: expect.stringContaining('different company'),
    });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});

describe('voidInvoiceInAccounting', () => {
  it('resolves without calling the provider when the invoice was never pushed', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow()] }); // no invoice mapping row at all

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).resolves.toBeUndefined();
    expect(voidInvoiceMock).not.toHaveBeenCalled();
  });

  // --- push/void race (review round 3) --------------------------------------

  it('throws a NON-terminal sync_in_progress when a push is mid-flight (pending row, no remote id)', async () => {
    // The push coordinator's Phase 1b has claimed the row but its Phase 2 has
    // not landed the remote id yet. Returning "nothing to void" here would
    // leave the invoice open in QuickBooks forever once that push completes.
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: null, remoteSyncToken: null,
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'create_new', syncStatus: 'pending', lastError: null,
        },
      ],
    });

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'sync_in_progress', status: 409,
    });
    expect(voidInvoiceMock).not.toHaveBeenCalled();
  });

  it('still no-ops for an errored mapping with no remote id (that push never reached QuickBooks)', async () => {
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: null, remoteSyncToken: null,
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'create_new', syncStatus: 'error', lastError: 'boom',
        },
      ],
    });

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).resolves.toBeUndefined();
    expect(voidInvoiceMock).not.toHaveBeenCalled();
  });

  // #4544: markInvoiceDeletedRemotely deliberately leaves remoteEntityId set
  // (see its own doc comment), so a remote-deleted mapping does NOT take the
  // no-remote-id no-op path above — without this guard it would call
  // provider.voidInvoice against an id QuickBooks no longer recognizes, and
  // the resulting failure's catch block would overwrite (clobber) this exact
  // marker with a generic QuickBooks error, silently reopening the door for
  // a later push to re-create the invoice — the same bug via a different path.
  it('no-ops for an already remote-deleted mapping and preserves the marker, never calling the provider', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), remoteDeletedInvoiceMappingRow()] });

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).resolves.toBeUndefined();
    expect(voidInvoiceMock).not.toHaveBeenCalled();
    const row = currentMappings.find((m) => m.breezeEntityType === 'invoice' && m.breezeEntityId === INVOICE);
    expect(row?.lastError).toBe('Deleted in QuickBooks');
    expect(row?.syncStatus).toBe('error');
  });

  it.each(['paid', 'sent', 'partially_paid'])('refuses a void job for a pushed invoice that is %s in Breeze, without calling the provider', async (status) => {
    setup({
      invoice: { status },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'invoice_not_pushable', status: 409,
    });
    expect(voidInvoiceMock).not.toHaveBeenCalled();
    const mapping = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(mapping.syncStatus).toBe('synced');
    expect(mapping.lastError).toBeNull();
  });

  it('calls provider.voidInvoice with the stored mapping for a pushed invoice, and leaves sync_status/last_error untouched on success', async () => {
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });

    await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);

    expect(voidInvoiceMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ invoiceId: INVOICE }),
      { remoteEntityId: 'qb-inv-1', remoteSyncToken: '3' },
    );
    const mapping = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(mapping.syncStatus).toBe('synced');
    expect(mapping.lastError).toBeNull();
  });

  it('persists the SyncToken the void returned, so the NEXT write does not start stale', async () => {
    // The void bumps the Invoice's revision. Leaving the old token stored just
    // hands the next push a guaranteed 5010 (walk item 37).
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });
    voidInvoiceMock.mockResolvedValueOnce({ remoteVersion: '9' });

    await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);

    const mapping = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(mapping.remoteSyncToken).toBe('9');
    expect(mapping.syncStatus).toBe('synced');
    expect(mapping.lastError).toBeNull();
  });

  it('KEEPS the stored SyncToken when the void reply carries none', async () => {
    // The sibling above proves a returned token is persisted. This is the other
    // half: a reply with `remoteVersion: null` must not NULL the stored one —
    // clearing it costs the next write an extra read at best, and on the delete
    // path an unnecessary round trip that can race a concurrent edit. The
    // Payment's revision did not become unknown just because the reply omitted
    // it.
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });
    voidInvoiceMock.mockResolvedValueOnce({ remoteVersion: null });

    await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);

    const mapping = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(mapping.remoteSyncToken).toBe('3');
    expect(mapping.syncStatus).toBe('synced');
  });

  // #5180 — the production incident: QuickBooks refused the void because the
  // invoice was settled by a QuickBooks Payment, the failure was typed
  // `quickbooks_error`, and BullMQ burned five attempts (and five Sentry
  // alerts) on an answer that could never change.
  it('classifies a QuickBooks "payment applied" refusal as the NON-retryable void_blocked_by_payments', async () => {
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });
    // The fixture models what the provider throws: a QBO fault translated at its boundary.
    voidInvoiceMock.mockRejectedValue(qboErrorToProviderError(Object.assign(new Error('QuickBooks invoice void failed with 400'), {
      status: 400,
      qboFaultCode: '6000',
      qboFaultMessage: 'Business Validation Error',
      qboPaymentLinked: true,
    }), 'QuickBooks invoice void'));

    let caught: AccountingInvoicePushError | undefined;
    try {
      await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);
    } catch (err) {
      caught = err as AccountingInvoicePushError;
    }

    expect(caught?.code).toBe('void_blocked_by_payments');
    expect(caught?.status).toBe(409);
    // The message must name the remedy — the old one said only that something
    // was rejected, five times, on a mapping card an operator had to act on.
    expect(caught?.message).toBe(
      'QuickBooks will not void this invoice because a payment is applied to it there'
      + ' — remove or unapply that payment in QuickBooks, then void the invoice again'
      + ' (HTTP 400: Business Validation Error)',
    );
    const mapping = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(mapping.syncStatus).toBe('error');
    expect(mapping.lastError).toBe(caught?.message);
  });

  it('on provider void failure, marks the mapping error with a sanitized message and rethrows', async () => {
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });
    voidInvoiceMock.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));

    let caught: AccountingInvoicePushError | undefined;
    try {
      await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);
    } catch (err) {
      caught = err as AccountingInvoicePushError;
    }

    expect(caught?.code).toBe('provider_error');
    expect(caught?.status).toBe(502);
    expect(caught?.message).toBe('QuickBooks rejected the invoice sync (HTTP 500)');
    const mapping = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(mapping.syncStatus).toBe('error');
    expect(mapping.lastError).toBe('QuickBooks rejected the invoice sync (HTTP 500)');
  });

  it('on provider void failure, tags the Sentry event with the QBO fault code (qbo_fault_code) beside the core keys', async () => {
    setup({ invoice: { status: 'void' },
      mappings: [
        orgMappingRow(),
        {
          id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
          remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
          remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
        },
      ],
    });
    voidInvoiceMock.mockRejectedValue(qboErrorToProviderError(Object.assign(new Error('QuickBooks invoice void failed with 400'), {
      status: 400,
      qboFaultCode: '6000',
      qboFaultMessage: 'Business Validation Error',
    }), 'QuickBooks invoice void'));

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error' });

    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      qbo_fault_code: '6000',
      service: 'accountingInvoicePush',
      accounting_mapping_id: 'map-inv-1',
      invoice_id: INVOICE,
    });
  });
});

// ---------------------------------------------------------------------------
// Phase D2 (Task 5) — payment fan-out after a landed invoice push.
// ---------------------------------------------------------------------------

describe('pushInvoiceToAccounting payment fan-out (spec decision 10)', () => {
  it('fans out the invoice payments after the remote ref is recorded, and enqueues each', async () => {
    // Runs in BOTH push modes: in `manual` this is the ONLY way payments reach
    // QuickBooks, and in `auto` it catches payments recorded while this push was
    // still in flight (their own requestPaymentPush returned null because the
    // invoice had no remote id yet).
    let patchesWhenFannedOut: Array<Record<string, unknown>> = [];
    fanOutOwedPaymentsMock.mockImplementation(async () => {
      patchesWhenFannedOut = updatedPatches.map((u) => u.patch);
      return ['map-a', 'map-b'];
    });

    const res = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(res.syncStatus).toBe('synced');
    expect(fanOutOwedPaymentsMock).toHaveBeenCalledWith(INVOICE, PARTNER, runCtx);
    // Ordering, proven from the fan-out's own vantage point: the mapping row
    // already carried the QuickBooks id when it ran. A payment pushed before the
    // invoice's remote ref lands has nothing to attach itself to.
    expect(patchesWhenFannedOut.some((p) => p.remoteEntityId === 'qb-inv-1')).toBe(true);
    expect(enqueuePaymentPushMock).toHaveBeenCalledWith('map-a', PARTNER);
    expect(enqueuePaymentPushMock).toHaveBeenCalledWith('map-b', PARTNER);
  });

  it('enqueues nothing when no payment is owed a push', async () => {
    fanOutOwedPaymentsMock.mockResolvedValue([]);

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(enqueuePaymentPushMock).not.toHaveBeenCalled();
  });

  it('never fails a landed invoice push because the payment fan-out threw', async () => {
    // The invoice IS in QuickBooks and the mapping row already says so. Failing
    // the call here would report an error for work that succeeded, and the
    // caller's retry would take the create path again.
    fanOutOwedPaymentsMock.mockRejectedValue(new Error('boom'));

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).resolves.toMatchObject({
      syncStatus: 'synced', remoteEntityId: 'qb-inv-1',
    });
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      expect.objectContaining({ service: 'accountingInvoicePush', invoice_id: expect.any(String) }),
    );
  });

  it('never fails a landed invoice push because the payment enqueue threw', async () => {
    fanOutOwedPaymentsMock.mockResolvedValue(['map-a']);
    enqueuePaymentPushMock.mockRejectedValue(new Error('redis down'));

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).resolves.toMatchObject({ syncStatus: 'synced' });
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it('does NOT fan out when the invoice was voided while the push was in flight', async () => {
    // The void enqueue above already fired for this invoice. Fanning out here
    // would give every payment a pending mapping that the coordinator refuses
    // terminally with `invoice_void` — a red badge per payment for work that was
    // never going to happen.
    pushInvoiceMock.mockImplementationOnce(async () => {
      currentInvoices = [defaultInvoice({ status: 'void' })];
      return { id: 'qb-inv-1', remoteVersion: '0', docNumber: 'INV-2026-0001', remoteTaxTotal: '7.00', remoteTotal: '107.00' };
    });

    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(enqueueAccountingInvoiceVoidMock).toHaveBeenCalledWith(INVOICE, PARTNER, CONN_ID);
    expect(fanOutOwedPaymentsMock).not.toHaveBeenCalled();
    expect(enqueuePaymentPushMock).not.toHaveBeenCalled();
  });

  it('does not fan out when the push itself failed', async () => {
    pushInvoiceMock.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error' });

    expect(fanOutOwedPaymentsMock).not.toHaveBeenCalled();
    expect(enqueuePaymentPushMock).not.toHaveBeenCalled();
  });
});

describe('connection target threading (Xero W01)', () => {
  it('passes the caller\'s target to the connection resolve, and no target means the partner\'s active connection', async () => {
    const target = { connectionId: CONN_ID };
    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx, target);
    expect(resolveConnectionMock).toHaveBeenCalledWith(PARTNER, target);

    resolveConnectionMock.mockClear();
    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
    expect(resolveConnectionMock).toHaveBeenCalledWith(PARTNER, undefined);
  });

  it('re-resolves the SAME target when persisting a pre-flight refusal in its own context', async () => {
    setup({ invoice: { currencyCode: 'EUR' } });
    resolveConnectionMock.mockResolvedValue(conn({ homeCurrency: 'USD', multiCurrencyEnabled: false }));
    const target = { provider: 'quickbooks' as const };

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx, target)).rejects.toMatchObject({ code: 'currency_mismatch' });
    expect(resolveConnectionMock).toHaveBeenCalledTimes(2);
    expect(resolveConnectionMock.mock.calls.every((call) => call[1] === target)).toBe(true);
  });

  it('syncs a stale customer mapping under the RESOLVED connection\'s provider', async () => {
    setup({ mappings: [orgMappingRow({ syncStatus: 'pending' })] });
    await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);
    expect(syncMappedEntityMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'quickbooks', breezeEntityType: 'org' }), runCtx,
    );
  });

  it('voidInvoiceInAccounting passes its target through', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow()] });
    const target = { connectionId: CONN_ID };
    await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx, target);
    expect(resolveConnectionMock).toHaveBeenCalledWith(PARTNER, target);
  });
});

// ---------------------------------------------------------------------------
// Rate limiting (Xero W01 Task 14, rulings P6/P6a/P6b): a throttled PUSH leaves
// the claimed invoice mapping in the same retryable `error` state a transient
// failure leaves, with a marker that reads true on the job AND the manual route
// path; a throttled VOID writes nothing (it claims no row). Neither raises a
// Sentry event; both throw `rate_limited` (429) carrying retryAfterMs so the
// worker can delay the job without consuming an attempt.
// ---------------------------------------------------------------------------

describe('rate limiting (ruling P6)', () => {
  const RATE_LIMITED_MESSAGE = 'QuickBooks is rate limiting requests; push again if this does not clear shortly';
  const throttle = (retryAfterMs?: number) => new AccountingProviderError({
    kind: 'rate_limited', provider: 'quickbooks', operation: 'QuickBooks invoice push', httpStatus: 429, retryAfterMs,
  });
  const pushedInvoiceMapping = (): MappingRow => ({
    id: 'map-inv-1', integrationId: CONN_ID, partnerId: PARTNER, breezeEntityType: 'invoice', breezeEntityId: INVOICE,
    remoteEntityType: 'Invoice', remoteEntityId: 'qb-inv-1', remoteSyncToken: '3',
    remoteCurrencyCode: null, remoteDocNumber: null, linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
  });

  it('a 429 on push marks the claimed mapping error (never stranded pending), raises no Sentry event, throws rate_limited 429', async () => {
    pushInvoiceMock.mockRejectedValueOnce(throttle(30_000));

    const err = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx).catch((e) => e);

    expect(err).toBeInstanceOf(AccountingInvoicePushError);
    expect(err).toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 30_000, message: RATE_LIMITED_MESSAGE });
    const row = currentMappings.find((m) => m.breezeEntityType === 'invoice')!;
    expect(row).toMatchObject({ syncStatus: 'error', lastError: RATE_LIMITED_MESSAGE });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a 429 with no Retry-After defaults to 60s', async () => {
    pushInvoiceMock.mockRejectedValueOnce(throttle());

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx))
      .rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 60_000 });
  });

  it('the delayed retry RE-CLAIMS the errored row (no duplicate insert) and lands the push', async () => {
    pushInvoiceMock.mockRejectedValueOnce(throttle(30_000));
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'rate_limited' });

    const outcome = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx);

    expect(outcome).toMatchObject({ remoteEntityId: 'qb-inv-1', syncStatus: 'synced' });
    expect(insertedValues.filter((v) => v.breezeEntityType === 'invoice')).toHaveLength(1);
    const reclaim = updatedPatches.filter((u) => u.patch.syncStatus === 'pending');
    expect(reclaim).toHaveLength(1);
    expect(reclaim[0]!.patch.lastError).toBeNull();
    const row = currentMappings.find((m) => m.breezeEntityType === 'invoice')!;
    expect(row).toMatchObject({ syncStatus: 'synced', lastError: null, remoteEntityId: 'qb-inv-1' });
  });

  it('a throttled TOKEN refresh after the row was claimed marks it error too, never leaving it pending', async () => {
    resolveLiveConnectionMock.mockRejectedValueOnce(
      new AccountingMappingError('rate_limited', 429, 'QuickBooks is rate limiting requests; try again shortly', { retryAfterMs: 15_000 }),
    );

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx))
      .rejects.toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 15_000, message: RATE_LIMITED_MESSAGE });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
    const row = currentMappings.find((m) => m.breezeEntityType === 'invoice')!;
    expect(row).toMatchObject({ syncStatus: 'error', lastError: RATE_LIMITED_MESSAGE });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a throttled dependency sync is re-typed rate_limited 429 (not provider_error), retryAfterMs carried', async () => {
    setup({ mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' })] });
    syncMappedEntityMock.mockRejectedValueOnce(
      new AccountingMappingError('rate_limited', 429, RATE_LIMITED_MESSAGE, { retryAfterMs: 20_000 }),
    );

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx))
      .rejects.toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 20_000, message: RATE_LIMITED_MESSAGE });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('a 429 on void writes NO marker (P6a: the synced row is left untouched), raises no Sentry event, throws rate_limited 429', async () => {
    // The void claims no row, so nothing can be stranded — and a marker written
    // here would outlive the delayed void's success (that path never clears it).
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), pushedInvoiceMapping()] });
    voidInvoiceMock.mockRejectedValueOnce(throttle(45_000));

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx))
      .rejects.toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 45_000 });
    const row = currentMappings.find((m) => m.id === 'map-inv-1')!;
    expect(row).toMatchObject({ syncStatus: 'synced', lastError: null, remoteEntityId: 'qb-inv-1' });
    expect(updatedPatches).toHaveLength(0);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('after a throttled void, the delayed void succeeds and the row still reads synced with no error', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), pushedInvoiceMapping()] });
    voidInvoiceMock.mockRejectedValueOnce(throttle(45_000));
    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'rate_limited' });

    await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);

    expect(voidInvoiceMock).toHaveBeenCalledTimes(2);
    expect(currentMappings.find((m) => m.id === 'map-inv-1')).toMatchObject({ syncStatus: 'synced', lastError: null });
  });

  it('a throttled token refresh on void throws rate_limited without touching the mapping', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), pushedInvoiceMapping()] });
    resolveLiveConnectionMock.mockRejectedValueOnce(
      new AccountingMappingError('rate_limited', 429, 'throttled', { retryAfterMs: 8_000 }),
    );

    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx))
      .rejects.toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 8_000 });
    expect(voidInvoiceMock).not.toHaveBeenCalled();
    expect(currentMappings.find((m) => m.id === 'map-inv-1')).toMatchObject({ syncStatus: 'synced', lastError: null });
  });

  it('AccountingInvoicePushError carries retryAfterMs only when given', () => {
    expect(new AccountingInvoicePushError('rate_limited', 429, 'x', { retryAfterMs: 1_000 }).retryAfterMs).toBe(1_000);
    expect(new AccountingInvoicePushError('provider_error', 502, 'x').retryAfterMs).toBeUndefined();
  });

  // ---- F1/F2 (PR #7197 review): source carried + truthful wording + cause ----
  const sourced = (throttleSource: 'provider' | 'local' | 'limiter_unavailable', operation = 'QuickBooks invoice push') =>
    new AccountingProviderError({ kind: 'rate_limited', provider: 'quickbooks', operation, retryAfterMs: 5_000, throttleSource });

  it.each([
    ['provider', RATE_LIMITED_MESSAGE],
    ['local', 'Breeze is pacing requests to QuickBooks; push again if this does not clear shortly'],
    ['limiter_unavailable', 'Breeze could not reach its rate limiter; push again if this does not clear shortly'],
  ] as const)('a %s throttle on push persists %j and carries source + cause (F1/F2)', async (source, message) => {
    const original = sourced(source);
    pushInvoiceMock.mockRejectedValueOnce(original);

    const err = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx).catch((e) => e);

    expect(err).toMatchObject({ code: 'rate_limited', status: 429, throttleSource: source, message });
    expect(err.cause).toBe(original);
    expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toMatchObject({ syncStatus: 'error', lastError: message });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a local throttle on void is worded as Breeze\'s pacing and carries source + cause, still writing nothing', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), pushedInvoiceMapping()] });
    const original = sourced('local', 'QuickBooks invoice void');
    voidInvoiceMock.mockRejectedValueOnce(original);

    const err = await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx).catch((e) => e);

    expect(err).toMatchObject({
      code: 'rate_limited', throttleSource: 'local', message: 'Breeze is pacing requests to QuickBooks; retrying automatically',
    });
    expect(err.cause).toBe(original);
    expect(updatedPatches).toHaveLength(0);
  });

  it('a throttled dependency sync keeps its source and cause through translateNestedSyncError', async () => {
    setup({ mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null, syncStatus: 'pending' })] });
    const nested = new AccountingMappingError(
      'rate_limited', 429, 'Breeze could not reach its rate limiter; sync again if this does not clear shortly',
      { retryAfterMs: 5_000, throttleSource: 'limiter_unavailable' },
    );
    syncMappedEntityMock.mockRejectedValueOnce(nested);

    const err = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx).catch((e) => e);

    expect(err).toMatchObject({ code: 'rate_limited', throttleSource: 'limiter_unavailable', message: nested.message });
    expect(err.cause).toBe(nested);
  });

  it('a local throttle on the token refresh after the claim marks the row with the local wording', async () => {
    const tokenErr = new AccountingMappingError(
      'rate_limited', 429, 'Breeze is pacing requests to QuickBooks; try again shortly', { retryAfterMs: 5_000, throttleSource: 'local' },
    );
    resolveLiveConnectionMock.mockRejectedValueOnce(tokenErr);

    const err = await pushInvoiceToAccounting(INVOICE, PARTNER, runCtx).catch((e) => e);

    const message = 'Breeze is pacing requests to QuickBooks; push again if this does not clear shortly';
    expect(err).toMatchObject({ code: 'rate_limited', throttleSource: 'local', message });
    expect(err.cause).toBe(tokenErr);
    expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toMatchObject({ syncStatus: 'error', lastError: message });
  });
});

describe('Xero W04: labels, preflight and provider refusals', () => {
  const xeroConn = (over: Record<string, unknown> = {}) => conn({ provider: 'xero', ...over });
  const refusal = (providerCode: string, kind: 'validation' | 'not_found' = 'validation') =>
    new AccountingProviderError({ kind, provider: 'xero', operation: 'Xero invoice push', httpStatus: kind === 'not_found' ? 404 : 400, providerCode });

  beforeEach(() => {
    resolveConnectionMock.mockResolvedValue(xeroConn());
    resolveLiveConnectionMock.mockResolvedValue(liveConn({ provider: 'xero' }));
  });

  it('labels coordinator refusals with the connection\'s provider', async () => {
    setup({ mappings: [] });
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'customer_not_mapped',
      message: 'This organization is not mapped to a Xero customer yet — confirm or create a mapping first',
    });
  });

  it('a preflight settings refusal is persisted and stops before any sync, token refresh or provider call', async () => {
    const preflight = vi.fn(() => ({ reason: 'settings' as const, message: 'Choose a tax rate for non-taxable lines in Integrations → Accounting → Xero, then push again' }));
    providerExtras.invoicePushPreflight = preflight;
    setup({ lines: [{ taxable: false }] });

    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'push_settings_incomplete', status: 409,
      message: 'Choose a tax rate for non-taxable lines in Integrations → Accounting → Xero, then push again',
    });
    expect(preflight).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'xero' }),
      { currencyCode: 'USD', taxTotal: '7.00', lines: [expect.objectContaining({ invoiceLineId: 'line-1', lineTotal: '100.00', taxable: false })] },
    );
    expect(syncMappedEntityMock).not.toHaveBeenCalled();
    expect(resolveLiveConnectionMock).not.toHaveBeenCalled();
    expect(pushInvoiceMock).not.toHaveBeenCalled();
    const row = currentMappings.find((m) => m.breezeEntityType === 'invoice');
    expect(row).toMatchObject({ syncStatus: 'error', lastError: 'Choose a tax rate for non-taxable lines in Integrations → Accounting → Xero, then push again' });
  });

  it('a preflight totals refusal reuses invoice_totals_mismatch', async () => {
    providerExtras.invoicePushPreflight = () => ({ reason: 'totals' as const, message: 'no taxed line' });
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'invoice_totals_mismatch', status: 409, message: 'no taxed line' });
    expect(pushInvoiceMock).not.toHaveBeenCalled();
  });

  it('a provider without a preflight still pushes (QuickBooks regression guard)', async () => {
    resolveConnectionMock.mockResolvedValue(conn());
    resolveLiveConnectionMock.mockResolvedValue(liveConn());
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).resolves.toMatchObject({ syncStatus: 'synced' });
  });

  it.each<[string, 'validation' | 'not_found', string, string]>([
    ['remote_missing', 'not_found', 'remote_missing', 'The Xero invoice for this invoice no longer exists or was voided there — pushing again cannot restore it. Check the invoice in Xero; to send it again, void and re-issue it in Breeze.'],
    ['duplicate_key', 'validation', 'remote_ambiguous', 'Xero holds more than one invoice for this Breeze invoice — void or delete the extra one in Xero, then push again'],
    ['remote_locked', 'validation', 'remote_locked', 'Xero will not update this invoice because a payment or credit is applied to it there, and its amounts differ from Breeze — remove or unapply it in Xero, then push again'],
    ['insufficient_scope', 'validation', 'provider_permission', 'Xero did not grant Breeze access to this data — reconnect Xero and approve every requested permission'],
  ])('provider refusal %s → terminal %s, persisted, no Sentry', async (providerCode, kind, code, message) => {
    pushInvoiceMock.mockRejectedValueOnce(refusal(providerCode, kind));
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code, status: 409, message });
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toMatchObject({ syncStatus: 'error', lastError: message });
  });

  it('a QuickBooks validation fault (e.g. 6240) is still the retryable 502 with Sentry — QuickBooks unchanged', async () => {
    resolveConnectionMock.mockResolvedValue(conn());
    resolveLiveConnectionMock.mockResolvedValue(liveConn());
    pushInvoiceMock.mockRejectedValueOnce(new AccountingProviderError({ kind: 'validation', provider: 'quickbooks', operation: 'QuickBooks invoice push', httpStatus: 400, providerCode: '6240' }));
    await expect(pushInvoiceToAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_error', status: 502, message: 'QuickBooks rejected the invoice sync (HTTP 400)' });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('an insufficient_scope void is provider_permission; a payment_linked void keeps its existing message', async () => {
    setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), { ...orgMappingRow({ id: 'map-inv-1', breezeEntityType: 'invoice', breezeEntityId: INVOICE, remoteEntityType: 'Invoice', remoteEntityId: 'xi-inv-1', remoteSyncToken: null }) }] });
    voidInvoiceMock.mockRejectedValueOnce(refusal('insufficient_scope'));
    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({ code: 'provider_permission', status: 409 });
    voidInvoiceMock.mockRejectedValueOnce(new AccountingProviderError({ kind: 'payment_linked', provider: 'xero', operation: 'Xero invoice void' }));
    await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
      code: 'void_blocked_by_payments',
      message: 'Xero will not void this invoice because a payment is applied to it there — remove or unapply that payment in Xero, then void the invoice again',
    });
  });

  describe('void of a create Breeze never recorded (refinement 22)', () => {
    const errorRow = () => orgMappingRow({
      id: 'map-inv-1', breezeEntityType: 'invoice', breezeEntityId: INVOICE, remoteEntityType: 'Invoice',
      remoteEntityId: null, remoteSyncToken: null, linkStatus: 'create_new', syncStatus: 'error', lastError: 'Xero rejected the invoice sync (HTTP 504)',
    });

    it('finds the invoice by its Breeze id with no DB context held, voids it, and records the remote id and version', async () => {
      const findRemoteInvoice = vi.fn(async () => {
        expect(ctx.depth).toBe(0);
        return { id: 'xi-lost', remoteVersion: 'v1' };
      });
      providerExtras.findRemoteInvoice = findRemoteInvoice;
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), errorRow()] });
      voidInvoiceMock.mockResolvedValueOnce({ remoteVersion: 'v2' });

      await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);

      expect(findRemoteInvoice).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'fresh-token' }), INVOICE, {
        docNumber: 'INV-2026-0001', customerId: 'qb-cust-1', currencyCode: 'USD', subtotal: '100.00', txnDate: '2026-09-01',
        linkedElsewhere: expect.any(Function),
      });
      expect(voidInvoiceMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ invoiceId: INVOICE }), { remoteEntityId: 'xi-lost', remoteSyncToken: 'v1' });
      expect(currentMappings.find((m) => m.id === 'map-inv-1')).toMatchObject({ remoteEntityId: 'xi-lost', remoteSyncToken: 'v2', linkStatus: 'confirmed' });
    });

    it('a duplicate_key ambiguity from the recovery lookup is terminal remote_ambiguous, persisted, no Sentry', async () => {
      providerExtras.findRemoteInvoice = vi.fn(async () => { throw refusal('duplicate_key'); });
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), errorRow()] });

      await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'remote_ambiguous', status: 409,
        message: 'Xero holds more than one invoice for this Breeze invoice — void or delete the extra one in Xero, then push again',
      });
      expect(voidInvoiceMock).not.toHaveBeenCalled();
      expect(currentMappings.find((m) => m.id === 'map-inv-1')).toMatchObject({
        syncStatus: 'error',
        lastError: 'Xero holds more than one invoice for this Breeze invoice — void or delete the extra one in Xero, then push again',
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    // Neither of the two tests above can prove the recovery persist's UPDATE
    // is conditioned at the SQL level on the row NOT already carrying a
    // remoteEntityId — this mock harness applies a patch synchronously
    // against the same `currentMappings` array both any JS check and the
    // UPDATE itself read, so it cannot simulate a genuinely concurrent push
    // landing between the lookup and this write. Same technique and same
    // limitation as the analogous remote-deleted regression guard above:
    // proving the compiled WHERE clause carries the guard predicate (so a
    // future edit that drops it fails this test instead of shipping
    // silently) is what a fully-mocked unit file CAN prove.
    it('the recovery persist UPDATE conditions on the row not already carrying a remoteEntityId (SQL-level regression guard)', async () => {
      providerExtras.findRemoteInvoice = vi.fn(async () => ({ id: 'xi-lost', remoteVersion: 'v1' }));
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), errorRow()] });
      voidInvoiceMock.mockResolvedValueOnce({ remoteVersion: 'v2' });

      let capturedWhereCond: unknown;
      updateMock.mockImplementationOnce(() => ({
        set: (patch: Record<string, unknown>) => ({
          where: (cond: unknown) => ({
            returning: () => {
              capturedWhereCond = cond;
              const idx = currentMappings.findIndex((row) => conditionContainsValue(cond, row.id));
              currentMappings[idx] = { ...currentMappings[idx], ...patch } as MappingRow;
              return Promise.resolve([currentMappings[idx]]);
            },
          }),
        }),
      }));

      await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);

      const { columns } = sqlColumnsAndValues(capturedWhereCond);
      expect(columns).toContain('remote_entity_id');
    });

    it('nothing is voided when the provider cannot say which invoice it is: the message says what is there (#15344)', async () => {
      providerExtras.findRemoteInvoice = vi.fn(async () => {
        throw new InvoicePushQuestion('xero', { kind: 'differs', number: 'INV-2026-0001', canCreate: false,
          found: [{ remoteId: 'xi-9', number: 'INV-2026-0001', total: '250.00', currency: 'USD', date: null, role: 'candidate', canLink: true }] });
      });
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), errorRow()] });
      await expect(voidInvoiceInAccounting(INVOICE, PARTNER, runCtx)).rejects.toMatchObject({
        code: 'remote_ambiguous', message: expect.stringMatching(/did not void anything in Xero.*INV-2026-0001, 250\.00 USD.*If it is this invoice, void it there/),
      });
      expect(voidInvoiceMock).not.toHaveBeenCalled();
    });

    it('a row of which nothing can be in the books is not looked up (#15344)', async () => {
      const findRemoteInvoice = vi.fn();
      providerExtras.findRemoteInvoice = findRemoteInvoice;
      const at = new Date();
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), { ...errorRow(), updatedAt: at, createCheckedAt: at, createUnclearSince: null }] });
      await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);
      expect(findRemoteInvoice).not.toHaveBeenCalled();
      expect(voidInvoiceMock).not.toHaveBeenCalled();
    });

    it.each([
      ['two hours after the void: the last word, no void call and no write', 2 * 60 * 60_000, null],
      ['a minute after the void: it may still become visible, so the void stays owed', 60_000, 'create_unconfirmed'],
    ] as const)('nothing found %s (#15344)', async (_name, owedFor, code) => {
      providerExtras.findRemoteInvoice = vi.fn(async () => null);
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), { ...errorRow(), pendingOp: 'void', pendingSince: new Date(Date.now() - owedFor) }] });
      const result = voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);
      if (code) await expect(result).rejects.toMatchObject({ code });
      else await result;
      expect(voidInvoiceMock).not.toHaveBeenCalled();
      expect(updatedPatches).toHaveLength(0);
    });

    it('a provider without the lookup keeps today\'s no-op, with no token refresh (QuickBooks unchanged)', async () => {
      resolveConnectionMock.mockResolvedValue(conn());
      setup({ invoice: { status: 'void' }, mappings: [orgMappingRow(), errorRow()] });
      await voidInvoiceInAccounting(INVOICE, PARTNER, runCtx);
      expect(resolveLiveConnectionMock).not.toHaveBeenCalled();
      expect(voidInvoiceMock).not.toHaveBeenCalled();
    });
  });
});
