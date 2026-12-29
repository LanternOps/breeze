import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../middleware/auth';
import { PartnerWideWriteDeniedError } from '../partnerWideAccess';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../siteCeilingAccess';
import { AgentAccessDeniedError, assertAgentWriteAllowed } from './access';
import { ResearchAgentEditError } from './researchAgentEdit';
import { TroubleshootAgentEditError } from './troubleshootAgentEdit';

const state = vi.hoisted(() => ({
  currentRow: null as Record<string, unknown> | null,
  listRows: [] as Array<Record<string, unknown>>,
  returnedRow: null as Record<string, unknown> | null,
  insertedValues: null as Record<string, unknown> | null,
  updatedValues: null as Record<string, unknown> | null,
  assertScriptIdsAuthorizable: vi.fn(async () => undefined),
  selectWhere: undefined as unknown,
  selectFor: undefined as unknown,
  audit: vi.fn(),
  publish: vi.fn(),
  validateRecipients: vi.fn(),
  hasResolvableAgentRecipient: vi.fn(),
  ensureManagedTriageAutomation: vi.fn(),
  setManagedAutomationEnabled: vi.fn(),
  syncManagedAutomation: vi.fn(),
  validateAuthorizationKeys: vi.fn(),
  ensureDefaultPatchSchedule: vi.fn(async () => ({ created: true })),
  transactions: 0,
}));

const schema = vi.hoisted(() => ({
  aiAgents: {
    id: 'aiAgents.id',
    orgId: 'aiAgents.orgId',
    partnerId: 'aiAgents.partnerId',
    disabledAt: 'aiAgents.disabledAt',
    createdAt: 'aiAgents.createdAt',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ and: conditions }),
  desc: (column: unknown) => ({ desc: column }),
  eq: (column: unknown, value: unknown) => ({ eq: [column, value] }),
  isNull: (column: unknown) => ({ isNull: column }),
  or: (...conditions: unknown[]) => ({ or: conditions }),
}));

vi.mock('../../db/schema', () => ({ aiAgents: schema.aiAgents }));

vi.mock('../../db', () => ({
  withDbTransactionIfHeld: (fn: () => unknown) => fn(),
  db: {
    // AI patch agent W01: the default-schedule hook runs in a SAVEPOINT
    // (`db.transaction(tx => …)`); the fake hands the callback a sentinel tx.
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      state.transactions += 1;
      return fn({ tx: true });
    }),
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((condition: unknown) => {
          state.selectWhere = condition;
          const rows = state.currentRow ? [state.currentRow] : [];
          return ({
          // `.limit(n)` must itself be awaitable (getAgent/createAgent's
          // duplicate check both `await` it directly with no further
          // chaining) AND support a chained `.for('update')` (withAgentRowLocked)
          // — a plain Promise is a valid target for an extra method since
          // promises are ordinary objects.
          limit: vi.fn(() => {
            const result = Promise.resolve(rows) as Promise<unknown[]> & { for: (mode: string) => Promise<unknown[]> };
            result.for = vi.fn((mode: string) => {
              state.selectFor = mode;
              return Promise.resolve(rows);
            });
            return result;
          }),
          orderBy: vi.fn(async () => state.listRows),
        });
        }),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        state.insertedValues = values;
        return { returning: vi.fn(async () => state.returnedRow ? [state.returnedRow] : []) };
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        state.updatedValues = values;
        return {
          where: vi.fn(() => ({
            returning: vi.fn(async () => state.returnedRow ? [state.returnedRow] : []),
          })),
        };
      }),
    })),
  },
}));

// Membership validation has its own suite (recipients.test.ts) against mocked
// membership queries; here it is stubbed so this suite's fixtures count as
// valid-membership, and the CONTRACT — called with the owner and exactly the
// recipients object that will be stored, before any write — is asserted below.
vi.mock('./recipients', () => {
  class InvalidAgentRecipientsError extends Error {
    readonly code = 'invalid_recipients';
    constructor(public invalidUserIds: string[], public invalidRoleIds: string[]) {
      super('invalid_recipients');
      this.name = 'InvalidAgentRecipientsError';
    }
  }
  return {
    InvalidAgentRecipientsError,
    validateAgentRecipients: state.validateRecipients,
    hasResolvableAgentRecipient: state.hasResolvableAgentRecipient,
  };
});

// Real POLICY_DECIDABLE_TIER3 membership/registry semantics have their own
// exhaustive suite (policyDecidable.test.ts). Real aiTools.ts/aiGuardrails.ts
// also pull in the full db/schema barrel (peripheralEventTypeEnum et al.),
// which this file's minimal `../../db/schema` mock does not provide — so this
// is isolated the same way ./recipients is above: a controllable stub whose
// CONTRACT (called with exactly the keys this write is setting, before
// anything is written) is what agentService.ts owns and this suite asserts.
const entriesGrantingNothing = vi.hoisted(() => vi.fn((_entries: readonly string[]): string[] => []));
vi.mock('./allowlistEntryCheck', () => ({ entriesGrantingNothing }));
vi.mock('./scriptAuthorization', () => ({ assertScriptIdsAuthorizable: state.assertScriptIdsAuthorizable }));
vi.mock('../actionIntents/policyDecidable', () => ({
  validateAuthorizationKeys: state.validateAuthorizationKeys,
}));

vi.mock('./managedAutomation', () => ({
  ensureManagedTriageAutomation: state.ensureManagedTriageAutomation,
  setManagedAutomationEnabled: state.setManagedAutomationEnabled,
  syncManagedAutomation: state.syncManagedAutomation,
}));

vi.mock('../auditService', () => ({ createAuditLog: state.audit }));
// #12951 — switching an agent off stops its live runs once the write commits.
// `agentWasSwitchedOff` (agentSwitchOff.ts) stays REAL — it is the rule under test here; the
// post-commit sweep itself is covered in aiAgentRunStop.integration.test.ts.
const scheduleStopRunsOfSwitchedOffAgent = vi.hoisted(() => vi.fn());
vi.mock('./runStop', () => ({ scheduleStopRunsOfSwitchedOffAgent }));
vi.mock('./scheduleService', () => ({ ensureDefaultPatchSchedule: state.ensureDefaultPatchSchedule }));
vi.mock('../eventBus', () => ({ getEventBus: () => ({ publish: state.publish }) }));
// W05 (#7603) / W08 (#7606): a policy binds by offering id, judged for the
// WRITER. Its own suite is agentOfferingBinding.test.ts.
const bindAgentOffering = vi.hoisted(() => vi.fn(async (
  _owner: unknown, offeringId: string | null, _writer?: unknown,
): Promise<{ offeringId: string | null; offeringPartnerId: string | null }> => (
  offeringId === null
    ? { offeringId: null, offeringPartnerId: null }
    : { offeringId, offeringPartnerId: 'p1' })));
vi.mock('./agentOfferingBinding', () => ({ bindAgentOffering }));
// NOT mocked on purpose. Stubbing isSupportedAgentMode made the "rejects the
// DB-legal act mode" test assert the STUB's opinion — adding 'act' (the wave-4
// autonomous-execution mode) to the real SUPPORTED_AGENT_MODES would have been
// a fully green change.
vi.mock('./effectivePolicy', () => ({
  normalizeAgentPolicy: (row: Record<string, unknown>) => ({
    enabled: row.enabled,
    mode: row.mode,
    toolAllowlist: row.toolAllowlist,
    protectedResources: row.protectedResources,
    limits: row.limits,
    triggers: row.triggers,
    recipients: row.recipients,
    actAssets: row.actAssets ?? { scriptIds: [] },
    instructions: row.instructions,
    cooldownSeconds: row.cooldownSeconds,
  }),
}));

import { db } from '../../db';
import {
  ActPrerequisitesNotMetError,
  AgentKindConflictError,
  InvalidSupervisedActionKeysError,
  ModeNotAllowedForKindError,
  SupervisedKeysGrantOnlyError,
  UnknownAllowlistEntryError,
  UnknownToolCapabilityError,
  UnsupportedAgentModeError,
  assertOrgRowSupervisedKeysGrantOnly,
  createAgent,
  disableAgent,
  listAgents,
  updateAgent,
  withAgentRowLocked,
} from './agentService';

function auth(over: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'u1', email: 'u@x', name: 'U', isPlatformAdmin: false },
    token: {
      sub: 'u1', email: 'u@x', roleId: 'r', orgId: null, partnerId: 'p1',
      scope: 'partner', type: 'access', mfa: true,
    },
    partnerId: 'p1',
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: ['o1'],
    partnerOrgAccess: 'all',
    orgCondition: (column: never) => eq(column, 'o1'),
    canAccessOrg: (id) => id === 'o1',
    ...over,
  } as AuthContext;
}

