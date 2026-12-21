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
  return { ...actual, recordSoftwarePolicyAudit: vi.fn(async () => {}) };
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
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';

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
