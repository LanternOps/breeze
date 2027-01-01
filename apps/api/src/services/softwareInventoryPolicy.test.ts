import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HP_CMSL_EULA_ID } from '@breeze/shared/validators';

vi.mock('../db', () => {
  const db: Record<string, any> = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
  };
  db.transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(db));
  // A savepoint in the held request transaction: a throw inside rolls back
  // what the callback wrote. savepoint.rolledBack counts rollbacks of the
  // outermost savepoint, which discards everything written inside it; the
  // re-link's own savepoint wraps the link's (#14718).
  const savepoint = { rolledBack: 0, depth: 0 };
  const withDbTransaction = vi.fn(async (fn: () => Promise<unknown>) => {
    savepoint.depth += 1;
    try {
      return await fn();
    } catch (err) {
      if (savepoint.depth === 1) savepoint.rolledBack += 1;
      throw err;
    } finally {
      savepoint.depth -= 1;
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
    partnerId: 'sp.partnerId',
    name: 'sp.name',
    mode: 'sp.mode',
    isActive: 'sp.isActive',
    rules: 'sp.rules',
    createdAt: 'sp.createdAt',
    managedByLinkId: 'sp.managedByLinkId',
    approvalGeneration: 'sp.approvalGeneration',
  },
  organizations: { id: 'o.id', partnerId: 'o.partnerId' },
  monitorConversions: {},
}));

vi.mock('./softwarePolicyService', async (importOriginal) => ({
  // The real match and arming: an Approve asks which rules still cover the title.
  ...(await importOriginal<typeof import('./softwarePolicyService')>()),
  recordSoftwarePolicyAudit: vi.fn(() => Promise.resolve()),
}));

// #9635 placement guard: real resolver behaviour is pinned on Postgres by
// softwarePolicyTie.integration.test.ts; here only its contract with the writes.
vi.mock('./softwarePolicyUninstallCancel', () => ({ cancelAutomaticUninstallsOfPolicies: vi.fn(async (_scope: unknown, cancels: readonly unknown[]) => cancels.map(() => 0)) }));
// The reads behind the extra answer fields run on Postgres in softwareApproveHarmless.integration.test.ts.
// The read before the lock, and the running servers: softwareInventoryDefaultLists.test.ts and softwareSideBySide.integration.test.ts.
vi.mock('./softwareInventoryDefaultLists', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./softwareInventoryDefaultLists')>()),
  previewDefaultListChange: vi.fn(async () => ({ fills: false, onAllowlist: false })),
}));
vi.mock('./softwareListAnswersReady', () => ({ listAnswersNotReady: vi.fn(async () => null), listAnswersNotReadyUnderLock: vi.fn(async () => null) }));
vi.mock('./softwareApproveFacts', () => ({ readApproveFacts: vi.fn(async () => ({})), readReachBeforeApprove: vi.fn(async () => ({ activeListIds: [], reach: undefined })) }));
// What a Deny asks and judges runs on Postgres in softwareDenyUnit.integration.test.ts. Here the list always comes into force.
const { denial } = vi.hoisted(() => ({
  denial: {
    lock: vi.fn(async (..._args: unknown[]) => true),
    judge: vi.fn(async (..._args: unknown[]) => ({ gainedDeviceIds: [] as string[], decidedBefore: null })),
    again: vi.fn(async (..._args: unknown[]) => {}),
    startWaits: vi.fn(async (..._args: unknown[]) => {}),
  },
}));
vi.mock('./softwareInventoryDenial', () => ({
  lockJudgedConfiguration: denial.lock,
  judgeDenial: denial.judge,
  assertWrittenAsJudged: denial.again,
  startWaits: denial.startWaits,
  DenialStoppedError: class extends Error { constructor(readonly refusal: unknown) { super('stopped'); } },
  denialCanInstall: vi.fn(async () => false),
  DenialStateChangedError: class extends Error {},
  DenialManagedByWriteError: class extends Error {},
}));
vi.mock('./softwareManagedTitles', () => ({ managedTitlesInOrg: vi.fn(async () => new Map()) }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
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
const { policyLinks } = vi.hoisted(() => ({
  // The stored feature links by policy id, as listFeatureLinks returns them.
  // The assignment checks themselves run for real over these.
  policyLinks: { byPolicy: {} as Record<string, Array<{ featureType: string; inlineSettings?: unknown; featurePolicyId?: string | null }>> },
}));
vi.mock('./configurationPolicy', () => ({
  listFeatureLinks: vi.fn(async (id: string) => policyLinks.byPolicy[id] ?? []),
}));
const { caller } = vi.hoisted(() => ({
  caller: { permissions: undefined as undefined | { permissions: Array<{ resource: string; action: string }> } },
}));
vi.mock('./configPolicyCodeAuthoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyCodeAuthoring')>()),
  codeAuthorityForToolCaller: vi.fn(async () => pamLink.authority.value),
  permissionsForToolCaller: vi.fn(async () => caller.permissions),
}));
vi.mock('./permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./permissions')>()),
  getUserPermissions: vi.fn(async () => caller.permissions ?? null),
}));

import * as dbModule from '../db';
import { db } from '../db';
import {
  configPolicyAssignments, configPolicyAutomations, configPolicyEffectiveFeatureLinks, configPolicyFeatureLinks, configurationPolicies,
} from '../db/schema';
import { checkDefaultListPlacement } from './softwarePolicyCoverage';
import { previewDefaultListChange } from './softwareInventoryDefaultLists';
import { listAnswersNotReady, listAnswersNotReadyUnderLock } from './softwareListAnswersReady';
import { captureException } from './sentry';
import { readApproveFacts } from './softwareApproveFacts';
import { recordSoftwarePolicyAudit } from './softwarePolicyService';
import { cancelAutomaticUninstallsOfPolicies } from './softwarePolicyUninstallCancel';
import {
  approveInventorySoftware,
  clearInventorySoftware,
  denyInventorySoftware,
  FOREIGN_DEFAULT_CONFIG_LINK_ERROR,
  writeInventoryDefaultLists,
} from './softwareInventoryPolicy';

const ORG = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';
const auth = { scope: 'organization', orgId: ORG } as any;

/**
 * The locked read of both default rows (select().from().where().orderBy().for());
 * records the .for() lock mode. A row's mode follows its name unless given; a
 * row named 'Default List' stands for both defaults (same id, empty rules), so
 * one fixture serves Approve and Deny alike.
 */