const storedRow = {
  id: 'a1',
  orgId: 'o1',
  partnerId: null,
  kind: 'alert_triage',
  name: 'Alert triage',
  enabled: true,
  mode: 'shadow',
  toolAllowlist: ['alerts:list'],
  protectedResources: {
    services: ['security-agent'],
    paths: ['/protected'],
    registryKeys: ['HKLM\\Software\\Protected'],
    deviceTags: ['critical'],
  },
  limits: {
    maxDevicesPerRun: 10,
    maxConcurrentRuns: 2,
    maxRunsPerHour: 20,
    maxTurnsPerRun: 30,
    maxBudgetCentsPerRun: 40,
    maxBudgetCentsPerDay: 50,
    wallClockSeconds: 60,
    maxFleetPercentPerDay: 70,
  },
  triggers: {
    alertSeverities: ['critical', 'high'],
    alertRuleIds: ['rule-1'],
    siteIds: ['site-1'],
    deviceGroupIds: ['group-1'],
    deviceTags: ['server'],
    respectMaintenanceWindows: true,
  },
  recipients: { userIds: ['u1'], roleIds: ['r1'] },
  actAssets: { scriptIds: [] },
  instructions: 'Be careful',
  cooldownSeconds: 900,
  disabledAt: null,
  disabledBy: null,
  createdBy: 'u1',
  lastUpdatedBy: 'u1',
  createdAt: new Date('2026-08-22T00:00:00Z'),
  updatedAt: new Date('2026-08-22T00:00:00Z'),
};

const createInput = {
  kind: 'alert_triage',
  name: 'Alert triage',
  enabled: false,
  mode: 'off',
  toolAllowlist: [],
  protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
  limits: storedRow.limits,
  triggers: storedRow.triggers,
  recipients: { userIds: [], roleIds: [] },
  actAssets: { scriptIds: [] },
  instructions: null,
  cooldownSeconds: 900,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.ensureManagedTriageAutomation.mockReset();
  state.ensureManagedTriageAutomation.mockResolvedValue(undefined);
  state.setManagedAutomationEnabled.mockReset();
  state.setManagedAutomationEnabled.mockResolvedValue(undefined);
  state.syncManagedAutomation.mockReset();
  state.syncManagedAutomation.mockResolvedValue(undefined);
  state.validateRecipients.mockResolvedValue(undefined);
  state.hasResolvableAgentRecipient.mockReset();
  state.hasResolvableAgentRecipient.mockResolvedValue(true);
  state.validateAuthorizationKeys.mockReset();
  state.validateAuthorizationKeys.mockImplementation((keys: string[]) => ({ ok: keys, rejected: [] }));
  state.currentRow = null;
  state.listRows = [];
  state.returnedRow = null;
  state.insertedValues = null;
  state.updatedValues = null;
  state.assertScriptIdsAuthorizable.mockClear();
  state.selectFor = undefined;
});

describe('assertAgentWriteAllowed', () => {
  it('partner-wide row needs canManagePartnerWidePolicies', () => {
    expect(() => assertAgentWriteAllowed(auth(), { orgId: null, partnerId: 'p1' })).not.toThrow();
    expect(() => assertAgentWriteAllowed(
      auth({ partnerOrgAccess: 'selected' }),
      { orgId: null, partnerId: 'p1' },
    )).toThrow(PartnerWideWriteDeniedError);
  });

  it('partner-wide row of another partner is denied', () => {
    expect(() => assertAgentWriteAllowed(auth(), { orgId: null, partnerId: 'p2' }))
      .toThrow(AgentAccessDeniedError);
  });

  it('org row needs org access', () => {
    expect(() => assertAgentWriteAllowed(auth(), { orgId: 'o1', partnerId: null })).not.toThrow();
    expect(() => assertAgentWriteAllowed(auth(), { orgId: 'o9', partnerId: null }))
      .toThrow(AgentAccessDeniedError);
  });

  it.each([
    ['one site', ['s1']],
    ['zero sites', []],
  ])('an org caller restricted to %s cannot write an org-wide agent', (_label, siteIds) => {
    const restricted = auth({ scope: 'organization', orgId: 'o1', partnerId: null, allowedSiteIds: siteIds });
    expect(() => assertAgentWriteAllowed(restricted, { orgId: 'o1', partnerId: null }))
      .toThrow(SITE_CEILING_WRITE_DENIED_MESSAGE);
    expect(() => assertAgentWriteAllowed(restricted, { orgId: 'o1', partnerId: null }))
      .toThrow(AgentAccessDeniedError);
  });

  it('an unrestricted org caller can still write its own org agent', () => {
    const unrestricted = auth({ scope: 'organization', orgId: 'o1', partnerId: null, allowedSiteIds: undefined });
    expect(() => assertAgentWriteAllowed(unrestricted, { orgId: 'o1', partnerId: null })).not.toThrow();
  });

  it('ai_agent principal can never write', () => {
    expect(() => assertAgentWriteAllowed(
      auth({ principal: { kind: 'ai_agent', agentId: 'a', runId: 'r' } }),
      { orgId: 'o1', partnerId: null },
    )).toThrow(AgentAccessDeniedError);
  });
});

describe('script authorization wiring (#5065, #5089 review)', () => {
  const S = '3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b';

  it('createAgent validates EVERY id of the create against the row\'s owner and kind, with the create\'s own allowlist, before writing', async () => {
    state.returnedRow = storedRow;

    await createAgent(
      auth(),
      { orgId: 'o1', partnerId: null },
      { ...createInput, toolAllowlist: ['run_script'], actAssets: { scriptIds: [S], supervisedActionKeys: [] } } as never,
    );

    expect(state.assertScriptIdsAuthorizable).toHaveBeenCalledWith(
      { orgId: 'o1', partnerId: null },
      createInput.kind,
      { existing: [], next: [S], toolAllowlist: ['run_script'] },
    );
    const assertOrder = state.assertScriptIdsAuthorizable.mock.invocationCallOrder[0] as number;
    const insertOrder = vi.mocked(db.insert).mock.invocationCallOrder[0] as number;
    expect(assertOrder).toBeLessThan(insertOrder);
  });

  it('updateAgent validates only what the patch sets, against the stored list and the POST-patch allowlist', async () => {
    state.currentRow = { ...storedRow, toolAllowlist: ['alerts:list'], actAssets: { scriptIds: ['old-id'], supervisedActionKeys: [] } };
    state.returnedRow = state.currentRow;

    await updateAgent(auth(), 'a1', { actAssets: { scriptIds: ['old-id', S] } } as never);
    expect(state.assertScriptIdsAuthorizable).toHaveBeenCalledWith(
      { orgId: 'o1', partnerId: null },
      storedRow.kind,
      { existing: ['old-id'], next: ['old-id', S], toolAllowlist: ['alerts:list'] },
    );

    state.assertScriptIdsAuthorizable.mockClear();
    await updateAgent(auth(), 'a1', { toolAllowlist: ['run_script'], actAssets: { scriptIds: [S] } } as never);
    expect(state.assertScriptIdsAuthorizable).toHaveBeenCalledWith(
      expect.anything(),
      storedRow.kind,
      expect.objectContaining({ toolAllowlist: ['run_script'] }),
    );

    state.assertScriptIdsAuthorizable.mockClear();
    await updateAgent(auth(), 'a1', { name: 'renamed' } as never);
    expect(state.assertScriptIdsAuthorizable).not.toHaveBeenCalled();
  });

  it('a rejected id aborts the write — nothing is inserted or updated', async () => {
    state.assertScriptIdsAuthorizable.mockRejectedValueOnce(new Error('invalid_script_ids'));
    await expect(createAgent(
      auth(),
      { orgId: 'o1', partnerId: null },
      { ...createInput, toolAllowlist: ['run_script'], actAssets: { scriptIds: [S], supervisedActionKeys: [] } } as never,
    )).rejects.toThrow('invalid_script_ids');
    expect(state.insertedValues).toBeNull();

    state.currentRow = storedRow;
    state.assertScriptIdsAuthorizable.mockRejectedValueOnce(new Error('invalid_script_ids'));
    await expect(updateAgent(auth(), 'a1', { actAssets: { scriptIds: [S] } } as never)).rejects.toThrow('invalid_script_ids');
    expect(state.updatedValues).toBeNull();
  });
});

