const collectionAvailable = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../autopay/reservation', () => ({ assertCollectionAmountAvailable: collectionAvailable }));
import { InvoiceServiceError } from '../invoiceTypes';
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The Phase-D QuickBooks payment applier (Task 3 —
 * .superpowers/sdd/2026-09-02-quickbooks-phase-d-payment-pullback/task-3-brief.md).
 *
 * Mocking follows the neighbouring `accountingInvoicePush.test.ts`: mock `db`,
 * `recomputeInvoiceStatus`, the audit writer and Sentry, then drive the REAL
 * applier against a small stateful fake DB. Two properties this file exists to
 * prove mechanically rather than by prose:
 *
 *  1. LOCK ORDER (accountingCurrency.ts item 4 / invoiceService.recordPayment):
 *     the invoice row is locked FOR UPDATE before any payment-mapping read,
 *     any invoice_payments write, and before the balance recompute. Every
 *     statement the applier issues is appended to `stmts` in order, so the
 *     assertion is on the real sequence, not on "a mock was called".
 *  2. WHERE-CLAUSE SHAPE: conditions are compiled with the real PgDialect
 *     (`compiledSql`/`paramsOf`), so a filter that silently disappeared —
 *     the partner scope, the `id = $1` on a DELETE — fails here instead of
 *     passing vacuously against a mock that ignores its `where` argument
 *     (memory/vacuous_drizzle_where_clause_assertions).
 *
 * The fake context runner (`runCtx`) also emulates ROLLBACK: state captured on
 * entry is restored when the callback throws. Without that, the
 * unique-violation replay case would assert against a transaction whose
 * invoice_payments insert impossibly survived.
 */
