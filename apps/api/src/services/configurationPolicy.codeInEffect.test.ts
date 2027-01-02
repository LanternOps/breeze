import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Putting a configuration policy into effect on devices it did not reach before
 * (assigning it, raising an assignment's precedence or widening its filters,
 * activating it, or removing a child's own link so its parent's applies) needs
 * the same authority as authoring the code the policy already carries: an
 * automation that runs a script or a command, or a compliance remediation
 * script, needs scripts:execute and access to each script; a software
 * deployment needs devices:execute and MFA. A policy that runs no code needs
 * nothing extra. A narrowing write is gated only for the code of the policy it
 * hands the devices to (the last describe below).
 */

// The order of the row locks is checked against Postgres (configPolicyChangeLockOrder.integration.test.ts).
vi.mock('./configPolicyRowLock', () => ({ lockConfigPolicies: vi.fn(async () => undefined) }));
// This suite pins other checks; the PAM in-effect check is pinned in
// configurationPolicy.pamInEffect.test.ts.
vi.mock('./configPolicyPamLink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyPamLink')>()),
  assertPamInEffectChangeAuthorized: vi.fn(async () => undefined),
}));
const { executableRulesInForceMock } = vi.hoisted(() => ({ executableRulesInForceMock: vi.fn() }));
vi.mock('./configPolicyExecutableRules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyExecutableRules')>()),
  softwarePolicyExecutableRulesInForce: executableRulesInForceMock,
}));
vi.mock('./configPolicyAutomaticSoftwareChange', () => ({
  softwarePolicyChangeInForce: vi.fn(async () => null),
  parentPolicySoftwareChange: vi.fn(async () => null),
  defaultListLinkSoftwareChange: vi.fn(async () => null),
}));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runAfterDbContextExit: vi.fn(),
  runAfterDbContextCommit: vi.fn(),
}));

import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyComplianceRules,
  configPolicyEffectiveFeatureLinks,
  configPolicyFeatureLinks,
  configurationPolicies,
  organizations,
  scripts,
  sites,
} from '../db/schema';
import {
  assignPolicy,
  deleteConfigPolicy,
  removeFeatureLink,
  unassignPolicy,
  updateAssignment,
  updateConfigPolicy,
  updateFeatureLink,
} from './configurationPolicy';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const POLICY = '33333333-3333-4333-8333-333333333333';
const PARENT = '44444444-4444-4444-8444-444444444444';
const SITE = '55555555-5555-4555-8555-555555555555';
const SCRIPT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCRIPT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AUTOMATION_LINK = 'c1111111-1111-4111-8111-111111111111';
const COMPLIANCE_LINK = 'c2222222-2222-4222-8222-222222222222';

type Authority = {
  scriptsExecute: boolean;
  devicesExecute?: boolean;
  mfaSatisfied?: boolean;
  canAccessOrg: (orgId: string) => boolean;
};

const author = (overrides: Partial<Authority> = {}): Authority => ({
  scriptsExecute: true,
  devicesExecute: true,
  mfaSatisfied: true,
  canAccessOrg: (orgId: string) => orgId === ORG_A,
  ...overrides,
});

/**
 * Rows each table returns, keyed by the table object. A value that is a list of
 * result sets is consumed one set per read (the last one repeats).
 */
let tables: Map<unknown, unknown[][]>;
const writes: { insert: unknown[]; update: unknown[]; delete: unknown[] } = { insert: [], update: [], delete: [] };
/** Without the time an edit notes on the policy itself. */
const assignmentUpdates = () => writes.update.filter((write) => (write as { table: unknown }).table === configPolicyAssignments);

function rowsFor(table: unknown): unknown[] {
  const sets = tables.get(table);
  if (!sets || sets.length === 0) return [];
  return sets.length > 1 ? sets.shift()! : sets[0]!;
}