describe('agent mutations', () => {
  it('seeds the managed automation from the inserted triage-agent row', async () => {
    const inserted = { ...storedRow, kind: 'triage', name: 'Triage Bot' };
    state.returnedRow = inserted;

    await createAgent(
      auth(),
      { orgId: 'o1', partnerId: null },
      { ...createInput, kind: 'triage', name: 'Triage Bot' } as never,
    );

    expect(state.ensureManagedTriageAutomation).toHaveBeenCalledTimes(1);
    expect(state.ensureManagedTriageAutomation).toHaveBeenCalledWith(expect.objectContaining({
      id: 'a1',
      kind: 'triage',
      name: 'Triage Bot',
      orgId: 'o1',
      partnerId: null,
      createdBy: 'u1',
    }));
  });

  it('hands the seeder the stored row\u2019s own enabled flag, not a hardcoded true', async () => {
    // createAiAgentSchema defaults enabled to false, so the seeded wiring must
    // start off with the agent. Passing the persisted row (rather than a
    // hand-built object) is what keeps the two in step.
    const inserted = { ...storedRow, kind: 'triage', name: 'Triage Bot', enabled: false };
    state.returnedRow = inserted;

    await createAgent(
      auth(),
      { orgId: 'o1', partnerId: null },
      { ...createInput, kind: 'triage', name: 'Triage Bot', enabled: false } as never,
    );

    expect(state.ensureManagedTriageAutomation).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  it('does not audit or publish a create whose managed automation seed fails', async () => {
    state.returnedRow = { ...storedRow, kind: 'triage' };
    state.ensureManagedTriageAutomation.mockRejectedValue(new Error('seed failed'));

    await expect(createAgent(
      auth(),
      { orgId: 'o1', partnerId: null },
      { ...createInput, kind: 'triage' } as never,
    )).rejects.toThrow('seed failed');

    expect(state.audit).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('creates through the write gate and records audit and event side effects', async () => {
    state.returnedRow = storedRow;

    await createAgent(auth(), { orgId: 'o1', partnerId: null }, createInput as never);

    expect(state.insertedValues).toMatchObject({ orgId: 'o1', partnerId: null, kind: 'alert_triage' });
    expect(state.validateRecipients).toHaveBeenCalledWith(
      { orgId: 'o1', partnerId: null },
      createInput.recipients,
    );
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai.agent.created', resourceType: 'ai_agent', resourceId: 'a1', result: 'success',
    }));
    expect(state.publish).toHaveBeenCalledWith(
      'ai.agent.policy_changed',
      'o1',
      expect.objectContaining({ agentId: 'a1', change: 'created' }),
      'ai-agents',
    );
  });

  it('refuses invalid recipients before anything is written', async () => {
    const { InvalidAgentRecipientsError } = await import('./recipients');
    state.validateRecipients.mockRejectedValue(
      new InvalidAgentRecipientsError(['u-bad'], []),
    );
    state.returnedRow = storedRow;

    await expect(createAgent(auth(), { orgId: 'o1', partnerId: null }, createInput as never))
      .rejects.toBeInstanceOf(InvalidAgentRecipientsError);
    expect(state.insertedValues).toBeNull();
    expect(state.audit).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();

    // Same contract on update: a recipients patch is validated (as the merged
    // object) before the UPDATE is issued.
    state.currentRow = storedRow;
    await expect(updateAgent(auth(), 'a1', { recipients: { userIds: ['u-bad'] } } as never))
      .rejects.toBeInstanceOf(InvalidAgentRecipientsError);
    expect(state.updatedValues).toBeNull();
  });

  it('refuses a second active agent of the same kind before the insert runs', async () => {
    // The partial unique indexes are the real boundary, but the whole request
    // runs in one transaction — a raised 23505 poisons it and the COMMIT 500s,
    // so the duplicate has to be caught before the INSERT is issued.
    state.currentRow = { id: 'existing' };
    state.returnedRow = storedRow;

    await expect(createAgent(auth(), { orgId: 'o1', partnerId: null }, createInput as never))
      .rejects.toBeInstanceOf(AgentKindConflictError);
    expect(state.insertedValues).toBeNull();
    expect(state.audit).not.toHaveBeenCalled();

    // Walk the bound predicate. Asserting only the control flow left this
    // vacuous with respect to the QUERY: it passed with isNull(disabledAt)
    // dropped, eq(kind) dropped, or the owner branch swapped — the exact
    // vacuous-where-clause shape that has bitten this repo before.
    const bound = JSON.stringify(state.selectWhere);
    expect(bound).toContain('alert_triage');
    expect(bound).toContain('aiAgents.disabledAt');
    expect(bound).toContain('o1');
  });

  it('checks the PARTNER slot, not an org slot, for a partner-wide create', async () => {
    state.currentRow = null;
    state.returnedRow = storedRow;

    await createAgent(auth(), { orgId: null, partnerId: 'p1' }, createInput as never);

    const bound = JSON.stringify(state.selectWhere);
    expect(bound).toContain('p1');
    expect(bound).toContain('aiAgents.orgId');
  });

  it('denies a partner-wide create without full partner authority', async () => {
    await expect(createAgent(
      auth({ partnerOrgAccess: 'selected' }),
      { orgId: null, partnerId: 'p1' },
      createInput as never,
    )).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(state.insertedValues).toBeNull();
  });

  it('never lets an org-scoped caller create, update, or disable a partner-wide row', async () => {
    const orgAuth = auth({ scope: 'organization', orgId: 'o1', partnerOrgAccess: 'selected' });
    const partnerRow = { ...storedRow, orgId: null, partnerId: 'p1' };
    state.currentRow = partnerRow;
    state.returnedRow = partnerRow;

    await expect(createAgent(
      orgAuth,
      { orgId: null, partnerId: 'p1' },
      createInput as never,
    )).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    await expect(updateAgent(orgAuth, 'a1', { name: 'No' }))
      .rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    await expect(disableAgent(orgAuth, 'a1'))
      .rejects.toBeInstanceOf(PartnerWideWriteDeniedError);

    expect(state.insertedValues).toBeNull();
    expect(state.updatedValues).toBeNull();
    expect(state.audit).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();
  });

  // AI patch agent W04 (#5750): `triggers.alertCategories: null` on a PATCH
  // clears a stored filter (deletes the key) instead of storing a null.
  it('clears triggers.alertCategories when the patch sends null, leaving every sibling alone', async () => {
    state.currentRow = { ...storedRow, triggers: { ...storedRow.triggers, alertCategories: ['patching'] } };
    state.returnedRow = state.currentRow;

    await updateAgent(auth(), 'a1', { triggers: { alertCategories: null } } as never);

    const triggers = (state.updatedValues as { triggers: Record<string, unknown> }).triggers;
    expect(triggers).not.toHaveProperty('alertCategories');
    expect(triggers).toMatchObject(storedRow.triggers);
  });

  it('deep-merges every nested patch object so stored siblings survive', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;

    await updateAgent(auth(), 'a1', {
      protectedResources: { paths: ['/new-path'] },
      limits: { maxDevicesPerRun: 7 },
      triggers: { respectMaintenanceWindows: false },
      recipients: { userIds: ['u2'] },
    } as never);

    expect(state.updatedValues).toMatchObject({
      protectedResources: {
        services: ['security-agent'],
        paths: ['/new-path'],
        registryKeys: ['HKLM\\Software\\Protected'],
        deviceTags: ['critical'],
      },
      limits: { ...storedRow.limits, maxDevicesPerRun: 7 },
      triggers: { ...storedRow.triggers, respectMaintenanceWindows: false },
      recipients: { ...storedRow.recipients, userIds: ['u2'] },
    });
    // The validated object IS the merged object that gets stored — validating
    // only the patch would let a stale-but-stored sibling id survive unchecked.
    expect(state.validateRecipients).toHaveBeenCalledWith(
      { orgId: 'o1', partnerId: null },
      { ...storedRow.recipients, userIds: ['u2'] },
    );
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai.agent.updated', resourceId: 'a1', result: 'success',
    }));
    expect(state.publish).toHaveBeenCalledWith(
      'ai.agent.policy_changed',
      'o1',
      expect.objectContaining({ agentId: 'a1', change: 'updated' }),
      'ai-agents',
    );
  });

  it('does not allow owner fields to re-own an existing row', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;

    await updateAgent(auth(), 'a1', {
      name: 'Renamed', ownerScope: 'partner', orgId: null, partnerId: 'p1',
    } as never);

    expect(state.updatedValues).not.toHaveProperty('ownerScope');
    expect(state.updatedValues).not.toHaveProperty('orgId');
    expect(state.updatedValues).not.toHaveProperty('partnerId');
    // No recipients in the patch → no membership validation round-trip.
    expect(state.validateRecipients).not.toHaveBeenCalled();
  });

  it('rejects an unsupported mode value even though act now ships (Task 6, #3826)', async () => {
    state.currentRow = storedRow;

    await expect(updateAgent(auth(), 'a1', { mode: 'bogus' } as never))
      .rejects.toBeInstanceOf(UnsupportedAgentModeError);
    expect(state.updatedValues).toBeNull();
  });

  it('rejects shadow mode for a designer agent with ModeNotAllowedForKindError (Fleet Designer W01)', async () => {
    state.currentRow = { ...storedRow, kind: 'designer' };

    await expect(updateAgent(auth(), 'a1', { mode: 'shadow' } as never))
      .rejects.toBeInstanceOf(ModeNotAllowedForKindError);
    expect(state.updatedValues).toBeNull();
  });


  describe('act-mode activation prerequisites (Task 6, #3826)', () => {
    it('accepts an update to act mode when the merged row already has a resolvable recipient and an act-eligible surface', async () => {
      const actReady = {
        ...storedRow,
        toolAllowlist: ['run_script'],
        actAssets: { scriptIds: ['s-1'] },
      };
      state.currentRow = actReady;
      state.returnedRow = { ...actReady, mode: 'act' };

      await updateAgent(auth(), 'a1', { mode: 'act' } as never);

      expect(state.updatedValues).toMatchObject({ mode: 'act' });
      expect(state.hasResolvableAgentRecipient).toHaveBeenCalledWith(
        { orgId: 'o1', partnerId: null },
        actReady.recipients,
      );
    });

    it('refuses an update to act mode with no act-eligible allowlisted surface', async () => {
      state.currentRow = { ...storedRow, toolAllowlist: ['alerts:list'] };

      const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['act_eligible_tool']);
      expect(state.updatedValues).toBeNull();
    });

    it('a designer agent needs a recipient but no act-eligible surface — it only writes reports (Fleet Designer W01)', async () => {
      const designer = { ...storedRow, kind: 'designer', toolAllowlist: [], actAssets: { scriptIds: [] } };
      state.currentRow = designer;
      state.returnedRow = { ...designer, mode: 'act' };
      state.hasResolvableAgentRecipient.mockResolvedValueOnce(true);

      await updateAgent(auth(), 'a1', { mode: 'act' } as never);
      expect(state.updatedValues).toMatchObject({ mode: 'act' });
    });

    it('a designer agent without a resolvable recipient is still refused act mode (Fleet Designer W01)', async () => {
      state.currentRow = { ...storedRow, kind: 'designer', toolAllowlist: [], actAssets: { scriptIds: [] } };
      state.hasResolvableAgentRecipient.mockResolvedValueOnce(false);

      const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['recipient']);
      expect(state.updatedValues).toBeNull();
    });

    it("run_script alone does not count unless actAssets has at least one authorized script", async () => {
      state.currentRow = { ...storedRow, toolAllowlist: ['run_script'], actAssets: { scriptIds: [] } };

      const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['act_eligible_tool']);
    });

    it('accepts a scoped `tool:action` allowlist entry (manage_services:restart) — the guardrail honours it too, so the tightest act config must not be refused', async () => {
      const actReady = {
        ...storedRow,
        toolAllowlist: ['manage_services:restart'],
      };
      state.currentRow = actReady;
      state.returnedRow = { ...actReady, mode: 'act' };

      await updateAgent(auth(), 'a1', { mode: 'act' } as never);

      expect(state.updatedValues).toMatchObject({ mode: 'act' });
    });

    it("a non-null supervisedActionKeys set alone satisfies act_eligible_tool — a policy-decide-only agent (no run_script/manage_services/disk_cleanup/execute_playbook manifest surface) must still be able to enter act mode (Task 5, #3827)", async () => {
      // security_scan is POLICY_DECIDABLE_TIER3-eligible but is NOT in
      // ACT_MANIFEST/ACT_ELIGIBLE_TOOL_NAMES (that set is the wave-4
      // rule-equivalent-operation manifest, a different lane) — before this
      // fix, an agent configured ONLY for policy-decide on security_scan/
      // manage_startup_items/manage_scheduled_tasks (no wave-4 act-lane
      // surface at all) could never activate act mode: hasActEligibleSurface
      // would see an empty intersection with ACT_ELIGIBLE_TOOL_NAMES and
      // reject with act_eligible_tool even though supervisedActionKeys was
      // correctly configured.
      const actReady = {
        ...storedRow,
        toolAllowlist: ['security_scan'],
        actAssets: { scriptIds: [], supervisedActionKeys: ['security_scan:quarantine'] },
      };
      state.currentRow = actReady;
      state.returnedRow = { ...actReady, mode: 'act' };

      await updateAgent(auth(), 'a1', { mode: 'act' } as never);

      expect(state.updatedValues).toMatchObject({ mode: 'act' });
    });

    it('an empty supervisedActionKeys does NOT satisfy act_eligible_tool on its own — still requires a real wave-4 manifest surface', async () => {
      state.currentRow = {
        ...storedRow,
        toolAllowlist: ['security_scan'],
        actAssets: { scriptIds: [], supervisedActionKeys: [] },
      };

      const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['act_eligible_tool']);
      expect(state.updatedValues).toBeNull();
    });

    it('refuses an update to act mode with no resolvable recipient', async () => {
      state.hasResolvableAgentRecipient.mockResolvedValue(false);
      state.currentRow = { ...storedRow, toolAllowlist: ['manage_services'] };

      const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['recipient']);
      expect(state.updatedValues).toBeNull();
    });

    it('reports BOTH missing prerequisites together, not just the first', async () => {
      state.hasResolvableAgentRecipient.mockResolvedValue(false);
      state.currentRow = { ...storedRow, toolAllowlist: ['alerts:list'] };

      const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['recipient', 'act_eligible_tool']);
    });

    it('checks prerequisites against the MERGED row, not the raw patch — an allowlist-only patch on an already act-mode agent is refused when it narrows away the surface', async () => {
      state.currentRow = { ...storedRow, mode: 'act', toolAllowlist: ['run_script'], actAssets: { scriptIds: ['s-1'] } };

      const err = await updateAgent(auth(), 'a1', { toolAllowlist: ['alerts:list'] } as never).catch((e) => e);
      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect(state.updatedValues).toBeNull();
    });

    it('does not check prerequisites for a write that does not resolve to act mode', async () => {
      state.hasResolvableAgentRecipient.mockResolvedValue(false);
      state.currentRow = { ...storedRow, mode: 'shadow', toolAllowlist: ['alerts:list'] };
      state.returnedRow = { ...storedRow, mode: 'shadow', instructions: 'Updated' };

      await updateAgent(auth(), 'a1', { instructions: 'Updated' } as never);

      expect(state.hasResolvableAgentRecipient).not.toHaveBeenCalled();
      expect(state.updatedValues).toMatchObject({ instructions: 'Updated' });
    });

    it('gates createAgent the same way, before the insert runs', async () => {
      state.hasResolvableAgentRecipient.mockResolvedValue(true);
      state.returnedRow = storedRow;

      const err = await createAgent(
        auth(),
        { orgId: 'o1', partnerId: null },
        { ...createInput, mode: 'act', toolAllowlist: [] } as never,
      ).catch((e) => e);

      expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
      expect((err as ActPrerequisitesNotMetError).missing).toEqual(['act_eligible_tool']);
      expect(state.insertedValues).toBeNull();
    });

    it('a create with a satisfied surface and recipient succeeds', async () => {
      state.hasResolvableAgentRecipient.mockResolvedValue(true);
      state.returnedRow = { ...storedRow, mode: 'act', toolAllowlist: ['manage_services'] };

      await createAgent(
        auth(),
        { orgId: 'o1', partnerId: null },
        { ...createInput, mode: 'act', toolAllowlist: ['manage_services'], recipients: { userIds: ['u1'], roleIds: [] } } as never,
      );

      expect(state.insertedValues).toMatchObject({ mode: 'act' });
    });
  });

  describe('supervisedActionKeys write-time validation (wave 5 Part B, #3827)', () => {
    it('refuses a create whose supervisedActionKeys is rejected by validateAuthorizationKeys, before the insert runs', async () => {
      state.returnedRow = storedRow;
      state.validateAuthorizationKeys.mockReturnValue({
        ok: [],
        rejected: [{ key: 'bogus_key', reason: 'not registered in POLICY_DECIDABLE_TIER3' }],
      });

      const err = await createAgent(
        auth(),
        { orgId: 'o1', partnerId: null },
        { ...createInput, actAssets: { scriptIds: [], supervisedActionKeys: ['bogus_key'] } } as never,
      ).catch((e) => e);

      expect(err).toBeInstanceOf(InvalidSupervisedActionKeysError);
      expect((err as InvalidSupervisedActionKeysError).rejected).toEqual([
        { key: 'bogus_key', reason: 'not registered in POLICY_DECIDABLE_TIER3' },
      ]);
      expect(state.validateAuthorizationKeys).toHaveBeenCalledWith(['bogus_key']);
      expect(state.insertedValues).toBeNull();
      expect(state.audit).not.toHaveBeenCalled();
    });

    it('refuses an org-owned create adding a supervisedActionKeys the row does not already hold (spec §4.4, grant-only), before the insert runs', async () => {
      // Value-validation alone (validateAuthorizationKeys) would accept this
      // key — it is a real POLICY_DECIDABLE_TIER3 key. What must still refuse
      // it is the separate grant-only rule: an ORG row may only go from not
      // having a key to having one via the four-eyes grant executor
      // (supervisedKeyGrant.ts), never through create/update.
      const err = await createAgent(
        auth(),
        { orgId: 'o1', partnerId: null },
        { ...createInput, actAssets: { scriptIds: [], supervisedActionKeys: ['manage_services:restart'] } } as never,
      ).catch((e) => e);

      expect(err).toBeInstanceOf(SupervisedKeysGrantOnlyError);
      expect((err as SupervisedKeysGrantOnlyError).rejected).toEqual([
        { key: 'manage_services:restart', reason: 'grant_only' },
      ]);
      expect(state.insertedValues).toBeNull();
      expect(state.audit).not.toHaveBeenCalled();
    });

    // A partner-owned row is the CEILING and is edited directly (never
    // through the grant executor), so this fixture must own the row at the
    // partner axis, not the org axis — an org-owned create with the same
    // supervisedActionKeys patch is now refused by the grant-only rule above.
    it('accepts a partner-owned create whose supervisedActionKeys validateAuthorizationKeys accepts', async () => {
      state.returnedRow = {
        ...storedRow,
        orgId: null,
        partnerId: 'p1',
        actAssets: { scriptIds: [], supervisedActionKeys: ['manage_services:restart'] },
      };

      await createAgent(
        auth(),
        { orgId: null, partnerId: 'p1' },
        { ...createInput, actAssets: { scriptIds: [], supervisedActionKeys: ['manage_services:restart'] } } as never,
      );

      expect(state.validateAuthorizationKeys).toHaveBeenCalledWith(['manage_services:restart']);
      expect(state.insertedValues).toMatchObject({
        actAssets: { scriptIds: [], supervisedActionKeys: ['manage_services:restart'] },
      });
    });

    it('an absent or empty supervisedActionKeys is a no-op — validateAuthorizationKeys is never called', async () => {
      state.returnedRow = storedRow;

      await createAgent(auth(), { orgId: 'o1', partnerId: null }, createInput as never);

      expect(state.validateAuthorizationKeys).not.toHaveBeenCalled();
      expect(state.insertedValues).not.toBeNull();
    });

    it('refuses an update whose supervisedActionKeys patch is rejected, before the update runs', async () => {
      state.currentRow = storedRow;
      state.validateAuthorizationKeys.mockReturnValue({
        ok: [],
        rejected: [{ key: 'bogus_key', reason: 'not registered in POLICY_DECIDABLE_TIER3' }],
      });

      const err = await updateAgent(auth(), 'a1', {
        actAssets: { supervisedActionKeys: ['bogus_key'] },
      } as never).catch((e) => e);

      expect(err).toBeInstanceOf(InvalidSupervisedActionKeysError);
      expect(state.updatedValues).toBeNull();
    });

    // A partner-owned row is the CEILING and is edited directly, so this
    // fixture must own the row at the partner axis, not the org axis — an
    // org-owned update adding a key it does not already hold is now refused
    // by the grant-only rule (spec §4.4), covered separately below.
    it('accepts an update to a partner-owned row whose supervisedActionKeys patch validateAuthorizationKeys accepts, merged onto stored actAssets', async () => {
      state.currentRow = { ...storedRow, orgId: null, partnerId: 'p1', actAssets: { scriptIds: ['s-1'] } };
      state.returnedRow = { ...storedRow, orgId: null, partnerId: 'p1' };

      await updateAgent(auth(), 'a1', {
        actAssets: { supervisedActionKeys: ['security_scan:quarantine'] },
      } as never);

      expect(state.validateAuthorizationKeys).toHaveBeenCalledWith(['security_scan:quarantine']);
      expect(state.updatedValues).toMatchObject({
        actAssets: { scriptIds: ['s-1'], supervisedActionKeys: ['security_scan:quarantine'] },
      });
    });

    it('refuses an org-owned update adding a supervisedActionKeys the row does not already hold (spec §4.4, grant-only), before the update runs', async () => {
      state.currentRow = { ...storedRow, actAssets: { scriptIds: ['s-1'] } };

      const err = await updateAgent(auth(), 'a1', {
        actAssets: { supervisedActionKeys: ['security_scan:quarantine'] },
      } as never).catch((e) => e);

      expect(err).toBeInstanceOf(SupervisedKeysGrantOnlyError);
      expect((err as SupervisedKeysGrantOnlyError).rejected).toEqual([
        { key: 'security_scan:quarantine', reason: 'grant_only' },
      ]);
      expect(state.updatedValues).toBeNull();
    });

    it('allows an org-owned update that keeps or removes an already-held supervisedActionKeys entry', async () => {
      state.currentRow = {
        ...storedRow,
        actAssets: { scriptIds: [], supervisedActionKeys: ['security_scan:quarantine'] },
      };
      state.returnedRow = { ...storedRow, actAssets: { scriptIds: [], supervisedActionKeys: [] } };

      await updateAgent(auth(), 'a1', {
        actAssets: { supervisedActionKeys: [] },
      } as never);

      expect(state.updatedValues).toMatchObject({
        actAssets: { scriptIds: [], supervisedActionKeys: [] },
      });
    });

    it('does NOT re-validate a stored supervisedActionKeys value on an update that never touches actAssets — stored-but-registry-dropped keys are tolerated-but-inert, not write-blocking', async () => {
      state.currentRow = {
        ...storedRow,
        actAssets: { scriptIds: [], supervisedActionKeys: ['now_dropped_from_registry'] },
      };
      state.returnedRow = { ...storedRow, instructions: 'Updated' };

      await updateAgent(auth(), 'a1', { instructions: 'Updated' } as never);

      expect(state.validateAuthorizationKeys).not.toHaveBeenCalled();
      expect(state.updatedValues).toMatchObject({ instructions: 'Updated' });
    });

    it('an update patch that sets actAssets but omits supervisedActionKeys does not re-validate the untouched stored value', async () => {
      state.currentRow = {
        ...storedRow,
        actAssets: { scriptIds: [], supervisedActionKeys: ['now_dropped_from_registry'] },
      };
      state.returnedRow = storedRow;

      await updateAgent(auth(), 'a1', { actAssets: { scriptIds: ['s-2'] } } as never);

      expect(state.validateAuthorizationKeys).not.toHaveBeenCalled();
      expect(state.updatedValues).not.toBeNull();
    });
  });

  it('soft-disables and records audit and event side effects', async () => {
    state.currentRow = storedRow;
    state.returnedRow = { ...storedRow, enabled: false, disabledAt: new Date() };

    await disableAgent(auth(), 'a1');

    expect(state.updatedValues).toMatchObject({ enabled: false, disabledBy: 'u1' });
    expect(state.updatedValues?.disabledAt).toBeInstanceOf(Date);
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai.agent.disabled', resourceId: 'a1', result: 'success',
    }));
    expect(state.publish).toHaveBeenCalledWith(
      'ai.agent.policy_changed',
      'o1',
      expect.objectContaining({ agentId: 'a1', change: 'disabled' }),
      'ai-agents',
    );
    expect(state.setManagedAutomationEnabled).toHaveBeenCalledWith('a1', false);
  });

  it('#12951: disabling an agent schedules the stop of its live runs, naming the person', async () => {
    state.currentRow = storedRow;
    state.returnedRow = { ...storedRow, enabled: false, disabledAt: new Date() };

    await disableAgent(auth(), 'a1');

    expect(scheduleStopRunsOfSwitchedOffAgent).toHaveBeenCalledTimes(1);
    expect(scheduleStopRunsOfSwitchedOffAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a1', orgId: 'o1', partnerId: null, kind: storedRow.kind }),
      { userId: 'u1', email: 'u@x' },
    );
  });

  it.each([
    ['enabled → false', { enabled: false }],
    ["mode → 'off'", { mode: 'off' }],
  ])('#12951: switching an agent off by PATCH (%s) schedules the stop of its live runs', async (_label, patch) => {
    state.currentRow = { ...storedRow, kind: 'triage' };
    state.returnedRow = { ...storedRow, kind: 'triage', ...patch };

    await updateAgent(auth(), 'a1', patch as never);

    expect(scheduleStopRunsOfSwitchedOffAgent).toHaveBeenCalledTimes(1);
    expect(scheduleStopRunsOfSwitchedOffAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a1', kind: 'triage' }),
      { userId: 'u1', email: 'u@x' },
    );
  });

  it('#12951: an edit that leaves the agent live stops nothing', async () => {
    state.currentRow = { ...storedRow, kind: 'triage' };
    state.returnedRow = { ...storedRow, kind: 'triage', name: 'Renamed' };

    await updateAgent(auth(), 'a1', { name: 'Renamed' });

    expect(scheduleStopRunsOfSwitchedOffAgent).not.toHaveBeenCalled();
  });

  it('syncs a renamed agent to its managed automation', async () => {
    state.currentRow = { ...storedRow, kind: 'triage' };
    state.returnedRow = { ...storedRow, kind: 'triage', name: 'Renamed' };

    await updateAgent(auth(), 'a1', { name: 'Renamed' });

    expect(state.syncManagedAutomation).toHaveBeenCalledWith('a1', { name: 'Renamed' });
  });

  it('re-enables the managed automation when its agent is enabled', async () => {
    state.currentRow = { ...storedRow, kind: 'triage', enabled: false };
    state.returnedRow = { ...storedRow, kind: 'triage', enabled: true };

    await updateAgent(auth(), 'a1', { enabled: true });

    expect(state.syncManagedAutomation).toHaveBeenCalledWith('a1', { enabled: true });
  });

  it('does not sync the managed automation when name and enabled are unchanged', async () => {
    state.currentRow = { ...storedRow, kind: 'triage' };
    state.returnedRow = { ...storedRow, kind: 'triage', instructions: 'Updated guidance' };

    await updateAgent(auth(), 'a1', { instructions: 'Updated guidance' });

    expect(state.syncManagedAutomation).not.toHaveBeenCalled();
  });

  it('publishes partner-wide mutations instead of silently skipping them', async () => {
    state.returnedRow = { ...storedRow, orgId: null, partnerId: 'p1' };

    await createAgent(auth(), { orgId: null, partnerId: 'p1' }, createInput as never);

    expect(state.publish).toHaveBeenCalledWith(
      'ai.agent.policy_changed',
      'p1',
      expect.objectContaining({ agentId: 'a1', change: 'created', ownerScope: 'partner' }),
      'ai-agents',
    );
  });
});