const {
  selectMock,
  insertMock,
  updateMock,
  deleteMock,
  recomputeMock,
  writeAuditEventMock,
  captureExceptionMock,
} = vi.hoisted(() => ({
  selectMock: vi.fn(),
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  deleteMock: vi.fn(),
  recomputeMock: vi.fn(),
  writeAuditEventMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

/**
 * Stands in for the real AsyncLocalStorage context stack (same shape as
 * accountingInvoicePush.test.ts). The db mock's `hasDbAccessContext` reads the
 * same depth, so the real (unmocked) `assertNoAmbientDbContext` runs its real
 * logic.
 */
const ctx = vi.hoisted(() => ({ depth: 0, events: [] as string[] }));

vi.mock('../../db', () => ({
  db: { select: selectMock, insert: insertMock, update: updateMock, delete: deleteMock },
  hasDbAccessContext: () => ctx.depth > 0,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

vi.mock('../invoiceService', () => ({ recomputeInvoiceStatus: recomputeMock }));
vi.mock('../auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));
vi.mock('../sentry', () => ({ captureException: captureExceptionMock }));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { accountingConnections, accountingEntityMappings, invoicePayments, invoices } from '../../db/schema';
import { db } from '../../db';
import type { AccountingConnection } from './accountingConnectionService';
import type { ChangeSetPaymentLine } from './types';
import { PAYMENT_CLAIM_LEASE_MS, partialRefundDivergenceMessage } from './accountingPaymentMarker';
import {
  applyAccountingPayment,
  BREEZE_ORIGIN_DIVERGED_MESSAGE,
  BREEZE_ORIGIN_REMOVED_MESSAGE,
  breezeOriginDivergedMessage,
  breezeOriginRemovedMessage,
  markInvoiceDeletedRemotely,
  paymentMappingRemoteId,
  reverseAccountingPayment,
  reverseStaleAllocations,
} from './accountingPaymentPull';
import { mapQboPaymentMethod } from './quickbooksProvider';

const PARTNER = 'partner-1';
const ORG = 'org-1';
const CONN_ID = 'conn-1';
const INVOICE_ID = 'invoice-1';
const QBO_INVOICE_ID = '145';
const QBO_PAYMENT_ID = '180';
const REALM_FP = 'fp1:k1:realm-a';

const LINE: ChangeSetPaymentLine = {
  remoteInvoiceId: QBO_INVOICE_ID,
  remotePaymentId: QBO_PAYMENT_ID,
  amountMinor: 15000,
  currency: 'USD',
  txnDate: '2026-09-02',
  remotePaymentVersion: '0',
  paymentMethodName: 'Check',
  method: 'check',
  paymentRefNum: '10441',
  breezePaymentId: null,
};

function conn(overrides: Partial<AccountingConnection> = {}): AccountingConnection {
  return {
    id: CONN_ID,
    partnerId: PARTNER,
    provider: 'quickbooks',
    realmId: 'realm-1',
    accessToken: null,
    refreshToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    environment: 'sandbox',
    homeCurrency: 'USD',
    multiCurrencyEnabled: false,
    defaultIncomeAccountRef: null,
    defaultTaxCodeRef: null,
    pushMode: 'auto',
    status: 'connected',
    createdAt: null,
    updatedAt: null,
    lastError: null,
    realmIdFingerprint: REALM_FP,
    pullPayments: true,
    lastReconcileAt: null,
    cdcCursor: null,
    ...overrides,
  } as AccountingConnection;
}

// ---------------------------------------------------------------------------
// Compiled-SQL helpers (real PgDialect — no mock is consulted)
// ---------------------------------------------------------------------------

const dialect = new PgDialect();
/** The compiled SQL text of a builder call's `.where(...)` argument. */
const compiledSql = (whereArg: unknown): string => dialect.sqlToQuery(whereArg as SQL).sql;
/** The bound parameters of a builder call's `.where(...)` argument. */
const paramsOf = (whereArg: unknown): unknown[] => dialect.sqlToQuery(whereArg as SQL).params;
const boundTo = (whereArg: unknown, value: unknown): boolean => paramsOf(whereArg).includes(value);
/**
 * The bound Date on a `"claimed_at" < $n` lease predicate, or null when the
 * condition carries no lease guard at all.
 */
function claimedAtCutoff(whereArg: unknown): Date | null {
  const match = /"accounting_entity_mappings"\."claimed_at" < \$(\d+)/.exec(compiledSql(whereArg));
  if (!match) return null;
  const raw = paramsOf(whereArg)[Number(match[1]) - 1];
  if (raw instanceof Date) return raw;
  return typeof raw === 'string' ? new Date(raw) : null;
}

// ---------------------------------------------------------------------------
// Stateful fake DB
// ---------------------------------------------------------------------------

interface InvoiceRow {
  id: string; partnerId: string; orgId: string; status: string; currencyCode: string;
  total: string; invoiceNumber: string | null;
}
interface PaymentRow {
  id: string; invoiceId: string; orgId: string; amount: string; method: string;
  reference: string | null; receivedAt: string; recordedBy: string | null; note: string | null;
}
interface MappingRow {
  id: string; integrationId: string; partnerId: string; breezeEntityType: string; breezeEntityId: string;
  remoteEntityType: string; remoteEntityId: string | null; remoteSyncToken: string | null;
  linkStatus: string; syncStatus: string; lastError: string | null;
  // Phase D2 outbox columns. Modelled here because the pull now BRANCHES on
  // them: `breezeOrigin` decides whether QuickBooks or Breeze is the source of
  // truth for the row, and `pendingOp`/`claimedAt` are what an adoption must
  // close out so the push sweep stops re-enqueuing the same create.
  breezeOrigin: boolean; pendingOp: 'push' | 'delete' | null; claimedAt: Date | null;
  // The TYPED terminal state (review wave 4, finding A). Modelled here because
  // the adoption guard now accepts an `orphaned` row and clears it.
  terminalReason: 'orphaned' | 'gave_up' | 'removed_remotely' | null;
}

type StmtKind = 'select' | 'insert' | 'update' | 'delete' | 'recompute';
interface Stmt {
  kind: StmtKind;
  table: string;
  forUpdate?: boolean;
  where?: unknown;
  values?: Record<string, unknown>;
  set?: Record<string, unknown>;
}

let currentInvoices: InvoiceRow[] = [];
let currentPayments: PaymentRow[] = [];
let currentMappings: MappingRow[] = [];
let stmts: Stmt[] = [];
let generatedIds = 0;

/** Per-table insert behaviour override for the failure cases. */
let mappingInsertViolation: string | null = null;
/** The mapping row a racing writer "committed" while our transaction aborted. */
let racerMappingRow: MappingRow | null = null;
let paymentInsertReturnsZeroRows = false;
/** What the connection row's realm fingerprint reads as INSIDE the transaction. */
let storedRealmFingerprint: string | null = REALM_FP;

function tableName(table: unknown): string {
  if (table === accountingConnections) return 'accounting_connections';
  if (table === invoices) return 'invoices';
  if (table === invoicePayments) return 'invoice_payments';
  if (table === accountingEntityMappings) return 'accounting_entity_mappings';
  return 'unknown';
}

function pgUniqueViolation(constraint: string) {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint_name: constraint,
  });
}

function invoiceRow(overrides: Partial<InvoiceRow> = {}): InvoiceRow {
  return {
    id: INVOICE_ID, partnerId: PARTNER, orgId: ORG, status: 'sent', currencyCode: 'USD',
    total: '150.00', invoiceNumber: 'INV-0001', ...overrides,
  };
}

function invoiceMappingRow(overrides: Partial<MappingRow> = {}): MappingRow {
  return {
    id: 'map-invoice-1', integrationId: CONN_ID, partnerId: PARTNER,
    breezeEntityType: 'invoice', breezeEntityId: INVOICE_ID,
    remoteEntityType: 'Invoice', remoteEntityId: QBO_INVOICE_ID, remoteSyncToken: '3',
    linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
    // Invoice mappings are Breeze-origin by the Task-1 backfill.
    breezeOrigin: true, pendingOp: null, claimedAt: null, terminalReason: null, ...overrides,
  };
}

function paymentMappingRow(overrides: Partial<MappingRow> = {}): MappingRow {
  return {
    id: 'map-payment-1', integrationId: CONN_ID, partnerId: PARTNER,
    breezeEntityType: 'payment', breezeEntityId: 'pay-qbo-1',
    remoteEntityType: 'Payment', remoteEntityId: `${QBO_PAYMENT_ID}/${QBO_INVOICE_ID}`, remoteSyncToken: '0',
    linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
    // A pulled QuickBooks payment by default — the Breeze-origin suites below
    // flip this explicitly so the two directions can never be confused.
    breezeOrigin: false, pendingOp: null, claimedAt: null, terminalReason: null, ...overrides,
  };
}

function paymentRow(overrides: Partial<PaymentRow> = {}): PaymentRow {
  return {
    id: 'pay-qbo-1', invoiceId: INVOICE_ID, orgId: ORG, amount: '150.00', method: 'check',
    reference: '10441', receivedAt: '2026-09-02', recordedBy: null, note: 'Pulled from QuickBooks',
    ...overrides,
  };
}

/**
 * Rows a select over `table` with condition `cond` resolves to. Matching is by
 * the COMPILED bound parameters, so a condition that lost a filter resolves
 * differently here rather than silently returning the same rows.
 */
function selectRows(table: unknown, cond: unknown): unknown[] {
  if (table === accountingConnections) {
    return boundTo(cond, CONN_ID) && boundTo(cond, PARTNER)
      ? [{ realmIdFingerprint: storedRealmFingerprint }]
      : [];
  }
  if (!boundTo(cond, PARTNER) && table !== invoicePayments) {
    throw new Error('query issued without partner scoping — every mapping/invoice read must filter by partnerId');
  }
  if (table === invoices) {
    return currentInvoices.filter((r) => boundTo(cond, r.id) && boundTo(cond, r.partnerId));
  }
  if (table === invoicePayments) {
    return currentPayments.filter((r) => boundTo(cond, r.id));
  }
  if (table === accountingEntityMappings) {
    const params = paramsOf(cond);
    const likePattern = params.find((p): p is string => typeof p === 'string' && p.endsWith('/%'));
    if (likePattern) {
      const prefix = likePattern.slice(0, -1);
      return currentMappings.filter((r) => r.remoteEntityId?.startsWith(prefix) && boundTo(cond, r.breezeEntityType));
    }
    // `breeze_entity_type` is only filtered on by the by-remote-id lookups; the
    // by-id lookup binds just (id, partner_id), so honour the type filter only
    // when the compiled condition actually carries one.
    const filtersEntityType = params.includes('payment') || params.includes('invoice');
    return currentMappings.filter((r) => {
      // `loadPaymentMappingByBreezeId` (Phase D2 adoption) keys on
      // breeze_entity_id, which no other lookup binds — a row is still
      // identified by exactly one of the three real keys.
      const identified = boundTo(cond, r.id)
        || boundTo(cond, r.breezeEntityId)
        || (r.remoteEntityId !== null && boundTo(cond, r.remoteEntityId));
      if (!identified) return false;
      return !filtersEntityType || params.includes(r.breezeEntityType);
    });
  }
  return [];
}

function installDbMocks() {
  selectMock.mockImplementation(() => ({
    from: (table: unknown) => ({
      where: (cond: unknown) => {
        const stmt: Stmt = { kind: 'select', table: tableName(table), where: cond, forUpdate: false };
        const settle = () => { stmts.push(stmt); return Promise.resolve(selectRows(table, cond)); };
        const limited = {
          for: (mode: string) => { stmt.forUpdate = mode === 'update'; return settle(); },
          then: (resolve: (v: unknown[]) => unknown) => settle().then(resolve),
        };
        return {
          limit: () => limited,
          then: (resolve: (v: unknown[]) => unknown) => settle().then(resolve),
        };
      },
    }),
  }));

  insertMock.mockImplementation((table: unknown) => ({
    values: (values: Record<string, unknown>) => ({
      returning: () => {
        stmts.push({ kind: 'insert', table: tableName(table), values });
        if (table === invoicePayments) {
          if (paymentInsertReturnsZeroRows) return Promise.resolve([]);
          const row = { id: `gen-payment-${++generatedIds}`, ...values } as unknown as PaymentRow;
          currentPayments.push(row);
          return Promise.resolve([{ id: row.id }]);
        }
        if (table === accountingEntityMappings) {
          if (mappingInsertViolation) {
            // The racer's row is "already committed" — it must survive our
            // rollback, so it is written into the enclosing context's snapshot.
            if (racerMappingRow) commitOutsideCurrentTransaction(racerMappingRow);
            return Promise.reject(pgUniqueViolation(mappingInsertViolation));
          }
          const row = { id: `gen-mapping-${++generatedIds}`, lastError: null, ...values } as unknown as MappingRow;
          currentMappings.push(row);
          return Promise.resolve([row]);
        }
        return Promise.resolve([]);
      },
    }),
  }));

  updateMock.mockImplementation((table: unknown) => ({
    set: (patch: Record<string, unknown>) => ({
      where: (cond: unknown) => ({
        returning: () => {
          stmts.push({ kind: 'update', table: tableName(table), where: cond, set: patch });
          if (table === invoicePayments) {
            const matched = currentPayments.filter((r) => boundTo(cond, r.id));
            for (const row of matched) Object.assign(row, patch);
            return Promise.resolve(matched.map((r) => ({ id: r.id })));
          }
          if (table === accountingEntityMappings) {
            // The finding-G clear narrows its WHERE with `sync_status = 'error'`
            // AND `last_error LIKE 'Payment pull: %'`. Honour both here, or the
            // fake would "clear" a push-originated error the real SQL leaves
            // alone — a vacuously passing test.
            const whereParams = paramsOf(cond);
            const likePattern = whereParams.find(
              (v): v is string => typeof v === 'string' && v.endsWith('%'),
            );
            const requiresError = whereParams.includes('error');
            // The Phase-D2 adoption CAS narrows its WHERE with
            // `remote_entity_id IS NULL` (an unbound predicate, so it has to be
            // read off the compiled SQL). Honouring it is what makes "a landing
            // phase 2 wins the race" a real assertion instead of a vacuous one.
            const requiresNullRemoteId = /"remote_entity_id" is null/.test(compiledSql(cond));
            const matched = currentMappings.filter((r) => boundTo(cond, r.id) && boundTo(cond, r.partnerId)
              && (!requiresError || r.syncStatus === 'error')
              && (!requiresNullRemoteId || r.remoteEntityId === null)
              && (!likePattern || (r.lastError ?? '').startsWith(likePattern.slice(0, -1))));
            for (const row of matched) Object.assign(row, patch);
            return Promise.resolve(matched.map((r) => ({ ...r })));
          }
          return Promise.resolve([]);
        },
      }),
    }),
  }));

  deleteMock.mockImplementation((table: unknown) => ({
    where: (cond: unknown) => ({
      returning: () => {
        stmts.push({ kind: 'delete', table: tableName(table), where: cond });
        if (table === invoicePayments) {
          const matched = currentPayments.filter((r) => boundTo(cond, r.id));
          currentPayments = currentPayments.filter((r) => !matched.includes(r));
          return Promise.resolve(matched.map((r) => ({ id: r.id })));
        }
        if (table === accountingEntityMappings) {
          // The delete-satisfied drop narrows its WHERE with
          // `claimed_at IS NULL OR claimed_at < $cutoff`, so a row a delete
          // worker is mid-flight on must NOT match. Honouring it here is what
          // stops that guard passing vacuously.
          const cutoff = claimedAtCutoff(cond);
          const matched = currentMappings.filter((r) =>
            (boundTo(cond, r.id) || boundTo(cond, r.breezeEntityId))
            && (cutoff === null || r.claimedAt === null || r.claimedAt < cutoff));
          currentMappings = currentMappings.filter((r) => !matched.includes(r));
          return Promise.resolve(matched.map((r) => ({ id: r.id })));
        }
        return Promise.resolve([]);
      },
    }),
  }));

  recomputeMock.mockImplementation((invoiceId: string) => {
    stmts.push({ kind: 'recompute', table: 'invoices', values: { invoiceId } });
    return Promise.resolve();
  });
}

// ---------------------------------------------------------------------------
// Context runner with rollback emulation
// ---------------------------------------------------------------------------

interface Snapshot { invoices: InvoiceRow[]; payments: PaymentRow[]; mappings: MappingRow[] }
const snapshots: Snapshot[] = [];

/** Simulates a row another transaction committed while ours is still open. */
function commitOutsideCurrentTransaction(row: MappingRow): void {
  const snap = snapshots[snapshots.length - 1];
  if (snap) snap.mappings.push({ ...row });
}

const runCtx = async <T>(fn: () => Promise<T>): Promise<T> => {
  ctx.depth++;
  ctx.events.push('ctx:enter');
  snapshots.push({
    invoices: currentInvoices.map((r) => ({ ...r })),
    payments: currentPayments.map((r) => ({ ...r })),
    mappings: currentMappings.map((r) => ({ ...r })),
  });
  try {
    const result = await fn();
    snapshots.pop();
    return result;
  } catch (err) {
    const snap = snapshots.pop()!;
    currentInvoices = snap.invoices;
    currentPayments = snap.payments;
    currentMappings = snap.mappings;
    throw err;
  } finally {
    ctx.events.push('ctx:exit');
    ctx.depth--;
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  ctx.depth = 0;
  ctx.events.length = 0;
  snapshots.length = 0;
  stmts = [];
  generatedIds = 0;
  mappingInsertViolation = null;
  racerMappingRow = null;
  paymentInsertReturnsZeroRows = false;
  storedRealmFingerprint = REALM_FP;
  currentInvoices = [invoiceRow()];
  currentPayments = [];
  currentMappings = [invoiceMappingRow()];
  installDbMocks();
});

const indexOfStmt = (pred: (s: Stmt) => boolean): number => stmts.findIndex(pred);

// ---------------------------------------------------------------------------

describe('mapQboPaymentMethod', () => {
  it.each([
    ['Cash', 'cash'],
    ['Check', 'check'],
    ['Cheque', 'check'],
    ['Credit Card', 'card'],
    ['Visa', 'card'],
    ['MasterCard', 'card'],
    ['American Express', 'card'],
    ['Discover', 'card'],
    ['Diners Club', 'card'],
    ['Direct Debit', 'other'],
    ['Something Nobody Configured', 'other'],
  ])('maps %s to %s', (name, expected) => {
    expect(mapQboPaymentMethod(name)).toBe(expected);
  });

  it('returns other for an absent payment method name', () => {
    expect(mapQboPaymentMethod(null)).toBe('other');
  });

  it('matches case-insensitively and ignores surrounding whitespace', () => {
    expect(mapQboPaymentMethod('  cHeQuE ')).toBe('check');
    expect(mapQboPaymentMethod('\tCREDIT CARD\n')).toBe('card');
  });

  it('never infers bank_transfer — an unrecognised name is other, not a guessed rail', () => {
    // A QBO realm can name a method anything; mis-tagging a money row's rail is
    // worse than an honest 'other'.
    expect(mapQboPaymentMethod('ACH')).toBe('other');
    expect(mapQboPaymentMethod('Wire')).toBe('other');
  });
});

describe('paymentMappingRemoteId', () => {
  it('joins the QBO payment id and the remote invoice id with a slash (decision 1)', () => {
    expect(paymentMappingRemoteId('180', '145')).toBe('180/145');
  });
});

describe('applyAccountingPayment', () => {
it('holds an imported payment for retry when an active attempt owns its balance', async () => {
  collectionAvailable.mockRejectedValueOnce(new InvoiceServiceError('A payment is already processing', 409, 'COLLECTION_IN_PROGRESS'));
  await expect(applyAccountingPayment(conn(), LINE, runCtx, REALM_FP)).rejects.toMatchObject({ code: 'COLLECTION_IN_PROGRESS' });
  expect(currentPayments).toHaveLength(0);
  expect(currentMappings.filter(row => row.breezeEntityType === 'payment')).toHaveLength(0);
});
it('checks only the increase when replacing an imported payment', async () => {
  currentPayments = [paymentRow()];
  currentMappings.push(paymentMappingRow({ remoteSyncToken: 'old' }));
  await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: 'new' }, runCtx, REALM_FP);
  expect(collectionAvailable).toHaveBeenCalledWith(db, INVOICE_ID, '150.00', currentPayments[0]!.id);
});

  it('refuses to run inside an ambient DB access context', async () => {
    await expect(runCtx(() => applyAccountingPayment(conn(), LINE, runCtx, REALM_FP)))
      .rejects.toThrow(/must run with NO ambient DB access context/);
  });

  it('returns skipped_unmapped and writes nothing when the invoice was never pushed', async () => {
    currentMappings = [];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result).toMatchObject({
      outcome: 'skipped_unmapped',
      remotePaymentId: QBO_PAYMENT_ID,
      remoteInvoiceId: QBO_INVOICE_ID,
      invoiceId: null,
      invoicePaymentId: null,
    });
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(recomputeMock).not.toHaveBeenCalled();
  });

  it('returns skipped_unmapped when the mapped invoice row is gone (erased org)', async () => {
    currentInvoices = [];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result.outcome).toBe('skipped_unmapped');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('locks the invoice row FOR UPDATE before reading the payment mapping, writing, or recomputing', async () => {
    await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    const lockIdx = indexOfStmt((s) => s.kind === 'select' && s.table === 'invoices' && s.forUpdate === true);
    expect(lockIdx).toBeGreaterThanOrEqual(0);

    // Only two statements are allowed before the lock, both read-only: the
    // realm-fingerprint guard (finding C — it must precede every write, and it
    // takes no lock) and the unlocked discovery read that resolves WHICH
    // invoice to lock (mirrors recordStripePayment).
    expect(stmts.slice(0, lockIdx)).toEqual([
      expect.objectContaining({ kind: 'select', table: 'accounting_connections' }),
      expect.objectContaining({ kind: 'select', table: 'accounting_entity_mappings' }),
    ]);

    const paymentMappingIdx = stmts.findIndex((s, i) =>
      i > lockIdx && s.kind === 'select' && s.table === 'accounting_entity_mappings');
    const paymentInsertIdx = indexOfStmt((s) => s.kind === 'insert' && s.table === 'invoice_payments');
    const recomputeIdx = indexOfStmt((s) => s.kind === 'recompute');

    expect(paymentMappingIdx).toBeGreaterThan(lockIdx);
    expect(paymentInsertIdx).toBeGreaterThan(paymentMappingIdx);
    // recomputeInvoiceStatus is what re-reads the invoice_payments sum; it must
    // happen under the lock we already hold (accountingCurrency.ts item 4b).
    expect(recomputeIdx).toBeGreaterThan(paymentInsertIdx);
  });

  it('locks the invoice by id AND partner id', async () => {
    await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    const lock = stmts.find((s) => s.kind === 'select' && s.table === 'invoices' && s.forUpdate === true)!;
    expect(compiledSql(lock.where)).toMatch(/"invoices"\."id" = \$\d+ and "invoices"\."partner_id" = \$\d+/i);
    expect(paramsOf(lock.where)).toEqual([INVOICE_ID, PARTNER]);
  });

  it('labels a pulled payment\'s note with the connection\'s provider, not a hard-coded QuickBooks (Xero W01)', async () => {
    const result = await applyAccountingPayment(conn({ provider: 'xero' }), LINE, runCtx, REALM_FP);

    expect(result.outcome).toBe('applied');
    const paymentInsert = stmts.find((s) => s.kind === 'insert' && s.table === 'invoice_payments')!;
    expect(paymentInsert.values).toMatchObject({ note: 'Pulled from Xero' });
  });

  it('applies a new payment: inserts the payment row, claims the mapping, recomputes and audits', async () => {
    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result).toMatchObject({
      outcome: 'applied',
      remotePaymentId: QBO_PAYMENT_ID,
      remoteInvoiceId: QBO_INVOICE_ID,
      invoiceId: INVOICE_ID,
    });
    expect(result.invoicePaymentId).toBeTruthy();

    const paymentInsert = stmts.find((s) => s.kind === 'insert' && s.table === 'invoice_payments')!;
    expect(paymentInsert.values).toEqual({
      invoiceId: INVOICE_ID,
      orgId: ORG,
      amount: '150.00',
      method: 'check',
      reference: '10441',
      receivedAt: '2026-09-02',
      recordedBy: null,
      note: 'Pulled from QuickBooks',
    });

    const mappingInsert = stmts.find((s) => s.kind === 'insert' && s.table === 'accounting_entity_mappings')!;
    expect(mappingInsert.values).toEqual({
      integrationId: CONN_ID,
      partnerId: PARTNER,
      breezeEntityType: 'payment',
      breezeEntityId: result.invoicePaymentId,
      remoteEntityType: 'Payment',
      remoteEntityId: '180/145',
      remoteSyncToken: '0',
      linkStatus: 'confirmed',
      syncStatus: 'synced',
      lastSyncedAt: expect.any(Date),
    });

    expect(recomputeMock).toHaveBeenCalledWith(INVOICE_ID, db);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG,
      action: 'accounting.payment.pulled',
      resourceType: 'invoice',
      resourceId: INVOICE_ID,
      actorType: 'system',
    }));
  });

  it('reports a failed fire-and-forget audit write to Sentry with allowlisted tag keys (#5126)', async () => {
    writeAuditEventMock.mockImplementationOnce(() => { throw new Error('audit sink unavailable'); });

    // The audit failure must never undo the already-committed payment.
    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);
    expect(result).toMatchObject({ outcome: 'applied' });

    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      service: 'accountingPaymentPull',
      accounting_audit_action: 'accounting.payment.pulled',
      accounting_audit_resource_id: INVOICE_ID,
    });
  });

  it('falls back to the QBO payment id as the reference when PaymentRefNum is absent', async () => {
    const result = await applyAccountingPayment(conn(), { ...LINE, paymentRefNum: null }, runCtx, REALM_FP);

    expect(result.outcome).toBe('applied');
    const paymentInsert = stmts.find((s) => s.kind === 'insert' && s.table === 'invoice_payments')!;
    expect(paymentInsert.values).toMatchObject({ reference: QBO_PAYMENT_ID });
  });

  it('is a replay no-op when the mapping already carries the same sync token', async () => {
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow({ remoteSyncToken: '0' })];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result).toMatchObject({
      outcome: 'replayed',
      invoiceId: INVOICE_ID,
      invoicePaymentId: 'pay-qbo-1',
    });
    expect(stmts.some((s) => s.kind === 'insert')).toBe(false);
    expect(stmts.some((s) => s.kind === 'update')).toBe(false);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('updates the payment row and the mapping when QuickBooks edited the payment (newer SyncToken)', async () => {
    currentPayments = [paymentRow({ amount: '10.00', receivedAt: '2026-08-01' })];
    currentMappings = [invoiceMappingRow(), paymentMappingRow({ remoteSyncToken: '0' })];

    const result = await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: '1' }, runCtx, REALM_FP);

    expect(result).toMatchObject({ outcome: 'updated', invoiceId: INVOICE_ID, invoicePaymentId: 'pay-qbo-1' });

    const paymentUpdate = stmts.find((s) => s.kind === 'update' && s.table === 'invoice_payments')!;
    expect(paymentUpdate.set).toMatchObject({ amount: '150.00', receivedAt: '2026-09-02' });
    expect(paramsOf(paymentUpdate.where)).toContain('pay-qbo-1');

    const mappingUpdate = stmts.find((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings')!;
    expect(mappingUpdate.set).toMatchObject({ remoteSyncToken: '1', syncStatus: 'synced', lastError: null });

    expect(recomputeMock).toHaveBeenCalledWith(INVOICE_ID, db);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.pulled',
      details: expect.objectContaining({ replacedSyncToken: '0' }),
    }));
    expect(stmts.some((s) => s.kind === 'insert')).toBe(false);
  });

  it('records a currency mismatch on the invoice mapping and writes no payment row', async () => {
    const result = await applyAccountingPayment(conn(), { ...LINE, currency: 'EUR' }, runCtx, REALM_FP);

    expect(result).toMatchObject({ outcome: 'currency_mismatch', invoiceId: INVOICE_ID, invoicePaymentId: null });

    const mappingUpdate = stmts.find((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings')!;
    expect(mappingUpdate.set).toMatchObject({
      syncStatus: 'error',
      lastError: 'Payment pull: Payment currency EUR does not match invoice currency USD. Cross-currency payments are not supported.',
    });
    // The marker must never clear the remote link or re-open the mapping.
    expect(mappingUpdate.set).not.toHaveProperty('remoteEntityId');
    expect(mappingUpdate.set).not.toHaveProperty('linkStatus');
    expect(stmts.some((s) => s.kind === 'insert')).toBe(false);
    expect(recomputeMock).not.toHaveBeenCalled();

    // #5126: tag keys must be the allowlisted snake_case names, not the
    // camelCase ones sentry.ts silently drops.
    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      service: 'accountingPaymentPull',
      remote_entity_id: QBO_PAYMENT_ID,
      invoice_id: INVOICE_ID,
    });
  });

  it('refuses a payment against a refunded invoice (#3792) and marks the invoice mapping instead', async () => {
    currentInvoices = [invoiceRow({ status: 'refunded' })];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result).toMatchObject({ outcome: 'invoice_void', invoiceId: INVOICE_ID, invoicePaymentId: null });
    expect(stmts.some((s) => s.kind === 'insert')).toBe(false);
    expect(recomputeMock).not.toHaveBeenCalled();
    const mappingUpdate = stmts.find((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings')!;
    expect(mappingUpdate.set).toMatchObject({
      syncStatus: 'error',
      lastError: 'Payment pull: Payment received in QuickBooks against a refunded invoice',
    });
  });

  it('refuses a payment against a voided invoice and marks the invoice mapping instead', async () => {
    currentInvoices = [invoiceRow({ status: 'void' })];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result).toMatchObject({
      outcome: 'invoice_void',
      remotePaymentId: QBO_PAYMENT_ID,
      remoteInvoiceId: QBO_INVOICE_ID,
      invoiceId: INVOICE_ID,
      invoicePaymentId: null,
    });
    // No money row, and the void header's amount_paid/balance are never rewritten.
    expect(stmts.some((s) => s.kind === 'insert')).toBe(false);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).not.toHaveBeenCalled();

    const mappingUpdate = stmts.find((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings')!;
    expect(mappingUpdate.set).toMatchObject({
      syncStatus: 'error',
      lastError: 'Payment pull: Payment received in QuickBooks against a voided invoice',
    });
    expect(mappingUpdate.set).not.toHaveProperty('remoteEntityId');

    // #5126: tag keys must be the allowlisted snake_case names, not the
    // camelCase ones sentry.ts silently drops.
    expect(captureExceptionMock.mock.calls[0]![2]).toMatchObject({
      service: 'accountingPaymentPull',
      remote_entity_id: QBO_PAYMENT_ID,
      invoice_id: INVOICE_ID,
    });
  });

  it('labels the voided-invoice refusal with the connection\'s provider, not a hard-coded QuickBooks (Xero W01)', async () => {
    currentInvoices = [invoiceRow({ status: 'void' })];

    const result = await applyAccountingPayment(conn({ provider: 'xero' }), LINE, runCtx, REALM_FP);

    expect(result.outcome).toBe('invoice_void');
    const mappingUpdate = stmts.find((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings')!;
    expect(mappingUpdate.set).toMatchObject({
      lastError: 'Payment pull: Payment received in Xero against a voided invoice',
    });
  });

  it('refuses a voided invoice BEFORE consulting the payment mapping, so a replay cannot slip through', async () => {
    currentInvoices = [invoiceRow({ status: 'void' })];
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow({ remoteSyncToken: '0' })];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result.outcome).toBe('invoice_void');
    expect(stmts.some((s) => s.kind === 'update' && s.table === 'invoice_payments')).toBe(false);
  });

  it('throws rather than reporting applied when the payment insert returns no row', async () => {
    paymentInsertReturnsZeroRows = true;

    await expect(applyAccountingPayment(conn(), LINE, runCtx, REALM_FP))
      .rejects.toThrow(/refusing to record a QuickBooks payment/);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('reports replayed when a concurrent writer already claimed the remote mapping id', async () => {
    // The racing sweep/webhook committed the mapping row; our INSERT trips the
    // remote-uniq index, our whole transaction rolls back (so no orphan payment
    // row survives), and a FRESH context re-reads the winner's row.
    mappingInsertViolation = 'accounting_entity_mappings_remote_uniq';
    racerMappingRow = paymentMappingRow({ id: 'map-payment-racer', breezeEntityId: 'pay-racer', remoteSyncToken: '0' });
    // The racer's payment row is already committed; only its MAPPING lands
    // between our under-lock read and our insert, which is what trips the index.
    currentPayments = [paymentRow({ id: 'pay-racer' })];

    const result = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(result).toMatchObject({ outcome: 'replayed', invoiceId: INVOICE_ID, invoicePaymentId: 'pay-racer' });
    // Our own invoice_payments insert must not have survived the rollback.
    expect(currentPayments.map((p) => p.id)).toEqual(['pay-racer']);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('throws when the racing claim vanished before the re-read, so the item ends failed', async () => {
    // The racer won the index, then its mapping was reversed in the gap before
    // our fresh-context re-read. Reporting `replayed` here would let the worker
    // advance the CDC cursor past a payment that now exists nowhere.
    mappingInsertViolation = 'accounting_entity_mappings_remote_uniq';
    racerMappingRow = null;

    await expect(applyAccountingPayment(conn(), LINE, runCtx, REALM_FP))
      .rejects.toThrow(/claimed .*180\/145.* but no mapping row remains/i);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('uses exactly one short DB context per apply and leaves no context open', async () => {
    await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(ctx.events).toEqual(['ctx:enter', 'ctx:exit']);
    expect(ctx.depth).toBe(0);
  });
});

describe('reverseAccountingPayment', () => {
  it('refuses to run inside an ambient DB access context', async () => {
    await expect(runCtx(() => reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP)))
      .rejects.toThrow(/must run with NO ambient DB access context/);
  });

  it('reverses every invoice a split payment touched and leaves manual payments alone', async () => {
    const SECOND_INVOICE = 'invoice-2';
    currentInvoices = [invoiceRow(), invoiceRow({ id: SECOND_INVOICE })];
    currentPayments = [
      paymentRow({ id: 'pay-qbo-a', invoiceId: INVOICE_ID }),
      paymentRow({ id: 'pay-qbo-b', invoiceId: SECOND_INVOICE }),
      paymentRow({ id: 'pay-manual', invoiceId: INVOICE_ID, method: 'cash', recordedBy: 'user-1', note: null }),
    ];
    currentMappings = [
      invoiceMappingRow(),
      paymentMappingRow({ id: 'map-a', breezeEntityId: 'pay-qbo-a', remoteEntityId: `${QBO_PAYMENT_ID}/145` }),
      paymentMappingRow({ id: 'map-b', breezeEntityId: 'pay-qbo-b', remoteEntityId: `${QBO_PAYMENT_ID}/146` }),
    ];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results).toHaveLength(2);
    expect(results.map((r) => r.outcome)).toEqual(['reversed', 'reversed']);
    expect(results.map((r) => r.invoicePaymentId).sort()).toEqual(['pay-qbo-a', 'pay-qbo-b']);

    const paymentDeletes = stmts.filter((s) => s.kind === 'delete' && s.table === 'invoice_payments');
    expect(paymentDeletes).toHaveLength(2);
    for (const del of paymentDeletes) {
      expect(compiledSql(del.where)).toMatch(/"invoice_payments"\."id" = \$\d+/i);
      // The manual payment on the SAME invoice must never be bound into a delete.
      expect(paramsOf(del.where)).not.toContain('pay-manual');
    }
    expect(currentPayments.map((p) => p.id)).toEqual(['pay-manual']);
    expect(currentMappings.map((m) => m.id)).toEqual(['map-invoice-1']);

    expect(recomputeMock).toHaveBeenCalledWith(INVOICE_ID, db);
    expect(recomputeMock).toHaveBeenCalledWith(SECOND_INVOICE, db);

    const reversedAudits = writeAuditEventMock.mock.calls
      .map(([, event]) => event as Record<string, unknown>)
      .filter((event) => event.action === 'accounting.payment.reversed');
    expect(reversedAudits).toHaveLength(2);
    // The destroyed row's financial snapshot must be captured pre-delete.
    expect(reversedAudits[0]).toMatchObject({
      resourceType: 'invoice',
      actorType: 'system',
      details: expect.objectContaining({ amount: '150.00', method: 'check' }),
    });
  });

  it('returns an empty list and deletes nothing when the payment was never pulled', async () => {
    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results).toEqual([]);
    expect(deleteMock).not.toHaveBeenCalled();
    expect(recomputeMock).not.toHaveBeenCalled();
  });

  it('matches only mapping rows for THIS payment id, never a prefix neighbour', async () => {
    currentPayments = [paymentRow({ id: 'pay-1800' })];
    currentMappings = [
      invoiceMappingRow(),
      paymentMappingRow({ id: 'map-neighbour', breezeEntityId: 'pay-1800', remoteEntityId: '1800/145' }),
    ];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results).toEqual([]);
    expect(currentPayments.map((p) => p.id)).toEqual(['pay-1800']);
  });
});

describe('missing TxnDate (finding H)', () => {
  it.each([[''], ['   ']])('fails with a clear message rather than a DB error on received_at (%j)', async (txnDate) => {
    // `mapQboCdcPayment` emits `TxnDate ?? ''`. Passed through, that reached
    // Postgres as an empty `received_at` and surfaced as an opaque driver
    // error; the operator saw a stack trace, not a reason.
    await expect(applyAccountingPayment(conn(), { ...LINE, txnDate }, runCtx, REALM_FP))
      .rejects.toThrow(/no transaction date/i);

    expect(insertMock).not.toHaveBeenCalled();
    expect(currentPayments).toEqual([]);
  });

  it('still SKIPS an undated payment for an invoice Breeze never pushed', async () => {
    currentMappings = [];

    const outcome = await applyAccountingPayment(conn(), { ...LINE, txnDate: '' }, runCtx, REALM_FP);

    expect(outcome.outcome).toBe('skipped_unmapped');
  });
});

describe('payment-originated error markers (finding G)', () => {
  it('clears a PAYMENT-prefixed invoice-mapping error back to synced once a payment applies', async () => {
    currentMappings = [invoiceMappingRow({
      syncStatus: 'error',
      lastError: 'Payment pull: Payment currency EUR does not match invoice currency USD. Cross-currency payments are not supported.',
    })];

    const outcome = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(outcome.outcome).toBe('applied');
    expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toMatchObject({
      syncStatus: 'synced', lastError: null,
    });
  });

  it('NEVER clears a push-originated error such as "Deleted in QuickBooks"', async () => {
    // The invoice mapping's error column is shared with the PUSH path. A pulled
    // payment says nothing about whether the invoice still exists in QuickBooks,
    // so clearing that marker would hide a real divergence from the operator.
    currentMappings = [invoiceMappingRow({ syncStatus: 'error', lastError: 'Deleted in QuickBooks' })];

    const outcome = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(outcome.outcome).toBe('applied');
    expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toMatchObject({
      syncStatus: 'error', lastError: 'Deleted in QuickBooks',
    });
  });

  it('scopes the clear by the prefix in SQL, not by the row it read before the lock', async () => {
    currentMappings = [invoiceMappingRow({ syncStatus: 'error', lastError: 'Payment pull: something' })];

    await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    const clear = stmts.find((st) => st.kind === 'update'
      && st.table === 'accounting_entity_mappings'
      && (st.set as Record<string, unknown> | undefined)?.syncStatus === 'synced'
      && (st.set as Record<string, unknown> | undefined)?.lastError === null);
    expect(clear).toBeDefined();
    expect(paramsOf(clear!.where)).toContain('Payment pull: %');
  });

  it('an UPDATE (QuickBooks edited the payment) clears a payment-prefixed marker too', async () => {
    currentPayments = [paymentRow()];
    currentMappings = [
      invoiceMappingRow({ syncStatus: 'error', lastError: 'Payment pull: transient' }),
      paymentMappingRow({ remoteSyncToken: '0' }),
    ];

    const outcome = await applyAccountingPayment(
      conn(), { ...LINE, remotePaymentVersion: '1' }, runCtx, REALM_FP,
    );

    expect(outcome.outcome).toBe('updated');
    expect(currentMappings.find((m) => m.breezeEntityType === 'invoice')).toMatchObject({
      syncStatus: 'synced', lastError: null,
    });
  });

  it('markInvoiceDeletedRemotely writes its message UNPREFIXED so a payment can never clear it', async () => {
    await markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP);

    expect(currentMappings[0]).toMatchObject({ lastError: 'Deleted in QuickBooks' });
  });
});

