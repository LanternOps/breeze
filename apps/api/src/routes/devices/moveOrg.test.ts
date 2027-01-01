import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const {
  authMiddlewareMock,
  requireScopeMock,
  requirePermissionMock,
  requireMfaMock,
  siteDenied,
  guardMock,
  pamGuardMock,
  captureExceptionMock,
  schedulePeripheralPolicyDeviceMock,
  propagateCancelledMock,
  invalidateDevicePolicyCachesMock,
  requestDeviceGroupReevaluationAfterCommitMock,
} = vi.hoisted(() => ({
  requestDeviceGroupReevaluationAfterCommitMock: vi.fn(),
  invalidateDevicePolicyCachesMock: vi.fn(async () => undefined),
  guardMock: vi.fn(),
  pamGuardMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  propagateCancelledMock: vi.fn(),
  schedulePeripheralPolicyDeviceMock: vi.fn().mockResolvedValue('job-id'),
  authMiddlewareMock: vi.fn(),
  requireScopeMock: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermissionMock: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfaMock: vi.fn(() => async (_c: any, next: any) => next()),
  siteDenied: Symbol('SITE_ACCESS_DENIED'),
}));

// #8973 W4: moved tickets re-resolve their business calendar; the real read
// runs in businessCalendarDeviceMove.integration.test.ts. The tx stub here
// does not model that select, so the helper is a no-op in this suite.
// Group admissions (#13824) are deleted and audited against real Postgres in
// deviceGroupAdmissionsLifecycle.integration.test.ts; stubbed here.
vi.mock('../../services/deviceGroupAdmissionEnd', () => ({
  deleteDeviceAdmissions: vi.fn(async () => []),
  deleteDeviceAdmissionsOutsideSite: vi.fn(async () => []),
  deleteGroupAdmissionsOutsideSite: vi.fn(async () => []),
  auditEndedAdmissions: vi.fn(),
}));

// The rows of software deployments are locked and ended against real Postgres
// in softwareDeploymentDeviceExit.integration.test.ts; only its place is pinned here.
const { endWaitingRowsMock } = vi.hoisted(() => ({ endWaitingRowsMock: vi.fn(async () => 0) }));
vi.mock('../../services/softwareDeploymentDeviceExit', () => ({ endWaitingRowsOfDevice: endWaitingRowsMock }));

vi.mock('../../services/businessCalendars/reresolve', () => ({
  reresolveMovedTicketCalendars: vi.fn(async () => 0),
  calendarPatchForOrgMove: vi.fn(async () => ({})),
}));
vi.mock('../../jobs/peripheralJobs', () => ({
  schedulePeripheralPolicyDevice: schedulePeripheralPolicyDeviceMock,
}));

vi.mock('../../jobs/deviceGroupJobs', () => ({
  requestDeviceGroupReevaluationAfterCommit: requestDeviceGroupReevaluationAfterCommitMock,
}));

vi.mock('../../services/devicePolicyCache', () => ({
  invalidateDevicePolicyCaches: invalidateDevicePolicyCachesMock,
}));

vi.mock('../../db', () => ({
  runAfterDbContextCommit: vi.fn((_label: string, fn: () => unknown) => { void fn(); }),
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    transaction: vi.fn(),
  },
}));

// Device move-org step-up: requireInteractiveSession is the REAL middleware
// (imported from the original module) so the machine-principal denial below
// tests production code, not a stub. The other gates stay stubbed as before.
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  return {
    authMiddleware: authMiddlewareMock,
    requireScope: requireScopeMock,
    requirePermission: requirePermissionMock,
    requireMfa: requireMfaMock,
    requireInteractiveSession: actual.requireInteractiveSession,
    isInteractiveUserSession: actual.isInteractiveUserSession,
  };
});

// ENABLE_2FA is a module constant (routes/auth/schemas.ts); the established
// way to flip it per test is a getter over hoisted state (precedent:
// routes/devices/commands.test.ts).
const { enable2faState } = vi.hoisted(() => ({ enable2faState: { value: true } }));
vi.mock('../auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/schemas')>();
  return {
    ...actual,
    get ENABLE_2FA() {
      return enable2faState.value;
    },
  };
});

// PARTIAL: moveOrgResourceDigest stays REAL so the binding assertion compares
// against the production canonicalisation, not a stub.
vi.mock('../../services/mfaStepUpGrant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/mfaStepUpGrant')>();
  return {
    ...actual,
    validateStepUpGrant: vi.fn(async () => true),
    consumeStepUpGrant: vi.fn(async () => true),
  };
});

// The actor FOR SHARE lock is unit-tested on its own
// (services/stepUpActorAssurance.test.ts) and proved against real Postgres in
// the integration suite; here it is a mock so its POSITION in the transaction
// can be asserted without teaching the tx recorder about the users table.
vi.mock('../../services/stepUpActorAssurance', () => ({
  lockActorAssurance: vi.fn(async () => true),
}));

vi.mock('../../services/authEpochs', () => ({
  getUserEpochs: vi.fn(async () => ({ authEpoch: 1, mfaEpoch: 1 })),
}));

vi.mock('./helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./helpers')>();
  return {
    ...actual,
    getDeviceWithOrgAndSiteCheck: vi.fn(),
    SITE_ACCESS_DENIED: siteDenied,
  };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/agentRouting', () => ({
  disconnect: vi.fn(async () => 'closed'),
}));

vi.mock('../../services/deviceLinkGroups', () => ({
  dissolveLinkGroupIfBelowMinimum: vi.fn(async () => false),
}));

vi.mock('../../services/sentry', () => ({
  captureException: captureExceptionMock,
}));

// #5128 — the org flip cancels the device's queued work and must terminalise
// the OWNING records (script_executions / deployment_results) in the SAME
// transaction. Mocked at the seam so the route's wiring is assertable.
vi.mock('../../services/commandCancelPropagation', () => ({
  propagateCancelledDeviceCommands: propagateCancelledMock,
}));

// Task 13 (#3776): the locked currency guard is unit-tested on its own
// (services/ticketMoveCurrencyGuard.test.ts); here it is a mock so the route's
// sequencing, 409 mapping, and permission gate can be asserted in isolation.
vi.mock('../../services/ticketMoveCurrencyGuard', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketMoveCurrencyGuard')>(
    '../../services/ticketMoveCurrencyGuard',
  );
  return { ...actual, assertTicketMoveCurrencyCompatible: guardMock };
});
// #8181: the block-drawn guard runs real Postgres in hourBlockOrgMove.integration.test.ts.
const { hourBlockGuardMock } = vi.hoisted(() => ({ hourBlockGuardMock: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/ticketMoveHourBlockGuard', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketMoveHourBlockGuard')>(
    '../../services/ticketMoveHourBlockGuard',
  );
  return { ...actual, assertNoHourBlockDrawnTime: hourBlockGuardMock };
});
// #4617: the pending-approval guard runs real Postgres in ticketApprovalRequests.integration.test.ts.
const { approvalGuardMock } = vi.hoisted(() => ({ approvalGuardMock: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/ticketMoveApprovalGuard', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketMoveApprovalGuard')>(
    '../../services/ticketMoveApprovalGuard',
  );
  return { ...actual, assertNoPendingApprovalRequest: approvalGuardMock };
});

const { scheduleTicketLinkRemovalNotesMock } = vi.hoisted(() => ({ scheduleTicketLinkRemovalNotesMock: vi.fn() }));
vi.mock('../../services/ticketLinkMoveNotes', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketLinkMoveNotes')>(
    '../../services/ticketLinkMoveNotes',
  );
  return { ...actual, scheduleTicketLinkRemovalNotes: scheduleTicketLinkRemovalNotesMock };
});

vi.mock('../../services/pamDeviceMoveGuard', async () => {
  const actual = await vi.importActual<typeof import('../../services/pamDeviceMoveGuard')>(
    '../../services/pamDeviceMoveGuard',
  );
  return { ...actual, assertPamDeviceOrgMoveAllowed: pamGuardMock };
});

vi.mock('../../extensions/tenancyRegistry', () => ({
  withExtensionDeviceCascade: (core: readonly string[]) => [...core],
  withExtensionDeviceOrgDenormalized: (core: readonly string[]) => [...core],
  withExtensionDeviceOrgMoveDelete: (core: readonly string[]) => ['demo_things', ...core],
}));

import { db } from '../../db';
import { auditLogs, deviceCommands, ticketComments, ticketOutbox, tickets } from '../../db/schema';
import { getDeviceWithOrgAndSiteCheck } from './helpers';
import { writeRouteAudit } from '../../services/auditEvents';
import { disconnect as disconnectAgent } from '../../services/agentRouting';
import { dissolveLinkGroupIfBelowMinimum } from '../../services/deviceLinkGroups';
import { propagateCancelledDeviceCommands } from '../../services/commandCancelPropagation';
import { moveOrgRoutes } from './moveOrg';
import { TicketMoveCurrencyBlockedError } from '../../services/ticketMoveCurrencyGuard';
import { TicketMoveHourBlockError } from '../../services/ticketMoveHourBlockGuard';
import { TicketMoveApprovalPendingError } from '../../services/ticketMoveApprovalGuard';
import { PamDeviceMoveActiveError, PamDeviceMoveBlockedError } from '../../services/pamDeviceMoveGuard';
import { consumeStepUpGrant, moveOrgResourceDigest, validateStepUpGrant } from '../../services/mfaStepUpGrant';
import { lockActorAssurance } from '../../services/stepUpActorAssurance';
import {
  ALERT_CHILD_ORG_REWRITE_TABLES,
  CUSTOM_ORG_REWRITE_TABLES,
  getDeviceOrgDenormalizedTables,
  DEVICE_ORG_FK_CASCADE_TABLES,
  getDeviceOrgMoveDeleteTables,
  DEVICE_SITE_DENORMALIZED_TABLES,
} from './core';

// Snapshot the gate registration BEFORE any `vi.clearAllMocks()` runs.
// requireScope/requirePermission/requireMfa run at module-import time as the
// route file builds its handler chain, so by the time the first test runs
// the calls are already on the mock. We capture them here so the assertions
// survive beforeEach's clearAllMocks.
const registeredScopeCalls: string[][] = (requireScopeMock.mock.calls as unknown as unknown[][]).map(
  (c) => c.flat().map((v) => String(v)),
);
const registeredPermResources: string[] = (requirePermissionMock.mock.calls as unknown as unknown[][]).map(
  (c) => c.map((v) => String(v)).join(':'),
);
const registeredMfaCallCount = requireMfaMock.mock.calls.length;

const SOURCE_ORG = '11111111-1111-4111-8111-111111111111';
const TARGET_ORG = '22222222-2222-4222-8222-222222222222';
const SOURCE_SITE = '33333333-3333-4333-8333-333333333333';
const TARGET_SITE = '44444444-4444-4444-8444-444444444444';
const DEVICE_ID = '55555555-5555-4555-8555-555555555555';
const GRANT_ID = '99999999-9999-4999-8999-999999999999';
const OTHER_PARTNER_TARGET_ORG = '66666666-6666-4666-8666-666666666666';

const SAMPLE_DEVICE = {
  id: DEVICE_ID,
  agentId: 'agent-abc-123',
  orgId: SOURCE_ORG,
  siteId: SOURCE_SITE,
  hostname: 'host-1',
  displayName: 'Host One',
  status: 'online' as const,
  customFields: null,
};

function setAuth(overrides: Partial<{
  scope: 'organization' | 'partner' | 'system';
  canAccessOrg: (id: string) => boolean;
  /** Resolved permission set requirePermission stores on the context (auth.ts). */
  permissions: { resource: string; action: string }[];
  principalKind: string;
  sid: string | undefined;
}> = {}) {
  authMiddlewareMock.mockImplementation((c: any, next: any) => {
    c.set('permissions', { permissions: overrides.permissions ?? [{ resource: '*', action: '*' }] });
    c.set('auth', {
      user: { id: 'user-1', email: 't@example.com' },
      scope: overrides.scope ?? 'partner',
      orgId: SOURCE_ORG,
      partnerId: 'partner-1',
      accessibleOrgIds: [SOURCE_ORG, TARGET_ORG],
      canAccessOrg: overrides.canAccessOrg ?? ((id: string) => id === SOURCE_ORG || id === TARGET_ORG),
      orgCondition: () => undefined,
      principal: { kind: overrides.principalKind ?? 'user_session' },
      token: { mfa: true, aep: 1, mep: 1, sid: 'sid' in overrides ? overrides.sid : 'sid-1' },
    });
    return next();
  });
}

// db.select() is used twice in the happy path:
//   1) to load source/target organizations (returns array of org rows)
//   2) to look up the target site (returns array with one site row)
// Each call to .from(...).where(...) returns a thenable resolving to an array.
// Org rows of the CURRENT test, shared with the in-transaction org SHARE
// barrier (#3778): readOrgStampingDefaultsMany locks both orgs ascending by id
// before anything else in the move transaction, and the currency guard now
// compares those locked values rather than the pre-transaction read.
let currentOrgRows: Array<{ id: string; partnerId: string; name?: string; currencyCode?: string; type?: string }> = [];
/** Org ids that exist in the PRE-transaction read but are gone by the time the
 *  in-transaction SHARE barrier locks them (#3778 finding 7): an org deleted
 *  between the two reads. readOrgStampingDefaultsMany omits such ids from its
 *  map by design, so the route must guard instead of `!`-asserting. */
let barrierMissingOrgIds = new Set<string>();

/**
 * Per-test override for what a `tx.execute()` resolves to, keyed on the
 * whitespace-collapsed statement text. `null` (the default) keeps the
 * harness's empty-array answer. Needed by #4867: the alert-child re-stamp
 * counts its `RETURNING` rows, so a test that asserts those counts has to
 * hand the route something to count.
 */
let executeResultFor: ((stmtText: string) => unknown[] | null) | null = null;
// The org the in-transaction device re-read reports (the concurrency guard in
// moveDeviceOrgInTransaction compares it with the device's pre-read org).
// Defaults to SOURCE_ORG; a test using different device ids sets it.
let deviceBarrierOrgId: string = SOURCE_ORG;

/**
 * What the in-transaction `SELECT id/type/payload FROM device_commands` (the
 * cancel-on-move read) resolves to. Empty by default so the existing
 * lock-order/audit tests are unaffected; the propagation tests set it.
 */