function fakeExecutor(): any {
  return {
    // A select that names its fields gets only those keys back, so a caller
    // that leaves a field out of its read is seen to.
    select: vi.fn((fields?: Record<string, unknown>) => {
      let table: unknown;
      const chain: any = {};
      chain.from = vi.fn((t: unknown) => { table = t; return chain; });
      chain.innerJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => {
        const stored = rowsFor(table);
        const rows = fields
          ? stored.map((row) => Object.fromEntries(Object.keys(fields)
            .filter((key) => key in (row as object))
            .map((key) => [key, (row as Record<string, unknown>)[key]])))
          : stored;
        const result: any = Promise.resolve(rows);
        // updateFeatureLink reads its link with .limit(1).for('update').
        result.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
        result.for = vi.fn(() => Promise.resolve(rows));
        return result;
      });
      return chain;
    }),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((values: unknown) => {
        writes.insert.push({ table, values });
        const returning = vi.fn().mockResolvedValue([{ id: 'assignment-1', ...(values as object) }]);
        return { onConflictDoNothing: vi.fn(() => ({ returning })), returning };
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: unknown) => ({
        where: vi.fn(() => {
          writes.update.push({ table, values });
          return { returning: vi.fn().mockResolvedValue([{ id: 'row-1', ...(values as object) }]) };
        }),
      })),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn(() => {
        writes.delete.push({ table });
        const result: any = Promise.resolve([]);
        result.returning = vi.fn().mockResolvedValue([{ id: AUTOMATION_LINK, featureType: 'automation', configPolicyId: POLICY }]);
        return result;
      }),
    })),
  };
}

let executor: any;

function carries(links: Array<{ id: string; featureType: string }>, opts: {
  automations?: Array<{ actions: unknown[] }>;
  compliance?: Array<{ remediationScriptId?: string | null; rules?: unknown }>;
} = {}) {
  tables.set(configPolicyEffectiveFeatureLinks, [links]);
  tables.set(configPolicyAutomations, [opts.automations ?? []]);
  tables.set(configPolicyComplianceRules, [opts.compliance ?? []]);
}

const runScript = (scriptId = SCRIPT_A) => ({ actions: [{ type: 'run_script', scriptId }] });
const runCommand = { actions: [{ type: 'execute_command', command: 'net stop spooler' }] };
const deploySoftware = { actions: [{ type: 'deploy_software', catalogId: 'd0000000-0000-4000-8000-000000000001' }] };
const notifyOnly = { actions: [{ type: 'create_alert', severity: 'low', title: 'Heads up' }] };

beforeEach(() => {
  vi.clearAllMocks();
  executableRulesInForceMock.mockResolvedValue(false);
  tables = new Map();
  writes.insert = []; writes.update = []; writes.delete = [];
  tables.set(scripts, [[
    { id: SCRIPT_A, orgId: ORG_A, isSystem: false },
    { id: SCRIPT_B, orgId: ORG_B, isSystem: false },
  ]]);
  executor = fakeExecutor();
  for (const key of ['select', 'insert', 'update', 'delete'] as const) {
    vi.mocked(db[key]).mockImplementation(executor[key]);
  }
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(executor));
});

const assignmentInserts = () => writes.insert.filter((w: any) => w.table === configPolicyAssignments);

