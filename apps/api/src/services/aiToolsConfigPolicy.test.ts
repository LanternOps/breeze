import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// RMM-QA-176 D9: ENABLE_2FA is a module constant (routes/auth/schemas.ts:10)
// that middleware/auth.ts's hasSatisfiedMfa short-circuits on. The established
// way to flip it per test is a getter on a partial module mock (precedent:
// routes/auth/login.test.ts:271-280, routes/devices/commands.test.ts:17-25).
// Defaults TRUE so no assertion here can be an "ENABLE_2FA is off in tests"
// artefact.
const { deleteConfigPolicyMock } = vi.hoisted(() => ({ deleteConfigPolicyMock: vi.fn() }));

const { policyEffectivelyEnablesHpCmslCollectionMock } = vi.hoisted(() => ({
  // Default: the policy does not collect, so every pre-existing assignment
  // case keeps its meaning.
  policyEffectivelyEnablesHpCmslCollectionMock: vi.fn(async () => false),
}));

const { policyEffectivelyArmsOemUpdatesMock } = vi.hoisted(() => ({
  // Default: the policy arms nothing, so every pre-existing case keeps its meaning.
  policyEffectivelyArmsOemUpdatesMock: vi.fn(async () => false),
}));

const {
  policyEffectivelyArmsPatchBitLockerMock,
  assignmentRemovalExposesPatchBitLockerMock,
  policyWithdrawalExposesPatchBitLockerMock,
  patchLinkDeleteExposesPatchBitLockerMock,
} = vi.hoisted(() => ({
  // Default (#13202): BitLocker suspension is off everywhere, so every
  // pre-existing case keeps its meaning.
  policyEffectivelyArmsPatchBitLockerMock: vi.fn(async (_id: string) => false),
  assignmentRemovalExposesPatchBitLockerMock: vi.fn(async (_assignment: unknown) => false),
  policyWithdrawalExposesPatchBitLockerMock: vi.fn(async (_id: string) => false),
  patchLinkDeleteExposesPatchBitLockerMock: vi.fn(async (_id: string) => false),
}));

const { policyEffectivelyArmsSecurityAgentsMock } = vi.hoisted(() => ({
  // Default: no enabled security agent, so every pre-existing case keeps its meaning.
  policyEffectivelyArmsSecurityAgentsMock: vi.fn(async () => false),
}));

const { policyEffectivelyCarriesPamLinkMock } = vi.hoisted(() => ({
  // Default: no pam link in effect, so every pre-existing case keeps its meaning.
  policyEffectivelyCarriesPamLinkMock: vi.fn(async (_id: string) => false),
}));

const { policyEffectivelyRunsDeviceActingAutomationMock } = vi.hoisted(() => ({
  // Default: the policy runs no device-acting automation (#13622), so every
  // pre-existing assignment case keeps its meaning.
  policyEffectivelyRunsDeviceActingAutomationMock: vi.fn(async () => false),
}));

const { WarrantyConsentErrorMock } = vi.hoisted(() => ({
  WarrantyConsentErrorMock: class WarrantyConsentError extends Error {
    readonly code = 'warranty_hp_cmsl_consent_required' as const;
    constructor(message: string) {
      super(message);
      this.name = 'WarrantyConsentError';
    }
  },
}));

const { PolicyHasChildrenErrorMock } = vi.hoisted(() => ({
  PolicyHasChildrenErrorMock: class PolicyHasChildrenError extends Error {
    readonly code = 'POLICY_HAS_CHILDREN' as const;
    constructor(public readonly children: { id: string; name: string }[]) {
      super('Configuration policy has child policies that inherit from it');
      this.name = 'PolicyHasChildrenError';
    }
  },
}));

const { enable2faState } = vi.hoisted(() => ({ enable2faState: { value: true } }));
const { groupWarningsMock } = vi.hoisted(() => ({ groupWarningsMock: vi.fn(async (): Promise<unknown[]> => []) }));
vi.mock('./configPolicyGroupGating', () => ({ selfReportedGroupAssignmentWarnings: groupWarningsMock }));

vi.mock('../routes/auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routes/auth/schemas')>();
  return {
    ...actual,
    get ENABLE_2FA() {
      return enable2faState.value;
    },
  };
});

const {
  assignPolicyMock,
  validateAssignmentTargetMock,
  authorizeAssignmentTargetMock,
  policyAccessConditionMock,
  policyReadConditionMock,
  filterLegibleMock,
  canManagePartnerWidePoliciesMock,
  createConfigPolicyMock,
  unassignPolicyMock,
} = vi.hoisted(() => ({
  assignPolicyMock: vi.fn(),
  validateAssignmentTargetMock: vi.fn(),
  // SR5-07 site sub-axis: default allow so existing (unrestricted) cases are
  // unaffected; site-scope tests override to assert denial.
  authorizeAssignmentTargetMock: vi.fn(async (): Promise<{ valid: boolean; error?: string }> => ({ valid: true })),
  policyAccessConditionMock: vi.fn(),
  policyReadConditionMock: vi.fn(),
  filterLegibleMock: vi.fn(async (_a: unknown, _p: unknown, rows: unknown[]) => [...rows]),
  canManagePartnerWidePoliciesMock: vi.fn(() => true),
  createConfigPolicyMock: vi.fn(),
  unassignPolicyMock: vi.fn(),
}));

const { auditToolWriteMock } = vi.hoisted(() => ({ auditToolWriteMock: vi.fn() }));
vi.mock('./aiToolsSecurityPolicyShared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./aiToolsSecurityPolicyShared')>()),
  auditToolWrite: auditToolWriteMock,
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
  },
  // The automation execute gate loads automationRuntime (for its action
  // normalizer) at call time; that module imports these.
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbTransaction: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));

// The calling user's permissions, read by the automation execute gate
// (automationExecuteGate.ts) for an automation that acts on devices. Default:
// devices:execute held, so cases about other rules keep their meaning.
const { userPermissionsState } = vi.hoisted(() => ({
  userPermissionsState: {
    value: {
      permissions: [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }],
      partnerId: null,
      orgId: null,
      roleId: 'role-1',
      scope: 'organization',
    } as unknown,
  },
}));
// Wrapped so one case can switch the vendor-updates activation gate off and
// prove the automation gate's own answer (#13622); real behaviour otherwise.
vi.mock('../routes/configurationPolicies/oemUpdatesGate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routes/configurationPolicies/oemUpdatesGate')>();
  return { ...actual, policyArmsOemUpdates: vi.fn(actual.policyArmsOemUpdates) };
});
vi.mock('./permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./permissions')>();
  // A case about executable rules or PAM sets execRules.perms; every other
  // case reads userPermissionsState (reset to null before each case below).
  return { ...actual, getUserPermissions: vi.fn(async () => execRules.perms.value ?? userPermissionsState.value) };
});

const { ruleSetGateMock } = vi.hoisted(() => ({
  ruleSetGateMock: vi.fn(async (): Promise<unknown> => ({ ok: true })),
}));
vi.mock('../routes/configurationPolicies/securityRuleSetGate', () => ({
  checkSecurityRuleSetsWrite: ruleSetGateMock,
}));

vi.mock('../db/schema', () => ({
  configurationPolicies: {
    id: 'configurationPolicies.id',
    orgId: 'configurationPolicies.orgId',
    partnerId: 'configurationPolicies.partnerId',
    name: 'configurationPolicies.name',
    status: 'configurationPolicies.status',
    updatedAt: 'configurationPolicies.updatedAt',
  },
  configPolicyFeatureLinks: {
    configPolicyId: 'configPolicyFeatureLinks.configPolicyId',
    featureType: 'configPolicyFeatureLinks.featureType',
  },
  configPolicyEffectiveFeatureLinks: {
    id: 'configPolicyEffectiveFeatureLinks.id',
    configPolicyId: 'configPolicyEffectiveFeatureLinks.configPolicyId',
    featureType: 'configPolicyEffectiveFeatureLinks.featureType',
    inherited: 'configPolicyEffectiveFeatureLinks.inherited',
  },
  configPolicyAssignments: {
    id: 'configPolicyAssignments.id',
    configPolicyId: 'configPolicyAssignments.configPolicyId',
    level: 'configPolicyAssignments.level',
    targetId: 'configPolicyAssignments.targetId',
  },
  automationPolicyCompliance: {},
}));

vi.mock('../routes/policyManagement/helpers', () => ({
  getConfigPolicyComplianceByPolicy: vi.fn(async () => new Map()),
  complianceDeviceInOrg: vi.fn(() => undefined),
  complianceSiteCondition: vi.fn(() => undefined),
  currentConfigRuleResult: vi.fn(() => undefined),
}));

vi.mock('./configPolicyLegibleAssignments', () => ({ filterLegibleAssignments: filterLegibleMock }));

const { codeAuthorityForToolCallerMock } = vi.hoisted(() => ({
  codeAuthorityForToolCallerMock: vi.fn(async () => ({ scriptsExecute: false, canAccessOrg: () => true })),
}));
vi.mock('./configPolicyCodeAuthoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyCodeAuthoring')>()),
  codeAuthorityForToolCaller: codeAuthorityForToolCallerMock,
}));
const { execRules } = vi.hoisted(() => ({
  execRules: {
    inForce: vi.fn(async (_id: string) => false),
    policyLinks: vi.fn(async (_id: string) => false),
    perms: { value: null as null | { permissions: Array<{ resource: string; action: string }> } },
  },
}));
vi.mock('./configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: execRules.inForce,
  policyEffectivelyLinksExecutableRules: execRules.policyLinks,
}));
// What a linked software policy does by itself (configPolicyAutomaticSoftwareChange.test.ts reads the rows).
const { changes } = vi.hoisted(() => ({
  changes: {
    inForce: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    policyLinks: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    parentBrings: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    listBrings: vi.fn(async (..._args: unknown[]): Promise<'uninstall' | 'install' | null> => null),
  },
}));
vi.mock('./configPolicyAutomaticSoftwareChange', () => ({
  softwarePolicyChangeInForce: changes.inForce,
  policyEffectiveSoftwareChange: changes.policyLinks,
  parentPolicySoftwareChange: changes.parentBrings,
  defaultListLinkSoftwareChange: changes.listBrings,
}));

vi.mock('./configurationPolicy', () => ({
  resolveEffectiveConfig: vi.fn(),
  previewEffectiveConfig: vi.fn(),
  assignPolicy: assignPolicyMock,
  unassignPolicy: unassignPolicyMock,
  getConfigPolicy: vi.fn(),
  createConfigPolicy: createConfigPolicyMock,
  updateConfigPolicy: vi.fn(),
  deleteConfigPolicy: deleteConfigPolicyMock,
  addFeatureLink: vi.fn(),
  updateFeatureLink: vi.fn(),
  removeFeatureLink: vi.fn(),
  isBackupProfileReference: vi.fn(async () => false),
  // #12594: apply_configuration_policy reads the policy's own links for the
  // Helper branding check; default to none so every other case keeps its meaning.
  listFeatureLinks: vi.fn(async () => []),
  listAssignments: vi.fn(async () => []),
  validateAssignmentTarget: validateAssignmentTargetMock,
  authorizeAssignmentTarget: authorizeAssignmentTargetMock,
  canManagePartnerWidePolicies: canManagePartnerWidePoliciesMock,
  policyAccessCondition: policyAccessConditionMock,
  policyReadCondition: policyReadConditionMock,
  PolicyNotReadableError: class PolicyNotReadableError extends Error {},
  PARTNER_WIDE_WRITE_DENIED_MESSAGE: 'partner-wide write denied',
  // The real class shape — the handler branches on `instanceof`, so the mock has
  // to export a constructor or that check throws on `undefined`.
  PolicyHasChildrenError: PolicyHasChildrenErrorMock,
  WarrantyConsentError: WarrantyConsentErrorMock,
  policyEffectivelyEnablesHpCmslCollection: policyEffectivelyEnablesHpCmslCollectionMock,
  policyEffectivelyArmsOemUpdates: policyEffectivelyArmsOemUpdatesMock,
  policyEffectivelyArmsPatchBitLocker: policyEffectivelyArmsPatchBitLockerMock,
  assignmentRemovalExposesPatchBitLocker: assignmentRemovalExposesPatchBitLockerMock,
  policyWithdrawalExposesPatchBitLocker: policyWithdrawalExposesPatchBitLockerMock,
  patchLinkDeleteExposesPatchBitLocker: patchLinkDeleteExposesPatchBitLockerMock,
  policyEffectivelyArmsSecurityAgents: policyEffectivelyArmsSecurityAgentsMock,
  policyEffectivelyCarriesPamLink: policyEffectivelyCarriesPamLinkMock,
  policyEffectivelyRunsDeviceActingAutomation: policyEffectivelyRunsDeviceActingAutomationMock,
}));

import { db } from '../db';
import { getUserPermissions } from './permissions';
import {
  registerConfigPolicyTools,
  MAINTENANCE_LINK_MACHINE_PRINCIPAL_DENIED,
  MAINTENANCE_LINK_FEATURE_TYPE_REQUIRED,
  CONTAINMENT_LINK_FEATURE_TYPE_REQUIRED,
} from './aiToolsConfigPolicy';
import {
  addFeatureLink,
  getConfigPolicy,
  listAssignments,
  previewEffectiveConfig,
  PolicyNotReadableError,
  listFeatureLinks,
  removeFeatureLink,
  updateConfigPolicy,
  updateFeatureLink,
} from './configurationPolicy';
import { onedriveHelperInlineSettingsSchema } from '@breeze/shared/validators';
import { policyArmsOemUpdates } from '../routes/configurationPolicies/oemUpdatesGate';

// The automation execute gate imports the automation runtime lazily on the
// first device-acting item. Cold, that import can outlast the 5 s test timeout
// on a loaded host, so it is warmed once here rather than inside whichever
// automation case runs first.
beforeAll(async () => {
  await import('./automationRuntime');
}, 60_000);
import { GENERIC_TOOL_ERROR_MESSAGE } from './aiToolErrors';
import { AI_AUTO_INSTALL_REFUSAL_MESSAGE } from './aiToolsSoftwarePolicyAudit';
import { MFA_GATED_TOOL_ACTIONS, isMfaGatedToolAction, isToolWhollyMfaGated, mfaGatedActionsForTool } from './aiToolMfaGate';
import { WRITE_OWNER_AMBIGUOUS_ERROR } from './aiToolWriteOrg';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const DEVICE_ID = '33333333-3333-3333-3333-333333333333';

const PARTNER_ID = '44444444-4444-4444-4444-444444444444';

beforeEach(() => {
  execRules.perms.value = null;
});

function makeAuth() {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'organization',
    orgId: ORG_ID,
    accessibleOrgIds: [ORG_ID],
    token: { mfa: true },
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: () => undefined,
  } as any;
}

function makePartnerAuth() {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'partner',
    orgId: null,
    partnerId: PARTNER_ID,
    accessibleOrgIds: [ORG_ID],
    token: { mfa: true },
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: () => undefined,
  } as any;
}

/**
 * RMM-QA-176 D9.3. makeAuth() above deliberately carries NO `principal` — it is
 * the shape every pre-existing case in this file uses, and it is what forces
 * the handler to read `auth.principal?.kind` rather than `auth.principal.kind`.
 * These three build the shapes mcpServer.ts:2244-2250 and
 * aiAgents/agentAuthContext.ts actually construct — note `token: {}` on the
 * machine ones, which is exactly what makes hasSatisfiedMfa unsafe as their
 * denial.
 */
function makeMachineAuth(kind: 'api_key' | 'oauth_grant') {
  return { ...makeAuth(), principal: { kind, apiKeyId: 'key-1' }, token: {} } as any;
}
function makeUserAuth() {
  return { ...makeAuth(), principal: { kind: 'user_session' }, token: { mfa: true } } as any;
}
function makeAgentAuth() {
  return { ...makeAuth(), principal: { kind: 'ai_agent', agentId: 'a1', runId: 'r1' }, token: {} } as any;
}

/** db.select().from().where().orderBy?().limit() → rows */
function mockSelectRows(rows: unknown[]) {
  const chain: any = {
    from: vi.fn(() => chain),
    leftJoin: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    // A-W05 5c: list_configuration_policies now chains .limit().offset();
    // `.limit()` alone stays awaitable directly (every other caller in this
    // file) via the thenable below.
    limit: vi.fn(() => chain),
    offset: vi.fn().mockResolvedValue(rows),
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
  };
  vi.mocked(db.select).mockReturnValueOnce(chain);
}

/** db.select().from().where() → rows (awaited on .where, no .limit) */
function mockSelectWhereRows(rows: unknown[]) {
  const chain: any = { from: vi.fn(() => chain), where: vi.fn().mockResolvedValue(rows) };
  vi.mocked(db.select).mockReturnValueOnce(chain);
}

// #8340: a coded, actionable refusal — not a bare 'MFA required' string.
const MFA_REFUSAL = {
  error: expect.stringMatching(/^MFA required: .*API keys and MCP connections cannot satisfy it.*Breeze web app/),
  code: 'MFA_REQUIRED',
};

describe('configuration policy AI/MCP mutation MFA boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    enable2faState.value = true;
  });

  function tools() {
    const result = new Map<string, any>();
    registerConfigPolicyTools(result);
    return result;
  }

  function unassuredUser() {
    return { ...makeUserAuth(), token: { mfa: false } } as any;
  }

  it.each([
    ['apply_configuration_policy', { configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID }],
    ['remove_configuration_policy_assignment', { assignmentId: 'assignment-1' }],
    ['manage_configuration_policy', { action: 'create', name: 'Unassured policy' }],
    ['manage_policy_feature_link', {
      action: 'add', configPolicyId: POLICY_ID, featureType: 'monitors',
      inlineSettings: { checkIntervalSeconds: 60, items: [] },
    }],
  ])('denies an unassured user in %s before any query or mutation', async (toolName, input) => {
    const output = await tools().get(toolName)!.handler(input, unassuredUser());

    expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
    expect(db.select).not.toHaveBeenCalled();
    expect(assignPolicyMock).not.toHaveBeenCalled();
    expect(unassignPolicyMock).not.toHaveBeenCalled();
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it.each(['api_key', 'oauth_grant'] as const)(
    'does not treat an empty %s token as MFA under an MFA-enabled deployment',
    async (kind) => {
      const output = await tools().get('manage_configuration_policy')!.handler(
        { action: 'create', name: 'Machine policy' },
        makeMachineAuth(kind),
      );

      expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
      expect(db.select).not.toHaveBeenCalled();
      expect(createConfigPolicyMock).not.toHaveBeenCalled();
    },
  );

  it('lets an ai_agent principal through — its authorization is the upstream approval, not a session claim', async () => {
    // RMM-QA-176 D9.3, restated for the blanket gate: an agent has no session
    // and can never satisfy `hasSatisfiedMfa`, so an MFA-shaped denial here is
    // not a gate — it is a permanent shutdown of the grantable
    // `config_policies` agent capability (agentToolCatalog.ts). The real
    // authorization for an agent run is the Tier-3 approval in aiGuardrails.
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy' } as any);
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'monitors' } as any);

    const output = await tools().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'monitors',
      inlineSettings: { checkIntervalSeconds: 60, items: [] },
    }, makeAgentAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalled();
  });

  // #8340: MFA_GATED_TOOL_ACTIONS is the list the MCP catalog advertises from.
  // These two pin that it is also exactly what the handlers enforce, so the
  // catalog cannot drift from the gate again.
  it('every config-policy MFA_GATED_TOOL_ACTIONS entry names a real tool and real actions', () => {
    // Repo-wide (every gated tool against the full registry): aiToolSchemas.securityPolicy.test.ts.
    const registered = tools();
    const configPolicyTools = ['manage_configuration_policy', 'apply_configuration_policy', 'remove_configuration_policy_assignment', 'manage_policy_feature_link'];
    for (const [toolName, gated] of Object.entries(MFA_GATED_TOOL_ACTIONS).filter(([name]) => configPolicyTools.includes(name))) {
      const tool = registered.get(toolName);
      expect(tool, toolName).toBeDefined();
      if (gated === '*') continue;
      const actionEnum: string[] = tool.definition.input_schema.properties.action.enum;
      for (const action of gated) expect(actionEnum, `${toolName}:${action}`).toContain(action);
    }
  });

  it('the REAL registered schemas yield the catalog shape tools/list advertises', () => {
    // tools/list reads `input_schema.properties.action.enum` off these exact
    // definitions (getToolDefinitions returns them unchanged); pin the result so
    // a schema reshape can't silently drop the MFA note or un-hide a tool.
    const registered = tools();
    const actionEnumOf = (name: string): string[] | null =>
      registered.get(name)!.definition.input_schema.properties.action?.enum ?? null;
    expect(mfaGatedActionsForTool('manage_policy_feature_link', actionEnumOf('manage_policy_feature_link')))
      .toEqual(['add', 'update', 'remove']);
    expect(isToolWhollyMfaGated('manage_policy_feature_link', actionEnumOf('manage_policy_feature_link'))).toBe(false);
    for (const name of ['manage_configuration_policy', 'apply_configuration_policy', 'remove_configuration_policy_assignment']) {
      expect(isToolWhollyMfaGated(name, actionEnumOf(name)), name).toBe(true);
    }
  });

  it.each(
    // The config-policy tools this suite registers; other modules' gated tools (e.g. the W11 security policy tools,
    // #6781) carry their own MFA refusal tests next to their handlers.
    Object.keys(MFA_GATED_TOOL_ACTIONS).filter((toolName) => tools().has(toolName)).flatMap((toolName) => {
      const definition = tools().get(toolName)!.definition;
      const actionEnum: string[] | undefined = definition.input_schema.properties.action?.enum;
      return (actionEnum ?? [undefined]).map((action) => [toolName, action] as const);
    }),
  )('%s action=%s: the handler refuses an unassured user exactly when the shared table gates it', async (toolName, action) => {
    vi.mocked(db.select).mockImplementation(() => { throw new Error('reached a query'); });
    const input: Record<string, unknown> = {
      action, configPolicyId: POLICY_ID, featureLinkId: 'link-1', featureType: 'monitors', policyId: POLICY_ID,
      assignmentId: 'assignment-1', level: 'device', targetId: DEVICE_ID, name: 'x',
    };
    let output: string;
    try {
      output = await tools().get(toolName)!.handler(input, unassuredUser());
    } catch {
      output = JSON.stringify({ error: 'reached a query' });
    }
    if (isMfaGatedToolAction(toolName, action)) {
      expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
    } else {
      expect(JSON.parse(output).code).not.toBe('MFA_REQUIRED');
    }
  });

  it('keeps read-only feature-link listing available without MFA', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, name: 'Policy' } as any);
    vi.mocked(listFeatureLinks).mockResolvedValue([] as any);

    const output = await tools().get('manage_policy_feature_link')!.handler(
      { action: 'list', configPolicyId: POLICY_ID },
      unassuredUser(),
    );

    expect(JSON.parse(output)).toMatchObject({ configPolicyId: POLICY_ID, featureLinks: [] });
    expect(listFeatureLinks).toHaveBeenCalledWith(POLICY_ID);
  });

  it('preserves the global MFA-disabled behavior for non-maintenance MCP mutations', async () => {
    enable2faState.value = false;
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, name: 'Policy' } as any);
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'monitors' } as any);

    const output = await tools().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'monitors',
      inlineSettings: { checkIntervalSeconds: 60, items: [] },
    }, makeMachineAuth('api_key'));

    expect(JSON.parse(output).success).toBe(true);
    expect(addFeatureLink).toHaveBeenCalled();
  });
});