describe('realm-change guard (finding C)', () => {
  it('applyAccountingPayment writes nothing and reports realm_changed when the realm moved', async () => {
    // A reconnect to a DIFFERENT QuickBooks company landed while this job was
    // in flight. Stamping the old realm's payment onto this connection would
    // record a stranger's money against a Breeze invoice.
    storedRealmFingerprint = 'fp1:k1:realm-b';

    const outcome = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);

    expect(outcome.outcome).toBe('realm_changed');
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(currentPayments).toEqual([]);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('applyAccountingPayment reports realm_changed when the connection row is gone', async () => {
    currentInvoices = [];
    const outcome = await applyAccountingPayment(
      { ...conn(), id: 'conn-vanished' } as AccountingConnection, LINE, runCtx, REALM_FP,
    );

    expect(outcome.outcome).toBe('realm_changed');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('reverseAccountingPayment destroys nothing when the realm moved', async () => {
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow()];
    storedRealmFingerprint = 'fp1:k1:realm-b';

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['realm_changed']);
    expect(currentPayments.map((p) => p.id)).toEqual(['pay-qbo-1']);
    expect(currentMappings).toHaveLength(2);
  });

  it('markInvoiceDeletedRemotely marks nothing when the realm moved', async () => {
    storedRealmFingerprint = 'fp1:k1:realm-b';

    await expect(markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP))
      .resolves.toBe('realm_changed');

    expect(currentMappings[0]).toMatchObject({ syncStatus: 'synced', lastError: null });
  });

  it('proceeds normally when the stored fingerprint still matches', async () => {
    const outcome = await applyAccountingPayment(conn(), LINE, runCtx, REALM_FP);
    expect(outcome.outcome).toBe('applied');
  });
});