describe('assigning a policy', () => {
  it.each([
    ['runs a script', [runScript()]],
    ['runs a command', [runCommand]],
  ])('that %s is refused without scripts:execute, and when the caller passes no authority', async (_label, automations) => {
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, {
      codeAuthority: author({ scriptsExecute: false }),
    })).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED', status: 403 });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1'))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(assignmentInserts()).toHaveLength(0);
  });

  it('that inherits a script from its parent is refused the same way', async () => {
    // The effective view returns the parent's link for a child that has none of its own.
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [runScript()] });
    await expect(assignPolicy(POLICY, 'organization', ORG_A, 0, 'user-1', undefined, undefined, db, {
      codeAuthority: author({ scriptsExecute: false }),
    })).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(assignmentInserts()).toHaveLength(0);
  });

  it('that runs a script the caller cannot reach is refused', async () => {
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [runScript(SCRIPT_B)] });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, { codeAuthority: author() }))
      .rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
    expect(assignmentInserts()).toHaveLength(0);
  });

  it('that names a compliance remediation script is refused without scripts:execute', async () => {
    carries([{ id: COMPLIANCE_LINK, featureType: 'compliance' }], {
      compliance: [{ remediationScriptId: SCRIPT_A, rules: [{ type: 'service_check' }] }],
    });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, {
      codeAuthority: author({ scriptsExecute: false }),
    })).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(assignmentInserts()).toHaveLength(0);
  });

  it('that deploys software needs devices:execute and the second factor', async () => {
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [deploySoftware] });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, {
      codeAuthority: author({ devicesExecute: false }),
    })).rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, {
      codeAuthority: author({ mfaSatisfied: false }),
    })).rejects.toMatchObject({ code: 'MFA_REQUIRED' });
    expect(assignmentInserts()).toHaveLength(0);
  });

  it('that carries code is stored for a caller with the authority', async () => {
    carries([
      { id: AUTOMATION_LINK, featureType: 'automation' },
      { id: COMPLIANCE_LINK, featureType: 'compliance' },
    ], { automations: [runScript(), deploySoftware], compliance: [{ remediationScriptId: SCRIPT_A, rules: [] }] });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1', undefined, undefined, db, { codeAuthority: author() }))
      .resolves.toMatchObject({ id: 'assignment-1' });
    expect(assignmentInserts()).toHaveLength(1);
  });

  it('that runs no code needs no extra authority, also from a caller that passes none', async () => {
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [notifyOnly] });
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1')).resolves.toMatchObject({ id: 'assignment-1' });
    carries([]);
    await expect(assignPolicy(POLICY, 'site', SITE, 0, 'user-1')).resolves.toMatchObject({ id: 'assignment-1' });
    expect(assignmentInserts()).toHaveLength(2);
  });
});

