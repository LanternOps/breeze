/**
 * PATCH /software-policies/:id and the two rule lists of a policy,
 * `rules.software[]` and `rules.executable[]`: a list the request leaves out
 * keeps its stored value, a supplied list replaces it and an empty one clears
 * it. The route runs with the real rule services; only the database, the
 * session, the permission lookup and the audit writers are mocked.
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
  runOnDbTransaction: vi.fn(async (_tx: unknown, fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

const { mfaRef, grantsRef } = vi.hoisted(() => ({
  mfaRef: { current: true },
  /** The caller's permissions, as `resource:action`. */
  grantsRef: { current: new Set<string>() },
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_ID = '22222222-2222-4222-8222-222222222222';

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', orgAuth());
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
vi.mock('../services/softwarePolicyService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwarePolicyService')>()),
  recordSoftwarePolicyAudit: vi.fn(async () => undefined),
}));
vi.mock('../services/softwarePolicyUninstallCancel', () => ({
  cancelDisarmedPolicyUninstalls: vi.fn(async () => ({ names: [], cancelled: 0 })),
}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  hasPermission: vi.fn((_perms: unknown, resource: string, action: string) => grantsRef.current.has(`${resource}:${action}`)),
}));

import { softwarePoliciesRoutes } from './softwarePolicies';
import { recordSoftwarePolicyAudit } from '../services/softwarePolicyService';
import { writeRouteAudit } from '../services/auditEvents';
import { db } from '../db';

function orgAuth(): AuthContext {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    canAccessOrg: (id: string) => id === ORG_ID,
    orgCondition: () => undefined,
    user: { id: 'user-1' },
    accessibleOrgIds: [ORG_ID],
    allowedSiteIds: undefined,
    token: { mfa: true },
  } as unknown as AuthContext;
}

const WRITE = 'devices:write';
const MANAGE_POLICY = 'pam:manage_policy';

const SETUP = { name: 'setup.exe', publisher: 'Example Corp', pathGlob: 'C:\\Tools\\*' };
const UPDATER = { name: 'updater.exe', signer: 'Example Corp' };

type Rules = { software?: unknown[]; allowUnknown?: boolean; executable?: unknown[] };

function policyRow(over: Record<string, unknown> & { rules: Rules }): Record<string, unknown> {
  return {
    id: POLICY_ID,
    orgId: ORG_ID,
    partnerId: null,
    name: 'Standard tools',
    mode: 'allowlist',
    isActive: true,
    enforceMode: false,
    remediationOptions: null,
    managedByLinkId: null,
    approvalGeneration: 4,
    ...over,
  };
}

/** The stored row. `unlocked` is what a read without the row lock would return, when it differs. */
function storePolicy(locked: Record<string, unknown>, unlocked: Record<string, unknown> = locked) {
  (db.select as any).mockReturnValue({
    from: () => ({
      where: () => ({
        limit: () => Object.assign(Promise.resolve([unlocked]), { for: vi.fn(() => Promise.resolve([locked])) }),
      }),
    }),
  });
  const written: { set?: Record<string, unknown> } = {};
  (db.transaction as any).mockImplementation(async (fn: (tx: unknown) => unknown) => fn({
    update: () => ({
      set: (values: Record<string, unknown>) => {
        written.set = values;
        return { where: () => ({ returning: () => Promise.resolve([{ ...locked, ...values, approvalGeneration: 5 }]) }) };
      },
    }),
    // A deactivation ends the elevations the policy answered; there are none here.
    execute: async () => ({ rows: [] }),
  }));
  return written;
}