describe('configuration policy AI tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enable2faState.value = true;
    canManagePartnerWidePoliciesMock.mockReturnValue(true);
    policyAccessConditionMock.mockReturnValue(undefined);
    policyReadConditionMock.mockReturnValue(undefined);
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
  });

  it('validates assignment target org before applying a policy', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' }]),
        }),
      }),
    } as any);
    validateAssignmentTargetMock.mockResolvedValue({
      valid: false,
      error: 'Device target not found in the policy organization',
    });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }, makeAuth());

    expect(JSON.parse(output)).toEqual({
      error: 'Device target not found in the policy organization',
    });
    // validateAssignmentTarget now takes the policy owner ({ orgId, partnerId })
    // so it can gate partner-wide policies (#1724), not a bare orgId string.
    expect(validateAssignmentTargetMock).toHaveBeenCalledWith(
      { orgId: ORG_ID, partnerId: null },
      'device',
      DEVICE_ID
    );
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('assigns a configuration policy when no conflicting assignment exists', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' }]),
        }),
      }),
    } as any);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }, makeAuth());

    expect(JSON.parse(output)).toEqual({
      success: true,
      message: `Policy "Policy 1" assigned to device ${DEVICE_ID}`,
      assignmentId: 'assignment-1',
    });
  });

  it('apply_configuration_policy returns the self-reported-field group warnings', async () => {
    const GROUP_ID = '77777777-7777-7777-7777-777777777777';
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' }]),
        }),
      }),
    } as any);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-2' });
    groupWarningsMock.mockResolvedValueOnce([{ code: 'self_reported_group', groupId: GROUP_ID, groupName: 'Kiosks', refusedFields: ['hostname'], restrictOnly: ['remote_access'], helperCeiling: false, notApplied: [], message: 'remote access can only restrict here' }]);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device_group',
      targetId: GROUP_ID,
    }, makeAuth());

    expect(groupWarningsMock).toHaveBeenCalledWith(POLICY_ID, [{ level: 'device_group', targetId: GROUP_ID }], expect.objectContaining({ scope: expect.any(String) }));
    expect(groupWarningsMock.mock.invocationCallOrder.at(-1)).toBeLessThan(assignPolicyMock.mock.invocationCallOrder.at(-1)!);
    expect(JSON.parse(output)).toMatchObject({
      success: true,
      assignmentId: 'assignment-2',
      warnings: ['remote access can only restrict here'],
    });
  });

  it('apply_configuration_policy denies a target outside the caller site access (SR5-07)', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' }]),
        }),
      }),
    } as any);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: false, error: 'Target device is outside your site access' });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }, makeAuth());

    expect(JSON.parse(output)).toEqual({ error: 'Target device is outside your site access' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  // assignPolicy's insert (configurationPolicy.ts) uses onConflictDoNothing and
  // returns null instead of throwing on a duplicate — see the comment there.
  // Before the fix, this scenario surfaced as a raw PostgresError because the
  // withDbAccessContext transaction re-throws a caught unique violation at
  // commit time; the tool handler must instead branch on a null return.
  it('returns a friendly error, not a throw, when apply_configuration_policy hits a duplicate assignment', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy 1' }]),
        }),
      }),
    } as any);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue(null);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }, makeAuth());

    expect(JSON.parse(output)).toEqual({
      error: 'This policy is already assigned to this target at this level',
    });
  });

  // The HTTP route (featureLinks.ts) rejects org-scoped-only features on
  // partner-wide policies with a 400; the AI path must mirror that rule from
  // the same shared constant (ORG_SCOPED_ONLY_FEATURE_TYPES, #2101) since
  // addFeatureLink itself doesn't know the policy's owner.
  it('rejects adding an org-scoped-only feature (onedrive_helper) to a partner-wide policy via manage_policy_feature_link', async () => {
    // backup left ORG_SCOPED_ONLY_FEATURE_TYPES with the profiles model
    // (spec 2026-07-13); onedrive_helper remains the org-locked exemplar.
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: null,
      partnerId: 'partner-1',
      name: 'Partner-wide policy',
    } as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'onedrive_helper',
      inlineSettings: { silentAccountConfig: true },
    }, makeAuth());

    expect(JSON.parse(output).error).toContain('not supported on partner-wide policies');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('still allows adding a partner-linkable feature (patch) to a partner-wide policy via manage_policy_feature_link', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: null,
      partnerId: 'partner-1',
      name: 'Partner-wide policy',
    } as any);
    vi.mocked(addFeatureLink).mockResolvedValue({
      id: 'link-1',
      configPolicyId: POLICY_ID,
      featureType: 'patch',
    } as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'patch',
      inlineSettings: { sources: ['os'] },
    }, makeAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalledWith(
      POLICY_ID,
      'patch',
      null,
      { sources: ['os'] }
    );
  });

  /**
   * #4888 — an assistant must not reach ELEVATED through a config policy.
   *
   * `manage_policy_feature_link` is TIER 2: it auto-executes with no human
   * approval. `automation` inline settings are not schema-validated (they are
   * not in VALIDATED_INLINE_SETTINGS), and `normalizeAutomationActions`
   * deliberately tolerates a stored `runAs: 'elevated'` because it also runs
   * on the execute path. Without this guard an assistant could author an
   * automation that runs a script as administrator/root — the exact capability
   * the same assistant is refused head-on, where `executeScriptSchema` excludes
   * 'elevated' AND a Tier-3 human approval is required.
   */
  function automationSettings(runAs?: string) {
    return {
      items: [{
        name: 'Nightly cleanup',
        triggerType: 'schedule',
        cronExpression: '0 2 * * *',
        actions: [{ type: 'run_script', scriptId: 'script-1', ...(runAs ? { runAs } : {}) }],
        onFailure: 'stop',
      }],
    };
  }

  async function addAutomationLink(runAs?: string) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy',
    } as any);
    vi.mocked(addFeatureLink).mockResolvedValue({
      id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation',
    } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'automation',
      inlineSettings: automationSettings(runAs),
    }, makeAuth());
  }

  it("refuses an automation run_script action asking for runAs: 'elevated' (#4888)", async () => {
    const output = await addAutomationLink('elevated');

    expect(JSON.parse(output).error).toMatch(/runAs/i);
    // The write must not happen at all — a rejection that still stored the
    // action would be worse than no check.
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('refuses an unrecognised runAs on an automation run_script action', async () => {
    const output = await addAutomationLink('root');

    expect(JSON.parse(output).error).toMatch(/runAs/i);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it("still allows runAs: 'user' — the guard is about elevation, not about the field", async () => {
    const output = await addAutomationLink('user');

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalled();
  });

  it('still allows an automation action that names no run context at all', async () => {
    const output = await addAutomationLink();

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalled();
  });

  it('add of an automation link carries the tool caller\'s script authority to the shared write path', async () => {
    const output = await addAutomationLink();
    expect(JSON.parse(output).success).toBe(true);
    expect(codeAuthorityForToolCallerMock).toHaveBeenCalledWith(expect.objectContaining({ user: expect.objectContaining({ id: 'user-1' }) }));
    const options = vi.mocked(addFeatureLink).mock.calls[0]?.[6] as { codeAuthority?: { scriptsExecute: boolean } } | undefined;
    expect(options?.codeAuthority?.scriptsExecute).toBe(false);
  });

  it('returns the shared refusal as a tool error, not a throw', async () => {
    const { ConfigPolicyCodeAuthoringError } = await import('./configPolicyCodeAuthoring');
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
    vi.mocked(addFeatureLink).mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'automation',
      inlineSettings: automationSettings(),
    }, makeAuth());
    expect(JSON.parse(output).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
  });

  describe('trigger list (#13837): the tool takes triggers with the route\'s checks', () => {
    function triggerSettings(extra: Record<string, unknown>) {
      return {
        items: [{
          name: 'Nightly alert',
          actions: [{ type: 'create_alert', severity: 'low', message: 'nightly' }],
          ...extra,
        }],
      };
    }
    async function addWith(inlineSettings: unknown) {
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
      vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation' } as any);
      const tools = new Map<string, any>();
      registerConfigPolicyTools(tools);
      return JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
        action: 'add', configPolicyId: POLICY_ID, featureType: 'automation', inlineSettings,
      }, makeAuth()));
    }

    it('accepts one trigger and a quiet period, and passes them to the shared write path', async () => {
      const inlineSettings = triggerSettings({
        triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 15,
      });
      expect((await addWith(inlineSettings)).success).toBe(true);
      expect(vi.mocked(addFeatureLink).mock.calls[0]?.[3]).toEqual(inlineSettings);
    });

    it('accepts two triggers (#13838: the worker runs every trigger)', async () => {
      const inlineSettings = triggerSettings({
        triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, { kind: 'event', eventType: 'device.online' }],
      });
      expect((await addWith(inlineSettings)).success).toBe(true);
      expect(vi.mocked(addFeatureLink).mock.calls[0]?.[3]).toEqual(inlineSettings);
    });

    it('refuses six triggers with TRIGGER_LIMIT, nothing written', async () => {
      const out = await addWith(triggerSettings({
        triggers: [
        { kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC' },
        { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
        { kind: 'schedule', cron: '0 3 * * *', timezone: 'UTC' },
        { kind: 'event', eventType: 'device.online' },
        { kind: 'event', eventType: 'device.offline' },
        { kind: 'event', eventType: 'alert.triggered' },
      ],
      }));
      expect(out.code).toBe('TRIGGER_LIMIT');
      expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    });

    it('refuses an invalid trigger with TRIGGER_INVALID, nothing written', async () => {
      const out = await addWith(triggerSettings({ triggers: [{ kind: 'schedule', cron: '0 0 2 * * *', timezone: 'UTC' }] }));
      expect(out.code).toBe('TRIGGER_INVALID');
      expect(out.error).toMatch(/trigger/i);
      expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    });

    it('returns a trigger refusal from the write path as a tool error with its code', async () => {
      const { AutomationTriggerError } = await import('./configPolicyAutomationTriggers');
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
      vi.mocked(addFeatureLink).mockRejectedValueOnce(new AutomationTriggerError('TRIGGER_CONFLICT', 'Automation "Nightly alert": triggers and the legacy trigger fields disagree.'));
      const tools = new Map<string, any>();
      registerConfigPolicyTools(tools);
      const out = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
        action: 'add', configPolicyId: POLICY_ID, featureType: 'automation',
        inlineSettings: triggerSettings({ triggerType: 'manual' }),
      }, makeAuth()));
      expect(out).toEqual({ error: 'Automation "Nightly alert": triggers and the legacy trigger fields disagree.', code: 'TRIGGER_CONFLICT' });
    });

    it('returns an unknown time zone in an inline schedule as a tool error on its field', async () => {
      const { ScheduleTimeZoneError } = await import('./scheduleTimeZone');
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.limit = async () => [{ featureType: 'sensitive_data' }];
      vi.mocked(db.select).mockReturnValue(chain as any);
      vi.mocked(addFeatureLink).mockRejectedValueOnce(new ScheduleTimeZoneError(['timezone']));
      vi.mocked(updateFeatureLink).mockRejectedValueOnce(new ScheduleTimeZoneError(['timezone']));
      const tools = new Map<string, any>();
      registerConfigPolicyTools(tools);
      const run = async (input: Record<string, unknown>) => JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
        configPolicyId: POLICY_ID, inlineSettings: { scheduleType: 'cron', cron: '0 2 * * *', timezone: 'Not/A_Zone' }, ...input,
      }, makeAuth()));
      const refusal = { error: 'Invalid inline settings — timezone: Invalid IANA timezone' };
      expect(await run({ action: 'add', featureType: 'sensitive_data' })).toEqual(refusal);
      expect(await run({ action: 'update', featureLinkId: 'link-1' })).toEqual(refusal);
    });

    describe('backup settings are checked as the policy form\'s are', () => {
      const PROFILE_ID = 'abababab-abab-4bab-8bab-abababababab';
      const settings = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({
        backupMode: 'file', targets: { paths: ['/srv'] }, schedule: { frequency: 'daily', time: '02:00', ...over }, ...rest,
      });
      const run = async (input: Record<string, unknown>) => {
        const tools = new Map<string, any>();
        registerConfigPolicyTools(tools);
        return JSON.parse(await tools.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, ...input }, makeAuth()));
      };
      const actions = [['add', { action: 'add', featureType: 'backup' }], ['update', { action: 'update', featureLinkId: 'link-1' }]] as const;

      beforeEach(async () => {
        const { isBackupProfileReference } = await import('./configurationPolicy');
        vi.mocked(isBackupProfileReference).mockReset().mockImplementation(async (id) => id === PROFILE_ID);
        vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
        vi.mocked(addFeatureLink).mockReset().mockResolvedValue({ id: 'link-1', featureType: 'backup' } as any);
        vi.mocked(updateFeatureLink).mockReset().mockResolvedValue({ id: 'link-1', featureType: 'backup' } as any);
        const chain: Record<string, unknown> = {};
        chain.from = () => chain;
        chain.where = () => chain;
        chain.limit = async () => [{ featureType: 'backup', featurePolicyId: null, inlineSettings: {} }];
        vi.mocked(db.select).mockReturnValue(chain as any);
      });

      it.each(actions)('%s refuses a value of another type and names its field, nothing written', async (_name, action) => {
        for (const [over, field] of [
          [{ time: 200 }, 'schedule.time'], [{ time: '2:00' }, 'schedule.time'], [{ timezone: 7 }, 'schedule.timezone'],
          [{ dayOfWeek: 'monday' }, 'schedule.dayOfWeek'], [{ windowStart: 600 }, 'schedule.windowStart'],
        ] as const) {
          const out = await run({ ...action, inlineSettings: settings(over) });
          expect(out.error).toContain(`Invalid backup inline settings — ${field}: `);
        }
        expect(addFeatureLink).not.toHaveBeenCalled();
        expect(updateFeatureLink).not.toHaveBeenCalled();
      });

      it('saves the settings the schema returns, and reads a linked profile\'s settings by its own schema', async () => {
        const { INLINE_SETTINGS_EXAMPLES } = await import('./aiToolsConfigPolicyExamples');
        expect((await run({ action: 'add', featureType: 'backup', inlineSettings: INLINE_SETTINGS_EXAMPLES.backup })).success).toBe(true);
        expect((await run({ action: 'add', featureType: 'backup', inlineSettings: settings({}, { unknownKey: 1 }) })).success).toBe(true);
        expect(vi.mocked(addFeatureLink).mock.calls[1]![3]).toEqual({ ...settings(), targets: { paths: ['/srv'] } });

        // What to protect is on the profile: no paths here.
        const linked = { schedule: { frequency: 'daily', time: '02:00' } };
        expect((await run({ action: 'add', featureType: 'backup', featurePolicyId: PROFILE_ID, inlineSettings: linked })).success).toBe(true);
        expect((await run({ action: 'update', featureLinkId: 'link-1', featurePolicyId: PROFILE_ID, inlineSettings: linked })).success).toBe(true);
        expect(vi.mocked(updateFeatureLink).mock.calls[0]![1]).toEqual({ featurePolicyId: PROFILE_ID, inlineSettings: linked });
        expect((await run({ action: 'update', featureLinkId: 'link-1', inlineSettings: linked })).error).toContain('targets.paths');
      });

      it.each(actions)('%s accepts paths given only at the top level and saves them under targets too', async (name, action) => {
        const paths = ['/srv', '/etc'];
        for (const targets of [undefined, {}, { paths: [] }]) {
          expect((await run({ ...action, inlineSettings: { paths, targets } })).success).toBe(true);
        }
        const saved = name === 'add'
          ? vi.mocked(addFeatureLink).mock.calls.map((call) => call[3])
          : vi.mocked(updateFeatureLink).mock.calls.map((call) => call[1].inlineSettings);
        expect(saved).toEqual(Array(3).fill({ backupMode: 'file', paths, targets: { paths } }));
      });

      it('keeps the paths under targets when both are given, and refuses when neither has one', async () => {
        const inlineSettings = { paths: ['/etc'], targets: { paths: ['/srv'] } };
        expect((await run({ action: 'add', featureType: 'backup', inlineSettings })).success).toBe(true);
        expect(vi.mocked(addFeatureLink).mock.calls[0]![3]).toEqual({ backupMode: 'file', ...inlineSettings });
        for (const paths of [undefined, [], ['  '], '/srv']) {
          expect((await run({ action: 'add', featureType: 'backup', inlineSettings: { paths } })).error).toContain('Invalid backup inline settings');
        }
        expect(addFeatureLink).toHaveBeenCalledTimes(1);
      });

      it('an update that sends no settings is not checked', async () => {
        expect((await run({ action: 'update', featureLinkId: 'link-1', featurePolicyId: PROFILE_ID })).success).toBe(true);
        expect((await run({ action: 'add', featureType: 'backup', featurePolicyId: PROFILE_ID })).success).toBe(true);
      });
    });

    it('update refuses six triggers with TRIGGER_LIMIT, nothing written', async () => {
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.limit = async () => [{ featureType: 'automation' }];
      vi.mocked(db.select).mockReturnValue(chain as any);
      const tools = new Map<string, any>();
      registerConfigPolicyTools(tools);
      const out = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
        action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
        inlineSettings: triggerSettings({ triggers: [
          { kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC' }, { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
          { kind: 'schedule', cron: '0 3 * * *', timezone: 'UTC' }, { kind: 'event', eventType: 'device.online' },
          { kind: 'event', eventType: 'device.offline' }, { kind: 'event', eventType: 'alert.triggered' },
        ] }),
      }, makeAuth()));
      expect(out.code).toBe('TRIGGER_LIMIT');
      expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
    });
  });

  it('update of an automation link carries the tool caller\'s script authority', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = async () => [{ featureType: 'automation' }];
    vi.mocked(db.select).mockReturnValue(chain as any);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: automationSettings(),
    }, makeAuth());
    const options = vi.mocked(updateFeatureLink).mock.calls[0]?.[5] as { codeAuthority?: unknown } | undefined;
    expect(options?.codeAuthority).toEqual(expect.objectContaining({ scriptsExecute: false }));
  });

  describe('device-acting automations need the caller\'s devices:execute (same gate as the HTTP routes)', () => {
    const EXECUTE_HELD = userPermissionsState.value;
    const WRITE_ONLY = {
      permissions: [{ resource: 'devices', action: 'write' }],
      partnerId: null, orgId: null, roleId: 'role-1', scope: 'organization',
    };
    const commandItem = (command: string, over: Record<string, unknown> = {}) => ({
      name: 'Restart spooler', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC',
      actions: [{ type: 'execute_command', command, shell: 'powershell' }], onFailure: 'stop', ...over,
    });
    const notifyItem = { name: 'Ping', triggerType: 'schedule', cronExpression: '0 3 * * *', actions: [{ type: 'send_notification', notificationChannelId: 'chan-1' }] };

    function tool() {
      const tools = new Map<string, any>();
      registerConfigPolicyTools(tools);
      return tools.get('manage_policy_feature_link')!;
    }
    function storedPolicy(stored: unknown) {
      vi.mocked(getConfigPolicy).mockResolvedValue({
        id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy',
        featureLinks: [{ id: 'link-1', featureType: 'automation', inlineSettings: stored }],
      } as any);
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.limit = async () => [{ featureType: 'automation', inlineSettings: null }];
      vi.mocked(db.select).mockReturnValue(chain as any);
      vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation' } as any);
    }
    const update = (inlineSettings: unknown, auth = makeAuth()) =>
      tool().handler({ action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', inlineSettings }, auth);
    const add = (inlineSettings: unknown, auth = makeAuth()) => {
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy' } as any);
      vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation' } as any);
      return tool().handler({ action: 'add', configPolicyId: POLICY_ID, featureType: 'automation', inlineSettings }, auth);
    };

    beforeEach(() => {
      userPermissionsState.value = WRITE_ONLY;
    });
    afterEach(() => {
      userPermissionsState.value = EXECUTE_HELD;
    });

    it('refuses adding a command automation without devices:execute, before validation and the write', async () => {
      const output = JSON.parse(await add({ items: [commandItem('whoami')] }));
      expect(output.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    });

    it('refuses when the permissions cannot be read (fails closed)', async () => {
      userPermissionsState.value = null;
      const output = JSON.parse(await add({ items: [commandItem('whoami')] }));
      expect(output.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    });

    it('refuses an autonomous agent principal, which has no role of its own', async () => {
      userPermissionsState.value = EXECUTE_HELD;
      const output = JSON.parse(await add({ items: [commandItem('whoami')] }, { ...makeAuth(), principal: { kind: 'ai_agent' } }));
      expect(output.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    });

    it('adds a command automation for a user with devices:execute and MFA, reading permissions uncached', async () => {
      userPermissionsState.value = EXECUTE_HELD;
      const output = JSON.parse(await add({ items: [commandItem('whoami')] }));
      expect(output.success).toBe(true);
      expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-1', expect.anything(), { bypassCache: true });
    });

    it('does not write a command automation for a user with devices:execute but no MFA-assured session', async () => {
      userPermissionsState.value = EXECUTE_HELD;
      const output = JSON.parse(await add({ items: [commandItem('whoami')] }, { ...makeAuth(), token: { mfa: false } }));
      expect(output.code).toBe('MFA_REQUIRED');
      expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    });

    it('falls back to the stored JSON mirror when listing does not return the link', async () => {
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy', featureLinks: [] } as any);
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.limit = async () => [{ featureType: 'automation', inlineSettings: { items: [commandItem('whoami')] } }];
      vi.mocked(db.select).mockReturnValue(chain as any);
      vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation' } as any);
      expect(JSON.parse(await update({ items: [commandItem('whoami', { name: 'Renamed' })] })).success).toBe(true);
      expect(JSON.parse(await update({ items: [commandItem('hostname')] })).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
    });

    it('adds a notification-only automation without devices:execute', async () => {
      const output = JSON.parse(await add({ items: [notifyItem] }));
      expect(output.success).toBe(true);
    });

    it('refuses changing a stored command without devices:execute', async () => {
      storedPolicy({ items: [commandItem('whoami')] });
      const output = JSON.parse(await update({ items: [commandItem('Remove-Item C:\\temp -Recurse')] }));
      expect(output.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
    });

    it('allows renaming a stored command automation and removing another without devices:execute', async () => {
      storedPolicy({ items: [commandItem('whoami'), commandItem('hostname', { name: 'Other' })] });
      const output = JSON.parse(await update({ items: [commandItem('whoami', { name: 'Renamed' }), notifyItem] }));
      expect(output.success).toBe(true);
      expect(vi.mocked(updateFeatureLink)).toHaveBeenCalled();
    });
  });

  it('applies the same guard to an update, not just an add (#4888)', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: 'org-1', partnerId: 'partner-1', name: 'Policy',
    } as any);
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = async () => [{ featureType: 'automation' }];
    vi.mocked(db.select).mockReturnValue(chain as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: automationSettings('elevated'),
    }, makeAuth());

    expect(JSON.parse(output).error).toMatch(/runAs/i);
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  // addFeatureLink's insert (configurationPolicy.ts) uses onConflictDoNothing
  // and returns null instead of throwing on a duplicate — see the comment
  // there. Before the fix, this scenario surfaced as a raw PostgresError
  // because the withDbAccessContext transaction re-throws a caught unique
  // violation at commit time; the tool handler must instead branch on a null
  // return.
  it('returns a friendly error, not a throw, when manage_policy_feature_link hits a duplicate feature link', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);
    vi.mocked(addFeatureLink).mockResolvedValue(null as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'patch',
      inlineSettings: { sources: ['os'] },
    }, makeAuth());

    expect(JSON.parse(output)).toEqual({
      error: 'Feature type "patch" already exists on this policy. Use update action instead.',
    });
  });

  // #5511 W02: the service refuses to stamp an HP CMSL consent without an
  // authenticated actor, and this tool never supplies one. The refusal must
  // reach the assistant as a readable message — the generic sanitizer would
  // otherwise turn it into "the tool failed", which tells the model nothing
  // about why or what a human has to do instead.
  it('surfaces a WarrantyConsentError as a readable refusal on add and update', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);
    vi.mocked(addFeatureLink).mockRejectedValueOnce(new WarrantyConsentErrorMock('needs a human') as any);
    vi.mocked(updateFeatureLink).mockRejectedValueOnce(new WarrantyConsentErrorMock('needs a human') as any);
    // existing-link featureType lookup inside the 'update' branch
    mockSelectRows([{ featureType: 'warranty' }]);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const added = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'warranty',
      inlineSettings: { hpCmsl: { enabled: true } },
    }, makeAuth()));

    // Both calls run before any assertion so a red run cannot strand queued
    // once-mocks into the next test.
    const updated = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: { hpCmsl: { enabled: true } },
    }, makeAuth()));

    expect(added.error).toContain('needs a human');
    expect(added.error).not.toBe(GENERIC_TOOL_ERROR_MESSAGE);
    expect(updated.error).toContain('needs a human');
  });

  // #8188: policy-level app rules / auto-approval are retired. A patch link
  // write that still carries them succeeds; the service strips the keys.
  it('accepts a patch link add and update that still carry the retired approval keys', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);
    vi.mocked(addFeatureLink).mockResolvedValueOnce({ id: 'link-1', featureType: 'patch' } as any);
    vi.mocked(updateFeatureLink).mockResolvedValueOnce({ id: 'link-1', featureType: 'patch' } as any);
    mockSelectRows([{ featureType: 'patch' }]);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const stale = {
      sources: ['os'],
      autoApprove: true,
      autoApproveSeverities: ['critical'],
      apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
    };

    const added = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'patch',
      inlineSettings: stale,
    }, makeAuth()));
    const updated = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: stale,
    }, makeAuth()));

    for (const res of [added, updated]) {
      expect(res.error).toBeUndefined();
      expect(res.success).toBe(true);
    }
    expect(addFeatureLink).toHaveBeenCalledTimes(1);
    expect(updateFeatureLink).toHaveBeenCalledTimes(1);
  });

  // #1724 regression: partner-OWNED policies (org_id NULL) were invisible to the
  // MCP/AI surface because the read tools used auth.orgCondition (org-axis only)
  // instead of the dual-axis policyAccessCondition the HTTP routes use. A
  // partner-scoped caller must see them.
  it('list_configuration_policies surfaces partner-owned policies via the dual-axis reader', async () => {
    const partnerAuth = makePartnerAuth();
    // policies query (ends in .limit) → one partner-owned row
    mockSelectRows([
      { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'All-Orgs Baseline', status: 'active' },
    ]);
    // feature-links query awaits .where() directly (no .limit)
    const linksChain: any = { from: vi.fn(() => linksChain), where: vi.fn().mockResolvedValue([]) };
    vi.mocked(db.select).mockReturnValueOnce(linksChain);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('list_configuration_policies')!.handler({}, partnerAuth);
    const parsed = JSON.parse(output);

    // The read predicate (W03a), not the write-side reader.
    expect(policyReadConditionMock).toHaveBeenCalledWith(partnerAuth);
    expect(policyAccessConditionMock).not.toHaveBeenCalled();
    expect(parsed.showing).toBe(1);
    expect(parsed.policies[0]).toMatchObject({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID });
    expect(parsed).toMatchObject({ limit: 20, offset: 0, hasMore: false, nextCursor: null });
  });

  // configuration_policy_compliance summary was changed identically to the list
  // reader (orgWhere → policyAccessCondition); guard against a revert that would
  // silently drop partner-owned policies from the compliance overview (#1724).
  it('configuration_policy_compliance summary uses the dual-axis reader and includes partner-owned policies', async () => {
    const partnerAuth = makePartnerAuth();
    // policies query awaits .where() directly → one partner-owned policy
    mockSelectWhereRows([{ id: POLICY_ID, name: 'All-Orgs Baseline', status: 'active' }]);
    // feature-links query awaits .where() directly → none
    mockSelectWhereRows([]);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('configuration_policy_compliance')!.handler({ action: 'summary' }, partnerAuth);
    const parsed = JSON.parse(output);

    expect(policyReadConditionMock).toHaveBeenCalledWith(partnerAuth);
    expect(policyAccessConditionMock).not.toHaveBeenCalled();
    expect(parsed.summary).toHaveLength(1);
    expect(parsed.summary[0]).toMatchObject({ policyId: POLICY_ID, policyName: 'All-Orgs Baseline' });
  });

  it('the AI read tools use the read predicate', async () => {
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const auth = makeAuth();
    const policy = { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Baseline' };

    // get_configuration_policy: read access, and only legible assignment rows.
    vi.mocked(getConfigPolicy).mockResolvedValue(policy as never);
    vi.mocked(listFeatureLinks).mockResolvedValue([] as never);
    vi.mocked(listAssignments).mockResolvedValue([
      { id: 'mine', level: 'organization', targetId: ORG_ID },
      { id: 'theirs', level: 'organization', targetId: '55555555-5555-4555-8555-555555555555' },
    ] as never);
    filterLegibleMock.mockImplementationOnce(async (_a: unknown, _p: unknown, rows: any[]) => rows.filter((r) => r.id === 'mine'));
    const got = JSON.parse(await tools.get('get_configuration_policy')!.handler({ policyId: POLICY_ID }, auth));
    expect(getConfigPolicy).toHaveBeenLastCalledWith(POLICY_ID, auth, { access: 'read' });
    expect(got.assignments.map((a: { id: string }) => a.id)).toEqual(['mine']);
    // The count stays the honest total (plan D2).
    expect(got.assignmentCount).toBe(2);

    // configuration_policy_compliance status: read access.
    vi.mocked(getConfigPolicy).mockResolvedValue(policy as never);
    mockSelectWhereRows([]);
    await tools.get('configuration_policy_compliance')!.handler({ action: 'status', policyId: POLICY_ID }, auth);
    expect(getConfigPolicy).toHaveBeenLastCalledWith(POLICY_ID, auth, { access: 'read' });
  });

  it('preview_configuration_change answers not-found for an added policy the caller may not read', async () => {
    vi.mocked(previewEffectiveConfig).mockRejectedValue(new PolicyNotReadableError());
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const out = JSON.parse(await tools.get('preview_configuration_change')!.handler({
      deviceId: DEVICE_ID,
      add: [{ configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID }],
    }, makeAuth()));
    expect(out).toEqual({ error: 'Configuration policy not found or access denied' });
  });

  it('apply_configuration_policy denies a partner-level assignment without partner-wide capability', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'All-Orgs Baseline' }]);
    canManagePartnerWidePoliciesMock.mockReturnValue(false);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'partner',
      targetId: PARTNER_ID,
    }, makePartnerAuth());

    expect(JSON.parse(output)).toEqual({ error: 'partner-wide write denied' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  // #5511 W02 (contract D4): assigning a policy whose effective warranty link
  // collects is how HP CMSL collection REACHES devices — the HTTP route gates
  // it on devices.execute + MFA. This Tier-2 tool auto-executes with no
  // approval, so it refuses outright and points at the UI: an assistant must
  // not be able to widen collection any more than it can switch it on.
  it('apply_configuration_policy refuses to assign a policy that collects HP warranty data', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'HP fleet' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    policyEffectivelyEnablesHpCmslCollectionMock.mockResolvedValueOnce(true);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }, makeAuth());

    expect(JSON.parse(output).error).toMatch(/HP warranty collection/);
    expect(policyEffectivelyEnablesHpCmslCollectionMock).toHaveBeenCalledWith(POLICY_ID);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('apply_configuration_policy still assigns a policy that does not collect', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Plain' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }, makeAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(assignPolicyMock).toHaveBeenCalled();
  });

  it('apply_configuration_policy derives the partner target server-side and ignores a client-supplied targetId', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'All-Orgs Baseline' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'partner',
      targetId: 'client-supplied-should-be-ignored',
    }, makePartnerAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(validateAssignmentTargetMock).toHaveBeenCalledWith(
      { orgId: null, partnerId: PARTNER_ID },
      'partner',
      PARTNER_ID
    );
    expect(assignPolicyMock).toHaveBeenCalledWith(
      POLICY_ID, 'partner', PARTNER_ID, 0, 'user-1', undefined, undefined, undefined, { codeAuthority: expect.anything() }
    );
  });

  it('apply_configuration_policy denies an ORGANIZATION-level assignment on a partner-owned policy without partner-wide capability (#2280)', async () => {
    // The library-model gate applies to ANY assignment level on a partner-owned
    // policy (org_id NULL), not just the 'partner' level — mirrors the HTTP
    // route's gate in routes/configurationPolicies/assignments.ts.
    mockSelectRows([{ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Library Policy' }]);
    canManagePartnerWidePoliciesMock.mockReturnValue(false);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'organization',
      targetId: ORG_ID,
    }, makePartnerAuth());

    expect(JSON.parse(output)).toEqual({ error: 'partner-wide write denied' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('apply_configuration_policy allows an ORGANIZATION-level (subset) assignment on a partner-owned policy with partner-wide capability (#2280)', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Library Policy' }]);
    canManagePartnerWidePoliciesMock.mockReturnValue(true);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1', level: 'organization', targetId: ORG_ID });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID,
      level: 'organization',
      targetId: ORG_ID,
    }, makePartnerAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(validateAssignmentTargetMock).toHaveBeenCalledWith(
      { orgId: null, partnerId: PARTNER_ID },
      'organization',
      ORG_ID
    );
    expect(assignPolicyMock).toHaveBeenCalledWith(
      POLICY_ID, 'organization', ORG_ID, 0, 'user-1', undefined, undefined, undefined, { codeAuthority: expect.anything() }
    );
  });

  it('remove_configuration_policy_assignment denies removing a partner-wide assignment without capability', async () => {
    mockSelectRows([{
      id: 'assignment-1',
      configPolicyId: POLICY_ID,
      policyName: 'All-Orgs Baseline',
      policyOrgId: null,
      level: 'partner',
      targetId: PARTNER_ID,
    }]);
    canManagePartnerWidePoliciesMock.mockReturnValue(false);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('remove_configuration_policy_assignment')!.handler({
      assignmentId: 'assignment-1',
    }, makePartnerAuth());

    expect(JSON.parse(output)).toEqual({ error: 'partner-wide write denied' });
    expect(unassignPolicyMock).not.toHaveBeenCalled();
  });

  it('remove_configuration_policy_assignment denies removal of a target outside the caller site access (SR5-07)', async () => {
    // Org-owned policy (policyOrgId non-null) so the partner-wide gate passes;
    // the site sub-axis then blocks removal of a cross-site device assignment.
    mockSelectRows([{
      id: 'assignment-1',
      configPolicyId: POLICY_ID,
      policyName: 'Org Policy',
      policyOrgId: ORG_ID,
      level: 'device',
      targetId: DEVICE_ID,
    }]);
    canManagePartnerWidePoliciesMock.mockReturnValue(true);
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: false, error: 'Target device is outside your site access' });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('remove_configuration_policy_assignment')!.handler({
      assignmentId: 'assignment-1',
    }, makeAuth());

    expect(JSON.parse(output)).toEqual({ error: 'Target device is outside your site access' });
    expect(unassignPolicyMock).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy delete names the blocking children instead of a generic failure', async () => {
    // Without the instanceof branch, safeHandler flattens this into
    // "Operation failed. Check server logs for details." — leaving the model no
    // way to tell an actionable refusal from a server fault.
    deleteConfigPolicyMock.mockRejectedValue(
      new PolicyHasChildrenErrorMock([{ id: 'c1', name: 'Child One' }]),
    );

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_configuration_policy')!.handler(
      { action: 'delete', policyId: POLICY_ID },
      makePartnerAuth(),
    );

    const err = JSON.parse(output).error as string;
    expect(err).toContain('Child One');
    expect(err).toContain('1 policy/policies inherit from it');
    expect(err).not.toContain('Check server logs');
  });

  it('manage_configuration_policy delete reports the lost RACE, not "0 policies inherit from it"', async () => {
    // deleteConfigPolicy throws PolicyHasChildrenError([]) for the FK-caught race
    // (a child appeared after the pre-check). The generic message would render a
    // self-contradicting "0 policy/policies inherit from it" while still refusing.
    deleteConfigPolicyMock.mockRejectedValue(new PolicyHasChildrenErrorMock([]));

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_configuration_policy')!.handler(
      { action: 'delete', policyId: POLICY_ID },
      makePartnerAuth(),
    );

    const err = JSON.parse(output).error as string;
    expect(err).not.toMatch(/\b0 policy/);
    expect(err).toMatch(/retry/i);
  });

  it('manage_configuration_policy create ownerScope=partner makes a partner-owned policy WITHOUT auto-assigning it (#2280 library model)', async () => {
    mockSelectRows([]); // duplicate-name check → none
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'All-Orgs Baseline' });

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_configuration_policy')!.handler({
      action: 'create',
      ownerScope: 'partner',
      name: 'All-Orgs Baseline',
      description: 'baseline for every org',
    }, makePartnerAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(createConfigPolicyMock).toHaveBeenCalledWith(
      { partnerId: PARTNER_ID },
      { name: 'All-Orgs Baseline', description: 'baseline for every org', status: 'active' },
      'user-1'
    );
    // Library policies start empty — no partner-level (or any) assignment is
    // seeded. The policy is applied later via explicit apply_configuration_policy
    // calls (#2280 library model), mirroring the HTTP create route.
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  // Half-fix follow-up: addFeatureLink/updateFeatureLink keep inlineSettings as
  // a JSONB mirror alongside the normalized settings tables. decomposeInlineSettings
  // re-parses onedrive_helper input through the schema when writing the normalized
  // row (so that row always has defaults), but previously the AI handler passed
  // raw, un-defaulted input straight through — leaving the mirror out of sync
  // with the normalized row. The handler must normalize via the schema first.
  it('normalizes onedrive_helper inlineSettings via schema before add so the JSONB mirror carries defaults', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);
    vi.mocked(addFeatureLink).mockResolvedValue({
      id: 'link-1',
      configPolicyId: POLICY_ID,
      featureType: 'onedrive_helper',
    } as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const raw = { kfmSilentOptIn: true, kfmFolders: ['Documents'] };
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'onedrive_helper',
      inlineSettings: raw,
    }, makeAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalledWith(
      POLICY_ID,
      'onedrive_helper',
      null,
      onedriveHelperInlineSettingsSchema.parse(raw)
    );
  });

  it('rejects a helper custom link that is not https with a tool error naming the field (#13240 W02)', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'helper',
      inlineSettings: { enabled: true, customLinks: [{ label: 'Bad', url: 'javascript:alert(1)' }] },
    }, makeAuth());

    expect(JSON.parse(output).error).toMatch(/customLinks/);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('the helper feature reference names the Assist fields (#13240 W02)', async () => {
    const { POLICY_FEATURE_INLINE_SETTINGS_REFERENCE: FEATURE_INLINE_SETTINGS_REFERENCE } = await import('./aiToolsConfigPolicy');
    const helper = FEATURE_INLINE_SETTINGS_REFERENCE.helper ?? '';
    for (const field of ['assistantEnabled', 'firstTab', 'firstRunNotice', 'customLinks']) {
      expect(helper).toContain(field);
    }
  });

  it('rejects invalid onedrive_helper inlineSettings on add with a tool error, not a throw', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'onedrive_helper',
      inlineSettings: { libraries: [{ libraryId: 'x', displayName: 'X', targetingMode: 'nonsense' }] },
    }, makeAuth());

    expect(typeof JSON.parse(output).error).toBe('string');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('normalizes onedrive_helper inlineSettings via schema before update by looking up the existing link featureType', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID,
      orgId: ORG_ID,
      partnerId: null,
      name: 'Org policy',
    } as any);
    // existing-link featureType lookup inside the 'update' branch
    mockSelectRows([{ featureType: 'onedrive_helper' }]);
    vi.mocked(updateFeatureLink).mockResolvedValue({
      id: 'link-1',
      configPolicyId: POLICY_ID,
      featureType: 'onedrive_helper',
    } as any);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const raw = { kfmBlockOptOut: true };
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: raw,
    }, makeAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(updateFeatureLink)).toHaveBeenCalledWith(
      'link-1',
      { inlineSettings: onedriveHelperInlineSettingsSchema.parse(raw) },
      POLICY_ID,
      undefined,
      undefined,
      { onLockedPrevious: expect.any(Function) },
    );
  });

  it.each(['alert_rule', 'monitoring'])('refuses retired %s adds before any database read', async (featureType) => {
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const out = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType, inlineSettings: {},
    }, makeAuth()));
    expect(out).toMatchObject({ retiredFeatureType: featureType, useTool: 'manage_monitor_definitions' });
    expect(out.error).toContain('featureType "monitors"');
    expect(db.select).not.toHaveBeenCalled();
    expect(getConfigPolicy).not.toHaveBeenCalled();
    expect(addFeatureLink).not.toHaveBeenCalled();
  });

  it.each(['alert_rule', 'monitoring'])('refuses updates using the stored retired %s type', async (featureType) => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, name: 'Policy' } as any);
    mockSelectRows([{ featureType }]);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const out = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
      featureType: 'monitors', featurePolicyId: 'replacement',
    }, makeAuth()));
    expect(out).toMatchObject({ retiredFeatureType: featureType, useTool: 'manage_monitor_definitions' });
    expect(out.error).toContain('featureType "monitors"');
    expect(updateFeatureLink).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy create ownerScope=partner is denied without partner-wide capability', async () => {
    canManagePartnerWidePoliciesMock.mockReturnValue(false);

    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const output = await tools.get('manage_configuration_policy')!.handler({
      action: 'create',
      ownerScope: 'partner',
      name: 'All-Orgs Baseline',
    }, makePartnerAuth());

    expect(JSON.parse(output).error).toContain('full partner org access');
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('adds no legacy warning to a monitors write', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy' } as any);
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1' } as any);
    const registry = new Map<string, any>();
    registerConfigPolicyTools(registry);
    const body = JSON.parse(await registry.get('manage_policy_feature_link').handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'monitors', inlineSettings: { items: [] },
    }, makeAuth()));
    expect(body.success).toBe(true);
    expect(body).not.toHaveProperty('warning');
    expect(body).not.toHaveProperty('useTool');
  });
});