let pendingCommandRows: Array<{ id: string; type: string; payload: unknown }> = [];
/** What the cancel UPDATE changed; null: every row that was read. */
let changedCommandIds: Array<{ id: string }> | null = null;

/** #5573 W02 — rows the deliverable-pin precondition finds. Empty (unpinned)
 *  for every test but the one that asserts the 409. */
let pinnedOccurrenceRows: Array<{ id: string }> = [];

/** Collapse a captured statement to one line (multi-line `sql` templates keep
 *  their source newlines in the harness's raw text). */
const collapseStmt = (s: string) => s.replace(/\s+/g, ' ').trim();

function rigOrgAndSiteSelects(opts: {
  orgRows: Array<{ id: string; partnerId: string; name?: string; currencyCode?: string; type?: string }>;
  siteRow: { id: string } | null;
  assigneeRow?: { id: string; partnerId: string; status: string; email: string };
}) {
  currentOrgRows = opts.orgRows;
  let call = 0;
  vi.mocked(db.select).mockImplementation((cols?: any) => {
    if (cols?.email && opts.assigneeRow) {
      return { from: () => ({ where: () => ({ limit: async () => [opts.assigneeRow] }) }) } as never;
    }
    const idx = call++;
    if (idx === 0) {
      // organizations lookup uses `.from(organizations).where(...)` (no limit).
      // Orgs default to USD/USD so the currency guard short-circuits unless a
      // test sets them apart.
      const where = vi.fn().mockResolvedValue(
        opts.orgRows.map((r) => ({ name: `Org ${r.id.slice(0, 4)}`, currencyCode: 'USD', ...r })),
      );
      return { from: vi.fn().mockReturnValue({ where }) } as never;
    }
    // sites lookup uses `.from(sites).where(...).limit(1)`
    const limit = vi.fn().mockResolvedValue(opts.siteRow ? [opts.siteRow] : []);
    const where = vi.fn().mockReturnValue({ limit });
    return { from: vi.fn().mockReturnValue({ where }) } as never;
  });
}

/**
 * Flatten a Drizzle sql`` object into readable text. StringChunks carry a
 * string[] `value`, sql.identifier Names carry a string `value`, nested SQL
 * (subqueries) carries its own queryChunks, and raw bound params are pushed
 * as-is (same chunk shapes as documented in cascadeDelete.test.ts).
 */
function sqlToText(q: any): string {
  const chunks = q?.queryChunks ?? [];
  return chunks
    .map((ch: any) => {
      if (ch !== null && typeof ch === 'object') {
        if (Array.isArray(ch.queryChunks)) return sqlToText(ch);
        if (Array.isArray(ch.value)) return ch.value.join('');
        if ('value' in ch) return String(ch.value);
      }
      return String(ch);
    })
    .join('');
}

const BOUND_TICKET_ID = '77777777-7777-4777-8777-777777777777';

function rigTransactionSuccess(
  updatedRow: any = { ...SAMPLE_DEVICE, orgId: TARGET_ORG, siteId: TARGET_SITE },
  deviceUpdateError?: unknown,
  ticketRow?: { id: string; orgId: string; partnerId: string; deviceId: string; assignedTo: string | null },
) {
  // Every `where(...)` predicate handed to a tx.update chain, in call order:
  // [0] the devices flip, [1] the #5128 cancel-on-move sweep. Captured as the
  // Drizzle condition object so it can be COMPILED — the only way to prove the
  // self_uninstall exclusion is actually in the SQL.
  const updateWheres: unknown[] = [];
  const commandSelectWheres: unknown[] = [];
  const pinSelectWheres: unknown[] = [];
  let txHandle: unknown = null;
  // Each tx.execute() call captures the identifier name being UPDATEd (the
  // second chunk in our `UPDATE ${sql.identifier(table)} SET org_id = ...`
  // template — Drizzle exposes it as queryChunks[1].value) plus the full
  // flattened statement text for shape assertions.
  const updatedTables: string[] = [];
  const statements: string[] = [];
  const deviceUpdateSets: any[] = [];
  let barrierReads = 0;
  const ticketWrites: Array<{ table: unknown; values: any }> = [];

  vi.mocked(db.transaction).mockImplementation(async (cb: any) => {
    const tx = {
      update: vi.fn().mockImplementation((table: unknown) => {
        if (table === tickets && ticketRow) {
          return { set: (values: any) => ({ where: () => ({ returning: async () => {
            statements.push('CLEAR ticket assignee');
            ticketWrites.push({ table, values });
            return [{ ...ticketRow, ...values }];
          } }) }) };
        }
        statements.push('UPDATE devices');
        return {
        set: vi.fn().mockImplementation((vals: any) => {
          deviceUpdateSets.push(vals);
          return {
            where: vi.fn().mockImplementation((cond: any) => {
              updateWheres.push(cond);
              return {
                returning: vi.fn().mockImplementation(() => table === deviceCommands
                  ? Promise.resolve(changedCommandIds ?? pendingCommandRows.map(({ id }) => ({ id })))
                  : deviceUpdateError
                  ? Promise.reject(deviceUpdateError)
                  : Promise.resolve([updatedRow])),
              };
            }),
          };
        }),
        };
      }),
      insert: vi.fn((table: unknown) => ({ values: async (values: any) => {
        ticketWrites.push({ table, values });
      } })),
      execute: vi.fn().mockImplementation(async (sqlVal: any) => {
        const tableChunk = sqlVal?.queryChunks?.[1];
        if (tableChunk && typeof tableChunk.value === 'string') {
          updatedTables.push(tableChunk.value);
        }
        const text = sqlToText(sqlVal);
        statements.push(text);
        return executeResultFor?.(collapseStmt(text)) ?? [];
      }),
      // #3776 — the ticket-id lookup feeding the currency guard
      // (`tx.select({id}).from(tickets).where(deviceId = …)`). Records the
      // position so lock-order assertions can place it against the UPDATEs.
      select: vi.fn().mockImplementation((cols?: Record<string, unknown>) => {
        // Caller verification (#6354) — the locked device read that precedes
        // the workstation-grant revocation hook and the org flip.
        if (cols && 'orgId' in cols) {
          return { from: () => ({ where: () => ({ limit: () => ({ for: async (mode: string) => {
            statements.push(`SELECT devices FOR ${mode}`);
            return [{ orgId: deviceBarrierOrgId }];
          } }) }) }) };
        }
        if (!cols && ticketRow) {
          return { from: () => ({ where: () => ({ limit: async () => [ticketRow] }) }) };
        }
        // #5128 — the org flip now also reads the device's PENDING commands
        // (id/type/payload) so their owning script_executions /
        // deployment_results rows can be cancelled in the same transaction.
        // This recorder is otherwise table-blind, so without this branch that
        // read would be mis-recorded as the ticket-currency lookup and shift
        // every lock-order assertion below.
        if (cols && 'payload' in cols) {
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockImplementation((cond: any) => {
                commandSelectWheres.push(cond);
                statements.push(`SELECT device_commands.pending (after ${updatedTables.length} updates)`);
                return Promise.resolve(pendingCommandRows);
              }),
            }),
          };
        }
        return {
        from: vi.fn().mockReturnValue({
          // #5573 W02 — the deliverable-pin precondition
          // (assertDeviceTicketsNotPinnedToDeliverable) is the only read here
          // that joins; answer it from its own queue, default unpinned.
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((cond: unknown) => {
              pinSelectWheres.push(cond);
              return {
                limit: vi.fn(() => {
                  statements.push(`SELECT deliverable pin (after ${updatedTables.length} updates)`);
                  return Promise.resolve(pinnedOccurrenceRows);
                }),
              };
            }),
          }),
          where: vi.fn().mockImplementation(() => ({
            // Awaited directly => the ticket-id lookup feeding the currency guard.
            then: (res: any, rej: any) => {
              statements.push(`SELECT tickets.id (after ${updatedTables.length} updates)`);
              return Promise.resolve([{ id: BOUND_TICKET_ID }]).then(res, rej);
            },
            // `.limit(1).for('share')` => the org SHARE barrier (#3778), served
            // in ascending-id order from this test's org rows.
            limit: vi.fn(() => ({
              for: vi.fn((mode: string) => {
                statements.push(`SELECT organizations FOR ${mode} (after ${updatedTables.length} updates)`);
                const ordered = [...currentOrgRows].sort((a, b) => a.id.localeCompare(b.id));
                const row = ordered[barrierReads++];
                if (!row || barrierMissingOrgIds.has(row.id)) return Promise.resolve([]);
                return Promise.resolve([{ currencyCode: row.currencyCode ?? 'USD' }]);
              }),
            })),
          })),
        }),
        };
      }),
    };
    txHandle = tx;
    await cb(tx);
    return updatedRow;
  });
  return {
    updatedTables,
    statements,
    deviceUpdateSets,
    updateWheres,
    commandSelectWheres,
    ticketWrites,
    pinSelectWheres,
    tx: () => txHandle,
  };
}