async function request(method: 'PATCH' | 'POST', body: unknown): Promise<Response> {
  const instance = new Hono();
  instance.route('/software-policies', softwarePoliciesRoutes);
  return instance.request(method === 'PATCH' ? `/software-policies/${POLICY_ID}` : '/software-policies', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const patch = (body: unknown) => request('PATCH', body);

async function expectNothingWritten(res: Response, status: number, body: Record<string, unknown>) {
  expect(res.status, await res.clone().text()).toBe(status);
  expect(await res.json()).toMatchObject(body);
  expect(db.transaction).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mfaRef.current = true;
  grantsRef.current = new Set([WRITE, MANAGE_POLICY]);
});

describe('a software policy update and the executable list', () => {
  it('keeps the stored list when the request leaves it out, as the policy editor does', async () => {
    grantsRef.current = new Set([WRITE]);
    const written = storePolicy(policyRow({
      rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP, UPDATER] },
    }));

    // What the web editor sends: every field of the form, and only the software rules.
    const res = await patch({
      name: 'Standard tools',
      description: 'Edited',
      mode: 'allowlist',
      rules: { software: [{ name: '7-Zip' }, { name: 'Example Notes' }], allowUnknown: true },
      enforceMode: false,
      remediationOptions: { autoUninstall: false, gracePeriod: 24, cooldownMinutes: 120 },
    });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({
      software: [{ name: '7-Zip' }, { name: 'Example Notes' }],
      allowUnknown: true,
      executable: [SETUP, UPDATER],
    });
  });

  it('keeps the list of the row the update locked', async () => {
    const earlier = policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] } });
    const current = { ...earlier, rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [UPDATER] } };
    const written = storePolicy(current, earlier);

    const res = await patch({ rules: { software: [{ name: 'Example Notes' }] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: false, executable: [UPDATER] });
  });

  it('adds no executable list to a policy that has none', async () => {
    const written = storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false } }));

    const res = await patch({ rules: { software: [{ name: 'Example Notes' }] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: false });
  });

  it.each([
    ['clearing', []],
    ['replacing', [UPDATER]],
  ])('%s it needs pam.manage_policy, and a refusal writes nothing', async (_change, executable) => {
    grantsRef.current = new Set([WRITE]);
    storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] } }));

    const res = await patch({ rules: { software: [{ name: '7-Zip' }], executable } });

    await expectNothingWritten(res, 403, { code: 'PAM_MANAGE_POLICY_REQUIRED' });
  });

  it('changing it needs a satisfied MFA claim, and a refusal writes nothing', async () => {
    mfaRef.current = false;
    storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] } }));

    const res = await patch({ rules: { software: [{ name: '7-Zip' }], executable: [] } });

    await expectNothingWritten(res, 403, { code: 'MFA_REQUIRED' });
  });

  it('an empty list clears the stored one, and the software list left out stays', async () => {
    const written = storePolicy(policyRow({
      rules: { software: [{ name: '7-Zip' }], allowUnknown: true, executable: [SETUP] },
    }));

    const res = await patch({ rules: { executable: [] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: '7-Zip' }], allowUnknown: true });
  });

  it('an empty list on a policy that has none is no change of it', async () => {
    grantsRef.current = new Set([WRITE]);
    const written = storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false } }));

    const res = await patch({ rules: { software: [{ name: 'Example Notes' }], executable: [] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: false });
  });

  it.each([
    ['the mode alone', { mode: 'blocklist' }],
    ['the mode and the software list', { mode: 'blocklist', rules: { software: [{ name: 'Example Notes' }] } }],
  ])('%s changed on a policy that keeps executable rules needs pam.manage_policy', async (_label, body) => {
    const row = policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] } });

    grantsRef.current = new Set([WRITE]);
    storePolicy(row);
    await expectNothingWritten(await patch(body), 403, { code: 'PAM_MANAGE_POLICY_REQUIRED' });

    grantsRef.current = new Set([WRITE, MANAGE_POLICY]);
    const written = storePolicy(row);
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.mode).toBe('blocklist');
  });
});

describe('a software policy update and the software list', () => {
  it('keeps the stored list, its flags and allowUnknown when the request leaves the list out', async () => {
    // Without devices.execute: a kept rule is not a new automatic removal.
    const software = [{ name: 'Example Toolbar', vendor: 'Example Corp', autoRemove: true }, { name: 'Other Tool' }];
    const written = storePolicy(policyRow({
      mode: 'blocklist',
      enforceMode: true,
      rules: { software, allowUnknown: true, executable: [SETUP] },
    }));

    const res = await patch({ rules: { executable: [UPDATER] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software, allowUnknown: true, executable: [UPDATER] });
  });

  it('takes allowUnknown from the request when it sends that alone, and keeps both lists', async () => {
    const written = storePolicy(policyRow({
      rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] },
    }));

    const res = await patch({ rules: { allowUnknown: true } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: '7-Zip' }], allowUnknown: true, executable: [SETUP] });
  });

  it('an empty list keeps allowUnknown, unless the request names it', async () => {
    const row = policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: true, executable: [SETUP] } });

    const kept = storePolicy(row);
    const res = await patch({ rules: { software: [] } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(kept.set?.rules).toEqual({ software: [], allowUnknown: true, executable: [SETUP] });

    const named = storePolicy(row);
    const second = await patch({ rules: { software: [], allowUnknown: false } });
    expect(second.status, await second.clone().text()).toBe(200);
    expect(named.set?.rules).toEqual({ software: [], allowUnknown: false, executable: [SETUP] });
  });

  it('a supplied list with rules and without allowUnknown turns allowUnknown off', async () => {
    const written = storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: true } }));

    const res = await patch({ rules: { software: [{ name: 'Example Notes' }] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: false });
  });

  it('stores an empty software list for a policy whose stored rules carry none', async () => {
    const written = storePolicy(policyRow({ rules: {} }));

    const res = await patch({ rules: { executable: [SETUP] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [], allowUnknown: false, executable: [SETUP] });
  });
});

