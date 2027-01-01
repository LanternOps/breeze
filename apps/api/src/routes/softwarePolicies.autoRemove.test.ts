/**
 * #8959 W4a: the blocklist rule key `autoRemove` ("keep removing") and the
 * gate on arming it. Arming a rule uninstalls that title from every device the
 * list governs, the same authority as running a removal, so it needs
 * devices.execute and MFA on top of the policy write gate.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AuthContext } from '../middleware/auth';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOnDbTransaction: vi.fn(async (_tx: unknown, fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId', hostname: 'devices.hostname', status: 'devices.status', osType: 'devices.osType' },
  softwareComplianceStatus: { id: 'x', policyId: 'x', deviceId: 'x', status: 'x', violations: 'x', lastChecked: 'x', remediationStatus: 'x', lastRemediationAttempt: 'x' },
  softwarePolicies: { id: 'id', orgId: 'orgId', partnerId: 'partnerId', mode: 'mode', name: 'name', isActive: 'isActive', updatedAt: 'updatedAt', approvalGeneration: 'approvalGeneration' },
}));

const { authRef, mfaRef, executeRef } = vi.hoisted(() => ({
  authRef: { current: {} as Record<string, unknown> },
  mfaRef: { current: true },
  executeRef: { current: true },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authRef.current);
    // requirePermission normally sets this (middleware/auth.ts:874); the mock
    // above replaces it, so inject the same shape the handler will read.
    c.set('permissions', { permissions: [], scope: 'organization', orgId: null, partnerId: null, roleId: 'role-1' });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => mfaRef.current),
}));

vi.mock('../jobs/softwareComplianceWorker', () => ({ scheduleSoftwareComplianceCheck: vi.fn() }));
vi.mock('../jobs/softwareRemediationWorker', () => ({ scheduleSoftwareRemediation: vi.fn(async () => 1) }));
vi.mock('../services/softwarePolicyService', () => ({
  normalizeSoftwarePolicyRules: (r: any) => ({
    software: r.software ?? [], executable: r.executable, allowUnknown: r.allowUnknown,
    // As the real one: an opposite list is there only when it has a rule.
    ...(r.denied?.length > 0 ? { denied: r.denied } : {}),
  }),
  recordSoftwarePolicyAudit: vi.fn(async () => undefined),
  cleanupSoftwarePolicyElevations: vi.fn(async () => undefined), markPolicyOutOfForce: vi.fn(async () => undefined),
  // Faithful copy of the real helper (softwarePolicyService.ts) — the
  // authorization service imports it from this module, so the mock has to
  // supply it. Arming is opt-in: only the literal boolean `true` counts.
  readSoftwarePolicyAutoInstall: (raw: unknown) =>
    !!raw && typeof raw === 'object' && (raw as Record<string, unknown>).autoInstall === true,
}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
// #14736: the cancel of a disarming save reads commands; its own tests run on real Postgres.
vi.mock('../services/softwarePolicyUninstallCancel', () => ({
  cancelDisarmedPolicyUninstalls: vi.fn(async () => ({ names: [], cancelled: 0 })),
}));
vi.mock('../services/pamActuationLifecycle', () => ({ requestPamCleanup: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    DEVICES_WRITE: { resource: 'devices', action: 'write' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
  },
  canAccessSite: () => true,
  hasPermission: vi.fn((_perms: unknown, resource: string, action: string) =>
    resource === 'devices' && action === 'execute' ? executeRef.current : true),
}));

import { softwarePoliciesRoutes } from './softwarePolicies';
import { ARM_REMOVE_EXECUTE_DENIED_MESSAGE } from '../services/softwarePolicyAuthorization';
import { PROTECTED_SOFTWARE_TITLE_MESSAGE } from '../services/softwareProtectedTitles';
import { db } from '../db';
import { scheduleSoftwareComplianceCheck } from '../jobs/softwareComplianceWorker';
import { cancelDisarmedPolicyUninstalls } from '../services/softwarePolicyUninstallCancel';
import { markPolicyOutOfForce, recordSoftwarePolicyAudit } from '../services/softwarePolicyService';
import { writeRouteAudit } from '../services/auditEvents';

// A policy lookup result that can be awaited directly or through the PATCH
// handler's `.for('update')` row lock.
function lockableRows<T>(rows: T[]) {
  return Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) });
}

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_ID = '22222222-2222-4222-8222-222222222222';

function orgAuth(): AuthContext {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    canAccessOrg: (id: string) => id === ORG_ID,
    orgCondition: () => null,
    user: { id: 'user-1' },
    accessibleOrgIds: [ORG_ID],
    allowedSiteIds: undefined,
    token: { mfa: true },
  } as unknown as AuthContext;
}

function app() {
  const instance = new Hono();
  instance.route('/software-policies', softwarePoliciesRoutes);
  return instance;
}

/** db.insert(...).values(...).returning() — captures the inserted values. */
function mockInsertCapturing(captured: { values?: Record<string, unknown> }) {
  (db.insert as any).mockReturnValue({
    values: (v: Record<string, unknown>) => {
      captured.values = v;
      return { returning: () => Promise.resolve([{ id: POLICY_ID, orgId: ORG_ID, mode: v.mode, name: v.name }]) };
    },
  });
}