// ─── RMM-QA-176 D9.3 ────────────────────────────────────────────────────────
// A 'maintenance' feature link is the canonical monitoring-suppression source,
// so authoring one over an unattended transport is the door this closes. The
// tier escalation (aiGuardrails) is the lock on the MCP transport; this is the
// handler-side belt, and the ONLY place the `update`-without-featureType
// bypass can be caught (the guardrail hook sees nothing maintenance-shaped in
// that input at all).
describe('manage_policy_feature_link machine-principal denial (RMM-QA-176 D9.3)', () => {
  const MAINTENANCE_SETTINGS = { recurrence: 'weekly', durationHours: 2, timezone: 'UTC' };

  beforeEach(() => {
    // mockReset, not clearAllMocks: clearAllMocks does NOT drain the
    // `mockReturnValueOnce` queue mockSelectRows() pushes, so a case that
    // registers a row set and then short-circuits before consuming it would
    // silently hand that row set to the NEXT test.
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    enable2faState.value = true;
  });

  function toolsWithPolicy() {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools;
  }

  it('denies an unassured api_key principal before maintenance-link lookup or write', async () => {
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'maintenance', inlineSettings: MAINTENANCE_SETTINGS,
    }, makeMachineAuth('api_key'));

    expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
    expect(getConfigPolicy).not.toHaveBeenCalled();
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('denies an unassured oauth_grant principal before maintenance-link lookup or write', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'maintenance' }]);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
      featureType: 'maintenance', inlineSettings: MAINTENANCE_SETTINGS,
    }, makeMachineAuth('oauth_grant'));

    expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
    expect(getConfigPolicy).not.toHaveBeenCalled();
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('DENIES a machine principal even where hasSatisfiedMfa would PASS it (ENABLE_2FA=false)', async () => {
    // The trap this closes, stated as two assertions in one test: with 2FA off,
    // hasSatisfiedMfa returns true for ANY context (middleware/auth.ts:884-887)
    // and machine contexts carry token:{} (mcpServer.ts:2246) — so an MFA-based
    // denial would ADMIT them. The denial must be principal-based.
    enable2faState.value = false;
    const auth = makeMachineAuth('api_key');
    const { hasSatisfiedMfa } = await import('../middleware/auth');
    expect(hasSatisfiedMfa(auth)).toBe(true);           // the MFA gate would let it through
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'maintenance', inlineSettings: MAINTENANCE_SETTINGS,
    }, auth);
    expect(JSON.parse(output).error).toBe(MAINTENANCE_LINK_MACHINE_PRINCIPAL_DENIED); // the principal gate does not
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('anti-bypass: a user_session update of a maintenance link WITHOUT featureType is refused with an actionable error', async () => {
    // `update` does not require featureType, so a caller could edit a
    // maintenance link while presenting an input the guardrail hook cannot see
    // as maintenance — auto-executing at tier 2. The handler resolves the
    // EXISTING link's type unconditionally and refuses, telling the caller how
    // to re-issue so the change routes through approval.
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'maintenance' }]);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', inlineSettings: MAINTENANCE_SETTINGS,
    }, makeUserAuth());

    expect(JSON.parse(output).error).toBe(MAINTENANCE_LINK_FEATURE_TYPE_REQUIRED);
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('the anti-bypass fires on a featurePolicyId-only update, which never reaches the inlineSettings branch', async () => {
    // The existing-link lookup used to live INSIDE `if (input.inlineSettings
    // !== undefined)`. A featurePolicyId-only edit of a maintenance link
    // therefore never resolved the stored featureType at all — this case is
    // the one that stays green if the lookup is moved back inside that branch.
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'maintenance' }]);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', featurePolicyId: 'fp-1',
    }, makeUserAuth());

    expect(JSON.parse(output).error).toBe(MAINTENANCE_LINK_FEATURE_TYPE_REQUIRED);
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('the same update WITH featureType: maintenance proceeds (it was routed through approval)', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'maintenance' }]);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'maintenance' } as any);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
      featureType: 'maintenance', inlineSettings: MAINTENANCE_SETTINGS,
    }, makeUserAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(updateFeatureLink)).toHaveBeenCalled();
  });

  it('an ai_agent principal PROCEEDS — approval is upstream, the handler must not hard-deny', async () => {
    // Inside the web app an escalated call is a normal supervised approval; an
    // APPROVED run reaching this handler must execute. Hard-denying here would
    // break the approval workflow the escalation exists to create — and the MFA
    // gate must not reintroduce that denial by a side door: an agent principal
    // has no session and can never carry an `mfa` claim, so gating on one would
    // permanently disable the grantable `config_policies` agent capability.
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'maintenance' } as any);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'maintenance', inlineSettings: MAINTENANCE_SETTINGS,
    }, makeAgentAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalled();
  });

  it('an unassured api_key principal is denied for a non-maintenance link', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'monitors' } as any);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'monitors',
      inlineSettings: { checkIntervalSeconds: 60, items: [] },
    }, makeMachineAuth('api_key'));

    expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
    expect(addFeatureLink).not.toHaveBeenCalled();
  });

  it('requires MFA for remove even when the direction ends suppression', async () => {
    vi.mocked(removeFeatureLink).mockResolvedValue(true as any);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'remove', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
    }, makeMachineAuth('api_key'));

    expect(JSON.parse(output)).toEqual(MFA_REFUSAL);
    expect(removeFeatureLink).not.toHaveBeenCalled();
  });

  it('the pre-existing no-principal auth shape still reaches the real handler, not a generic error', async () => {
    // makeAuth() has no `principal` at all. `auth.principal?.kind` is what
    // keeps that shape working; a hard `auth.principal.kind` read turns every
    // pre-existing maintenance-touching case in this file into a
    // safeHandler-wrapped GENERIC_TOOL_ERROR_MESSAGE.
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'maintenance' } as any);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'maintenance', inlineSettings: MAINTENANCE_SETTINGS,
    }, makeAuth());

    const parsed = JSON.parse(output);
    expect(parsed.error).not.toBe(GENERIC_TOOL_ERROR_MESSAGE);
    expect(parsed.success).toBe(true);
  });
});


