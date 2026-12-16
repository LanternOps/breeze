import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => {
  const db: Record<string, any> = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
  };
  db.transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(db));
  // A savepoint in the held request transaction: a throw inside rolls back
  // what the callback wrote (recorded in savepoint.rolledBack).
  const savepoint = { rolledBack: 0 };
  const withDbTransaction = vi.fn(async (fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (err) {
      savepoint.rolledBack += 1;
      throw err;
    }
  });
  return { db, withDbTransaction, savepoint };
});

vi.mock('../db/schema', () => ({
  configPolicyAssignments: { configPolicyId: 'cpa.configPolicyId' },
  configPolicyFeatureLinks: {
    configPolicyId: 'cpfl.configPolicyId',
    featureType: 'cpfl.featureType',
    featurePolicyId: 'cpfl.featurePolicyId',
  },
  configurationPolicies: { orgId: 'cp.orgId', name: 'cp.name', status: 'cp.status' },
  // Read by the code-in-effect check on the found default config policy.
  configPolicyEffectiveFeatureLinks: { id: 'cpefl.id', configPolicyId: 'cpefl.configPolicyId', featureType: 'cpefl.featureType' },
  configPolicyAutomations: { actions: 'cpa.actions', featureLinkId: 'cpa.featureLinkId' },
  configPolicyComplianceRules: { remediationScriptId: 'cpcr.remediationScriptId', rules: 'cpcr.rules', featureLinkId: 'cpcr.featureLinkId' },
  scripts: { id: 's.id', orgId: 's.orgId', isSystem: 's.isSystem', deletedAt: 's.deletedAt' },
  devices: {},
  softwareInventory: {},
  softwarePolicies: {
    id: 'sp.id',
    orgId: 'sp.orgId',
    name: 'sp.name',
    mode: 'sp.mode',
    isActive: 'sp.isActive',
    managedByLinkId: 'sp.managedByLinkId',
    approvalGeneration: 'sp.approvalGeneration',
  },
}));

vi.mock('./softwarePolicyService', () => ({
  recordSoftwarePolicyAudit: vi.fn(() => Promise.resolve()),
}));

// #9635 placement guard: real resolver behaviour is pinned on Postgres by
// softwarePolicyTie.integration.test.ts; here only its contract with the writes.
vi.mock('./softwarePolicyCoverage', () => ({
  checkDefaultListPlacement: vi.fn(async () => ({ ok: true, overrides: [] })),
}));

const { execRules } = vi.hoisted(() => ({
  execRules: {
    brings: vi.fn(async () => false),
    refusal: vi.fn(async () => null as null | { error: string; code: string }),
    inForce: vi.fn(async (_id: string) => false),
  },
}));
vi.mock('./configPolicyExecutableRules', () => ({
  defaultListLinkBringsExecutableRules: execRules.brings,
  softwarePolicyExecutableRulesInForce: execRules.inForce,
}));
vi.mock('./softwarePolicyExecutableRulesAuthorization', () => ({
  aiCallerPamManagePolicyRefusal: execRules.refusal,
  EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE: 'MFA is required to change PAM executable allow/deny rules.',
}));
const { pamLink } = vi.hoisted(() => ({
  pamLink: {
    carries: vi.fn(async (_id: string) => false),
    // The approving person's authority, as the session resolves it.
    authority: { value: { scriptsExecute: false, pamManagePolicy: false, mfaSatisfied: true, canAccessOrg: () => true } as Record<string, unknown> },
  },
}));
vi.mock('./configPolicyPamLink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyPamLink')>()),
  policyEffectivelyCarriesPamLink: pamLink.carries,
}));
const { bitLocker } = vi.hoisted(() => ({
  // policyEffectivelyArmsPatchBitLocker: the found policy's patch settings in
  // effect (own or inherited) turn BitLocker suspension on (#13202).
  bitLocker: { arms: vi.fn(async (_id: string) => false) },
}));
vi.mock('./configurationPolicy', () => ({
  policyEffectivelyArmsPatchBitLocker: bitLocker.arms,
}));
vi.mock('./configPolicyCodeAuthoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyCodeAuthoring')>()),
  codeAuthorityForToolCaller: vi.fn(async () => pamLink.authority.value),
}));