// Task 8 (#4192): a read-modify-write of `actAssets` (the jsonb A2's
// promote/demote executors will also patch) without a row lock loses a
// concurrent key append. `withAgentRowLocked` is the one place every writer
// of that column is meant to route through — updateAgent here, promote/demote
// in a later PR.
describe('withAgentRowLocked', () => {
  it('locks one row FOR UPDATE, bound by the same accessible-agent predicate as getAgent', async () => {
    state.currentRow = storedRow;

    const seen = await withAgentRowLocked(auth(), 'a1', async (row) => row);

    expect(seen).toBe(storedRow);
    expect(state.selectFor).toBe('update');
    // Walk the bound predicate the same way the create-conflict tests do
    // above — asserting only that a row came back would pass even with the
    // org/id predicate silently dropped.
    const bound = JSON.stringify(state.selectWhere);
    expect(bound).toContain('aiAgents.id');
    expect(bound).toContain('a1');
    expect(bound).toContain('aiAgents.orgId');
    expect(bound).toContain('o1');
  });

  it('throws AgentAccessDeniedError instead of running fn when the predicate excludes the row', async () => {
    state.currentRow = null;
    const fn = vi.fn(async (row: unknown) => row);

    await expect(withAgentRowLocked(auth(), 'missing', fn)).rejects.toBeInstanceOf(AgentAccessDeniedError);
    expect(fn).not.toHaveBeenCalled();
  });

  // Fix round 1/5 (Critical): the system-caller (auth: null) branch used to
  // drop the tenancy predicate to `id` alone. It must now bind `id + org_id`
  // from opts, the same way the auth branch binds `id + accessibleAgentCondition`.
  it('system caller (auth: null) binds id + org_id from opts, not id alone', async () => {
    state.currentRow = storedRow; // storedRow.orgId === 'o1'

    const seen = await withAgentRowLocked(null, 'a1', async (row) => row, { orgId: 'o1' });

    expect(seen).toBe(storedRow);
    expect(state.selectFor).toBe('update');
    const bound = JSON.stringify(state.selectWhere);
    expect(bound).toContain('aiAgents.id');
    expect(bound).toContain('a1');
    expect(bound).toContain('aiAgents.orgId');
    expect(bound).toContain('o1');
  });

  it('system caller with a mismatched orgId throws AgentAccessDeniedError rather than returning the row', async () => {
    // The mock's `where` returns state.currentRow unconditionally (there is
    // no real SQL engine here), so a predicate miss is simulated the same
    // way as the auth-bound "excludes the row" test above. The assertion on
    // state.selectWhere below is what actually proves the mismatched orgId
    // was bound into the predicate rather than silently ignored.
    state.currentRow = null;
    const fn = vi.fn(async (row: unknown) => row);

    await expect(
      withAgentRowLocked(null, 'a1', fn, { orgId: 'wrong-org' }),
    ).rejects.toBeInstanceOf(AgentAccessDeniedError);
    expect(fn).not.toHaveBeenCalled();
    const bound = JSON.stringify(state.selectWhere);
    expect(bound).toContain('aiAgents.orgId');
    expect(bound).toContain('wrong-org');
  });

  it('system caller without opts.orgId throws AgentInvariantError before issuing any SELECT', async () => {
    state.currentRow = storedRow;
    const fn = vi.fn(async (row: unknown) => row);

    // @ts-expect-error — exercising the runtime guard behind the overload that
    // makes this uncallable at compile time.
    await expect(withAgentRowLocked(null, 'a1', fn)).rejects.toThrow(/requires opts\.orgId/);
    expect(fn).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('agent policy model by offering (AI model registry W05, #7603)', () => {
  const owner = { orgId: 'o1', partnerId: null };

  it('create with offeringId binds it for the writer and stores the offering, no model string (W08)', async () => {
    state.returnedRow = storedRow;
    await createAgent(auth(), owner, { ...createInput, offeringId: 'opus' } as never);
    expect(bindAgentOffering).toHaveBeenCalledWith(owner, 'opus', { userId: 'u1' });
    expect(state.insertedValues).toMatchObject({ offeringId: 'opus', offeringPartnerId: 'p1' });
    expect(state.insertedValues).not.toHaveProperty('model');
  });

  it('create with no offering writes an unbound policy (follows the assignment)', async () => {
    state.returnedRow = storedRow;
    await createAgent(auth(), owner, createInput as never);
    expect(state.insertedValues).toMatchObject({ offeringId: null, offeringPartnerId: null });
    expect(state.insertedValues).not.toHaveProperty('model');
  });

  it('a rejected binding writes nothing', async () => {
    const { AgentModelNotAllowedError } = await import('./agentModelErrors');
    bindAgentOffering.mockRejectedValueOnce(new AgentModelNotAllowedError('nope', 'not_permitted'));
    state.returnedRow = storedRow;
    await expect(createAgent(auth(), owner, { ...createInput, offeringId: 'opus' } as never))
      .rejects.toMatchObject({ status: 400, code: 'not_permitted' });
    expect(state.insertedValues).toBeNull();
  });

  it('a permission refusal for the writer writes nothing (403 passes through)', async () => {
    const { AgentModelNotAllowedError } = await import('./agentModelErrors');
    bindAgentOffering.mockRejectedValueOnce(new AgentModelNotAllowedError('Your role does not allow this AI model.', 'permission_required'));
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    await expect(updateAgent(auth(), 'a1', { offeringId: 'opus' } as never)).rejects.toMatchObject({ status: 403, code: 'permission_required' });
    expect(state.updatedValues).toBeNull();
  });

  it('update without offeringId never binds', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { name: 'renamed' } as never);
    expect(bindAgentOffering).not.toHaveBeenCalled();
    expect(state.updatedValues).not.toHaveProperty('offeringId');
    expect(state.updatedValues).not.toHaveProperty('model');
  });

  it('update binds BEFORE the row lock (no registry reads under it), then writes the binding (Codex review finding 6)', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    let lockedWhenBound: unknown = 'not-called';
    bindAgentOffering.mockImplementationOnce(async (_owner: unknown, offeringId: string | null) => {
      lockedWhenBound = state.selectFor;
      return { offeringId, offeringPartnerId: 'p1' };
    });
    await updateAgent(auth(), 'a1', { offeringId: 'opus' } as never);
    expect(bindAgentOffering).toHaveBeenCalledWith(owner, 'opus', { userId: 'u1' });
    expect(lockedWhenBound).toBeUndefined();
    expect(state.selectFor).toBe('update');
    expect(state.updatedValues).toMatchObject({ offeringId: 'opus', offeringPartnerId: 'p1' });
    expect(state.updatedValues).not.toHaveProperty('model');
  });

  it('update with offeringId null clears the binding (agent follows the assignment)', async () => {
    state.currentRow = { ...storedRow, offeringId: 'opus', offeringPartnerId: 'p1' };
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { offeringId: null } as never);
    expect(state.updatedValues).toMatchObject({ offeringId: null, offeringPartnerId: null });
  });

  it('update with offeringId null on an already-unbound row is a no-op for the binding', async () => {
    state.currentRow = { ...storedRow, offeringId: null, offeringPartnerId: null };
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { offeringId: null, name: 'Renamed' } as never);
    expect(bindAgentOffering).not.toHaveBeenCalled();
    expect(state.updatedValues).not.toHaveProperty('offeringId');
  });

  it('re-saving the SAME offering is a no-op for the binding (an unrelated edit never 403s on it)', async () => {
    state.currentRow = { ...storedRow, offeringId: 'opus', offeringPartnerId: 'p1' };
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { offeringId: 'opus', name: 'Renamed' } as never);
    expect(bindAgentOffering).not.toHaveBeenCalled();
    expect(state.updatedValues).not.toHaveProperty('offeringId');
  });

  it('an owner change between the binding and the lock writes nothing (the bound owner is re-checked)', async () => {
    const { AgentModelNotAllowedError } = await import('./agentModelErrors');
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    bindAgentOffering.mockImplementationOnce(async (_owner: unknown, offeringId: string | null) => {
      // A concurrent org merge re-points the row before the lock is taken.
      state.currentRow = { ...storedRow, orgId: 'o2' };
      return { offeringId, offeringPartnerId: 'p1' };
    });
    await expect(updateAgent(auth({ canAccessOrg: () => true }), 'a1', { offeringId: 'opus' } as never))
      .rejects.toBeInstanceOf(AgentModelNotAllowedError);
    expect(state.updatedValues).toBeNull();
  });
});