describe('editing an assignment', () => {
  const existing = { id: 'assignment-1', configPolicyId: POLICY, level: 'site', targetId: SITE, priority: 5, roleFilter: ['server'], osFilter: null };
  beforeEach(() => {
    tables.set(configPolicyAssignments, [[existing]]);
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [runScript()] });
  });
  const noScripts = { codeAuthority: author({ scriptsExecute: false }) };

  it('raising its precedence (a lower priority number) is gated', async () => {
    await expect(updateAssignment('assignment-1', POLICY, { priority: 1 }, db, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(writes.update).toHaveLength(0);
  });

  it('removing or widening a filter is gated', async () => {
    await expect(updateAssignment('assignment-1', POLICY, { roleFilter: null }, db, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(updateAssignment('assignment-1', POLICY, { roleFilter: ['server', 'workstation'] }, db, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(writes.update).toHaveLength(0);
  });

  it('swapping a filter value for another is gated', async () => {
    await expect(updateAssignment('assignment-1', POLICY, { roleFilter: ['workstation'] }, db, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(writes.update).toHaveLength(0);
  });

  it.each([
    ['dropping', null],
    ['adding a value to', ['windows', 'macos']],
  ])('%s an operating system filter is gated', async (_label, osFilter) => {
    tables.set(configPolicyAssignments, [[{ ...existing, osFilter: ['windows'] }]]);
    await expect(updateAssignment('assignment-1', POLICY, { osFilter }, db, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(writes.update).toHaveLength(0);
  });

  it('removing one value of a filter is not gated', async () => {
    tables.set(configPolicyAssignments, [[{ ...existing, roleFilter: ['server', 'workstation'] }]]);
    await expect(updateAssignment('assignment-1', POLICY, { roleFilter: ['server'] }, db, noScripts))
      .resolves.toMatchObject({ changed: true });
    expect(assignmentUpdates()).toHaveLength(1);
  });

  it('lowering its precedence or narrowing a filter is not gated', async () => {
    await expect(updateAssignment('assignment-1', POLICY, { priority: 9 }, db, noScripts))
      .resolves.toMatchObject({ changed: true });
    await expect(updateAssignment('assignment-1', POLICY, { osFilter: ['windows'] }, db, noScripts))
      .resolves.toMatchObject({ changed: true });
    expect(assignmentUpdates()).toHaveLength(2);
  });

  it('a widening edit is stored for a caller with the authority', async () => {
    await expect(updateAssignment('assignment-1', POLICY, { priority: 1, roleFilter: null }, db, { codeAuthority: author() }))
      .resolves.toMatchObject({ changed: true });
    expect(assignmentUpdates()).toHaveLength(1);
  });
});

describe('activating a policy', () => {
  const auth: any = { scope: 'organization', orgId: ORG_A, partnerId: null, accessibleOrgIds: [ORG_A], canAccessOrg: (o: string) => o === ORG_A, orgCondition: () => undefined, user: { id: 'user-1' } };
  const policyRow = (status: string) => ({ id: POLICY, orgId: ORG_A, partnerId: null, status, name: 'P' });

  it('that carries code is refused without the authority', async () => {
    tables.set(configurationPolicies, [[policyRow('inactive')]]);
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [runCommand] });
    await expect(updateConfigPolicy(POLICY, { status: 'active' }, auth, db, { codeAuthority: author({ scriptsExecute: false }) }))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(updateConfigPolicy(POLICY, { status: 'active' }, auth))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(writes.update).toHaveLength(0);
  });

  it('that carries code is activated for a caller with the authority', async () => {
    tables.set(configurationPolicies, [[policyRow('archived')]]);
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [runCommand] });
    await expect(updateConfigPolicy(POLICY, { status: 'active' }, auth, db, { codeAuthority: author() }))
      .resolves.toMatchObject({ status: 'active' });
    expect(writes.update).toHaveLength(1);
  });

  it('deactivating, renaming, or re-saving an active policy is not gated', async () => {
    carries([{ id: AUTOMATION_LINK, featureType: 'automation' }], { automations: [runCommand] });
    tables.set(configurationPolicies, [[policyRow('active')]]);
    await expect(updateConfigPolicy(POLICY, { status: 'inactive' }, auth)).resolves.toBeTruthy();
    await expect(updateConfigPolicy(POLICY, { name: 'Renamed' }, auth)).resolves.toBeTruthy();
    await expect(updateConfigPolicy(POLICY, { status: 'active' }, auth)).resolves.toBeTruthy();
    expect(writes.update).toHaveLength(3);
  });

  it('a policy that runs no code activates with no extra authority', async () => {
    tables.set(configurationPolicies, [[policyRow('inactive')]]);
    carries([]);
    await expect(updateConfigPolicy(POLICY, { status: 'active' }, auth)).resolves.toMatchObject({ status: 'active' });
  });
});

describe('removing a child\'s own link so its parent\'s applies', () => {
  const ownLink = { id: AUTOMATION_LINK, configPolicyId: POLICY, featureType: 'automation', featurePolicyId: null, inlineSettings: { items: [] } };
  const PARENT_LINK = 'c3333333-3333-4333-8333-333333333333';

  function child(parentPolicyId: string | null, parentAutomations: Array<{ actions: unknown[] }>) {
    // The row being removed, then the parent's link of the same type (its effective links).
    tables.set(configPolicyFeatureLinks, [[ownLink]]);
    tables.set(configPolicyEffectiveFeatureLinks, [[{ id: PARENT_LINK, featureType: 'automation' }]]);
    tables.set(configurationPolicies, [[{ id: POLICY, parentPolicyId }]]);
    // Reads of the automations table: the retired-history probe (none), then the parent's automations.
    tables.set(configPolicyAutomations, [[], parentAutomations]);
  }

  it('is refused when the parent\'s link runs code the caller may not author', async () => {
    child(PARENT, [runScript()]);
    await expect(removeFeatureLink(AUTOMATION_LINK, POLICY, { codeAuthority: author({ scriptsExecute: false }) }))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(writes.delete).toHaveLength(0);
  });

  it('goes ahead for a caller with the authority', async () => {
    child(PARENT, [runScript()]);
    await expect(removeFeatureLink(AUTOMATION_LINK, POLICY, { codeAuthority: author() })).resolves.toMatchObject({ kept: false });
    expect(writes.delete).toHaveLength(1);
  });

  it('is not gated when the policy has no parent, or the parent\'s link runs no code', async () => {
    child(null, [runScript()]);
    await expect(removeFeatureLink(AUTOMATION_LINK, POLICY)).resolves.toMatchObject({ kept: false });
    child(PARENT, [notifyOnly]);
    await expect(removeFeatureLink(AUTOMATION_LINK, POLICY)).resolves.toMatchObject({ kept: false });
    expect(writes.delete).toHaveLength(2);
  });
});

/**
 * The other direction: a write that stops a policy applying somewhere hands
 * those devices to the next policy in line for each automation or compliance
 * type it carried. When that next policy runs code, the write puts that code
 * into effect where it did not run before, so it needs the same authority.
 */
describe('handing devices to another policy that runs code', () => {
  const OTHER = '66666666-6666-4666-8666-666666666666';
  const PARTNER = '77777777-7777-4777-8777-777777777777';
  const OTHER_LINK = 'c4444444-4444-4444-8444-444444444444';
  const siteAssignment = { id: 'assignment-1', configPolicyId: POLICY, level: 'site', targetId: SITE, priority: 5, roleFilter: ['server'], osFilter: null };
  const noScripts = { codeAuthority: author({ scriptsExecute: false }) };
  const policyRow = (status: string) => ({ id: POLICY, orgId: ORG_A, partnerId: null, status, name: 'P', parentPolicyId: null });
  const orgAuth: any = { scope: 'organization', orgId: ORG_A, partnerId: null, accessibleOrgIds: [ORG_A], canAccessOrg: (o: string) => o === ORG_A, orgCondition: () => undefined, user: { id: 'user-1' } };

  /**
   * The policy (status) carries a script-free compliance link that shadows
   * OTHER, assigned at the organization and carrying a remediation script
   * (or, with `successorRunsCode: false`, a rule set with no script).
   * `ownAssignments` are the reads of this policy's assignments before the
   * successor lookup: the one the write names, or (`allScopes`, a write on
   * the whole policy) all of them after the read of its inheriting children.
   */
  function shadowing(opts: { status?: string; successorRunsCode?: boolean; ownAssignments?: unknown[][]; policyRows?: unknown[][]; allScopes?: boolean } = {}) {
    tables.set(configurationPolicies, opts.policyRows ?? [[policyRow(opts.status ?? 'active')]]);
    tables.set(configPolicyEffectiveFeatureLinks, [
      [{ id: COMPLIANCE_LINK, featureType: 'compliance' }], // what this policy carries
      ...(opts.allScopes ? [[]] : []), // children inheriting from it: none
      [{ id: OTHER_LINK, featureType: 'compliance' }], // what the successor carries
    ]);
    tables.set(configPolicyAssignments, [
      ...(opts.ownAssignments ?? []),
      [{ configPolicyId: OTHER }], // assigned where it takes over
    ]);
    tables.set(sites, [[{ orgId: ORG_A }]]);
    tables.set(organizations, [[{ partnerId: PARTNER }]]);
    tables.set(configPolicyComplianceRules, [[
      opts.successorRunsCode === false
        ? { remediationScriptId: null, rules: [{ type: 'service_check' }] }
        : { remediationScriptId: SCRIPT_A, rules: [] },
    ]]);
  }

  describe('removing an assignment', () => {
    it('is refused without scripts:execute, and nothing is deleted', async () => {
      shadowing({ ownAssignments: [[siteAssignment]] });
      await expect(unassignPolicy('assignment-1', POLICY, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED', status: 403 });
      expect(writes.delete).toHaveLength(0);
    });

    it('goes ahead for a caller with the authority', async () => {
      shadowing({ ownAssignments: [[siteAssignment]] });
      await unassignPolicy('assignment-1', POLICY, { codeAuthority: author() });
      expect(writes.delete).toHaveLength(1);
    });

    it('is not gated when the next policy runs no code', async () => {
      shadowing({ ownAssignments: [[siteAssignment]], successorRunsCode: false });
      await unassignPolicy('assignment-1', POLICY, noScripts);
      expect(writes.delete).toHaveLength(1);
    });

    it('is not gated when an unfiltered assignment at the same target already outranks it', async () => {
      shadowing({ ownAssignments: [[{ ...siteAssignment, priority: 10 }]] });
      tables.set(configPolicyAssignments, [
        [{ ...siteAssignment, priority: 10 }],
        [{ configPolicyId: OTHER, level: 'site', targetId: SITE, priority: 0, roleFilter: null, osFilter: null, orgId: ORG_A, partnerId: null }],
      ]);
      tables.set(configPolicyEffectiveFeatureLinks, [
        [{ id: COMPLIANCE_LINK, featureType: 'compliance' }],
        [{ id: OTHER_LINK, configPolicyId: OTHER, featureType: 'compliance' }],
      ]);
      await unassignPolicy('assignment-1', POLICY, noScripts);
      expect(writes.delete).toHaveLength(1);
    });

    it('is not gated when the next policy at that target applies to other operating systems only', async () => {
      const windowsOnly = { ...siteAssignment, roleFilter: null, osFilter: ['windows'] };
      shadowing({ ownAssignments: [[windowsOnly]] });
      tables.set(configPolicyAssignments, [
        [windowsOnly],
        [{ configPolicyId: OTHER, level: 'site', targetId: SITE, priority: 9, roleFilter: null, osFilter: ['linux'], orgId: ORG_A, partnerId: null }],
      ]);
      tables.set(configPolicyEffectiveFeatureLinks, [
        [{ id: COMPLIANCE_LINK, featureType: 'compliance' }],
        [{ id: OTHER_LINK, configPolicyId: OTHER, featureType: 'compliance' }],
      ]);
      await unassignPolicy('assignment-1', POLICY, noScripts);
      expect(writes.delete).toHaveLength(1);
    });

    it('is not gated for an inactive policy, which shadows nothing', async () => {
      shadowing({ ownAssignments: [[siteAssignment]], status: 'inactive' });
      await unassignPolicy('assignment-1', POLICY, noScripts);
      expect(writes.delete).toHaveLength(1);
    });
  });

  describe('editing an assignment', () => {
    it('lowering its precedence is refused without scripts:execute', async () => {
      shadowing({ ownAssignments: [[siteAssignment]] });
      await expect(updateAssignment('assignment-1', POLICY, { priority: 9 }, db, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writes.update).toHaveLength(0);
    });

    it('narrowing a filter is refused without scripts:execute', async () => {
      shadowing({ ownAssignments: [[{ ...siteAssignment, roleFilter: null }]] });
      await expect(updateAssignment('assignment-1', POLICY, { roleFilter: ['server'] }, db, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writes.update).toHaveLength(0);
    });

    it('lowering its precedence goes ahead for a caller with the authority', async () => {
      shadowing({ ownAssignments: [[siteAssignment]] });
      await expect(updateAssignment('assignment-1', POLICY, { priority: 9 }, db, { codeAuthority: author() }))
        .resolves.toMatchObject({ changed: true });
      expect(assignmentUpdates()).toHaveLength(1);
    });
  });

  describe('deactivating or deleting the policy', () => {
    const orgAssignment = { level: 'organization', targetId: ORG_A };

    it('deactivating is refused without scripts:execute', async () => {
      shadowing({ ownAssignments: [[orgAssignment]], allScopes: true });
      await expect(updateConfigPolicy(POLICY, { status: 'inactive' }, orgAuth, db, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writes.update).toHaveLength(0);
    });

    it('deactivating goes ahead for a caller with the authority', async () => {
      shadowing({ ownAssignments: [[orgAssignment]], allScopes: true });
      await expect(updateConfigPolicy(POLICY, { status: 'inactive' }, orgAuth, db, { codeAuthority: author() }))
        .resolves.toBeTruthy();
      expect(writes.update).toHaveLength(1);
    });

    it('deleting is refused without scripts:execute', async () => {
      // The policy, then its children (none), then the handoff check's read.
      shadowing({ ownAssignments: [[orgAssignment]], allScopes: true, policyRows: [[policyRow('active')], [], [policyRow('active')]] });
      await expect(deleteConfigPolicy(POLICY, orgAuth, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writes.delete).toHaveLength(0);
    });
  });

  describe('removing the policy\'s own compliance link', () => {
    const ownLink = { id: COMPLIANCE_LINK, configPolicyId: POLICY, featureType: 'compliance', featurePolicyId: null, inlineSettings: { items: [] } };

    it('is refused without scripts:execute when no parent link takes over', async () => {
      shadowing({ ownAssignments: [[{ level: 'site', targetId: SITE }]], allScopes: true });
      tables.set(configPolicyFeatureLinks, [[ownLink]]);
      await expect(removeFeatureLink(COMPLIANCE_LINK, POLICY, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writes.delete).toHaveLength(0);
    });

    it('goes ahead for a caller with the authority', async () => {
      shadowing({ ownAssignments: [[{ level: 'site', targetId: SITE }]], allScopes: true });
      tables.set(configPolicyFeatureLinks, [[ownLink]]);
      await expect(removeFeatureLink(COMPLIANCE_LINK, POLICY, { codeAuthority: author() })).resolves.toMatchObject({ kept: false });
      expect(writes.delete).toHaveLength(1);
    });
  });

  describe('emptying an automation link that keeps only retired rows', () => {
    // A link whose remaining rows are all retired (no live workflow conversion)
    // drops out of resolution, so the next policy's automations take over.
    const ownLink = { id: AUTOMATION_LINK, configPolicyId: POLICY, featureType: 'automation', featurePolicyId: null, inlineSettings: { items: [] } };
    const partnerPolicy = { id: POLICY, orgId: null, partnerId: PARTNER, status: 'active', parentPolicyId: null };

    function emptying(opts: { retiredInEffect: boolean }) {
      tables.set(configPolicyFeatureLinks, [[ownLink]]);
      tables.set(configurationPolicies, [[partnerPolicy]]);
      tables.set(configPolicyEffectiveFeatureLinks, [
        [{ id: AUTOMATION_LINK, featureType: 'automation' }], // what this policy carries
        [], // children inheriting from it: none
        [{ id: OTHER_LINK, featureType: 'automation' }], // what the successor carries
      ]);
      tables.set(configPolicyAssignments, [
        [{ level: 'site', targetId: SITE }],
        [{ configPolicyId: OTHER }],
      ]);
      tables.set(sites, [[{ orgId: ORG_A }]]);
      tables.set(organizations, [[{ partnerId: PARTNER }]]);
      tables.set(configPolicyAutomations, [
        [{ id: 'retired-row' }], // the link keeps a retired row
        opts.retiredInEffect ? [{ id: 'retired-row' }] : [], // ...in effect through a live conversion?
        [runScript()], // the successor's automations
      ]);
    }

    it('is refused without scripts:execute when the successor runs a script, and nothing is written', async () => {
      emptying({ retiredInEffect: false });
      await expect(updateFeatureLink(AUTOMATION_LINK, { inlineSettings: { items: [] } }, POLICY, undefined, db, noScripts))
        .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
      expect(writes.update).toHaveLength(0);
      expect(writes.delete).toHaveLength(0);
    });

    it('goes ahead for a caller with the authority', async () => {
      emptying({ retiredInEffect: false });
      await expect(updateFeatureLink(AUTOMATION_LINK, { inlineSettings: { items: [] } }, POLICY, undefined, db, { codeAuthority: author() }))
        .resolves.toBeTruthy();
      expect(writes.update).toHaveLength(1);
    });

    it('is not gated when a retired row stays in effect, so the link keeps its place', async () => {
      emptying({ retiredInEffect: true });
      await expect(updateFeatureLink(AUTOMATION_LINK, { inlineSettings: { items: [] } }, POLICY, undefined, db, noScripts))
        .resolves.toBeTruthy();
      expect(writes.update).toHaveLength(1);
    });
  });

  /**
   * The next policy in line can carry more than code that direct assignment
   * gates: a software policy whose executable rules are in force, or an
   * automation that acts on devices. Removing the assignment that shadows it
   * puts those into effect the same way assigning it would.
   */
  describe('removing an assignment hands devices to a policy carrying other gated features', () => {
    const SOFTWARE_POLICY = 'b0000000-0000-4000-8000-000000000001';

    it('a successor whose software policy has executable rules in force needs pam.manage_policy', async () => {
      tables.set(configurationPolicies, [[policyRow('active')]]);
      tables.set(configPolicyEffectiveFeatureLinks, [
        [{ id: 'own-software-link', featureType: 'software_policy', featurePolicyId: null }],
        [{ id: OTHER_LINK, configPolicyId: OTHER, featureType: 'software_policy', featurePolicyId: SOFTWARE_POLICY }],
      ]);
      tables.set(configPolicyAssignments, [[siteAssignment], [{ configPolicyId: OTHER, level: 'organization', targetId: ORG_A, priority: 0, roleFilter: null, osFilter: null }]]);
      tables.set(sites, [[{ orgId: ORG_A }]]);
      tables.set(organizations, [[{ partnerId: PARTNER }]]);
      executableRulesInForceMock.mockImplementation(async (id: string) => id === SOFTWARE_POLICY);
      await expect(unassignPolicy('assignment-1', POLICY, { codeAuthority: { ...author(), pamManagePolicy: false } as any }))
        .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED', status: 403 });
      expect(writes.delete).toHaveLength(0);
    });

    it('a successor running a device-acting automation needs devices:execute', async () => {
      tables.set(configurationPolicies, [[policyRow('active')]]);
      tables.set(configPolicyEffectiveFeatureLinks, [
        [{ id: AUTOMATION_LINK, featureType: 'automation' }],
        [{ id: OTHER_LINK, configPolicyId: OTHER, featureType: 'automation' }],
      ]);
      tables.set(configPolicyAssignments, [[siteAssignment], [{ configPolicyId: OTHER, level: 'organization', targetId: ORG_A, priority: 0, roleFilter: null, osFilter: null }]]);
      tables.set(sites, [[{ orgId: ORG_A }]]);
      tables.set(organizations, [[{ partnerId: PARTNER }]]);
      tables.set(configPolicyAutomations, [[{ enabled: true, ...runScript() }]]);
      await expect(unassignPolicy('assignment-1', POLICY, { codeAuthority: author({ devicesExecute: false }) }))
        .rejects.toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED', status: 403 });
      expect(writes.delete).toHaveLength(0);
      await unassignPolicy('assignment-1', POLICY, { codeAuthority: author() });
      expect(writes.delete).toHaveLength(1);
    });
  });
});