function post(body: Record<string, unknown>) {
  return app().request('/software-policies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function patch(body: Record<string, unknown>) {
  return app().request(`/software-policies/${POLICY_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function mockStoredPolicy(row: Record<string, unknown>) {
  (db.select as any).mockReturnValue({
    from: () => ({ where: () => ({ limit: () => lockableRows([{ id: POLICY_ID, orgId: ORG_ID, isActive: true, ...row }]) }) }),
  });
}

function mockUpdateTransaction(captured: { set?: Record<string, unknown> } = {}) {
  (db.transaction as any).mockImplementation(async (fn: (tx: unknown) => unknown) => fn({
    update: () => ({
      set: (setArg: Record<string, unknown>) => {
        captured.set = setArg;
        return { where: () => ({ returning: () => Promise.resolve([{ id: POLICY_ID, orgId: ORG_ID, name: 'Blocked', approvalGeneration: 2 }]) }) };
      },
    }),
  }));
}

const BLOCKLIST = {
  orgId: ORG_ID,
  name: 'Blocked',
  mode: 'blocklist',
  rules: { software: [{ name: 'Example Toolbar', vendor: 'Example', autoRemove: true }] },
  enforceMode: true,
};

describe('#8959 autoRemove is a blocklist rule key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
  });

  it('autoRemove survives create', async () => {
    const captured: { values?: Record<string, unknown> } = {};
    mockInsertCapturing(captured);
    const res = await post(BLOCKLIST);
    expect(res.status, await res.clone().text()).toBe(201);
    expect((captured.values?.rules as any).software[0]).toEqual({ name: 'Example Toolbar', vendor: 'Example', autoRemove: true, since: expect.any(String) });
  });

  it('autoRemove survives update', async () => {
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: { software: [{ name: 'Old' }] } });
    const captured: { set?: Record<string, unknown> } = {};
    mockUpdateTransaction(captured);
    const res = await patch({ rules: BLOCKLIST.rules });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((captured.set?.rules as any).software[0].autoRemove).toBe(true);
  });

  it.each(['allowlist', 'audit'])('autoRemove on a %s rule is 400 SOFTWARE_RULE_KEY_MODE_MISMATCH', async (mode) => {
    mockInsertCapturing({});
    const res = await post({ ...BLOCKLIST, mode });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(body.issues).toEqual([{ index: 0, key: 'autoRemove' }]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('autoRemove on a protected title is 400, on create and on update', async () => {
    mockInsertCapturing({});
    const created = await post({ ...BLOCKLIST, rules: { software: [{ name: 'Breeze Agent', autoRemove: true }] } });
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: PROTECTED_SOFTWARE_TITLE_MESSAGE, code: 'SOFTWARE_REMOVAL_PROTECTED_TITLE' });
    expect(db.insert).not.toHaveBeenCalled();

    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: { software: [{ name: 'Old' }] } });
    mockUpdateTransaction();
    const updated = await patch({ rules: { software: [{ name: ' breeze helper ', autoRemove: true }] } });
    expect(updated.status).toBe(400);
    expect((await updated.json()).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('a protected title on a rule without autoRemove is still accepted', async () => {
    mockInsertCapturing({});
    const res = await post({ ...BLOCKLIST, rules: { software: [{ name: 'Breeze Agent' }] } });
    expect(res.status).toBe(201);
  });

  it('autoRemove on a name with * is accepted in the editor', async () => {
    const captured: { values?: Record<string, unknown> } = {};
    mockInsertCapturing(captured);
    const res = await post({ ...BLOCKLIST, rules: { software: [{ name: 'Example*', autoRemove: true }] } });
    expect(res.status).toBe(201);
    expect((captured.values?.rules as any).software[0]).toEqual({ name: 'Example*', autoRemove: true, since: expect.any(String) });
  });
});

describe('#8959 arming autoRemove requires devices.execute and MFA', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
  });

  it('a create that turns autoRemove on without devices.execute is 403 ARM_REMOVE_EXECUTE_DENIED', async () => {
    executeRef.current = false;
    mockInsertCapturing({});
    const res = await post(BLOCKLIST);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: ARM_REMOVE_EXECUTE_DENIED_MESSAGE, code: 'ARM_REMOVE_EXECUTE_DENIED' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a create that arms autoRemove is refused when MFA is unsatisfied', async () => {
    mfaRef.current = false;
    mockInsertCapturing({});
    const res = await post(BLOCKLIST);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MFA_REQUIRED');
  });

  it('a create with autoRemove but enforcement off arms nothing and needs no execute', async () => {
    executeRef.current = false;
    mockInsertCapturing({});
    const res = await post({ ...BLOCKLIST, enforceMode: false });
    expect(res.status).toBe(201);
  });

  it('an update that adds autoRemove to a rule without devices.execute is 403', async () => {
    executeRef.current = false;
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: { software: [{ name: 'Example Toolbar', vendor: 'Example' }] } });
    mockUpdateTransaction();
    const res = await patch({ rules: BLOCKLIST.rules });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('an update that turns enforcement on for a list with autoRemove rules needs devices.execute', async () => {
    executeRef.current = false;
    mockStoredPolicy({ mode: 'blocklist', enforceMode: false, remediationOptions: null, rules: BLOCKLIST.rules });
    mockUpdateTransaction();
    const res = await patch({ enforceMode: true });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
  });

  it('an update that widens an armed rule (drops its vendor) needs devices.execute', async () => {
    executeRef.current = false;
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: BLOCKLIST.rules });
    mockUpdateTransaction();
    const res = await patch({ rules: { software: [{ name: 'Example Toolbar', autoRemove: true }] } });
    expect(res.status).toBe(403);
  });

  it('an unchanged autoRemove on an update needs no execute', async () => {
    executeRef.current = false;
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: BLOCKLIST.rules });
    mockUpdateTransaction();
    const renamed = await patch({ name: 'Renamed' });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const sameRules = await patch({ rules: { software: [{ name: 'example toolbar', vendor: 'EXAMPLE', autoRemove: true }, { name: 'Other' }] } });
    expect(sameRules.status, await sameRules.clone().text()).toBe(200);
  });

  it('turning autoRemove off needs no execute', async () => {
    executeRef.current = false;
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: BLOCKLIST.rules });
    mockUpdateTransaction();
    const res = await patch({ rules: { software: [{ name: 'Example Toolbar', vendor: 'Example' }] } });
    expect(res.status).toBe(200);
    // #14736: and the save cancels the title's queued automatic uninstalls.
    expect(cancelDisarmedPolicyUninstalls).toHaveBeenCalledWith(expect.objectContaining({ reason: 'policy_update' }));
  });
});

describe('the list-wide automatic uninstall option needs devices.execute and MFA, like autoRemove', () => {
  const RULES = { software: [{ name: 'Example Toolbar', vendor: 'Example' }] };
  const LIST_WIDE = { ...BLOCKLIST, rules: RULES, remediationOptions: { autoUninstall: true } };
  const STORED = { mode: 'blocklist', enforceMode: true, remediationOptions: { autoUninstall: true }, rules: RULES };
  const denied = async (res: Response, code = 'ARM_REMOVE_EXECUTE_DENIED') => {
    expect(res.status, await res.clone().text()).toBe(403);
    expect((await res.json()).code).toBe(code);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
  });

  it('a create with the option on is refused without devices.execute, and without MFA', async () => {
    mockInsertCapturing({});
    executeRef.current = false;
    await denied(await post(LIST_WIDE));
    executeRef.current = true;
    mfaRef.current = false;
    await denied(await post(LIST_WIDE), 'MFA_REQUIRED');
  });

  it('a create with the option on succeeds with devices.execute and MFA', async () => {
    const captured: { values?: Record<string, unknown> } = {};
    mockInsertCapturing(captured);
    const res = await post(LIST_WIDE);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(captured.values?.remediationOptions).toEqual({ autoUninstall: true });
  });

  it('a create without the option, or with it off, needs no execute', async () => {
    executeRef.current = false;
    mockInsertCapturing({});
    for (const remediationOptions of [undefined, { autoUninstall: false }, { gracePeriod: 24 }]) {
      const res = await post({ ...LIST_WIDE, remediationOptions });
      expect(res.status, await res.clone().text()).toBe(201);
    }
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['turns the option on', { remediationOptions: null }, { remediationOptions: { autoUninstall: true } }],
    ['turns enforcement on with the option stored', { enforceMode: false }, { enforceMode: true }],
    ['activates a policy with the option stored', { isActive: false }, { isActive: true }],
    ['makes a policy with the option stored a blocklist', { mode: 'audit' }, { mode: 'blocklist' }],
    ['adds a rule to a list with the option stored', {}, { rules: { software: [...RULES.software, { name: 'Second Title' }] } }],
  ])('an update that %s is refused without devices.execute and without MFA, and saved with both', async (_label, row, body) => {
    mockStoredPolicy({ ...STORED, ...row });
    mockUpdateTransaction();
    executeRef.current = false;
    await denied(await patch(body));
    executeRef.current = true;
    mfaRef.current = false;
    await denied(await patch(body), 'MFA_REQUIRED');
    mfaRef.current = true;
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it.each<[string, Record<string, unknown>]>([
    ['renames an armed list', { name: 'Renamed' }],
    ['saves the whole form of an armed list unchanged', { name: 'Blocked', mode: 'blocklist', rules: RULES, enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 24 } }],
    ['turns the option off', { remediationOptions: { autoUninstall: false } }],
    ['turns enforcement off', { enforceMode: false }],
    ['deactivates the list', { isActive: false }],
  ])('an update that %s needs no execute', async (_label, body) => {
    executeRef.current = false;
    mockStoredPolicy(STORED);
    mockUpdateTransaction();
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });
});

describe('each title waits for itself (#15435)', () => {
  const HOUR = 3_600_000;
  const OLD = { name: 'Example*', since: new Date(Date.now() - 400 * HOUR).toISOString() };
  const NEW = { name: 'Example Toolbar', since: new Date(Date.now() - HOUR).toISOString() };
  const STORED = { mode: 'blocklist', enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 24 }, rules: { software: [OLD, NEW] } };

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
    mockUpdateTransaction();
  });

  it.each<[string, Record<string, unknown>]>([
    ['makes the waiting time shorter', { remediationOptions: { autoUninstall: true, gracePeriod: 12 } }],
    ['takes a denial that still waits away beside an older one of the title', { rules: { software: [{ name: OLD.name }] } }],
  ])('an update that %s needs devices.execute and MFA', async (_label, body) => {
    mockStoredPolicy(STORED);
    executeRef.current = false;
    const refused = await patch(body);
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect((await refused.json()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    executeRef.current = true;
    mfaRef.current = false;
    expect((await (await patch(body)).json()).code).toBe('MFA_REQUIRED');
    expect(db.transaction).not.toHaveBeenCalled();
    mfaRef.current = true;
    expect((await patch(body)).status).toBe(200);
  });

  it.each<[string, Record<string, unknown>]>([
    ['makes the waiting time longer', { remediationOptions: { autoUninstall: true, gracePeriod: 48 } }],
    ['takes the older denial away', { rules: { software: [{ name: NEW.name }] } }],
  ])('an update that %s needs neither', async (_label, body) => {
    mockStoredPolicy(STORED);
    executeRef.current = false;
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it('switching the policy off, or on again, marks it out of force after the cancel, and no other save does', async () => {
    mockStoredPolicy(STORED);
    expect((await patch({ isActive: false })).status).toBe(200);
    expect(markPolicyOutOfForce).toHaveBeenCalledExactlyOnceWith(expect.anything(), POLICY_ID);
    const [cancelled] = vi.mocked(cancelDisarmedPolicyUninstalls).mock.invocationCallOrder;
    expect(cancelled).toBeLessThan(vi.mocked(markPolicyOutOfForce).mock.invocationCallOrder[0]!);

    vi.mocked(markPolicyOutOfForce).mockClear();
    expect((await patch({ enforceMode: false })).status).toBe(200);
    mockStoredPolicy({ ...STORED, isActive: false });
    expect((await patch({ isActive: false })).status).toBe(200);
    expect(markPolicyOutOfForce).not.toHaveBeenCalled();

    // On again: the time in between counts for nothing, also when no mark was made.
    executeRef.current = true;
    expect((await patch({ isActive: true })).status).toBe(200);
    expect(markPolicyOutOfForce).toHaveBeenCalledExactlyOnceWith(expect.anything(), POLICY_ID);
  });
});

describe('an allowlist with the option on uninstalls everything it does not name, so it needs the same', () => {
  const RULES = { software: [{ name: 'Example Toolbar', vendor: 'Example' }, { name: 'Second Title' }], allowUnknown: false };
  const OPTIONS = { autoUninstall: true, gracePeriod: 72 };
  const ALLOWLIST = { ...BLOCKLIST, mode: 'allowlist', rules: RULES, remediationOptions: OPTIONS };
  const STORED = { mode: 'allowlist', enforceMode: true, remediationOptions: OPTIONS, rules: RULES };
  const denied = async (res: Response, code = 'ARM_REMOVE_EXECUTE_DENIED') => {
    expect(res.status, await res.clone().text()).toBe(403);
    expect((await res.json()).code).toBe(code);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
  });

  it('a create is refused without devices.execute and without MFA, and saved with both', async () => {
    mockInsertCapturing({});
    executeRef.current = false;
    await denied(await post(ALLOWLIST));
    executeRef.current = true;
    mfaRef.current = false;
    await denied(await post(ALLOWLIST), 'MFA_REQUIRED');
    mfaRef.current = true;
    expect((await post(ALLOWLIST)).status).toBe(201);
  });

  it('a create that allows unknown software, or that is not enforced, needs no execute', async () => {
    executeRef.current = false;
    mockInsertCapturing({});
    for (const over of [{ rules: { ...RULES, allowUnknown: true } }, { enforceMode: false }, { remediationOptions: { gracePeriod: 72 } }]) {
      const res = await post({ ...ALLOWLIST, ...over });
      expect(res.status, await res.clone().text()).toBe(201);
    }
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['makes an armed blocklist an allowlist', { mode: 'blocklist' }, { mode: 'allowlist' }],
    ['makes an armed allowlist a blocklist', {}, { mode: 'blocklist' }],
    ['turns the option on', { remediationOptions: null }, { remediationOptions: OPTIONS }],
    ['turns enforcement on', { enforceMode: false }, { enforceMode: true }],
    ['activates it', { isActive: false }, { isActive: true }],
    ['takes a rule away', {}, { rules: { ...RULES, software: [RULES.software[0]] } }],
    ['narrows a rule', {}, { rules: { ...RULES, software: [RULES.software[0], { name: 'Second Title', maxVersion: '4' }] } }],
    ['stops allowing unknown software', { rules: { ...RULES, allowUnknown: true } }, { rules: RULES }],
    ['shortens the grace period', {}, { remediationOptions: { ...OPTIONS, gracePeriod: 1 } }],
    ['drops the grace period', {}, { remediationOptions: { autoUninstall: true } }],
  ])('an update that %s is refused without devices.execute and without MFA, and saved with both', async (_label, row, body) => {
    mockStoredPolicy({ ...STORED, ...row });
    mockUpdateTransaction();
    executeRef.current = false;
    await denied(await patch(body));
    executeRef.current = true;
    mfaRef.current = false;
    await denied(await patch(body), 'MFA_REQUIRED');
    mfaRef.current = true;
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it.each<[string, Record<string, unknown>]>([
    ['renames it', { name: 'Renamed' }],
    ['saves the whole form unchanged', { name: 'Blocked', mode: 'allowlist', rules: RULES, enforceMode: true, remediationOptions: OPTIONS }],
    ['adds a rule', { rules: { ...RULES, software: [...RULES.software, { name: 'Third Title' }] } }],
    ['widens a rule', { rules: { ...RULES, software: [{ name: 'Example Toolbar' }, RULES.software[1]] } }],
    ['allows unknown software', { rules: { ...RULES, allowUnknown: true } }],
    ['waits longer', { remediationOptions: { ...OPTIONS, gracePeriod: 96 } }],
    ['turns the option off', { remediationOptions: { autoUninstall: false } }],
    ['deactivates it', { isActive: false }],
  ])('an update that %s needs no execute', async (_label, body) => {
    executeRef.current = false;
    mockStoredPolicy(STORED);
    mockUpdateTransaction();
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });
});

describe('the denied titles of an allowlist: each switch that makes them removed needs devices.execute and MFA', () => {
  // The list allows unknown software, so without its denials it removes nothing.
  const DENIAL = { name: 'Example Toolbar', vendor: 'Example', since: '2026-01-01T00:00:00.000Z' };
  const FLAGGED = { ...DENIAL, autoRemove: true };
  const list = (denied: unknown[], over: Record<string, unknown> = {}) =>
    ({ software: [{ name: 'Second Title' }], denied, allowUnknown: true, ...over });
  const AUTO = { autoUninstall: true, gracePeriod: 72 };
  const STORED = { mode: 'allowlist', enforceMode: true, remediationOptions: AUTO, rules: list([DENIAL]) };
  const denied = async (res: Response, code = 'ARM_REMOVE_EXECUTE_DENIED') => {
    expect(res.status, await res.clone().text()).toBe(403);
    expect((await res.json()).code).toBe(code);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['turns enforcement on', { enforceMode: false }, { enforceMode: true }],
    ['turns enforcement on beside a flagged denial', { enforceMode: false, remediationOptions: null, rules: list([FLAGGED]) }, { enforceMode: true }],
    ['turns automatic uninstall on', { remediationOptions: null }, { remediationOptions: AUTO }],
    ['keeps removing a denied title', { remediationOptions: null }, { rules: { denied: [FLAGGED] } }],
    ['activates it', { isActive: false }, { isActive: true }],
    ['stops allowing unknown software, although it removed something before', {}, { rules: { allowUnknown: false } }],
    ['takes an allow rule away on a strict one', { rules: list([DENIAL], { allowUnknown: false, software: [{ name: 'Second Title' }, { name: 'Third Title' }] }) }, { rules: { software: [{ name: 'Second Title' }] } }],
    ['shortens the grace period', {}, { remediationOptions: { ...AUTO, gracePeriod: 1 } }],
  ])('an update that %s is refused without devices.execute and without MFA, and saved with both', async (_label, row, body) => {
    mockStoredPolicy({ ...STORED, ...row });
    mockUpdateTransaction();
    executeRef.current = false;
    await denied(await patch(body));
    executeRef.current = true;
    mfaRef.current = false;
    await denied(await patch(body), 'MFA_REQUIRED');
    mfaRef.current = true;
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it.each<[string, Record<string, unknown>]>([
    ['renames it', { name: 'Renamed' }],
    ['takes the denial away', { rules: { denied: [] } }],
    ['saves its lists unchanged', { rules: STORED.rules }],
    ['adds an allow rule', { rules: { software: [{ name: 'Second Title' }, { name: 'Third Title' }], allowUnknown: true } }],
    ['turns automatic uninstall off', { remediationOptions: { autoUninstall: false } }],
    ['deactivates it', { isActive: false }],
  ])('an update that %s needs neither', async (_label, body) => {
    executeRef.current = false;
    mfaRef.current = false;
    mockStoredPolicy(STORED);
    mockUpdateTransaction();
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it('a save that takes a denial away cancels its queued uninstalls', async () => {
    mockStoredPolicy(STORED);
    mockUpdateTransaction();
    expect((await patch({ rules: { denied: [] } })).status).toBe(200);
    expect(cancelDisarmedPolicyUninstalls).toHaveBeenCalledWith(expect.objectContaining({ reason: 'policy_update' }));
  });

  it('"keep removing" on a denied Breeze Agent is refused, and a strict list with only denials stays refused', async () => {
    mockStoredPolicy({ ...STORED, rules: list([{ name: 'Breeze Agent' }]) });
    const agent = await patch({ rules: { denied: [{ name: 'Breeze Agent', autoRemove: true }] } });
    expect(agent.status).toBe(400);
    expect((await agent.json()).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    mockStoredPolicy({ ...STORED, rules: list([DENIAL], { software: [] }) });
    const only = await patch({ rules: { allowUnknown: false } });
    expect(only.status).toBe(400);
    expect((await only.json()).code).toBe('SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY');
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe('PATCH writes only the row its gates judged (compare-and-set on approvalGeneration)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = orgAuth() as unknown as Record<string, unknown>;
    mfaRef.current = true;
    executeRef.current = true;
  });

  it('the UPDATE is conditional on the generation of the row the gates judged', async () => {
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: { software: [{ name: 'A' }] }, approvalGeneration: 41 });
    let whereArg: unknown;
    (db.transaction as any).mockImplementation(async (fn: (tx: unknown) => unknown) => fn({
      update: () => ({
        set: () => ({
          where: (w: unknown) => { whereArg = w; return { returning: () => Promise.resolve([{ id: POLICY_ID, orgId: ORG_ID, name: 'x', approvalGeneration: 42 }]) }; },
        }),
      }),
    }));
    const res = await patch({ name: 'Renamed' });
    expect(res.status).toBe(200);
    const seen = new WeakSet<object>();
    const flat = JSON.stringify(whereArg, (_k, v) => {
      if (v && typeof v === 'object') { if (seen.has(v)) return undefined; seen.add(v); }
      return v;
    });
    expect(flat).toContain('approvalGeneration');
    expect(flat).toContain('41');
  });

  it('when the row changed since the gates judged it: 409 SOFTWARE_POLICY_CHANGED and nothing after the write', async () => {
    mockStoredPolicy({ mode: 'blocklist', enforceMode: true, remediationOptions: null, rules: { software: [{ name: 'A' }] }, approvalGeneration: 41 });
    (db.transaction as any).mockImplementation(async (fn: (tx: unknown) => unknown) => fn({
      update: () => ({ set: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) }) }),
    }));
    const res = await patch({ name: 'Renamed' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('SOFTWARE_POLICY_CHANGED');
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
    expect(recordSoftwarePolicyAudit).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });
});