import * as dbModule from '../db';
import { db } from '../db';
import { checkDefaultListPlacement } from './softwarePolicyCoverage';
import { recordSoftwarePolicyAudit } from './softwarePolicyService';
import {
  approveInventorySoftware,
  clearInventorySoftware,
  denyInventorySoftware,
  FOREIGN_DEFAULT_CONFIG_LINK_ERROR,
} from './softwareInventoryPolicy';

const ORG = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';
const auth = { scope: 'organization', orgId: ORG } as any;

/** select().from().where()[.limit()].for() chain; records the .for() lock mode. */
function mockLockedSelect(rows: any[], forSpy: ReturnType<typeof vi.fn>, withLimit = true) {
  forSpy.mockResolvedValueOnce(rows);
  const tail = { for: forSpy };
  vi.mocked(db.select).mockReturnValueOnce({
    from: () => ({ where: () => (withLimit ? { limit: () => tail } : tail) }),
  } as any);
}

/**
 * The link upsert and the org-level assignment insert. Each resolves when
 * awaited and, through `.returning()`, yields the rows the write produced:
 * `link` when the link is new or now names the list, `assignment` when the
 * assignment was missing. Default: both already in place.
 */
function upserts(written: { link?: boolean; assignment?: boolean } = {}) {
  const result = (rows: unknown[]) => {
    const p: any = Promise.resolve(undefined);
    p.returning = vi.fn(() => Promise.resolve(rows));
    return p;
  };
  return {
    values: () => ({
      onConflictDoUpdate: vi.fn(() => result(written.link ? [{ id: 'link-1' }] : [])),
      onConflictDoNothing: vi.fn(() => result(written.assignment ? [{ id: 'assignment-1' }] : [])),
    }),
  } as any;
}

/** Plain awaited select().from().where()[.limit()]. */
function mockSelect(rows: any[], withLimit: boolean) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: () => ({ where: () => (withLimit ? { limit: () => Promise.resolve(rows) } : Promise.resolve(rows)) }),
  } as any);
}

/** A read nobody queued finds nothing (the code-in-effect check's reads, for a policy that runs no code). */
function emptyReadsByDefault() {
  vi.mocked(db.select).mockImplementation(() => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve([]),
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
    };
    return chain;
  });
}

