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
vi.mock('./serverFeatures', () => ({ serverFeatureReady: vi.fn(async () => ({ ok: true })) }));
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../db', () => ({ db: { insert: insertMock, update: updateMock, select: selectMock, transaction: (run: (tx: unknown) => unknown) => run({}) }, hasDbAccessContext: () => false }));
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
vi.mock('./softwarePolicyService', () => ({ recordSoftwarePolicyAudit: recordPolicyAuditMock, markPolicyOutOfForce: vi.fn(async () => undefined) }));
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
import { serverFeatureReady } from './serverFeatures';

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

describe('the denied titles of an allowlist, through manage_software_policies', () => {
  // The list allows unknown software, so without its denials it removes nothing.
  const DENIAL = { name: 'Example Toolbar', since: '2026-01-01T00:00:00.000Z' };
  const FLAGGED = { ...DENIAL, autoRemove: true };
  const AUTO = { autoUninstall: true, gracePeriod: 72 };
  const rules = (denied: unknown[], over: Record<string, unknown> = {}) =>
    ({ software: [{ name: 'Example Notes' }], denied, allowUnknown: true, ...over });
  const CASES: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['turns enforcement on', { enforceMode: false }, { enforceMode: true }],
    ['turns enforcement on beside a flagged denial', { enforceMode: false, remediationOptions: null, rules: rules([FLAGGED]) }, { enforceMode: true }],
    ['turns automatic uninstall on', { remediationOptions: null }, { remediationOptions: AUTO }],
    ['keeps removing a denied title', { remediationOptions: null }, { denied: [FLAGGED] }],
    ['activates it', { isActive: false }, { isActive: true }],
    ['stops allowing unknown software, although it removed something before', {}, { allowUnknown: false }],
    ['takes an allow rule away on a strict one', { rules: rules([DENIAL], { allowUnknown: false, software: [{ name: 'Example Notes' }, { name: 'Example Reader' }] }) }, { software: [{ name: 'Example Notes' }] }],
    ['shortens the grace period', {}, { remediationOptions: { ...AUTO, gracePeriod: 1 } }],
    ['takes a newer denial away beside an older one that removes the title sooner',
      { rules: rules([{ name: 'Example*', since: '2026-01-01T00:00:00.000Z' }, { name: 'Example Toolbar', since: new Date().toISOString() }]) },
      { denied: [{ name: 'Example*' }] }],
  ];
  const FREE: Array<[string, Record<string, unknown>]> = [
    ['renames it', { name: 'Renamed' }],
    ['takes the denial away', { denied: [] }],
    ['turns automatic uninstall off', { remediationOptions: { autoUninstall: false } }],
  ];
  const LISTS = ['software', 'denied', 'allowUnknown'];
  const run = async (row: Record<string, unknown>, change: Record<string, unknown>) => {
    mockSelectReturns([{
      id: POLICY_ID, name: 'Allowed', orgId: ORG_ID, partnerId: null, mode: 'allowlist', isActive: true,
      enforceMode: true, remediationOptions: AUTO, rules: rules([DENIAL]), ...row,
    }]);
    // This tool takes the lists under `rules`.
    const given = Object.fromEntries(Object.entries(change).filter(([key]) => LISTS.includes(key)));
    const rest = Object.fromEntries(Object.entries(change).filter(([key]) => !LISTS.includes(key)));
    const input = { action: 'update', policyId: POLICY_ID, ...rest, ...(Object.keys(given).length > 0 ? { rules: given } : {}) };
    return JSON.parse(await tool().handler(input, makeOrgAuth()));
  };
  beforeEach(() => {
    mockUpdate();
    armRemovalRefusalMock.mockReset();
  });

  it.each(CASES)('an update that %s asks the person-behind-the-session check, and is saved with its yes', async (_label, row, input) => {
    for (const code of ['ARM_REMOVE_EXECUTE_DENIED', 'MFA_REQUIRED']) {
      armRemovalRefusalMock.mockResolvedValueOnce({ error: 'refused', code });
      expect((await run(row, input)).code).toBe(code);
    }
    expect(updateMock).not.toHaveBeenCalled();
    armRemovalRefusalMock.mockResolvedValueOnce(null);
    expect((await run(row, input)).success).toBe(true);
    expect(armRemovalRefusalMock).toHaveBeenCalledTimes(3);
  });

  it.each(FREE)('an update that %s does not ask', async (_label, input) => {
    expect((await run({}, input)).success).toBe(true);
    expect(armRemovalRefusalMock).not.toHaveBeenCalled();
  });

  it('"keep removing" on a denied Breeze Agent is refused; a stored one does not block another list', async () => {
    const agent = { name: 'Breeze Agent' };
    const flagged = { ...agent, autoRemove: true };
    armRemovalRefusalMock.mockResolvedValue(null);
    expect((await run({ rules: rules([agent]) }, { denied: [flagged] })).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(updateMock).not.toHaveBeenCalled();
    expect((await run({ rules: rules([flagged]) }, { software: [{ name: 'Example Reader' }] })).success).toBe(true);
  });

  it('a strict list with only denials stays refused', async () => {
    expect((await run({ rules: rules([DENIAL], { software: [] }) }, { allowUnknown: false })).code).toBe('SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY');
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

describe('the approved and denied lists through manage_software_policies', () => {
  const SINCE = '2026-01-01T00:00:00.000Z';
  const TOOLBAR = { name: 'Example Toolbar', since: SINCE };
  const READER = { name: 'Example Reader', since: SINCE };
  const ALLOW = { software: [{ name: '7-Zip' }], denied: [READER, TOOLBAR], allowUnknown: false, executable: [{ name: 'setup.exe' }] };
  const BLOCK = { software: [{ name: 'Bad Tool', since: SINCE }], approved: [{ name: 'Example Notes' }], allowUnknown: false };
  const input = ({ mode, ...rules }: Record<string, unknown>) => ({
    action: 'update', policyId: POLICY_ID, ...(mode ? { mode } : {}), ...(Object.keys(rules).length > 0 ? { rules } : {}),
  });
  const save = async (row: Record<string, unknown>, change: Record<string, unknown>) => {
    mockSelectReturns([{ id: POLICY_ID, name: 'List', orgId: ORG_ID, partnerId: null, isActive: true, enforceMode: false, remediationOptions: null, ...row }]);
    const { set } = mockUpdate();
    const out = JSON.parse(await tool().handler(input(change), makeOrgAuth()));
    return { out, rules: set.mock.calls[0]?.[0].rules };
  };
  const create = async (mode: string, rules: Record<string, unknown>) =>
    JSON.parse(await tool().handler({ action: 'create', name: 'New', mode, rules }, makeOrgAuth()));
  const auditDetails = () => (recordPolicyAuditMock.mock.calls as unknown as Array<[{ details: unknown }]>).at(-1)![0].details;

  const refused = async (row: Record<string, unknown>, change: Record<string, unknown>, code: string) => {
    const { out, rules } = await save(row, change);
    expect(out.code, JSON.stringify(out)).toBe(code);
    expect(rules).toBeUndefined();
    return out;
  };
  const accepted = async (row: Record<string, unknown>, change: Record<string, unknown>) => {
    const { out, rules } = await save(row, change);
    expect(out.success, JSON.stringify(out)).toBe(true);
    return rules;
  };
  const allowlist = (rules: Record<string, unknown> = ALLOW) => ({ mode: 'allowlist', rules });
  const blocklist = (rules: Record<string, unknown> = BLOCK) => ({ mode: 'blocklist', rules });

  it('a save without the arrays keeps them', async () => {
    expect(await accepted(allowlist(), { software: [{ name: 'Other Tool' }] })).toEqual({ ...ALLOW, software: [{ name: 'Other Tool' }] });
    expect(await accepted(blocklist(), { allowUnknown: true })).toEqual({ ...BLOCK, allowUnknown: true });
  });

  const ready = (...answers: boolean[]) => {
    vi.mocked(serverFeatureReady).mockReset().mockResolvedValue({ ok: true });
    for (const ok of answers) vi.mocked(serverFeatureReady).mockResolvedValueOnce(ok ? { ok } : { ok, reason: 'old_process' });
  };

  it('a save that adds an entry to an array is stored, and refused while an older server runs', async () => {
    ready();
    expect(await accepted(allowlist(), { denied: [READER, TOOLBAR, { name: 'New Tool' }] })).toMatchObject({ denied: [{}, {}, { name: 'New Tool' }] });
    expect(await accepted(blocklist({ software: BLOCK.software }), { approved: [{ name: 'New Tool' }] })).toMatchObject({ approved: [{ name: 'New Tool' }] });
    // At the first check, and at the second, right before the write.
    for (const answers of [[false], [true, false]]) {
      ready(...answers);
      await refused(allowlist(), { denied: [READER, TOOLBAR, { name: 'New Tool' }] }, 'SOFTWARE_LIST_ANSWERS_NOT_READY');
      ready(...answers);
      await refused(blocklist({ software: BLOCK.software }), { approved: [{ name: 'New Tool' }] }, 'SOFTWARE_LIST_ANSWERS_NOT_READY');
    }
    ready();
  });

  it('a new policy with an entry in an array is refused the same way', async () => {
    for (const answers of [[false], [true, false]]) {
      ready(...answers);
      expect((await create('allowlist', { software: [{ name: 'A' }], denied: [{ name: 'New Tool' }] })).code).toBe('SOFTWARE_LIST_ANSWERS_NOT_READY');
      ready(...answers);
      expect((await create('blocklist', { approved: [{ name: 'New Tool' }] })).code).toBe('SOFTWARE_LIST_ANSWERS_NOT_READY');
    }
    ready();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a save that takes one out is accepted', async () => {
    expect(await accepted(allowlist(), { denied: [{ name: 'Example Toolbar' }] })).toEqual({ ...ALLOW, denied: [TOOLBAR] });
    expect(await accepted(blocklist(), { approved: [] })).toEqual({ software: BLOCK.software, allowUnknown: false });
  });

  it('a change of mode needs every list in the same request', async () => {
    await refused(allowlist(), { mode: 'blocklist' }, 'SOFTWARE_LIST_REQUIRED_FOR_MODE');
    await refused(allowlist(), { mode: 'blocklist', software: [{ name: 'A' }] }, 'SOFTWARE_LIST_REQUIRED_FOR_MODE');
    // Without an array the list keeps its meaning here; with one it is sent too.
    await refused(blocklist(), { mode: 'audit', approved: [] }, 'SOFTWARE_LIST_REQUIRED_FOR_MODE');
    const { executable: _pamGated, ...rules } = ALLOW;
    expect(await accepted(allowlist(rules), { mode: 'blocklist', software: [{ name: 'A' }], denied: [] }))
      .toEqual({ software: [{ name: 'A', since: expect.any(String) }], allowUnknown: false });
  });

  it('a change of mode alone stamps the rules that a policy without the arrays keeps', async () => {
    expect(await accepted({ mode: 'audit', rules: { software: [{ name: 'A' }] } }, { mode: 'blocklist' }))
      .toEqual({ software: [{ name: 'A', since: expect.any(String) }], allowUnknown: false });
    expect(await accepted(blocklist({ software: [{ name: 'A', since: '2026-01-01T00:00:00.000Z' }] }), { mode: 'audit' }))
      .toEqual({ software: [{ name: 'A' }], allowUnknown: false });
  });

  it('a change to audit with an array is refused', async () => {
    const out = await refused(allowlist(), { mode: 'audit', software: [], denied: [TOOLBAR] }, 'SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(out.lists).toEqual(['denied']);
  });

  it('a denial and a required rule that can meet are refused with SOFTWARE_TITLE_REQUIRED', async () => {
    await refused(allowlist(), { software: [{ name: 'Example*' }] }, 'SOFTWARE_TITLE_REQUIRED');
    const held = allowlist({ software: [{ name: 'Example Toolbar' }], denied: [TOOLBAR] });
    await accepted(held, { software: [{ name: 'Example Toolbar' }, { name: '7-Zip' }] });
  });

  it('a policy may hold only approved, or only denied', async () => {
    expect(await accepted(blocklist(), { software: [] })).toEqual({ ...BLOCK, software: [] });
    expect(await accepted(allowlist(), { software: [], allowUnknown: true })).toEqual({ ...ALLOW, software: [], allowUnknown: true });
  });

  it("never stores a client's since", async () => {
    const rules = await accepted(blocklist(), { software: [{ name: 'Bad Tool', since: '2020-01-01T00:00:00Z' }, { name: 'New', since: '2020-01-01T00:00:00Z' }] });
    const software = (rules as { software: Array<{ since: string }> }).software;
    expect(software[0]!.since).toBe(SINCE);
    expect(Date.now() - Date.parse(software[1]!.since)).toBeLessThan(60_000);
  });

  it('the audit entry counts the lists', async () => {
    await accepted(allowlist(), { denied: [TOOLBAR] });
    expect(auditDetails()).toMatchObject({ ruleLists: { denied: { before: 2, after: 1 } } });
  });

  it('the audit entry has no ruleLists when the save names no list', async () => {
    await accepted(allowlist(), { allowUnknown: true });
    expect(auditDetails()).not.toHaveProperty('ruleLists');
  });
});
