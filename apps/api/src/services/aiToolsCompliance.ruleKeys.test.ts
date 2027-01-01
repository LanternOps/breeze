/**
 * #7947: manage_software_policy carries the shared software rule keys
 * (`permittedOnly`, `literalName`) through validation and the handler, and
 * refuses a mode-only key under another mode, judged over the resulting
 * (mode, rules) pair exactly as routes/softwarePolicies.ts does.
 *
 * Unlike the sibling handler suites, the rule normalizer is NOT mocked here:
 * keeping the keys is the normalizer's job, so a passthrough mock would make
 * "keeps permittedOnly" pass whatever the service did.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./serverFeatures', () => ({ serverFeatureReady: vi.fn(async () => ({ ok: true })) }));
vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../jobs/softwareComplianceWorker', () => ({ scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1') }));
vi.mock('../jobs/softwareRemediationWorker', () => ({ scheduleSoftwareRemediation: vi.fn(async () => 1) }));
vi.mock('./softwarePolicyService', async (orig) => {
  const actual = await orig<typeof import('./softwarePolicyService')>();
  return { ...actual, recordSoftwarePolicyAudit: vi.fn(async () => {}), markPolicyOutOfForce: vi.fn(async () => {}) };
});
vi.mock('./aiToolsSoftwarePolicyAudit', () => ({
  auditSoftwarePolicyToolEvent: vi.fn(),
  summarizeEnforcementChange: vi.fn(() => ({})),
  remediationOptionsArmsAutoInstall: vi.fn(() => false),
  AI_AUTO_INSTALL_REFUSAL_MESSAGE: 'AI_AUTO_INSTALL_REFUSAL_MESSAGE (mocked)',
}));
vi.mock('./permissions', async (orig) => {
  const actual = await orig<typeof import('./permissions')>();
  return {
    ...actual,
    getUserPermissions: vi.fn(async () => ({ permissions: [], scope: 'organization', orgId: 'org-1', partnerId: null, roleId: 'role-1' })),
    hasPermission: vi.fn(() => true),
  };
});

import { db } from '../db';
import { hasPermission } from './permissions';
import { scheduleSoftwareComplianceCheck } from '../jobs/softwareComplianceWorker';
import { registerComplianceTools } from './aiToolsCompliance';
import { validateToolInput } from './aiToolSchemas';
import { auditSoftwarePolicyToolEvent } from './aiToolsSoftwarePolicyAudit';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { serverFeatureReady } from './serverFeatures';

const mockDb = db as unknown as {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn>;
};

const ORG_ID = 'org-1';
const POLICY_ID = '22222222-2222-4222-8222-222222222222';

function handler(): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerComplianceTools(reg);
  return reg.get('manage_software_policy')!.handler;
}

function makeAuth(): AuthContext {
  return {
    user: { id: 'user-1', email: 'ai@example.com', name: 'AI', isPlatformAdmin: false },
    token: {} as any,
    partnerId: null,
    orgId: ORG_ID,
    scope: 'organization',
    accessibleOrgIds: [ORG_ID],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
  } as unknown as AuthContext;
}

function chain(result: unknown): any {
  const p: any = Promise.resolve(result);
  for (const m of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'groupBy', 'offset', 'set', 'values', 'returning', 'for']) {
    p[m] = () => p;
  }
  return p;
}

function policyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: POLICY_ID,
    orgId: ORG_ID,
    partnerId: null,
    name: 'Default Allowlist',
    mode: 'allowlist',
    enforceMode: false,
    remediationOptions: null,
    isActive: true,
    managedByLinkId: null,
    rules: { software: [{ name: 'Chrome' }, { name: 'Zoom', permittedOnly: true }], allowUnknown: false },
    ...overrides,
  };
}

/** Records what the update writes. */
function captureUpdate(existing: Record<string, unknown>) {
  const written: { value?: Record<string, unknown> } = {};
  mockDb.update.mockImplementation(() => ({
    set: (v: Record<string, unknown>) => { written.value = v; return chain([{ ...existing }]); },
  }));
  return written;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.transaction.mockImplementation(async (fn: any) =>
    fn({ update: (...a: unknown[]) => (mockDb.update as unknown as (...x: unknown[]) => unknown)(...a), execute: vi.fn(async () => ({ rows: [] })) }));
});