describe('manage_policy_feature_link describe action (A-W03)', () => {
  function tool() {
    const registered = new Map<string, any>();
    registerConfigPolicyTools(registered);
    return registered.get('manage_policy_feature_link')!;
  }

  it('has a reference for every canonical feature type', async () => {
    const { CONFIG_FEATURE_TYPES } = await import('@breeze/shared/constants');
    const reference = (await import('./aiToolsConfigPolicy')).POLICY_FEATURE_INLINE_SETTINGS_REFERENCE;
    expect(Object.keys(reference).sort()).toEqual([...CONFIG_FEATURE_TYPES].sort());
    expect(tool().definition.input_schema.properties.featureType.enum).toEqual([...CONFIG_FEATURE_TYPES]);
  });

  it('returns the backup reference without a policy or DB access', async () => {
    vi.clearAllMocks();
    const out = JSON.parse(await tool().handler({ action: 'describe', featureType: 'backup' }, {} as never));
    expect(out).toMatchObject({ featureType: 'backup', linkOnly: false });
    expect(out.inlineSettings).toContain('schedule:');
    expect(out.inlineSettings).toContain('retention:');
    expect(out.inlineSettings).not.toContain('scheduleFrequency');
    expect(out.featurePolicyIdHint).toContain('backup PROFILE');
    expect(db.select).not.toHaveBeenCalled();
    expect(getConfigPolicy).not.toHaveBeenCalled();
  });

  it('returns each reference and identifies only the link-only types without DB access', async () => {
    const { CONFIG_FEATURE_TYPES } = await import('@breeze/shared/constants');
    vi.clearAllMocks();
    for (const featureType of CONFIG_FEATURE_TYPES) {
      const out = JSON.parse(await tool().handler({ action: 'describe', featureType }, {} as never));
      expect(out.featureType).toBe(featureType);
      expect(out.inlineSettings).toBeTruthy();
      expect(out.linkOnly).toBe(['software_policy', 'peripheral_control'].includes(featureType));
    }
    expect(db.select).not.toHaveBeenCalled();
    expect(getConfigPolicy).not.toHaveBeenCalled();
  });

  it('describes hardware collection defaults and bounds without reading a policy',async()=>{
   vi.clearAllMocks();
   const out=JSON.parse(await tool().handler({action:'describe',featureType:'hardware_monitoring'},{} as never));
   expect(out).toMatchObject({featureType:'hardware_monitoring',linkOnly:false});
   for(const text of ['enabled: true','pollIntervalMinutes: 10','diskHealthIntervalMinutes: 60','5..60','15..1440'])expect(out.inlineSettings).toContain(text);
   expect(db.select).not.toHaveBeenCalled();expect(getConfigPolicy).not.toHaveBeenCalled();
  });

  it('describes time management defaults and precedence without reading a policy', async () => {
    vi.clearAllMocks();
    const out = JSON.parse(
      await tool().handler(
        { action: 'describe', featureType: 'time_sync' },
        {} as never,
      ),
    );
    expect(out).toMatchObject({ featureType: 'time_sync', linkOnly: false });
    for (const text of [
      'enforceNtp: false',
      'pollIntervalMinutes: 60',
      '15..1440',
      'overrides the site timezone',
      'GPO',
    ]) {
      expect(out.inlineSettings).toContain(text);
    }
    expect(db.select).not.toHaveBeenCalled();
    expect(getConfigPolicy).not.toHaveBeenCalled();
  });

  it.each(['nope', 'toString', '__proto__', undefined])('rejects invalid feature type %s', async (featureType) => {
    const out = JSON.parse(await tool().handler({ action: 'describe', featureType }, {} as never));
    expect(out.error).toMatch(/featureType/);
  });

  it('keeps the description on budget with actions, reference and purge warning', () => {
    const definition = tool().definition;
    expect(definition.description.length).toBeLessThanOrEqual(300);
    for (const action of ['add', 'update', 'remove', 'list', 'describe']) {
      expect(definition.input_schema.properties.action.enum).toContain(action);
      expect(definition.description).toContain(action);
    }
    expect(definition.description).toContain('featurePolicyId');
    expect(definition.description).toMatch(/irreversible/i);
  });
});

// ============================================================
// #6312 — maintenance inlineSettings reach the model as a field-level error
// ============================================================

describe('manage_policy_feature_link maintenance inlineSettings validation (#6312)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    enable2faState.value = true;
  });

  function toolsWithPolicy() {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools;
  }

  it('returns a field-level error for an unknown recurrence, not the generic tool error', async () => {
    // Without the VALIDATED_INLINE_SETTINGS entry the ZodError escapes
    // decomposeInlineSettings and safeHandler's sanitizeThrownToolError
    // replaces it with GENERIC_TOOL_ERROR_MESSAGE, so the model never learns
    // which field it got wrong.
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'maintenance' } as any);

    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'maintenance',
      inlineSettings: { recurrence: 'fortnightly', durationHours: 2, timezone: 'UTC' },
    }, makeAuth());

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/recurrence/i);
    // Armed above, so an ungated tool would have completed the write.
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it.each(['add', 'update'])('containment %s validates inline settings before mutation', async action => {
    const tools = toolsWithPolicy();
    if (action === 'update') mockSelectRows([{ featureType: 'containment' }]);
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'containment' } as any);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'containment' } as any);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action, configPolicyId: POLICY_ID, featureLinkId: 'link-1', featureType: 'containment',
      inlineSettings: { version: 1, defaultTtlHours: 0 },
    }, makeAuth());
    expect(JSON.parse(output).error).toMatch(/defaultTtlHours/);
    expect(addFeatureLink).not.toHaveBeenCalled();
    expect(updateFeatureLink).not.toHaveBeenCalled();
  });

  it.each(['add', 'update'])('containment %s refuses a standalone reference', async action => {
    const tools = toolsWithPolicy();
    if (action === 'update') mockSelectRows([{ featureType: 'containment' }]);
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'containment' } as any);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'containment' } as any);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action, configPolicyId: POLICY_ID, featureLinkId: 'link-1', featureType: 'containment',
      featurePolicyId: POLICY_ID, inlineSettings: { version: 1 },
    }, makeAuth());
    expect(JSON.parse(output).error).toMatch(/featurePolicyId/);
    expect(addFeatureLink).not.toHaveBeenCalled();
    expect(updateFeatureLink).not.toHaveBeenCalled();
  });

  it('anti-bypass (#10100): a containment update WITHOUT featureType is refused so the tier-3 escalation cannot be skipped', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'containment' }]);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
      inlineSettings: { version: 1, extraAllow: [{ cidr: '198.51.100.0/24', proto: 'tcp', ports: [443], label: 'x' }] },
    }, makeUserAuth());
    expect(JSON.parse(output).error).toBe(CONTAINMENT_LINK_FEATURE_TYPE_REQUIRED);
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it.each([undefined, null])('containment add with inlineSettings %s returns a field-level version error', async inlineSettings => {
    const tools = toolsWithPolicy();
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'containment' } as any);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'containment', inlineSettings,
    }, makeAuth());
    expect(JSON.parse(output).error).toMatch(/containment/i);
    expect(addFeatureLink).not.toHaveBeenCalled();
  });

  it.each(['add', 'update'])('wake_on_lan %s rejects configureSettings true and unknown keys before mutation (#10838)', async action => {
    const tools = toolsWithPolicy();
    if (action === 'update') mockSelectRows([{ featureType: 'wake_on_lan' }]);
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'wake_on_lan' } as any);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'wake_on_lan' } as any);
    for (const inlineSettings of [
      { configureSettings: true, buttonMode: 'always' },
      { configureSettings: false, buttonMode: 'always', extra: 1 },
    ]) {
      if (action === 'update') mockSelectRows([{ featureType: 'wake_on_lan' }]);
      const output = await tools.get('manage_policy_feature_link')!.handler({
        action, configPolicyId: POLICY_ID, featureLinkId: 'link-1', featureType: 'wake_on_lan', inlineSettings,
      }, makeAuth());
      expect(JSON.parse(output).error).toMatch(/wake_on_lan/);
    }
    expect(addFeatureLink).not.toHaveBeenCalled();
    expect(updateFeatureLink).not.toHaveBeenCalled();
  });

  it('wake_on_lan add accepts both button modes (#10838)', async () => {
    const tools = toolsWithPolicy();
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'wake_on_lan' } as any);
    for (const buttonMode of ['verified', 'always']) {
      const output = await tools.get('manage_policy_feature_link')!.handler({
        action: 'add', configPolicyId: POLICY_ID, featureType: 'wake_on_lan',
        inlineSettings: { configureSettings: false, buttonMode },
      }, makeAuth());
      expect(JSON.parse(output).error).toBeUndefined();
    }
    expect(addFeatureLink).toHaveBeenCalledTimes(2);
  });

  it('system_protection (#4754): returns a field-level error for an unknown key, not the generic tool error', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'system_protection' } as any);

    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'system_protection',
      inlineSettings: { beforeScripts: true, onFailure: 'abort' },
    }, makeAuth());

    const parsed = JSON.parse(output);
    expect(parsed.error).toMatch(/onFailure|unrecognized/i);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('refuses a negative durationHours on update', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'maintenance' }]);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'maintenance' } as any);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      featureType: 'maintenance',
      inlineSettings: { recurrence: 'daily', durationHours: -5, timezone: 'UTC' },
    }, makeAuth());

    expect(JSON.parse(output).error).toMatch(/durationHours/i);
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('normalizes a valid payload so the stored JSONB mirror carries the schema defaults', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'maintenance' } as any);

    await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'maintenance',
      inlineSettings: { recurrence: 'daily', windowStart: '02:30', durationHours: 4, timezone: 'America/New_York' },
    }, makeAuth());

    expect(vi.mocked(addFeatureLink)).toHaveBeenCalledWith(
      POLICY_ID,
      'maintenance',
      null,
      expect.objectContaining({
        recurrence: 'daily',
        windowStart: '02:30',
        durationHours: 4,
        timezone: 'America/New_York',
        suppressAlerts: true,
        notifyBeforeMinutes: 15,
      }),
    );
  });
});

// The tool cannot capture an execution authority (no MFA, no devices:execute
// check), so a security write clears the stored auto-quarantine approval. The
// edit is allowed, but the model must be told quarantine is now paused.
describe('manage_policy_feature_link security auto-quarantine warning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    enable2faState.value = true;
  });

  function toolsWithPolicy() {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools;
  }

  it('warns that auto-quarantine needs re-approval when the added security link has it on', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'security' } as any);

    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'security',
      inlineSettings: { autoQuarantine: true },
    }, makeAuth());

    const parsed = JSON.parse(output);
    expect(parsed.success).toBe(true);
    expect(parsed.warning).toMatch(/auto-quarantine/i);
    expect(parsed.warning).toMatch(/devices:execute/);
  });

  it('warns on an update whose settings leave auto-quarantine at its default (on)', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'security' }]);
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'security' } as any);

    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: { scanType: 'full' },
    }, makeAuth());

    expect(JSON.parse(output).warning).toMatch(/auto-quarantine/i);
  });

  it('does not warn when auto-quarantine is off', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'security' } as any);

    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType: 'security',
      inlineSettings: { autoQuarantine: false },
    }, makeAuth());

    expect(JSON.parse(output)).not.toHaveProperty('warning');
  });
});

// #6263 W03: the AI tool writes `security` links too, so it must run the same
// ruleSetIds gate as the HTTP route (tenancy review finding on #9156).
describe('manage_policy_feature_link security ruleSetIds gate', () => {
  const SET = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const REFUSAL = { ok: false, status: 400, body: { error: 'nope', code: 'YARA_RULE_SET_NOT_ATTACHABLE', ruleSetIds: [SET] } };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    ruleSetGateMock.mockReset().mockResolvedValue({ ok: true });
    enable2faState.value = true;
  });

  function toolsWithPolicy(owner: { orgId: string | null; partnerId: string | null } = { orgId: ORG_ID, partnerId: null }) {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, ...owner, name: 'Policy' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools;
  }

  it('add: a refused list is an error and nothing is written; the gate sees the policy owner', async () => {
    ruleSetGateMock.mockResolvedValue(REFUSAL);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'security',
      inlineSettings: { autoQuarantine: false, ruleSetIds: [SET] },
    }, makeAuth());
    expect(JSON.parse(output)).toMatchObject({ error: 'nope', code: 'YARA_RULE_SET_NOT_ATTACHABLE' });
    expect(ruleSetGateMock).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: null }, expect.objectContaining({ ruleSetIds: [SET] }));
    expect(addFeatureLink).not.toHaveBeenCalled();
  });

  it('update: a refused list is an error and nothing is written', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'security' }]);
    ruleSetGateMock.mockResolvedValue(REFUSAL);
    const output = await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
      inlineSettings: { autoQuarantine: false, ruleSetIds: [SET] },
    }, makeAuth());
    expect(JSON.parse(output).error).toBe('nope');
    expect(updateFeatureLink).not.toHaveBeenCalled();
  });

  it('a non-security link never consults the gate', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'patch' } as any);
    await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'patch', inlineSettings: {},
    }, makeAuth());
    expect(ruleSetGateMock).not.toHaveBeenCalled();
  });
});