describe('updateAgent row lock', () => {
  it('acquires the lock before validating recipients or issuing the UPDATE', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;

    await updateAgent(auth(), 'a1', { recipients: { userIds: ['u1'], roleIds: [] } } as never);

    const selectOrder = vi.mocked(db.select).mock.invocationCallOrder[0] as number;
    const validateOrder = state.validateRecipients.mock.invocationCallOrder[0] as number;
    const updateOrder = vi.mocked(db.update).mock.invocationCallOrder[0] as number;
    expect(selectOrder).toBeLessThan(validateOrder);
    expect(selectOrder).toBeLessThan(updateOrder);
    // Fix round 1/5 (Important): call-order alone is satisfied by the
    // pre-refactor select-then-validate-then-update code too (no FOR UPDATE
    // involved) — it does not prove updateAgent is actually routing through
    // withAgentRowLocked's lock. This is the one assertion that does: the
    // mock's `.for()` chain only gets invoked by withAgentRowLocked's own
    // `.limit(1).for('update')` call, never by a plain `getAgent`-style read.
    expect(state.selectFor).toBe('update');
  });

  it('a disabled row seen inside the lock still throws AgentAccessDeniedError', async () => {
    state.currentRow = { ...storedRow, disabledAt: new Date('2026-08-01T00:00:00Z') };

    await expect(updateAgent(auth(), 'a1', { name: 'Renamed' })).rejects.toBeInstanceOf(AgentAccessDeniedError);
    expect(state.updatedValues).toBeNull();
    expect(state.validateRecipients).not.toHaveBeenCalled();
  });
});