describe('softwareInventoryPolicy writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emptyReadsByDefault();
  });

  it('approve locks the default allowlist row FOR UPDATE inside a transaction', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], forSpy);
    const set = vi.fn().mockReturnValue({ where: () => Promise.resolve() });
    vi.mocked(db.update).mockReturnValueOnce({ set } as any);
    // ensureDefaultConfigPolicyLink: config policy exists, link + assignment upserts
    mockSelect([{ id: 'cfg-1' }], true);
    vi.mocked(db.insert).mockReturnValue(upserts());
    const audit = vi.fn();

    const result = await approveInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit,
    });

    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(forSpy).toHaveBeenCalledWith('update');
    expect(set).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('never links or assigns an existing default-named config policy that runs code', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], forSpy);
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    mockSelect([{ id: 'cfg-1' }], true); // the named default config policy
    mockSelect([{ id: 'auto-link', featureType: 'automation' }], false); // what it carries in effect
    mockSelect([{ actions: [{ type: 'run_script', scriptId: 'script-1' }] }], false);
    const insert = vi.mocked(db.insert).mockReturnValue(upserts());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(insert).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      // Drop any queued reads this case did not consume, so later cases start clean.
      for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
    }
  });

  it('never links or assigns an existing default-named config policy that carries a pam link (own or inherited)', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], forSpy);
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    mockSelect([{ id: 'cfg-1' }], true); // the named default config policy
    pamLink.carries.mockResolvedValueOnce(true);
    const insert = vi.mocked(db.insert).mockReturnValue(upserts());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(pamLink.carries).toHaveBeenCalledWith('cfg-1');
      expect(insert).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
    }
  });

  describe('the default config policy carries a pam link', () => {
    const NO_PAM = { scriptsExecute: false, pamManagePolicy: false, mfaSatisfied: true, canAccessOrg: () => true };
    const WITH_PAM = { ...NO_PAM, pamManagePolicy: true };

    /** An existing default list and an existing default-named config policy carrying a pam link. */
    function arrange() {
      mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], vi.fn());
      vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
      mockSelect([{ id: 'cfg-1' }], true); // the named default config policy
      mockSelect([], false); // nothing that runs code in effect
      pamLink.carries.mockResolvedValueOnce(true);
      return vi.mocked(db.insert).mockReturnValue(upserts());
    }

    afterEach(() => {
      pamLink.authority.value = NO_PAM;
      for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
    });

    it('a person with pam.manage_policy and MFA re-links it', async () => {
      pamLink.authority.value = WITH_PAM;
      const insert = arrange();
      const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ success: true, policyId: 'p1' });
      expect(result.body.defaultConfigPolicyLink).toBeUndefined();
      expect(insert).toHaveBeenCalledTimes(2); // the link and the org-level assignment
    });

    it('REST: a person without it gets the entry saved and an answer that says the link was not written, and why', async () => {
      const insert = arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({
          success: true,
          policyId: 'p1',
          defaultConfigPolicyLink: { linked: false, code: 'PAM_MANAGE_POLICY_REQUIRED' },
        });
        expect(insert).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('REST: without MFA the answer names MFA', async () => {
      pamLink.authority.value = { ...WITH_PAM, mfaSatisfied: false };
      arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
        expect(result.body).toMatchObject({ success: true, defaultConfigPolicyLink: { linked: false, code: 'MFA_REQUIRED' } });
      } finally {
        warn.mockRestore();
      }
    });

    it('AI: the caller is told the entry was saved but not linked, with the refusal code (no retry advice)', async () => {
      arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, actor: 'ai', audit: vi.fn() });
        expect(result.status).toBe(403);
        expect(result.body).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED', policyId: 'p1' });
        expect(String(result.body.error)).toMatch(/saved/);
        expect(String(result.body.error)).not.toMatch(/retry/);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('REST: any other link failure is reported in the answer too', async () => {
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Blocklist' }]) }),
    } as any);
    vi.mocked(db.select).mockImplementationOnce(() => { throw new Error('link boom'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Bad', actorUserId: USER, audit: vi.fn() });
      expect(result.status).toBe(201);
      expect(result.body).toMatchObject({ success: true, policyId: 'p-new', defaultConfigPolicyLink: { linked: false } });
    } finally {
      warn.mockRestore();
    }
  });

  it('stamps actorUserId and the actor kind on the software policy audit', async () => {
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Blocklist' }]) }),
    } as any);
    // ensureDefaultConfigPolicyLink fails: logged; fatal to the answer only for the AI actor
    vi.mocked(db.select).mockImplementationOnce(() => { throw new Error('link boom'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await denyInventorySoftware({
      auth, orgId: ORG, softwareName: 'Bad', actorUserId: USER, actor: 'ai', audit: vi.fn(),
    });

    // W12 review: the AI caller is told the org link failed (503), while the entry's audit rows are still written.
    expect(result.status).toBe(503);
    expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'ai', actorId: USER, policyId: 'p-new', action: 'inventory_deny',
    }));
    warn.mockRestore();
  });

  it('refuseForeignConfigLink: 409 and no write when the default config policy carries other links', async () => {
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], vi.fn());
    mockSelect([{ id: 'cfg-1' }], true); // the named default config policy
    mockSelect([
      { featureType: 'software_policy', featurePolicyId: 'p1' },
      { featureType: 'patch', featurePolicyId: 'patch-1' },
    ], false);
    const audit = vi.fn();

    const result = await approveInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit, refuseForeignConfigLink: true,
    });

    expect(result).toEqual({ status: 409, body: { error: FOREIGN_DEFAULT_CONFIG_LINK_ERROR } });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuseForeignConfigLink: 409 when the software_policy link points at another policy', async () => {
    mockLockedSelect([], vi.fn()); // no default blocklist yet
    mockSelect([{ id: 'cfg-1' }], true);
    mockSelect([{ featureType: 'software_policy', featurePolicyId: 'someone-elses' }], false);

    const result = await denyInventorySoftware({
      auth, orgId: ORG, softwareName: 'Bad', actorUserId: USER, audit: vi.fn(), refuseForeignConfigLink: true,
    });

    expect(result.status).toBe(409);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('refuseForeignConfigLink: proceeds when the config policy holds only this flow\'s link', async () => {
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [{ name: 'Acme' }] } }], vi.fn());
    mockSelect([{ id: 'cfg-1' }], true);
    mockSelect([{ featureType: 'software_policy', featurePolicyId: 'p1' }], false);
    mockSelect([{ id: 'cfg-1' }], true); // ensureDefaultConfigPolicyLink lookup
    vi.mocked(db.insert).mockReturnValue(upserts());

    const result = await approveInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn(), refuseForeignConfigLink: true,
    });

    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(db.update).not.toHaveBeenCalled(); // already present, rules unchanged
  });

  it('#9635: a refused placement answers 409 with the guard body and writes nothing', async () => {
    const refusal = { error: 'would apply to no devices', code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY', winners: [] };
    vi.mocked(checkDefaultListPlacement).mockResolvedValueOnce({ ok: false, body: refusal });
    const audit = vi.fn();

    const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'TeamViewer', actorUserId: USER, audit });

    expect(result).toEqual({ status: 409, body: refusal });
    expect(checkDefaultListPlacement).toHaveBeenCalledWith({
      orgId: ORG, mode: 'blocklist', policyName: 'Default Blocklist', configPolicyName: 'Default Blocklist Config',
    });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('#9635: overrides from the placement check ride on the success body', async () => {
    const overrides = [{ policyId: 'pw', name: 'MSP Blocklist', mode: 'blocklist', partnerWide: true, configPolicyId: 'c', configPolicyName: 'MSP', deviceCount: 3 }];
    vi.mocked(checkDefaultListPlacement).mockResolvedValueOnce({ ok: true, overrides });
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Allowlist' }]) }),
    } as any);
    mockSelect([{ id: 'cfg-1' }], true);
    vi.mocked(db.insert).mockReturnValue(upserts());

    const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Zoom', actorUserId: USER, audit: vi.fn() });

    expect(result).toEqual({ status: 201, body: { success: true, policyId: 'p-new', overrides } });
    expect(checkDefaultListPlacement).toHaveBeenCalledWith({
      orgId: ORG, mode: 'allowlist', policyName: 'Default Allowlist', configPolicyName: 'Default Allowlist Config',
    });
  });

  it('clear locks both default rows FOR UPDATE and reports cleared', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([
      { id: 'a', name: 'Default Allowlist', mode: 'allowlist', rules: { software: [{ name: 'Acme' }] } },
      { id: 'b', name: 'Default Blocklist', mode: 'blocklist', rules: { software: [] } },
    ], forSpy, false);
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    const audit = vi.fn();

    const result = await clearInventorySoftware({
      auth, orgId: ORG, softwareName: 'acme', actorUserId: USER, audit,
    });

    expect(result).toEqual({ status: 200, body: { success: true, cleared: true } });
    expect(forSpy).toHaveBeenCalledWith('update');
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(expect.objectContaining({ actor: 'user', actorId: USER }));
  });
});