describe('manage_policy_feature_link compliance validation + rejection hints (#6669)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    enable2faState.value = true;
  });

  function toolsWithPolicy() {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools;
  }

  async function add(featureType: string, inlineSettings: unknown) {
    // Armed so an ungated tool would complete the write — the not.toHaveBeenCalled
    // assertions below are then meaningful.
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType } as any);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add',
      configPolicyId: POLICY_ID,
      featureType,
      inlineSettings,
    }, makeAuth());
    return JSON.parse(output);
  }

  it('rejects a compliance required_software rule built from the old reference (`name`, no softwareName)', async () => {
    const out = await add('compliance', {
      items: [{ name: 'App present', enforcementLevel: 'warn', rules: [{ type: 'required_software', name: 'Contoso Agent' }] }],
    });
    expect(out.error).toContain('compliance');
    expect(out.error).toContain('items.0.rules.0.softwareName');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('rejects the `config_file_check` rule type and names the accepted types', async () => {
    const out = await add('compliance', {
      items: [{ name: 'Cfg', rules: [{ type: 'config_file_check', configFilePath: '/etc/x', configKey: 'k' }] }],
    });
    expect(out.error).toContain('config_check');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('rejects a registry_check rule on a path the agent never collects, with a readable reason (#11976)', async () => {
    const out = await add('compliance', {
      items: [{ name: 'Accounts', rules: [{ type: 'registry_check', registryPath: 'HKLM\\SAM\\SAM\\Domains\\Account', registryValueName: 'F' }] }],
    });
    expect(out.error).toContain('HKLM\\SAM\\SAM\\Domains\\Account');
    expect(out.error).toContain('never collected');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('rejects an uncollectable registry_check path on the UPDATE action too (#11976)', async () => {
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'compliance' } as any);
    mockSelectRows([{ featureType: 'compliance' }]);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: { items: [{ name: 'Accounts', rules: [{ type: 'registry_check', registryPath: 'HKLM\\SECURITY', registryValueName: 'F' }] }] },
    }, makeAuth());
    expect(JSON.parse(output).error).toContain('never collected');
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('saves a well-formed compliance payload unnormalized (UI-only keys such as remediation survive)', async () => {
    const raw = {
      items: [{
        name: 'App present',
        enforcementLevel: 'warn',
        checkIntervalMinutes: 60,
        rules: [{ type: 'required_software', softwareName: 'Contoso Agent', remediation: { type: 'none' } }],
      }],
    };
    const out = await add('compliance', raw);
    expect(out.success).toBe(true);
    // A compliance link can name a remediation script, so the write carries the
    // caller's script authority for the shared write path to judge.
    expect(vi.mocked(addFeatureLink)).toHaveBeenCalledWith(
      POLICY_ID, 'compliance', null, raw, undefined, undefined, { codeAuthority: expect.objectContaining({ scriptsExecute: false }) },
    );
  });

  it('validates compliance on the UPDATE action (featureType re-derived from the stored link)', async () => {
    vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'compliance' } as any);
    mockSelectRows([{ featureType: 'compliance' }]);
    const output = await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'update',
      configPolicyId: POLICY_ID,
      featureLinkId: 'link-1',
      inlineSettings: { items: [{ name: 'App present', rules: [{ type: 'required_software', name: 'Contoso Agent' }] }] },
    }, makeAuth());
    const { error } = JSON.parse(output);
    expect(error).toContain('compliance');
    expect(error).toContain('items.0.rules.0.softwareName');
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('describe returns a validated example alongside the compliance reference', async () => {
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    const out = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({ action: 'describe', featureType: 'compliance' }, {} as never));
    expect(out.inlineSettings).toContain('softwareName');
    expect(out.example.items[0].rules.map((r: { type: string }) => r.type)).toContain('required_software');
  });
});

// ─── #6667 / #6668 — owner-org authority on create and update ───────────────
// #6667: org-scoped create used `auth.orgId ?? accessibleOrgIds[0]`, so a
// partner tech with several orgs who omitted orgId got the policy written into
// whichever customer org sorted first. #6668: update silently dropped `orgId`
// and reported success for a call that changed nothing.
describe('manage_configuration_policy owner-org authority (#6667, #6668)', () => {
  const ORG_B = '55555555-5555-5555-5555-555555555555';
  const OWNER_CHANGE_ERROR =
    'A policy owner cannot be changed; create a new policy in the target organization instead.';

  function makeMultiOrgPartnerAuth() {
    return {
      ...makePartnerAuth(),
      accessibleOrgIds: [ORG_ID, ORG_B],
      canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === ORG_B,
    } as any;
  }

  function tool() {
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map.get('manage_configuration_policy')!;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    enable2faState.value = true;
    createConfigPolicyMock.mockImplementation(async (owner: { orgId?: string }) => ({ id: POLICY_ID, ...owner }));
  });

  it('refuses an org-scoped create with no orgId when the caller can reach several orgs', async () => {
    const output = await tool().handler({ action: 'create', name: 'Stray' }, makeMultiOrgPartnerAuth());

    // #11432: still refused (#6667), and the refusal now names both owners.
    expect(JSON.parse(output).error).toBe(WRITE_OWNER_AMBIGUOUS_ERROR);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('refuses an org-scoped create with no orgId for an unrestricted (accessibleOrgIds=null) caller', async () => {
    const auth = { ...makeMultiOrgPartnerAuth(), accessibleOrgIds: null, canAccessOrg: () => true } as any;
    const output = await tool().handler({ action: 'create', name: 'Stray' }, auth);

    // #11432: still refused (#6667), and the refusal now names both owners.
    expect(JSON.parse(output).error).toBe(WRITE_OWNER_AMBIGUOUS_ERROR);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('uses the explicit orgId for a multi-org partner caller', async () => {
    mockSelectRows([]); // duplicate-name check
    const output = await tool().handler({ action: 'create', name: 'Scoped', orgId: ORG_B }, makeMultiOrgPartnerAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(createConfigPolicyMock).toHaveBeenCalledWith({ orgId: ORG_B }, expect.any(Object), 'user-1');
  });

  it('uses the only org when a partner caller can reach exactly one', async () => {
    mockSelectRows([]);
    const output = await tool().handler({ action: 'create', name: 'Single' }, makePartnerAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(createConfigPolicyMock).toHaveBeenCalledWith({ orgId: ORG_ID }, expect.any(Object), 'user-1');
  });

  it('uses auth.orgId for an org-scoped token (incl. the narrowed auth of a device-bound session)', async () => {
    mockSelectRows([]);
    const output = await tool().handler({ action: 'create', name: 'Org' }, makeAuth());

    expect(JSON.parse(output).success).toBe(true);
    expect(createConfigPolicyMock).toHaveBeenCalledWith({ orgId: ORG_ID }, expect.any(Object), 'user-1');
  });

  it('refuses an org-scoped token naming a different org', async () => {
    const output = await tool().handler({ action: 'create', name: 'Other', orgId: ORG_B }, makeAuth());

    expect(JSON.parse(output).error).toBe('Cannot access another organization');
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('refuses a partner caller naming an org it cannot reach', async () => {
    const output = await tool().handler({ action: 'create', name: 'Other', orgId: ORG_B }, makePartnerAuth());

    expect(JSON.parse(output).error).toBe('Access denied to this organization');
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it.each([
    ['orgId', { orgId: ORG_B }],
    ['ownerScope', { ownerScope: 'partner' }],
    ['orgId alongside a real change', { orgId: ORG_B, name: 'Renamed' }],
  ])('update rejects %s instead of silently ignoring it', async (_label, extra) => {
    const output = await tool().handler({ action: 'update', policyId: POLICY_ID, ...extra }, makePartnerAuth());

    expect(JSON.parse(output).error).toBe(OWNER_CHANGE_ERROR);
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('update with no updatable field is an error, not a success', async () => {
    const output = await tool().handler({ action: 'update', policyId: POLICY_ID }, makePartnerAuth());

    expect(JSON.parse(output).error).toBe('Nothing to update: supply at least one of name, description, status.');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('update applies a real field change', async () => {
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Renamed' } as any);
    const output = await tool().handler({ action: 'update', policyId: POLICY_ID, name: 'Renamed' }, makePartnerAuth());

    expect(JSON.parse(output).success).toBe(true);
    // A rename resolves no code authority: only activation reads it.
    expect(vi.mocked(updateConfigPolicy)).toHaveBeenCalledWith(POLICY_ID, { name: 'Renamed' }, expect.any(Object), undefined, {});
  });
});

// ============================================================
// manage_policy_feature_link — security_agents (#6960 W01)
// ============================================================

describe('manage_policy_feature_link security_agents (#6960)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    enable2faState.value = true;
  });

  function toolsWithPolicy() {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools;
  }

  const DISABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: false }] };
  const ENABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: true }] };

  async function add(args: Record<string, unknown>) {
    return JSON.parse(await toolsWithPolicy().get('manage_policy_feature_link')!.handler({
      action: 'add', configPolicyId: POLICY_ID, featureType: 'security_agents', ...args,
    }, makeAuth()));
  }

  it('refuses enabled:true with the AI auto-install refusal — an assistant never arms installs', async () => {
    const out = await add({ inlineSettings: ENABLED });
    expect(out.error).toBe(AI_AUTO_INSTALL_REFUSAL_MESSAGE);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it.each(['controld', 'nextdns'])('refuses enabled:true for the DNS vendor %s too (#6960 W05: AI callers never arm installs, whatever the registry says)', async (vendor) => {
    const out = await add({ inlineSettings: { version: 1, agents: [{ vendor, enabled: true }] } });
    expect(out.error).toBe(AI_AUTO_INSTALL_REFUSAL_MESSAGE);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('refuses a featurePolicyId', async () => {
    const out = await add({ featurePolicyId: '44444444-4444-4444-4444-444444444444', inlineSettings: DISABLED });
    expect(out.error).toMatch(/featurePolicyId/);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('refuses an unknown key with a field-level error and does not echo the value', async () => {
    const out = await add({ inlineSettings: { ...DISABLED, apiKey: '<acct-key>' } });
    expect(out.error).toMatch(/apiKey|unrecognized/i);
    expect(JSON.stringify(out)).not.toContain('<acct-key>');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('saves a disabled-only link without claiming arming authority', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'security_agents' } as any);
    const out = await add({ inlineSettings: DISABLED });
    expect(out.success).toBe(true);
    const call = vi.mocked(addFeatureLink).mock.calls[0]!;
    expect(call.slice(0, 4)).toEqual([POLICY_ID, 'security_agents', null, DISABLED]);
    // No options argument → securityAgentsArmAuthorized is absent (false).
    expect((call[6] as { securityAgentsArmAuthorized?: boolean } | undefined)?.securityAgentsArmAuthorized).not.toBe(true);
  });

  it('Bitdefender (#8170): the assistant cannot enable it, and the settings doc names it', async () => {
    const armed = await add({ inlineSettings: { version: 1, agents: [{ vendor: 'bitdefender', enabled: true }] } });
    expect(armed.error).toBe(AI_AUTO_INSTALL_REFUSAL_MESSAGE);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    const { POLICY_FEATURE_INLINE_SETTINGS_REFERENCE } = await import('./aiToolsConfigPolicy');
    expect(POLICY_FEATURE_INLINE_SETTINGS_REFERENCE.security_agents).toContain('"bitdefender"');
  });

  it('maps a service-backstop refusal to a readable result, not the generic tool error', async () => {
    const { SecurityAgentsLinkWriteError } = await import('./securityAgents/securityAgentsLinkWrite');
    vi.mocked(addFeatureLink).mockRejectedValue(new SecurityAgentsLinkWriteError({
      status: 400,
      body: { error: 'Security agent huntress cannot be enabled yet.', code: 'vendor_not_enableable', vendors: ['huntress'] },
    }));
    const out = await add({ inlineSettings: DISABLED });
    expect(out).toEqual({ error: 'Security agent huntress cannot be enabled yet.', code: 'vendor_not_enableable' });
  });

  it('update: refuses enabled:true and a featurePolicyId on an existing security_agents link', async () => {
    const tools = toolsWithPolicy();
    mockSelectRows([{ featureType: 'security_agents' }]);
    const armed = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', inlineSettings: ENABLED,
    }, makeAuth()));
    expect(armed.error).toBe(AI_AUTO_INSTALL_REFUSAL_MESSAGE);

    mockSelectRows([{ featureType: 'security_agents' }]);
    const linked = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', featurePolicyId: '44444444-4444-4444-4444-444444444444',
    }, makeAuth()));
    expect(linked.error).toMatch(/featurePolicyId/);
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });
});

// ============================================================
// Vendor updates (oem_updates, #11070): the assistant never arms
// ============================================================

describe('AI tools cannot arm vendor updates (#11070)', () => {
  const SCHEDULE = { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 4 };
  const settings = (over: Record<string, unknown> = {}, dell: Record<string, unknown> = {}) => ({
    version: 1, enabled: true, schedule: SCHEDULE, catchUpNights: 7, reboot: 'overnight',
    vendors: { dell: { enabled: true, categories: {}, blockedUpdateIds: [], ...dell } },
    ...over,
  });
  const OFF = settings({ enabled: false });
  const ARMED = settings({}, { categories: { driver: true } });
  const oemLink = (inlineSettings: unknown) => ({ id: 'link-1', featureType: 'oem_updates', inlineSettings });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  const link = async (map: Map<string, any>, args: Record<string, unknown>) =>
    JSON.parse(await map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, ...args }, makeAuth()));

  it('manage_policy_feature_link add with an enabled vendor is refused', async () => {
    const out = await link(tools(), { action: 'add', featureType: 'oem_updates', inlineSettings: settings() });
    expect(out.error).toMatch(/assistant cannot turn on vendor updates/i);
    expect(out.code).toBe('oem_updates_execute_required');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('disabled settings pass, without claiming arming authority', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue(oemLink(OFF) as any);
    const out = await link(tools(), { action: 'add', featureType: 'oem_updates', inlineSettings: OFF });
    expect(out.success).toBe(true);
    const call = vi.mocked(addFeatureLink).mock.calls[0]!;
    expect(call.slice(0, 4)).toEqual([POLICY_ID, 'oem_updates', null, OFF]);
    expect((call[6] as { oemUpdatesArmAuthorized?: boolean } | undefined)?.oemUpdatesArmAuthorized).not.toBe(true);
  });

  it('add of an override that narrows an armed parent passes', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue(oemLink(OFF) as any);
    const map = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [oemLink(ARMED)] } });
    const out = await link(map, { action: 'add', featureType: 'oem_updates', inlineSettings: settings() });
    expect(out.success).toBe(true);
  });

  it('add with invalid settings or a featurePolicyId is refused with the code', async () => {
    const bad = await link(tools(), { action: 'add', featureType: 'oem_updates', inlineSettings: { ...OFF, catchUpNights: 15 } });
    expect(bad.code).toBe('oem_updates_invalid_settings');
    const linked = await link(tools(), { action: 'add', featureType: 'oem_updates', featurePolicyId: POLICY_ID, inlineSettings: OFF });
    expect(linked.code).toBe('oem_updates_feature_policy_not_allowed');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('update that arms is refused; update that narrows passes', async () => {
    const map = tools();
    mockSelectRows([{ featureType: 'oem_updates', inlineSettings: OFF }]);
    const armed = await link(map, { action: 'update', featureLinkId: 'link-1', inlineSettings: settings() });
    expect(armed.code).toBe('oem_updates_execute_required');
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();

    vi.mocked(updateFeatureLink).mockResolvedValue(oemLink(OFF) as any);
    mockSelectRows([{ featureType: 'oem_updates', inlineSettings: settings() }]);
    const narrowed = await link(map, { action: 'update', featureLinkId: 'link-1', inlineSettings: OFF });
    expect(narrowed.success).toBe(true);
  });

  it('a service-backstop refusal reaches the model as a readable result', async () => {
    const { OemUpdatesLinkWriteError } = await import('./oemUpdates/oemUpdatesLinkWrite');
    vi.mocked(addFeatureLink).mockRejectedValue(new OemUpdatesLinkWriteError({
      status: 403, body: { error: 'x', code: 'oem_updates_execute_required' },
    }));
    const out = await link(tools(), { action: 'add', featureType: 'oem_updates', inlineSettings: OFF });
    expect(out.code).toBe('oem_updates_execute_required');
    expect(out.error).toMatch(/assistant cannot turn on vendor updates/i);
  });

  it('remove of an override that reverts to an armed parent is refused; other removes pass', async () => {
    const armedParent = { parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [oemLink(ARMED)] } };
    const refused = await link(tools({ ...armedParent, featureLinks: [oemLink(OFF)] }), { action: 'remove', featureLinkId: 'link-1' });
    expect(refused.code).toBe('oem_updates_execute_required');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();

    vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'oem_updates' } as any);
    const ok = await link(tools({ featureLinks: [oemLink(ARMED)] }), { action: 'remove', featureLinkId: 'link-1' });
    expect(ok.success).toBe(true);
  });

  it('assign_policy_to_target (apply_configuration_policy) refuses an armed policy', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Dell fleet' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    policyEffectivelyArmsOemUpdatesMock.mockResolvedValueOnce(true);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    const out = JSON.parse(await map.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID,
    }, makeAuth()));
    expect(out.code).toBe('oem_updates_execute_required');
    expect(policyEffectivelyArmsOemUpdatesMock).toHaveBeenCalledWith(POLICY_ID);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy refuses to activate an armed inactive policy, and allows deactivating it', async () => {
    const map = tools({ status: 'inactive', featureLinks: [oemLink(ARMED)] });
    const call = (args: Record<string, unknown>) =>
      map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...args }, makeAuth()).then(JSON.parse);
    expect((await call({ action: 'activate' })).code).toBe('oem_updates_execute_required');
    expect((await call({ action: 'update', status: 'active' })).code).toBe('oem_updates_execute_required');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();

    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
    expect((await call({ action: 'deactivate' })).success).toBe(true);
    expect((await call({ action: 'update', name: 'Renamed' })).success).toBe(true);
  });

  it('activation is refused for an armed link inherited from the parent, and for an unresolvable parent', async () => {
    for (const policy of [
      { status: 'inactive', parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [oemLink(ARMED)] } },
      { status: 'archived', parentPolicyId: 'parent', parentPolicy: null },
    ]) {
      const map = tools(policy);
      const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
      expect(out.code).toBe('oem_updates_execute_required');
    }
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('remove of an override with an unresolvable parent fails closed', async () => {
    const out = await link(tools({ parentPolicyId: 'parent', parentPolicy: null, featureLinks: [oemLink(OFF)] }), { action: 'remove', featureLinkId: 'link-1' });
    expect(out.code).toBe('oem_updates_execute_required');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();
  });

  it('add of an override with an unresolvable parent is compared with nothing', async () => {
    const out = await link(tools({ parentPolicyId: 'parent', parentPolicy: null }), { action: 'add', featureType: 'oem_updates', inlineSettings: settings() });
    expect(out.code).toBe('oem_updates_execute_required');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy activates an unarmed policy', async () => {
    const map = tools({ status: 'inactive', featureLinks: [oemLink(OFF)] });
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
    const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
    expect(out.success).toBe(true);
  });

  describe('putting a policy that runs code into effect uses the tool caller\'s code authority', () => {
    const expectAuthority = { codeAuthority: expect.objectContaining({ scriptsExecute: false }) };

    it('apply_configuration_policy passes it to the shared check, and returns its refusal as a tool error', async () => {
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Fixes' }]);
      validateAssignmentTargetMock.mockResolvedValue({ valid: true });
      authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
      assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
      const map = new Map<string, any>();
      registerConfigPolicyTools(map);
      const run = () => map.get('apply_configuration_policy')!.handler({
        configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID,
      }, makeAuth()).then(JSON.parse);
      expect((await run()).success).toBe(true);
      expect(assignPolicyMock).toHaveBeenCalledWith(POLICY_ID, 'device', DEVICE_ID, 0, 'user-1', undefined, undefined, undefined, expectAuthority);

      const { ConfigPolicyCodeAuthoringError } = await import('./configPolicyCodeAuthoring');
      assignPolicyMock.mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Fixes' }]);
      expect((await run()).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
    });

    it('manage_configuration_policy activation passes it, and returns its refusal as a tool error', async () => {
      const map = tools({ status: 'inactive' });
      const call = (args: Record<string, unknown>) =>
        map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...args }, makeAuth()).then(JSON.parse);
      vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
      expect((await call({ action: 'activate' })).success).toBe(true);
      expect(vi.mocked(updateConfigPolicy)).toHaveBeenLastCalledWith(POLICY_ID, { status: 'active' }, expect.anything(), undefined, expectAuthority);
      expect((await call({ action: 'update', status: 'active' })).success).toBe(true);
      expect(vi.mocked(updateConfigPolicy)).toHaveBeenLastCalledWith(POLICY_ID, { status: 'active' }, expect.anything(), undefined, expectAuthority);

      const { ConfigPolicyCodeAuthoringError } = await import('./configPolicyCodeAuthoring');
      vi.mocked(updateConfigPolicy).mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SOFTWARE_DEPLOY_EXECUTE_REQUIRED'));
      expect((await call({ action: 'activate' })).code).toBe('SOFTWARE_DEPLOY_EXECUTE_REQUIRED');
      vi.mocked(updateConfigPolicy).mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      expect((await call({ action: 'update', status: 'active' })).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
    });

    it('manage_policy_feature_link remove passes it, and returns its refusal as a tool error', async () => {
      const map = tools({ featureLinks: [{ id: 'link-1', featureType: 'automation' }] });
      vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'automation', kept: false } as any);
      expect((await link(map, { action: 'remove', featureLinkId: 'link-1' })).success).toBe(true);
      expect(vi.mocked(removeFeatureLink)).toHaveBeenLastCalledWith('link-1', POLICY_ID, expectAuthority);

      const { ConfigPolicyCodeAuthoringError } = await import('./configPolicyCodeAuthoring');
      vi.mocked(removeFeatureLink).mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
      expect((await link(map, { action: 'remove', featureLinkId: 'link-1' })).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
    });
  });

  it('describe documents the shape and says the assistant cannot turn updates on', async () => {
    const { POLICY_FEATURE_INLINE_SETTINGS_REFERENCE } = await import('./aiToolsConfigPolicy');
    expect(POLICY_FEATURE_INLINE_SETTINGS_REFERENCE.oem_updates).toMatch(/cannot turn vendor updates on/);
    expect(POLICY_FEATURE_INLINE_SETTINGS_REFERENCE.oem_updates).toContain('windowHours: 1..8');
  });

  // #12265: Dell cannot honour a blocklist; the assistant must not be able to store one.
  it('a Dell blocklist is refused on add and update, naming the field; the reference says so', async () => {
    const dellBlocked = settings({ enabled: false }, { blockedUpdateIds: ['ABC12'] });
    const added = await link(tools(), { action: 'add', featureType: 'oem_updates', inlineSettings: dellBlocked });
    expect(added.code).toBe('oem_updates_invalid_settings');
    expect(added.error).toContain('vendors.dell.blockedUpdateIds');
    expect(added.error).toContain('Dell does not support blocking individual updates');
    const map = tools();
    mockSelectRows([{ featureType: 'oem_updates', inlineSettings: OFF }]);
    const updated = await link(map, { action: 'update', featureLinkId: 'link-1', inlineSettings: dellBlocked });
    expect(updated.code).toBe('oem_updates_invalid_settings');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();

    const { POLICY_FEATURE_INLINE_SETTINGS_REFERENCE, OEM_UPDATES_AI_REFUSAL_MESSAGE } = await import('./aiToolsConfigPolicy');
    expect(POLICY_FEATURE_INLINE_SETTINGS_REFERENCE.oem_updates).toMatch(/Dell does not support blockedUpdateIds/);
    expect(OEM_UPDATES_AI_REFUSAL_MESSAGE).toMatch(/block an update \(not on Dell\)/);
  });

  it('the inline-settings validator for oem_updates is the write schema', async () => {
    const { VALIDATED_INLINE_SETTINGS } = await import('./aiToolsConfigPolicy');
    const result = VALIDATED_INLINE_SETTINGS.oem_updates!.schema.safeParse(settings({ enabled: false }, { blockedUpdateIds: ['ABC12'] }));
    expect(result.success).toBe(false);
  });
});