describe('listAgents', () => {
  it('binds a tenant predicate — RLS is not the only defence', async () => {
    // Previously this asserted back the rows the mock supplied, which is true
    // of any implementation including one with no WHERE at all. A contextless
    // caller runs as scope='system', so an unscoped read here returns every
    // partner's agents.
    state.listRows = [storedRow];
    state.selectWhere = undefined;
    await expect(listAgents(auth())).resolves.toEqual([storedRow]);
    expect(state.selectWhere, 'listAgents issued an unscoped read').toBeDefined();

    // A partner-scoped caller also reaches partner-wide rows (org_id IS NULL).
    const partnerSql = JSON.stringify(state.selectWhere ?? {});
    expect(partnerSql).toContain('p1');

    // An org-scoped caller must NOT: an org token carries a partnerId but never
    // passes breeze_has_partner_access.
    state.selectWhere = undefined;
    await listAgents(auth({ scope: 'organization', orgId: 'o1', partnerOrgAccess: null }));
    expect(JSON.stringify(state.selectWhere ?? {})).not.toContain('p1');
  });
});

describe('assertOrgRowSupervisedKeysGrantOnly (spec §4.4)', () => {
  const org = { orgId: 'org-1', partnerId: 'p-1' };
  const partner = { orgId: null, partnerId: 'p-1' };

  it('rejects an org row adding a key it does not already hold', () => {
    expect(() => assertOrgRowSupervisedKeysGrantOnly(org, [], ['manage_services:restart']))
      .toThrow(SupervisedKeysGrantOnlyError);
    try {
      assertOrgRowSupervisedKeysGrantOnly(org, ['manage_services:stop'], ['manage_services:stop', 'manage_services:restart']);
      expect.fail('expected SupervisedKeysGrantOnlyError to throw');
    } catch (e) {
      expect((e as SupervisedKeysGrantOnlyError).rejected).toEqual([{ key: 'manage_services:restart', reason: 'grant_only' }]);
    }
  });

  it('allows an org row to keep or remove keys', () => {
    expect(() => assertOrgRowSupervisedKeysGrantOnly(org, ['manage_services:restart'], ['manage_services:restart'])).not.toThrow();
    expect(() => assertOrgRowSupervisedKeysGrantOnly(org, ['manage_services:restart'], [])).not.toThrow();
    expect(() => assertOrgRowSupervisedKeysGrantOnly(org, ['manage_services:restart'], undefined)).not.toThrow();
  });

  it('leaves partner rows alone (their keys are the ceiling, edited directly)', () => {
    expect(() => assertOrgRowSupervisedKeysGrantOnly(partner, [], ['manage_services:restart'])).not.toThrow();
  });
});

