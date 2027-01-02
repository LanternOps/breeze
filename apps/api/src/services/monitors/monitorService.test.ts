import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { monitorConversions, monitorDefinitions, networkMonitors } from '../../db/schema';

// Every assertion below fails BEFORE any DB work (ownership and shape checks
// run first, deliberately), so the db module only needs to exist.
// importOriginal spread: the module also exports the DB-context helpers
// (runOutsideDbContext, withDbAccessContext) that commandQueue captures at
// import time through automationRuntime -> scriptDispatch.
//
// Hoisted so update/delete tests below can point `select` at a specific
// "existing row" per test (getMonitorDefinition reads through it) while
// `transaction` stays a trap: every guard-clause path exercised here throws
// before a real write would happen.
const { dbMock } = vi.hoisted(() => ({
  dbMock: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(async () => {
      throw new Error('transaction should not be reached in these cases');
    }),
  },
}));

const { channelCheckMock } = vi.hoisted(() => ({ channelCheckMock: vi.fn(async () => undefined) }));
vi.mock('../delivery/routingRuleWrites', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delivery/routingRuleWrites')>()),
  assertChannelsWritable: channelCheckMock,
}));

// Live role rows behind codeAuthorityForToolCaller. Default: full access, so
// suites that do not exercise the code-running rule are unaffected by it.
const { permsMock } = vi.hoisted(() => ({ permsMock: vi.fn() }));
vi.mock('../permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions')>()),
  getUserPermissions: permsMock,
}));

vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  db: dbMock,
}));

import {
  createMonitorDefinition,
  updateMonitorDefinition,
  deleteMonitorDefinition,
  getMonitorDefinition,
  listMonitorDefinitions,
  listMonitorDefinitionsPage,
  MonitorHasDependentsError,
  MonitorOwnershipError,
  MonitorValidationError,
  MonitorNotFoundError,
  setMonitorDefinitionEnabled,
} from './monitorService';
import * as monitorCompiler from './monitorCompiler';
import type { AuthContext } from '../../middleware/auth';
import type { CreateMonitorDefinitionInput, UpdateMonitorDefinitionInput } from '@breeze/shared';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTNER = '44444444-4444-4444-8444-444444444444';

/** The `FOR UPDATE` read of the stored row in the transaction of an update. */
const lockedRead = (row: Record<string, unknown>) =>
  vi.fn(() => ({ from: () => ({ where: () => ({ for: async () => [row] }) }) }));

/**
 * Hard reset, not just `vi.clearAllMocks()` (which only clears call history —
 * it does NOT remove a `mockReturnValue`/`mockImplementation` set by a
 * previous test). Without this, a test that forgets to set up `select` (or a
 * future test that reorders/interleaves with `mockExisting` calls below)
 * would silently observe the PREVIOUS test's stale existing-row / transaction
 * stub instead of failing loudly — exactly the "shared mock state leaking
 * between cases" shape. `mockReset()` drops the implementation back to
 * "returns undefined", so a test that depends on `select` without calling
 * `mockExisting` fails fast (a TypeError on destructuring) rather than
 * quietly reusing someone else's row.
 */
beforeEach(() => {
  permsMock.mockReset();
  permsMock.mockResolvedValue({ permissions: [{ resource: '*', action: '*' }], partnerId: PARTNER, orgId: ORG, roleId: 'r', scope: 'organization' });
  dbMock.select.mockReset();
  dbMock.insert.mockReset();
  dbMock.update.mockReset();
  dbMock.delete.mockReset();
  dbMock.transaction.mockReset();
  dbMock.transaction.mockImplementation(async () => {
    throw new Error('transaction should not be reached in these cases');
  });
});

function auth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: 'user',
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: null,
    partnerId: PARTNER,
    orgId: ORG,
    scope: 'organization',
    accessibleOrgIds: [ORG],
    partnerOrgAccess: null,
    orgCondition: () => undefined,
    canAccessOrg: (orgId: string) => orgId === ORG,
    ...overrides,
  } as unknown as AuthContext;
}

function input(overrides: Partial<CreateMonitorDefinitionInput> = {}): CreateMonitorDefinitionInput {
  return {
    ownerScope: 'organization',
    name: 'CPU high',
    kind: 'cpu',
    enabled: true,
    condition: { operator: 'gt', value: 90 },
    severity: 'high',
    cooldownMinutes: 5,
    autoResolve: false,
    responses: [],
    deliveryMode: 'inherit',
    deliveryChannelIds: [],
    recurrenceActions: [],
    pauseResponsesOnEscalation: true,
    ...overrides,
  } as CreateMonitorDefinitionInput;
}

describe('monitorService ownership + validation (#5289)', () => {
  it('an org-scoped caller cannot create a partner-wide monitor', async () => {
    await expect(
      createMonitorDefinition(input({ ownerScope: 'partner' }), auth()),
    ).rejects.toBeInstanceOf(MonitorOwnershipError);
  });

  it('a partner-scoped caller without full org access cannot create a partner-wide monitor', async () => {
    await expect(
      createMonitorDefinition(
        input({ ownerScope: 'partner' }),
        auth({ scope: 'partner', partnerOrgAccess: 'selected' }),
      ),
    ).rejects.toBeInstanceOf(MonitorOwnershipError);
  });

  it('a caller cannot create a monitor in an org it cannot access', async () => {
    await expect(
      createMonitorDefinition(
        input({ orgId: '33333333-3333-4333-8333-333333333333' }),
        auth(),
      ),
    ).rejects.toBeInstanceOf(MonitorOwnershipError);
  });

  it('rejects a condition that does not match the kind', async () => {
    await expect(
      createMonitorDefinition(input({ condition: { withinDays: 14 } }), auth()),
    ).rejects.toBeInstanceOf(MonitorValidationError);
  });

  it('rejects an out-of-range condition value', async () => {
    await expect(
      createMonitorDefinition(input({ condition: { operator: 'gt', value: 900 } }), auth()),
    ).rejects.toBeInstanceOf(MonitorValidationError);
  });

  it('rejects an ai_triage response with no ai agent', async () => {
    await expect(
      createMonitorDefinition(
        input({ responses: [{ type: 'ai_triage' }] as CreateMonitorDefinitionInput['responses'] }),
        auth(),
      ),
    ).rejects.toBeInstanceOf(MonitorValidationError);
  });
});

const ESCALATION_POLICY = '55555555-5555-4555-8555-555555555555';

function mockSelectQueue(rows: Array<Record<string, unknown> | undefined>) {
  const fn = dbMock.select as unknown as { mockReturnValueOnce: (v: unknown) => void };
  for (const row of rows) {
    fn.mockReturnValueOnce({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(row ? [row] : []),
        }),
      }),
    });
  }
}

