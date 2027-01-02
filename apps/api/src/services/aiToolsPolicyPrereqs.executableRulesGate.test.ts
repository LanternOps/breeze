/**
 * `manage_software_policies` (aiToolsPolicyPrereqs.ts) writes software policies
 * directly, so it applies the HTTP route's executable-rules check itself: a
 * write that switches the mode of a policy carrying rules.executable[], or
 * that brings such a policy back into force, needs pam.manage_policy + MFA
 * from the person behind the session. Replacing the software rules keeps the
 * stored executable rules, which this tool cannot express.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { insertMock, updateMock, selectMock, recordPolicyAuditMock, writeAuditEventMock, managePolicyRef, devicesExecuteRef } = vi.hoisted(() => ({
  managePolicyRef: { current: true },
  devicesExecuteRef: { current: true },
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  selectMock: vi.fn(),
  recordPolicyAuditMock: vi.fn(async () => {}),
  writeAuditEventMock: vi.fn(),
}));

vi.mock('../db', () => ({ db: { insert: insertMock, update: updateMock, select: selectMock, transaction: async (fn: (tx: unknown) => unknown) => fn({}) }, hasDbAccessContext: () => false }));
// Cut middleware/auth's transitive pull on the full schema barrel (via the
// MFA gate). The gate itself is covered by aiToolMfaGate.routeParity.contract.test.ts.
vi.mock('../middleware/auth', () => ({ hasSatisfiedMfa: () => true }));
// Each schema module is the real one with its policy tables stubbed: other
// schema modules in the import chain read its enums at load time.
vi.mock('../db/schema/patches', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/schema/patches')>()),
  patchPolicies: {},
}));
vi.mock('../db/schema/softwarePolicies', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/schema/softwarePolicies')>()),
  softwarePolicies: {},
}));
vi.mock('../db/schema/peripheralControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/schema/peripheralControl')>()),
  peripheralPolicies: {},
}));
vi.mock('../db/schema/backup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/schema/backup')>()),
  backupConfigs: {}, backupProfiles: {},
}));
vi.mock('../db/schema/configurationPolicies', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/schema/configurationPolicies')>()),
  configPolicyBackupSettings: {},
}));
vi.mock('../jobs/peripheralJobs', () => ({
  resolvePeripheralPolicyDeviceIds: vi.fn(async () => []),
  schedulePeripheralPolicyDevices: vi.fn(async () => undefined),
}));
vi.mock('./softwarePolicyService', () => ({ recordSoftwarePolicyAudit: recordPolicyAuditMock, cleanupSoftwarePolicyElevations: vi.fn(async () => 0), markPolicyOutOfForce: vi.fn(async () => undefined) }));
vi.mock('./permissions', () => ({
  PERMISSIONS: {
    PAM_MANAGE_POLICY: { resource: 'pam', action: 'manage_policy' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
  },
  getUserPermissions: vi.fn(async () => ({ permissions: [], scope: 'organization' })),
  hasPermission: vi.fn((_perms: unknown, resource: string, action: string) =>
    resource === 'pam' && action === 'manage_policy' ? managePolicyRef.current
      : resource === 'devices' && action === 'execute' ? devicesExecuteRef.current : true),
}));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

import { registerPolicyPrereqTools } from './aiToolsPolicyPrereqs';
import { EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE } from './softwarePolicyExecutableRulesAuthorization';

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

function mockSelectReturns(rows: unknown[], locks: string[] = []) {
  selectMock.mockReturnValue({
    from: () => ({
      where: () => ({
        limit: () => Object.assign(Promise.resolve(rows), {
          for: async (strength: string) => { locks.push(strength); return rows; },
        }),
      }),
    }),
  });
}

beforeEach(() => {
  insertMock.mockReset();
  updateMock.mockReset();
  selectMock.mockReset();
  recordPolicyAuditMock.mockClear();
  writeAuditEventMock.mockClear();
  managePolicyRef.current = true;
  devicesExecuteRef.current = true;
});

const EXECUTABLE = [{ sha256: 'a'.repeat(64) }];
const governed = (over: Record<string, unknown> = {}) => ({
  id: POLICY_ID, name: 'PAM allowlist', orgId: ORG_ID, partnerId: null,
  mode: 'allowlist', isActive: true, enforceMode: false, remediationOptions: null,
  rules: { software: [], executable: EXECUTABLE },
  ...over,
});

describe('manage_software_policies update — executable-rules check', () => {
  it('refuses setting an inactive allowlist with executable[] active again without pam.manage_policy', async () => {
    managePolicyRef.current = false;
    mockSelectReturns([governed({ isActive: false })]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, isActive: true }, makeOrgAuth()));
    expect(out.error).toBe(EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('refuses switching the mode of a policy carrying executable[] without pam.manage_policy', async () => {
    managePolicyRef.current = false;
    mockSelectReturns([governed({ mode: 'audit' })]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, mode: 'allowlist' }, makeOrgAuth()));
    expect(out.error).toBe(EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('judges the reactivation on the policy read under a row lock', async () => {
    managePolicyRef.current = false;
    const earlier = governed({ isActive: false, rules: { software: [{ name: 'x' }] } });
    const current = governed({ isActive: false });
    const lockSpy = vi.fn(async () => [current]);
    selectMock.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Object.assign(Promise.resolve([earlier]), { for: lockSpy }) }) }),
    });
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, isActive: true }, makeOrgAuth()));
    expect(out.error).toBe(EXECUTABLE_RULES_MANAGE_POLICY_DENIED_MESSAGE);
    expect(lockSpy).toHaveBeenCalledWith('no key update');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('allows the reactivation with pam.manage_policy', async () => {
    mockSelectReturns([governed({ isActive: false })]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, isActive: true }, makeOrgAuth()));
    expect(out.error).toBeUndefined();
    expect(updateMock).toHaveBeenCalled();
  });

  it('replacing rules keeps the stored executable[] rules', async () => {
    managePolicyRef.current = false;
    mockSelectReturns([governed()]);
    const { set } = mockUpdate();
    const out = JSON.parse(await tool().handler({
      action: 'update', policyId: POLICY_ID, rules: { software: [{ name: '7-Zip' }] },
    }, makeOrgAuth()));
    expect(out.error).toBeUndefined();
    const written = set.mock.calls[0]![0] as { rules: { executable?: unknown[]; software: unknown[] } };
    expect(written.rules.executable).toEqual(EXECUTABLE);
    expect(written.rules.software).toEqual([{ name: '7-Zip' }]);
  });

  it('a rename of a governed policy needs no PAM permission', async () => {
    managePolicyRef.current = false;
    mockSelectReturns([governed()]);
    mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, name: 'Renamed' }, makeOrgAuth()));
    expect(out.error).toBeUndefined();
  });
});

describe('manage_software_policies update — the gate and the write judge one locked row', () => {
  it('reads the policy under a row lock, so a concurrent executable-rule change cannot slip between the PAM check and the write', async () => {
    managePolicyRef.current = false;
    const locks: string[] = [];
    mockSelectReturns([governed()], locks);
    mockUpdate();
    const out = JSON.parse(await tool().handler({
      action: 'update', policyId: POLICY_ID, rules: { software: [{ name: '7-Zip' }] },
    }, makeOrgAuth()));
    expect(out.error).toBeUndefined();
    expect(locks).toEqual(['no key update']);
  });
});

describe('manage_software_policies update: rules the call leaves out', () => {
  const stored = (over: Record<string, unknown> = {}) => governed({
    mode: 'blocklist', rules: { software: [{ name: 'Acme' }, { name: 'Contoso' }], allowUnknown: true }, ...over,
  });
  const update = async (row: unknown, input: Record<string, unknown>) => {
    mockSelectReturns([row]);
    const { set } = mockUpdate();
    const out = JSON.parse(await tool().handler({ action: 'update', policyId: POLICY_ID, ...input }, makeOrgAuth()));
    return { out, written: set.mock.calls[0]?.[0] as Record<string, unknown> | undefined };
  };

  it('keeps the software list when only allowUnknown is given', async () => {
    const { out, written } = await update(stored(), { rules: { allowUnknown: false } });
    expect(out.success).toBe(true);
    expect(written!.rules).toEqual({ software: [{ name: 'Acme' }, { name: 'Contoso' }], allowUnknown: false });
  });

  it('keeps allowUnknown when only the software list is given', async () => {
    const { written } = await update(stored(), { rules: { software: [{ name: 'Fabrikam' }] } });
    expect(written!.rules).toEqual({ software: [{ name: 'Fabrikam', since: expect.any(String) }], allowUnknown: true });
  });

  it('changes nothing in the rules when none is named', async () => {
    const { written } = await update(stored(), { name: 'New name', rules: {} });
    expect(written!.rules).toEqual({ software: [{ name: 'Acme' }, { name: 'Contoso' }], allowUnknown: true });
  });

  it('clears the software list when an empty one is given', async () => {
    const { written } = await update(stored(), { rules: { software: [] } });
    expect(written!.rules).toEqual({ software: [], allowUnknown: true });
  });

  it('keeps the executable rules beside a kept software list', async () => {
    const row = stored({ mode: 'allowlist', rules: { software: [{ name: 'Acme' }], executable: EXECUTABLE } });
    const { written } = await update(row, { rules: { allowUnknown: true } });
    expect(written!.rules).toEqual({ software: [{ name: 'Acme' }], allowUnknown: true, executable: EXECUTABLE });
  });

  it('judges the options of the kept software list under a new mode', async () => {
    const row = stored({ mode: 'allowlist', rules: { software: [{ name: 'Acme', permittedOnly: true }] } });
    const { out, written } = await update(row, { mode: 'blocklist', rules: { allowUnknown: true } });
    expect(out.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(written).toBeUndefined();
  });

  // The same titles are what an allowlist keeps and what a blocklist removes.
  it.each([
    ['blocklist', 'allowlist', { allowUnknown: false }],
    ['blocklist', 'allowlist', {}],
    ['audit', 'allowlist', { allowUnknown: true }],
    ['allowlist', 'blocklist', { allowUnknown: false }],
    ['blocklist', 'allowlist', undefined],
    ['allowlist', 'audit', undefined],
  ])('does not carry the %s list over into %s mode when the call gives no list (rules %j)', async (from, to, rules) => {
    const row = stored({ mode: from, enforceMode: true, remediationOptions: { autoUninstall: true } });
    const { out, written } = await update(row, { mode: to, ...(rules ? { rules } : {}) });
    expect(out.code).toBe('SOFTWARE_LIST_REQUIRED_FOR_MODE');
    expect(written).toBeUndefined();
  });

  it.each([
    ['a list for the new mode', { mode: 'allowlist', rules: { software: [{ name: 'Fabrikam' }] } }, [{ name: 'Fabrikam' }]],
    ['a mode that reads the list the same way', { mode: 'audit', rules: { allowUnknown: false } }, [{ name: 'Acme' }, { name: 'Contoso' }]],
    ['the mode it already has', { mode: 'blocklist', rules: { allowUnknown: false } }, [{ name: 'Acme' }, { name: 'Contoso' }]],
  ])('takes %s', async (_name, input, software) => {
    const { out, written } = await update(stored(), input);
    expect(out.success).toBe(true);
    expect(written!.rules).toMatchObject({ software });
  });

  it.each([
    ['a mode change of a policy that has no list', { mode: 'allowlist' }, { rules: { software: [], allowUnknown: true } }],
    ['blocklist to audit alone', { mode: 'audit' }, {}],
  ])('takes %s', async (_name, input, over) => {
    const { out } = await update(stored(over), input);
    expect(out.success).toBe(true);
  });

  const INSTALLS = { mode: 'allowlist', remediationOptions: { autoInstall: true }, isActive: true };
  it.each([
    ['new rules on a policy that installs by itself', { enforceMode: true }, { rules: { software: [{ name: 'Acme', catalogId: 'c-1' }] } }],
    ['a rename of a policy that installs by itself', { enforceMode: true }, { name: 'New' }],
    ['enforcement on for a policy with stored automatic install', { enforceMode: false }, { enforceMode: true }],
    ['a deactivation together with new rules', { enforceMode: true }, { isActive: false, rules: { software: [{ name: 'Acme' }] } }],
  ])('refuses %s', async (_name, over, input) => {
    const { out, written } = await update(stored({ ...INSTALLS, ...over }), input);
    expect(out.error).toMatch(/armed for automatic install/);
    expect(written).toBeUndefined();
  });

  it.each([
    ['switching it off', { isActive: false }],
    ['turning enforcement off', { enforceMode: false }],
    ['options without automatic install', { remediationOptions: { autoInstall: false } }],
  ])('takes %s for a policy that installs by itself', async (_name, input) => {
    const { out } = await update(stored({ ...INSTALLS, enforceMode: true }), input);
    expect(out.success).toBe(true);
  });

  it('judges what the kept software list removes, not only the rules in the call', async () => {
    devicesExecuteRef.current = false;
    const { out, written } = await update(stored({ rules: { software: [{ name: 'Acme', autoRemove: true }] } }), { enforceMode: true, rules: { allowUnknown: true } });
    expect(out.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(written).toBeUndefined();
  });
});

describe('manage_software_policies update: protected titles', () => {
  const flagged = { software: [{ name: 'Breeze Agent', autoRemove: true }], allowUnknown: true };
  const run = (rules: Record<string, unknown>) => {
    mockSelectReturns([governed({ mode: 'blocklist', rules: flagged })]);
    mockUpdate();
    return tool().handler({ action: 'update', policyId: POLICY_ID, rules }, makeOrgAuth()).then(JSON.parse);
  };

  it('a stored rule does not block a change of allowUnknown', async () => {
    expect((await run({ allowUnknown: false })).success).toBe(true);
  });

  it('a given rule is refused', async () => {
    expect((await run({ software: flagged.software })).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(updateMock).not.toHaveBeenCalled();
  });
});