describe('the rules of a software policy update are normalized', () => {
  it('an executable list whose entries all have blank names is an empty list', async () => {
    const row = policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] } });
    const body = { rules: { executable: [{ name: '  ' }] } };

    const written = storePolicy(row);
    const res = await patch(body);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: '7-Zip' }], allowUnknown: false });

    vi.mocked(db.transaction).mockClear();
    grantsRef.current = new Set([WRITE]);
    storePolicy(row);
    await expectNothingWritten(await patch(body), 403, { code: 'PAM_MANAGE_POLICY_REQUIRED' });
  });

  it('the stored executable list sent back is no change of it, whatever the key order', async () => {
    grantsRef.current = new Set([WRITE]);
    // jsonb returns the keys in its own order: shorter names first.
    const stored = { name: SETUP.name, pathGlob: SETUP.pathGlob, publisher: SETUP.publisher };
    const written = storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [stored] } }));

    const res = await patch({ rules: { software: [{ name: 'Example Notes' }], executable: [stored] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: false, executable: [SETUP] });
  });
});

describe('the audit entries of a software policy update', () => {
  const auditDetails = () => {
    const policyAudit = vi.mocked(recordSoftwarePolicyAudit).mock.calls.at(-1)![0];
    const routeAudit = vi.mocked(writeRouteAudit).mock.calls.at(-1)![1];
    expect(policyAudit.action).toBe('policy_updated');
    expect(routeAudit.action).toBe('software_policy.update');
    expect(policyAudit.details).toEqual(routeAudit.details);
    return routeAudit.details as Record<string, unknown>;
  };
  const row = () => policyRow({
    rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP, UPDATER] },
  });

  it.each([
    ['one list', { executable: [] }, { executable: { before: 2, after: 0 } }],
    [
      'both lists',
      { software: [{ name: '7-Zip' }, { name: 'Example Notes' }], executable: [SETUP] },
      { software: { before: 1, after: 2 }, executable: { before: 2, after: 1 } },
    ],
  ])('name %s the request supplied, with the counts before and after and no rule contents', async (_label, rules, expected) => {
    storePolicy(row());

    expect((await patch({ rules })).status).toBe(200);

    const details = auditDetails();
    expect(details).toMatchObject({ updatedFields: ['rules'] });
    expect(details.ruleLists).toEqual(expected);
    expect(JSON.stringify(details)).not.toMatch(/setup|updater|7-Zip|Example/);
  });

  it.each([
    ['no rules', { name: 'Renamed' }],
    ['allowUnknown alone', { rules: { allowUnknown: true } }],
  ])('name no list for an update with %s', async (_label, body) => {
    storePolicy(row());

    expect((await patch(body)).status).toBe(200);

    expect(auditDetails()).not.toHaveProperty('ruleLists');
  });

  it('show a changed allowUnknown, and only a changed one', async () => {
    storePolicy(row());
    expect((await patch({ rules: { allowUnknown: true } })).status).toBe(200);
    expect(auditDetails().allowUnknown).toEqual({ before: false, after: true });

    expect((await patch({ rules: { allowUnknown: false } })).status).toBe(200);
    expect(auditDetails()).not.toHaveProperty('allowUnknown');
  });
});