describe('reverseStaleAllocations', () => {
  const SECOND_INVOICE = 'invoice-2';

  function splitPaymentFixture(): void {
    currentInvoices = [invoiceRow(), invoiceRow({ id: SECOND_INVOICE })];
    currentPayments = [
      paymentRow({ id: 'pay-qbo-a', invoiceId: INVOICE_ID }),
      paymentRow({ id: 'pay-qbo-b', invoiceId: SECOND_INVOICE }),
    ];
    currentMappings = [
      invoiceMappingRow(),
      paymentMappingRow({ id: 'map-a', breezeEntityId: 'pay-qbo-a', remoteEntityId: `${QBO_PAYMENT_ID}/145` }),
      paymentMappingRow({ id: 'map-b', breezeEntityId: 'pay-qbo-b', remoteEntityId: `${QBO_PAYMENT_ID}/146` }),
    ];
  }

  it('refuses to run inside an ambient DB access context', async () => {
    await expect(runCtx(() => reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['145'], runCtx, REALM_FP)))
      .rejects.toThrow(/must run with NO ambient DB access context/);
  });

  it('reverses only the allocation QuickBooks removed, keeping the one still on the payment', async () => {
    // Finding B: the QBO Payment used to settle invoices 145 AND 146; the
    // operator edited it down to 145 only. Applying the current lines alone
    // leaves the Breeze payment row for 146 behind forever.
    splitPaymentFixture();

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['145'], runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['reversed']);
    expect(results[0]?.invoicePaymentId).toBe('pay-qbo-b');
    expect(currentPayments.map((p) => p.id)).toEqual(['pay-qbo-a']);
    expect(currentMappings.map((m) => m.id).sort()).toEqual(['map-a', 'map-invoice-1']);
    expect(recomputeMock).toHaveBeenCalledWith(SECOND_INVOICE, db);
    expect(recomputeMock).not.toHaveBeenCalledWith(INVOICE_ID, db);
  });

  it('reverses nothing when every existing allocation is still in the current line set', async () => {
    splitPaymentFixture();

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['145', '146'], runCtx, REALM_FP);

    expect(results).toEqual([]);
    expect(deleteMock).not.toHaveBeenCalled();
    expect(currentPayments.map((p) => p.id).sort()).toEqual(['pay-qbo-a', 'pay-qbo-b']);
  });

  it('reverses EVERY allocation when the current line set is empty (a voided/unapplied Payment)', async () => {
    // Finding C1: the provider no longer calls a live-but-unallocated Payment a
    // deletion, so this is the path a QBO void now takes. For a QuickBooks-origin
    // mirror the end state must be identical to the Phase D deletion it replaces
    // — both Breeze payment rows gone, both mapping rows gone.
    splitPaymentFixture();

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, [], runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['reversed', 'reversed']);
    expect(currentPayments).toEqual([]);
    expect(currentMappings.map((m) => m.id)).toEqual(['map-invoice-1']);
    expect(recomputeMock).toHaveBeenCalledWith(INVOICE_ID, db);
    expect(recomputeMock).toHaveBeenCalledWith(SECOND_INVOICE, db);
  });

  it('never touches a mapping row for a DIFFERENT QuickBooks payment id', async () => {
    splitPaymentFixture();
    currentPayments.push(paymentRow({ id: 'pay-other', invoiceId: SECOND_INVOICE }));
    currentMappings.push(paymentMappingRow({
      id: 'map-other', breezeEntityId: 'pay-other', remoteEntityId: '999/146',
    }));

    await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['145'], runCtx, REALM_FP);

    expect(currentPayments.map((p) => p.id).sort()).toEqual(['pay-other', 'pay-qbo-a']);
    expect(currentMappings.some((m) => m.id === 'map-other')).toBe(true);
  });
});