describe('createMonitorDefinition escalation-policy owner compatibility (#5676)', () => {
  it('skips the compat lookup and reaches compile when there is no escalation policy', async () => {
    // beforeEach leaves `transaction` throwing, so a reject here proves the
    // guard clauses above it (ownership, shape) all passed through cleanly
    // and execution reached the write path without a DB read for the policy.
    await expect(
      createMonitorDefinition(input({ escalationPolicyId: null }), auth()),
    ).rejects.toThrow('transaction should not be reached in these cases');
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('rejects an org-scoped monitor referencing another org\'s escalation policy', async () => {
    mockSelectQueue([{ orgId: '33333333-3333-4333-8333-333333333333', partnerId: null }]);

    await expect(
      createMonitorDefinition(input({ escalationPolicyId: ESCALATION_POLICY }), auth()),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('allows an org-scoped monitor referencing its own org\'s escalation policy', async () => {
    mockSelectQueue([{ orgId: ORG, partnerId: null }]);
    (dbMock.transaction as unknown as { mockImplementation: (fn: () => Promise<string>) => void }).mockImplementation(async () => 'ok');

    await expect(
      createMonitorDefinition(input({ escalationPolicyId: ESCALATION_POLICY }), auth()),
    ).resolves.toBe('ok');
  });

  it("allows an org-scoped monitor referencing its own partner's partner-wide escalation policy", async () => {
    mockSelectQueue([
      { orgId: null, partnerId: PARTNER },
      { partnerId: PARTNER },
    ]);
    (dbMock.transaction as unknown as { mockImplementation: (fn: () => Promise<string>) => void }).mockImplementation(async () => 'ok');

    await expect(
      createMonitorDefinition(input({ escalationPolicyId: ESCALATION_POLICY }), auth()),
    ).resolves.toBe('ok');
  });

  it("rejects an org-scoped monitor referencing another partner's partner-wide escalation policy", async () => {
    mockSelectQueue([
      { orgId: null, partnerId: OTHER_PARTNER },
      { partnerId: PARTNER },
    ]);

    await expect(
      createMonitorDefinition(input({ escalationPolicyId: ESCALATION_POLICY }), auth()),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('rejects a partner-wide monitor referencing an org-owned escalation policy', async () => {
    mockSelectQueue([{ orgId: ORG, partnerId: null }]);

    await expect(
      createMonitorDefinition(
        input({ ownerScope: 'partner', escalationPolicyId: ESCALATION_POLICY }),
        auth({ scope: 'partner', partnerOrgAccess: 'all' }),
      ),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("rejects a partner-wide monitor referencing another partner's partner-wide escalation policy", async () => {
    mockSelectQueue([{ orgId: null, partnerId: OTHER_PARTNER }]);

    await expect(
      createMonitorDefinition(
        input({ ownerScope: 'partner', escalationPolicyId: ESCALATION_POLICY }),
        auth({ scope: 'partner', partnerOrgAccess: 'all' }),
      ),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('allows a partner-wide monitor referencing its own partner-wide escalation policy', async () => {
    mockSelectQueue([{ orgId: null, partnerId: PARTNER }]);
    (dbMock.transaction as unknown as { mockImplementation: (fn: () => Promise<string>) => void }).mockImplementation(async () => 'ok');

    await expect(
      createMonitorDefinition(
        input({ ownerScope: 'partner', escalationPolicyId: ESCALATION_POLICY }),
        auth({ scope: 'partner', partnerOrgAccess: 'all' }),
      ),
    ).resolves.toBe('ok');
  });

  it('rejects a monitor referencing a nonexistent escalation policy', async () => {
    mockSelectQueue([undefined]);

    await expect(
      createMonitorDefinition(input({ escalationPolicyId: ESCALATION_POLICY }), auth()),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});

/**
 * `existingRow` is a full row `getMonitorDefinition` (called first by both
 * update and delete) can return. `mockExisting` points the mocked
 * `db.select().from().where().limit()` chain at it — the mock ignores the
 * actual WHERE condition, so it stands in for any caller's read regardless of
 * the dual-axis visibility branch actually taken.
 */
function existingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'monitor-1',
    orgId: ORG,
    partnerId: null,
    name: 'CPU high',
    description: null,
    kind: 'cpu',
    enabled: true,
    condition: { operator: 'gt', value: 90 },
    severity: 'high',
    cooldownMinutes: 5,
    autoResolve: false,
    autoResolveConditions: null,
    responses: [],
    deliveryMode: 'inherit',
    deliveryChannelIds: [],
    escalationPolicyId: null,
    recurrenceThreshold: null,
    recurrenceWindowHours: null,
    recurrenceActions: [],
    pauseResponsesOnEscalation: true,
    aiAgentId: null,
    compiledAlertTemplateId: null,
    compiledAlertRuleId: null,
    compiledAutomationId: null,
    compiledHash: null,
    compiledAt: null,
    createdBy: 'u1',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function mockExisting(row: Record<string, unknown>) {
  dbMock.select.mockReturnValue({
    from: () => ({
      where: () => ({
        limit: () => Promise.resolve([row]),
      }),
    }),
  });
}

describe('setMonitorDefinitionEnabled (#7947 bulk enable / disable)', () => {
  it('a monitor already in the requested state is unchanged: nothing is written or recompiled', async () => {
    mockExisting(existingRow({ enabled: true }));

    await expect(setMonitorDefinitionEnabled('monitor-1', true, auth())).resolves.toMatchObject({
      changed: false,
      monitor: { id: 'monitor-1', enabled: true },
    });
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('ownership is judged before the no-op: an org caller is refused on an enabled partner-wide monitor', async () => {
    mockExisting(existingRow({ orgId: null, partnerId: PARTNER, enabled: true }));

    await expect(setMonitorDefinitionEnabled('monitor-1', true, auth())).rejects.toBeInstanceOf(MonitorOwnershipError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('a monitor the caller cannot read is not found', async () => {
    mockSelectQueue([undefined]);

    await expect(setMonitorDefinitionEnabled('monitor-1', false, auth())).rejects.toBeInstanceOf(MonitorNotFoundError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('a state change goes through the PATCH write path and reports changed', async () => {
    mockExisting(existingRow({ enabled: true }));
    const written = existingRow({ enabled: false });
    (dbMock.transaction as unknown as { mockImplementation: (fn: () => Promise<unknown>) => void })
      .mockImplementation(async () => written);

    await expect(setMonitorDefinitionEnabled('monitor-1', false, auth())).resolves.toEqual({ changed: true, monitor: written });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('updateMonitorDefinition / deleteMonitorDefinition run for real (#5289 coverage gap)', () => {
  // Mock hygiene (mockReset for select/transaction) is handled by the
  // file-level `beforeEach` above — no local one needed here.

  it('updateMonitorDefinition: assertCanWrite denies a partner-wide definition to a caller without canManagePartnerWidePolicies', async () => {
    mockExisting(existingRow({ orgId: null, partnerId: PARTNER }));

    await expect(
      updateMonitorDefinition('monitor-1', { enabled: false } as UpdateMonitorDefinitionInput, auth()),
    ).rejects.toBeInstanceOf(MonitorOwnershipError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('deleteMonitorDefinition: assertCanWrite denies a cross-partner caller even with full partner-wide access', async () => {
    mockExisting(existingRow({ orgId: null, partnerId: OTHER_PARTNER }));

    await expect(
      deleteMonitorDefinition(
        'monitor-1',
        auth({ scope: 'partner', partnerId: PARTNER, partnerOrgAccess: 'all' }),
      ),
    ).rejects.toBeInstanceOf(MonitorOwnershipError);
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  it('updateMonitorDefinition: rejects recurrenceThreshold set without recurrenceWindowHours', async () => {
    mockExisting(existingRow());

    await expect(
      updateMonitorDefinition(
        'monitor-1',
        { recurrenceThreshold: 5 } as UpdateMonitorDefinitionInput,
        auth(),
      ),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('updateMonitorDefinition: rejects deliveryMode "channels" with an empty channel list', async () => {
    mockExisting(existingRow());

    await expect(
      updateMonitorDefinition(
        'monitor-1',
        { deliveryMode: 'channels' } as UpdateMonitorDefinitionInput,
        auth(),
      ),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("updateMonitorDefinition: rejects setting escalationPolicyId to another org's escalation policy (#5676)", async () => {
    // Sequenced, not `mockExisting`'s persistent mockReturnValue: the first
    // select is getMonitorDefinition's existing-row read, the second is the
    // new guard's policy-ownership lookup — they must return different rows.
    mockSelectQueue([
      existingRow(),
      { orgId: '33333333-3333-4333-8333-333333333333', partnerId: null },
    ]);

    await expect(
      updateMonitorDefinition(
        'monitor-1',
        { escalationPolicyId: ESCALATION_POLICY } as UpdateMonitorDefinitionInput,
        auth(),
      ),
    ).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("updateMonitorDefinition: allows setting escalationPolicyId to the org's own partner-wide escalation policy (#5676)", async () => {
    mockSelectQueue([
      existingRow(), // getMonitorDefinition: org-owned, orgId=ORG
      { orgId: null, partnerId: PARTNER }, // escalation policy: partner-wide
      { partnerId: PARTNER }, // organizations lookup for ORG's partner
    ]);
    (dbMock.transaction as unknown as { mockImplementation: (fn: () => Promise<string>) => void }).mockImplementation(async () => 'ok');

    await expect(
      updateMonitorDefinition(
        'monitor-1',
        { escalationPolicyId: ESCALATION_POLICY } as UpdateMonitorDefinitionInput,
        auth(),
      ),
    ).resolves.toBe('ok');
  });
});


it('creates a system monitor with a null actor using the supplied executor throughout', async () => {
  const created = existingRow({ createdBy: null });
  const values = vi.fn().mockReturnValue({ returning: async () => [created] });
  const tx = { insert: vi.fn().mockReturnValue({ values }) };
  const from = vi.fn()
    .mockReturnValueOnce({ where: () => ({ limit: async () => [{ orgId: null, partnerId: PARTNER }] }) })
    .mockReturnValueOnce({ where: () => ({ limit: async () => [{ partnerId: PARTNER }] }) });
  const executor = {
    select: vi.fn().mockReturnValue({ from }),
    transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
  };
  const compile = vi.spyOn(monitorCompiler, 'compileMonitorInTx').mockResolvedValue({
    alertTemplateId: 'template-1', alertRuleId: 'rule-1', automationId: 'automation-1', hash: 'hash',
  });
  try {
    const result = await createMonitorDefinition(
      input({ escalationPolicyId: ESCALATION_POLICY }), auth({ scope: 'system' }), {},
      executor as unknown as monitorCompiler.DbExecutor,
    );
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ createdBy: null, orgId: ORG, partnerId: null }));
    expect(executor.select).toHaveBeenCalledTimes(2);
    expect(executor.transaction).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(compile).toHaveBeenCalledWith(tx, created, {});
    expect(result).toMatchObject({ createdBy: null, compiledAlertRuleId: 'rule-1' });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  } finally {
    compile.mockRestore();
  }
});


describe('conversion executor propagation', () => {
  it.each(['cpu', 'network_check'])('deletes an unadopted %s monitor only through the caller executor', async (kind) => {
    const row = existingRow({ kind });
    const where = vi.fn(async () => undefined);
    const tx = {
      select: vi.fn(() => ({ from: (table: unknown) => ({ where: () => {
        const query = { orderBy: () => query, for: async () => table === monitorDefinitions ? [row] : [] };
        return query;
      } }) })),
      delete: vi.fn(() => ({ where })),
    };
    const executor = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) })),
      transaction: vi.fn(async (work: (value: typeof tx) => Promise<void>) => work(tx)),
    };
    expect(await getMonitorDefinition('monitor-1', auth(), executor as never)).toEqual(row);
    await deleteMonitorDefinition('monitor-1', auth(), executor as never);
    expect(executor.select).toHaveBeenCalledTimes(2);
    expect(tx.delete).toHaveBeenCalledTimes(1);
    expect(executor.transaction).toHaveBeenCalledOnce();
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.delete).not.toHaveBeenCalled();
  });
});

describe('deleteMonitorDefinition: dependent-row FK violation (#6509)', () => {
  // Regression for #6509: DELETE 500ed with the raw postgres
  // "alerts_rule_id_alert_rules_id_fk" constraint text once the monitor had
  // ever produced an alert. The FK is now ON DELETE SET NULL
  // (2026-10-25-130200) so this should not fire in the ordinary case, but the
  // service still owes a clean, typed error for ANY residual FK violation the
  // cascade hits, instead of letting the raw driver error propagate to the
  // route (and from there, to the client).
  it('maps a postgres foreign-key violation to MonitorHasDependentsError', async () => {
    const row = existingRow();
    const pgForeignKeyError = Object.assign(
      new Error(
        'update or delete on table "alert_rules" violates foreign key constraint '
        + '"alerts_rule_id_alert_rules_id_fk" on table "alerts"',
      ),
      { code: '23503' },
    );
    const where = vi.fn(async () => {
      throw pgForeignKeyError;
    });
    const tx = {
      select: vi.fn(() => ({ from: (table: unknown) => ({ where: () => {
        const query = { orderBy: () => query, for: async () => table === monitorDefinitions ? [row] : [] };
        return query;
      } }) })),
      delete: vi.fn(() => ({ where })),
    };
    const executor = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) })),
      transaction: vi.fn(async (work: (value: typeof tx) => Promise<void>) => work(tx)),
    };

    await expect(
      deleteMonitorDefinition('monitor-1', auth(), executor as never),
    ).rejects.toBeInstanceOf(MonitorHasDependentsError);
  });

  it('lets a non-FK error propagate untouched', async () => {
    const row = existingRow();
    const otherError = new Error('connection reset');
    const where = vi.fn(async () => {
      throw otherError;
    });
    const tx = {
      select: vi.fn(() => ({ from: (table: unknown) => ({ where: () => {
        const query = { orderBy: () => query, for: async () => table === monitorDefinitions ? [row] : [] };
        return query;
      } }) })),
      delete: vi.fn(() => ({ where })),
    };
    const executor = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) })),
      transaction: vi.fn(async (work: (value: typeof tx) => Promise<void>) => work(tx)),
    };

    await expect(
      deleteMonitorDefinition('monitor-1', auth(), executor as never),
    ).rejects.toBe(otherError);
  });
});

describe('Fleet Design savepoint executor propagation (W05c2 Task 16)', () => {
  it('forwards the exact compile options through the extracted create helper', async () => {
    const row = existingRow();
    const values = vi.fn(() => ({ returning: async () => [row] }));
    const tx = { insert: vi.fn(() => ({ values })) };
    const executor = { transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) };
    const options: monitorCompiler.CompileOptions = {};
    const compile = vi.spyOn(monitorCompiler, 'compileMonitorInTx').mockResolvedValue({
      alertTemplateId: 'template', alertRuleId: 'rule', automationId: 'automation', hash: 'hash',
    } as Awaited<ReturnType<typeof monitorCompiler.compileMonitorInTx>>);
    try {
      await createMonitorDefinition(input(), auth(), options,
        executor as unknown as Parameters<typeof createMonitorDefinition>[3]);
      expect(executor.transaction).toHaveBeenCalledOnce();
      expect(compile).toHaveBeenCalledWith(tx, row, options);
      expect(compile.mock.calls[0]![2]).toBe(options);
      expect(dbMock.select).not.toHaveBeenCalled();
      expect(dbMock.transaction).not.toHaveBeenCalled();
    } finally { compile.mockRestore(); }
  });

  it('uses the supplied executor for update reads, reference validation and compilation', async () => {
    const row = existingRow({ escalationPolicyId: ESCALATION_POLICY });
    const query = (result: unknown[]) => ({ from: () => ({ where: () => ({ limit: async () => result }) }) });
    const select = vi.fn().mockReturnValueOnce(query([row]))
      .mockReturnValueOnce(query([{ orgId: null, partnerId: PARTNER }]))
      .mockReturnValueOnce(query([{ partnerId: PARTNER }]));
    const updated = { ...row, description: 'Fleet provenance' };
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [updated] }) }));
    const tx = { update: vi.fn(() => ({ set })) };
    const executor = { select, transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) };
    const compile = vi.spyOn(monitorCompiler, 'compileMonitorInTx').mockResolvedValue({
      alertTemplateId: 'template', alertRuleId: 'rule', automationId: 'automation', hash: 'updated-hash',
    } as Awaited<ReturnType<typeof monitorCompiler.compileMonitorInTx>>);
    try {
      await expect(updateMonitorDefinition(row.id as string, { description: 'Fleet provenance' }, auth(),
        executor as unknown as Parameters<typeof updateMonitorDefinition>[3]))
        .resolves.toMatchObject({ description: 'Fleet provenance', compiledHash: 'updated-hash' });
      expect(select).toHaveBeenCalledTimes(3);
      expect(executor.transaction).toHaveBeenCalledOnce();
      expect(compile).toHaveBeenCalledWith(tx, updated);
      expect(dbMock.select).not.toHaveBeenCalled();
      expect(dbMock.transaction).not.toHaveBeenCalled();
    } finally { compile.mockRestore(); }
  });
});

describe('monitor lifecycle overrides (alert re-arm W2, #10765)', () => {
  function createExecutor(created: Record<string, unknown>) {
    const values = vi.fn().mockReturnValue({ returning: async () => [created] });
    const tx = { insert: vi.fn().mockReturnValue({ values }) };
    const executor = {
      select: vi.fn(),
      transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
    };
    return { values, executor };
  }

  function updateExecutor(row: Record<string, unknown>) {
    const query = (result: unknown[]) => ({ from: () => ({ where: () => ({ limit: async () => result }) }) });
    const select = vi.fn().mockReturnValue(query([row]));
    const set = vi.fn((_values: Record<string, unknown>) => ({ where: () => ({ returning: async () => [row] }) }));
    const tx = { select: lockedRead(row), update: vi.fn(() => ({ set })) };
    return { set, executor: { select, transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) } };
  }

  async function withCompileStub<T>(work: () => Promise<T>): Promise<T> {
    const compile = vi.spyOn(monitorCompiler, 'compileMonitorInTx').mockResolvedValue({
      alertTemplateId: 'template', alertRuleId: 'rule', automationId: 'automation', hash: 'hash',
    } as Awaited<ReturnType<typeof monitorCompiler.compileMonitorInTx>>);
    try { return await work(); } finally { compile.mockRestore(); }
  }

  it('create without cooldownMinutes stores null (inherit)', async () => {
    const { values, executor } = createExecutor(existingRow());
    await withCompileStub(() => createMonitorDefinition(
      input({ cooldownMinutes: undefined, autoResolve: undefined }), auth(), {},
      executor as unknown as monitorCompiler.DbExecutor,
    ));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      cooldownMinutes: null, autoResolve: null, rearmMode: null, rearmDelayMinutes: null,
    }));
  });

  it('create stores explicit overrides, including 0 and false', async () => {
    const { values, executor } = createExecutor(existingRow());
    await withCompileStub(() => createMonitorDefinition(
      input({ cooldownMinutes: 0, autoResolve: false, rearmMode: 'after_delay', rearmDelayMinutes: 30 }), auth(), {},
      executor as unknown as monitorCompiler.DbExecutor,
    ));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      cooldownMinutes: 0, autoResolve: false, rearmMode: 'after_delay', rearmDelayMinutes: 30,
    }));
  });

  const patch = async (row: Record<string, unknown>, update: Record<string, unknown>) => {
    const { set, executor } = updateExecutor(row);
    await withCompileStub(() => updateMonitorDefinition(row.id as string, update,
      auth(), executor as unknown as Parameters<typeof updateMonitorDefinition>[3]));
    return set.mock.calls[0]![0];
  };

  it('writes no field that the request does not name, so that a request at the same time keeps its own', async () => {
    const row = existingRow({ cooldownMinutes: 10, description: 'Stored', psaBoardId: 12 });
    const written = (set: Record<string, unknown>) => Object.keys(set).filter((key) => set[key] !== undefined).sort();
    expect(written(await patch(row, { enabled: false }))).toEqual(['enabled', 'updatedAt']);
    expect(written(await patch(row, { name: 'Renamed' }))).toEqual(['name', 'updatedAt']);
    // Judged together, so written together.
    expect(written(await patch(row, { condition: row.condition }))).toEqual(['condition', 'kind', 'updatedAt']);
    expect(written(await patch(row, { responses: [] }))).toEqual(['aiAgentId', 'recurrenceActions', 'responses', 'updatedAt']);
    expect(written(await patch(row, { deliveryMode: 'none' }))).toEqual(['deliveryChannelIds', 'deliveryMode', 'updatedAt']);
    expect(written(await patch(row, { rearmMode: null }))).toEqual(['rearmDelayMinutes', 'rearmMode', 'updatedAt']);
    expect(written(await patch(row, { recurrenceThreshold: null, recurrenceWindowHours: null }))).toEqual(['recurrenceThreshold', 'recurrenceWindowHours', 'updatedAt']);
  });

  it('update omitting cooldownMinutes leaves it unchanged', async () => {
    const row = existingRow({ cooldownMinutes: 10, autoResolve: true, rearmMode: 'after_delay', rearmDelayMinutes: 30 });
    const set = await patch(row, { description: 'x' });
    for (const field of ['cooldownMinutes', 'autoResolve', 'rearmMode', 'rearmDelayMinutes']) expect(set[field]).toBeUndefined();
  });

  it('update with null saves inherit, where it used to keep the stored value', async () => {
    const row = existingRow({ cooldownMinutes: 10, autoResolve: true });
    expect(await patch(row, { cooldownMinutes: null, autoResolve: null })).toMatchObject({
      cooldownMinutes: null, autoResolve: null,
    });
  });

  it('clearing the re-arm mode clears its delay too, so the pair CHECK holds', async () => {
    const row = existingRow({ rearmMode: 'after_delay', rearmDelayMinutes: 30 });
    expect(await patch(row, { rearmMode: null })).toMatchObject({ rearmMode: null, rearmDelayMinutes: null });
    expect(await patch(row, { rearmMode: 'new_evidence' })).toMatchObject({ rearmMode: 'new_evidence', rearmDelayMinutes: null });
  });

  it('a delay-only patch adjusts an after_delay monitor', async () => {
    const row = existingRow({ rearmMode: 'after_delay', rearmDelayMinutes: 30 });
    expect(await patch(row, { rearmDelayMinutes: 45 })).toMatchObject({ rearmMode: 'after_delay', rearmDelayMinutes: 45 });
  });

  it('a delay-only patch on a monitor that is not after_delay is rejected on the merged row', async () => {
    const row = existingRow({ rearmMode: null, rearmDelayMinutes: null });
    await expect(patch(row, { rearmDelayMinutes: 45 })).rejects.toBeInstanceOf(MonitorValidationError);
  });
});

describe('listMonitorDefinitions / listMonitorDefinitionsPage paging (#6735)', () => {
  /** A select chain that records every builder call and resolves to `rows`. */
  function recordingChain(rows: unknown[]) {
    type Method = 'from' | 'where' | 'orderBy' | 'limit' | 'offset' | 'leftJoin';
    const calls: Record<Method, unknown[][]> = { from: [], where: [], orderBy: [], limit: [], offset: [], leftJoin: [] };
    const chain: Record<string, unknown> = {};
    for (const method of Object.keys(calls) as Method[]) {
      chain[method] = vi.fn((...args: unknown[]) => { calls[method].push(args); return chain; });
    }
    // A subquery alias: exposes a `total` field for the outer projection.
    chain.as = vi.fn(() => ({ total: 'counted.total' }));
    const executed = { count: 0 };
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      executed.count++;
      return Promise.resolve(rows).then(resolve, reject);
    };
    return { chain, calls, executed };
  }

  /** The three builders listMonitorDefinitionsPage makes: count, page ids, outer statement. */
  function pageChains(outerRows: unknown[]) {
    const counted = recordingChain([]);
    const pageIds = recordingChain([]);
    const outer = recordingChain(outerRows);
    dbMock.select
      .mockReturnValueOnce(counted.chain)
      .mockReturnValueOnce(pageIds.chain)
      .mockReturnValueOnce(outer.chain);
    return { counted, pageIds, outer };
  }

  it('without a page argument issues no LIMIT/OFFSET and keeps the name-only ordering', async () => {
    const { chain, calls } = recordingChain([{ id: 'a' }]);
    dbMock.select.mockReturnValue(chain);

    const rows = await listMonitorDefinitions(auth(), { kind: 'cpu' });

    expect(rows).toEqual([{ id: 'a' }]);
    expect(calls.limit).toHaveLength(0);
    expect(calls.offset).toHaveLength(0);
    expect(calls.orderBy).toHaveLength(1);
    expect(calls.orderBy[0]).toHaveLength(1);
  });

  it('with an organization, keeps its monitors and those of its own partner', async () => {
    const { chain, calls } = recordingChain([]);
    dbMock.select.mockReturnValue(chain);

    await listMonitorDefinitions(auth({ scope: 'system', partnerId: null }), { orgId: ORG });

    const { sql: text, params } = new PgDialect().sqlToQuery(calls.where[0]![0] as SQL);
    expect(text).toMatch(/"org_id" = \$1 OR \(.*"org_id" IS NULL AND .*"partner_id" = \(SELECT .*"partner_id" FROM "organizations" WHERE .*"id" = \$2\)\)/);
    expect(params).toEqual([ORG, ORG]);
  });

  it('executes ONE statement: a count LEFT JOINed to the LIMIT/OFFSET page, over the same WHERE, with an id tiebreaker', async () => {
    const { counted, pageIds, outer } = pageChains([
      { total: 60, row: { id: 'a' } },
      { total: 60, row: { id: 'b' } },
    ]);

    const out = await listMonitorDefinitionsPage(auth(), { kind: 'cpu', enabled: true }, { limit: 25, offset: 50 });

    expect(out).toEqual({ rows: [{ id: 'a' }, { id: 'b' }], total: 60 });
    // Only the outer builder is executed; the other two are embedded in it,
    // so the page and its total come from one snapshot.
    expect(outer.executed.count).toBe(1);
    expect(counted.executed.count).toBe(0);
    expect(pageIds.executed.count).toBe(0);
    expect(dbMock.select).toHaveBeenCalledTimes(3);
    expect(outer.calls.leftJoin).toHaveLength(1);
    expect(pageIds.calls.limit).toEqual([[25]]);
    expect(pageIds.calls.offset).toEqual([[50]]);
    expect(pageIds.calls.orderBy[0]).toHaveLength(2);
    expect(outer.calls.orderBy[0]).toHaveLength(2);
    // The count is never paged, and it counts over exactly the page's WHERE.
    expect(counted.calls.limit).toHaveLength(0);
    expect(counted.calls.offset).toHaveLength(0);
    expect(counted.calls.where[0]).toEqual(pageIds.calls.where[0]);
    expect(counted.calls.where[0]![0]).toBeDefined();
  });

  it('an empty page past the end still carries the total from the same statement', async () => {
    const { outer } = pageChains([{ total: 42, row: null }]);
    const out = await listMonitorDefinitionsPage(auth(), { kind: 'cpu', enabled: false }, { limit: 10, offset: 500 });
    expect(out).toEqual({ rows: [], total: 42 });
    expect(outer.executed.count).toBe(1);
    expect(dbMock.select).toHaveBeenCalledTimes(3);
  });

  it('nothing visible is an empty page with total 0, not NaN', async () => {
    pageChains([{ total: 0, row: null }]);
    expect(await listMonitorDefinitionsPage(auth(), undefined, { limit: 25, offset: 0 })).toEqual({ rows: [], total: 0 });
  });

  it('pages get the same display-safe projection as the unpaged list for an org-scope caller', async () => {
    const partnerWide = {
      id: 'pw', orgId: null, partnerId: PARTNER,
      responses: [{ type: 'run_script', scriptId: 's1' }],
      recurrenceActions: [{ type: 'run_script', scriptId: 's2' }],
      deliveryChannelIds: ['c1'], escalationPolicyId: 'e1', aiAgentId: 'a1',
    };
    const ownOrg = { ...partnerWide, id: 'own', orgId: ORG, partnerId: null };
    pageChains([{ total: 2, row: partnerWide }, { total: 2, row: ownOrg }]);

    const out = await listMonitorDefinitionsPage(auth(), undefined, { limit: 25, offset: 0 });

    expect(out.rows[0]).toMatchObject({
      id: 'pw', responses: [], recurrenceActions: [], deliveryChannelIds: [], escalationPolicyId: null, aiAgentId: null,
    });
    // The caller's own org row is returned as stored.
    expect(out.rows[1]).toEqual(ownOrg);
  });
});

describe('network check asset ownership', () => {
  const assetId = '33333333-3333-4333-8333-333333333333';
  const condition = { checkType: 'icmp_ping', target: 'example.com', assetId };

  it('create rejects an asset outside the definition org before writing', async () => {
    mockSelectQueue([undefined]);
    await expect(createMonitorDefinition(input({ kind: 'network_check', condition }), auth()))
      .rejects.toThrow('asset_not_owned');
    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('create rejects partner-owned asset bindings without a lookup', async () => {
    await expect(createMonitorDefinition(input({ ownerScope: 'partner', kind: 'network_check', condition }),
      auth({ scope: 'partner', partnerOrgAccess: 'all' })))
      .rejects.toThrow('asset_requires_org_owner');
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it.each([true, false])('validates the merged update against its persisted owner (replacement=%s)', async (replacement) => {
    mockSelectQueue([existingRow({ kind: 'network_check', condition }), undefined]);
    await expect(updateMonitorDefinition('monitor-1', replacement ? { condition: { ...condition, assetId: OTHER_PARTNER } } : { name: 'Renamed' }, auth()))
      .rejects.toThrow('asset_not_owned');
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('uses the supplied executor for asset validation and preserves validation errors', async () => {
    const executor = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) })),
    };
    await expect(createMonitorDefinition(input({ kind: 'network_check', condition }), auth(), {}, executor as never))
      .rejects.toBeInstanceOf(MonitorValidationError);
    expect(executor.select).toHaveBeenCalledTimes(1);
    expect(dbMock.select).not.toHaveBeenCalled();
  });
});

describe('deleteMonitorDefinition: adopted network history', () => {
  it('locks the definition, then probes, then conversion ledgers before release', async () => {
    const lockedTables: unknown[] = [];
    const tx = {
      select: vi.fn(() => ({ from: (table: unknown) => {
        const tables = [table];
        const query = {
          innerJoin: (joined: unknown) => { tables.push(joined); return query; },
          where: () => query,
          orderBy: () => query,
          for: async () => {
            lockedTables.push(...tables);
            if (table === monitorDefinitions) return [existingRow({ kind: 'network_check' })];
            if (table === networkMonitors) return [{ id: 'legacy', orgId: ORG, conversionId: 'conversion', sourceState: {} }];
            return [{ id: 'legacy', conversionId: 'conversion', sourceState: {} }];
          },
        };
        return query;
      } })),
      update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
      delete: vi.fn(() => ({ where: async () => undefined })),
    };
    const executor = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [existingRow({ kind: 'network_check' })] }) }) })),
      transaction: vi.fn(async (work: (value: typeof tx) => Promise<void>) => work(tx)),
    };
    await deleteMonitorDefinition('monitor-1', auth(), executor as never);
    expect(lockedTables.map((table) => table === monitorDefinitions ? 'definition' : table === networkMonitors ? 'probe' : 'ledger'))
      .toEqual(['definition', 'probe', 'ledger']);
  });

  it('releases only live adoption sources and marks their ledger before deleting in the same transaction', async () => {
    const writes: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const predicates: unknown[] = [];
    const tx = {
      select: vi.fn(() => ({ from: (table: unknown) => ({ where: (predicate: unknown) => {
        predicates.push(predicate);
        const query = {
          orderBy: () => query,
          for: async () => table === monitorDefinitions ? [existingRow({ kind: 'network_check' })]
            : table === networkMonitors ? [{ id: 'legacy', orgId: ORG }]
              : [{ id: 'legacy', conversionId: 'conversion', sourceState: { name: 'Gateway' } }],
        };
        return query;
      } }) })),
      update: vi.fn((table: unknown) => ({ set: (values: Record<string, unknown>) => ({ where: async () => { writes.push({ table, values }); } }) })),
      delete: vi.fn(() => ({ where: async () => {
        expect(writes).toEqual([
          { table: networkMonitors, values: { managedByMonitorId: null, isActive: false,
            retiredAt: expect.any(Date), retiredReason: 'monitor_deleted', updatedAt: expect.any(Date) } },
          { table: monitorConversions, values: { sourceState: { name: 'Gateway', sourceReleased: true } } },
        ]);
      } })),
    };
    const executor = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [existingRow({ kind: 'network_check' })] }) }) })),
      delete: vi.fn(() => ({ where: async () => undefined })),
      transaction: vi.fn(async (work: (value: typeof tx) => Promise<void>) => work(tx)),
    };
    await deleteMonitorDefinition('monitor-1', auth(), executor as never);
    expect(executor.transaction).toHaveBeenCalledOnce();
    expect(executor.delete).not.toHaveBeenCalled();
    expect(tx.delete).toHaveBeenCalledWith(monitorDefinitions);
    const probePredicate = new PgDialect().sqlToQuery(predicates[1] as never);
    expect(probePredicate.sql).toContain('"managed_by_monitor_id" =');
    expect(probePredicate.params).toContain('monitor-1');
    const predicate = new PgDialect().sqlToQuery(predicates[2] as never);
    expect(predicate.sql).toContain('"source_table" =');
    expect(predicate.sql).toContain('"reverted_at" is null');
    expect(predicate.params).toContain('legacy');
    expect(predicate.params).toContain(ORG);
    expect(predicate.params).toContain('network_monitors');
  });
});