describe('POST /devices/:id/move-org', () => {
  let app: Hono;

  beforeEach(() => {
    enable2faState.value = true;
    vi.clearAllMocks();
    requestDeviceGroupReevaluationAfterCommitMock.mockReset();
    barrierMissingOrgIds = new Set<string>();
    executeResultFor = null;
    deviceBarrierOrgId = SOURCE_ORG;
    pendingCommandRows = [];
    changedCommandIds = null;
    pinnedOccurrenceRows = [];
    guardMock.mockReset();
    guardMock.mockResolvedValue(null);
    pamGuardMock.mockReset();
    pamGuardMock.mockResolvedValue(undefined);
    setAuth();
    vi.mocked(validateStepUpGrant).mockResolvedValue(true);
    vi.mocked(consumeStepUpGrant).mockResolvedValue(true);
    vi.mocked(lockActorAssurance).mockResolvedValue(true);
    app = new Hono();
    app.route('/devices', moveOrgRoutes);
  });

  describe('network isolation lifecycle refusal', () => {
    const move = () => app.request(`/devices/${DEVICE_ID}/move-org`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
    });
    function rigMove() {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: [
        { id: SOURCE_ORG, partnerId: 'partner-1' },
        { id: TARGET_ORG, partnerId: 'partner-1' },
      ], siteRow: { id: TARGET_SITE } });
      return rigTransactionSuccess();
    }
    it('refuses unresolved isolation before mutations and proceeds once resolved', async () => {
      const rig = rigMove();
      executeResultFor = text => text.includes('device_network_isolations')
        ? [{ isolationId: 'isolation-1', deviceId: DEVICE_ID }] : null;
      const refused = await move();
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'isolation_unresolved', message: 'Release network isolation first' });
      expect(rig.deviceUpdateSets).toEqual([]);
      executeResultFor = null;
      rigMove();
      expect((await move()).status).toBe(200);
    });
    it('uses agentRouting', async () => {
      rigMove();
      expect((await move()).status).toBe(200);
      expect(disconnectAgent).toHaveBeenCalledWith(
        'agent-abc-123', 4040, 'device moved to a different organization, reconnecting',
      );
    });
    it('maps the database isolation move fence to the same 409 after a race', async () => {
      rigMove();
      rigTransactionSuccess(undefined, Object.assign(new Error('query failed'), { cause: { code: '55000', message: 'isolation_unresolved: release before moving' } }));
      const response = await move();
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'isolation_unresolved', message: 'Release network isolation first' });
      expect(disconnectAgent).not.toHaveBeenCalled();
    });
  });

  describe('gate registration', () => {
    it('requires partner+system scope, devices:write, organizations:write, and MFA', () => {
      // requireScope called once with (partner, system) — at minimum, those
      // two values must appear in the flattened argument list.
      expect(
        registeredScopeCalls.some((a) => a.includes('partner') && a.includes('system')),
      ).toBe(true);
      expect(registeredPermResources).toContain('devices:write');
      expect(registeredPermResources).toContain('organizations:write');
      expect(registeredMfaCallCount).toBeGreaterThan(0);
      // requireInteractiveSession is not stubbed (see the auth mock), so its
      // registration is proved behaviourally by the machine-principal case in
      // the "step-up gate" describe below, not by a call count here.
    });
  });

  // ── #5128 cancel-on-move ───────────────────────────────────────────────
  describe('cancel-on-move (#5128)', () => {
    function rigMove() {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      return rigTransactionSuccess();
    }

    const move = () =>
      app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });

    it('both the SELECT and the cancel UPDATE exclude self_uninstall', async () => {
      // Matches the decommission path in core.ts: the uninstall drain must
      // still deliver. A device moved out of an org while its removal is queued
      // still has to lose its agent — cancelling that row leaves a customer's
      // machine managed by an MSP that no longer owns it.
      const rig = rigMove();
      expect((await move()).status).toBe(200);

      const compiled = [rig.commandSelectWheres[0], rig.updateWheres[1]].map((cond) =>
        new PgDialect().sqlToQuery(cond as never),
      );
      for (const { sql: text, params } of compiled) {
        expect(params).toContain('self_uninstall');
        // `<>` and not `=`: an equality would cancel ONLY the uninstall.
        expect(text).toMatch(/"type"\s*<>/);
        expect(params).toContain('pending');
      }
    });

    it('leaves the owning record of a command that the UPDATE did not change', async () => {
      pendingCommandRows = [
        { id: 'cmd-claimed', type: 'software_install', payload: { deploymentId: 'dep-1' } },
        { id: 'cmd-queued', type: 'software_install', payload: { deploymentId: 'dep-2' } },
      ];
      changedCommandIds = [{ id: 'cmd-queued' }];
      rigMove();
      expect((await move()).status).toBe(200);
      expect(propagateCancelledMock.mock.calls[0]![0]).toEqual([
        { id: 'cmd-queued', type: 'software_install', payload: { deploymentId: 'dep-2' } },
      ]);
    });

    it('propagates the SELECTED rows to the owning records on the SAME transaction', async () => {
      pendingCommandRows = [
        { id: 'cmd-script', type: 'script', payload: { executionId: 'exec-1' } },
        { id: 'cmd-install', type: 'software_install', payload: { deploymentId: 'dep-1' } },
      ];
      const rig = rigMove();

      expect((await move()).status).toBe(200);

      expect(propagateCancelledDeviceCommands).toHaveBeenCalledTimes(1);
      const [subjects, completedAt, executor] = propagateCancelledMock.mock.calls[0]!;
      expect(subjects).toEqual([
        { id: 'cmd-script', type: 'script', payload: { executionId: 'exec-1' } },
        { id: 'cmd-install', type: 'software_install', payload: { deploymentId: 'dep-1' } },
      ]);
      expect(completedAt).toBeInstanceOf(Date);
      // The transaction handle, not the ambient db: a rollback of the org flip
      // must roll the owning records back with it.
      expect(executor).toBe(rig.tx());
    });
  });

  describe('happy path', () => {
    it('requests a full group re-evaluation for the target org after commit', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });

      expect(res.status).toBe(200);
      expect(requestDeviceGroupReevaluationAfterCommitMock).toHaveBeenCalledTimes(1);
      expect(requestDeviceGroupReevaluationAfterCommitMock).toHaveBeenCalledWith({
        deviceId: DEVICE_ID,
        orgId: TARGET_ORG,
        eventType: 'device.created',
        reason: 'device_org_moved',
      });
    });

    it('moves the device and writes audit on both orgs', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { updatedTables, statements, deviceUpdateSets } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.device.orgId).toBe(TARGET_ORG);
      expect(body.device.siteId).toBe(TARGET_SITE);
      expect(schedulePeripheralPolicyDeviceMock).toHaveBeenCalledWith(
        DEVICE_ID,
        'device_org_changed',
      );
      // #8257: the device's cached heartbeat policy config is dropped post-commit.
      expect(invalidateDevicePolicyCachesMock).toHaveBeenCalledWith(DEVICE_ID);

      // devices.set() must include both orgId and siteId flips, and MUST
      // unlink the device from any multi-boot group (#2138) — the composite
      // FK (link_group_id, org_id) -> device_link_groups(id, org_id) would
      // otherwise reject the org flip.
      expect(deviceUpdateSets[0]).toMatchObject({
        orgId: TARGET_ORG,
        siteId: TARGET_SITE,
        linkGroupId: null,
        // #2308 - role travels with membership: a stale host/guest value
        // left behind would poison the device's next link in the new org.
        linkGroupRole: null,
      });

      // Two audit events, one per org
      expect(writeRouteAudit).toHaveBeenCalledTimes(2);
      const auditOrgIds = vi.mocked(writeRouteAudit).mock.calls.map((c) => (c[1] as any).orgId);
      expect(auditOrgIds).toContain(SOURCE_ORG);
      expect(auditOrgIds).toContain(TARGET_ORG);
      const auditActions = vi.mocked(writeRouteAudit).mock.calls.map((c) => (c[1] as any).action);
      expect(auditActions).toContain('device.move_org.source');
      expect(auditActions).toContain('device.move_org.target');

      // Every denormalized table got an UPDATE issued in the transaction.
      // This is the unit-test proxy for "RLS will read from the new org
      // only post-move": each row in those tables has its org_id rewritten
      // to the new org, so RLS in the OLD org no longer matches it.
      // CUSTOM_ORG_REWRITE_TABLES (time_entries, ticket_parts,
      // ticket_alert_links, ticket_outbox, ticket_attachments,
      // ticket_email_links — no device_id column, each rewritten via a
      // ticket_id or alert_id join) follow the generic org loop, and this
      // spread is what pins the hand-written statements to that array's
      // ORDER, which is the cross-axis lock order (#4657, #4743, #4643).
      // ALERT_CHILD_ORG_REWRITE_TABLES (#4867 — the alert-axis children with
      // no device_id) come next, pinned to their array's order the same way:
      // group -> member -> verdict, matching the correlation job's own write
      // order (services/alertCorrelationGroups.ts) so the two writers can't
      // form an AB-BA, and because each later predicate reads the rows the
      // group statement just re-stamped. The SITE loop runs last
      // and any table in DEVICE_SITE_DENORMALIZED_TABLES appears in
      // updatedTables a second time for the site_id rewrite.
      expect(updatedTables).toEqual([
        // Move-delete tables (topology_device_presence, extension move-delete
        // tables) are DELETED below, never restamped first: a presence row's
        // (matched_site_id, org_id) names a source-org site, so a restamp 23503s.
        // W6 (#8208): elevation_requests is listed but never restamped on a
        // device move (every request stays in its epoch); it appears only
        // once, in the site loop below, with its current-epoch filter.
        ...getDeviceOrgDenormalizedTables().filter(
          (table) => !DEVICE_ORG_FK_CASCADE_TABLES.includes(table as never)
            && !getDeviceOrgMoveDeleteTables().includes(table)
            && table !== 'elevation_requests',
        ),
        ...getDeviceOrgMoveDeleteTables(),
        ...CUSTOM_ORG_REWRITE_TABLES,
        ...ALERT_CHILD_ORG_REWRITE_TABLES,
        ...DEVICE_SITE_DENORMALIZED_TABLES,
      ]);
      // Partner API tickets: a ticket_external_refs row is pinned to ONE
      // partner by its composite FKs, so refs of another partner's principal
      // are deleted BEFORE the re-stamp — on a cross-partner move (system
      // scope) the re-stamp would otherwise 23503 and abort the whole move.
      const refDelete = statements.findIndex((s) => /DELETE FROM ticket_external_refs\b/.test(s));
      const refRestamp = statements.findIndex((s) => /UPDATE\s+"?ticket_external_refs"?\s+SET org_id/.test(s));
      expect(refDelete).toBeGreaterThan(-1);
      expect(refRestamp).toBeGreaterThan(refDelete);
      expect(statements[refDelete]).toMatch(/partner_id IS DISTINCT FROM \(SELECT partner_id FROM organizations/);
      // Same rule for the X-Idempotency-Key claims bound to those tickets.
      const claimDelete = statements.findIndex((s) => /DELETE FROM partner_api_idempotency_keys\b/.test(s));
      const claimRestamp = statements.findIndex((s) => /UPDATE\s+"?partner_api_idempotency_keys"?\s+SET org_id/.test(s));
      expect(claimDelete).toBeGreaterThan(refRestamp);
      expect(claimRestamp).toBeGreaterThan(claimDelete);
      // #7900 W02: ticket_links is DELETED (both legs) as the tail of the
      // shared ticket-child lock order — after the last re-stamp
      // (ticket_approval_requests) and before the alert-axis children.
      const approvalRestamp = statements.findIndex((s) => /UPDATE\s+"?ticket_approval_requests"?\s+SET org_id/.test(s));
      const linkDelete = statements.findIndex((s) => /DELETE FROM ticket_links\b/.test(s));
      const firstAlertChild = statements.findIndex((s) => s.includes(ALERT_CHILD_ORG_REWRITE_TABLES[0]!));
      expect(approvalRestamp).toBeGreaterThan(-1);
      expect(linkDelete).toBeGreaterThan(approvalRestamp);
      expect(firstAlertChild).toBeGreaterThan(linkDelete);
      expect(statements[linkDelete]).toMatch(/source_ticket_id IN \(SELECT id FROM tickets WHERE device_id = .*\)\s+OR target_ticket_id IN \(SELECT id FROM tickets WHERE device_id = /);
      // Notes on the surviving tickets are scheduled by the route, after the
      // move is final — never written inside the move transaction.
      expect(scheduleTicketLinkRemovalNotesMock).toHaveBeenCalledTimes(1);
      expect(getDeviceOrgDenormalizedTables()).toContain('agent_health_observations');
      // agent_rollback_events (#4371 fixup) and peripheral_policy_delivery_
      // events (#4806 fixup): restamped by the SECURITY DEFINER breeze_
      // cascade_device_org_id() trigger, not this loop's app-role UPDATE —
      // see the doc comment on DEVICE_ORG_FK_CASCADE_TABLES.
      expect(DEVICE_ORG_FK_CASCADE_TABLES).toEqual([
        'agent_health_observations',
        'software_inventory_observations',
        'agent_rollback_events',
        'peripheral_policy_delivery_events',
        'device_restore_point_attempts',
        'security_agent_device_status',
        'device_oem_update_status',
        'device_oem_policy_side',
        'device_patch_compliance',
        'device_volume_usage_daily',
        'device_volumes',
        'device_wake_attempts',
        'device_wake_status',
      ]);
      // ...and the loop must actually skip it: no app-role UPDATE (its
      // composite FK's ON UPDATE CASCADE restamps it). Positive control: an
      // ordinary sibling in the same list IS restamped by the loop.
      const collapsed = statements.map(collapseStmt);
      expect(collapsed.some((s) => s.startsWith('UPDATE device_registry_state SET org_id'))).toBe(true);
      expect(collapsed.some((s) => s.startsWith('UPDATE device_restore_point_attempts SET'))).toBe(false);

      expect(statements).toContain(
        `DELETE FROM demo_things WHERE device_id = ${DEVICE_ID}`,
      );
      expect(getDeviceOrgMoveDeleteTables()).toContain('topology_device_presence');
      expect(statements).toContain(
        `DELETE FROM topology_device_presence WHERE device_id = ${DEVICE_ID}`,
      );
      expect(collapsed.some((s) => s.startsWith('UPDATE topology_device_presence SET'))).toBe(false);

      // After the move, the live WS for this agent MUST be closed so the
      // reconnect handshake resolves the new org_id. Otherwise every
      // subsequent runWithAgentDbAccess call writes telemetry under the OLD
      // org's RLS context until natural reconnect (could be hours).
      expect(disconnectAgent).toHaveBeenCalledWith(
        'agent-abc-123',
        4040,
        'device moved to a different organization, reconnecting',
      );
    });

    it('dissolves the source link group when moving a linked boot profile (#2138)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({
        ...SAMPLE_DEVICE,
        linkGroupId: 'grp-multiboot-1',
      } as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });

      expect(res.status).toBe(200);
      // The group the device left behind may now have a single lone profile —
      // moveOrg must run the dissolve check inside the transaction. Dropping
      // this call silently strands a 1-member group (re-linking the survivor
      // later 409s with no visible reason).
      expect(dissolveLinkGroupIfBelowMinimum).toHaveBeenCalledTimes(1);
      expect(vi.mocked(dissolveLinkGroupIfBelowMinimum).mock.calls[0]![1]).toBe('grp-multiboot-1');
    });

    it('skips rows the devices trigger already re-stamped in the generic loop, but not tickets (#7988)', async () => {
      // breeze_cascade_device_org_id() (AFTER UPDATE on devices) re-stamps
      // org_id on every breeze_device_child_orgid_tables() row before this
      // loop runs. An unfiltered loop rewrites every telemetry row a second
      // time, which is what pushed online-device moves past the client's
      // 30 s timeout.
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      const flat = statements.map(collapseStmt);
      for (const table of ['device_metrics', 'agent_logs']) {
        expect(flat).toContain(
          `UPDATE ${table} SET org_id = ${TARGET_ORG}::uuid WHERE device_id = ${DEVICE_ID}::uuid ` +
            `AND org_id IS DISTINCT FROM ${TARGET_ORG}::uuid`,
        );
      }

      // W6 (#8208): no elevation_requests org restamp at all on a device move
      // — every request stays at its (org_id, device_epoch) as source-org
      // history (OD4 expired the live un-actuated ones first).
      expect(flat.filter((s) => s.startsWith('UPDATE elevation_requests r SET org_id'))).toEqual([]);

      // tickets stays UNFILTERED: the trigger already moved tickets.org_id but
      // not partner_id, and the RETURNING ids drive assignee revalidation. A
      // filter here would skip every trigger-moved ticket.
      const ticketUpdates = flat.filter((s) => s.startsWith('UPDATE tickets SET org_id'));
      expect(ticketUpdates).toHaveLength(1);
      expect(ticketUpdates[0]).toContain('partner_id = (SELECT partner_id FROM organizations');
      expect(ticketUpdates[0]).toMatch(/WHERE device_id = \S+::uuid RETURNING id$/);
    });

    it('rewrites ticket_alert_links org_id via the alert join inside the transaction', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // ticket_alert_links denormalizes org_id for RLS but has NO device_id
      // column, so the generic getDeviceOrgDenormalizedTables() loop can't
      // reach it. Without this dedicated rewrite, links for the moved
      // device's alerts stay under the OLD org's RLS and disappear from the
      // new org's ticket views (tenant-isolation bug).
      const linkRewrites = statements.filter((s) => s.startsWith('UPDATE ticket_alert_links '));
      expect(
        linkRewrites,
        `Expected exactly one ticket_alert_links org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        `UPDATE ticket_alert_links SET org_id = ${TARGET_ORG}::uuid ` +
          // A site-owned topology alert (M3-D6) stays with its site's org, so
          // its link is not re-stamped (PR #7117 T2).
          `WHERE alert_id IN (SELECT id FROM alerts WHERE device_id = ${DEVICE_ID}::uuid AND topology_site_id IS NULL)`,
      ]);
    });

    it('rewrites ticket_attachments org_id via the tickets join inside the transaction (W08)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      const rewrites = statements.filter((s) => s.startsWith('UPDATE ticket_attachments '));
      expect(
        rewrites,
        `Expected exactly one ticket_attachments org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        `UPDATE ticket_attachments SET org_id = ${TARGET_ORG}::uuid ` +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);
      // Lock order: attachments must come AFTER ticket_parts in this path so
      // the device-move and ticket-move paths agree (moveOrg.ts:~311).
      const idx = (t: string) => statements.findIndex((s) => s.startsWith(`UPDATE ${t} `));
      expect(idx('ticket_parts')).toBeLessThan(idx('ticket_attachments'));
    });

    it('rewrites ticket_outbox org_id via the tickets join inside the transaction (#4743)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // ticket_outbox denormalizes org_id for RLS but has NO device_id
      // column, so the generic getDeviceOrgDenormalizedTables() loop can't
      // reach it. Without this dedicated rewrite, an unpublished outbox row
      // for the moved device's ticket keeps routing to the OLD org's
      // helpdesk agents after the move (same class as #4643).
      const rewrites = statements.filter((s) => s.startsWith('UPDATE ticket_outbox '));
      expect(
        rewrites,
        `Expected exactly one ticket_outbox org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        `UPDATE ticket_outbox SET org_id = ${TARGET_ORG}::uuid ` +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);
      // Lock order: ticket_outbox must come BEFORE ticket_attachments in this
      // path, mirroring its position in TICKET_ORG_DENORMALIZED_TABLES
      // (ticketService.ts) — '...ticket_alert_links', 'ticket_outbox',
      // 'ticket_attachments'] — so the device-move and ticket-move paths
      // agree on relative lock order (moveOrg.ts:~311).
      const idx2 = (t: string) => statements.findIndex((s) => s.startsWith(`UPDATE ${t} `));
      expect(idx2('ticket_outbox')).toBeLessThan(idx2('ticket_attachments'));
    });

    it('rewrites ticket_email_links org_id via the tickets join inside the transaction (#4643)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // ticket_email_links denormalizes org_id for RLS but has NO device_id
      // column, so the generic getDeviceOrgDenormalizedTables() loop can't
      // reach it. Without this dedicated rewrite, the moved device's ticket
      // email-link rows stay under the OLD org's RLS after the move.
      const rewrites = statements.filter((s) => s.startsWith('UPDATE ticket_email_links '));
      expect(
        rewrites,
        `Expected exactly one ticket_email_links org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        `UPDATE ticket_email_links SET org_id = ${TARGET_ORG}::uuid ` +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);
      // Lock order: email_links must come AFTER ticket_attachments in this
      // path so the device-move and ticket-move paths agree (moveOrg.ts:~311).
      const idx = (t: string) => statements.findIndex((s) => s.startsWith(`UPDATE ${t} `));
      expect(idx('ticket_attachments')).toBeLessThan(idx('ticket_email_links'));
    });

    it('rewrites ticket_checklist_items org_id via the tickets join inside the transaction (#5783 W01)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // The PREDICATE is the point, not just the table name. List membership
      // (moveOrg.coverage.test.ts) and statement ORDER are already asserted
      // elsewhere and would both still pass if this UPDATE were "simplified" to
      // `WHERE ticket_id IN (SELECT id FROM tickets WHERE org_id = ...)` — which
      // would re-stamp EVERY checklist row in the source org instead of only the
      // moved device's tickets. This assertion is the only thing that catches it.
      const rewrites = statements.filter((s) => s.startsWith('UPDATE ticket_checklist_items '));
      expect(
        rewrites,
        `Expected exactly one ticket_checklist_items org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        `UPDATE ticket_checklist_items SET org_id = ${TARGET_ORG}::uuid ` +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);
      // Lock order: appended last, after ticket_email_links, so this path and
      // moveTicketOrg agree on the relative order (ticketOrgMoveLockOrder.ts).
      const idx = (t: string) => statements.findIndex((s) => s.startsWith(`UPDATE ${t} `));
      expect(idx('ticket_email_links')).toBeLessThan(idx('ticket_checklist_items'));
    });

    it('detaches ai_agent_runs.ticket_id via the tickets join, before tickets are re-stamped (#4215)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // Agent-run history stays with the SOURCE org, so every FK pointing at a
      // row that moves WITH the device must be severed. `ticket_id` is
      // unreachable from the device-keyed detach: ticket-triggered runs carry
      // a ticket_id with a NULL device_id, so they need their own statement
      // keyed off the ticket's device_id.
      // Collapse BEFORE filtering: the source formats these statements across
      // two lines, so filtering on the raw text would silently yield [] if the
      // template were ever reflowed to `UPDATE ai_agent_runs\n  SET ...`.
      const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
      const runDetaches = statements
        .map(collapse)
        .filter((s) => s.startsWith('UPDATE ai_agent_runs '));
      expect(
        runDetaches,
        `Expected the device-keyed run detach plus the ticket-keyed one.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        'UPDATE ai_agent_runs SET device_id = NULL, alert_id = NULL, session_id = NULL, ' +
          `anomaly_incident_id = NULL WHERE device_id = ${DEVICE_ID}::uuid`,
        'UPDATE ai_agent_runs SET ticket_id = NULL ' +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);

      // Position is pinned to mirror breeze_cascade_device_org_id()'s internal
      // order, where it IS load-bearing. It is not load-bearing here: that
      // trigger fires on the devices UPDATE and has already restamped
      // tickets.org_id (and run this detach) before any of these statements is
      // sent. Kept so the route stays correct on its own without the trigger.
      const detachIdx = statements.findIndex((s) => s.startsWith('UPDATE ai_agent_runs SET ticket_id'));
      const ticketsIdx = statements.findIndex((s) => s.startsWith('UPDATE tickets '));
      expect(detachIdx).toBeGreaterThanOrEqual(0);
      expect(ticketsIdx).toBeGreaterThanOrEqual(0);
      expect(detachIdx).toBeLessThan(ticketsIdx);
    });

    it('#3205 W07: severs the billing-evidence device pointer', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      const stmts = statements.map((s) => s.replace(/\s+/g, ' ').trim());
      expect(stmts.some((s) => /UPDATE invoice_line_devices SET device_id = NULL/.test(s))).toBe(true);
    });

    it('nulls the reverse pointer ticket_comments.agent_run_id via the tickets join (#4644)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // ticket_comments has no org_id (child-via-parent tenancy through
      // tickets), so a comment on a ticket bound to the moving device travels
      // to the target org via the generic denormalized-table loop while the
      // run it names stays with the SOURCE org — same reverse-pointer class as
      // metric_anomaly_incidents above, keyed off the same tickets join the
      // ai_agent_runs.ticket_id detach uses.
      const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
      const rewrites = statements.map(collapse).filter((s) => s.startsWith('UPDATE ticket_comments '));
      expect(
        rewrites,
        `Expected exactly one ticket_comments reverse-pointer detach.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        'UPDATE ticket_comments SET agent_run_id = NULL WHERE agent_run_id IS NOT NULL ' +
          `AND ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);

      // Not load-bearing (same reasoning as the ai_agent_runs.ticket_id detach
      // above: the join key is tickets.device_id, untouched by the generic
      // org_id loop), but placed alongside the other reverse pointers for
      // readability — must run before the generic denormalized-table rewrite.
      const detachIdx = statements.findIndex((s) => s.startsWith('UPDATE ticket_comments SET agent_run_id'));
      const ticketsIdx = statements.findIndex((s) => s.startsWith('UPDATE tickets '));
      expect(detachIdx).toBeGreaterThanOrEqual(0);
      expect(ticketsIdx).toBeGreaterThanOrEqual(0);
      expect(detachIdx).toBeLessThan(ticketsIdx);
    });

    it('rewrites time_entries org_id via the ticket join inside the transaction', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // time_entries denormalizes org_id for filtering but has NO device_id
      // column — rewritten via the ticket join (Phase 3 spec §2 / same
      // stranded-org_id class as ticket_alert_links, #1261).
      const timeEntryRewrites = statements.filter((s) => s.startsWith('UPDATE time_entries '));
      expect(
        timeEntryRewrites,
        `Expected exactly one time_entries org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        // #8356: site_id follows the device to its target site in the SAME
        // statement (an entry with no site link keeps none) — a second
        // UPDATE would change the statement sequence the lock-order contract
        // pins. Without it the moved entry kept a site in the source org.
        `UPDATE time_entries SET org_id = ${TARGET_ORG}::uuid, ` +
          `site_id = CASE WHEN site_id IS NOT NULL THEN ${TARGET_SITE}::uuid END ` +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);
    });

    it('rewrites ticket_parts org_id via the ticket join inside the transaction', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);

      // ticket_parts denormalizes org_id for RLS but has NO device_id column
      // — rewritten via the ticket join (Phase 3 spec §2 / same
      // stranded-org_id class as ticket_alert_links, #1261).
      const partsRewrites = statements.filter((s) => s.startsWith('UPDATE ticket_parts '));
      expect(
        partsRewrites,
        `Expected exactly one ticket_parts org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        `UPDATE ticket_parts SET org_id = ${TARGET_ORG}::uuid ` +
          `WHERE ticket_id IN (SELECT id FROM tickets WHERE device_id = ${DEVICE_ID}::uuid)`,
      ]);
    });

    it('writes device.move_org.failed audit when the transaction rolls back', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      // Force the transaction to throw — simulates an FK violation or DB hiccup mid-cascade
      vi.mocked(db.transaction).mockImplementationOnce(async () => {
        throw new Error('simulated DB error mid-cascade');
      });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });

      expect(res.status).toBe(500);

      // Exactly one failure-audit row on the source org (target never committed)
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      const auditCall = vi.mocked(writeRouteAudit).mock.calls[0]?.[1] as any;
      expect(auditCall?.action).toBe('device.move_org.failed');
      expect(auditCall?.orgId).toBe(SOURCE_ORG);

      // No WS disconnect on failure (device never actually moved)
      expect(disconnectAgent).not.toHaveBeenCalled();
    });
  });

  /**
   * Alert-axis children with no device_id column (#4867).
   *
   * `alerts` IS in getDeviceOrgDenormalizedTables(), so the generic loop
   * re-stamps it — but `alert_correlation_members`, `alert_correlation_groups`
   * and `ai_alert_verdicts` denormalize `org_id` WITHOUT a `device_id` column,
   * so neither that loop nor the DB-side breeze_cascade_device_org_id()
   * trigger (which discovers tables BY their device_id column) can reach them.
   * Left behind, they keep the SOURCE org's id while their alert reads the
   * TARGET's — and every alert-facing reader pins these rows to the alert's
   * own org (`hideAiNoiseCondition` / `correlationMetadataCondition` in
   * routes/alerts/alerts.ts, `latestVerdictsForAlerts` /
   * `latestVerdictForGroup` in services/aiAgents/alertVerdicts.ts), so the
   * moved alert permanently loses its AI-noise suppression and correlation
   * badge. Nothing regenerates them: the verdict scheduler is event-driven off
   * `alert.triggered` and never re-scans existing alerts.
   *
   * These are statement-shape assertions against the mocked tx (the repo's
   * unit-level proxy for "the rewrite happens in the same transaction"); that
   * the predicates match the right ROWS against a real server is the
   * integration suite's job.
   */
  describe('alert-axis children with no device_id (#4867)', () => {
    async function moveDevice() {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const rigged = rigTransactionSuccess();
      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);
      return { ...rigged, body: await res.json() };
    }

    /** The one statement issued against `table`, collapsed to a single line. */
    function onlyStatement(statements: string[], table: string): string {
      const matches = statements.map(collapseStmt).filter((s) => s.startsWith(`UPDATE ${table} `));
      expect(
        matches.length,
        `Expected exactly one ${table} org_id rewrite.\nStatements:\n${statements.join('\n')}`,
      ).toBe(1);
      return matches[0]!;
    }

    it('re-stamps alert_correlation_members only for groups that actually moved — a member never travels apart from its group', async () => {
      const { statements } = await moveDevice();

      // #5005 post-merge review (split-brain): the gate is the GROUP's org_id
      // after the group statement, NOT the member's own alert.
      // correlationMetadataCondition (routes/alerts/alerts.ts) joins a member to
      // its group and pins BOTH org_ids, so a member re-stamped to the target
      // while its group was held back is visible to NEITHER org. Matching on
      // `g.org_id = <target>` rather than on the group statement's RETURNING ids
      // also heals a member the pre-fix code stranded under a group that is
      // already in the target org.
      expect(onlyStatement(statements, 'alert_correlation_members')).toBe(collapseStmt(`
        UPDATE alert_correlation_members m SET org_id = ${TARGET_ORG}::uuid
        WHERE m.org_id IS DISTINCT FROM ${TARGET_ORG}::uuid
        AND EXISTS (
        SELECT 1 FROM alert_correlation_groups g
        WHERE g.id = m.group_id
        AND g.org_id = ${TARGET_ORG}::uuid
        AND EXISTS (
        SELECT 1 FROM alert_correlation_members m2
        JOIN alerts a ON a.id = m2.alert_id
        WHERE m2.group_id = g.id AND a.device_id = ${DEVICE_ID}::uuid))
        RETURNING m.id
      `));
    });

    it('re-stamps alert_correlation_groups only when EVERY member alert reached the target org and the (org_id, group_key) slot is free', async () => {
      const { statements } = await moveDevice();

      // Three guards, all load-bearing:
      //  - `g.org_id IS DISTINCT FROM <target>` — never touch a group that is
      //    already there (keeps the statement idempotent under a retry);
      //  - the first EXISTS — the group must actually involve this device, so
      //    an unrelated source-org group is never dragged along;
      //  - NOT EXISTS over member alerts still outside the target org — a group
      //    spanning several devices only travels once its LAST device does, so
      //    it is never handed to an org that owns just part of it;
      //  - NOT EXISTS over the target org's (org_id, group_key) — that pair is
      //    `alert_correlation_groups_org_key_uq`, and the target org can
      //    already hold the key because the correlation job mints it as
      //    `root:<rootAlertId>` per org. Skipping beats a 23505 that would roll
      //    the whole move back over derived state.
      expect(onlyStatement(statements, 'alert_correlation_groups')).toBe(collapseStmt(`
        UPDATE alert_correlation_groups g SET org_id = ${TARGET_ORG}::uuid
        WHERE g.org_id IS DISTINCT FROM ${TARGET_ORG}::uuid
        AND EXISTS (
        SELECT 1 FROM alert_correlation_members m
        JOIN alerts a ON a.id = m.alert_id
        WHERE m.group_id = g.id AND a.device_id = ${DEVICE_ID}::uuid)
        AND NOT EXISTS (
        SELECT 1 FROM alert_correlation_members m2
        JOIN alerts a2 ON a2.id = m2.alert_id
        WHERE m2.group_id = g.id AND a2.org_id IS DISTINCT FROM ${TARGET_ORG}::uuid)
        AND NOT EXISTS (
        SELECT 1 FROM alert_correlation_groups existing
        WHERE existing.org_id = ${TARGET_ORG}::uuid AND existing.group_key = g.group_key)
        RETURNING g.id
      `));
    });

    it('re-stamps ai_alert_verdicts on BOTH legs — an alert-level verdict follows its alert, a group-level verdict follows its group', async () => {
      const { statements } = await moveDevice();

      // The OR is the point: a `duplicate_of_group` verdict is persisted with
      // alert_id NULL and correlation_group_id set, so the alert leg alone
      // never reaches it and every member alert of a moved group would keep
      // its noise classification stranded in the source org. The group leg is
      // narrowed to groups this device's alerts belong to, so it cannot
      // re-stamp a verdict on some unrelated group that merely sits in the
      // target org.
      expect(onlyStatement(statements, 'ai_alert_verdicts')).toBe(collapseStmt(`
        UPDATE ai_alert_verdicts SET org_id = ${TARGET_ORG}::uuid
        WHERE alert_id IN (SELECT id FROM alerts WHERE device_id = ${DEVICE_ID}::uuid AND topology_site_id IS NULL)
        OR correlation_group_id IN (
        SELECT g.id FROM alert_correlation_groups g
        WHERE g.org_id = ${TARGET_ORG}::uuid
        AND EXISTS (
        SELECT 1 FROM alert_correlation_members m
        JOIN alerts a ON a.id = m.alert_id
        WHERE m.group_id = g.id AND a.device_id = ${DEVICE_ID}::uuid))
        RETURNING id
      `));
    });

    it('takes the GROUP before its MEMBERS (the correlation job\'s lock order), all after the generic alerts re-stamp', async () => {
      const { statements } = await moveDevice();

      const idx = (prefix: string) => {
        const found = statements.map(collapseStmt).findIndex((s) => s.startsWith(prefix));
        expect(found, `no statement starting with "${prefix}"`).toBeGreaterThanOrEqual(0);
        return found;
      };

      // Load-bearing: the group guard reads `alerts.org_id` AS RE-STAMPED by
      // the generic loop, so running earlier would see every moved alert still
      // in the source org and hold every group back.
      const alertsRestamp = idx('UPDATE alerts SET org_id');
      expect(idx('UPDATE alert_correlation_groups ')).toBeGreaterThan(alertsRestamp);
      expect(idx('UPDATE alert_correlation_members ')).toBeGreaterThan(alertsRestamp);
      expect(idx('UPDATE ai_alert_verdicts ')).toBeGreaterThan(alertsRestamp);

      // THE LOCK ORDER (#5005 review). services/alertCorrelationGroups.ts
      // upserts the GROUP and then its MEMBERS on every correlation pass. A
      // mover that took members first would be an AB-BA against a concurrent
      // pass over the same group and lose one side to 40P01 — a 500 on an
      // admin action. Same discipline as services/ticketOrgMoveLockOrder.ts.
      expect(idx('UPDATE alert_correlation_members ')).toBeGreaterThan(idx('UPDATE alert_correlation_groups '));

      // Load-bearing: the verdict's group leg selects groups already sitting in
      // the TARGET org, which is only true of a group this move just re-stamped
      // once the group statement has run.
      expect(idx('UPDATE ai_alert_verdicts ')).toBeGreaterThan(idx('UPDATE alert_correlation_groups '));

      // Extends — never reorders — the documented ticket-child lock order
      // (services/ticketOrgMoveLockOrder.ts): the alert-axis statements all
      // follow the last ticket-chain table.
      expect(idx('UPDATE alert_correlation_groups ')).toBeGreaterThan(idx('UPDATE ticket_email_links '));
    });

    it('counts the groups it held back SPLIT BY CAUSE, and this device\'s memberships that stayed with them', async () => {
      const { statements } = await moveDevice();

      // A held group is one this device's alerts belong to that is still not in
      // the target org after the re-stamp. The group UPDATE has already run, so
      // it failed exactly one of its two skippable guards — it spans two orgs,
      // or its (org_id, group_key) slot is occupied there. The two have
      // different operator answers (#5005 review): spanning resolves itself when
      // the last device moves, a key collision never does.
      const held = statements.map(collapseStmt).filter((s) => s.startsWith('SELECT count(*) FILTER'));
      expect(
        held,
        `Expected exactly one held-group count.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        collapseStmt(`
          SELECT
          count(*) FILTER (WHERE t.spans)::int AS held_spanning,
          count(*) FILTER (WHERE NOT t.spans)::int AS held_key_collision
          FROM (
          SELECT EXISTS (
          SELECT 1 FROM alert_correlation_members m2
          JOIN alerts a2 ON a2.id = m2.alert_id
          WHERE m2.group_id = g.id
          AND a2.org_id IS DISTINCT FROM ${TARGET_ORG}::uuid) AS spans
          FROM alert_correlation_groups g
          WHERE g.org_id IS DISTINCT FROM ${TARGET_ORG}::uuid
          AND EXISTS (
          SELECT 1 FROM alert_correlation_members m
          JOIN alerts a ON a.id = m.alert_id
          WHERE m.group_id = g.id AND a.device_id = ${DEVICE_ID}::uuid)
          ) t
        `),
      ]);

      // The members that stayed behind WITH a held group — this device's alerts
      // that moved without their correlation membership.
      const heldMembers = statements.map(collapseStmt).filter((s) => s.startsWith('SELECT count(*)::int AS held_members'));
      expect(
        heldMembers,
        `Expected exactly one held-member count.\nStatements:\n${statements.join('\n')}`,
      ).toEqual([
        collapseStmt(`
          SELECT count(*)::int AS held_members
          FROM alert_correlation_members m
          JOIN alerts a ON a.id = m.alert_id
          JOIN alert_correlation_groups g ON g.id = m.group_id
          WHERE a.device_id = ${DEVICE_ID}::uuid
          AND g.org_id IS DISTINCT FROM ${TARGET_ORG}::uuid
        `),
      ]);
    });

    it('records the alert-axis rewrite counts on BOTH audit rows', async () => {
      executeResultFor = (text) => {
        if (text.startsWith('UPDATE alert_correlation_members ')) return [{ id: 'm1' }, { id: 'm2' }];
        if (text.startsWith('UPDATE alert_correlation_groups ')) return [{ id: 'g1' }];
        if (text.startsWith('UPDATE ai_alert_verdicts ')) return [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }];
        if (text.startsWith('SELECT count(*) FILTER')) return [{ held_spanning: 4, held_key_collision: 2 }];
        if (text.startsWith('SELECT count(*)::int AS held_members')) return [{ held_members: 5 }];
        return null;
      };
      await moveDevice();

      const expected = {
        correlationGroups: 1,
        correlationGroupsHeldSpanning: 4,
        correlationGroupsHeldKeyCollision: 2,
        correlationMembers: 2,
        correlationMembersHeld: 5,
        alertVerdicts: 3,
      };
      const auditRows = vi.mocked(writeRouteAudit).mock.calls.map((call) => call[1] as any);
      expect(auditRows).toHaveLength(2);
      for (const row of auditRows) {
        expect(row.details.alertChildRewrite).toEqual(expected);
      }
      // One row per org, as everywhere else in this route.
      expect(auditRows.map((row) => row.orgId).sort()).toEqual([SOURCE_ORG, TARGET_ORG].sort());
    });

    it('omits the alert-axis counts when the device had no alert-axis rows', async () => {
      await moveDevice();

      const auditRows = vi.mocked(writeRouteAudit).mock.calls.map((call) => call[1] as any);
      expect(auditRows).toHaveLength(2);
      for (const row of auditRows) {
        expect(row.details).not.toHaveProperty('alertChildRewrite');
      }
    });

    it('answers how many custom field values and static group memberships the move dropped', async () => {
      executeResultFor = (text) => {
        if (text.includes('breeze_rehome_device_custom_field_values')) return [{ rehomed: 1, dropped: 2, static_groups: 3 }];
        return null;
      };
      const { body } = await moveDevice();
      expect(body.lost).toEqual({ customFieldValues: 2, staticGroupMemberships: 3 });
    });

    it('#12491: names the removed config policy assignments on the source row and only counts them on the target row', async () => {
      const removed = [{ assignmentId: 'a1', policyId: 'p1', policyName: 'Source org policy' }];
      executeResultFor = (text) => (text.startsWith('DELETE FROM config_policy_assignments') ? removed : null);
      await moveDevice();

      const auditRows = vi.mocked(writeRouteAudit).mock.calls.map((call) => call[1] as any);
      const sourceRow = auditRows.find((row) => row.orgId === SOURCE_ORG);
      const targetRow = auditRows.find((row) => row.orgId === TARGET_ORG);
      expect(sourceRow.details.removedConfigPolicyAssignments).toEqual(removed);
      expect(sourceRow.details).not.toHaveProperty('removedConfigPolicyAssignmentCount');
      expect(targetRow.details.removedConfigPolicyAssignmentCount).toBe(1);
      expect(targetRow.details).not.toHaveProperty('removedConfigPolicyAssignments');
    });

    it('#12491: omits the removed-assignments field when the move removed none', async () => {
      await moveDevice();

      const auditRows = vi.mocked(writeRouteAudit).mock.calls.map((call) => call[1] as any);
      expect(auditRows).toHaveLength(2);
      for (const row of auditRows) {
        expect(row.details).not.toHaveProperty('removedConfigPolicyAssignments');
        expect(row.details).not.toHaveProperty('removedConfigPolicyAssignmentCount');
      }
    });
  });

  describe('PAM ownership move guard', () => {
    const postMove = () => app.request(`/devices/${DEVICE_ID}/move-org`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
    });

    function rigMove() {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
    }

    it('runs after both organization SHARE locks and before the device update', async () => {
      rigMove();
      const { statements } = rigTransactionSuccess();
      pamGuardMock.mockImplementation(async () => {
        statements.push('PAM guard');
      });

      const response = await postMove();

      expect(response.status).toBe(200);
      // The isolation precheck is read-only; it must not reorder the engine's locks.
      expect(statements.shift()).toContain('FROM device_network_isolations');
      // #4596 — the engine's unconditional leading statement is
      // `SET CONSTRAINTS time_entries_ticket_org_fk, ticket_parts_ticket_org_fk
      // DEFERRED` (see moveOrg.ts, right after `db.transaction(async (tx) => {`).
      // It takes no table locks and runs before anything else in the engine,
      // so it always occupies index 0 regardless of the PAM guard/lock
      // ordering asserted below — assert it explicitly rather than folding it
      // into the positional slice.
      expect(statements[0]).toBe(
        'SET CONSTRAINTS time_entries_ticket_org_fk, ticket_parts_ticket_org_fk, assist_requests_ticket_org_fk, ticket_checklist_items_ticket_org_fk, ticket_external_refs_ticket_org_fk, partner_api_idempotency_keys_ticket_org_fk, ticket_approval_requests_ticket_org_fk, ticket_links_source_org_fk, ticket_links_target_org_fk, tickets_org_partner_fk, tickets_merged_into_org_fk DEFERRED',
      );
      // #7900 W02 — the source org's ticket_links advisory lock, SHARED, is
      // the second statement: before any row lock (services/ticketLinkLock.ts).
      expect(statements[1]).toMatch(/^SELECT pg_advisory_xact_lock_shared\(hashtextextended\(ticket_links:/);
      expect(statements.slice(2, 8)).toEqual([
        'SELECT organizations FOR share (after 0 updates)',
        'SELECT organizations FOR share (after 0 updates)',
        // W6 (#8208): the epoch cause + transfer opt-in GUCs the devices
        // triggers read (transfer off here: env flag unset, so no DB read).
        expect.stringMatching(/set_config\('breeze\.ownership_change_cause', device_move, true\)[\s\S]*set_config\('breeze\.pam_epoch_transfer', off, true\)/),
        'PAM guard',
        // W6 (#8208, OD4): expire live un-actuated requests BEFORE the device
        // FOR UPDATE (an actuator holds its request row while it waits on the
        // device FOR SHARE).
        expect.stringMatching(/UPDATE elevation_requests e\s+SET status = 'expired'/),
        // #5573 W02 — the deliverable-pin precondition is the cheapest of the
        // preflight refusals and sits with them, before anything is written.
        'SELECT deliverable pin (after 0 updates)',
      ]);
      // #3257 W05 — the custom-field re-home sits between the PAM guard and the
      // device UPDATE, and its position is load-bearing in BOTH directions:
      // after the org SHARE locks (it takes both orgs' partner-export locks and
      // must not invert that hierarchy), and strictly BEFORE the org flip, since
      // the flip's own trigger restamps the value rows and the coherence trigger
      // would refuse them while they still name the source org's definition.
      expect(collapseStmt(statements[8]!)).toContain(
        'breeze_rehome_device_custom_field_values',
      );
      // #4622 — the manual-asset detach sits between the custom-field re-home
      // and the device UPDATE, and that position is load-bearing:
      // manual_assets_linked_device_org_fk ((linked_device_id, org_id) ->
      // devices(id, org_id)) is DEFERRABLE INITIALLY IMMEDIATE, so its check
      // fires at the end of the `UPDATE devices SET org_id` statement below. A
      // detach placed after the flip — or left to
      // breeze_cascade_device_org_id(), which shares the after-row queue with
      // that check and is ordered against it only by trigger name — arrives too
      // late and the move aborts with 23503.
      expect(collapseStmt(statements[9]!)).toContain(
        'UPDATE manual_assets SET linked_device_id = NULL',
      );
      // #5329 (M365 tenant sync W02, spec §3.4) — the Intune link detach sits
      // between the manual-asset detach and the device UPDATE for the same
      // reason the one above does: m365_intune_devices_breeze_device_org_fk
      // ((breeze_device_id, org_id) -> devices(id, org_id)) is DEFERRABLE
      // INITIALLY IMMEDIATE, so its check fires at the end of the org flip
      // below. There is no trigger-side mirror: breeze_device_child_orgid_tables()
      // discovers by a column named `device_id` and this one is
      // `breeze_device_id`, so the route statement is the ONLY thing standing
      // between an Intune-linked device and a 23503 on every move.
      const intuneDetach = collapseStmt(statements[10]!);
      expect(intuneDetach).toContain(
        'UPDATE m365_intune_devices SET breeze_device_id = NULL',
      );
      // Scoped to the SOURCE org, not just the device id.
      expect(intuneDetach).toMatch(/AND org_id =/);
      // #6008 W01 — the external-backup link detach sits immediately after the
      // Intune one and before the device UPDATE, for exactly the same reason:
      // backup_provider_devices_breeze_device_org_fk ((breeze_device_id,
      // org_id) -> devices(id, org_id)) is DEFERRABLE INITIALLY IMMEDIATE, so
      // its check fires at the end of the org flip below. There is no
      // trigger-side mirror — breeze_device_child_orgid_tables() discovers by a
      // column literally named `device_id` and this one is `breeze_device_id`
      // — so this statement is the ONLY thing standing between a
      // Cove-linked device and a 23503 on every cross-org move.
      const providerDetach = collapseStmt(statements[11]!);
      expect(providerDetach).toContain(
        'UPDATE backup_provider_devices SET breeze_device_id = NULL',
      );
      // The provenance column is cleared WITH the link (#3952 class): leaving
      // device_match_source = 'auto_hostname' on a row with no link would make
      // W02's re-validation treat it as a manual link and never re-match it.
      expect(providerDetach).toContain('device_match_source = NULL');
      expect(providerDetach).toMatch(/AND org_id =/);
      // #8165 (EDR provider framework W01, spec D4/D14) — the EDR link
      // detaches sit right after the backup one, before the device UPDATE, for
      // the same reason: each table's (breeze_device_id, org_id) ->
      // devices(id, org_id) FK is DEFERRABLE INITIALLY IMMEDIATE and nothing
      // trigger-side mirrors a breeze_device_id column. The ROWS stay in the
      // source org (their org_id comes from the vendor tenant mapping).
      const edrEndpointDetach = collapseStmt(statements[12]!);
      expect(edrEndpointDetach).toContain(
        'UPDATE edr_endpoints SET breeze_device_id = NULL, device_match_source = NULL',
      );
      expect(edrEndpointDetach).toMatch(/AND org_id =/);
      const edrDetectionDetach = collapseStmt(statements[13]!);
      expect(edrDetectionDetach).toContain('UPDATE edr_detections SET breeze_device_id = NULL');
      // D14: a detached finding keeps the last device's site restriction, so
      // a site-restricted technician does not gain visibility of it. The
      // snapshot reads the device BEFORE the org flip below changes its site.
      expect(edrDetectionDetach).toContain('device_detached_at = now()');
      expect(edrDetectionDetach).toMatch(/last_site_id = \(SELECT site_id FROM devices WHERE id =/);
      expect(edrDetectionDetach).toMatch(/AND org_id =/);
      const edrActionDetach = collapseStmt(statements[14]!);
      expect(edrActionDetach).toContain('UPDATE edr_actions SET breeze_device_id = NULL');
      expect(edrActionDetach).toMatch(/AND org_id =/);
      // Caller verification (#6354 W01) — the device row lock and the
      // workstation-grant revocation sit immediately before the org flip: the
      // FOR UPDATE is the only device-row lock on this path, and the hook must
      // observe the SOURCE org's grants before the row leaves it.
      // #7969 — a discovery profile's pinned scan agent detaches before the
      // org flip for the same reason as the link detaches above:
      // discovery_profiles_pinned_device_org_fk ((pinned_device_id, org_id) ->
      // devices(id, org_id)) is DEFERRABLE INITIALLY IMMEDIATE and nothing
      // trigger-side mirrors a pinned_device_id column.
      const discoveryPinDetach = collapseStmt(statements[15]!);
      expect(discoveryPinDetach).toContain('UPDATE discovery_profiles SET pinned_device_id = NULL');
      expect(discoveryPinDetach).toMatch(/AND org_id =/);
      // Device first, then the discovered assets linking it
      // (services/deviceAssetLockOrder.ts): nothing locks an asset before the
      // device row.
      expect(statements.slice(0, 16).some((s) => s.includes('discovered_assets'))).toBe(false);
      expect(statements[16]).toBe('SELECT devices FOR update');
      expect(collapseStmt(statements[17]!)).toContain('SELECT requester_binding_id, target_binding_id FROM caller_verifications');
      expect(collapseStmt(statements[18]!)).toContain('UPDATE caller_verifications');
      // Diagnostic access grants approved in the SOURCE org die before the flip
      // (its trigger restamps them into the target org): pending requests
      // expire, active grants are revoked. Other approvers' approval rows are
      // expired post-commit in system scope (they are per-approver under RLS).
      expect(collapseStmt(statements[19]!)).toContain('UPDATE diagnostic_access_grants SET status = \'expired\'');
      expect(collapseStmt(statements[20]!)).toContain('UPDATE diagnostic_access_grants SET status = \'revoked\'');
      // #8742 W02 — endpoint message deliveries detach from their source-org
      // message immediately before the flip: the flip's trigger restamps the
      // delivery's org_id, and the (endpoint_message_id, org_id) FK is
      // DEFERRABLE INITIALLY IMMEDIATE, so a still-attached row 23503s the move.
      expect(collapseStmt(statements[21]!)).toContain(
        'UPDATE endpoint_message_deliveries SET endpoint_message_id = NULL',
      );
      // #8743 W03 — a live endpoint chat ends in the SOURCE org before the
      // flip, so a destination-org technician never inherits it. History
      // itself follows the device through the flip's restamp trigger.
      const chatClose = collapseStmt(statements[22]!);
      expect(chatClose).toContain("UPDATE endpoint_conversations SET status = 'closed', close_reason = 'device_moved'");
      expect(chatClose).toContain("status IN ('opening', 'open')");
      // #6263 W05 — sweep scans detach from their source-org sweep before the
      // flip (the flip's trigger restamps security_scans.org_id; the sweep row
      // stays in the source org).
      expect(collapseStmt(statements[23]!)).toContain('UPDATE security_scans SET');
      expect(collapseStmt(statements[24]!)).toContain('DELETE FROM alert_external_refs');
      expect(collapseStmt(statements[24]!)).toContain(`WHERE alert_id IN (SELECT id FROM alerts WHERE device_id = ${DEVICE_ID}::uuid AND topology_site_id IS NULL)`);
      expect(collapseStmt(statements[24]!)).toContain('partner_id IS DISTINCT FROM');
      expect(collapseStmt(statements[25]!)).toContain('WITH moving_mappings AS MATERIALIZED');
      // #12491: device-level assignments of policies that cannot own a device
      // in the target org go immediately before the flip, because
      // config_policy_assignments_target_owner_fk checks at the end of it.
      const policyAssignmentDelete = collapseStmt(statements[26]!);
      expect(policyAssignmentDelete).toContain('DELETE FROM config_policy_assignments a USING configuration_policies p');
      expect(policyAssignmentDelete).toContain(`AND a.level = 'device' AND a.target_id = ${DEVICE_ID}::uuid`);
      expect(policyAssignmentDelete).toContain(`p.org_id <> ${TARGET_ORG}::uuid`);
      expect(policyAssignmentDelete).toContain(
        `OR p.org_id IS NULL AND p.partner_id IS DISTINCT FROM (SELECT partner_id FROM organizations WHERE id = ${TARGET_ORG}::uuid)`,
      );
      expect(statements[27]).toBe('UPDATE devices');
      // The source org's asset links to the device are cleared after the flip,
      // in ONE statement that locks the linked assets in ascending id and reads
      // the asset table by the link column once.
      const assetStatements = statements.map(collapseStmt).filter((s) => s.includes('discovered_assets'));
      expect(assetStatements).toHaveLength(1);
      const linkClear = assetStatements[0]!;
      expect(statements.map(collapseStmt).indexOf(linkClear)).toBeGreaterThan(27);
      expect(linkClear).toMatch(
        /^WITH linked AS MATERIALIZED \( SELECT id FROM discovered_assets WHERE linked_device_id = \S+ AND org_id <> \S+ ORDER BY id FOR UPDATE \) UPDATE discovered_assets SET linked_device_id = NULL, link_source = NULL, updated_at = now\(\) FROM linked WHERE discovered_assets\.id = linked\.id$/,
      );
      expect(pamGuardMock).toHaveBeenCalledWith(expect.anything(), {
        deviceId: DEVICE_ID,
        sourceOrgId: SOURCE_ORG,
        transferEnabled: false,
      });
    });

    it('ends the waiting software deployment rows after the device lock and before the devices UPDATE', async () => {
      rigMove();
      const { statements } = rigTransactionSuccess();
      endWaitingRowsMock.mockImplementationOnce(async () => { statements.push('end waiting rows'); return 0; });

      expect((await postMove()).status).toBe(200);

      const [, input] = endWaitingRowsMock.mock.lastCall as unknown as [unknown, unknown];
      expect(input).toEqual({ deviceId: DEVICE_ID, reason: 'moved_org' });
      const at = statements.indexOf('end waiting rows');
      const lock = statements.findIndex((s) => /^SELECT devices FOR update/i.test(s));
      expect(lock).toBeGreaterThan(-1);
      expect(at).toBeGreaterThan(lock);
      expect(statements.indexOf('UPDATE devices')).toBeGreaterThan(at);
    });

    it('#6263 W05: move detaches sweep scans: queued → cancelled, sweep_id NULL, running keeps status with sweep_id NULL; runs before the devices UPDATE', async () => {
      rigMove();
      const { statements } = rigTransactionSuccess();

      const response = await postMove();

      expect(response.status).toBe(200);
      const detachIdx = statements.findIndex((s) => collapseStmt(s).startsWith('UPDATE security_scans SET'));
      const flipIdx = statements.indexOf('UPDATE devices');
      expect(detachIdx).toBeGreaterThan(-1);
      expect(flipIdx).toBeGreaterThan(detachIdx);
      const detach = collapseStmt(statements[detachIdx]!);
      // Every sweep scan of the device loses its sweep pointer ...
      expect(detach).toContain('sweep_id = NULL');
      expect(detach).toMatch(/WHERE device_id = .* AND sweep_id IS NOT NULL/);
      // ... and only a still-queued one is cancelled; running keeps its status
      // (a delivered command's result still ingests in the new org).
      expect(detach).toContain("status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END");
      expect(detach).toContain("completed_at = CASE WHEN status = 'queued' THEN now() ELSE completed_at END");
    });

    it('#4596/#5783: defers the three ticket/org composite FKs BY NAME as the first statement', async () => {
      rigMove();
      const { statements } = rigTransactionSuccess();

      const response = await postMove();

      expect(response.status).toBe(200);
      expect(statements.shift()).toContain('FROM device_network_isolations');
      expect(statements[0]).toBe(
        'SET CONSTRAINTS time_entries_ticket_org_fk, ticket_parts_ticket_org_fk, assist_requests_ticket_org_fk, ticket_checklist_items_ticket_org_fk, ticket_external_refs_ticket_org_fk, partner_api_idempotency_keys_ticket_org_fk, ticket_approval_requests_ticket_org_fk, ticket_links_source_org_fk, ticket_links_target_org_fk, tickets_org_partner_fk, tickets_merged_into_org_fk DEFERRED',
      );
      expect(statements.some((s) => /SET CONSTRAINTS ALL/i.test(s))).toBe(false);
    });

    it('refuses a cross-partner move with open PSA ticketing work as a 409', async () => {
      rigMove();
      const { statements } = rigTransactionSuccess();
      executeResultFor = text => text.includes('psa_ticket_mappings') ? [{ openMappings: 1 }] : null;
      const response = await postMove();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'PSA_TICKETING_OPEN', error: expect.stringContaining('PSA ticketing'),
      });
      expect(statements).not.toContain('UPDATE devices');
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
    });

    it('#5573 W02: refuses with 409 DELIVERABLE_TICKET_PINNED when a ticket on the device is a deliverable work item', async () => {
      rigMove();
      const { statements, updatedTables, pinSelectWheres } = rigTransactionSuccess();
      pinnedOccurrenceRows = [{ id: 'occ-1' }];

      const response = await postMove();

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'DELIVERABLE_TICKET_PINNED' });
      const pinQuery = new PgDialect().sqlToQuery(pinSelectWheres[0] as Parameters<PgDialect['sqlToQuery']>[0]);
      expect(pinQuery.sql).toContain('"service_deliverable_occurrences"."org_id" =');
      expect(pinQuery.params).toEqual([DEVICE_ID, SOURCE_ORG]);
      // Nothing was written: the refusal precedes the org flip and every rewrite.
      expect(updatedTables).toEqual([]);
      expect(statements.some((s) => s === 'UPDATE devices')).toBe(false);
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
    });

    it('returns a stable 409 for the typed preflight conflict and records only its stable code', async () => {
      rigMove();
      rigTransactionSuccess();
      pamGuardMock.mockRejectedValue(new PamDeviceMoveBlockedError());

      const response = await postMove();

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'Device organization move is blocked because durable PAM lifecycle evidence exists',
        code: 'PAM_DEVICE_MOVE_BLOCKED',
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
      expect(schedulePeripheralPolicyDeviceMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(vi.mocked(writeRouteAudit).mock.calls[0]![1]).toMatchObject({
        orgId: SOURCE_ORG,
        action: 'device.move_org.failed',
        details: { code: 'PAM_DEVICE_MOVE_BLOCKED' },
      });
    });

    it('maps only the exact database trigger race to the stable 409', async () => {
      rigMove();
      rigTransactionSuccess(undefined, Object.assign(new Error('guard race'), {
        code: '23514',
        constraint_name: 'devices_pam_history_move_guard',
      }));

      const response = await postMove();

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'Device organization move is blocked because durable PAM lifecycle evidence exists',
        code: 'PAM_DEVICE_MOVE_BLOCKED',
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
      expect(schedulePeripheralPolicyDeviceMock).not.toHaveBeenCalled();
    });

    it('W6 (#8208): an open PAM actuation with transfer on is a stable 409 PAM_DEVICE_MOVE_ACTIVE', async () => {
      rigMove();
      rigTransactionSuccess();
      pamGuardMock.mockRejectedValue(new PamDeviceMoveActiveError());

      const response = await postMove();

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'Device organization move is blocked until its PAM elevation sessions finish cleanup',
        code: 'PAM_DEVICE_MOVE_ACTIVE',
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
      expect(vi.mocked(writeRouteAudit).mock.calls[0]![1]).toMatchObject({
        action: 'device.move_org.failed',
        details: { code: 'PAM_DEVICE_MOVE_ACTIVE' },
      });
    });

    it('W6 (#8208): the open-actuation trigger race maps to PAM_DEVICE_MOVE_ACTIVE', async () => {
      rigMove();
      rigTransactionSuccess(undefined, Object.assign(new Error('guard race'), {
        code: '23514',
        constraint_name: 'devices_pam_open_actuation_move_guard',
      }));

      const response = await postMove();

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'PAM_DEVICE_MOVE_ACTIVE' });
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    it('keeps unrelated 23514 errors on the generic failure path', async () => {
      rigMove();
      const unrelated = Object.assign(new Error('other check'), {
        code: '23514',
        constraint_name: 'some_other_constraint',
      });
      rigTransactionSuccess(undefined, unrelated);

      const response = await postMove();

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Failed to move device between organizations' });
      expect(captureExceptionMock).toHaveBeenCalledWith(unrelated, expect.anything());
      expect(requestDeviceGroupReevaluationAfterCommitMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
      expect(schedulePeripheralPolicyDeviceMock).not.toHaveBeenCalled();
      expect(invalidateDevicePolicyCachesMock).not.toHaveBeenCalled();
    });
  });

  // ── Multi-currency guard (#3776, Task 13) ────────────────────────────────
  describe('ticket currency guard', () => {
    const postBody = (extra: Record<string, unknown> = {}) => ({
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID, ...extra }),
    });
    const crossCurrencyOrgs = [
      { id: SOURCE_ORG, partnerId: 'partner-1', name: 'Alpha', currencyCode: 'USD' },
      { id: TARGET_ORG, partnerId: 'partner-1', name: 'Beta', currencyCode: 'EUR' },
    ];

    it('runs the guard over the device\'s tickets after the tickets UPDATE and before the time_entries rewrite', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      const { statements, updatedTables } = rigTransactionSuccess();
      guardMock.mockResolvedValue({ sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 0, accepted: false });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(200);

      expect(guardMock).toHaveBeenCalledTimes(1);
      expect(guardMock.mock.calls[0]![1]).toEqual({
        ticketIds: [BOUND_TICKET_ID],
        sourceCurrency: 'USD',
        targetCurrency: 'EUR',
        targetOrgName: 'Beta',
        acceptCurrencyMismatch: false,
      });

      // Lock order: `tickets` is rewritten by the denormalized loop BEFORE the
      // guard's ticket lookup, and the time_entries/ticket_parts rewrites come
      // AFTER it (tickets → time_entries → ticket_parts).
      const selectIdx = statements.findIndex((s) => s.startsWith('SELECT tickets.id'));
      const ticketsUpdateIdx = statements.findIndex((s) => s.startsWith('UPDATE tickets '));
      const timeEntriesIdx = statements.findIndex((s) => s.startsWith('UPDATE time_entries '));
      const partsIdx = statements.findIndex((s) => s.startsWith('UPDATE ticket_parts '));
      expect(ticketsUpdateIdx).toBeGreaterThanOrEqual(0);
      expect(ticketsUpdateIdx).toBeLessThan(selectIdx);
      expect(selectIdx).toBeLessThan(timeEntriesIdx);
      expect(timeEntriesIdx).toBeLessThan(partsIdx);
      expect(updatedTables).toContain('tickets');

      // Not accepted → no audit flag.
      const sourceAudit = vi.mocked(writeRouteAudit).mock.calls.find((c) => (c[1] as any).action === 'device.move_org.source')![1] as any;
      expect(sourceAudit.details).not.toHaveProperty('currencyMismatchAccepted');
    });

    it('rewrites ticket_alert_links AFTER ticket_parts, matching moveTicketOrg (#4657)', async () => {
      // #4657: this path used to take ticket_alert_links BEFORE
      // time_entries/ticket_parts while moveTicketOrg took it after, and the
      // two select overlapping rows — a ticket_alert_links row joining ticket
      // X to an alert on device D is reached by a device-move of D and by a
      // concurrent moveTicketOrg(X). Opposite order = 40P01 on an admin
      // action. Asserted on the real statement stream, not just the list, so
      // moving the UPDATE without touching CUSTOM_ORG_REWRITE_TABLES is
      // caught here rather than in production.
      //
      // The currency guard is mocked for this whole file, so its own
      // `FOR UPDATE` selects never reach the statement stream — only four of
      // the six hand-written UPDATEs are being ordered here (ticket_outbox's
      // position relative to ticket_attachments, and ticket_email_links'
      // position relative to ticket_attachments, are asserted separately
      // below).
      // Cross-currency orgs are used so the guard resolves rather than
      // short-circuits, putting the statements in the same positions they
      // occupy on a real move; the real guard's lock order is covered by
      // ticketMoveCurrencyGuard.test.ts.
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      const { statements } = rigTransactionSuccess();
      guardMock.mockResolvedValue({ sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 0, accepted: false });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(200);

      const idx = (prefix: string) => statements.findIndex((s) => s.startsWith(prefix));
      const timeEntriesIdx = idx('UPDATE time_entries ');
      const partsIdx = idx('UPDATE ticket_parts ');
      const linksIdx = idx('UPDATE ticket_alert_links ');
      const requestsIdx = idx('UPDATE assist_requests ');
      const attachmentsIdx = idx('UPDATE ticket_attachments ');

      // Every index must be found first: findIndex returns -1 for a missing
      // statement, and -1 would satisfy the `toBeLessThan` chain below while
      // actually meaning the rewrite was deleted.
      expect(timeEntriesIdx, 'the time_entries rewrite went missing').toBeGreaterThanOrEqual(0);
      expect(partsIdx, 'the ticket_parts rewrite went missing').toBeGreaterThanOrEqual(0);
      expect(linksIdx, 'the ticket_alert_links rewrite went missing').toBeGreaterThanOrEqual(0);
      expect(requestsIdx).toBeGreaterThanOrEqual(0);
      expect(attachmentsIdx, 'the ticket_attachments rewrite went missing').toBeGreaterThanOrEqual(0);

      // Pairwise, matching the idiom already used for the tickets/time_entries
      // ordering above: time_entries -> ticket_parts -> ticket_alert_links ->
      // ticket_attachments, the same order moveTicketOrg uses (#4657).
      expect(timeEntriesIdx, 'time_entries must precede ticket_parts').toBeLessThan(partsIdx);
      expect(partsIdx, 'ticket_parts must precede ticket_alert_links (#4657)').toBeLessThan(linksIdx);
      expect(linksIdx).toBeLessThan(requestsIdx);
      expect(requestsIdx).toBeLessThan(attachmentsIdx);
    });

    it('409s with code + details when the guard blocks — no Sentry capture, no failed-move audit, no WS disconnect', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();
      const details = { sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 1, accepted: false, blockedByCurrency: [{ currencyCode: 'USD', timeEntries: 0, parts: 1 }] };
      guardMock.mockRejectedValue(new TicketMoveCurrencyBlockedError('Cannot move: stranded money', details));

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'Cannot move: stranded money',
        code: 'TICKET_MOVE_CURRENCY_BLOCKED',
        details,
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
    });

    it('409s with code + details when a ticket has a pending customer approval request (#4617) — no Sentry, no failed-move audit', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();
      approvalGuardMock.mockRejectedValueOnce(new TicketMoveApprovalPendingError({ pendingApprovalRequests: 2 }));

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'APPROVAL_REQUEST_PENDING', details: { pendingApprovalRequests: 2 } });
      expect(hourBlockGuardMock).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('409s with code + details when block-drawn time blocks the move (#8181) — no Sentry, no failed-move audit', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();
      hourBlockGuardMock.mockRejectedValueOnce(new TicketMoveHourBlockError({ drawnTimeEntries: 3 }));

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: '3 time entries were drawn from a block of prepaid hours and cannot move to another organization',
        code: 'HOUR_BLOCK_DRAWN_TIME',
        details: { drawnTimeEntries: 3 },
      });
      expect(guardMock).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
    });

    it('403s acceptCurrencyMismatch:true without invoices:write before touching the DB', async () => {
      setAuth({ permissions: [{ resource: 'devices', action: 'write' }, { resource: 'organizations', action: 'write' }] });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody({ acceptCurrencyMismatch: true }));
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/invoices:write/);
      expect(db.select).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(guardMock).not.toHaveBeenCalled();
    });

    it('acceptCurrencyMismatch:false never needs invoices:write', async () => {
      setAuth({ permissions: [{ resource: 'devices', action: 'write' }, { resource: 'organizations', action: 'write' }] });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody({ acceptCurrencyMismatch: false }));
      expect(res.status).toBe(200);
      expect(guardMock.mock.calls[0]![1]).toMatchObject({ acceptCurrencyMismatch: false });
    });

    it('with invoices:write, acceptCurrencyMismatch:true reaches the guard and the accepted counts land in both audit rows', async () => {
      setAuth({ permissions: [
        { resource: 'devices', action: 'write' },
        { resource: 'organizations', action: 'write' },
        { resource: 'invoices', action: 'write' },
      ] });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows: crossCurrencyOrgs, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();
      const accepted = { sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 2, unbilledParts: 1, accepted: true };
      guardMock.mockResolvedValue(accepted);

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody({ acceptCurrencyMismatch: true }));
      expect(res.status).toBe(200);
      expect(guardMock.mock.calls[0]![1]).toMatchObject({ acceptCurrencyMismatch: true });

      expect(writeRouteAudit).toHaveBeenCalledTimes(2);
      for (const call of vi.mocked(writeRouteAudit).mock.calls) {
        expect((call[1] as any).details).toMatchObject({ currencyMismatchAccepted: accepted });
      }
    });

    it('400s a non-boolean acceptCurrencyMismatch', async () => {
      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody({ acceptCurrencyMismatch: 'yes' }));
      expect(res.status).toBe(400);
    });
  });

  describe('org vanished at the in-transaction SHARE barrier (#3778 finding 7)', () => {
    const postBody = () => ({
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
    });
    const orgRows = [
      { id: SOURCE_ORG, partnerId: 'partner-1', name: 'Alpha' },
      { id: TARGET_ORG, partnerId: 'partner-1', name: 'Beta' },
    ];

    it('404s "Target organization not found" instead of a TypeError 500', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();
      barrierMissingOrgIds.add(TARGET_ORG);

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Target organization not found' });
      // A row deleted under us is not an exception: no Sentry, and the move
      // rolled back so the guard must never have run.
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(guardMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
    });

    it('500s "Source organization not found" (mirrors the pre-transaction check)', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({ orgRows, siteRow: { id: TARGET_SITE } });
      rigTransactionSuccess();
      barrierMissingOrgIds.add(SOURCE_ORG);

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, postBody());
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Source organization not found' });
      expect(guardMock).not.toHaveBeenCalled();
    });
  });

  describe('holding-org one-way guard', () => {
    it.each([
      ['into a holding org', { source: 'customer', target: 'unassigned_pool' }, 'POOL_ENTRY_FORBIDDEN'],
      ['out of a holding org', { source: 'unassigned_pool', target: 'customer' }, 'POOL_EXIT_REQUIRES_ASSIGNMENT'],
    ] as const)('refuses a move %s with 409 before any transaction', async (_label, types, code) => {
      setAuth({ scope: 'system' });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1', type: types.source },
          { id: TARGET_ORG, partnerId: 'partner-1', type: types.target },
        ],
        siteRow: { id: TARGET_SITE },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
    });
  });

  describe('rejection paths', () => {
    it('returns 404 when the device is not found', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(null);
      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(404);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('returns 403 when caller cannot access the target org', async () => {
      setAuth({ canAccessOrg: (id: string) => id === SOURCE_ORG });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('returns 403 on a cross-partner move from a partner-scoped caller', async () => {
      setAuth({
        scope: 'partner',
        canAccessOrg: (id: string) => id === SOURCE_ORG || id === OTHER_PARTNER_TARGET_ORG,
      });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: OTHER_PARTNER_TARGET_ORG, partnerId: 'partner-OTHER' },
        ],
        siteRow: { id: TARGET_SITE },
      });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(403);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('allows a cross-partner move when the caller has system scope', async () => {
      setAuth({ scope: 'system', canAccessOrg: () => true });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: OTHER_PARTNER_TARGET_ORG, partnerId: 'partner-OTHER' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      rigTransactionSuccess({ ...SAMPLE_DEVICE, orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);
    });

    it('clears and audits a partner-A assignee after moving tickets to partner B in the same transaction', async () => {
      setAuth({ scope: 'system', canAccessOrg: () => true });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-A' },
          { id: OTHER_PARTNER_TARGET_ORG, partnerId: 'partner-B' },
        ],
        siteRow: { id: TARGET_SITE },
        assigneeRow: { id: 'tech-A', partnerId: 'partner-A', status: 'active', email: 'tech@example.com' },
      });
      executeResultFor = (stmt) => stmt.startsWith('UPDATE tickets SET org_id =')
        ? [{ id: BOUND_TICKET_ID }] : null;
      const { statements, ticketWrites } = rigTransactionSuccess(
        { ...SAMPLE_DEVICE, orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE },
        undefined,
        { id: BOUND_TICKET_ID, orgId: OTHER_PARTNER_TARGET_ORG, partnerId: 'partner-B', deviceId: DEVICE_ID, assignedTo: 'tech-A' },
      );

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);
      expect(ticketWrites.find((write) => write.table === tickets)?.values).toEqual({ assignedTo: null, updatedAt: expect.any(Date) });
      expect(ticketWrites).toContainEqual({ table: ticketComments, values: expect.objectContaining({
        ticketId: BOUND_TICKET_ID, commentType: 'assignment', oldValue: 'tech-A', newValue: null,
      }) });
      expect(ticketWrites).toContainEqual({ table: ticketOutbox, values: expect.objectContaining({
        orgId: OTHER_PARTNER_TARGET_ORG, ticketId: BOUND_TICKET_ID, eventType: 'ticket.assigned',
        // The actor rides the row like assignTicket's, so a webhook reads actorPrincipalId.
        payload: expect.objectContaining({ assigneeId: null, actorUserId: 'user-1', actorPrincipalId: null }),
      }) });
      expect(ticketWrites).toContainEqual({ table: auditLogs, values: expect.objectContaining({
        orgId: OTHER_PARTNER_TARGET_ORG, actorId: 'user-1', action: 'ticket.assign', resourceId: BOUND_TICKET_ID,
        details: { from: 'tech-A', to: null, reason: 'assignee_no_longer_eligible' },
      }) });
      expect(statements.indexOf('CLEAR ticket assignee')).toBeGreaterThan(
        statements.findIndex((s) => collapseStmt(s).startsWith('UPDATE tickets SET org_id =')),
      );
    });

    it('restamps moved tickets from the live target partner and defers the composite FK', async () => {
      setAuth({ scope: 'system', canAccessOrg: () => true });
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: OTHER_PARTNER_TARGET_ORG, partnerId: 'partner-OTHER' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      const { statements } = rigTransactionSuccess({
        ...SAMPLE_DEVICE, orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE,
      });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: OTHER_PARTNER_TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(200);
      expect(statements.map(collapseStmt)).toContain(
        `UPDATE tickets SET org_id = ${OTHER_PARTNER_TARGET_ORG}::uuid, partner_id = (SELECT partner_id FROM organizations WHERE id = ${OTHER_PARTNER_TARGET_ORG}::uuid) WHERE device_id = ${DEVICE_ID}::uuid RETURNING id`,
      );
      const deferIndex = statements.findIndex((s) => /SET CONSTRAINTS .*tickets_org_partner_fk.*DEFERRED/.test(s));
      expect(deferIndex).toBeGreaterThanOrEqual(0);
      expect(deferIndex).toBeLessThan(statements.indexOf('UPDATE devices'));
    });

    it('returns 400 when the target site does not belong to the target org', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: null,
      });

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('returns 400 when the target org equals the source org', async () => {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);

      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: SOURCE_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('returns 400 for malformed UUIDs in the body', async () => {
      const res = await app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: 'not-a-uuid', siteId: TARGET_SITE, stepUpGrant: GRANT_ID }),
      });
      expect(res.status).toBe(400);
    });
  });

  // ── #10119: uppercase uuids in the path AND the body ─────────────────────
  describe('#10119 canonical ids', () => {
    // Hex LETTERS throughout. The ids this file already defines are digit-only,
    // so `toUpperCase()` on them is a no-op and a case test built on them would
    // pass against unfixed code — the trap *Quality review* rule 7 names.
    const HEX_DEVICE = 'abcdef12-3456-4789-8abc-def012345678';
    const HEX_SOURCE_ORG = 'bcdef123-4567-4890-9bcd-ef0123456789';
    const HEX_TARGET_ORG = 'cdef1234-5678-4901-abcd-f01234567890';
    const HEX_TARGET_SITE = 'def12345-6789-4012-bcde-012345678901';

    function rigHexMove() {
      // The default mock only grants the digit-only orgs above.
      setAuth({ canAccessOrg: (id: string) => id === HEX_SOURCE_ORG || id === HEX_TARGET_ORG });
      deviceBarrierOrgId = HEX_SOURCE_ORG;
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue({
        ...SAMPLE_DEVICE,
        id: HEX_DEVICE,
        orgId: HEX_SOURCE_ORG,
      } as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: HEX_SOURCE_ORG, partnerId: 'partner-1' },
          { id: HEX_TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: HEX_TARGET_SITE },
      });
      return rigTransactionSuccess({
        ...SAMPLE_DEVICE, id: HEX_DEVICE, orgId: HEX_TARGET_ORG, siteId: HEX_TARGET_SITE,
      });
    }

    it('moves on an uppercase path id and uppercase body ids, binding and auditing the canonical ones', async () => {
      const { deviceUpdateSets } = rigHexMove();

      const res = await app.request(`/devices/${HEX_DEVICE.toUpperCase()}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: HEX_TARGET_ORG.toUpperCase(),
          siteId: HEX_TARGET_SITE.toUpperCase(),
          stepUpGrant: GRANT_ID,
        }),
      });

      expect(res.status).toBe(200);

      // The grant the console minted is bound to the canonical ids, so the
      // route must hash those and not the caller's spelling.
      const binding = expect.objectContaining({
        resourceDigest: moveOrgResourceDigest({
          deviceId: HEX_DEVICE,
          targetOrgId: HEX_TARGET_ORG,
          targetSiteId: HEX_TARGET_SITE,
          acceptCurrencyMismatch: false,
        }),
      });
      expect(validateStepUpGrant).toHaveBeenCalledWith(GRANT_ID, binding);
      expect(consumeStepUpGrant).toHaveBeenCalledWith(GRANT_ID, binding);

      // The write, the post-commit work and the audit rows all use one spelling.
      expect(deviceUpdateSets[0]).toMatchObject({ orgId: HEX_TARGET_ORG, siteId: HEX_TARGET_SITE });
      expect(schedulePeripheralPolicyDeviceMock).toHaveBeenCalledWith(HEX_DEVICE, 'device_org_changed');
      const auditRows = vi.mocked(writeRouteAudit).mock.calls.map((call) => call[1] as any);
      expect(auditRows).toHaveLength(2);
      for (const row of auditRows) {
        expect(row.resourceId).toBe(HEX_DEVICE);
        expect(row.details).toMatchObject({ targetOrgId: HEX_TARGET_ORG, targetSiteId: HEX_TARGET_SITE });
      }
    });

    it('still refuses a move to the device\'s own org when that org is spelled in upper case', async () => {
      // The same-org guard is a JS `===` against `device.orgId`, so without
      // canonicalising the body id an uppercase spelling of the source org
      // walks straight past it.
      rigHexMove();
      const res = await app.request(`/devices/${HEX_DEVICE}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: HEX_SOURCE_ORG.toUpperCase(),
          siteId: HEX_TARGET_SITE,
          stepUpGrant: GRANT_ID,
        }),
      });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  // ── device move-org step-up (spec 2026-09-18 W01) ────────────────────────
  describe('step-up gate', () => {
    function rigMove() {
      vi.mocked(getDeviceWithOrgAndSiteCheck).mockResolvedValue(SAMPLE_DEVICE as never);
      rigOrgAndSiteSelects({
        orgRows: [
          { id: SOURCE_ORG, partnerId: 'partner-1' },
          { id: TARGET_ORG, partnerId: 'partner-1' },
        ],
        siteRow: { id: TARGET_SITE },
      });
      return rigTransactionSuccess();
    }
    const move = (body: Record<string, unknown> = { orgId: TARGET_ORG, siteId: TARGET_SITE, stepUpGrant: GRANT_ID }) =>
      app.request(`/devices/${DEVICE_ID}/move-org`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const expectedBinding = () => ({
      userId: 'user-1',
      operation: 'device_move_org',
      authEpoch: 1,
      mfaEpoch: 1,
      sid: 'sid-1',
      resourceDigest: moveOrgResourceDigest({ deviceId: DEVICE_ID, targetOrgId: TARGET_ORG, targetSiteId: TARGET_SITE, acceptCurrencyMismatch: false }),
    });

    it('runs with ENABLE_2FA true (precondition for every case below)', async () => {
      const { ENABLE_2FA } = await import('../auth/schemas');
      expect(ENABLE_2FA).toBe(true);
    });

    it.each([[true], [false]])('denies an api_key principal with ENABLE_2FA=%s before any lookup, with no state change', async (twoFactorOn) => {
      enable2faState.value = twoFactorOn;
      setAuth({ principalKind: 'api_key' });
      rigMove();
      const res = await move();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Interactive user session required' });
      expect(getDeviceWithOrgAndSiteCheck).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('denies with no step-up grant after preflight, with no transaction and no failed-move audit', async () => {
      rigMove();
      const res = await move({ orgId: TARGET_ORG, siteId: TARGET_SITE });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('denies a stale or mismatched grant indistinguishably from a missing one', async () => {
      rigMove();
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(false);
      const res = await move();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
      expect(validateStepUpGrant).toHaveBeenCalledWith(GRANT_ID, expectedBinding());
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('binds acceptCurrencyMismatch into the grant digest', async () => {
      rigMove();
      vi.mocked(validateStepUpGrant).mockResolvedValueOnce(false);
      await move({ orgId: TARGET_ORG, siteId: TARGET_SITE, acceptCurrencyMismatch: true, stepUpGrant: GRANT_ID });
      expect(validateStepUpGrant).toHaveBeenCalledWith(GRANT_ID, expect.objectContaining({
        resourceDigest: moveOrgResourceDigest({ deviceId: DEVICE_ID, targetOrgId: TARGET_ORG, targetSiteId: TARGET_SITE, acceptCurrencyMismatch: true }),
      }));
    });

    it('answers 503 when the session carries no sid (cannot bind a grant)', async () => {
      setAuth({ sid: undefined });
      rigMove();
      const res = await move();
      expect(res.status).toBe(503);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('answers 503 when the live epochs cannot be read (cannot bind a grant)', async () => {
      const { getUserEpochs } = await import('../../services/authEpochs');
      vi.mocked(getUserEpochs).mockResolvedValueOnce(null);
      rigMove();
      const res = await move();
      expect(res.status).toBe(503);
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });

    /**
     * The move transaction ends in a detected deadlock on its first `n`
     * attempts: the engine runs (and consumes the grant), then the attempt is
     * rolled back with SQLSTATE 40P01, as Postgres does to a deadlock victim.
     */
    function deadlockFirstAttempts(n: number) {
      let attempts = 0;
      const attempt = async (...args: Parameters<typeof db.transaction>) => {
        attempts += 1;
        // A fresh transaction recorder per attempt (it replaces the mock), as
        // each real attempt is a new savepoint.
        rigTransactionSuccess();
        const fresh = vi.mocked(db.transaction).getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
        vi.mocked(db.transaction).mockImplementation(attempt as never);
        const result = await fresh(...args);
        if (attempts <= n) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        return result;
      };
      vi.mocked(db.transaction).mockImplementation(attempt as never);
      return () => attempts;
    }

    it('retries a move that lost a deadlock and commits it, consuming the grant once', async () => {
      rigMove();
      const attempts = deadlockFirstAttempts(1);
      const res = await move();
      expect(res.status).toBe(200);
      expect(attempts()).toBe(2);
      // The actor is re-checked in every attempt; the single-use grant is spent once.
      expect(lockActorAssurance).toHaveBeenCalledTimes(2);
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      // Post-commit work and audit run once, for the attempt that committed.
      expect(schedulePeripheralPolicyDeviceMock).toHaveBeenCalledTimes(1);
      expect(requestDeviceGroupReevaluationAfterCommitMock).toHaveBeenCalledTimes(1);
      const actions = vi.mocked(writeRouteAudit).mock.calls.map((c) => c[1].action);
      expect(actions.sort()).toEqual(['device.move_org.source', 'device.move_org.target']);
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    it('answers the busy conflict, not a 500, when every attempt loses a deadlock', async () => {
      rigMove();
      const attempts = deadlockFirstAttempts(Number.POSITIVE_INFINITY);
      const res = await move();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'Device is busy: another operation is currently modifying it. Try again in a moment.',
      });
      expect(attempts()).toBe(3);
      expect(consumeStepUpGrant).toHaveBeenCalledTimes(1);
      expect(schedulePeripheralPolicyDeviceMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(vi.mocked(writeRouteAudit).mock.calls.map((c) => c[1].action)).toEqual([]);
    });

    it('does not retry a move that failed for another reason', async () => {
      rigMove();
      rigTransactionSuccess(undefined, Object.assign(new Error('other check'), { code: '23514', constraint_name: 'some_other_constraint' }));
      const res = await move();
      expect(res.status).toBe(500);
      expect(vi.mocked(db.transaction)).toHaveBeenCalledTimes(1);
    });

    it('moves with a valid grant: locks the actor, consumes with the exact binding BEFORE the org locks, and audits stepUp: grant', async () => {
      const rig = rigMove();
      // lockActorAssurance / consumeStepUpGrant are mocks that issue no SQL, so
      // they write a marker into the SAME statement log the tx recorder uses —
      // that makes their position against the org FOR SHARE barrier and the
      // UPDATEs directly assertable.
      vi.mocked(lockActorAssurance).mockImplementationOnce(async () => {
        rig.statements.push('LOCK users FOR share (actor)');
        return true;
      });
      vi.mocked(consumeStepUpGrant).mockImplementationOnce(async () => {
        rig.statements.push('CONSUME step-up grant');
        return true;
      });
      const res = await move();
      expect(res.status).toBe(200);
      expect(lockActorAssurance).toHaveBeenCalledTimes(1);
      expect(vi.mocked(lockActorAssurance).mock.calls[0]![0]).toBe(rig.tx());
      expect(consumeStepUpGrant).toHaveBeenCalledWith(GRANT_ID, expectedBinding());

      const actorLock = rig.statements.indexOf('LOCK users FOR share (actor)');
      const consume = rig.statements.indexOf('CONSUME step-up grant');
      const firstOrgShare = rig.statements.findIndex((s) => s.startsWith('SELECT organizations FOR share'));
      const firstUpdate = rig.statements.findIndex((s) => s.startsWith('UPDATE'));
      expect(actorLock).toBeGreaterThanOrEqual(0);
      expect(firstOrgShare).toBeGreaterThanOrEqual(0);
      expect(firstUpdate).toBeGreaterThanOrEqual(0);
      // users(actor) -> grant consume -> organizations(asc) -> writes.
      expect(actorLock).toBeLessThan(consume);
      expect(consume).toBeLessThan(firstOrgShare);
      expect(firstOrgShare).toBeLessThan(firstUpdate);

      const details = vi.mocked(writeRouteAudit).mock.calls.find((c) => c[1].action === 'device.move_org.source')![1].details as Record<string, unknown>;
      expect(details.stepUp).toBe('grant');
    });

    it('a grant burned by a racing request aborts the transaction with 403 and no failed-move audit or Sentry', async () => {
      const rig = rigMove();
      vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(false);
      const res = await move();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
      expect(rig.statements.filter((s) => s.startsWith('UPDATE'))).toEqual([]);
      expect(writeRouteAudit).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(disconnectAgent).not.toHaveBeenCalled();
    });

    it('a lost actor lock (factor reset between validate and write) aborts the same way', async () => {
      const rig = rigMove();
      vi.mocked(lockActorAssurance).mockResolvedValueOnce(false);
      const res = await move();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(rig.statements.filter((s) => s.startsWith('UPDATE'))).toEqual([]);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('skips the grant requirement when ENABLE_2FA is off and records stepUp: disabled_2fa', async () => {
      enable2faState.value = false;
      rigMove();
      const res = await move({ orgId: TARGET_ORG, siteId: TARGET_SITE });
      expect(res.status).toBe(200);
      expect(validateStepUpGrant).not.toHaveBeenCalled();
      expect(consumeStepUpGrant).not.toHaveBeenCalled();
      expect(lockActorAssurance).not.toHaveBeenCalled();
      const details = vi.mocked(writeRouteAudit).mock.calls.find((c) => c[1].action === 'device.move_org.target')![1].details as Record<string, unknown>;
      expect(details.stepUp).toBe('disabled_2fa');
    });
  });
});