// ============================================================
// BitLocker suspension before restarts (#13202): the assistant never
// puts it into effect
// ============================================================

describe('AI tools cannot turn on BitLocker suspension before restarts (#13202)', () => {
  const ON = { rebootPolicy: 'always', rebootSuspendBitLocker: true };
  const OFF = { rebootPolicy: 'always', rebootSuspendBitLocker: false };
  const patchLink = (inlineSettings: unknown, id = 'link-1') => ({ id, featureType: 'patch', featurePolicyId: null, inlineSettings });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    policyEffectivelyArmsPatchBitLockerMock.mockReset().mockResolvedValue(false);
    assignmentRemovalExposesPatchBitLockerMock.mockReset().mockResolvedValue(false);
    policyWithdrawalExposesPatchBitLockerMock.mockReset().mockResolvedValue(false);
    patchLinkDeleteExposesPatchBitLockerMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  const link = async (map: Map<string, any>, args: Record<string, unknown>) =>
    JSON.parse(await map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, ...args }, makeAuth()));

  it('manage_policy_feature_link add that turns it on is refused, before anything is written', async () => {
    const out = await link(tools(), { action: 'add', featureType: 'patch', inlineSettings: ON });
    expect(out.code).toBe('patch_bitlocker_execute_required');
    expect(out.error).toMatch(/assistant cannot turn on BitLocker suspension/i);
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('add with it off passes, without claiming authority; an override that keeps a parent\'s "on" passes', async () => {
    vi.mocked(addFeatureLink).mockResolvedValue(patchLink(OFF) as any);
    const out = await link(tools(), { action: 'add', featureType: 'patch', inlineSettings: OFF });
    expect(out.success).toBe(true);
    const call = vi.mocked(addFeatureLink).mock.calls[0]!;
    expect((call[6] as { patchBitLockerArmAuthorized?: boolean } | undefined)?.patchBitLockerArmAuthorized).not.toBe(true);

    const map = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [patchLink(ON, 'parent-link')] } });
    expect((await link(map, { action: 'add', featureType: 'patch', inlineSettings: ON })).success).toBe(true);
  });

  it('add of an override with an unresolvable parent is compared with nothing (fails closed)', async () => {
    const out = await link(tools({ parentPolicyId: 'parent', parentPolicy: null }), { action: 'add', featureType: 'patch', inlineSettings: ON });
    expect(out.code).toBe('patch_bitlocker_execute_required');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('update that turns the stored link on is refused; turning it off or keeping it on passes', async () => {
    let map = tools({ featureLinks: [patchLink(OFF)] });
    mockSelectRows([{ featureType: 'patch', inlineSettings: OFF }]);
    const on = await link(map, { action: 'update', featureLinkId: 'link-1', inlineSettings: ON });
    expect(on.code).toBe('patch_bitlocker_execute_required');
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();

    vi.mocked(updateFeatureLink).mockResolvedValue(patchLink(OFF) as any);
    map = tools({ featureLinks: [patchLink(ON)] });
    for (const inlineSettings of [OFF, { rebootPolicy: 'never' }, ON]) {
      mockSelectRows([{ featureType: 'patch', inlineSettings: ON }]);
      expect((await link(map, { action: 'update', featureLinkId: 'link-1', inlineSettings })).success).toBe(true);
    }
  });

  it('update is compared with the stored link as the route reads it (the normalized row), not a stale mirror', async () => {
    // The JSON mirror says on, the normalized settings (what devices get) say off.
    const map = tools({ featureLinks: [patchLink(OFF)] });
    mockSelectRows([{ featureType: 'patch', inlineSettings: ON }]);
    const out = await link(map, { action: 'update', featureLinkId: 'link-1', inlineSettings: ON });
    expect(out.code).toBe('patch_bitlocker_execute_required');
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();
  });

  it('remove of an override that exposes a parent\'s "on" is refused; other removes pass', async () => {
    const onParent = { parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [patchLink(ON, 'parent-link')] } };
    const refused = await link(tools({ ...onParent, featureLinks: [patchLink(OFF)] }), { action: 'remove', featureLinkId: 'link-1' });
    expect(refused.code).toBe('patch_bitlocker_execute_required');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();

    const unresolved = await link(tools({ parentPolicyId: 'parent', parentPolicy: null, featureLinks: [patchLink(OFF)] }), { action: 'remove', featureLinkId: 'link-1' });
    expect(unresolved.code).toBe('patch_bitlocker_execute_required');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();

    vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'patch' } as any);
    expect((await link(tools({ featureLinks: [patchLink(ON)] }), { action: 'remove', featureLinkId: 'link-1' })).success).toBe(true);
    expect((await link(tools({ ...onParent, featureLinks: [patchLink(ON)] }), { action: 'remove', featureLinkId: 'link-1' })).success).toBe(true);
  });

  it('a service-backstop refusal reaches the model as a readable result', async () => {
    const { PatchBitLockerLinkWriteError } = await import('./patchBitLockerLinkWrite');
    vi.mocked(addFeatureLink).mockRejectedValue(new PatchBitLockerLinkWriteError());
    const out = await link(tools(), { action: 'add', featureType: 'patch', inlineSettings: OFF });
    expect(out.code).toBe('patch_bitlocker_execute_required');
    expect(out.error).toMatch(/assistant cannot turn on BitLocker suspension/i);
  });

  it('apply_configuration_policy refuses a policy that effectively has it on', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Patch fleet' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    policyEffectivelyArmsPatchBitLockerMock.mockResolvedValueOnce(true);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    const out = JSON.parse(await map.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID,
    }, makeAuth()));
    expect(out.code).toBe('patch_bitlocker_execute_required');
    expect(policyEffectivelyArmsPatchBitLockerMock).toHaveBeenCalledWith(POLICY_ID);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy refuses to activate a policy with it on (own, inherited, unresolvable parent), and allows deactivating', async () => {
    for (const policy of [
      { status: 'inactive', featureLinks: [patchLink(ON)] },
      { status: 'inactive', parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [patchLink(ON, 'parent-link')] } },
    ]) {
      const map = tools(policy);
      const call = (args: Record<string, unknown>) =>
        map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...args }, makeAuth()).then(JSON.parse);
      expect((await call({ action: 'activate' })).code).toBe('patch_bitlocker_execute_required');
      expect((await call({ action: 'update', status: 'active' })).code).toBe('patch_bitlocker_execute_required');
    }
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();

    // An unresolvable parent fails closed on the first arming check it meets.
    const unresolved = tools({ status: 'inactive', parentPolicyId: 'parent', parentPolicy: null });
    const out = JSON.parse(await unresolved.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
    expect(out.code).toMatch(/_execute_required$/);
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();

    const map = tools({ status: 'active', featureLinks: [patchLink(ON)] });
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
    expect(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'deactivate', policyId: POLICY_ID }, makeAuth())).success).toBe(true);
  });

  it('an unresolvable parent is refused by the BitLocker check itself when the earlier checks pass', async () => {
    const map = tools({ status: 'inactive', parentPolicyId: 'parent', parentPolicy: null });
    vi.mocked(policyArmsOemUpdates).mockReturnValueOnce(false);
    const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
    expect(out.code).toBe('patch_bitlocker_execute_required');

    const off = tools({ status: 'inactive', featureLinks: [patchLink(OFF)] });
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
    expect(JSON.parse(await off.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth())).success).toBe(true);
  });

  it('remove_configuration_policy_assignment refuses a removal that exposes another policy\'s "on" for the target; others pass', async () => {
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    unassignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    const map = tools();
    const remove = () => {
      mockSelectRows([{ id: 'assignment-1', configPolicyId: POLICY_ID, policyName: 'Patch fleet', policyOrgId: ORG_ID, level: 'site', targetId: DEVICE_ID }]);
      return map.get('remove_configuration_policy_assignment')!.handler({ assignmentId: 'assignment-1' }, makeAuth()).then(JSON.parse);
    };

    assignmentRemovalExposesPatchBitLockerMock.mockResolvedValueOnce(true);
    const refused = await remove();
    expect(refused.code).toBe('patch_bitlocker_execute_required');
    expect(assignmentRemovalExposesPatchBitLockerMock).toHaveBeenCalledWith({ configPolicyId: POLICY_ID, level: 'site', targetId: DEVICE_ID });
    expect(unassignPolicyMock).not.toHaveBeenCalled();

    expect((await remove()).success).toBe(true);
    expect(unassignPolicyMock).toHaveBeenCalledTimes(1);
  });
});

// #13202 review: the assistant's other doors that hand a policy's devices to
// the next policy in line. A person's deactivation, delete or link delete is
// never gated (narrowing writes); only the assistant's is.
describe('AI tools cannot expose another policy\'s BitLocker suspension by withdrawing a policy (#13202)', () => {
  const OFF = { rebootPolicy: 'always', rebootSuspendBitLocker: false };
  const patchLink = (inlineSettings: unknown, id = 'link-1') => ({ id, featureType: 'patch', featurePolicyId: null, inlineSettings });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    deleteConfigPolicyMock.mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsPatchBitLockerMock.mockReset().mockResolvedValue(false);
    policyWithdrawalExposesPatchBitLockerMock.mockReset().mockResolvedValue(false);
    patchLinkDeleteExposesPatchBitLockerMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [patchLink(OFF)], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }
  const manage = (map: Map<string, any>, args: Record<string, unknown>) =>
    map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...args }, makeAuth()).then(JSON.parse);

  const OUT_OF_FORCE: Array<[string, Record<string, unknown>]> = [
    ['deactivate', { action: 'deactivate' }],
    ['update to inactive', { action: 'update', status: 'inactive' }],
    ['update to archived', { action: 'update', status: 'archived' }],
  ];

  it.each(OUT_OF_FORCE)('manage_configuration_policy %s is refused when it exposes an "on" policy next in line', async (_label, args) => {
    policyWithdrawalExposesPatchBitLockerMock.mockResolvedValueOnce(true);
    const out = await manage(tools(), args);
    expect(out.code).toBe('patch_bitlocker_execute_required');
    expect(policyWithdrawalExposesPatchBitLockerMock).toHaveBeenCalledWith(POLICY_ID);
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it.each(OUT_OF_FORCE)('manage_configuration_policy %s passes when nothing "on" takes over', async (_label, args) => {
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
    expect((await manage(tools(), args)).success).toBe(true);
    expect(policyWithdrawalExposesPatchBitLockerMock).toHaveBeenCalledWith(POLICY_ID);
  });

  it('a policy that is not active is not judged (it applies nowhere)', async () => {
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'archived' } as any);
    policyWithdrawalExposesPatchBitLockerMock.mockResolvedValue(true);
    expect((await manage(tools({ status: 'inactive' }), { action: 'update', status: 'archived' })).success).toBe(true);
    expect(policyWithdrawalExposesPatchBitLockerMock).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy delete is refused when it exposes an "on" policy next in line; otherwise it deletes', async () => {
    policyWithdrawalExposesPatchBitLockerMock.mockResolvedValueOnce(true);
    const refused = await manage(tools(), { action: 'delete' });
    expect(refused.code).toBe('patch_bitlocker_execute_required');
    expect(policyWithdrawalExposesPatchBitLockerMock).toHaveBeenCalledWith(POLICY_ID);
    expect(deleteConfigPolicyMock).not.toHaveBeenCalled();

    deleteConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Org policy' });
    expect((await manage(tools(), { action: 'delete' })).success).toBe(true);
    expect(deleteConfigPolicyMock).toHaveBeenCalledTimes(1);
  });

  it('manage_policy_feature_link remove of a patch link with no parent is refused when it exposes an "on" policy next in line', async () => {
    const remove = (map: Map<string, any>) =>
      map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth()).then(JSON.parse);

    patchLinkDeleteExposesPatchBitLockerMock.mockResolvedValueOnce(true);
    const refused = await remove(tools());
    expect(refused.code).toBe('patch_bitlocker_execute_required');
    expect(patchLinkDeleteExposesPatchBitLockerMock).toHaveBeenCalledWith(POLICY_ID);
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();

    vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'patch' } as any);
    expect((await remove(tools())).success).toBe(true);
  });

  it('removing a link that is not the patch link is not judged', async () => {
    vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-2', featureType: 'event_log' } as any);
    patchLinkDeleteExposesPatchBitLockerMock.mockResolvedValue(true);
    const map = tools({ featureLinks: [patchLink(OFF), { id: 'link-2', featureType: 'event_log', featurePolicyId: null, inlineSettings: {} }] });
    const out = await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-2' }, makeAuth(),
    ).then(JSON.parse);
    expect(out.success).toBe(true);
    expect(patchLinkDeleteExposesPatchBitLockerMock).not.toHaveBeenCalled();
  });
});

describe('AI tools cannot bring an enabled security agent into force', () => {
  const ENABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: true }] };
  const OPT_OUT = { version: 1, agents: [] };
  const agentsLink = (inlineSettings: unknown) => ({ id: 'link-1', featureType: 'security_agents', inlineSettings });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    policyEffectivelyArmsSecurityAgentsMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  it('apply_configuration_policy refuses a policy whose link in effect enables a vendor', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'EDR fleet' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    policyEffectivelyArmsSecurityAgentsMock.mockResolvedValueOnce(true);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    const out = JSON.parse(await map.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID,
    }, makeAuth()));
    expect(out.code).toBe('security_agents_execute_required');
    expect(policyEffectivelyArmsSecurityAgentsMock).toHaveBeenCalledWith(POLICY_ID);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy refuses to activate an inactive policy that enables a vendor', async () => {
    const map = tools({ status: 'inactive', featureLinks: [agentsLink(ENABLED)] });
    const call = (args: Record<string, unknown>) =>
      map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...args }, makeAuth()).then(JSON.parse);
    expect((await call({ action: 'activate' })).code).toBe('security_agents_execute_required');
    expect((await call({ action: 'update', status: 'active' })).code).toBe('security_agents_execute_required');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();

    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
    expect((await call({ action: 'deactivate' })).success).toBe(true);
  });

  it('activation is refused for an enabled link inherited from the parent, and for an unresolvable parent', async () => {
    for (const policy of [
      { status: 'inactive', parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [agentsLink(ENABLED)] } },
      { status: 'archived', parentPolicyId: 'parent', parentPolicy: null },
    ]) {
      const map = tools(policy);
      const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
      // An unresolvable parent fails closed on the first arming check it meets.
      expect(out.code).toMatch(/^(security_agents|oem_updates)_execute_required$/);
    }
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy refuses to activate an inactive policy that has HP warranty collection on', async () => {
    const { HP_CMSL_EULA_ID } = await import('@breeze/shared/validators');
    const collecting = {
      id: 'warranty-link', featureType: 'warranty',
      inlineSettings: { hpCmsl: { enabled: true, consent: { acceptedByUserId: 'user-1', acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID } } },
    };
    const map = tools({ status: 'inactive', featureLinks: [collecting] });
    const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
    expect(out.error).toMatch(/HP warranty collection/);
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('removing an opt-out override under a parent that enables a vendor is refused', async () => {
    const map = tools({
      parentPolicyId: 'parent',
      parentPolicy: { id: 'parent', featureLinks: [agentsLink(ENABLED)] },
      featureLinks: [agentsLink(OPT_OUT)],
    });
    const out = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth(),
    ));
    expect(out.code).toBe('security_agents_execute_required');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();
  });

  it('removing a warranty override under a parent that collects HP warranty data is refused', async () => {
    const { HP_CMSL_EULA_ID } = await import('@breeze/shared/validators');
    const collecting = {
      id: 'parent-warranty', featureType: 'warranty',
      inlineSettings: { hpCmsl: { enabled: true, consent: { acceptedByUserId: 'user-1', acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID } } },
    };
    const map = tools({
      parentPolicyId: 'parent',
      parentPolicy: { id: 'parent', featureLinks: [collecting] },
      featureLinks: [{ id: 'link-1', featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }],
    });
    const out = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth(),
    ));
    expect(out.error).toMatch(/HP warranty collection/);
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();
  });

  it('every refusal here tells the assistant the change must be made in the web app', async () => {
    const { HP_CMSL_EULA_ID } = await import('@breeze/shared/validators');
    const collecting = {
      id: 'parent-warranty', featureType: 'warranty',
      inlineSettings: { hpCmsl: { enabled: true, consent: { acceptedByUserId: 'user-1', acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID } } },
    };
    const outs: Array<{ error: string }> = [];
    let map = tools({ status: 'inactive', featureLinks: [agentsLink(ENABLED)] });
    outs.push(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth())));
    map = tools({ status: 'inactive', featureLinks: [{ ...collecting, id: 'own-warranty' }] });
    outs.push(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth())));
    map = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [agentsLink(ENABLED)] }, featureLinks: [agentsLink(OPT_OUT)] });
    outs.push(JSON.parse(await map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth())));
    map = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [collecting] }, featureLinks: [{ id: 'link-1', featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } }] });
    outs.push(JSON.parse(await map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth())));
    for (const out of outs) expect(out.error).toMatch(/in the Breeze web app/);
  });

  it('removing a link with no enabled parent is allowed', async () => {
    const map = tools({ featureLinks: [agentsLink(ENABLED)] });
    vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'security_agents' } as any);
    const out = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth(),
    ));
    expect(out.success).toBe(true);
  });
});

