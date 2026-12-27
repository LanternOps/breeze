/**
 * #7947: `manage_software_policies` (the plural tool) carries the shared
 * software rule keys (`permittedOnly`, `literalName`) and refuses a mode-only
 * key under another mode, judged over the resulting mode and rules, as
 * routes/softwarePolicies.ts and `manage_software_policy` do. Without this the
 * tool's schema refused the key, so a rules replacement could not keep it,
 * and a switch to blocklist kept a permitted rule under the wrong mode.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { insertMock, updateMock, selectMock, recordPolicyAuditMock, writeAuditEventMock } = vi.hoisted(() => ({
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  selectMock: vi.fn(),
  recordPolicyAuditMock: vi.fn(async () => {}),
  writeAuditEventMock: vi.fn(),
}));

// The Breeze-managed org refusal is classified elsewhere (protectedOrg.test.ts); an ordinary org here.
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../db', () => ({ db: { insert: insertMock, update: updateMock, select: selectMock }, hasDbAccessContext: () => false }));
// Cut middleware/auth's transitive pull on the full schema barrel (via the
// MFA gate). The gate itself is covered by aiToolMfaGate.routeParity.contract.test.ts.
vi.mock('../middleware/auth', () => ({ hasSatisfiedMfa: () => true }));
vi.mock('../db/schema/patches', () => ({ patchPolicies: {} }));
vi.mock('../db/schema/softwarePolicies', () => ({ softwarePolicies: {} }));
vi.mock('../db/schema/peripheralControl', () => ({ peripheralPolicies: {} }));
vi.mock('../db/schema/backup', () => ({ backupConfigs: {}, backupProfiles: {} }));
vi.mock('../db/schema/configurationPolicies', () => ({ configPolicyBackupSettings: {} }));
vi.mock('../jobs/peripheralJobs', () => ({
  resolvePeripheralPolicyDeviceIds: vi.fn(async () => []),
  schedulePeripheralPolicyDevices: vi.fn(async () => undefined),
}));

// Spy the two audit stores at their real module boundaries so the shared
// aiToolsSoftwarePolicyAudit helper is exercised for real.
vi.mock('./softwarePolicyService', () => ({ recordSoftwarePolicyAudit: recordPolicyAuditMock }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

const { armRemovalRefusalMock } = vi.hoisted(() => ({ armRemovalRefusalMock: vi.fn() }));
// The person-behind-the-session lookup is covered in softwarePolicyAuthorization.test.ts.
vi.mock('./softwarePolicyAuthorization', () => ({ aiCallerArmRemovalRefusal: armRemovalRefusalMock }));
// #14736: the cancel of a disarming save reads commands; its own tests run on real Postgres.
vi.mock('./softwarePolicyUninstallCancel', () => ({
  cancelDisarmedPolicyUninstalls: vi.fn(async () => ({ names: [], cancelled: 0 })),
}));

import { registerPolicyPrereqTools } from './aiToolsPolicyPrereqs';

const PARTNER_ID = '00000000-0000-0000-0000-000000000001';
const ORG_ID = '33333333-3333-3333-3333-333333333333';
const POLICY_ID = '55555555-5555-5555-5555-555555555555';
const USER_ID = 'user-1';

function makeOrgAuth() {
  return {
    user: { id: USER_ID, email: 'ai@example.com', name: 'AI' },
    scope: 'organization',
    partnerId: PARTNER_ID,
    orgId: ORG_ID,
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: () => true,
    orgCondition: () => undefined,
  } as any;
}

function tool() {
  const tools = new Map<string, any>();
  registerPolicyPrereqTools(tools);
  return tools.get('manage_software_policies');
}

function mockInsertReturns(row: unknown) {
  const returning = vi.fn(async () => [row]);
  const values = vi.fn(() => ({ returning }));
  insertMock.mockReturnValue({ values });
}

function mockUpdate() {
  // The update is conditional and returns the row it wrote (#8959 W4a).
  const where = vi.fn(() => Object.assign(Promise.resolve(undefined), { returning: async () => [{ id: 'written' }] }));
  const set = vi.fn((_payload: Record<string, unknown>) => ({ where }));
  updateMock.mockReturnValue({ set });
  return { set, where };
}

function mockSelectReturns(rows: unknown[]) {
  selectMock.mockReturnValue({
    from: () => ({ where: () => ({ limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }) }) }),
  });
}


beforeEach(() => {
  insertMock.mockReset();
  updateMock.mockReset();
  selectMock.mockReset();
});

const permittedRules = { software: [{ name: 'Zoom', vendor: 'Zoom Video', permittedOnly: true }], allowUnknown: false };

describe('manage_software_policies rule keys (#7947)', () => {
  it('create blocklist with permittedOnly is refused with SOFTWARE_RULE_KEY_MODE_MISMATCH and writes nothing', async () => {
    const out = JSON.parse(await tool().handler({
      action: 'create', name: 'Blocked', mode: 'blocklist', rules: permittedRules,
    }, makeOrgAuth()));
    expect(out.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('update mode to blocklist on a policy whose stored rules carry permittedOnly is refused', async () => {
    mockSelectReturns([{ id: POLICY_ID, name: 'Default Allowlist', orgId: ORG_ID, partnerId: null, mode: 'allowlist', rules: permittedRules }]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, mode: 'blocklist' }, makeOrgAuth()));
    expect(out.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('an allowlist rules replacement keeps permittedOnly', async () => {
    mockSelectReturns([{ id: POLICY_ID, name: 'Default Allowlist', orgId: ORG_ID, partnerId: null, mode: 'allowlist', rules: { software: [] } }]);
    const { set } = mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, rules: permittedRules }, makeOrgAuth()));
    expect(out.success).toBe(true);
    expect(set.mock.calls[0]![0].rules).toMatchObject({ software: [{ name: 'Zoom', permittedOnly: true }] });
  });

  it('a rename is not refused for what is stored', async () => {
    mockSelectReturns([{ id: POLICY_ID, name: 'Old', orgId: ORG_ID, partnerId: null, mode: 'blocklist', rules: permittedRules }]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, name: 'New' }, makeOrgAuth()));
    expect(out.success).toBe(true);
  });
});

describe('manage_software_policies autoRemove (#8959)', () => {
  const flaggedRules = { software: [{ name: 'Example Toolbar', vendor: 'Example', autoRemove: true }] };

  beforeEach(() => {
    armRemovalRefusalMock.mockReset();
    armRemovalRefusalMock.mockResolvedValue({ error: 'needs execute', code: 'ARM_REMOVE_EXECUTE_DENIED' });
  });

  it('an update that arms autoRemove asks the person-behind-the-session check and is refused', async () => {
    mockSelectReturns([{ id: POLICY_ID, name: 'Blocked', orgId: ORG_ID, partnerId: null, mode: 'blocklist', enforceMode: true, isActive: true, rules: { software: [{ name: 'Example Toolbar', vendor: 'Example' }] } }]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, rules: flaggedRules }, makeOrgAuth()));
    expect(out.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(updateMock).not.toHaveBeenCalled();
    expect(armRemovalRefusalMock).toHaveBeenCalledTimes(1);
  });

  it('a create that arms autoRemove is refused and writes nothing', async () => {
    const out = JSON.parse(await tool().handler({
      action: 'create', name: 'Blocked', mode: 'blocklist', enforceMode: true, rules: flaggedRules,
    }, makeOrgAuth()));
    expect(out.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a rename of an armed list does not ask', async () => {
    mockSelectReturns([{ id: POLICY_ID, name: 'Old', orgId: ORG_ID, partnerId: null, mode: 'blocklist', enforceMode: true, isActive: true, rules: flaggedRules }]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, name: 'New' }, makeOrgAuth()));
    expect(out.success).toBe(true);
    expect(armRemovalRefusalMock).not.toHaveBeenCalled();
  });

  it('the list-wide automatic uninstall option asks the same check, on create and on update', async () => {
    const plainRules = { software: [{ name: 'Example Toolbar', vendor: 'Example' }] };
    const row = { id: POLICY_ID, name: 'Blocked', orgId: ORG_ID, partnerId: null, mode: 'blocklist', enforceMode: true, isActive: true, rules: plainRules };
    const run = async (input: Record<string, unknown>) => JSON.parse(await tool().handler(input, makeOrgAuth()));
    mockUpdate();

    const inputs: Array<[Record<string, unknown> | null, Record<string, unknown>]> = [
      [null, { action: 'create', name: 'Blocked', mode: 'blocklist', enforceMode: true, rules: plainRules, remediationOptions: { autoUninstall: true } }],
      [{ ...row, remediationOptions: null }, { action: 'update', policyId: POLICY_ID, remediationOptions: { autoUninstall: true } }],
      [{ ...row, enforceMode: false, remediationOptions: { autoUninstall: true } }, { action: 'update', policyId: POLICY_ID, enforceMode: true }],
      [{ ...row, remediationOptions: { autoUninstall: true } }, { action: 'update', policyId: POLICY_ID, rules: { software: [...plainRules.software, { name: 'Second Title' }] } }],
      // An allowlist with the option on uninstalls what it does not name.
      [null, { action: 'create', name: 'Allowed', mode: 'allowlist', enforceMode: true, rules: plainRules, remediationOptions: { autoUninstall: true } }],
      [{ ...row, remediationOptions: { autoUninstall: true } }, { action: 'update', policyId: POLICY_ID, mode: 'allowlist' }],
      [{ ...row, mode: 'allowlist', remediationOptions: { autoUninstall: true } }, { action: 'update', policyId: POLICY_ID, rules: { software: [{ name: 'Second Title' }] } }],
    ];
    for (const [stored, input] of inputs) {
      if (stored) mockSelectReturns([stored]);
      expect((await run(input)).code, JSON.stringify(input)).toBe('ARM_REMOVE_EXECUTE_DENIED');
    }
    expect(armRemovalRefusalMock).toHaveBeenCalledTimes(inputs.length);
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();

    // An armed list renamed, or its option turned off, does not ask.
    armRemovalRefusalMock.mockClear();
    mockSelectReturns([{ ...row, remediationOptions: { autoUninstall: true } }]);
    expect((await run({ action: 'update', policyId: POLICY_ID, name: 'New' })).success).toBe(true);
    expect((await run({ action: 'update', policyId: POLICY_ID, remediationOptions: { autoUninstall: false } })).success).toBe(true);
    expect(armRemovalRefusalMock).not.toHaveBeenCalled();
  });

  it('autoRemove on a protected title is refused', async () => {
    const out = JSON.parse(await tool().handler({
      action: 'create', name: 'Blocked', mode: 'blocklist', rules: { software: [{ name: 'Breeze Agent', autoRemove: true }] },
    }, makeOrgAuth()));
    expect(out.code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe('an allowlist that permits no software and automatic uninstall, through manage_software_policies', () => {
  const ON = { enforceMode: true, remediationOptions: { autoUninstall: true } };
  const empty = {
    id: POLICY_ID, name: 'Allowed', orgId: ORG_ID, partnerId: null, mode: 'allowlist', enforceMode: false, isActive: true,
    remediationOptions: null, rules: { software: [], allowUnknown: false },
  };
  const run = async (input: Record<string, unknown>) => JSON.parse(await tool().handler(input, makeOrgAuth()));
  beforeEach(() => {
    armRemovalRefusalMock.mockResolvedValue(null);
    mockUpdate();
  });

  it.each<[string, Record<string, unknown>]>([
    ['no rules', {}],
    ['an empty software list', { rules: { software: [] } }],
  ])('a create with %s is refused and writes nothing', async (_label, over) => {
    const out = await run({ action: 'create', name: 'Allowed', mode: 'allowlist', ...ON, ...over });
    expect(out).toMatchObject({ code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY', field: 'remediationOptions.autoUninstall' });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['turns both on', {}, ON],
    ['turns enforcement on', { remediationOptions: { autoUninstall: true } }, { enforceMode: true }],
    ['turns the option on', { enforceMode: true }, { remediationOptions: { autoUninstall: true } }],
    ['sets it active', { ...ON, isActive: false }, { isActive: true }],
    ['makes it an allowlist', { ...ON, mode: 'blocklist' }, { mode: 'allowlist' }],
    ['replaces its rules with none', { ...ON, rules: { software: [{ name: 'Example Notes' }] } }, { rules: { software: [] } }],
  ])('an update that %s is refused and writes nothing', async (_label, over, input) => {
    mockSelectReturns([{ ...empty, ...over }]);
    const out = await run({ action: 'update', policyId: POLICY_ID, ...input });
    expect(out.code).toBe('SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['renames it', { name: 'New' }],
    ['turns enforcement off', { enforceMode: false }],
    ['adds a software rule', { rules: { software: [{ name: 'Example Notes' }] } }],
  ])('an update that %s is saved while the policy is so already', async (_label, input) => {
    mockSelectReturns([{ ...empty, ...ON }]);
    expect((await run({ action: 'update', policyId: POLICY_ID, ...input })).success).toBe(true);
  });
});

describe('manage_software_policies update writes only the row its gates judged', () => {
  it('when the row changed since it was judged: SOFTWARE_POLICY_CHANGED and no audit of a change', async () => {
    recordPolicyAuditMock.mockClear();
    writeAuditEventMock.mockClear();
    mockSelectReturns([{ id: POLICY_ID, name: 'Old', orgId: ORG_ID, partnerId: null, mode: 'blocklist', approvalGeneration: 41, rules: { software: [] } }]);
    const returning = vi.fn(async () => []);
    updateMock.mockReturnValue({ set: () => ({ where: () => Object.assign(Promise.resolve(undefined), { returning }) }) });
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, name: 'New' }, makeOrgAuth()));
    expect(out.code).toBe('SOFTWARE_POLICY_CHANGED');
    expect(returning).toHaveBeenCalled();
    expect(recordPolicyAuditMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });
});