// Approving or blocking a title re-creates the org's default list link and
// org-level assignment. When that brings the default list's executable
// allow/deny rules back into force, the person needs pam.manage_policy.
describe('inventory approve / deny re-link and executable rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    execRules.brings.mockReset().mockResolvedValue(false);
    execRules.refusal.mockReset().mockResolvedValue(null);
  });

  it.each([
    ['approve', approveInventorySoftware, 'allowlist', 'Default Allowlist', 'Default Allowlist Config'],
    ['deny', denyInventorySoftware, 'blocklist', 'Default Blocklist', 'Default Blocklist Config'],
  ] as const)('%s is refused before any write when the re-link brings executable rules in force and the person lacks pam.manage_policy', async (_label, write, mode, name, configName) => {
    execRules.brings.mockResolvedValue(true);
    execRules.refusal.mockResolvedValue({ error: 'needs pam.manage_policy', code: 'PAM_MANAGE_POLICY_REQUIRED' });
    const result = await write({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 403, body: { error: 'needs pam.manage_policy', code: 'PAM_MANAGE_POLICY_REQUIRED' } });
    expect(execRules.brings).toHaveBeenCalledWith(ORG, mode, name, configName);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['approve', approveInventorySoftware, 'allowlist', 'Default Allowlist', 'Default Allowlist Config'],
    ['deny', denyInventorySoftware, 'blocklist', 'Default Blocklist', 'Default Blocklist Config'],
  ] as const)('%s judges the executable rules again on the locked default list row, before any write', async (_label, write, mode, name, configName) => {
    // The list carried no executable rules in force when first read; by the
    // time its row is locked, they are (a concurrent edit committed between).
    emptyReadsByDefault();
    const order: string[] = [];
    const forSpy = vi.fn(async () => {
      order.push('lock');
      return [{ id: 'p1', name, rules: { software: [] } }];
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => ({ for: forSpy }) }) }),
    } as any);
    execRules.brings
      .mockImplementationOnce(async () => { order.push('judge'); return false; })
      .mockImplementationOnce(async () => { order.push('judge'); return true; });
    execRules.refusal.mockResolvedValue({ error: 'needs pam.manage_policy', code: 'PAM_MANAGE_POLICY_REQUIRED' });
    const set = vi.fn().mockReturnValue({ where: () => Promise.resolve() });
    vi.mocked(db.update).mockReturnValue({ set } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: () => ({ onConflictDoUpdate: () => Promise.resolve(), onConflictDoNothing: () => Promise.resolve() }),
    } as any);

    const result = await write({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });

    expect(result).toEqual({ status: 403, body: { error: 'needs pam.manage_policy', code: 'PAM_MANAGE_POLICY_REQUIRED' } });
    expect(order).toEqual(['judge', 'lock', 'judge']);
    expect(execRules.brings).toHaveBeenLastCalledWith(ORG, mode, name, configName);
    expect(set).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a re-link that brings nothing into force never asks for the permission', async () => {
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Allowlist' }]) }),
    } as any);
    mockSelect([{ id: 'cfg-1' }], true);
    vi.mocked(db.insert).mockReturnValue(upserts());
    const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result.status).toBe(201);
    expect(execRules.refusal).not.toHaveBeenCalled();
  });
});