describe('manage_software_policy input validation carries the shared rule keys', () => {
  it('accepts permittedOnly and literalName on a rule', () => {
    expect(validateToolInput('manage_software_policy', {
      action: 'update',
      policyId: POLICY_ID,
      software: [{ name: 'Zoom', permittedOnly: true }, { name: 'Odd*Name', literalName: true }],
    })).toEqual({ success: true });
  });
});

describe('manage_software_policy update keeps permittedOnly', () => {
  it('manage_software_policy update keeps permittedOnly', async () => {
    const existing = policyRow();
    mockDb.select.mockImplementation(() => chain([existing]));
    const written = captureUpdate(existing);

    const result = JSON.parse(await handler()({
      action: 'update',
      policyId: POLICY_ID,
      software: [{ name: 'Chrome' }, { name: 'Zoom', permittedOnly: true }, { name: 'Odd*Name', literalName: true }],
    }, makeAuth()));

    expect(result.success).toBe(true);
    expect((written.value?.rules as { software: unknown[] }).software).toEqual([
      { name: 'Chrome' },
      { name: 'Zoom', permittedOnly: true },
      { name: 'Odd*Name', literalName: true },
    ]);
  });

  it('an allowUnknown-only update keeps the stored permittedOnly rule', async () => {
    const existing = policyRow();
    mockDb.select.mockImplementation(() => chain([existing]));
    const written = captureUpdate(existing);

    const result = JSON.parse(await handler()({
      action: 'update',
      policyId: POLICY_ID,
      allowUnknown: true,
    }, makeAuth()));

    expect(result.success).toBe(true);
    expect(written.value?.rules).toEqual({
      software: [{ name: 'Chrome' }, { name: 'Zoom', permittedOnly: true }],
      allowUnknown: true,
    });
  });
});