describe('markInvoiceDeletedRemotely', () => {
  it('flips the invoice mapping to error without touching the remote link', async () => {
    const outcome = await markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP);

    expect(outcome).toBe('marked');
    const update = stmts.find((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings')!;
    expect(update.set).toMatchObject({ syncStatus: 'error', lastError: 'Deleted in QuickBooks' });
    expect(update.set).not.toHaveProperty('remoteEntityId');
    expect(update.set).not.toHaveProperty('linkStatus');
  });

  it('returns skipped_unmapped when the invoice has no mapping row', async () => {
    currentMappings = [];

    const outcome = await markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP);

    expect(outcome).toBe('skipped_unmapped');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('refuses to run inside an ambient DB access context', async () => {
    await expect(runCtx(() => markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP)))
      .rejects.toThrow(/must run with NO ambient DB access context/);
  });
});

// ---------------------------------------------------------------------------
// Phase D2 — the pull side of the payment PUSH
//
// Every suite below exists to prove ONE property mechanically: QuickBooks is
// never the source of truth for a payment Breeze created. Concretely, no
// Breeze-origin branch may write `invoice_payments` — asserted through
// `moneyWrites()` rather than by reading the fake's state, so a write that
// happened to be a no-op still fails.
// ---------------------------------------------------------------------------

const BREEZE_PAY = '0f8d1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
const REMOTE_MAPPING_ID = `${QBO_PAYMENT_ID}/${QBO_INVOICE_ID}`;

/** Every statement this run issued AGAINST the money table that was not a read. */
const moneyWrites = (): Stmt[] => stmts.filter((s) => s.table === 'invoice_payments' && s.kind !== 'select');

/** The Breeze payment row a push created, sitting on the locked invoice. */
function breezePaymentRow(overrides: Partial<PaymentRow> = {}): PaymentRow {
  return paymentRow({ id: BREEZE_PAY, amount: '150.00', note: null, recordedBy: 'user-1', ...overrides });
}

/** Breeze-origin, no remote id yet, a push still owed: the create response was lost. */
function pendingPushMapping(overrides: Partial<MappingRow> = {}): MappingRow {
  return paymentMappingRow({
    breezeEntityId: BREEZE_PAY, remoteEntityId: null, remoteSyncToken: null,
    breezeOrigin: true, pendingOp: 'push', syncStatus: 'pending', claimedAt: null, ...overrides,
  });
}

/** Breeze-origin and already stamped by phase 2. */
function breezeOriginMapping(overrides: Partial<MappingRow> = {}): MappingRow {
  return paymentMappingRow({
    breezeEntityId: BREEZE_PAY, remoteEntityId: REMOTE_MAPPING_ID, remoteSyncToken: '0',
    breezeOrigin: true, pendingOp: null, syncStatus: 'synced', ...overrides,
  });
}

/** A CDC line carrying Breeze's own PrivateNote marker. */
const markedLine = (overrides: Partial<ChangeSetPaymentLine> = {}): ChangeSetPaymentLine =>
  ({ ...LINE, breezePaymentId: BREEZE_PAY, ...overrides });

describe('adoption of a Breeze-created Payment (spec decision 3)', () => {
  it('fills in the remote id and token on a pending push mapping whose create response was lost', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('adopted');
    expect(r.invoicePaymentId).toBe(BREEZE_PAY);
    expect(currentMappings[1]).toMatchObject({
      remoteEntityId: REMOTE_MAPPING_ID,
      remoteSyncToken: '0',
      linkStatus: 'confirmed',
      syncStatus: 'synced',
      // Both cleared, or the sweep re-enqueues the create forever and, past
      // QuickBooks' 24h requestid window, duplicates the Payment.
      pendingOp: null,
      claimedAt: null,
      lastError: null,
    });
    // Adoption CLAIMS the row the push already wrote: no second payment row,
    // and no rewrite of the first.
    expect(currentPayments).toHaveLength(1);
    expect(moneyWrites()).toEqual([]);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.adopted',
      resourceId: INVOICE_ID,
      details: expect.objectContaining({ invoicePaymentId: BREEZE_PAY, amount: '150.00', currency: 'USD' }),
    }));
  });

  it('adopts UNDER the invoice lock, and guards the UPDATE on remote_entity_id IS NULL', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];

    await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    const lockAt = indexOfStmt((s) => s.kind === 'select' && s.table === 'invoices' && s.forUpdate === true);
    const adoptAt = indexOfStmt((s) => s.kind === 'update' && s.table === 'accounting_entity_mappings');
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(adoptAt).toBeGreaterThan(lockAt);

    // A push phase 2 that landed a microsecond ago must WIN, not be overwritten.
    const adopt = stmts[adoptAt]!;
    expect(compiledSql(adopt.where)).toMatch(/"remote_entity_id" is null/);
    expect(boundTo(adopt.where, PARTNER)).toBe(true);
    expect(boundTo(adopt.where, 'map-payment-1')).toBe(true);
  });

  it('reports skipped_breeze_origin when the adoption CAS matches no row (phase 2 won the race)', async () => {
    currentPayments = [breezePaymentRow()];
    // `remoteEntityId` is re-read as non-null by the guarded UPDATE's own
    // WHERE, which is what the fake models: the row no longer qualifies.
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];
    const original = updateMock.getMockImplementation()!;
    updateMock.mockImplementation((table: unknown) => {
      // Simulate the concurrent phase 2 committing between the read and the CAS.
      if (table === accountingEntityMappings) currentMappings[1]!.remoteEntityId = REMOTE_MAPPING_ID;
      return original(table);
    });

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('skipped_breeze_origin');
  });

  it('refuses to adopt when the amounts disagree — the push job owns that outcome', async () => {
    currentPayments = [breezePaymentRow({ amount: '40.00' })];
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('skipped_breeze_origin');
    expect(currentMappings[1]!.remoteEntityId).toBeNull();
    expect(moneyWrites()).toEqual([]);
  });

  it('refuses to adopt when the marker names a payment on a DIFFERENT invoice', async () => {
    // A split QuickBooks Payment carries the SAME PrivateNote on every line, so
    // the marker alone never authorises a claim.
    currentInvoices = [invoiceRow(), invoiceRow({ id: 'invoice-other' })];
    currentPayments = [breezePaymentRow({ invoiceId: 'invoice-other' })];
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];

    await expect(applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP))
      .resolves.toMatchObject({ outcome: 'skipped_breeze_origin' });
    expect(currentMappings[1]!.remoteEntityId).toBeNull();
  });

  it('refuses to adopt a marker naming a payment Breeze does not own — no row is inserted', async () => {
    currentMappings = [invoiceMappingRow()];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('skipped_breeze_origin');
    expect(currentPayments).toHaveLength(0);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('refuses to adopt a QuickBooks-ORIGIN mapping even when the note carries a marker', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), pendingPushMapping({ breezeOrigin: false })];

    await expect(applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP))
      .resolves.toMatchObject({ outcome: 'skipped_breeze_origin' });
  });

  it('refuses to adopt a mapping that owes nothing — nothing authorises the claim', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), pendingPushMapping({ pendingOp: null, syncStatus: 'error' })];

    await expect(applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP))
      .resolves.toMatchObject({ outcome: 'skipped_breeze_origin' });
  });

  it('adopts a mapping that already owes a DELETE without cancelling the delete', async () => {
    // A void landed while the create was in flight: `requestPaymentDelete`
    // destroyed the invoice_payments row and flipped `pending_op` to 'delete'.
    // The delete worker parks on `awaiting_remote_ref` until the remote id
    // lands, so the adoption must stamp it and KEEP the delete owed.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), pendingPushMapping({
      pendingOp: 'delete', claimedAt: new Date('2026-09-02T19:00:00.000Z'),
    })];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('adopted');
    expect(currentMappings[1]).toMatchObject({
      remoteEntityId: REMOTE_MAPPING_ID,
      remoteSyncToken: '0',
      linkStatus: 'confirmed',
      // Still owed, and the lease released so the delete worker can claim it.
      pendingOp: 'delete',
      syncStatus: 'pending',
      claimedAt: null,
    });
    expect(moneyWrites()).toEqual([]);
  });

  it('refuses to adopt a push-pending mapping whose payment row has vanished', async () => {
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];

    await expect(applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP))
      .resolves.toMatchObject({ outcome: 'skipped_breeze_origin' });
  });

  it('does NOT report an edit for a split-Payment line on a row that is only awaiting its delete', async () => {
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      remoteEntityId: `${QBO_PAYMENT_ID}/999`, pendingOp: 'delete', syncStatus: 'pending',
    })];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('skipped_breeze_origin');
    expect(currentMappings[1]).toMatchObject({ syncStatus: 'pending', lastError: null, pendingOp: 'delete' });
  });

  it('reports a divergence when QuickBooks MOVED a Breeze payment to another invoice', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({ remoteEntityId: `${QBO_PAYMENT_ID}/999` })];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('breeze_origin_diverged');
    expect(currentMappings[1]).toMatchObject({
      syncStatus: 'error',
      lastError: 'Edited in QuickBooks; Breeze remains the source of truth for this payment',
      // The link SURVIVES the divergence so a human can compare the two records.
      remoteEntityId: `${QBO_PAYMENT_ID}/999`,
    });
    expect(moneyWrites()).toEqual([]);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.diverged',
      details: expect.objectContaining({ reason: 'allocation_moved' }),
    }));
  });
});