function mockLockedSelect(rows: any[], forSpy: ReturnType<typeof vi.fn>) {
  const full = rows.flatMap((row) => (row.name === 'Default List'
    ? [
      { isActive: true, ...row, name: 'Default Allowlist', mode: 'allowlist' },
      { isActive: true, ...row, name: 'Default Blocklist', mode: 'blocklist' },
    ]
    : [{ mode: String(row.name).includes('Blocklist') ? 'blocklist' : 'allowlist', isActive: true, ...row }]));
  forSpy.mockResolvedValueOnce(full);
  vi.mocked(db.select).mockReturnValueOnce({
    from: () => ({ where: () => ({ orderBy: () => ({ for: forSpy }) }) }),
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
      returning: () => Promise.resolve([{ id: 'cfg-new' }]), // the config policy, when there is none
      onConflictDoUpdate: vi.fn(() => result(written.link ? [{ id: 'link-1' }] : [])),
      onConflictDoNothing: vi.fn(() => result(written.assignment ? [{ id: 'assignment-1' }] : [])),
    }),
  } as any;
}

/** The named default config policy and what hangs on it, for the reads nobody queued. */
const NOTHING = { config: null as Record<string, unknown> | null, assigned: false, parentReadable: true, links: [] as unknown[], effective: [] as unknown[], automations: [] as unknown[], lists: [] as unknown[] };
const stored = { ...NOTHING };

/** A read nobody queued finds `stored`, and nothing else (the code-in-effect check's reads, for a policy that runs no code). */
function emptyReadsByDefault() {
  vi.mocked(db.select).mockImplementation(((fields?: unknown) => {
    let rows: unknown[] = [];
    const chain: any = {
      from: (table: unknown) => {
        // The policy is read whole, its parent by id.
        if (table === configurationPolicies) rows = fields === undefined ? [stored.config].filter(Boolean) : stored.parentReadable ? [{ id: 'parent-1' }] : [];
        if (table === configPolicyAssignments && stored.assigned) rows = [{ id: 'assignment-0' }];
        if (table === configPolicyFeatureLinks) rows = stored.links;
        if (table === configPolicyEffectiveFeatureLinks) rows = stored.effective;
        if (table === configPolicyAutomations) rows = stored.automations;
        return chain;
      },
      where: () => chain,
      orderBy: () => ({ for: () => Promise.resolve(stored.lists) }),
      limit: () => Promise.resolve(rows),
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
    };
    return chain;
  }) as never);
}
/** The default config policy exists. */
function configStored(over: Partial<typeof NOTHING> = {}) {
  Object.assign(stored, NOTHING, { config: { id: 'cfg-1' } }, over);
  emptyReadsByDefault();
}
beforeEach(() => {
  Object.assign(stored, NOTHING);
  for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
  emptyReadsByDefault();
  vi.mocked(db.insert).mockReturnValue(upserts());
});