// The check above runs on a read taken before the entry is saved; a concurrent
// unassign or unlink can land between it and the re-link. The re-link
// therefore judges what it actually wrote: when the link is new (or now names
// the list) or the org-level assignment was missing, and the list's
// executable rules are in force, the person needs pam.manage_policy and MFA,
// and the re-link is rolled back otherwise.
describe('the re-link judges what it wrote', () => {
  const NO_PAM = { scriptsExecute: false, pamManagePolicy: false, mfaSatisfied: true, canAccessOrg: () => true };
  const WITH_PAM = { ...NO_PAM, pamManagePolicy: true };
  const savepoint = (dbModule as unknown as { savepoint: { rolledBack: number } }).savepoint;

  /** An existing default list and default config policy; the pre-write check saw the link in place. */
  function arrange(written: { link?: boolean; assignment?: boolean }, rulesInForce: boolean) {
    mockLockedSelect([{ id: 'p1', name: 'Default List', rules: { software: [] } }], vi.fn());
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    mockSelect([{ id: 'cfg-1' }], true);
    execRules.inForce.mockResolvedValue(rulesInForce);
    return vi.mocked(db.insert).mockReturnValue(upserts(written));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    emptyReadsByDefault();
    savepoint.rolledBack = 0;
    execRules.brings.mockReset().mockResolvedValue(false);
    execRules.refusal.mockReset().mockResolvedValue(null);
    execRules.inForce.mockReset().mockResolvedValue(false);
  });

  afterEach(() => {
    pamLink.authority.value = NO_PAM;
    for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
  });

  it.each([
    ['the org-level assignment was missing', { assignment: true }],
    ['the link was missing or named another list', { link: true }],
  ])('REST: refused and rolled back when %s and the rules are in force', async (_label, written) => {
    arrange(written, true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.body).toMatchObject({
        success: true,
        policyId: 'p1',
        defaultConfigPolicyLink: { linked: false, code: 'PAM_MANAGE_POLICY_REQUIRED' },
      });
      expect(savepoint.rolledBack).toBe(1);
      expect(execRules.inForce).toHaveBeenCalledWith('p1');
    } finally {
      warn.mockRestore();
    }
  });

  it('AI deny: the caller is told the entry was saved but not linked, with the refusal code', async () => {
    arrange({ assignment: true }, true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await denyInventorySoftware({
        auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, actor: 'ai', audit: vi.fn(),
      });
      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED', policyId: 'p1' });
      expect(savepoint.rolledBack).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('without MFA the answer names MFA', async () => {
    pamLink.authority.value = { ...WITH_PAM, mfaSatisfied: false };
    arrange({ assignment: true }, true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.body).toMatchObject({ defaultConfigPolicyLink: { linked: false, code: 'MFA_REQUIRED' } });
      expect(savepoint.rolledBack).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('a person with pam.manage_policy and MFA re-links it', async () => {
    pamLink.authority.value = WITH_PAM;
    arrange({ link: true, assignment: true }, true);
    const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(savepoint.rolledBack).toBe(0);
  });

  it('nothing new written, or rules not in force: no permission asked', async () => {
    arrange({}, true);
    let result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(execRules.inForce).not.toHaveBeenCalled();

    arrange({ link: true, assignment: true }, false);
    result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(savepoint.rolledBack).toBe(0);
  });
});

// #13202: the default config policy is found by name and assigned to the whole
// organization. When its patch settings in effect (own or inherited) turn
// BitLocker suspension before restarts on, that assignment puts suspension
// into effect on the org's Windows devices: it needs devices.execute and MFA,
// the assistant is always refused, and the judgement is made inside the
// savepoint that holds the link and assignment writes, so a refusal rolls both
// back.
describe('the re-link and BitLocker suspension before restarts', () => {
  const NONE = { scriptsExecute: false, pamManagePolicy: false, mfaSatisfied: true, canAccessOrg: () => true };
  const EXECUTE = { ...NONE, devicesExecute: true };
  const savepoint = (dbModule as unknown as { savepoint: { rolledBack: number } }).savepoint;

  /** An existing default list and default config policy whose patch settings turn suspension on. */
  function arrange(written: { link?: boolean; assignment?: boolean }) {
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], vi.fn());
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    mockSelect([{ id: 'cfg-1' }], true); // the named default config policy
    bitLocker.arms.mockResolvedValue(true);
    return vi.mocked(db.insert).mockReturnValue(upserts(written));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    emptyReadsByDefault();
    savepoint.rolledBack = 0;
    execRules.inForce.mockReset().mockResolvedValue(false);
  });

  afterEach(() => {
    pamLink.authority.value = NONE;
    bitLocker.arms.mockReset().mockResolvedValue(false);
    for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
  });

  it('a person with devices.execute and MFA assigns it', async () => {
    pamLink.authority.value = EXECUTE;
    arrange({ assignment: true });
    const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(bitLocker.arms).toHaveBeenCalledWith('cfg-1');
    expect(savepoint.rolledBack).toBe(0);
  });

  it('REST: a person without devices.execute gets the entry saved, the assignment rolled back, and why', async () => {
    arrange({ assignment: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        success: true,
        policyId: 'p1',
        defaultConfigPolicyLink: { linked: false, code: 'patch_bitlocker_execute_required' },
      });
      expect(String((result.body.defaultConfigPolicyLink as { error: string }).error)).toMatch(/BitLocker/);
      expect(savepoint.rolledBack).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('REST: without MFA the answer names MFA', async () => {
    pamLink.authority.value = { ...EXECUTE, mfaSatisfied: false };
    arrange({ assignment: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.body).toMatchObject({ success: true, defaultConfigPolicyLink: { linked: false, code: 'MFA_REQUIRED' } });
      expect(savepoint.rolledBack).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('AI: refused even for a person with devices.execute and MFA', async () => {
    pamLink.authority.value = EXECUTE;
    arrange({ assignment: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await approveInventorySoftware({
        auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, actor: 'ai', audit: vi.fn(),
      });
      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({ code: 'patch_bitlocker_execute_required', policyId: 'p1' });
      expect(String(result.body.error)).toMatch(/saved/);
      expect(savepoint.rolledBack).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['the assignment was already in place', { link: true }],
    ['nothing was written', {}],
  ])('not judged when %s: suspension was already in effect there', async (_label, written) => {
    arrange(written);
    const result = await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(bitLocker.arms).not.toHaveBeenCalled();
    expect(savepoint.rolledBack).toBe(0);
  });
});