describe('the echo of a Breeze-origin payment (spec decision 5)', () => {
  it('replays an identical token without touching the money row', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const r = await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: '0' }, runCtx, REALM_FP);

    expect(r.outcome).toBe('replayed');
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(moneyWrites()).toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('stores a NEWER token and stays clean when the amount is unchanged', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const r = await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: '3' }, runCtx, REALM_FP);

    expect(r.outcome).toBe('replayed');
    // Stored anyway so a later corrective delete has the right SyncToken.
    expect(currentMappings[1]).toMatchObject({ remoteSyncToken: '3', syncStatus: 'synced', lastError: null });
    expect(currentPayments[0]!.amount).toBe('150.00');
    expect(moneyWrites()).toEqual([]);
    expect(recomputeMock).not.toHaveBeenCalled();
  });

  it('records a divergence — and STILL stores the token — when QuickBooks changed the amount', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const r = await applyAccountingPayment(
      conn(), { ...LINE, remotePaymentVersion: '3', amountMinor: 4000 }, runCtx, REALM_FP,
    );

    expect(r.outcome).toBe('breeze_origin_diverged');
    expect(currentMappings[1]).toMatchObject({
      remoteSyncToken: '3',
      syncStatus: 'error',
      lastError: 'Edited in QuickBooks; Breeze remains the source of truth for this payment',
    });
    // Breeze is the system of record: the money row is NOT rewritten.
    expect(currentPayments[0]!.amount).toBe('150.00');
    expect(moneyWrites()).toEqual([]);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.diverged',
      details: expect.objectContaining({ reason: 'amount_changed', remoteAmountMinor: 4000 }),
    }));
  });

  it('does NOT clobber a Stripe partial-refund instruction with "Edited in QuickBooks"', async () => {
    // stripeReversalState lowers `invoice_payments.amount` on a partial refund and
    // stamps the row with the "record the refund in QuickBooks" instruction —
    // deliberately leaving the QuickBooks Payment at its full amount. Any later
    // re-save of that Payment (a memo edit, a deposit) therefore arrives here
    // with amount != amount, and overwriting the instruction with the generic
    // divergence text loses the only place the operator was told what to enter,
    // plus writes a false `amount_changed` audit for an edit nobody made.
    currentPayments = [breezePaymentRow({ amount: '83.00' })]; // 150.00 less a 67.00 refund
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      syncStatus: 'error',
      lastError: partialRefundDivergenceMessage('67.00', 'QuickBooks'),
    })];

    const r = await applyAccountingPayment(
      conn(), { ...LINE, remotePaymentVersion: '3', amountMinor: 15000 }, runCtx, REALM_FP,
    );

    expect(r.outcome).toBe('skipped_breeze_origin');
    expect(currentMappings[1]).toMatchObject({
      remoteSyncToken: '3', // the token is still stored — a later delete needs it
      syncStatus: 'error',
      lastError: partialRefundDivergenceMessage('67.00', 'QuickBooks'),
    });
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('does NOT diverge a delete-pending row whose money row is already gone', async () => {
    // The void or full refund that flipped `pending_op` to 'delete' destroyed
    // the `invoice_payments` row in the SAME transaction, so there is nothing
    // left to compare the QuickBooks amount against. Treating "no money row" as
    // "the amount changed" stamped the mapping `error` with "Edited in
    // QuickBooks" and wrote an `amount_changed` audit for an edit nobody made —
    // on a row that is merely waiting for its delete to land. The sibling paths
    // (`adoptBreezeOriginPayment`, `breezeOriginRemoval`) already short-circuit
    // on exactly this shape.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: 'delete', syncStatus: 'pending', claimedAt: new Date('2026-09-02T19:00:00.000Z'),
    })];

    const r = await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: '3' }, runCtx, REALM_FP);

    expect(r.outcome).toBe('skipped_breeze_origin');
    expect(currentMappings[1]).toMatchObject({
      pendingOp: 'delete', // still owed
      claimedAt: new Date('2026-09-02T19:00:00.000Z'), // a live lease is untouched
      // The token IS stored: the corrective delete needs the CURRENT SyncToken
      // or it fails with a stale-object fault forever.
      remoteSyncToken: '3',
      syncStatus: 'pending', // NOT flipped to error
    });
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('does not diverge a Breeze-origin row whose money row vanished with nothing owed either', async () => {
    // Same reasoning, without a pending delete: a missing money row is never
    // evidence of a QuickBooks edit.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const r = await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: '3' }, runCtx, REALM_FP);

    expect(r.outcome).toBe('skipped_breeze_origin');
    expect(currentMappings[1]).toMatchObject({ remoteSyncToken: '3', syncStatus: 'synced' });
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('never routes a Breeze-origin echo through the QuickBooks-origin update path', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    await applyAccountingPayment(conn(), { ...LINE, remotePaymentVersion: '3', paymentRefNum: 'CHANGED' }, runCtx, REALM_FP);

    expect(currentPayments[0]).toMatchObject({ reference: '10441', method: 'check', receivedAt: '2026-09-02' });
  });
});