// AI patch agent W01 (#5747, OD-9 A) — enabling a partner-wide patch agent
// creates its default 02:00 schedule; a failure there never fails the enable.
describe('default patch schedule on enable', () => {
  beforeEach(() => {
    state.ensureDefaultPatchSchedule.mockReset().mockResolvedValue({ created: true });
    state.transactions = 0;
  });

  it('ensures the default schedule in a SAVEPOINT when a patch agent is created', async () => {
    state.returnedRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: true };
    await createAgent(auth(), { orgId: null, partnerId: 'p1' }, { ...createInput, kind: 'patch', enabled: true } as never);
    expect(state.transactions).toBe(1);
    expect(state.ensureDefaultPatchSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'patch', partnerId: 'p1', enabled: true }),
      { tx: true },
    );
  });

  it('never touches schedules for a non-patch agent', async () => {
    state.returnedRow = { ...storedRow, kind: 'triage' };
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, { ...createInput, kind: 'triage' } as never);
    expect(state.ensureDefaultPatchSchedule).not.toHaveBeenCalled();
    expect(state.transactions).toBe(0);
  });

  it('ensures it on the enabled false -> true transition of a patch agent, and not otherwise', async () => {
    state.currentRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: false };
    state.returnedRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: true };
    await updateAgent(auth(), 'a1', { enabled: true });
    expect(state.ensureDefaultPatchSchedule).toHaveBeenCalledTimes(1);

    state.ensureDefaultPatchSchedule.mockClear();
    state.currentRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: true };
    state.returnedRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: true, name: 'x' };
    await updateAgent(auth(), 'a1', { name: 'x' });
    expect(state.ensureDefaultPatchSchedule).not.toHaveBeenCalled();
  });

  it('does not fail the enable when schedule creation throws', async () => {
    state.ensureDefaultPatchSchedule.mockRejectedValue(new Error('boom'));
    state.currentRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: false };
    state.returnedRow = { ...storedRow, kind: 'patch', orgId: null, partnerId: 'p1', enabled: true };
    await expect(updateAgent(auth(), 'a1', { enabled: true })).resolves.toMatchObject({ enabled: true });
    expect(state.audit).toHaveBeenCalled();
  });
});

describe('built-in research agent edits through updateAgent (W2)', () => {
  const research = {
    ...storedRow, orgId: null, partnerId: 'p1', kind: 'research', mode: 'act', toolAllowlist: [],
    actAssets: { scriptIds: [] }, recipients: { userIds: [], roleIds: [] }, createdBy: null, provisionedBy: 'system:remediation_research',
  };

  it('disabling succeeds with no act prerequisites (no recipient, no act-eligible tool)', async () => {
    state.currentRow = research;
    state.returnedRow = { ...research, enabled: false };
    await updateAgent(auth(), 'a1', { enabled: false } as never);
    expect(state.updatedValues).toMatchObject({ enabled: false });
    expect(state.hasResolvableAgentRecipient).not.toHaveBeenCalled();
  });

  it('a research cap update succeeds', async () => {
    state.currentRow = research;
    state.returnedRow = research;
    await updateAgent(auth(), 'a1', { limits: { researchDeepBudgetCentsPerRun: 40 } } as never);
    expect(state.updatedValues).toMatchObject({ limits: expect.objectContaining({ researchDeepBudgetCentsPerRun: 40 }) });
  });

  it('anything else is a research edit refusal, never an act-prerequisite error', async () => {
    state.currentRow = research;
    const err = await updateAgent(auth(), 'a1', { mode: 'off', toolAllowlist: ['run_script'] } as never).catch((e) => e);
    expect(err).toBeInstanceOf(ResearchAgentEditError);
    expect((err as ResearchAgentEditError).fields).toEqual(['mode', 'toolAllowlist']);
    expect(state.updatedValues).toBeNull();
  });

  it('the exemption is research-only: a triage agent in act mode still needs its prerequisites', async () => {
    state.currentRow = { ...storedRow, toolAllowlist: ['alerts:list'] };
    const err = await updateAgent(auth(), 'a1', { mode: 'act' } as never).catch((e) => e);
    expect(err).toBeInstanceOf(ActPrerequisitesNotMetError);
  });
});

describe('research agent creation backstop (W2)', () => {
  const researchInput = { ...createInput, kind: 'research', mode: 'act', name: 'Fix research (built-in)' };

  it('refuses a partner-level research create even though ownerScope is omitted at the schema level', async () => {
    const err = await createAgent(auth(), { orgId: null, partnerId: 'p1' }, researchInput as never).catch((e) => e);
    expect(err).toBeInstanceOf(ResearchAgentEditError);
    expect((err as ResearchAgentEditError).fields).toEqual(['ownerScope']);
    expect(state.insertedValues).toBeNull();
  });

  it('allows an org-level research override carrying materialised limit defaults, with no recipient or act tool', async () => {
    state.returnedRow = { ...storedRow, kind: 'research' };
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, researchInput as never);
    expect(state.insertedValues).toMatchObject({ kind: 'research', orgId: 'o1', partnerId: null, createdBy: 'u1' });
    expect(state.hasResolvableAgentRecipient).not.toHaveBeenCalled();
  });
});

describe('built-in troubleshoot agent edits through updateAgent (#11084)', () => {
  const troubleshoot = {
    ...storedRow, orgId: null, partnerId: 'p1', kind: 'troubleshoot', mode: 'shadow', toolAllowlist: [],
    createdBy: null, provisionedBy: 'system:troubleshoot',
  };

  it.each([
    [{ mode: 'act' }, ['mode']],
    [{ toolAllowlist: ['run_script'] }, ['toolAllowlist']],
    [{ instructions: 'x' }, ['instructions']],
  ])('refuses %j with TroubleshootAgentEditError and issues no update', async (patch, fields) => {
    state.currentRow = troubleshoot;
    state.returnedRow = troubleshoot;
    const err = await updateAgent(auth(), 'a1', patch as never).catch((e) => e);
    expect(err).toBeInstanceOf(TroubleshootAgentEditError);
    expect((err as TroubleshootAgentEditError).fields).toEqual(fields);
    expect(state.updatedValues).toBeNull();
  });

  it('allows enabled + name', async () => {
    state.currentRow = troubleshoot;
    state.returnedRow = { ...troubleshoot, enabled: false, name: 'X' };
    await updateAgent(auth(), 'a1', { enabled: false, name: 'X' } as never);
    expect(state.updatedValues).toMatchObject({ enabled: false, name: 'X' });
  });

  // The provisioner is exempt from the partner-wide write gate only because the
  // user-facing edit path is gated here (partner-wide-write-coverage.test.ts).
  it('denies a permitted field to a caller without full partner authority, before any update', async () => {
    state.currentRow = troubleshoot;
    state.returnedRow = troubleshoot;
    await expect(updateAgent(auth({ partnerOrgAccess: 'selected' }), 'a1', { enabled: false } as never))
      .rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(state.updatedValues).toBeNull();
  });
});