describe('softwareInventoryPolicy writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emptyReadsByDefault();
  });

  it('approve locks the default lists inside a transaction, and writes no link', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([{ id: 'p1', name: 'Default Allowlist', rules: { software: [] } }], forSpy);
    const set = vi.fn().mockReturnValue({ where: () => Promise.resolve() });
    vi.mocked(db.update).mockReturnValueOnce({ set } as any);
    const audit = vi.fn();

    const result = await approveInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit,
    });

    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1', approval: 'allowed' } });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(forSpy).toHaveBeenCalledWith('no key update');
    expect(set).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(1);
  });

  describe('Approve records an answer and does nothing else', () => {
    const approve = (over: Record<string, unknown> = {}) => approveInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn(), ...over,
    });
    const lists = (allow: Record<string, unknown> = {}, block: unknown[] = []) => {
      mockLockedSelect([
        { id: 'a1', name: 'Default Allowlist', rules: { software: [{ name: 'Other' }] }, ...allow },
        { id: 'b1', name: 'Default Blocklist', rules: { software: block } },
      ], vi.fn());
      vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    };

    it('Approve calls neither relinkDefaultList nor checkDefaultListPlacement', async () => {
      for (const actor of ['user', 'ai'] as const) {
        lists();
        expect((await approve({ actor, refuseForeignConfigLink: true })).body).toEqual({ success: true, policyId: 'a1', approval: 'allowed' });
      }
      expect(checkDefaultListPlacement).not.toHaveBeenCalled();
      // relinkDefaultList writes a link and an assignment, and reads what the config policy carries.
      expect(db.insert).not.toHaveBeenCalled();
      expect(pamLink.carries).not.toHaveBeenCalled();
      expect(dbModule.withDbTransaction).not.toHaveBeenCalled();
    });

    it('and asks for no removal permission', async () => {
      caller.permissions = { permissions: [{ resource: 'devices', action: 'write' }] };
      execRules.brings.mockResolvedValue(true);
      execRules.refusal.mockResolvedValue({ error: 'no', code: 'PAM_MANAGE_POLICY_REQUIRED' });
      changes.listBrings.mockResolvedValue('uninstall');
      try {
        const armed = { enforceMode: true, remediationOptions: { autoUninstall: true } };
        lists({ ...armed, rules: { software: [{ name: 'Other' }], allowUnknown: false } }, [{ name: 'Acme', autoRemove: true }]);
        expect((await approve()).status).toBe(200);
        for (const asked of [execRules.brings, execRules.refusal, changes.listBrings]) expect(asked).not.toHaveBeenCalled();
      } finally {
        caller.permissions = undefined;
        execRules.brings.mockReset().mockResolvedValue(false);
        execRules.refusal.mockReset().mockResolvedValue(null);
        changes.listBrings.mockReset().mockResolvedValue(null);
      }
    });

    it('the automatic uninstalls that are not sent are cancelled, those of a person are counted in the answer', async () => {
      // Both lists changed: the strict allowlist that removes by itself holds uninstalls of its own.
      lists({ enforceMode: true, remediationOptions: { autoUninstall: true } }, [{ name: 'Acme' }]);
      vi.mocked(cancelAutomaticUninstallsOfPolicies).mockResolvedValueOnce([2, 1]);
      vi.mocked(readApproveFacts).mockResolvedValueOnce({ waitingRemovals: 4 });
      expect((await approve()).body).toEqual({
        success: true, policyId: 'a1', approval: 'allowed', uninstallsCancelled: 3, waitingRemovals: 4,
      });
      expect(cancelAutomaticUninstallsOfPolicies).toHaveBeenCalledTimes(1);
      expect(cancelAutomaticUninstallsOfPolicies).toHaveBeenCalledWith({ orgId: ORG }, [
        expect.objectContaining({ policyId: 'a1', names: ['Acme'] }), expect.objectContaining({ policyId: 'b1', names: ['Acme'] }),
      ]);
    });

    it('the answer has the number of devices and the policy', async () => {
      lists();
      const reach = { decidedElsewhere: 3, by: [{ name: 'MSP Blocklist', deviceCount: 3 }] };
      vi.mocked(readApproveFacts).mockResolvedValueOnce({ reach });
      expect((await approve()).body).toEqual({ success: true, policyId: 'a1', approval: 'allowed', reach });
      expect(readApproveFacts).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, activeListIds: ['a1', 'b1'], allowlisted: true }));
    });

    it('an answer that could not be stored asks for no facts and writes nothing', async () => {
      mockLockedSelect([{ id: 'a1', name: 'Default Allowlist', isActive: false, rules: { software: [] } }], vi.fn());
      const audit = vi.fn();
      expect(await approve({ audit })).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DEFAULT_LIST_OFF' } });
      for (const spy of [readApproveFacts, audit, db.insert, db.update]) expect(spy).not.toHaveBeenCalled();
    });

    it('an array that may not be filled: 409 for the whole Approve, and nothing is taken off the blocklist', async () => {
      const notReady = { status: 409 as const, body: { error: 'Some servers', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' as const } };
      const lists = [{ id: 'b1', name: 'Default Blocklist', rules: { software: [{ name: 'Acme' }] } }];
      // At the first check, and at the second, inside the transaction.
      for (const first of [true, false]) {
        vi.mocked(previewDefaultListChange).mockResolvedValueOnce({ fills: true, onAllowlist: false });
        vi.mocked(first ? listAnswersNotReady : listAnswersNotReadyUnderLock).mockResolvedValueOnce(notReady);
        mockLockedSelect(lists, vi.fn());
        const audit = vi.fn();
        expect(await approve({ audit })).toEqual(notReady);
        for (const spy of [readApproveFacts, audit, db.insert, db.update, cancelAutomaticUninstallsOfPolicies]) expect(spy).not.toHaveBeenCalled();
      }
    });

    it('a blocklist that already holds the title as approved: unchanged, and the answer reads allowed', async () => {
      mockLockedSelect([{ id: 'b1', name: 'Default Blocklist', rules: { software: [], approved: [{ name: 'Acme' }] } }], vi.fn());
      expect(await approve()).toEqual({ status: 200, body: { success: true, policyId: 'b1', approval: 'allowed' } });
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  it('approve that moves a title off the Default Blocklist cancels its queued automatic uninstalls (#8959)', async () => {
    mockLockedSelect([
      { id: 'p1', name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } },
      { id: 'b1', name: 'Default Blocklist', mode: 'blocklist', rules: { software: [{ name: 'Acme', autoRemove: true }] } },
    ], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    vi.mocked(cancelAutomaticUninstallsOfPolicies).mockImplementation(async (_scope, cancels) => cancels.map(({ policyId }) => (policyId === 'b1' ? 2 : 0)));
    const audit = vi.fn();

    await approveInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit });

    expect(cancelAutomaticUninstallsOfPolicies).toHaveBeenCalledWith({ orgId: ORG }, expect.arrayContaining([expect.objectContaining({ policyId: 'b1', names: ['Acme'] })]));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'software_policy.inventory_uninstalls_cancelled', resourceId: 'b1', details: expect.objectContaining({ cancelled: 2 }),
    }));
    vi.mocked(cancelAutomaticUninstallsOfPolicies).mockReset().mockImplementation(async (_scope, cancels) => cancels.map(() => 0));
  });

  it('never links or assigns an existing default-named config policy that runs code', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([{ id: 'p1', name: 'Default Blocklist', rules: { software: [] } }], forSpy);
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    configStored({ effective: [{ id: 'auto-link', featureType: 'automation' }], automations: [{ actions: [{ type: 'run_script', scriptId: 'script-1' }] }] });
    const insert = vi.mocked(db.insert).mockReturnValue(upserts());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result).toMatchObject({ status: 403, body: { code: expect.any(String) } });
      expect(db.update).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      // Drop any queued reads this case did not consume, so later cases start clean.
      for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
    }
  });

  it('never links or assigns an existing default-named config policy that carries a pam link (own or inherited)', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([{ id: 'p1', name: 'Default Blocklist', rules: { software: [] } }], forSpy);
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    configStored();
    pamLink.carries.mockResolvedValueOnce(true);
    const insert = vi.mocked(db.insert).mockReturnValue(upserts());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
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
      mockLockedSelect([{ id: 'p1', name: 'Default Blocklist', rules: { software: [] } }], vi.fn());
      vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
      configStored();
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
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ success: true, policyId: 'p1' });
      expect(result.body.defaultConfigPolicyLink).toBeUndefined();
      expect(insert).toHaveBeenCalledTimes(2); // the link and the org-level assignment
    });

    it('a person without it is refused, and nothing is saved', async () => {
      const insert = arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
        expect(result).toEqual({ status: 403, body: { error: expect.any(String), code: 'PAM_MANAGE_POLICY_REQUIRED' } });
        expect(db.update).not.toHaveBeenCalled();
        expect(insert).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('without MFA the answer names MFA', async () => {
      pamLink.authority.value = { ...WITH_PAM, mfaSatisfied: false };
      arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
        expect(result.body).toMatchObject({ code: 'MFA_REQUIRED' });
      } finally {
        warn.mockRestore();
      }
    });

    it('the assistant gets the same refusal', async () => {
      arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, actor: 'ai', audit: vi.fn() });
        expect(result).toEqual({ status: 403, body: { error: expect.any(String), code: 'PAM_MANAGE_POLICY_REQUIRED' } });
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('any other link failure undoes the whole write, and is reported', async () => {
    const savepoint = (dbModule as unknown as { savepoint: { rolledBack: number } }).savepoint;
    savepoint.rolledBack = 0;
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Blocklist' }]) }),
    } as any).mockImplementationOnce(() => { throw new Error('link boom'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const audit = vi.fn();
    try {
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Bad', actorUserId: USER, audit });
      expect(result).toEqual({ status: 503, body: { error: expect.stringContaining('nothing was saved') } });
      expect(savepoint.rolledBack).toBe(1);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(audit).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('stamps actorUserId and the actor kind on the software policy audit', async () => {
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Blocklist' }]) }),
    } as any);

    const result = await denyInventorySoftware({
      auth, orgId: ORG, softwareName: 'Bad', actorUserId: USER, actor: 'ai', audit: vi.fn(),
    });

    expect(result.status).toBe(201);
    expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'ai', actorId: USER, policyId: 'p-new', action: 'inventory_deny',
    }));
  });

  it('refuseForeignConfigLink: 409 and no write when the default config policy carries other links', async () => {
    mockLockedSelect([{ id: 'p1', name: 'Default Blocklist', rules: { software: [] } }], vi.fn());
    configStored({ links: [
      { featureType: 'software_policy', featurePolicyId: 'p1' },
      { featureType: 'patch', featurePolicyId: 'patch-1' },
    ] });
    const audit = vi.fn();

    const result = await denyInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit, refuseForeignConfigLink: true,
    });

    expect(result).toEqual({ status: 409, body: { error: FOREIGN_DEFAULT_CONFIG_LINK_ERROR } });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuseForeignConfigLink: 409 when the software_policy link points at another policy', async () => {
    mockLockedSelect([], vi.fn()); // no default blocklist yet
    configStored({ links: [{ featureType: 'software_policy', featurePolicyId: 'someone-elses' }] });

    const result = await denyInventorySoftware({
      auth, orgId: ORG, softwareName: 'Bad', actorUserId: USER, audit: vi.fn(), refuseForeignConfigLink: true,
    });

    expect(result.status).toBe(409);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('refuseForeignConfigLink: proceeds when the config policy holds only this flow\'s link', async () => {
    mockLockedSelect([{ id: 'p1', name: 'Default Blocklist', rules: { software: [{ name: 'Acme' }] } }], vi.fn());
    configStored({ links: [{ featureType: 'software_policy', featurePolicyId: 'p1' }] });
    vi.mocked(db.insert).mockReturnValue(upserts());

    const result = await denyInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn(), refuseForeignConfigLink: true,
    });

    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(db.update).not.toHaveBeenCalled(); // already denied, rules unchanged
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
    // The placement check runs inside the write's transaction, after the
    // organization's default-list lock; refused, nothing is locked or written.
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('approve of a denied title without an allowlist: from denied to approved on the blocklist, no link, audited', async () => {
    mockLockedSelect([{ id: 'b1', name: 'Default Blocklist', rules: { software: [{ name: 'Acme', autoRemove: true }] } }], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    vi.mocked(cancelAutomaticUninstallsOfPolicies).mockResolvedValueOnce([3]);
    const audit = vi.fn();

    // The assistant's call too: nothing is linked, so a default config policy with other settings does not matter.
    const result = await approveInventorySoftware({
      auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, actor: 'ai', refuseForeignConfigLink: true, audit,
    });

    expect(result).toEqual({
      status: 200, body: { success: true, policyId: 'b1', approval: 'allowed', uninstallsCancelled: 3 },
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(cancelAutomaticUninstallsOfPolicies).toHaveBeenCalledWith({ orgId: ORG }, [expect.objectContaining({ policyId: 'b1', names: ['Acme'] })]);
    expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'inventory_approve', policyId: 'b1', actor: 'ai',
      details: { softwareName: 'Acme', vendor: null, mode: 'blocklist', movedFromOtherList: true },
    }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'software_policy.inventory_approve', resourceId: 'b1' }));
  });

  it('#9635: overrides from the placement check ride on the success body', async () => {
    const overrides = [{ policyId: 'pw', name: 'MSP Blocklist', mode: 'blocklist', partnerWide: true, configPolicyId: 'c', configPolicyName: 'MSP', deviceCount: 3 }];
    vi.mocked(checkDefaultListPlacement).mockResolvedValueOnce({ ok: true, overrides });
    mockLockedSelect([], vi.fn());
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Blocklist' }]) }),
    } as any);
    configStored();
    vi.mocked(db.insert).mockReturnValue(upserts());

    const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Zoom', actorUserId: USER, audit: vi.fn() });

    expect(result).toEqual({ status: 201, body: { success: true, policyId: 'p-new', overrides } });
    expect(checkDefaultListPlacement).toHaveBeenCalledWith({
      orgId: ORG, mode: 'blocklist', policyName: 'Default Blocklist', configPolicyName: 'Default Blocklist Config',
    });
  });

  it('a batch writes one software_policy_audit row and one audit log row per changed title, with one batch id', async () => {
    mockLockedSelect([
      { id: 'a', name: 'Default Allowlist', rules: { software: [{ name: 'Same', permittedOnly: true }] } },
      { id: 'b', name: 'Default Blocklist', rules: { software: [{ name: 'Moved' }], approved: [{ name: 'Same' }] } },
    ], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    const audit = vi.fn();

    const outcome = await writeInventoryDefaultLists({
      auth, orgId: ORG, actorUserId: USER, audit, action: 'approve', batchId: 'batch-1',
      titles: [{ name: 'New', vendor: 'Acme' }, { name: 'Moved', vendor: null }, { name: 'Same', vendor: null }],
    });

    expect('results' in outcome && outcome.results.map((r) => r.outcome)).toEqual(['succeeded', 'succeeded', 'unchanged']);
    // Two changed titles: two rows in each trail, none for the unchanged one.
    expect(recordSoftwarePolicyAudit).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledTimes(2);
    for (const [row] of vi.mocked(recordSoftwarePolicyAudit).mock.calls) {
      expect(row).toMatchObject({ action: 'inventory_approve', policyId: 'a', details: { batchId: 'batch-1', permittedOnly: true } });
    }
    expect(vi.mocked(recordSoftwarePolicyAudit).mock.calls[1]![0].details).toMatchObject({
      softwareName: 'Moved', movedFromOtherList: true, alsoChanged: [{ id: 'b', name: 'Default Blocklist', mode: 'blocklist' }],
    });
    for (const [event] of audit.mock.calls) expect(event.details).toMatchObject({ batchId: 'batch-1' });
    // Both lists changed: one update each, whatever the number of titles.
    expect(db.update).toHaveBeenCalledTimes(2);
  });

  it('clear locks both default rows and reports cleared', async () => {
    const forSpy = vi.fn();
    mockLockedSelect([
      { id: 'a', name: 'Default Allowlist', mode: 'allowlist', rules: { software: [{ name: 'Acme' }] } },
      { id: 'b', name: 'Default Blocklist', mode: 'blocklist', rules: { software: [] } },
    ], forSpy);
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    const audit = vi.fn();

    const result = await clearInventorySoftware({
      auth, orgId: ORG, softwareName: 'acme', actorUserId: USER, audit,
    });

    expect(result).toEqual({ status: 200, body: { success: true, cleared: true, uninstallsCancelled: 0 } });
    expect(forSpy).toHaveBeenCalledWith('no key update');
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(expect.objectContaining({ actor: 'user', actorId: USER }));
    // Only an allowlist row changed: no blocklist uninstall to cancel.
    expect(cancelAutomaticUninstallsOfPolicies).not.toHaveBeenCalled();
  });

  it('clear from the Default Blocklist cancels its queued automatic uninstalls of the title (#8959)', async () => {
    mockLockedSelect([
      { id: 'a', name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } },
      { id: 'b', name: 'Default Blocklist', mode: 'blocklist', rules: { software: [{ name: 'Acme', autoRemove: true }] } },
    ], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);

    const result = await clearInventorySoftware({
      auth, orgId: ORG, softwareName: 'acme', actorUserId: USER, audit: vi.fn(),
    });

    expect(result.body).toMatchObject({ cleared: true });
    expect(cancelAutomaticUninstallsOfPolicies).toHaveBeenCalledWith({ orgId: ORG }, expect.arrayContaining([expect.objectContaining({ policyId: 'b', names: ['acme'] })]));
  });

  // #14794: the toast says how many automatic uninstalls the Clear cancelled.
  it('clear that takes a title off `denied` of the Default Allowlist cancels its queued automatic uninstalls', async () => {
    mockLockedSelect([
      { id: 'a', name: 'Default Allowlist', rules: { software: [{ name: 'Other' }], denied: [{ name: 'Acme', autoRemove: true }] } },
    ], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    vi.mocked(cancelAutomaticUninstallsOfPolicies).mockResolvedValueOnce([1]);
    const result = await clearInventorySoftware({ auth, orgId: ORG, softwareName: 'acme', actorUserId: USER, audit: vi.fn() });
    expect(result.body).toEqual({ success: true, cleared: true, uninstallsCancelled: 1 });
    expect(cancelAutomaticUninstallsOfPolicies).toHaveBeenCalledWith({ orgId: ORG }, [expect.objectContaining({ policyId: 'a', names: ['acme'] })]);
  });

  it('clear answers how many queued automatic uninstalls it cancelled', async () => {
    mockLockedSelect([
      { id: 'a', name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } },
      { id: 'b', name: 'Default Blocklist', mode: 'blocklist', rules: { software: [{ name: 'Acme', autoRemove: true }] } },
    ], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) } as any);
    vi.mocked(cancelAutomaticUninstallsOfPolicies).mockResolvedValueOnce([3]);

    const result = await clearInventorySoftware({
      auth, orgId: ORG, softwareName: 'acme', actorUserId: USER, audit: vi.fn(),
    });

    expect(result).toEqual({ status: 200, body: { success: true, cleared: true, uninstallsCancelled: 3 } });
  });
});