describe('manage_software_policy refuses permittedOnly outside allowlist', () => {
  it('create audit with permittedOnly is refused', async () => {
    mockDb.insert.mockImplementation(() => chain([policyRow({ mode: 'audit' })]));

    const result = JSON.parse(await handler()({
      action: 'create',
      name: 'Audit',
      mode: 'audit',
      software: [{ name: 'Zoom', permittedOnly: true }],
    }, makeAuth()));

    expect(result.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(result.issues).toEqual([{ index: 0, key: 'permittedOnly' }]);
    expect(typeof result.error).toBe('string');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('update mode to blocklist on a policy whose stored rules carry permittedOnly is refused', async () => {
    mockDb.select.mockImplementation(() => chain([policyRow()]));

    const result = JSON.parse(await handler()({
      action: 'update',
      policyId: POLICY_ID,
      mode: 'blocklist',
    }, makeAuth()));

    expect(result.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(result.issues).toEqual([{ index: 1, key: 'permittedOnly' }]);
    expect(mockDb.update).not.toHaveBeenCalled();
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it('update rules with permittedOnly on a stored audit policy is refused', async () => {
    mockDb.select.mockImplementation(() => chain([policyRow({ mode: 'audit', rules: { software: [{ name: 'Chrome' }] } })]));

    const result = JSON.parse(await handler()({
      action: 'update',
      policyId: POLICY_ID,
      software: [{ name: 'Zoom', permittedOnly: true }],
    }, makeAuth()));

    expect(result.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

describe('#8959 autoRemove through manage_software_policy', () => {
  const flagged = [{ name: 'Example Toolbar', vendor: 'Example', autoRemove: true }];
  const noExecute = () => vi.mocked(hasPermission).mockImplementation(
    (_perms: unknown, resource: string, action: string) => !(resource === 'devices' && action === 'execute'),
  );
  beforeEach(() => {
    vi.mocked(hasPermission).mockImplementation(() => true);
  });

  it('accepts autoRemove on a rule', () => {
    expect(validateToolInput('manage_software_policy', {
      action: 'update', policyId: POLICY_ID, software: flagged,
    })).toEqual({ success: true });
  });

  it('the AI policy write refuses arming autoRemove without devices.execute', async () => {
    noExecute();
    const existing = policyRow({ name: 'Blocked', mode: 'blocklist', enforceMode: true, rules: { software: [{ name: 'Example Toolbar', vendor: 'Example' }] } });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);

    const result = JSON.parse(await handler()({ action: 'update', policyId: POLICY_ID, software: flagged }, makeAuth()));
    expect(result.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('a create that arms autoRemove is refused without devices.execute', async () => {
    noExecute();
    const result = JSON.parse(await handler()({
      action: 'create', name: 'Blocked', mode: 'blocklist', enforceMode: true, software: flagged,
    }, makeAuth()));
    expect(result.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('with devices.execute the update keeps autoRemove', async () => {
    const existing = policyRow({ name: 'Blocked', mode: 'blocklist', enforceMode: true, rules: { software: [{ name: 'Example Toolbar', vendor: 'Example' }] } });
    mockDb.select.mockImplementation(() => chain([existing]));
    const written = captureUpdate(existing);

    const auth = { ...makeAuth(), token: { mfa: true } } as unknown as AuthContext;
    const result = JSON.parse(await handler()({ action: 'update', policyId: POLICY_ID, software: flagged }, auth));
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect((written.value?.rules as { software: unknown[] }).software).toEqual(flagged);
  });

  it('autoRemove on a protected title is refused', async () => {
    const existing = policyRow({ name: 'Blocked', mode: 'blocklist', enforceMode: true, rules: { software: [{ name: 'Other' }] } });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);

    const result = JSON.parse(await handler()({
      action: 'update', policyId: POLICY_ID, software: [{ name: 'Breeze Assist', autoRemove: true }],
    }, makeAuth()));
    expect(result.code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(mockDb.update).not.toHaveBeenCalled();
  });
});

describe('the list-wide automatic uninstall option through manage_software_policy', () => {
  const plain = [{ name: 'Example Toolbar', vendor: 'Example' }];
  const armed = { name: 'Blocked', mode: 'blocklist', enforceMode: true, remediationOptions: { autoUninstall: true }, rules: { software: plain } };
  const withMfa = () => ({ ...makeAuth(), token: { mfa: true } }) as unknown as AuthContext;
  const run = async (input: Record<string, unknown>, auth = withMfa()) => JSON.parse(await handler()(input, auth));
  const allowExecute = (allowed: boolean) => vi.mocked(hasPermission).mockImplementation(
    (_perms: unknown, resource: string, action: string) => allowed || !(resource === 'devices' && action === 'execute'),
  );
  beforeEach(() => allowExecute(true));

  const CREATE = { action: 'create', name: 'Blocked', mode: 'blocklist', enforceMode: true, software: plain, remediationOptions: { autoUninstall: true } };
  const UPDATES: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['turns the option on', { remediationOptions: null }, { remediationOptions: { autoUninstall: true } }],
    ['turns enforcement on with the option stored', { enforceMode: false }, { enforceMode: true }],
    ['adds a rule to a list with the option stored', {}, { software: [...plain, { name: 'Second Title' }] }],
  ];

  it('a create with the option on needs devices.execute and MFA from the person', async () => {
    mockDb.insert.mockImplementation(() => chain([policyRow(armed)]));
    allowExecute(false);
    expect((await run(CREATE)).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    allowExecute(true);
    expect((await run(CREATE, makeAuth())).code).toBe('MFA_REQUIRED');
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect((await run(CREATE)).success).toBe(true);
  });

  it.each(UPDATES)('an update that %s needs devices.execute and MFA from the person', async (_label, row, input) => {
    const existing = policyRow({ ...armed, ...row });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);
    const update = { action: 'update', policyId: POLICY_ID, ...input };
    allowExecute(false);
    expect((await run(update)).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    allowExecute(true);
    expect((await run(update, makeAuth())).code).toBe('MFA_REQUIRED');
    expect(mockDb.update).not.toHaveBeenCalled();
    expect((await run(update)).success).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['renames an armed list', { name: 'Renamed' }],
    ['turns the option off', { remediationOptions: { autoUninstall: false } }],
  ])('an update that %s needs neither', async (_label, input) => {
    allowExecute(false);
    const existing = policyRow(armed);
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);
    expect((await run({ action: 'update', policyId: POLICY_ID, ...input }, makeAuth())).success).toBe(true);
  });
});

describe('an allowlist with the option on, through manage_software_policy', () => {
  const plain = [{ name: 'Example Toolbar', vendor: 'Example' }, { name: 'Second Title' }];
  const armed = {
    name: 'Allowed', mode: 'allowlist', enforceMode: true, remediationOptions: { autoUninstall: true },
    rules: { software: plain, allowUnknown: false },
  };
  const allowing = { rules: { software: plain, allowUnknown: true } };
  const withMfa = () => ({ ...makeAuth(), token: { mfa: true } }) as unknown as AuthContext;
  const run = async (input: Record<string, unknown>, auth = withMfa()) => JSON.parse(await handler()(input, auth));
  const allowExecute = (allowed: boolean) => vi.mocked(hasPermission).mockImplementation(
    (_perms: unknown, resource: string, action: string) => allowed || !(resource === 'devices' && action === 'execute'),
  );

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['makes an armed blocklist an allowlist', { mode: 'blocklist' }, { mode: 'allowlist', software: plain }],
    ['takes a rule away', {}, { software: [plain[0]] }],
    ['stops allowing unknown software and nothing else', allowing, { allowUnknown: false }],
  ])('an update that %s needs devices.execute and MFA from the person', async (_label, row, input) => {
    const existing = policyRow({ ...armed, ...row });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);
    const update = { action: 'update', policyId: POLICY_ID, ...input };
    allowExecute(false);
    expect((await run(update)).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    allowExecute(true);
    expect((await run(update, makeAuth())).code).toBe('MFA_REQUIRED');
    expect(mockDb.update).not.toHaveBeenCalled();
    expect((await run(update)).success).toBe(true);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['adds a rule', {}, { software: [...plain, { name: 'Third Title' }] }],
    ['allows unknown software', {}, { allowUnknown: true }],
    ['replaces the rules of a list that allows unknown software', allowing, { software: [plain[0]] }],
  ])('an update that %s needs neither', async (_label, row, input) => {
    allowExecute(false);
    const existing = policyRow({ ...armed, ...row });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);
    expect((await run({ action: 'update', policyId: POLICY_ID, ...input }, makeAuth())).success).toBe(true);
  });
});

describe('an allowlist that permits no software and automatic uninstall, through manage_software_policy', () => {
  const ON = { enforceMode: true, remediationOptions: { autoUninstall: true } };
  const empty = { name: 'Allowed', rules: { software: [], allowUnknown: false, executable: [{ name: 'setup.exe' }] } };
  const withMfa = () => ({ ...makeAuth(), token: { mfa: true } }) as unknown as AuthContext;
  const update = async (row: Record<string, unknown>, input: Record<string, unknown>) => {
    const existing = policyRow({ ...empty, ...row });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);
    return JSON.parse(await handler()({ action: 'update', policyId: POLICY_ID, ...input }, withMfa()));
  };
  beforeEach(() => {
    vi.mocked(hasPermission).mockImplementation(() => true);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['turns both on', {}, ON],
    ['turns enforcement on', { remediationOptions: { autoUninstall: true } }, { enforceMode: true }],
    ['turns the option on', { enforceMode: true }, { remediationOptions: { autoUninstall: true } }],
    ['sets it active', { ...ON, isActive: false }, { isActive: true }],
    ['makes it an allowlist', { ...ON, mode: 'blocklist' }, { mode: 'allowlist' }],
  ])('an update that %s is refused and writes nothing', async (_label, row, input) => {
    expect(await update(row, input)).toMatchObject({
      code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY', field: 'remediationOptions.autoUninstall',
    });
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['renames it', { name: 'Renamed' }],
    ['turns enforcement off', { enforceMode: false }],
    ['adds a software rule', { software: [{ name: 'Example Notes' }] }],
  ])('an update that %s is saved while the policy is so already', async (_label, input) => {
    const out = await update(ON, input);
    expect(out.success, JSON.stringify(out)).toBe(true);
  });
});

describe('the denied titles of an allowlist, through manage_software_policy', () => {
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
  const withMfa = () => ({ ...makeAuth(), token: { mfa: true } }) as unknown as AuthContext;
  const run = async (row: Record<string, unknown>, input: Record<string, unknown>, auth: AuthContext) => {
    const existing = policyRow({ enforceMode: true, remediationOptions: AUTO, rules: rules([DENIAL]), ...row });
    mockDb.select.mockImplementation(() => chain([existing]));
    captureUpdate(existing);
    return JSON.parse(await handler()({ action: 'update', policyId: POLICY_ID, ...input }, auth));
  };
  const allowExecute = (allowed: boolean) => vi.mocked(hasPermission).mockImplementation(
    (_perms: unknown, resource: string, action: string) => allowed || !(resource === 'devices' && action === 'execute'),
  );

  it.each(CASES)('an update that %s needs devices.execute and MFA from the person, and a run is refused', async (_label, row, input) => {
    allowExecute(false);
    expect((await run(row, input, withMfa())).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    allowExecute(true);
    expect((await run(row, input, makeAuth())).code).toBe('MFA_REQUIRED');
    for (const kind of ['ai_agent', 'flow']) {
      expect((await run(row, input, { ...withMfa(), principal: { kind } } as unknown as AuthContext)).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    }
    expect(mockDb.update).not.toHaveBeenCalled();
    expect((await run(row, input, withMfa())).success).toBe(true);
  });

  it.each(FREE)('an update that %s needs neither', async (_label, input) => {
    allowExecute(false);
    expect((await run({}, input, makeAuth())).success).toBe(true);
  });

  it('"keep removing" on a denied Breeze Agent is refused; a stored one does not block another list', async () => {
    allowExecute(true);
    const agent = { name: 'Breeze Agent' };
    const flagged = { ...agent, autoRemove: true };
    expect((await run({ rules: rules([agent]) }, { denied: [flagged] }, withMfa())).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(mockDb.update).not.toHaveBeenCalled();
    expect((await run({ rules: rules([flagged]) }, { software: [{ name: 'Example Reader' }] }, withMfa())).success).toBe(true);
  });

  it('a strict list with only denials stays refused', async () => {
    allowExecute(true);
    expect((await run({ rules: rules([DENIAL], { software: [] }) }, { allowUnknown: false }, withMfa())).code).toBe('SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY');
  });
});

describe('manage_software_policy update writes only the row its gates judged', () => {
  it('when the row changed since it was judged: SOFTWARE_POLICY_CHANGED and nothing after the write', async () => {
    const existing = policyRow({ name: 'Blocked', mode: 'blocklist', approvalGeneration: 41 });
    mockDb.select.mockImplementation(() => chain([existing]));
    mockDb.update.mockImplementation(() => ({ set: () => chain([]) }));

    const result = JSON.parse(await handler()({ action: 'update', policyId: POLICY_ID, name: 'Renamed' }, makeAuth()));
    expect(result.code).toBe('SOFTWARE_POLICY_CHANGED');
    expect(result.success).toBeUndefined();
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });
});

describe('the approved and denied lists through manage_software_policy', () => {
  const SINCE = '2026-01-01T00:00:00.000Z';
  const TOOLBAR = { name: 'Example Toolbar', since: SINCE };
  const READER = { name: 'Example Reader', since: SINCE };
  const ALLOW = { software: [{ name: '7-Zip' }], denied: [READER, TOOLBAR], allowUnknown: false, executable: [{ name: 'setup.exe' }] };
  const BLOCK = { software: [{ name: 'Bad Tool', since: SINCE }], approved: [{ name: 'Example Notes' }], allowUnknown: false };
  const input = (change: Record<string, unknown>) => ({ action: 'update', policyId: POLICY_ID, ...change });
  const save = async (row: Record<string, unknown>, change: Record<string, unknown>) => {
    const existing = policyRow(row);
    mockDb.select.mockImplementation(() => chain([existing]));
    const written = captureUpdate(existing);
    const out = JSON.parse(await handler()(input(change), makeAuth()));
    return { out, rules: written.value?.rules };
  };
  const create = async (mode: string, rules: Record<string, unknown>) =>
    JSON.parse(await handler()({ action: 'create', name: 'New', mode, ...rules }, makeAuth()));
  const auditDetails = () => vi.mocked(auditSoftwarePolicyToolEvent).mock.calls.at(-1)![2].details;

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
    expect(mockDb.insert).not.toHaveBeenCalled();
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

  it('the last approved entry can be taken out beside executable rules, and not without them', async () => {
    const executable = [{ name: 'setup.exe' }];
    const only = { software: [], approved: [{ name: 'Example Notes' }], allowUnknown: false };
    expect(await accepted(blocklist({ ...only, executable }), { approved: [] })).toEqual({ software: [], allowUnknown: false, executable });

    const { out, rules } = await save(blocklist(only), { approved: [] });
    expect(out.error).toBe('At least one software rule is required');
    expect(rules).toBeUndefined();
    expect((await create('blocklist', { approved: [] })).error).toBe('At least one software rule is required');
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
});