describe('pull disabled (spec decision 6, #4543)', () => {
  it('suppresses a NEW QuickBooks-origin import and says so, without logging per item', async () => {
    currentMappings = [invoiceMappingRow()];
    // A window against a pull-off connection is ALL skips, every 15 minutes.
    // The reason reaches the operator as the run line's `skippedPullDisabled=<n>`
    // (#4543), never as one console line per payment.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const r = await applyAccountingPayment(conn({ pullPayments: false }), LINE, runCtx, REALM_FP);

      expect(r.outcome).toBe('skipped_pull_disabled');
      expect(r.invoiceId).toBe(INVOICE_ID);
      expect(currentPayments).toHaveLength(0);
      expect(insertMock).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });

  it('suppresses a MALFORMED QuickBooks-origin line instead of throwing and holding the cursor', async () => {
    // A line with no TxnDate normally throws so the window replays. With pull
    // off there is nothing to replay FOR: the import is discarded either way,
    // and throwing would pin the CDC cursor forever on a connection that is not
    // importing.
    currentMappings = [invoiceMappingRow()];

    await expect(applyAccountingPayment(
      conn({ pullPayments: false }), { ...LINE, txnDate: '  ' }, runCtx, REALM_FP,
    )).resolves.toMatchObject({ outcome: 'skipped_pull_disabled' });
  });

  it('still THROWS on a malformed line when pull is ON', async () => {
    currentMappings = [invoiceMappingRow()];

    await expect(applyAccountingPayment(conn(), { ...LINE, txnDate: '  ' }, runCtx, REALM_FP))
      .rejects.toThrow(/no transaction date/);
  });

  it('still ADOPTS a Breeze-created Payment with pull off — push and pull are separate switches', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), pendingPushMapping()];

    await expect(applyAccountingPayment(conn({ pullPayments: false }), markedLine(), runCtx, REALM_FP))
      .resolves.toMatchObject({ outcome: 'adopted' });
  });

  it('still REPLAYS a Breeze-origin echo with pull off', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    await expect(applyAccountingPayment(conn({ pullPayments: false }), LINE, runCtx, REALM_FP))
      .resolves.toMatchObject({ outcome: 'replayed' });
  });

  it('SKIPS a QuickBooks-origin EDIT with pull off — it must not rewrite the Breeze ledger', async () => {
    // The reconcile gate widened to pull-OR-push (spec decision 6), so the CDC
    // pass now runs for a pull-off/push-on connection. Only Breeze-origin work
    // (adoption, divergence, removed-remotely) is its business there: a
    // QuickBooks-origin EDIT rewriting `invoice_payments` is precisely the
    // import the operator switched off.
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow({ remoteSyncToken: '0' })];

    await expect(applyAccountingPayment(
      conn({ pullPayments: false }), { ...LINE, remotePaymentVersion: '9', amountMinor: 9900 }, runCtx, REALM_FP,
    )).resolves.toMatchObject({ outcome: 'skipped_pull_disabled' });
    // The money row and the stored token are both untouched.
    expect(currentPayments[0]).toMatchObject({ amount: paymentRow().amount });
    expect(currentMappings[1]).toMatchObject({ remoteSyncToken: '0' });
  });

  it('SKIPS a QuickBooks-origin DELETE with pull off — the Breeze payment row survives', async () => {
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow()];

    const results = await reverseAccountingPayment(
      conn({ pullPayments: false }), QBO_PAYMENT_ID, runCtx, REALM_FP,
    );

    expect(results.map((r) => r.outcome)).toEqual(['skipped_pull_disabled']);
    expect(currentPayments).toHaveLength(1);
    expect(currentMappings).toHaveLength(2);
  });

  it('still processes a Breeze-origin removal with pull off — that is push-side business', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const results = await reverseAccountingPayment(
      conn({ pullPayments: false }), QBO_PAYMENT_ID, runCtx, REALM_FP,
    );

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_removed_remotely']);
  });
});