// Approving or blocking a title re-creates the org's default list link and
// org-level assignment. When that brings the default list's executable
// allow/deny rules back into force, the person needs pam.manage_policy.
describe('a write that adds a title to an armed Default Blocklist needs devices.execute and MFA', () => {
  const listWide = { enforceMode: true, remediationOptions: { autoUninstall: true } };
  const blocklist = (over: Record<string, unknown> = {}, software: unknown[] = [{ name: 'Zoom' }]) =>
    ({ id: 'b1', name: 'Default Blocklist', mode: 'blocklist', isActive: true, rules: { software }, ...listWide, ...over });
  const person = (mfa: boolean) => ({ scope: 'organization', orgId: ORG, user: { id: USER }, token: { mfa } }) as any;
  const params = (who: unknown) => ({ auth: who as any, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
  const locked = (row: unknown) => {
    mockLockedSelect([row], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    vi.mocked(db.insert).mockReturnValue(upserts());
    configStored();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    emptyReadsByDefault();
    caller.permissions = { permissions: [{ resource: 'devices', action: 'write' }] };
  });
  afterEach(() => { caller.permissions = undefined; });

  it.each<[string, Array<{ resource: string; action: string }>, boolean, string]>([
    ['without devices.execute', [{ resource: 'devices', action: 'write' }], true, 'ARM_REMOVE_EXECUTE_DENIED'],
    ['without MFA', [{ resource: 'devices', action: 'execute' }], false, 'MFA_REQUIRED'],
  ])('deny %s is 403 and writes nothing', async (_label, permissions, mfa, code) => {
    caller.permissions = { permissions };
    locked(blocklist());
    const input = params(person(mfa));
    const result = await denyInventorySoftware(input);
    expect(result).toMatchObject({ status: 403, body: { code } });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(recordSoftwarePolicyAudit).not.toHaveBeenCalled();
    expect(input.audit).not.toHaveBeenCalled();
  });

  it('deny with both is saved', async () => {
    caller.permissions = { permissions: [{ resource: 'devices', action: 'execute' }] };
    locked(blocklist());
    expect((await denyInventorySoftware(params(person(true)))).status).toBe(200);
    expect(db.update).toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, unknown[]?]>([
    ['the option is off', { remediationOptions: null }],
    ['enforcement is off', { enforceMode: false }],
    ['the title is on the list already', {}, [{ name: 'acme' }]],
  ])('deny needs neither when %s', async (_label, over, software) => {
    locked(blocklist(over, software));
    expect((await denyInventorySoftware(params(person(false)))).status).toBe(200);
  });

  it('a list that is switched off is refused, whoever asks', async () => {
    locked(blocklist({ isActive: false }));
    expect(await denyInventorySoftware(params(person(false)))).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DEFAULT_LIST_OFF' } });
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('a write that takes a title off an armed Default Allowlist needs devices.execute and MFA', () => {
  const allowlist = (over: Record<string, unknown> = {}, software: unknown[] = [{ name: 'Acme', permittedOnly: true }, { name: 'Zoom' }]) => ({
    id: 'a1', name: 'Default Allowlist', mode: 'allowlist', isActive: true, enforceMode: true,
    remediationOptions: { autoUninstall: true }, rules: { software, allowUnknown: false }, ...over,
  });
  const person = (mfa: boolean) => ({ scope: 'organization', orgId: ORG, user: { id: USER }, token: { mfa } }) as any;
  const params = (who: unknown) => ({ auth: who as any, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
  // Clear re-links nothing, so it reads no config policy.
  const locked = (row: unknown, relinks = false) => {
    mockLockedSelect([row], vi.fn());
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: () => Promise.resolve([{ id: 'b1', name: 'Default Blocklist' }]),
        onConflictDoUpdate: () => ({ returning: () => Promise.resolve([]) }),
        onConflictDoNothing: () => ({ returning: () => Promise.resolve([]) }),
      }),
    } as any);
    if (relinks) configStored();
  };
  const EXECUTE = [{ resource: 'devices', action: 'execute' }];
  const WRITE = [{ resource: 'devices', action: 'write' }];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    emptyReadsByDefault();
  });
  afterEach(() => { caller.permissions = undefined; });

  it.each([['deny', denyInventorySoftware], ['clear', clearInventorySoftware]] as const)(
    '%s is refused without devices.execute and without MFA, and saved with both',
    async (label, write) => {
      for (const [permissions, mfa, code] of [[WRITE, true, 'ARM_REMOVE_EXECUTE_DENIED'], [EXECUTE, false, 'MFA_REQUIRED']] as const) {
        vi.mocked(db.select).mockReset();
        emptyReadsByDefault();
        caller.permissions = { permissions };
        locked(allowlist(), label === 'deny');
        const input = params(person(mfa));
        expect(await write(input)).toMatchObject({ status: 403, body: { code } });
        expect(db.update).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
        expect(recordSoftwarePolicyAudit).not.toHaveBeenCalled();
        expect(input.audit).not.toHaveBeenCalled();
      }
      vi.mocked(db.select).mockReset();
      emptyReadsByDefault();
      caller.permissions = { permissions: EXECUTE };
      locked(allowlist(), label === 'deny');
      expect([200, 201]).toContain((await write(params(person(true)))).status);
      expect(db.update).toHaveBeenCalled();
    },
  );

  it('an agent or flow run is refused, whatever the person may do', async () => {
    caller.permissions = { permissions: EXECUTE };
    locked(allowlist());
    const run = { ...person(true), principal: { kind: 'ai_agent' } };
    expect(await clearInventorySoftware(params(run))).toMatchObject({ status: 403, body: { code: 'ARM_REMOVE_EXECUTE_DENIED' } });
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, unknown[]?]>([
    ['the option is off', { remediationOptions: null }],
    ['the list is not enforced', { enforceMode: false }],
    ['the list allows unknown software', { rules: { software: [{ name: 'Acme' }], allowUnknown: true } }],
    ['another rule still allows the title', {}, [{ name: 'Acme' }, { name: 'Ac*' }]],
    ['the title is not on the list', {}, [{ name: 'Zoom' }]],
  ])('clear needs neither when %s', async (_label, over, software) => {
    caller.permissions = { permissions: WRITE };
    locked(software ? allowlist(over, software) : allowlist(over));
    expect((await clearInventorySoftware(params(person(false)))).status).toBe(200);
  });

  it.each([['deny', denyInventorySoftware], ['clear', clearInventorySoftware]] as const)(
    '%s of the only title such a list permits is a 400 and writes nothing',
    async (label, write) => {
      caller.permissions = { permissions: EXECUTE };
      locked(allowlist({}, [{ name: 'Acme' }]), label === 'deny');
      const input = params(person(true));
      expect(await write(input)).toMatchObject({ status: 400, body: { code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY' } });
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(input.audit).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['automatic uninstall is off', { remediationOptions: null }],
    ['the list is not enforced', { enforceMode: false }],
    ['the list allows unknown software', { rules: { software: [{ name: 'Acme' }], allowUnknown: true } }],
  ])('clear of the only title is saved when %s', async (_label, over) => {
    caller.permissions = { permissions: WRITE };
    locked(allowlist(over, [{ name: 'Acme' }]));
    expect((await clearInventorySoftware(params(person(false)))).status).toBe(200);
  });

  it('approve needs neither: the list uninstalls less', async () => {
    caller.permissions = { permissions: WRITE };
    locked(allowlist({}, [{ name: 'Zoom' }]), true);
    expect((await approveInventorySoftware(params(person(false)))).status).toBe(200);
    expect(db.update).toHaveBeenCalled();
    vi.mocked(db.select).mockReset(); // the reads of a re-link, which an Approve does not make
  });
});

describe('inventory deny re-link and executable rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    execRules.brings.mockReset().mockResolvedValue(false);
    execRules.refusal.mockReset().mockResolvedValue(null);
  });

  it.each([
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
    ['deny', denyInventorySoftware, 'blocklist', 'Default Blocklist', 'Default Blocklist Config'],
  ] as const)('%s judges the executable rules again on the locked default list row, before any write', async (_label, write, mode, name, configName) => {
    // The list carried no executable rules in force when first read; by the
    // time its row is locked, they are (a concurrent edit committed between).
    emptyReadsByDefault();
    const order: string[] = [];
    const forSpy = vi.fn(async () => {
      order.push('lock');
      return [{ id: 'p1', name, mode, isActive: true, rules: { software: [] } }];
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: () => ({ for: forSpy }) }) }),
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
      values: () => ({ returning: () => Promise.resolve([{ id: 'p-new', name: 'Default Blocklist' }]) }),
    } as any);
    configStored();
    vi.mocked(db.insert).mockReturnValue(upserts());
    const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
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
describe('deny and a default list that uninstalls by itself', () => {
  const EXECUTE = [{ resource: 'devices', action: 'execute' }];
  const WRITE = [{ resource: 'devices', action: 'write' }];
  const person = (mfa: boolean) => ({ scope: 'organization', orgId: ORG, user: { id: USER }, token: { mfa } }) as any;
  const params = (who: unknown) => ({ auth: who as any, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });

  beforeEach(() => {
    vi.clearAllMocks();
    emptyReadsByDefault();
    execRules.brings.mockReset().mockResolvedValue(false);
    execRules.refusal.mockReset().mockResolvedValue(null);
    execRules.inForce.mockReset().mockResolvedValue(false);
    changes.listBrings.mockReset().mockResolvedValue('uninstall');
    changes.inForce.mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    caller.permissions = undefined;
    changes.listBrings.mockReset().mockResolvedValue(null);
    changes.inForce.mockReset().mockResolvedValue(null);
    pamLink.authority.value = { scriptsExecute: false, pamManagePolicy: false, mfaSatisfied: true, canAccessOrg: () => true };
    for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
  });

  it.each([
    ['deny', denyInventorySoftware, 'blocklist', 'Default Blocklist'],
  ] as const)('%s that links or assigns it again is refused before any write without devices.execute and without MFA', async (_label, write, mode, name) => {
    for (const [permissions, mfa, code] of [[WRITE, true, 'ARM_REMOVE_EXECUTE_DENIED'], [EXECUTE, false, 'MFA_REQUIRED']] as const) {
      caller.permissions = { permissions };
      expect(await write(params(person(mfa)))).toMatchObject({ status: 403, body: { code } });
    }
    caller.permissions = { permissions: EXECUTE };
    expect(await write(params({ ...person(true), principal: { kind: 'ai_agent' } })))
      .toMatchObject({ status: 403, body: { code: 'ARM_REMOVE_EXECUTE_DENIED' } });
    expect(changes.listBrings).toHaveBeenCalledWith(ORG, mode, name, `${name} Config`);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a list that installs software by itself is refused the same way, with a refusal of its own', async () => {
    changes.listBrings.mockResolvedValue('install');
    for (const [permissions, mfa, code] of [[WRITE, true, 'DEVICES_EXECUTE_REQUIRED'], [EXECUTE, false, 'MFA_REQUIRED']] as const) {
      caller.permissions = { permissions };
      expect(await denyInventorySoftware(params(person(mfa)))).toMatchObject({ status: 403, body: { code } });
    }
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('the re-link is judged again on what it wrote, and rolled back without the right', async () => {
    const savepoint = (dbModule as unknown as { savepoint: { rolledBack: number } }).savepoint;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    changes.listBrings.mockResolvedValue(null);
    try {
      for (const [change, authority, code] of [
        ['uninstall', { devicesExecute: false, mfaSatisfied: true }, 'ARM_REMOVE_EXECUTE_DENIED'],
        ['install', { devicesExecute: false, mfaSatisfied: true }, 'DEVICES_EXECUTE_REQUIRED'],
        ['uninstall', { devicesExecute: true, mfaSatisfied: false }, 'MFA_REQUIRED'],
        ['install', { devicesExecute: true, mfaSatisfied: true }, null],
      ] as const) {
        changes.inForce.mockResolvedValue(change);
        savepoint.rolledBack = 0;
        pamLink.authority.value = { scriptsExecute: false, pamManagePolicy: false, canAccessOrg: () => true, ...authority } as any;
        mockLockedSelect([{ id: 'p1', name: 'Default List', rules: { software: [] } }], vi.fn());
        vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
        configStored();
        vi.mocked(db.insert).mockReturnValue(upserts({ link: true }));
        const result = await denyInventorySoftware(params(person(true)));
        if (code) expect(result).toMatchObject({ status: 403, body: { code } });
        else expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
        expect(savepoint.rolledBack).toBe(code ? 1 : 0);
      }
      expect(changes.inForce).toHaveBeenCalledWith('p1');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the re-link judges what it wrote', () => {
  const NO_PAM = { scriptsExecute: false, pamManagePolicy: false, mfaSatisfied: true, canAccessOrg: () => true };
  const WITH_PAM = { ...NO_PAM, pamManagePolicy: true };
  const savepoint = (dbModule as unknown as { savepoint: { rolledBack: number } }).savepoint;

  /** An existing default list and default config policy; the pre-write check saw the link in place. */
  function arrange(written: { link?: boolean; assignment?: boolean }, rulesInForce: boolean) {
    mockLockedSelect([{ id: 'p1', name: 'Default List', rules: { software: [] } }], vi.fn());
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    configStored();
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
  ])('refused and rolled back when %s and the rules are in force', async (_label, written) => {
    arrange(written, true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result).toEqual({ status: 403, body: { error: expect.any(String), code: 'PAM_MANAGE_POLICY_REQUIRED' } });
      expect(savepoint.rolledBack).toBe(1);
      expect(execRules.inForce).toHaveBeenCalledWith('p1');
      expect(captureException).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('AI deny: refused and rolled back the same way', async () => {
    arrange({ assignment: true }, true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await denyInventorySoftware({
        auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, actor: 'ai', audit: vi.fn(),
      });
      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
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
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result.body).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(savepoint.rolledBack).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('a database error before the link\'s own writes undoes the rule too, and is caught outside the savepoint (#14718)', async () => {
    arrange({}, false);
    vi.mocked(db.insert).mockImplementation(() => { throw new Error('statement failed'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
      expect(result).toEqual({ status: 503, body: { error: expect.stringContaining('nothing was saved') } });
      expect(savepoint.rolledBack).toBe(1);
      expect(captureException).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  it('a list that is in force already is neither linked, assigned nor judged again', async () => {
    arrange({}, true);
    denial.lock.mockResolvedValueOnce(false);
    const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(db.insert).not.toHaveBeenCalled();
    expect(pamLink.carries).not.toHaveBeenCalled();
    expect(denial.again).not.toHaveBeenCalled();
  });

  it('a state that changed during the write is judged once more, then refused', async () => {
    const { DenialStateChangedError } = await import('./softwareInventoryDenial');
    const audit = vi.fn();
    denial.again.mockRejectedValueOnce(new DenialStateChangedError());
    configStored({ lists: [{ id: 'p1', name: 'Default Blocklist', mode: 'blocklist', isActive: true, rules: { software: [] } }] });
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    expect((await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit })).status).toBe(200);
    expect(savepoint.rolledBack).toBe(1);
    expect(audit).toHaveBeenCalledTimes(1); // only the write that stayed

    denial.again.mockRejectedValueOnce(new DenialStateChangedError()).mockRejectedValueOnce(new DenialStateChangedError());
    expect(await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit }))
      .toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } });
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('a person with pam.manage_policy and MFA re-links it', async () => {
    pamLink.authority.value = WITH_PAM;
    arrange({ link: true, assignment: true }, true);
    const result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(savepoint.rolledBack).toBe(0);
  });

  it('nothing new written, or rules not in force: no permission asked', async () => {
    arrange({}, true);
    let result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(execRules.inForce).not.toHaveBeenCalled();

    arrange({ link: true, assignment: true }, false);
    result = await denyInventorySoftware({ auth, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn() });
    expect(result).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(savepoint.rolledBack).toBe(0);
  });
});

// The default config policy is found by name and assigned to the whole
// organization. A new assignment runs the same checks as the assignment routes
// (checkAddArming) over the policy's links in effect, own or inherited, inside
// the savepoint that holds the link and assignment writes, so a refusal rolls
// both back.
describe('the re-link runs the assignment checks', () => {
  const EXECUTE = { permissions: [{ resource: 'devices', action: 'execute' }] };
  const WRITE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }] };
  const withMfa = { ...auth, user: { id: USER }, token: { mfa: true } } as any;
  const savepoint = (dbModule as unknown as { savepoint: { rolledBack: number } }).savepoint;
  let warn: ReturnType<typeof vi.spyOn>;

  const FEATURES: Array<[string, { featureType: string; inlineSettings: unknown }, string]> = [
    ['vendor updates', {
      featureType: 'oem_updates',
      inlineSettings: {
        version: 1, enabled: true,
        schedule: { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 4 },
        catchUpNights: 7, reboot: 'overnight',
        vendors: { dell: { enabled: true, categories: { driver: true }, blockedUpdateIds: [] } },
      },
    }, 'oem_updates_execute_required'],
    ['HP warranty collection', {
      featureType: 'warranty',
      inlineSettings: {
        hpCmsl: { enabled: true, consent: { acceptedByUserId: USER, acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID } },
      },
    }, 'HP_CMSL_EXECUTE_REQUIRED'],
    ['a security agent', {
      featureType: 'security_agents',
      inlineSettings: { version: 1, agents: [{ vendor: 'huntress', enabled: true }] },
    }, 'security_agents_execute_required'],
    ['BitLocker suspension before restarts', {
      featureType: 'patch',
      inlineSettings: { rebootPolicy: 'always', rebootSuspendBitLocker: true },
    }, 'patch_bitlocker_execute_required'],
  ];

  /** An existing default list and default config policy; `inherited` puts the link on its parent. */
  function arrange(
    link: { featureType: string; inlineSettings: unknown },
    written: { link?: boolean; assignment?: boolean },
    inherited = false,
  ) {
    mockLockedSelect([{ id: 'p1', name: 'Default List', rules: { software: [] } }], vi.fn());
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: () => Promise.resolve() }) } as any);
    // An assignment that the write finds missing is missing for the check before it too.
    configStored({ config: { id: 'cfg-1', parentPolicyId: inherited ? 'parent-1' : null }, assigned: !written.assignment });
    policyLinks.byPolicy = inherited ? { 'parent-1': [link] } : { 'cfg-1': [link] };
    vi.mocked(db.insert).mockReturnValue(upserts(written));
  }
  const deny = (over: Record<string, unknown> = {}) => denyInventorySoftware({
    auth: withMfa, orgId: ORG, softwareName: 'Acme', actorUserId: USER, audit: vi.fn(), ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    emptyReadsByDefault();
    savepoint.rolledBack = 0;
    execRules.inForce.mockReset().mockResolvedValue(false);
    caller.permissions = WRITE_ONLY;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    caller.permissions = undefined;
    policyLinks.byPolicy = {};
    for (const fn of [db.select, db.insert, db.update]) vi.mocked(fn).mockReset();
  });

  describe.each(FEATURES)('%s', (_name, link, code) => {
    it.each([['own', false], ['inherited', true]])(
      '%s link: refused without devices.execute before anything is written, and the answer says why',
      async (_label, inherited) => {
        arrange(link, { assignment: true }, inherited);
        const result = await deny();
        expect(result).toMatchObject({ status: 403, body: { code, error: expect.stringMatching(/whole organization/) } });
        expect(db.update).not.toHaveBeenCalled();
        expect(denial.judge).not.toHaveBeenCalled(); // no question about a change the person may not make
        expect(savepoint.rolledBack).toBe(1);
      },
    );

    it('without MFA the answer names MFA', async () => {
      caller.permissions = EXECUTE;
      arrange(link, { assignment: true });
      const result = await deny({ auth: { ...withMfa, token: { mfa: false } } });
      expect(result.body).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(savepoint.rolledBack).toBe(1);
    });

    it.each([['own', false], ['inherited', true]])('a person with devices.execute and MFA assigns it (%s link)', async (_label, inherited) => {
      caller.permissions = EXECUTE;
      arrange(link, { assignment: true }, inherited);
      expect(await deny()).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
      expect(savepoint.rolledBack).toBe(0);
    });

    it('AI: refused even for a person with devices.execute and MFA', async () => {
      caller.permissions = EXECUTE;
      arrange(link, { assignment: true });
      const result = await deny({ actor: 'ai' });
      expect(result).toMatchObject({ status: 403, body: { code } });
      expect(savepoint.rolledBack).toBe(1);
    });

    it.each([
      ['the assignment was already in place', { link: true }],
      ['nothing was written', {}],
    ])('not judged when %s: it was already in effect there', async (_label, written) => {
      arrange(link, written);
      expect(await deny()).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
      expect(savepoint.rolledBack).toBe(0);
    });
  });

  it('a parent that is set but cannot be read is refused', async () => {
    arrange(FEATURES[0]![1], { assignment: true }, true);
    policyLinks.byPolicy = {};
    stored.parentReadable = false;
    const result = await deny();
    expect(result.body).toMatchObject({ code: 'HP_CMSL_EXECUTE_REQUIRED' });
    expect(savepoint.rolledBack).toBe(1);
  });

  it('a policy that carries none of them is assigned without devices.execute', async () => {
    arrange({ featureType: 'patch', inlineSettings: { rebootPolicy: 'never' } }, { assignment: true });
    expect(await deny()).toEqual({ status: 200, body: { success: true, policyId: 'p1' } });
    expect(savepoint.rolledBack).toBe(0);
  });
});