describe('the rule checks of a software policy update read the resulting rules', () => {
  const NO_RULES = { error: 'At least one software or executable rule is required' };

  it('an empty software list is accepted while executable rules stay', async () => {
    const written = storePolicy(policyRow({
      rules: { software: [{ name: '7-Zip' }], allowUnknown: false, executable: [SETUP] },
    }));

    const res = await patch({ rules: { software: [] } });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written.set?.rules).toEqual({ software: [], allowUnknown: false, executable: [SETUP] });
  });

  it.each([
    ['the only software rules cleared', { software: [{ name: '7-Zip' }] }, { software: [] }],
    ['the only executable rules cleared', { software: [], executable: [SETUP] }, { executable: [] }],
    ['both lists cleared', { software: [{ name: '7-Zip' }], executable: [SETUP] }, { software: [], executable: [] }],
  ])('%s is a 400 and nothing is written', async (_label, stored, rules) => {
    storePolicy(policyRow({ rules: stored }));

    await expectNothingWritten(await patch({ rules }), 400, NO_RULES);
  });

  it.each([
    ['no key', {}],
    ['an unknown key', { executables: [SETUP] }],
  ])('rules with %s are a 400 validation error and nothing is written', async (_label, rules) => {
    storePolicy(policyRow({ rules: { software: [{ name: '7-Zip' }], allowUnknown: false } }));

    await expectNothingWritten(await patch({ name: 'Renamed', rules }), 400, {
      error: 'rules: rules must include software, executable or allowUnknown',
      details: { fieldErrors: { rules: ['rules must include software, executable or allowUnknown'] } },
    });
  });

  describe('an allowlist left with no software rule that permits nothing else', () => {
    const enforced = (rules: Rules, over: Record<string, unknown> = {}) => policyRow({
      enforceMode: true, remediationOptions: { autoUninstall: true }, rules, ...over,
    });
    const NOTES = { software: [{ name: 'Example Notes' }], allowUnknown: false, executable: [SETUP] };
    const OPEN = { software: [], allowUnknown: true, executable: [SETUP] };

    it.each([
      ['its software list is cleared', NOTES, { rules: { software: [] } }, {}],
      ['its last software rule has a blank name', NOTES, { rules: { software: [{ name: '  ' }] } }, {}],
      ['allowUnknown is turned off', OPEN, { rules: { allowUnknown: false } }, {}],
      ['the same update turns automatic uninstall on', NOTES,
        { enforceMode: true, remediationOptions: { autoUninstall: true }, rules: { software: [] } },
        { enforceMode: false, remediationOptions: null }],
    ])('is a 400 under automatic uninstall when %s', async (_label, stored, body, over) => {
      storePolicy(enforced(stored, over));

      await expectNothingWritten(await patch(body), 400, { code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY' });
    });

    it.each([
      ['enforcement is off', NOTES, { rules: { software: [] } }, { enforceMode: false }],
      ['automatic uninstall is off', NOTES, { rules: { software: [] } }, { remediationOptions: null }],
      ['the policy is a blocklist', NOTES, { rules: { software: [] } }, { mode: 'blocklist' }],
      ['allowUnknown is on', NOTES, { rules: { software: [], allowUnknown: true } }, {}],
      ['it was so before', { software: [], allowUnknown: false, executable: [SETUP] }, { rules: { allowUnknown: false } }, {}],
    ])('is accepted when %s', async (_label, stored, body, over) => {
      storePolicy(enforced(stored, over));

      const res = await patch(body);

      expect(res.status, await res.clone().text()).toBe(200);
    });
  });

  describe('an allowlist that permits no software and automatic uninstall', () => {
    const REFUSAL = { code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY', field: 'remediationOptions.autoUninstall' };
    const EMPTY = { software: [], allowUnknown: false, executable: [SETUP] };
    const ON = { enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 24 } };
    // With every right: the refusal is about the policy, not about the person.
    beforeEach(() => { grantsRef.current = new Set([WRITE, MANAGE_POLICY, 'devices:execute']); });

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ['turns both on', { enforceMode: false, remediationOptions: null }, ON],
      ['turns enforcement on beside the stored option', { ...ON, enforceMode: false }, { enforceMode: true }],
      ['turns automatic uninstall on under stored enforcement', { ...ON, remediationOptions: { autoUninstall: false } }, { remediationOptions: { autoUninstall: true } }],
      ['turns both on for an inactive policy', { enforceMode: false, isActive: false }, ON],
      ['makes such a blocklist an allowlist', { ...ON, mode: 'blocklist' }, { mode: 'allowlist' }],
      ['makes such an audit policy an allowlist', { ...ON, mode: 'audit' }, { mode: 'allowlist' }],
      ['sets such a policy active', { ...ON, isActive: false }, { isActive: true }],
    ])('an update that %s is a 400 on the option', async (_label, over, body) => {
      storePolicy(policyRow({ rules: EMPTY, ...over }));

      await expectNothingWritten(await patch(body), 400, REFUSAL);
    });

    it.each<[string, Record<string, unknown>]>([
      ['renames it', { name: 'Renamed' }],
      ['describes it', { description: 'Edited' }],
      ['renames it and sends its settings as they are', { name: 'Renamed', mode: 'allowlist', ...ON }],
      ['turns enforcement off', { enforceMode: false }],
      ['turns automatic uninstall off', { remediationOptions: { autoUninstall: false } }],
      ['sets it inactive', { isActive: false }],
      ['adds a software rule', { rules: { software: [{ name: 'Example Notes' }] } }],
      ['allows unknown software', { rules: { allowUnknown: true } }],
      ['changes its executable rules', { rules: { executable: [UPDATER] } }],
    ])('an update that %s is accepted while the policy is so already', async (_label, body) => {
      const written = storePolicy(policyRow({ rules: EMPTY, ...ON }));

      const res = await patch(body);

      expect(res.status, await res.clone().text()).toBe(200);
      expect(written.set).toMatchObject('rules' in body ? {} : body);
    });

    it('an inactive one can still be renamed', async () => {
      storePolicy(policyRow({ rules: EMPTY, ...ON, isActive: false }));

      expect((await patch({ name: 'Renamed' })).status).toBe(200);
    });

    it.each<[string, Rules, Record<string, unknown>]>([
      ['a software rule', { ...EMPTY, software: [{ name: '7-Zip' }] }, ON],
      ['unknown software allowed', { ...EMPTY, allowUnknown: true }, ON],
      ['enforcement alone', EMPTY, { enforceMode: true, remediationOptions: { autoUninstall: false } }],
      ['the option alone', EMPTY, { remediationOptions: { autoUninstall: true } }],
      ['a software rule in the same update', EMPTY, { ...ON, rules: { software: [{ name: '7-Zip' }] } }],
    ])('an update that turns them on is accepted with %s', async (_label, rules, body) => {
      storePolicy(policyRow({ rules, enforceMode: false, remediationOptions: null }));

      const res = await patch(body);

      expect(res.status, await res.clone().text()).toBe(200);
    });

    it('a create with executable rules only is a 400 on the option, and accepted without it', async () => {
      const values = vi.fn(() => ({ returning: () => Promise.resolve([policyRow({ rules: EMPTY })]) }));
      (db.insert as any).mockReturnValue({ values });
      const body = { orgId: ORG_ID, name: 'Tools', mode: 'allowlist', rules: { executable: [SETUP] }, ...ON };

      const refused = await request('POST', body);
      expect(refused.status, await refused.clone().text()).toBe(400);
      expect(await refused.json()).toMatchObject(REFUSAL);
      expect(db.insert).not.toHaveBeenCalled();

      for (const accepted of [
        { ...body, remediationOptions: { autoUninstall: false } },
        { ...body, enforceMode: false },
        { ...body, mode: 'blocklist' },
        { ...body, rules: { executable: [SETUP], allowUnknown: true } },
        { ...body, rules: { executable: [SETUP], software: [{ name: '7-Zip' }] } },
      ]) {
        const res = await request('POST', accepted);
        expect(res.status, await res.clone().text()).toBe(201);
      }
    });
  });

  it('enforcement turned on beside an unchanged executable list still arms the kept flagged rule', async () => {
    grantsRef.current = new Set([WRITE, MANAGE_POLICY]);
    storePolicy(policyRow({
      mode: 'blocklist',
      rules: { software: [{ name: 'Example Notes', autoRemove: true }], allowUnknown: false, executable: [SETUP] },
    }));

    const res = await patch({ enforceMode: true, rules: { executable: [SETUP] } });

    await expectNothingWritten(res, 403, { code: 'ARM_REMOVE_EXECUTE_DENIED' });
  });

  it('a mode the kept software rules cannot have is a 400', async () => {
    storePolicy(policyRow({
      rules: { software: [{ name: 'Example Notes', permittedOnly: true }], allowUnknown: false, executable: [SETUP] },
    }));

    const res = await patch({ mode: 'blocklist', rules: { executable: [SETUP] } });

    await expectNothingWritten(res, 400, { code: 'SOFTWARE_RULE_KEY_MODE_MISMATCH' });
  });

  it('a create still needs a rule in the request', async () => {
    const res = await request('POST', { orgId: ORG_ID, name: 'Empty', mode: 'allowlist', rules: { software: [], executable: [] } });

    expect(res.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
  });
});