// #11432: a partner-wide Wisp chat filed a create with no orgId, a person
// approved it with step-up, and only then did the handler refuse it as
// ambiguous. The tool now says, before any card is filed, which owner the call
// must name, and the handler keeps the same refusal as its backstop.
describe('manage_configuration_policy create owner, checked before filing (#11432)', () => {
  const ORG_2 = '55555555-5555-4555-8555-555555555555';
  const bothOrgs = [ORG_ID, ORG_2];
  function partnerWideAuth(patch: Record<string, unknown> = {}) {
    return {
      ...makePartnerAuth(),
      partnerOrgAccess: 'all',
      accessibleOrgIds: bothOrgs,
      canAccessOrg: (orgId: string) => bothOrgs.includes(orgId),
      ...patch,
    } as any;
  }
  function policyTool() {
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    return tools.get('manage_configuration_policy')!;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    enable2faState.value = true;
    canManagePartnerWidePoliciesMock.mockReturnValue(true);
  });

  it('refuses a create with no orgId from a caller that reaches several orgs, naming both owners', () => {
    expect(policyTool().validateBeforeFiling({ action: 'create', name: 'Baseline Monitoring' }, partnerWideAuth()))
      .toEqual({ ok: false, error: WRITE_OWNER_AMBIGUOUS_ERROR });
  });

  it('the handler answers the same refusal and writes nothing', async () => {
    const output = await policyTool().handler({ action: 'create', name: 'Baseline Monitoring' }, partnerWideAuth());
    expect(JSON.parse(output)).toEqual({ error: WRITE_OWNER_AMBIGUOUS_ERROR });
    expect(db.select).not.toHaveBeenCalled();
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('passes every create the handler would accept', () => {
    const tool = policyTool();
    expect(tool.validateBeforeFiling({ action: 'create', name: 'x', orgId: ORG_2 }, partnerWideAuth())).toEqual({ ok: true });
    expect(tool.validateBeforeFiling({ action: 'create', name: 'x' }, makePartnerAuth())).toEqual({ ok: true });
    expect(tool.validateBeforeFiling({ action: 'create', name: 'x' }, partnerWideAuth({ aiWriteDefaultOrgId: ORG_2 }))).toEqual({ ok: true });
    expect(tool.validateBeforeFiling({ action: 'create', name: 'x', ownerScope: 'partner' }, partnerWideAuth())).toEqual({ ok: true });
  });

  it('refuses an orgId the caller cannot reach (the partner id is not an organization)', () => {
    expect(policyTool().validateBeforeFiling({ action: 'create', name: 'x', orgId: PARTNER_ID }, partnerWideAuth()))
      .toEqual({ ok: false, error: 'Access denied to this organization' });
  });

  it('refuses a partner-owned create without full partner org access, in the handler\'s own words', async () => {
    canManagePartnerWidePoliciesMock.mockReturnValue(false);
    const tool = policyTool();
    const input = { action: 'create', name: 'x', ownerScope: 'partner' };
    const verdict = tool.validateBeforeFiling(input, partnerWideAuth());
    expect(verdict).toEqual({ ok: false, error: expect.stringContaining('full partner org access') });
    expect(JSON.parse(await tool.handler(input, partnerWideAuth())).error).toBe(verdict.error);
  });

  it('refuses a partner-owned create from a caller with no partner', () => {
    expect(policyTool().validateBeforeFiling({ action: 'create', name: 'x', ownerScope: 'partner' }, makeAuth()))
      .toEqual({ ok: false, error: 'Partner-wide policies require partner scope' });
  });

  it('refuses a site-restricted caller before filing, as the handler does first', async () => {
    // A site ceiling is an org-scope principal's (siteCeilingAccess.ts hasSiteCeiling).
    const restricted = { ...makeAuth(), allowedSiteIds: [] } as any;
    const input = { action: 'create', name: 'x' };
    const verdict = policyTool().validateBeforeFiling(input, restricted);
    expect(verdict).toEqual({ ok: false, error: expect.stringContaining('Site-restricted users') });
    expect(JSON.parse(await policyTool().handler(input, restricted)).error).toBe(verdict.error);
  });

  it('judges only create: every other action is left to its handler', () => {
    const tool = policyTool();
    for (const action of ['update', 'activate', 'deactivate', 'delete']) {
      expect(tool.validateBeforeFiling({ action, policyId: POLICY_ID }, partnerWideAuth())).toEqual({ ok: true });
    }
  });

  it('describes orgId and ownerScope for the model, naming the partner-wide case', () => {
    const properties = policyTool().definition.input_schema.properties;
    expect(properties.ownerScope.description).toMatch(/partner-wide/i);
    expect(properties.orgId.description).toMatch(/never the partner id/i);
  });
});

// #12594: the AI tools run the same Helper branding write checks as the web API
// (checkAddLevel on assignment, brandingWriteError on helper feature-link writes).
describe('Helper branding write checks (#12594)', () => {
  const ASSIGNMENT_REFUSAL =
    'Helper branding is partner- and organization-scoped; this policy cannot take a site, device group or device assignment';
  const LINK_REFUSAL =
    'Helper branding is partner- and organization-scoped; remove site, device group and device assignments first';
  const BRANDED_HELPER = { featureType: 'helper', inlineSettings: { enabled: true, branding: { displayName: 'Acme IT' } } };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    vi.mocked(listFeatureLinks).mockReset().mockResolvedValue([]);
    vi.mocked(listAssignments).mockReset().mockResolvedValue([]);
    assignPolicyMock.mockReset();
    enable2faState.value = true;
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    validateAssignmentTargetMock.mockReset().mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockReset().mockResolvedValue({ valid: true });
    policyEffectivelyEnablesHpCmslCollectionMock.mockReset().mockResolvedValue(false);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
  });

  function tools() {
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  describe('apply_configuration_policy', () => {
    async function apply(level: string, ownLinks: unknown[]) {
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Branded' }]);
      vi.mocked(listFeatureLinks).mockResolvedValue(ownLinks as any);
      assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
      const targetId = level === 'organization' ? ORG_ID : DEVICE_ID;
      return JSON.parse(await tools().get('apply_configuration_policy')!.handler(
        { configPolicyId: POLICY_ID, level, targetId },
        makeAuth(),
      ));
    }

    it.each(['site', 'device_group', 'device'])('refuses a %s assignment on a policy whose own helper link carries branding', async (level) => {
      const out = await apply(level, [BRANDED_HELPER]);
      expect(out).toEqual({ error: ASSIGNMENT_REFUSAL });
      expect(assignPolicyMock).not.toHaveBeenCalled();
      expect(listFeatureLinks).toHaveBeenCalledWith(POLICY_ID);
    });

    it('allows an organization assignment on a branded policy', async () => {
      const out = await apply('organization', [BRANDED_HELPER]);
      expect(out.success).toBe(true);
      expect(assignPolicyMock).toHaveBeenCalledTimes(1);
    });

    it('allows a device assignment on a policy whose helper link has no branding', async () => {
      const out = await apply('device', [
        { featureType: 'helper', inlineSettings: { enabled: true, branding: {} } },
        { featureType: 'patch', inlineSettings: { branding: { displayName: 'not a helper link' } } },
      ]);
      expect(out.success).toBe(true);
      expect(assignPolicyMock).toHaveBeenCalledTimes(1);
    });

    it('checks only the policy own links: branding inherited from the parent does not refuse a device assignment', async () => {
      const PARENT_ID = '55555555-5555-5555-5555-555555555555';
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, parentPolicyId: PARENT_ID, name: 'Child' }]);
      vi.mocked(listFeatureLinks).mockImplementation((async (id: string) => (id === PARENT_ID ? [BRANDED_HELPER] : [])) as any);
      assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });

      const out = JSON.parse(await tools().get('apply_configuration_policy')!.handler(
        { configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID },
        makeAuth(),
      ));

      expect(out.success).toBe(true);
      expect(listFeatureLinks).toHaveBeenCalledWith(POLICY_ID);
      expect(listFeatureLinks).not.toHaveBeenCalledWith(PARENT_ID);
      expect(assignPolicyMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('manage_policy_feature_link', () => {
    function toolWithPolicy(assignmentLevels: string[]) {
      vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', featureLinks: [] } as any);
      vi.mocked(listAssignments).mockResolvedValue(assignmentLevels.map((level, i) => ({ id: `a-${i}`, level })) as any);
      vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'helper' } as any);
      vi.mocked(updateFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'helper' } as any);
      return tools().get('manage_policy_feature_link')!;
    }

    async function write(action: 'add' | 'update', inlineSettings: unknown, assignmentLevels: string[] = []) {
      const tool = toolWithPolicy(assignmentLevels);
      if (action === 'update') mockSelectRows([{ featureType: 'helper', inlineSettings: { enabled: true } }]);
      const args = action === 'add'
        ? { action, configPolicyId: POLICY_ID, featureType: 'helper', inlineSettings }
        : { action, configPolicyId: POLICY_ID, featureLinkId: 'link-1', inlineSettings };
      return JSON.parse(await tool.handler(args, makeAuth()));
    }

    const writer = (action: 'add' | 'update') => (action === 'add' ? addFeatureLink : updateFeatureLink);

    describe.each(['add', 'update'] as const)('%s', (action) => {
      it('refuses invalid branding values with the validation details', async () => {
        const out = await write(action, { enabled: true, branding: { displayName: '', tagline: 'x' } });
        expect(out).toEqual({ error: 'Invalid Helper branding', details: ['empty:displayName', 'unknown:tagline'] });
        expect(writer(action)).not.toHaveBeenCalled();
      });

      it('refuses branding that is not an object', async () => {
        const out = await write(action, { enabled: true, branding: 'Acme IT' });
        expect(out).toEqual({ error: 'Invalid Helper branding', details: ['not-an-object'] });
        expect(writer(action)).not.toHaveBeenCalled();
      });

      it.each(['site', 'device_group', 'device'])('refuses valid branding on a policy with a %s assignment', async (level) => {
        const out = await write(action, BRANDED_HELPER.inlineSettings, ['organization', level]);
        expect(out).toEqual({ error: LINK_REFUSAL });
        expect(listAssignments).toHaveBeenCalledWith(POLICY_ID);
        expect(writer(action)).not.toHaveBeenCalled();
      });

      it('allows valid branding on a policy with only partner and organization assignments', async () => {
        const out = await write(action, BRANDED_HELPER.inlineSettings, ['partner', 'organization']);
        expect(out.success).toBe(true);
        expect(writer(action)).toHaveBeenCalledTimes(1);
      });

      it.each([null, {}])('allows clearing branding (%j) on a policy with a device assignment', async (branding) => {
        const out = await write(action, { enabled: true, branding }, ['device']);
        expect(out.success).toBe(true);
        expect(writer(action)).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('AI tools judge the person behind the session before bringing executable rules into force', () => {
  const SW_ARMED = '77777777-7777-7777-7777-777777777777';
  const SW_PLAIN = '88888888-8888-8888-8888-888888888888';
  const swLink = (id: string, featurePolicyId: string | null) => ({ id, featureType: 'software_policy', featurePolicyId, inlineSettings: null });
  const EXECUTE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }] };
  const PAM = { permissions: [...EXECUTE_ONLY.permissions, { resource: 'pam', action: 'manage_policy' }] };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    policyEffectivelyArmsSecurityAgentsMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
    execRules.inForce.mockReset().mockImplementation(async (id: string) => id === SW_ARMED);
    execRules.policyLinks.mockReset().mockResolvedValue(false);
    execRules.perms.value = EXECUTE_ONLY;
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  it('apply_configuration_policy refuses a caller without pam.manage_policy', async () => {
    mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Allowlist fleet' }]);
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    execRules.policyLinks.mockResolvedValue(true);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    const run = () => map.get('apply_configuration_policy')!.handler({
      configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID,
    }, makeAuth()).then(JSON.parse);
    expect((await run()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(execRules.policyLinks).toHaveBeenCalledWith(POLICY_ID);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy refuses to activate a policy linking executable rules in force without pam.manage_policy', async () => {
    const map = tools({ status: 'inactive', featureLinks: [swLink('l', SW_ARMED)] });
    const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
    expect(out.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
    expect(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth())).success).toBe(true);
  });

  it('an MFA-less session or an automation run is refused even with pam.manage_policy', async () => {
    execRules.perms.value = PAM;
    const map = tools({ status: 'inactive', featureLinks: [swLink('l', SW_ARMED)] });
    const noMfa = { ...makeAuth(), token: { mfa: false } };
    expect(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, noMfa)).code).toBe('MFA_REQUIRED');
    const agentRun = { ...makeAuth(), principal: { kind: 'ai_agent', agentId: 'a', runId: 'r' } };
    expect(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, agentRun)).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('manage_policy_feature_link: linking or repointing at such a policy, or removing an override that restores one, is refused', async () => {
    let map = tools();
    const add = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'add', featureType: 'software_policy', featurePolicyId: SW_ARMED }, makeAuth(),
    ));
    expect(add.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();

    map = tools({ featureLinks: [swLink('link-1', SW_PLAIN)] });
    mockSelectRows([{ featureType: 'software_policy', inlineSettings: null }]);
    const update = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'update', featureLinkId: 'link-1', featurePolicyId: SW_ARMED }, makeAuth(),
    ));
    expect(update.code).toBe('PAM_MANAGE_POLICY_REQUIRED');

    map = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [swLink('p', SW_ARMED)] }, featureLinks: [swLink('link-1', SW_PLAIN)] });
    const remove = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, makeAuth(),
    ));
    expect(remove.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();
  });

  it('linking a policy whose rules are not in force needs nothing more', async () => {
    const map = tools();
    vi.mocked(addFeatureLink).mockResolvedValue({ id: "link-1", featureType: "software_policy", featurePolicyId: SW_PLAIN } as any);
    const out = JSON.parse(await map.get('manage_policy_feature_link')!.handler(
      { configPolicyId: POLICY_ID, action: 'add', featureType: 'software_policy', featurePolicyId: SW_PLAIN }, makeAuth(),
    ));
    expect(out.success).toBe(true);
  });
});