/**
 * Display-safe projection of a partner-wide monitor for an org-scope reader.
 * Action payloads, delivery routing and escalation/AI-agent wiring are
 * stripped; everything else (id, name, condition, severity, ownership) stays
 * intact so the org technician can still tell what the monitor does and that
 * it exists.
 */
describe('monitor read projection for org-scope callers', () => {
  function partnerWideRow(overrides: Record<string, unknown> = {}) {
    return existingRow({
      orgId: null,
      partnerId: PARTNER,
      responses: [{ type: 'execute_command', command: 'rm -rf /secret' }],
      recurrenceActions: [{ type: 'run_script', parameters: { token: 'shh' } }],
      deliveryChannelIds: ['channel-1'],
      escalationPolicyId: ESCALATION_POLICY,
      aiAgentId: 'agent-1',
      ...overrides,
    });
  }

  it('getMonitorDefinition strips action/delivery/escalation fields for an org-scope caller', async () => {
    mockExisting(partnerWideRow());

    const monitor = await getMonitorDefinition('monitor-1', auth());

    expect(monitor).toMatchObject({
      id: 'monitor-1',
      orgId: null,
      partnerId: PARTNER,
      responses: [],
      recurrenceActions: [],
      deliveryChannelIds: [],
      escalationPolicyId: null,
      aiAgentId: null,
    });
  });

  it('getMonitorDefinition returns the row unredacted for a partner-scope caller', async () => {
    mockExisting(partnerWideRow());

    const monitor = await getMonitorDefinition(
      'monitor-1',
      auth({ scope: 'partner', orgId: null, canAccessOrg: () => true }),
    );

    expect(monitor).toMatchObject({
      responses: [{ type: 'execute_command', command: 'rm -rf /secret' }],
      deliveryChannelIds: ['channel-1'],
      escalationPolicyId: ESCALATION_POLICY,
      aiAgentId: 'agent-1',
    });
  });

  it('getMonitorDefinition withholds script parameters of a partner-wide monitor from an org-scope caller', async () => {
    mockExisting(existingRow({
      orgId: null,
      partnerId: PARTNER,
      kind: 'script',
      condition: { scriptId: 'script-1', intervalMinutes: 60, timeoutSeconds: 300, parameters: { apiKey: 'value' }, breachOnNonZeroExit: true },
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    expect(monitor?.condition).not.toHaveProperty('parameters');
    expect(monitor?.condition).toMatchObject({ scriptId: 'script-1', intervalMinutes: 60 });
  });

  it('getMonitorDefinition withholds request headers and expected body of a partner-wide check from an org-scope caller', async () => {
    mockExisting(existingRow({
      orgId: null,
      partnerId: PARTNER,
      kind: 'network_check',
      condition: {
        checkType: 'http_check', target: 'https://status.example.test', expectStatus: 200,
        headers: { Authorization: 'Bearer value' }, expectedBody: 'ok-value',
      },
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    expect(monitor?.condition).not.toHaveProperty('headers');
    expect(monitor?.condition).not.toHaveProperty('expectedBody');
    expect(monitor?.condition).toMatchObject({ checkType: 'http_check', target: 'https://status.example.test' });
  });

  it('getMonitorDefinition shows a partner-wide check URL to an org-scope caller as its origin only', async () => {
    const target = 'https://svc-user:svc-value@status.example.test:8443/health/ready?token=query-value&x=1#frag-value';
    mockExisting(existingRow({
      orgId: null,
      partnerId: PARTNER,
      kind: 'network_check',
      condition: { checkType: 'http_check', target, expectStatus: 200 },
      autoResolveConditions: { checkType: 'http_check', target, expectStatus: 200 },
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    for (const projected of [monitor?.condition, monitor?.autoResolveConditions]) {
      expect(projected).toMatchObject({ checkType: 'http_check', target: 'https://status.example.test:8443' });
      const text = JSON.stringify(projected);
      for (const value of ['svc-user', 'svc-value', 'query-value', 'frag-value']) expect(text).not.toContain(value);
    }
  });

  it.each([
    ['no scheme', 'svc-user:svc-value@status.example.test/health?token=query-value#frag-value', 'status.example.test'],
    ['a URL that does not parse', 'https://svc-user:svc-value@[bad-host/health?token=query-value', '[invalid-url]'],
  ])('getMonitorDefinition withholds credentials from a partner-wide target with %s', async (_label, target, shown) => {
    mockExisting(existingRow({
      orgId: null,
      partnerId: PARTNER,
      kind: 'network_check',
      condition: { checkType: 'http_check', target },
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    expect(monitor?.condition).toMatchObject({ target: shown });
  });

  it('getMonitorDefinition withholds a credential carried in the path of a partner-wide check URL', async () => {
    const target = 'https://hooks.example.test/ping/path-token-value';
    mockExisting(existingRow({
      orgId: null,
      partnerId: PARTNER,
      kind: 'network_check',
      condition: { checkType: 'http_check', target, expectStatus: 200 },
      autoResolveConditions: { checkType: 'http_check', target, expectStatus: 200 },
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    for (const projected of [monitor?.condition, monitor?.autoResolveConditions]) {
      expect(JSON.stringify(projected)).not.toContain('path-token-value');
      expect(projected).toMatchObject({ checkType: 'http_check', target: 'https://hooks.example.test' });
    }
  });

  it('getMonitorDefinition leaves a host-only partner-wide target as it is', async () => {
    mockExisting(existingRow({
      orgId: null,
      partnerId: PARTNER,
      kind: 'network_check',
      condition: { checkType: 'ping', target: 'gateway.example.test' },
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    expect(monitor?.condition).toMatchObject({ checkType: 'ping', target: 'gateway.example.test' });
  });

  it('getMonitorDefinition keeps the full check URL for the owning partner', async () => {
    const target = 'https://svc-user:svc-value@status.example.test/health?token=query-value';
    mockExisting(existingRow({ orgId: null, partnerId: PARTNER, kind: 'network_check', condition: { checkType: 'http_check', target } }));
    expect((await getMonitorDefinition('monitor-1', auth({ scope: 'partner', partnerId: PARTNER, orgId: null })))?.condition)
      .toMatchObject({ target });
  });

  it('getMonitorDefinition keeps the full condition for the owning partner and for an org-owned row', async () => {
    const condition = { scriptId: 'script-1', intervalMinutes: 60, timeoutSeconds: 300, parameters: { apiKey: 'value' }, breachOnNonZeroExit: true };
    mockExisting(existingRow({ orgId: null, partnerId: PARTNER, kind: 'script', condition }));
    expect((await getMonitorDefinition('monitor-1', auth({ scope: 'partner', partnerId: PARTNER, orgId: null })))?.condition)
      .toMatchObject({ parameters: { apiKey: 'value' } });

    mockExisting(existingRow({ orgId: ORG, partnerId: null, kind: 'script', condition }));
    expect((await getMonitorDefinition('monitor-1', auth()))?.condition).toMatchObject({ parameters: { apiKey: 'value' } });
  });

  it('getMonitorDefinition leaves an org-owned row untouched for an org-scope caller', async () => {
    mockExisting(existingRow({
      orgId: ORG,
      partnerId: null,
      responses: [{ type: 'execute_command', command: 'echo hi' }],
    }));

    const monitor = await getMonitorDefinition('monitor-1', auth());

    expect(monitor).toMatchObject({ responses: [{ type: 'execute_command', command: 'echo hi' }] });
  });

  it('listMonitorDefinitions strips action/delivery/escalation fields on partner-wide rows for an org-scope caller', async () => {
    dbMock.select.mockReturnValue({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([partnerWideRow(), existingRow({ orgId: ORG, partnerId: null })]),
        }),
      }),
    });

    const rows = await listMonitorDefinitions(auth());

    expect(rows[0]).toMatchObject({ orgId: null, responses: [], deliveryChannelIds: [], aiAgentId: null });
    // The org-owned row (unaffected by the projection) keeps its own
    // (empty-by-default) responses array untouched, confirming the
    // redaction is keyed on `orgId === null`, not applied blanket to every
    // row in the list.
    expect(rows[1]).toMatchObject({ orgId: ORG, responses: [] });
  });
});

describe('per-monitor PSA board override (#10528, W2-A)', () => {
  const fullPartner = () => auth({ scope: 'partner', partnerId: PARTNER, partnerOrgAccess: 'all', orgId: null });
  const stubCompile = () => vi.spyOn(monitorCompiler, 'compileMonitorInTx').mockResolvedValue({
    alertTemplateId: 't', alertRuleId: 'r', automationId: 'a', hash: 'h',
  } as Awaited<ReturnType<typeof monitorCompiler.compileMonitorInTx>>);

  function captureUpdate(row: Record<string, unknown>) {
    const query = (result: unknown[]) => ({ from: () => ({ where: () => ({ limit: async () => result }) }) });
    const select = vi.fn().mockReturnValue(query([row]));
    const set = vi.fn((values: Record<string, unknown>) => ({ where: () => ({ returning: async () => [{ ...row, ...values }] }) }));
    const tx = { update: vi.fn(() => ({ set })) };
    const executor = { select, transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) };
    return { executor: executor as unknown as Parameters<typeof updateMonitorDefinition>[3], set };
  }

  it('an org-scope caller cannot set a board on create', async () => {
    await expect(createMonitorDefinition(input({ psaBoardId: 12 }), auth()))
      .rejects.toBeInstanceOf(MonitorOwnershipError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('a partner user without full org access cannot set a board on an org monitor', async () => {
    await expect(createMonitorDefinition(
      input({ psaBoardId: 12 }),
      auth({ scope: 'partner', partnerId: PARTNER, partnerOrgAccess: 'selected', accessibleOrgIds: [ORG] }),
    )).rejects.toBeInstanceOf(MonitorOwnershipError);
  });

  it('a partner admin may set a board on an org-owned monitor (reaches the write)', async () => {
    await expect(createMonitorDefinition(input({ orgId: ORG, psaBoardId: 12 }), fullPartner()))
      .rejects.toThrow('transaction should not be reached in these cases');
  });

  it('a partner admin\'s board reaches the insert; an omitted board inserts null', async () => {
    const compile = stubCompile();
    try {
      for (const [psaBoardId, expected] of [[12, 12], [undefined, null]] as const) {
        const values = vi.fn((row: Record<string, unknown>) => ({ returning: async () => [{ ...existingRow(), ...row }] }));
        const tx = { insert: vi.fn(() => ({ values })) };
        const executor = { select: vi.fn(), transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) };
        await createMonitorDefinition(
          input({ orgId: ORG, ...(psaBoardId !== undefined ? { psaBoardId } : {}) }),
          fullPartner(),
          {},
          executor as unknown as Parameters<typeof createMonitorDefinition>[3],
        );
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ psaBoardId: expected }));
      }
    } finally { compile.mockRestore(); }
  });

  it('an explicit null board is allowed for anyone (it sets nothing)', async () => {
    await expect(createMonitorDefinition(input({ psaBoardId: null }), auth()))
      .rejects.toThrow('transaction should not be reached in these cases');
  });

  it('an org-scope caller editing other fields keeps the stored board', async () => {
    const row = existingRow({ psaBoardId: 12 });
    const { executor, set } = captureUpdate(row);
    const compile = stubCompile();
    try {
      await updateMonitorDefinition(row.id as string, { description: 'x' }, auth(), executor);
      expect((set.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0].psaBoardId).toBeUndefined();
      // Re-sending the unchanged value is not a change either.
      set.mockClear();
      await updateMonitorDefinition(row.id as string, { psaBoardId: 12 } as UpdateMonitorDefinitionInput, auth(), executor);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ psaBoardId: 12 }));
    } finally { compile.mockRestore(); }
  });

  it('an org-scope caller cannot change or clear the board', async () => {
    for (const psaBoardId of [14, null]) {
      const { executor, set } = captureUpdate(existingRow({ psaBoardId: 12 }));
      await expect(updateMonitorDefinition('monitor-1', { psaBoardId } as UpdateMonitorDefinitionInput, auth(), executor))
        .rejects.toBeInstanceOf(MonitorOwnershipError);
      expect(set).not.toHaveBeenCalled();
    }
  });

  it('a partner admin can change and clear the board', async () => {
    const compile = stubCompile();
    try {
      for (const psaBoardId of [14, null]) {
        const { executor, set } = captureUpdate(existingRow({ psaBoardId: 12 }));
        await updateMonitorDefinition('monitor-1', { psaBoardId } as UpdateMonitorDefinitionInput, fullPartner(), executor);
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ psaBoardId }));
      }
    } finally { compile.mockRestore(); }
  });

  it('is hidden from an org-scope viewer of a partner-wide monitor', async () => {
    mockExisting(existingRow({ orgId: null, partnerId: PARTNER, psaBoardId: 12 }));
    expect(await getMonitorDefinition('monitor-1', auth())).toMatchObject({ psaBoardId: null });
  });
});

describe('recovery condition is checked against the MERGED kind (alert re-arm W3, #10935)', () => {
  const EVENT_LOG_CONDITION = { category: 'application', level: 'warning', countThreshold: 1, windowMinutes: 60 };
  const RECOVERY = { category: 'application', level: 'info', countThreshold: 1, windowMinutes: 60 };
  const RAW_LEAF = { type: 'event_log', category: 'application', level: 'info', countThreshold: 1, windowMinutes: 60 };
  const eventLogRow = (overrides: Record<string, unknown> = {}) =>
    existingRow({ kind: 'event_log', condition: EVENT_LOG_CONDITION, ...overrides });
  const patch = (body: Record<string, unknown>) =>
    updateMonitorDefinition('monitor-1', body as UpdateMonitorDefinitionInput, auth());

  // No real transaction body is needed: reaching the transaction is what proves validation passed.
  beforeEach(() => {
    dbMock.transaction.mockReset();
    dbMock.transaction.mockImplementation((async () => ({ id: 'monitor-1' })) as never);
  });

  it('create refuses #10935\'s shape even when a caller skipped the schema', async () => {
    await expect(createMonitorDefinition(
      input({ kind: 'event_log', condition: EVENT_LOG_CONDITION, autoResolveConditions: { conditions: [RAW_LEAF] } }),
      auth(),
    )).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('create refuses a raw blob the update path would accept', async () => {
    await expect(createMonitorDefinition(
      input({ kind: 'event_log', condition: EVENT_LOG_CONDITION, autoResolveConditions: RAW_LEAF }),
      auth(),
    )).rejects.toBeInstanceOf(MonitorValidationError);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  describe('what gets written', () => {
    function captureWrite() {
      const set = vi.fn((values: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ ...eventLogRow(), ...values }] }),
      }));
      const tx = { select: lockedRead(eventLogRow()), update: vi.fn(() => ({ set })) };
      dbMock.transaction.mockImplementation((async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) as never);
      return set;
    }
    const compiled = { alertTemplateId: 't', alertRuleId: 'r', automationId: 'a', hash: 'h' };

    it.each([
      ['omitted keeps a stored raw blob', { name: 'Renamed' }, RAW_LEAF, undefined],
      ['omitted keeps a stored kind-shaped value', { name: 'Renamed' }, RECOVERY, undefined],
      ['null clears it', { autoResolveConditions: null }, RAW_LEAF, null],
      ['a new value replaces it', { autoResolveConditions: RECOVERY }, RAW_LEAF, RECOVERY],
    ])('%s', async (_name, body, stored, expected) => {
      mockExisting(eventLogRow({ autoResolveConditions: stored }));
      const set = captureWrite();
      const compile = vi.spyOn(monitorCompiler, 'compileMonitorInTx').mockResolvedValue(compiled);
      try {
        await patch(body);
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ autoResolveConditions: expected }));
      } finally {
        compile.mockRestore();
      }
    });
  });

  it('a recovery-only patch on a cpu monitor is refused, though the schema cannot see the kind', async () => {
    mockExisting(existingRow());
    await expect(patch({ autoResolveConditions: RECOVERY })).rejects.toThrow(/autoResolveConditions/);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('a recovery-only patch on an event_log monitor is accepted', async () => {
    mockExisting(eventLogRow());
    await patch({ autoResolveConditions: RECOVERY });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });

  it('changing the kind away from event_log re-checks the stored kind-shaped value', async () => {
    mockExisting(eventLogRow({ autoResolveConditions: RECOVERY }));
    await expect(patch({ kind: 'cpu', condition: { operator: 'gt', value: 90 } })).rejects.toThrow(/autoResolveConditions/);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('changing the kind and clearing the recovery condition in one patch is accepted', async () => {
    mockExisting(eventLogRow({ autoResolveConditions: RECOVERY }));
    await patch({ kind: 'cpu', condition: { operator: 'gt', value: 90 }, autoResolveConditions: null });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });

  it('a stored raw blob survives a kind change: it was never kind-shaped', async () => {
    mockExisting(eventLogRow({ autoResolveConditions: RAW_LEAF }));
    await patch({ kind: 'cpu', condition: { operator: 'gt', value: 90 } });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });

  it('an unrelated edit never re-judges a stored value, even one that could not be saved today', async () => {
    mockExisting(eventLogRow({ autoResolveConditions: { conditions: [RAW_LEAF] } }));
    await patch({ name: 'Renamed', kind: 'event_log' });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });

  it('a raw blob sent in a patch must be one the condition handlers accept', async () => {
    mockExisting(eventLogRow());
    await expect(patch({ autoResolveConditions: { type: 'no_such_handler' } })).rejects.toThrow(/autoResolveConditions/);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('an unchanged raw blob sent back in a patch is accepted', async () => {
    mockExisting(eventLogRow({ autoResolveConditions: RAW_LEAF }));
    await patch({ autoResolveConditions: RAW_LEAF });
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('monitor delivery channels go through the shared channel check', () => {
  const refuse = async () => {
    const { DeliveryWriteError, CHANNELS_NOT_AVAILABLE_MESSAGE } = await import('../delivery/routingRuleWrites');
    throw new DeliveryWriteError(400, CHANNELS_NOT_AVAILABLE_MESSAGE);
  };
  beforeEach(() => {
    channelCheckMock.mockReset();
    channelCheckMock.mockResolvedValue(undefined);
  });

  it('create: a channel the writer cannot see or the owner cannot use is refused before any write', async () => {
    channelCheckMock.mockImplementation(refuse);
    await expect(
      createMonitorDefinition(input({ deliveryMode: 'channels', deliveryChannelIds: ['channel-foreign'] }), auth()),
    ).rejects.toThrow(MonitorValidationError);
    expect(channelCheckMock).toHaveBeenCalledWith(
      ['channel-foreign'], { orgId: ORG, partnerId: null }, expect.objectContaining({ scope: 'organization' }), { keep: [] }, expect.anything(),
    );
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("create: the owner's own channels pass the check and reach the write", async () => {
    await expect(
      createMonitorDefinition(input({ deliveryMode: 'channels', deliveryChannelIds: ['channel-own'] }), auth()),
    ).rejects.toThrow('transaction should not be reached');
    expect(channelCheckMock).toHaveBeenCalledWith(
      ['channel-own'], { orgId: ORG, partnerId: null }, expect.anything(), { keep: [] }, expect.anything(),
    );
  });

  it('update: ids the monitor already holds stay valid; a new one is checked and can be refused', async () => {
    mockExisting(existingRow({ deliveryMode: 'channels', deliveryChannelIds: ['channel-held'] }));
    channelCheckMock.mockImplementation(refuse);
    await expect(
      updateMonitorDefinition('monitor-1', { deliveryChannelIds: ['channel-held', 'channel-foreign'] } as UpdateMonitorDefinitionInput, auth()),
    ).rejects.toThrow(MonitorValidationError);
    expect(channelCheckMock).toHaveBeenCalledWith(
      ['channel-held', 'channel-foreign'], { orgId: ORG, partnerId: null }, expect.anything(), { keep: ['channel-held'] }, expect.anything(),
    );
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});

describe('monitor responses that run code follow the automation rule', () => {
  const SCRIPT_ID = '66666666-6666-4666-8666-666666666666';
  const mfaAuth = () => auth({ token: { mfa: true } } as Partial<AuthContext>);
  const withPerms = (...permissions: Array<[string, string]>) =>
    permsMock.mockResolvedValue({
      permissions: permissions.map(([resource, action]) => ({ resource, action })),
      partnerId: PARTNER, orgId: ORG, roleId: 'r', scope: 'organization',
    });
  const responses = (...actions: unknown[]) => actions as CreateMonitorDefinitionInput['responses'];

  it('create: a run_script response needs scripts:execute; nothing is written', async () => {
    withPerms(['alerts', 'write']);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'run_script', scriptId: SCRIPT_ID }) }), mfaAuth()),
    ).rejects.toMatchObject({ name: 'ConfigPolicyCodeAuthoringError', code: 'SCRIPTS_EXECUTE_REQUIRED', status: 403 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('create: an execute_command recurrence action needs scripts:execute', async () => {
    withPerms(['alerts', 'write']);
    await expect(
      createMonitorDefinition(
        input({ recurrenceActions: responses({ type: 'execute_command', command: 'whoami' }) as CreateMonitorDefinitionInput['recurrenceActions'] }),
        mfaAuth(),
      ),
    ).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('create: a deploy_software response needs devices:execute', async () => {
    withPerms(['alerts', 'write'], ['scripts', 'execute']);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'deploy_software', catalogId: SCRIPT_ID }) }), mfaAuth()),
    ).rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED', status: 403 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("create: a script monitor's diagnostic script needs scripts:execute", async () => {
    withPerms(['alerts', 'write']);
    await expect(
      createMonitorDefinition(
        input({ kind: 'script', condition: { scriptId: SCRIPT_ID, intervalMinutes: 60, timeoutSeconds: 300, breachOnNonZeroExit: true } }),
        mfaAuth(),
      ),
    ).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('create: a script the caller cannot use is refused', async () => {
    withPerms(['alerts', 'write'], ['scripts', 'execute']);
    mockSelectQueue([undefined]);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'run_script', scriptId: SCRIPT_ID }) }), mfaAuth()),
    ).rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE', status: 400 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('create: a caller with scripts:execute and access to the script reaches the write', async () => {
    withPerms(['alerts', 'write'], ['scripts', 'execute']);
    mockSelectQueue([{ id: SCRIPT_ID, orgId: ORG, isSystem: false }]);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'run_script', scriptId: SCRIPT_ID }) }), mfaAuth()),
    ).rejects.toThrow('transaction should not be reached in these cases');
  });

  it('create: an internal system principal (the legacy alerting conversion) is not judged on a person', async () => {
    withPerms();
    const system = auth({ principal: { kind: 'system', reason: 'feature-config-resolution' }, scope: 'system' } as Partial<AuthContext>);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'execute_command', command: 'Restart-Service Spooler' }) }), system),
    ).rejects.toThrow('transaction should not be reached in these cases');
    expect(permsMock).not.toHaveBeenCalled();
  });

  it('create: a platform-admin user session in system scope is still judged on its own permissions', async () => {
    withPerms(['alerts', 'write']);
    const admin = auth({ principal: { kind: 'user_session' }, scope: 'system' } as Partial<AuthContext>);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'execute_command', command: 'whoami' }) }), admin),
    ).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });

  it('create: a monitor that runs no code needs no permission lookup', async () => {
    await expect(createMonitorDefinition(input(), mfaAuth())).rejects.toThrow('transaction should not be reached in these cases');
    expect(permsMock).not.toHaveBeenCalled();
  });

  it('create: a conversion preview, which is always rolled back, is not judged', async () => {
    withPerms(['alerts', 'write']);
    await expect(
      createMonitorDefinition(input({ responses: responses({ type: 'run_script', scriptId: SCRIPT_ID }) }), mfaAuth(), { rolledBackTrial: true }),
    ).rejects.toThrow('transaction should not be reached in these cases');
    expect(permsMock).not.toHaveBeenCalled();
  });

  it('update: a rename that keeps a run_script response needs scripts:execute', async () => {
    withPerms(['alerts', 'write']);
    mockExisting(existingRow({ responses: [{ type: 'run_script', scriptId: SCRIPT_ID }] }));
    await expect(
      updateMonitorDefinition('monitor-1', { name: 'Renamed' } as UpdateMonitorDefinitionInput, mfaAuth()),
    ).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('update: turning it on needs scripts:execute too', async () => {
    withPerms(['alerts', 'write']);
    mockExisting(existingRow({ enabled: false, responses: [{ type: 'execute_command', command: 'whoami' }] }));
    await expect(
      updateMonitorDefinition('monitor-1', { enabled: true } as UpdateMonitorDefinitionInput, mfaAuth()),
    ).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('update: only turning it off needs nothing more', async () => {
    withPerms(['alerts', 'write']);
    mockExisting(existingRow({ responses: [{ type: 'run_script', scriptId: SCRIPT_ID }] }));
    await expect(
      updateMonitorDefinition('monitor-1', { enabled: false } as UpdateMonitorDefinitionInput, mfaAuth()),
    ).rejects.toThrow('transaction should not be reached in these cases');
    expect(permsMock).not.toHaveBeenCalled();
  });

  it('create: an automatic restart of the watched service, which the agent performs, needs nothing more', async () => {
    withPerms(['alerts', 'write']);
    await expect(
      createMonitorDefinition(
        input({ responses: responses({ type: 'execute_command', kind: 'restart_service', command: '', maxAttempts: 3, cooldownSeconds: 300 }) }),
        mfaAuth(),
      ),
    ).rejects.toThrow('transaction should not be reached in these cases');
    expect(permsMock).not.toHaveBeenCalled();
  });

  it('create: a restart response that carries a command is a command', async () => {
    withPerms(['alerts', 'write']);
    await expect(
      createMonitorDefinition(
        input({ responses: responses({ type: 'execute_command', kind: 'restart_service', command: 'whoami' }) }),
        mfaAuth(),
      ),
    ).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it('update: a run-as identity already stored is kept by a caller who may run scripts but not choose one', async () => {
    withPerms(['alerts', 'write'], ['scripts', 'execute']);
    dbMock.select.mockReset();
    mockSelectQueue([
      existingRow({ responses: [{ type: 'run_script', scriptId: SCRIPT_ID, runAs: 'system' }] }),
      { id: SCRIPT_ID, orgId: ORG, isSystem: false },
    ]);
    await expect(
      updateMonitorDefinition('monitor-1', { name: 'Renamed' } as UpdateMonitorDefinitionInput, mfaAuth()),
    ).rejects.toThrow('transaction should not be reached in these cases');
  });

  it('update: removing every code-running response needs nothing more', async () => {
    withPerms(['alerts', 'write']);
    mockExisting(existingRow({ responses: [{ type: 'run_script', scriptId: SCRIPT_ID }] }));
    await expect(
      updateMonitorDefinition('monitor-1', { responses: [] } as unknown as UpdateMonitorDefinitionInput, mfaAuth()),
    ).rejects.toThrow('transaction should not be reached in these cases');
  });
});