describe('a Breeze-origin Payment deleted in QuickBooks (spec decision 5)', () => {
  it('types the terminal state as removed_remotely, which is what makes it re-ownable', async () => {
    // Shape-identical to an `orphaned` row (Breeze-origin, no remote id, nothing
    // owed) and the exact opposite in meaning. `last_error` is display text and
    // every other failure path rewrites it, so the fan-out reads the typed
    // column instead (review wave 4, finding A).
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(currentMappings[1]).toMatchObject({
      terminalReason: 'removed_remotely', remoteEntityId: null, pendingOp: null,
    });
  });

  it('ADOPTS an orphaned row by its marker and clears the terminal state', async () => {
    // The orphan retirement is not a dead end: the CDC echo can still arrive
    // carrying Breeze's PrivateNote marker, and adopting it is what finally
    // names the Payment. Guarded like any other adoption on the money row
    // matching, so a QuickBooks "Copy" cannot claim an unrelated payment.
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), pendingPushMapping({
      pendingOp: null, terminalReason: 'orphaned', syncStatus: 'error',
    })];

    const r = await applyAccountingPayment(conn(), markedLine(), runCtx, REALM_FP);

    expect(r.outcome).toBe('adopted');
    expect(currentMappings[1]).toMatchObject({
      terminalReason: null, // live again — the CHECK's other half is pendingOp null
      remoteEntityId: REMOTE_MAPPING_ID,
      syncStatus: 'synced',
    });
  });

  it('KEEPS the Breeze payment row, clears the remote id and marks the mapping', async () => {
    // The money moved (a Stripe charge, a cheque). Deleting the Breeze row
    // because somebody removed the QuickBooks mirror would destroy the record
    // of a real payment.
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_removed_remotely']);
    expect(results[0]!.invoicePaymentId).toBe(BREEZE_PAY);
    expect(currentPayments).toHaveLength(1);
    expect(currentMappings[1]).toMatchObject({
      syncStatus: 'error',
      lastError: 'Deleted in QuickBooks',
      // Cleared so a later push can recreate the Payment.
      remoteEntityId: null,
      remoteSyncToken: null,
    });
    expect(moneyWrites()).toEqual([]);
    expect(recomputeMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('DROPS the mapping when the remote deletion satisfies an owed delete', async () => {
    // Breeze already wanted this Payment gone; QuickBooks got there first. The
    // owed delete is now satisfied, so the outbox row must go — leaving it with
    // a nulled remote id would park the delete worker on `awaiting_remote_ref`
    // for the whole grace window and then raise a false "orphaned Payment"
    // alarm for a Payment that demonstrably no longer exists.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: 'delete', syncStatus: 'pending', claimedAt: null,
    })];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_removed_remotely']);
    expect(currentMappings.map((m) => m.id)).toEqual(['map-invoice-1']);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.removed_remotely',
      orgId: ORG,
      resourceType: 'invoice',
      resourceId: INVOICE_ID,
      details: expect.objectContaining({ deleteSatisfied: true, invoicePaymentId: BREEZE_PAY }),
    }));
  });

  it('audits the nothing-owed removal as deleteSatisfied:false and keeps the row', async () => {
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({ pendingOp: null })];

    await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(currentMappings).toHaveLength(2);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.removed_remotely',
      details: expect.objectContaining({ deleteSatisfied: false }),
    }));
  });

  it('DROPS a nothing-owed mapping whose Breeze payment is already gone (refused reconciled delete, Xero W05 refinement 16)', async () => {
    // The Breeze void deleted the payment, the provider refused the delete as
    // reconciled, and the refusal stamp cleared `pending_op` while KEEPING the
    // remote id: the bookkeeper was handed the delete. Their deletion is what
    // satisfies the void, so the mapping must go — marking it re-ownable would
    // strand it forever, because the fan-out iterates `invoice_payments` and
    // that row no longer exists.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: null, syncStatus: 'error', claimedAt: null,
    })];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_removed_remotely']);
    expect(currentMappings.map((m) => m.id)).toEqual(['map-invoice-1']);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.removed_remotely',
      details: expect.objectContaining({ deleteSatisfied: true, invoicePaymentId: BREEZE_PAY }),
    }));
  });

  it('QuickBooks: DROPS a synced mapping whose void never flipped it to delete (org-scoped void, post-commit flip failed)', async () => {
    // The QuickBooks-reachable shape: an org-scoped `voidPayment` deletes the
    // payment row, but its post-commit system-context `requestPaymentDelete`
    // (invoiceService.voidPayment, `else if (orgScoped)`) throws and is only
    // logged — so the SYNCED mapping keeps `pending_op` NULL and its remote id.
    // When QuickBooks later reports the Payment deleted, Breeze's void is
    // satisfied: the mapping is removed and audited `deleteSatisfied: true`
    // (before Xero W05 it was marked re-ownable, which nothing could re-own).
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: null, syncStatus: 'synced', lastError: null, claimedAt: null,
    })];

    const results = await reverseAccountingPayment(conn({ provider: 'quickbooks' }), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_removed_remotely']);
    expect(currentMappings.map((m) => m.id)).toEqual(['map-invoice-1']);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.removed_remotely',
      details: expect.objectContaining({ deleteSatisfied: true, invoicePaymentId: BREEZE_PAY }),
    }));
  });

  it('SKIPS a nothing-owed mapping whose Breeze payment is gone while a live lease holds it', async () => {
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: null, syncStatus: 'error', claimedAt: new Date(),
    })];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['skipped_breeze_origin']);
    expect(currentMappings).toHaveLength(2);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('treats a push-pending row with a remote id like nothing-owed — it must not vanish', async () => {
    // Unreachable in practice (the stamp clears `pending_op`), but an
    // unexpected row must still land in a recorded, operator-visible state
    // rather than being dropped as if a delete had been satisfied.
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({ pendingOp: 'push' })];

    await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(currentMappings).toHaveLength(2);
    expect(currentMappings[1]).toMatchObject({
      syncStatus: 'error', lastError: 'Deleted in QuickBooks', remoteEntityId: null, pendingOp: 'push',
    });
  });

  it('audits against the mapping row when the invoice cannot be resolved', async () => {
    // An erased org: the mapping outlived its invoice, and an audit event with
    // resourceType 'invoice' pointing at nothing would be a lie.
    currentInvoices = [];
    currentPayments = [breezePaymentRow()];
    currentMappings = [breezeOriginMapping()];

    await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: null,
      resourceType: 'accounting_entity_mapping',
      resourceId: 'map-payment-1',
    }));
  });

  it('does NOT drop the row when a live lease says a delete worker is mid-flight', async () => {
    // Pulling the row out from under a job that is mid-flight would make its
    // own write fail. Let it finish its own path.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: 'delete', syncStatus: 'pending', claimedAt: new Date(),
    })];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['skipped_breeze_origin']);
    expect(currentMappings).toHaveLength(2);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('DOES drop the row once the lease has expired', async () => {
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: 'delete',
      syncStatus: 'pending',
      claimedAt: new Date(Date.now() - PAYMENT_CLAIM_LEASE_MS - 60_000),
    })];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_removed_remotely']);
    expect(currentMappings.map((m) => m.id)).toEqual(['map-invoice-1']);
  });
});

describe('a Breeze-origin Payment REALLOCATED in QuickBooks (the payment still exists)', () => {
  it('marks the mapping diverged and KEEPS the remote ref a later delete needs', async () => {
    // `reverseStaleAllocations` fires for a Payment that is ALIVE and merely
    // stopped settling this invoice. Nulling its remote id — the `deleted` path's
    // behaviour — would leave a later Breeze void unable to name the Payment.
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['999'], runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_diverged']);
    expect(currentPayments).toHaveLength(1);
    expect(currentMappings[1]).toMatchObject({
      syncStatus: 'error',
      lastError: 'Edited in QuickBooks; Breeze remains the source of truth for this payment',
      remoteEntityId: REMOTE_MAPPING_ID,
      remoteSyncToken: '0',
    });
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'accounting.payment.diverged',
      details: expect.objectContaining({ reason: 'allocation_moved' }),
    }));
  });

  it('writes NOTHING when the row already owes a delete — the delete removes the whole Payment', async () => {
    // The Payment is alive and the delete job is about to remove it outright,
    // which settles every allocation. Dropping the row here would abandon that
    // delete against a live Payment and claim `deleteSatisfied` falsely.
    currentPayments = [];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping({
      pendingOp: 'delete', syncStatus: 'pending', remoteSyncToken: '4',
    })];

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['999'], runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['skipped_breeze_origin']);
    expect(currentMappings).toHaveLength(2);
    expect(currentMappings[1]).toMatchObject({
      pendingOp: 'delete', syncStatus: 'pending',
      remoteEntityId: REMOTE_MAPPING_ID, remoteSyncToken: '4', lastError: null,
    });
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('keeps a Breeze-origin row INTACT when QuickBooks merely VOIDED the Payment (empty line set)', async () => {
    // The C1 twin of the delete case: a QBO void arrives as an empty current
    // line set, not as a deletion. The Payment is still there, so the remote id
    // and token SURVIVE — clearing them would let the invoice fan-out re-own the
    // row and push a SECOND QuickBooks Payment for money that moved once.
    currentPayments = [breezePaymentRow()];
    currentMappings = [invoiceMappingRow(), breezeOriginMapping()];

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, [], runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['breeze_origin_diverged']);
    expect(currentPayments).toHaveLength(1);
    expect(currentMappings[1]).toMatchObject({
      syncStatus: 'error',
      remoteEntityId: REMOTE_MAPPING_ID,
      remoteSyncToken: '0',
      pendingOp: null,
    });
  });

  it('still reverses a QuickBooks-ORIGIN dropped allocation (Phase D behaviour, unchanged)', async () => {
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow()];

    const results = await reverseStaleAllocations(conn(), QBO_PAYMENT_ID, ['999'], runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['reversed']);
    expect(currentPayments).toHaveLength(0);
  });

  it('still DESTROYS a QuickBooks-origin payment row (Phase D behaviour, unchanged)', async () => {
    currentPayments = [paymentRow()];
    currentMappings = [invoiceMappingRow(), paymentMappingRow()];

    const results = await reverseAccountingPayment(conn(), QBO_PAYMENT_ID, runCtx, REALM_FP);

    expect(results.map((r) => r.outcome)).toEqual(['reversed']);
    expect(currentPayments).toHaveLength(0);
    expect(currentMappings).toHaveLength(1);
  });
});

describe('markInvoiceDeletedRemotely self-void guard (spec decision 11)', () => {
  it('reports invoice_void — NOT an error — when Breeze itself voided the invoice', async () => {
    // The QuickBooks void is Breeze's OWN echo: voidInvoiceInAccounting sent it.
    // Stamping "Deleted in QuickBooks" would put a scary error on the mapping
    // card for a void the operator performed in Breeze thirty seconds earlier.
    currentInvoices = [invoiceRow({ status: 'void' })];
    currentMappings = [invoiceMappingRow()];

    await expect(markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP)).resolves.toBe('invoice_void');

    expect(currentMappings[0]).toMatchObject({ syncStatus: 'synced', lastError: null });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('still marks an invoice QuickBooks deleted behind Breeze back', async () => {
    currentInvoices = [invoiceRow({ status: 'sent' })];
    currentMappings = [invoiceMappingRow()];

    await expect(markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP)).resolves.toBe('marked');

    expect(currentMappings[0]).toMatchObject({
      syncStatus: 'error', lastError: 'Deleted in QuickBooks', remoteEntityId: QBO_INVOICE_ID,
    });
  });

  it('marks the mapping when the invoice row itself is gone', async () => {
    // An erased org: there is no status to read, and the mapping is all that is
    // left. Reporting `invoice_void` here would hide a real remote deletion.
    currentInvoices = [];
    currentMappings = [invoiceMappingRow()];

    await expect(markInvoiceDeletedRemotely(conn(), QBO_INVOICE_ID, runCtx, REALM_FP)).resolves.toBe('marked');
  });
});

describe('Breeze-origin messages are provider-labelled (Xero W01)', () => {
  it('keeps the QuickBooks text byte-identical (deprecated aliases included) and labels other providers', () => {
    expect(breezeOriginDivergedMessage('QuickBooks'))
      .toBe('Edited in QuickBooks; Breeze remains the source of truth for this payment');
    expect(breezeOriginRemovedMessage('QuickBooks')).toBe('Deleted in QuickBooks');
    expect(BREEZE_ORIGIN_DIVERGED_MESSAGE).toBe(breezeOriginDivergedMessage('QuickBooks'));
    expect(BREEZE_ORIGIN_REMOVED_MESSAGE).toBe('Deleted in QuickBooks');
    expect(breezeOriginDivergedMessage('Xero')).toBe('Edited in Xero; Breeze remains the source of truth for this payment');
    expect(breezeOriginRemovedMessage('Xero')).toBe('Deleted in Xero');
  });
});

it('imports an unreserved overpayment instead of poisoning reconciliation', async () => {
  collectionAvailable.mockRejectedValueOnce(new InvoiceServiceError('Payment exceeds balance', 400, 'OVERPAYMENT'));
  await expect(applyAccountingPayment(conn(), LINE, runCtx, REALM_FP)).resolves.toMatchObject({ outcome: 'applied' });
  expect(currentPayments).toHaveLength(1);
});