describe('troubleshoot agent creation backstop (#11084)', () => {
  it('createAgent refuses kind troubleshoot with fields [kind] before any insert', async () => {
    const err = await createAgent(auth(), { orgId: 'o1', partnerId: null }, { ...createInput, kind: 'troubleshoot' } as never).catch((e) => e);
    expect(err).toBeInstanceOf(TroubleshootAgentEditError);
    expect((err as TroubleshootAgentEditError).fields).toEqual(['kind']);
    expect(state.insertedValues).toBeNull();
  });
});

describe('research create pinning (W2 review)', () => {
  it('overwrites every non-editable field with the provisioned shape but keeps editable research caps', async () => {
    state.returnedRow = { ...storedRow, kind: 'research' };
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, {
      ...createInput, kind: 'research', mode: 'act', name: 'Org research',
      instructions: 'x', toolAllowlist: ['run_script'],
      triggers: { ...storedRow.triggers, alertSeverities: ['low'] },
      limits: { ...storedRow.limits, researchDeepBudgetCentsPerRun: 40, maxActionsPerRun: 99 },
      recipients: { userIds: ['u9'], roleIds: [] },
    } as never);
    const v = state.insertedValues as Record<string, unknown>;
    expect(v.instructions).toBeNull();
    expect(v.toolAllowlist).toEqual([]);
    expect(v.mode).toBe('act');
    expect((v.triggers as { alertSeverities: string[] }).alertSeverities).toEqual(['critical', 'high']);
    expect(v.recipients).toEqual({ userIds: [], roleIds: [] });
    const limits = v.limits as Record<string, number>;
    expect(limits.researchDeepBudgetCentsPerRun).toBe(40);
    expect(limits.maxActionsPerRun).not.toBe(99);
  });
});

describe('research create pinning: offeringId (final fix F6)', () => {
  it('pins offeringId to null on a research create (not PATCH-editable, so never user-chosen)', async () => {
    state.returnedRow = { ...storedRow, kind: 'research' };
    bindAgentOffering.mockClear();
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, {
      ...createInput, kind: 'research', mode: 'act', name: 'Org research', offeringId: 'opus',
    } as never);
    expect(bindAgentOffering).toHaveBeenCalledWith({ orgId: 'o1', partnerId: null }, null, { userId: 'u1' });
  });
});

describe('added allowlist entries that would grant nothing (#13197)', () => {
  beforeEach(() => {
    entriesGrantingNothing.mockImplementation((entries) => entries.filter((e) => e.startsWith('gone')));
  });
  afterEach(() => {
    entriesGrantingNothing.mockReset().mockReturnValue([]);
  });

  it('create refuses them and names them, before any write', async () => {
    state.returnedRow = storedRow;
    const err = await createAgent(auth(), { orgId: 'o1', partnerId: null }, {
      ...createInput, toolAllowlist: ['gone_tool', 'manage_services:restart', 'gone_tool'],
    } as never).catch((e) => e);
    expect(err).toBeInstanceOf(UnknownAllowlistEntryError);
    expect((err as UnknownAllowlistEntryError).unknown).toEqual(['gone_tool']);
    expect(state.insertedValues).toBeNull();
  });

  it('update refuses an added one, before any write', async () => {
    state.currentRow = { ...storedRow, toolAllowlist: ['gone_before'] };
    state.returnedRow = storedRow;
    const err = await updateAgent(auth(), 'a1', { toolAllowlist: ['gone_before', 'gone_new'] } as never).catch((e) => e);
    expect((err as UnknownAllowlistEntryError).unknown).toEqual(['gone_new']);
    expect(state.updatedValues).toBeNull();
  });

  it('update keeps a stored one, and does not look at the list when it is not sent', async () => {
    state.currentRow = { ...storedRow, toolAllowlist: ['gone_before'] };
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { toolAllowlist: ['gone_before', 'manage_services:restart'] } as never);
    expect(state.updatedValues?.toolAllowlist).toEqual(['gone_before', 'manage_services:restart']);
    entriesGrantingNothing.mockClear();
    await updateAgent(auth(), 'a1', { name: 'Renamed' });
    expect(entriesGrantingNothing).not.toHaveBeenCalled();
  });
});

describe('toolCapabilitiesChosen write path (agent tool grants W2, #13236)', () => {
  it('create stores the sorted, de-duplicated list', async () => {
    state.returnedRow = storedRow;
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, {
      ...createInput, toolCapabilitiesChosen: ['tickets', 'alerts_monitoring', 'tickets'],
    } as never);
    expect(state.insertedValues?.toolCapabilitiesChosen).toEqual(['alerts_monitoring', 'tickets']);
  });

  it('create with the schema default [] stores []', async () => {
    state.returnedRow = storedRow;
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, { ...createInput, toolCapabilitiesChosen: [] } as never);
    expect(state.insertedValues?.toolCapabilitiesChosen).toEqual([]);
  });

  it('create with an id not in AGENT_CAPABILITIES throws UnknownToolCapabilityError before any write', async () => {
    state.returnedRow = storedRow;
    const err = await createAgent(auth(), { orgId: 'o1', partnerId: null }, {
      ...createInput, toolCapabilitiesChosen: ['tickets', 'no_such_capability', 'also_unknown'],
    } as never).catch((e) => e);
    expect(err).toBeInstanceOf(UnknownToolCapabilityError);
    expect((err as UnknownToolCapabilityError).code).toBe('unknown_tool_capability');
    expect((err as UnknownToolCapabilityError).unknown).toEqual(['also_unknown', 'no_such_capability']);
    expect(state.insertedValues).toBeNull();
  });

  it('update without the field puts no toolCapabilitiesChosen key in .set()', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { name: 'Renamed' });
    expect(state.updatedValues).not.toBeNull();
    expect('toolCapabilitiesChosen' in (state.updatedValues as object)).toBe(false);
  });

  it('update with [] clears, and with ids stores them sorted and de-duplicated', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { toolCapabilitiesChosen: [] });
    expect(state.updatedValues?.toolCapabilitiesChosen).toEqual([]);
    await updateAgent(auth(), 'a1', { toolCapabilitiesChosen: ['tickets', 'network', 'tickets'] });
    expect(state.updatedValues?.toolCapabilitiesChosen).toEqual(['network', 'tickets']);
  });

  it('update with an unknown id throws UnknownToolCapabilityError before any write', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    const err = await updateAgent(auth(), 'a1', { toolCapabilitiesChosen: ['bogus'] }).catch((e) => e);
    expect(err).toBeInstanceOf(UnknownToolCapabilityError);
    expect((err as UnknownToolCapabilityError).unknown).toEqual(['bogus']);
    expect(state.updatedValues).toBeNull();
  });

  it('a metadata-only update never reaches the allowlist column', async () => {
    state.currentRow = storedRow;
    state.returnedRow = storedRow;
    await updateAgent(auth(), 'a1', { toolCapabilitiesChosen: ['tickets'] });
    expect(state.updatedValues?.toolCapabilitiesChosen).toEqual(['tickets']);
    expect('toolAllowlist' in (state.updatedValues as object)).toBe(false);
  });

  it('research create stores [] whatever was sent', async () => {
    state.returnedRow = { ...storedRow, kind: 'research' };
    await createAgent(auth(), { orgId: 'o1', partnerId: null }, {
      ...createInput, kind: 'research', mode: 'act', name: 'Org research', toolCapabilitiesChosen: ['tickets'],
    } as never);
    expect(state.insertedValues?.toolCapabilitiesChosen).toEqual([]);
  });

  it('research PATCH carrying the field is refused by its existing guard', async () => {
    const research = {
      ...storedRow, orgId: null, partnerId: 'p1', kind: 'research', mode: 'act', toolAllowlist: [],
      recipients: { userIds: [], roleIds: [] }, createdBy: null, provisionedBy: 'system:remediation_research',
    };
    state.currentRow = research;
    state.returnedRow = research;
    const err = await updateAgent(auth(), 'a1', { toolCapabilitiesChosen: ['tickets'] }).catch((e) => e);
    expect(err).toBeInstanceOf(ResearchAgentEditError);
    expect((err as ResearchAgentEditError).fields).toEqual(['toolCapabilitiesChosen']);
    expect(state.updatedValues).toBeNull();
  });

  it('troubleshoot PATCH carrying the field is refused by its existing guard', async () => {
    const troubleshoot = {
      ...storedRow, orgId: null, partnerId: 'p1', kind: 'troubleshoot', mode: 'shadow', toolAllowlist: [],
      createdBy: null, provisionedBy: 'system:troubleshoot',
    };
    state.currentRow = troubleshoot;
    state.returnedRow = troubleshoot;
    const err = await updateAgent(auth(), 'a1', { toolCapabilitiesChosen: ['tickets'] }).catch((e) => e);
    expect(err).toBeInstanceOf(TroubleshootAgentEditError);
    expect((err as TroubleshootAgentEditError).fields).toEqual(['toolCapabilitiesChosen']);
    expect(state.updatedValues).toBeNull();
  });
});