describe('AI tools judge the person behind the session before bringing automatic uninstalls into force', () => {
  const SW_ARMED = '77777777-7777-7777-7777-777777777777';
  const SW_PLAIN = '88888888-8888-8888-8888-888888888888';
  const swLink = (id: string, featurePolicyId: string | null) => ({ id, featureType: 'software_policy', featurePolicyId, inlineSettings: null });
  const WRITE = { permissions: [{ resource: 'devices', action: 'write' }] };
  const EXECUTE = { permissions: [...WRITE.permissions, { resource: 'devices', action: 'execute' }] };
  const agentRun = () => ({ ...makeAuth(), principal: { kind: 'ai_agent', agentId: 'a', runId: 'r' } });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    policyEffectivelyArmsSecurityAgentsMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
    execRules.inForce.mockReset().mockResolvedValue(false);
    execRules.policyLinks.mockReset().mockResolvedValue(false);
    execRules.perms.value = WRITE;
    changes.inForce.mockReset().mockImplementation(async (id: string) => (id === SW_ARMED ? 'uninstall' : null));
    changes.policyLinks.mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    changes.inForce.mockReset().mockResolvedValue(null);
    changes.policyLinks.mockReset().mockResolvedValue(null);
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  it('apply_configuration_policy needs devices.execute and MFA, and refuses an agent run', async () => {
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    changes.policyLinks.mockResolvedValue('uninstall');
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    const run = (auth: any) => {
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Allowlist fleet' }]);
      return map.get('apply_configuration_policy')!.handler({ configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID }, auth).then(JSON.parse);
    };
    expect((await run(makeAuth())).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    execRules.perms.value = EXECUTE;
    expect((await run({ ...makeAuth(), token: { mfa: false } })).code).toBe('MFA_REQUIRED');
    expect((await run(agentRun())).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(assignPolicyMock).not.toHaveBeenCalled();
    expect(changes.policyLinks).toHaveBeenCalledWith(POLICY_ID);
  });

  it('a list that installs software by itself is refused with the text and code for installs', async () => {
    changes.inForce.mockReset().mockImplementation(async (id: string) => (id === SW_ARMED ? 'install' : null));
    const activate = async (auth: any = makeAuth()) => JSON.parse(await tools({ status: 'inactive', featureLinks: [swLink('l', SW_ARMED)] })
      .get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, auth));
    for (const auth of [makeAuth(), agentRun()]) {
      expect(await activate(auth)).toMatchObject({ code: 'DEVICES_EXECUTE_REQUIRED', error: expect.stringContaining('installs software automatically') });
    }
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it('manage_configuration_policy: activating such a policy needs it', async () => {
    const map = tools({ status: 'inactive', featureLinks: [swLink('l', SW_ARMED)] });
    const activate = async (auth: any = makeAuth()) => JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, auth));
    expect((await activate()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    execRules.perms.value = EXECUTE;
    expect((await activate({ ...makeAuth(), token: { mfa: false } })).code).toBe('MFA_REQUIRED');
    expect((await activate(agentRun())).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
    expect((await activate()).success).toBe(true);
  });

  it('manage_policy_feature_link: adding, repointing at, or restoring such a link needs it', async () => {
    const run = async (map: Map<string, any>, input: Record<string, unknown>) => JSON.parse(
      await map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, ...input }, makeAuth()),
    );
    const add = { action: 'add', featureType: 'software_policy', featurePolicyId: SW_ARMED };
    expect((await run(tools(), add)).code).toBe('ARM_REMOVE_EXECUTE_DENIED');

    mockSelectRows([{ featureType: 'software_policy', inlineSettings: null }]);
    expect((await run(tools({ featureLinks: [swLink('link-1', SW_PLAIN)] }), {
      action: 'update', featureLinkId: 'link-1', featurePolicyId: SW_ARMED,
    })).code).toBe('ARM_REMOVE_EXECUTE_DENIED');

    expect((await run(tools({
      parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [swLink('p', SW_ARMED)] }, featureLinks: [swLink('link-1', SW_PLAIN)],
    }), { action: 'remove', featureLinkId: 'link-1' })).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();

    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'software_policy' } as any);
    expect((await run(tools(), { ...add, featurePolicyId: SW_PLAIN })).success).toBe(true);
    execRules.perms.value = EXECUTE;
    expect((await run(tools(), add)).success).toBe(true);
  });

  it('manage_policy_feature_link: keeping a reference is judged again against the link as the write locks it', async () => {
    const saved = { id: 'link-1', featureType: 'software_policy', configPolicyId: POLICY_ID, featurePolicyId: SW_ARMED, inlineSettings: null };
    // The write reads the link under its row lock, then changes it.
    let locked: string = SW_ARMED;
    const wrote = vi.fn();
    vi.mocked(updateFeatureLink).mockImplementation((async (...args: any[]) => {
      args[5]?.onLockedPrevious?.({ ...saved, featurePolicyId: locked });
      wrote();
      return saved;
    }) as any);
    const keep = async (auth: any = makeAuth()) => {
      mockSelectRows([{ featureType: 'software_policy', featurePolicyId: SW_ARMED, inlineSettings: null }]);
      return JSON.parse(await tools({ featureLinks: [swLink('link-1', SW_ARMED)] }).get('manage_policy_feature_link')!.handler(
        { action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', featurePolicyId: SW_ARMED }, auth,
      ));
    };
    // It still names the list: nothing new comes into force.
    expect((await keep()).success).toBe(true);
    expect(wrote).toHaveBeenCalledTimes(1);

    locked = SW_PLAIN;
    expect((await keep()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect((await keep(agentRun())).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    execRules.inForce.mockResolvedValue(true);
    expect((await keep()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    execRules.inForce.mockResolvedValue(false);
    execRules.perms.value = EXECUTE;
    expect((await keep({ ...makeAuth(), token: { mfa: false } })).code).toBe('MFA_REQUIRED');
    expect(wrote).toHaveBeenCalledTimes(1);
    expect((await keep()).success).toBe(true);
  });
});

const { codeAuthorityForToolCaller: realCodeAuthorityForToolCaller } =
  await vi.importActual<typeof import('./configPolicyCodeAuthoring')>('./configPolicyCodeAuthoring');

describe('AI tools judge the person behind the session before writing or bringing a pam link into force', () => {
  const WRITE = { permissions: [{ resource: 'devices', action: 'write' }] };
  const PAM = { permissions: [...WRITE.permissions, { resource: 'pam', action: 'manage_policy' }] };
  const pamLink = (id: string, uacInterceptionEnabled: boolean) => ({ id, featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled } });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(addFeatureLink).mockReset();
    vi.mocked(updateFeatureLink).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    policyEffectivelyArmsSecurityAgentsMock.mockReset().mockResolvedValue(false);
    policyEffectivelyCarriesPamLinkMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
    execRules.inForce.mockReset().mockResolvedValue(false);
    execRules.policyLinks.mockReset().mockResolvedValue(false);
    execRules.perms.value = WRITE;
    // The real tool-caller authority: the person's live permissions and MFA.
    codeAuthorityForToolCallerMock.mockImplementation(realCodeAuthorityForToolCaller as any);
  });

  afterEach(() => {
    codeAuthorityForToolCallerMock.mockImplementation(async () => ({ scriptsExecute: false, canAccessOrg: () => true }));
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'active',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }
  const link = (map: Map<string, any>, input: Record<string, unknown>, auth = makeAuth()) =>
    map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, ...input }, auth).then(JSON.parse);

  it('add: refused without pam.manage_policy; with it the link is written with the caller authority', async () => {
    const map = tools();
    const refused = await link(map, { action: 'add', featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
    expect(refused.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    vi.mocked(addFeatureLink).mockResolvedValue(pamLink('link-1', true) as any);
    const ok = await link(map, { action: 'add', featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
    expect(ok.success).toBe(true);
    expect(vi.mocked(addFeatureLink).mock.calls[0]![6]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
  });

  it('update: refused without pam.manage_policy; with it the change is written', async () => {
    const map = tools({ featureLinks: [pamLink('link-1', true)] });
    mockSelectRows([{ featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } }]);
    const refused = await link(map, { action: 'update', featureLinkId: 'link-1', featureType: 'pam', inlineSettings: { uacInterceptionEnabled: false } });
    expect(refused.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(updateFeatureLink)).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    mockSelectRows([{ featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } }]);
    vi.mocked(updateFeatureLink).mockResolvedValue(pamLink('link-1', false) as any);
    const ok = await link(map, { action: 'update', featureLinkId: 'link-1', featureType: 'pam', inlineSettings: { uacInterceptionEnabled: false } });
    expect(ok.success).toBe(true);
    expect(vi.mocked(updateFeatureLink).mock.calls[0]![5]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
  });

  it('remove: refused without pam.manage_policy; with it the link is removed', async () => {
    const map = tools({ featureLinks: [pamLink('link-1', true)] });
    const refused = await link(map, { action: 'remove', featureLinkId: 'link-1' });
    expect(refused.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'pam' } as any);
    expect((await link(map, { action: 'remove', featureLinkId: 'link-1' })).success).toBe(true);
    expect(vi.mocked(removeFeatureLink).mock.calls[0]![2]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
  });

  it('an MFA-less session or an automation run is refused even with pam.manage_policy', async () => {
    execRules.perms.value = PAM;
    const map = tools();
    const noMfa = { ...makeAuth(), token: { mfa: false } };
    expect((await link(map, { action: 'add', featureType: 'pam', inlineSettings: {} }, noMfa)).code).toBe('MFA_REQUIRED');
    const agentRun = { ...makeAuth(), principal: { kind: 'ai_agent', agentId: 'a', runId: 'r' } };
    expect((await link(map, { action: 'add', featureType: 'pam', inlineSettings: {} }, agentRun)).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(addFeatureLink)).not.toHaveBeenCalled();
  });

  it('the same caller may still add another feature type', async () => {
    const map = tools();
    vi.mocked(addFeatureLink).mockResolvedValue({ id: 'link-2', featureType: 'device_lifecycle' } as any);
    expect((await link(map, { action: 'add', featureType: 'device_lifecycle', inlineSettings: {} })).success).toBe(true);
  });

  it('apply_configuration_policy refuses a policy carrying a pam link without pam.manage_policy; with it the assignment is written', async () => {
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    policyEffectivelyCarriesPamLinkMock.mockResolvedValue(true);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    const run = () => {
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'PAM fleet' }]);
      return map.get('apply_configuration_policy')!.handler({ configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID }, makeAuth()).then(JSON.parse);
    };
    expect((await run()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(policyEffectivelyCarriesPamLinkMock).toHaveBeenCalledWith(POLICY_ID);
    expect(assignPolicyMock).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    expect((await run()).error).toBeUndefined();
    expect(assignPolicyMock).toHaveBeenCalledTimes(1);
  });

  it('manage_configuration_policy refuses to activate a policy carrying a pam link (own or inherited) without pam.manage_policy', async () => {
    let map = tools({ status: 'inactive', featureLinks: [pamLink('l', true)] });
    const out = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth()));
    expect(out.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    map = tools({ status: 'inactive', parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [pamLink('p', false)] } });
    const inherited = JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'update', policyId: POLICY_ID, status: 'active' }, makeAuth()));
    expect(inherited.code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
    expect(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth())).success).toBe(true);
  });

  // Taking a policy with a pam link out of force: the next policy's link, or
  // the organization's fallback, then decides capture on its devices.
  const removeAssignment = (map: Map<string, any>) => {
    mockSelectRows([{ id: 'assignment-1', configPolicyId: POLICY_ID, policyName: 'PAM fleet', policyOrgId: ORG_ID, level: 'site', targetId: DEVICE_ID }]);
    return map.get('remove_configuration_policy_assignment')!.handler({ assignmentId: 'assignment-1' }, makeAuth()).then(JSON.parse);
  };
  const manage = (map: Map<string, any>, input: Record<string, unknown>, auth = makeAuth()) =>
    map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...input }, auth).then(JSON.parse);
  const OUT_OF_FORCE: Array<[string, Record<string, unknown>]> = [
    ['deactivate', { action: 'deactivate' }],
    ['update to inactive', { action: 'update', status: 'inactive' }],
    ['update to archived', { action: 'update', status: 'archived' }],
  ];

  it('remove_configuration_policy_assignment refuses an assignment of a policy carrying a pam link without pam.manage_policy; with it the assignment is removed with the caller\'s authority', async () => {
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    unassignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    policyEffectivelyCarriesPamLinkMock.mockResolvedValue(true);
    const map = tools();
    expect((await removeAssignment(map)).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(policyEffectivelyCarriesPamLinkMock).toHaveBeenCalledWith(POLICY_ID);
    expect(unassignPolicyMock).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    expect((await removeAssignment(map)).success).toBe(true);
    expect(unassignPolicyMock.mock.calls[0]![2]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true, mfaSatisfied: true }) });
  });

  it('remove_configuration_policy_assignment of a policy with no pam link is unaffected for a caller without pam.manage_policy', async () => {
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    unassignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
    expect((await removeAssignment(tools())).success).toBe(true);
  });

  it.each(OUT_OF_FORCE)('manage_configuration_policy %s refuses an active policy carrying a pam link (own or inherited) without pam.manage_policy, or without MFA', async (_label, input) => {
    let map = tools({ featureLinks: [pamLink('l', false)] });
    expect((await manage(map, input)).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    map = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [pamLink('p', false)] } });
    expect((await manage(map, input)).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    execRules.perms.value = PAM;
    expect((await manage(map, input, { ...makeAuth(), token: { mfa: false } })).code).toBe('MFA_REQUIRED');
    expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
  });

  it.each(OUT_OF_FORCE)('manage_configuration_policy %s goes through with pam.manage_policy and passes the caller\'s authority', async (_label, input) => {
    execRules.perms.value = PAM;
    const map = tools({ featureLinks: [pamLink('l', false)] });
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
    expect((await manage(map, input)).success).toBe(true);
    expect(vi.mocked(updateConfigPolicy).mock.calls[0]![4]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true }) });
  });

  it.each(OUT_OF_FORCE)('manage_configuration_policy %s of a policy with no pam link is unaffected', async (_label, input) => {
    const map = tools({ featureLinks: [] });
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
    expect((await manage(map, input)).success).toBe(true);
  });

  it('manage_configuration_policy delete refuses a policy carrying a pam link without pam.manage_policy; with it the policy is deleted with the caller\'s authority', async () => {
    deleteConfigPolicyMock.mockReset().mockResolvedValue({ id: POLICY_ID, name: 'Org policy' });
    const map = tools({ featureLinks: [pamLink('l', true)] });
    expect((await manage(map, { action: 'delete' })).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(deleteConfigPolicyMock).not.toHaveBeenCalled();

    execRules.perms.value = PAM;
    expect((await manage(map, { action: 'delete' })).success).toBe(true);
    expect(deleteConfigPolicyMock.mock.calls[0]![2]).toMatchObject({ codeAuthority: expect.objectContaining({ pamManagePolicy: true }) });
  });

  it('manage_configuration_policy delete of a policy with no pam link is unaffected', async () => {
    deleteConfigPolicyMock.mockReset().mockResolvedValue({ id: POLICY_ID, name: 'Org policy' });
    expect((await manage(tools({ featureLinks: [] }), { action: 'delete' })).success).toBe(true);
  });

  it('a refusal the service raises itself comes back as the same body', async () => {
    const { PamLinkWriteError } = await import('./configPolicyPamLink');
    execRules.perms.value = PAM;
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    const map = tools({ featureLinks: [pamLink('l', false)] });
    unassignPolicyMock.mockRejectedValueOnce(new PamLinkWriteError());
    expect((await removeAssignment(map)).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    vi.mocked(updateConfigPolicy).mockRejectedValueOnce(new PamLinkWriteError());
    expect((await manage(map, { action: 'deactivate' })).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    deleteConfigPolicyMock.mockReset().mockRejectedValueOnce(new PamLinkWriteError());
    expect((await manage(map, { action: 'delete' })).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
  });

  it('a code handoff refusal the service raises comes back as the same body', async () => {
    // Removing an assignment or deleting the policy hands its devices to the
    // next policy in line; the service refuses when that policy runs code the
    // caller may not author (configPolicyCodeAuthoring.ts).
    const { ConfigPolicyCodeAuthoringError } = await import('./configPolicyCodeAuthoring');
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    const map = tools({ featureLinks: [] });
    unassignPolicyMock.mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
    expect((await removeAssignment(map)).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
    deleteConfigPolicyMock.mockReset().mockRejectedValueOnce(new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED'));
    expect((await manage(map, { action: 'delete' })).code).toBe('SCRIPTS_EXECUTE_REQUIRED');
  });

  it('activating a policy with no pam link is unaffected for a caller without pam.manage_policy', async () => {
    const map = tools({ status: 'inactive', featureLinks: [] });
    vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
    expect(JSON.parse(await map.get('manage_configuration_policy')!.handler({ action: 'activate', policyId: POLICY_ID }, makeAuth())).success).toBe(true);
  });
});

describe('manage_policy_feature_link update records old and new values like the REST route', () => {
  beforeEach(() => { auditToolWriteMock.mockClear(); });

  it('writes config_policy.feature_link.update with before and after, code values as keyed digests', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    mockSelectRows([{ featureType: 'helper', featurePolicyId: null, inlineSettings: { enabled: false, command: 'echo before', apiToken: 'stored-value' } }]);
    vi.mocked(updateFeatureLink).mockResolvedValue({
      id: 'link-1', featureType: 'helper', featurePolicyId: null,
      inlineSettings: { enabled: true, command: 'echo after', apiToken: 'stored-value' },
    } as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);

    const out = JSON.parse(await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1',
      inlineSettings: { enabled: true },
    }, makeAuth()));

    expect(out.success).toBe(true);
    const call = auditToolWriteMock.mock.calls.find(([, e]) => e.action === 'config_policy.feature_link.update');
    expect(call).toBeDefined();
    const [, event] = call!;
    expect(event).toMatchObject({ orgId: ORG_ID, resourceType: 'configuration_policy', resourceId: POLICY_ID, resourceName: 'Org policy' });
    expect(event.details).toMatchObject({
      linkId: 'link-1',
      featureType: 'helper',
      changedFields: ['inlineSettings'],
      before: { inlineSettings: { enabled: false, apiToken: '[REDACTED]' } },
      after: { inlineSettings: { enabled: true, apiToken: '[REDACTED]' } },
    });
    expect(event.details.before.inlineSettings.command).toEqual({ redacted: true, fingerprint: expect.stringMatching(/^fp1:/) });
    const text = JSON.stringify(event.details);
    for (const raw of ['echo before', 'echo after', 'stored-value']) expect(text).not.toContain(raw);
  });

  it('the old values are the link as the write locked it', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    mockSelectRows([{ featureType: 'helper', featurePolicyId: null, inlineSettings: { enabled: false } }]);
    vi.mocked(updateFeatureLink).mockImplementation((async (...args: any[]) => {
      args[5]?.onLockedPrevious?.({ id: 'link-1', featureType: 'helper', featurePolicyId: null, inlineSettings: { enabled: null } });
      return { id: 'link-1', featureType: 'helper', featurePolicyId: null, inlineSettings: { enabled: true } };
    }) as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', inlineSettings: { enabled: true },
    }, makeAuth());
    const [, event] = auditToolWriteMock.mock.calls.find(([, e]) => e.action === 'config_policy.feature_link.update')!;
    expect(event.details).toMatchObject({ before: { inlineSettings: { enabled: null } }, after: { inlineSettings: { enabled: true } } });
  });

  it('a refused update writes no audit row', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue({ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy' } as any);
    mockSelectRows([{ featureType: 'helper', featurePolicyId: null, inlineSettings: {} }]);
    vi.mocked(updateFeatureLink).mockResolvedValue(null as any);
    const tools = new Map<string, any>();
    registerConfigPolicyTools(tools);
    await tools.get('manage_policy_feature_link')!.handler({
      action: 'update', configPolicyId: POLICY_ID, featureLinkId: 'link-1', inlineSettings: { enabled: true },
    }, makeAuth());
    expect(auditToolWriteMock.mock.calls.filter(([, e]) => e.action === 'config_policy.feature_link.update')).toHaveLength(0);
  });
});

describe("the assistant's policy reads are display-safe for organization scope", () => {
  const MSP_POLICY = { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'MSP baseline' };
  const links = () => [{
    id: 'link-1', configPolicyId: POLICY_ID, featureType: 'automation', featurePolicyId: null,
    inlineSettings: { items: [{ actions: [{ type: 'execute_command', command: 'net user svc x /add', shell: 'cmd' }] }] },
  }];
  const tools = () => {
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  };

  it("get_configuration_policy withholds an MSP-managed policy's command text from organization scope", async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue(MSP_POLICY as never);
    vi.mocked(listFeatureLinks).mockResolvedValue(links() as never);
    vi.mocked(listAssignments).mockResolvedValue([] as never);
    const raw = await tools().get('get_configuration_policy')!.handler({ policyId: POLICY_ID }, makeAuth());
    expect(raw).not.toContain('net user svc x /add');
    expect(JSON.parse(raw).featureLinks[0].inlineSettings.items[0].actions[0]).toEqual({ type: 'execute_command', shell: 'cmd' });

    vi.mocked(listFeatureLinks).mockResolvedValue(links() as never);
    const partner = await tools().get('get_configuration_policy')!.handler({ policyId: POLICY_ID }, makePartnerAuth());
    expect(partner).toContain('net user svc x /add');
  });

  it('manage_policy_feature_link list withholds the same values from organization scope', async () => {
    vi.mocked(getConfigPolicy).mockResolvedValue(MSP_POLICY as never);
    vi.mocked(listFeatureLinks).mockResolvedValue(links() as never);
    const raw = await tools().get('manage_policy_feature_link')!.handler({ action: 'list', configPolicyId: POLICY_ID }, makeAuth());
    expect(raw).not.toContain('net user svc x /add');
    expect(JSON.parse(raw).featureLinks[0].inlineSettings.items[0].actions[0]).toEqual({ type: 'execute_command', shell: 'cmd' });

    vi.mocked(listFeatureLinks).mockResolvedValue(links() as never);
    const partner = await tools().get('manage_policy_feature_link')!.handler({ action: 'list', configPolicyId: POLICY_ID }, makePartnerAuth());
    expect(partner).toContain('net user svc x /add');
  });
});

// Strix finding (round 2) on #13626: the assistant's assignment, activation
// and link-remove writes are doors to a policy's stored device-acting
// automation, like their HTTP twins. Same grant as the assistant's link write:
// the calling user's devices:execute (read uncached) plus MFA; autonomous
// principals are refused.
describe('AI tools: widening the reach of a device-acting automation (#13622)', () => {
  const EXECUTE_HELD = userPermissionsState.value;
  const WRITE_ONLY = {
    permissions: [{ resource: 'devices', action: 'write' }],
    partnerId: null, orgId: null, roleId: 'role-1', scope: 'organization',
  };
  const item = (actions: unknown[], over: Record<string, unknown> = {}) => ({
    name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions, ...over,
  });
  const command = { type: 'execute_command', command: 'whoami', shell: 'powershell' };
  const notify = { type: 'send_notification', notificationChannelId: 'chan-1' };
  const autoLink = (items: unknown[], id = 'link-1') => ({ id, featureType: 'automation', inlineSettings: { items } });
  const RUNS = [item([command])];
  const NOTIFY = [item([notify])];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(getConfigPolicy).mockReset();
    vi.mocked(removeFeatureLink).mockReset();
    vi.mocked(updateConfigPolicy).mockReset();
    canManagePartnerWidePoliciesMock.mockReset().mockReturnValue(true);
    policyAccessConditionMock.mockReset().mockReturnValue(undefined);
    policyEffectivelyArmsOemUpdatesMock.mockReset().mockResolvedValue(false);
    policyEffectivelyRunsDeviceActingAutomationMock.mockReset().mockResolvedValue(false);
    enable2faState.value = true;
    userPermissionsState.value = WRITE_ONLY;
  });
  afterEach(() => {
    userPermissionsState.value = EXECUTE_HELD;
  });

  function tools(policy: Record<string, unknown> = {}) {
    vi.mocked(getConfigPolicy).mockResolvedValue({
      id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Org policy', status: 'inactive',
      parentPolicyId: null, parentPolicy: null, featureLinks: [], ...policy,
    } as any);
    const map = new Map<string, any>();
    registerConfigPolicyTools(map);
    return map;
  }

  describe('apply_configuration_policy', () => {
    const assign = async (auth = makeAuth()) => {
      mockSelectRows([{ id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Scripts' }]);
      validateAssignmentTargetMock.mockResolvedValue({ valid: true });
      authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
      assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
      const map = new Map<string, any>();
      registerConfigPolicyTools(map);
      return JSON.parse(await map.get('apply_configuration_policy')!.handler({
        configPolicyId: POLICY_ID, level: 'device', targetId: DEVICE_ID,
      }, auth));
    };

    it('refuses a policy that runs one (own or inherited, as the helper resolves it) without devices:execute', async () => {
      policyEffectivelyRunsDeviceActingAutomationMock.mockResolvedValue(true);
      const out = await assign();
      expect(out.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(policyEffectivelyRunsDeviceActingAutomationMock).toHaveBeenCalledWith(POLICY_ID);
      expect(assignPolicyMock).not.toHaveBeenCalled();
    });

    it('refuses execute without MFA, and an autonomous principal', async () => {
      policyEffectivelyRunsDeviceActingAutomationMock.mockResolvedValue(true);
      userPermissionsState.value = EXECUTE_HELD;
      expect((await assign({ ...makeAuth(), token: { mfa: false } })).code).toBe('MFA_REQUIRED');
      expect((await assign({ ...makeAuth(), principal: { kind: 'ai_agent' } })).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(assignPolicyMock).not.toHaveBeenCalled();
    });

    it('assigns for a user with devices:execute and MFA, reading permissions uncached', async () => {
      policyEffectivelyRunsDeviceActingAutomationMock.mockResolvedValue(true);
      userPermissionsState.value = EXECUTE_HELD;
      expect((await assign()).success).toBe(true);
      expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-1', expect.anything(), { bypassCache: true });
    });

    it('a policy that runs none needs only devices:write', async () => {
      expect((await assign()).success).toBe(true);
      expect(vi.mocked(getUserPermissions)).not.toHaveBeenCalled();
    });
  });

  describe('manage_configuration_policy activation', () => {
    const call = (map: Map<string, any>, args: Record<string, unknown>, auth = makeAuth()) =>
      map.get('manage_configuration_policy')!.handler({ policyId: POLICY_ID, ...args }, auth).then(JSON.parse);

    it('refuses activating, or updating to active, an inactive policy whose own automation runs a command', async () => {
      const map = tools({ featureLinks: [autoLink(RUNS)] });
      expect((await call(map, { action: 'activate' })).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect((await call(map, { action: 'update', status: 'active' })).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
    });

    it('an inherited one counts, and an unreadable parent fails closed', async () => {
      const inherited = tools({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [autoLink(RUNS)] } });
      expect((await call(inherited, { action: 'activate' })).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      // Every activation gate fails closed on an unreadable parent, and the
      // others run first, so one of them answers; the policy is never
      // activated. The automation gate's own fail-closed reading is covered in
      // automationExecuteGate.test.ts.
      const unreadable = tools({ parentPolicyId: 'parent', parentPolicy: null });
      expect((await call(unreadable, { action: 'activate' })).code).toMatch(/_EXECUTE_REQUIRED$/i);
      expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
    });

    it('activates for a user with devices:execute and MFA; without MFA it is refused', async () => {
      userPermissionsState.value = EXECUTE_HELD;
      const map = tools({ featureLinks: [autoLink(RUNS)] });
      expect((await call(map, { action: 'activate' }, { ...makeAuth(), token: { mfa: false } })).code).toBe('MFA_REQUIRED');
      expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
      vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'active' } as any);
      expect((await call(map, { action: 'activate' })).success).toBe(true);
    });

    it('an autonomous principal cannot activate one, whatever the user could do', async () => {
      userPermissionsState.value = EXECUTE_HELD;
      const map = tools({ featureLinks: [autoLink(RUNS)] });
      expect((await call(map, { action: 'activate' }, { ...makeAuth(), principal: { kind: 'ai_agent' } })).code)
        .toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(updateConfigPolicy)).not.toHaveBeenCalled();
    });

    it('deactivating, activating a notify-only or disabled one, or re-activating an active one is not gated', async () => {
      vi.mocked(updateConfigPolicy).mockResolvedValue({ id: POLICY_ID, name: 'Org policy', status: 'inactive' } as any);
      expect((await call(tools({ featureLinks: [autoLink(RUNS)] }), { action: 'deactivate' })).success).toBe(true);
      expect((await call(tools({ featureLinks: [autoLink(NOTIFY)] }), { action: 'activate' })).success).toBe(true);
      expect((await call(tools({ featureLinks: [autoLink([item([command], { enabled: false })])] }), { action: 'activate' })).success).toBe(true);
      expect((await call(tools({ status: 'active', featureLinks: [autoLink(RUNS)] }), { action: 'activate' })).success).toBe(true);
    });
  });

  describe('manage_policy_feature_link remove', () => {
    const remove = (map: Map<string, any>, auth = makeAuth()) =>
      map.get('manage_policy_feature_link')!.handler({ configPolicyId: POLICY_ID, action: 'remove', featureLinkId: 'link-1' }, auth).then(JSON.parse);
    const parent = (items: unknown[] | null) => ({
      parentPolicyId: 'parent',
      parentPolicy: items === null ? null : { id: 'parent', featureLinks: [autoLink(items, 'parent-link')] },
    });

    it('refuses removing an override that reverts to a parent automation that runs a command', async () => {
      const out = await remove(tools({ ...parent(RUNS), featureLinks: [autoLink(NOTIFY)] }));
      expect(out.code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();
      expect((await remove(tools({ ...parent(null), featureLinks: [autoLink(NOTIFY)] }))).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
    });

    it('removes it for a user with devices:execute and MFA, never for an autonomous principal', async () => {
      userPermissionsState.value = EXECUTE_HELD;
      const map = tools({ ...parent(RUNS), featureLinks: [autoLink(NOTIFY)] });
      expect((await remove(map, { ...makeAuth(), principal: { kind: 'ai_agent' } })).code).toBe('AUTOMATION_EXECUTE_REQUIRED');
      expect(vi.mocked(removeFeatureLink)).not.toHaveBeenCalled();
      vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'automation' } as any);
      expect((await remove(map)).success).toBe(true);
      // The third argument carries the caller's code authority (the shared write path's own check).
      expect(vi.mocked(removeFeatureLink)).toHaveBeenCalledWith('link-1', POLICY_ID, expect.anything());
    });

    it('a remove that reverts to the same automation, to a notify-only parent, or to nothing is not gated', async () => {
      vi.mocked(removeFeatureLink).mockResolvedValue({ id: 'link-1', featureType: 'automation' } as any);
      expect((await remove(tools({ ...parent(RUNS), featureLinks: [autoLink(RUNS)] }))).success).toBe(true);
      expect((await remove(tools({ ...parent(NOTIFY), featureLinks: [autoLink([])] }))).success).toBe(true);
      expect((await remove(tools({ featureLinks: [autoLink(RUNS)] }))).success).toBe(true);
    });
  });
});
