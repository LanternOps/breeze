import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getUserPermissionsMock, executableRulesInForceMock } = vi.hoisted(() => ({
  getUserPermissionsMock: vi.fn(),
  executableRulesInForceMock: vi.fn(),
}));

vi.mock('./configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: executableRulesInForceMock,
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

vi.mock('../middleware/auth', () => ({
  hasSatisfiedMfa: (auth: { token?: { mfa?: boolean } }) => auth.token?.mfa === true,
}));

vi.mock('./permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./permissions')>()),
  getUserPermissions: getUserPermissionsMock,
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import {
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyComplianceRules,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  organizations,
  scripts,
  sites,
} from '../db/schema';
import type { SQL } from 'drizzle-orm';
import {
  assertAutomationScriptAuthority,
  assertCodeHandoffAllowed,
  assertConfigPolicyCodeAuthoringAllowed,
  assertConfigPolicyCodeInEffectAllowed,
  codeAuthorityFor,
  codeAuthorityForToolCaller,
  codeRunningReferences,
  handoffCandidatePolicyIds,
} from './configPolicyCodeAuthoring';

const ORG_A = '11111111-1111-4111-8111-111111111111';

function auth(overrides: Record<string, unknown> = {}): any {
  return {
    user: { id: 'user-1' },
    scope: 'organization',
    orgId: ORG_A,
    partnerId: null,
    canAccessOrg: (orgId: string) => orgId === ORG_A,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  executableRulesInForceMock.mockResolvedValue(false);
});

describe('codeAuthorityFor', () => {
  it('reads scripts:execute from the resolved permissions; none resolved means none held', () => {
    expect(codeAuthorityFor(auth(), { permissions: [{ resource: 'scripts', action: 'execute' }] } as any).scriptsExecute).toBe(true);
    expect(codeAuthorityFor(auth(), { permissions: [{ resource: 'devices', action: 'write' }] } as any).scriptsExecute).toBe(false);
    expect(codeAuthorityFor(auth(), undefined).scriptsExecute).toBe(false);
  });

  it('reads devices:execute and the session\'s second factor for software deployment', () => {
    const perms = { permissions: [{ resource: 'devices', action: 'execute' }] } as any;
    expect(codeAuthorityFor(auth({ token: { mfa: true } }), perms)).toMatchObject({ devicesExecute: true, mfaSatisfied: true });
    expect(codeAuthorityFor(auth({ token: {} }), perms)).toMatchObject({ devicesExecute: true, mfaSatisfied: false });
    expect(codeAuthorityFor(auth({ token: { mfa: true } }), undefined)).toMatchObject({ devicesExecute: false });
  });
});

describe('codeAuthorityForToolCaller', () => {
  it('resolves the person behind the session from live role rows', async () => {
    getUserPermissionsMock.mockResolvedValue({ permissions: [{ resource: 'scripts', action: 'execute' }] });
    const authority = await codeAuthorityForToolCaller(auth());
    expect(getUserPermissionsMock).toHaveBeenCalledWith('user-1', { partnerId: undefined, orgId: ORG_A, scope: 'organization' });
    expect(authority.scriptsExecute).toBe(true);
    expect(authority.canAccessOrg(ORG_A)).toBe(true);
  });

  it('gives an autonomous agent or flow run no script authority', async () => {
    for (const principal of [{ kind: 'ai_agent', agentId: 'a', runId: 'r' }, { kind: 'flow', runId: 'r' }]) {
      const authority = await codeAuthorityForToolCaller(auth({ principal }));
      expect(authority).toMatchObject({ scriptsExecute: false, devicesExecute: false, mfaSatisfied: false });
      expect(authority.canAccessOrg(ORG_A)).toBe(false);
    }
    expect(getUserPermissionsMock).not.toHaveBeenCalled();
  });
});

describe('the refusal an AI agent or flow run receives', () => {
  const cases = [
    ['a command', { type: 'execute_command', command: 'hostname' }, 'SCRIPTS_EXECUTE_REQUIRED'],
    ['a software deployment', { type: 'deploy_software' }, 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED'],
  ] as const;

  it.each(cases)('for %s says a signed-in user is needed, with the same code and status', async (_label, action, code) => {
    for (const principal of [{ kind: 'ai_agent', agentId: 'a', runId: 'r' }, { kind: 'flow', runId: 'r' }]) {
      const authority = await codeAuthorityForToolCaller(auth({ principal }));
      const refusal = await assertConfigPolicyCodeAuthoringAllowed({} as any, 'automation', { items: [{ actions: [action] }] }, authority)
        .then(() => null, (error) => error);
      const message = 'This action needs a signed-in user. An AI agent or flow run cannot do it.';
      expect(refusal).toMatchObject({ code, status: 403, message, body: { code, error: message } });
    }
  });

  it('is not what a signed-in user without the permission reads', async () => {
    await expect(assertConfigPolicyCodeAuthoringAllowed(
      {} as any, 'automation', { items: [{ actions: [cases[0][1]] }] }, codeAuthorityFor(auth(), undefined),
    )).rejects.toMatchObject({ message: expect.stringContaining('scripts:execute permission') });
  });
});

describe('codeRunningReferences', () => {
  it('ignores feature types that cannot run code', () => {
    expect(codeRunningReferences('patch', { items: [{ actions: [{ type: 'run_script', scriptId: 'x' }] }] }))
      .toEqual({ runsCode: false, deploysSoftware: false, scriptIds: [] });
  });

  it('counts a restart-service command and de-duplicates scripts', () => {
    expect(codeRunningReferences('automation', {
      items: [
        { actions: [{ type: 'execute_command', kind: 'restart_service', command: '' }] },
        { actions: [{ type: 'run_script', scriptId: 's1' }, { type: 'run_script', script_id: 's1' }] },
      ],
    })).toEqual({ runsCode: true, deploysSoftware: false, scriptIds: ['s1'] });
  });
});

/**
 * A stand-in for the scripts table read through the caller's session. The
 * real WHERE is rendered to SQL and applied, so the "not deleted" filter and
 * the id list are exercised as written; `visible: false` stands for a row the
 * caller's row-level security hides (another partner's partner-wide script).
 */
function scriptsTable(rows: Array<{ id: string; orgId: string | null; isSystem: boolean; deletedAt?: Date | null; visible?: boolean }>) {
  const dialect = new PgDialect();
  return {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          const query = dialect.sqlToQuery(condition);
          const ids = new Set(query.params.filter((p): p is string => typeof p === 'string'));
          const liveOnly = /"deleted_at" is null/i.test(query.sql);
          const result = rows
            .filter((row) => row.visible !== false && ids.has(row.id) && (!liveOnly || !row.deletedAt))
            .map(({ id, orgId, isSystem }) => ({ id, orgId, isSystem }));
          return { limit: async () => result };
        },
      }),
    }),
  } as any;
}

describe('assertConfigPolicyCodeAuthoringAllowed: which named scripts the writer may use', () => {
  const ORG_B = '22222222-2222-4222-8222-222222222222';
  const OWN = 'a0000000-0000-4000-8000-000000000001';
  const DELETED = 'a0000000-0000-4000-8000-000000000002';
  const SYSTEM = 'a0000000-0000-4000-8000-000000000003';
  const PARTNER_WIDE = 'a0000000-0000-4000-8000-000000000004';
  const HIDDEN_PARTNER_WIDE = 'a0000000-0000-4000-8000-000000000005';
  const OTHER_ORG = 'a0000000-0000-4000-8000-000000000006';
  const UNKNOWN = 'a0000000-0000-4000-8000-0000000000ff';
  const table = scriptsTable([
    { id: OWN, orgId: ORG_A, isSystem: false },
    { id: DELETED, orgId: ORG_A, isSystem: false, deletedAt: new Date('2026-01-01T00:00:00Z') },
    { id: SYSTEM, orgId: null, isSystem: true },
    { id: PARTNER_WIDE, orgId: null, isSystem: false },
    { id: HIDDEN_PARTNER_WIDE, orgId: null, isSystem: false, visible: false },
    { id: OTHER_ORG, orgId: ORG_B, isSystem: false },
  ]);
  const writer = { scriptsExecute: true, canAccessOrg: (orgId: string) => orgId === ORG_A };
  const runScript = (scriptId: string, key: 'scriptId' | 'script_id' = 'scriptId') =>
    ({ items: [{ actions: [{ type: 'run_script', [key]: scriptId }] }] });
  const remediate = (scriptId: string, key: 'scriptId' | 'script_id' = 'scriptId') =>
    ({ items: [{ rules: [{ type: 'service_check', remediation: { type: 'script', [key]: scriptId } }] }] });
  const remediateItem = (scriptId: string) => ({ items: [{ remediationScriptId: scriptId, rules: [] }] });

  it.each([
    ['an unknown script', UNKNOWN],
    ['a deleted script', DELETED],
    ['another partner\'s partner-wide script, hidden from the writer', HIDDEN_PARTNER_WIDE],
    ['a script in an organization the writer cannot reach', OTHER_ORG],
  ])('refuses %s in an automation, a rule remediation and an item remediation', async (_label, id) => {
    for (const [type, settings] of [
      ['automation', runScript(id)],
      ['compliance', remediate(id)],
      ['compliance', remediateItem(id)],
    ] as const) {
      await expect(assertConfigPolicyCodeAuthoringAllowed(table, type, settings, writer))
        .rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE', status: 400 });
    }
  });

  it('refuses a missing script named through the script_id spelling', async () => {
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'automation', runScript(DELETED, 'script_id'), writer))
      .rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'compliance', remediate(UNKNOWN, 'script_id'), writer))
      .rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
  });

  it('refuses when one of several named scripts is missing', async () => {
    const settings = { items: [{ actions: [{ type: 'run_script', scriptId: OWN }, { type: 'run_script', script_id: DELETED }] }] };
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'automation', settings, writer))
      .rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
  });

  it.each([
    ['a script in the writer\'s organization', OWN],
    ['a system script', SYSTEM],
    ['a partner-wide script the writer can read', PARTNER_WIDE],
  ])('accepts %s, also through the script_id spelling', async (_label, id) => {
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'automation', runScript(id), writer)).resolves.toBeUndefined();
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'automation', runScript(id, 'script_id'), writer)).resolves.toBeUndefined();
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'compliance', remediate(id, 'script_id'), writer)).resolves.toBeUndefined();
    await expect(assertConfigPolicyCodeAuthoringAllowed(table, 'compliance', remediateItem(id), writer)).resolves.toBeUndefined();
  });
});

describe('software deployment actions need what a standalone deployment needs', () => {
  const deploy = { items: [{ actions: [{ type: 'deploy_software', catalogId: 'c0000000-0000-4000-8000-000000000001' }] }] };
  const noScripts = { select: () => { throw new Error('no script lookup expected'); } } as any;
  const full = { scriptsExecute: false, devicesExecute: true, mfaSatisfied: true, canAccessOrg: () => true };

  it('finds a deploy_software action', () => {
    expect(codeRunningReferences('automation', deploy)).toEqual({ runsCode: false, deploysSoftware: true, scriptIds: [] });
  });

  it('refuses a writer without devices:execute, and a caller that passes no authority', async () => {
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', deploy, { ...full, devicesExecute: false }))
      .rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED', status: 403 });
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', deploy, null))
      .rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED', status: 403 });
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', deploy, { scriptsExecute: true, canAccessOrg: () => true } as any))
      .rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
  });

  it('refuses a writer whose session has not passed the second factor', async () => {
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', deploy, { ...full, mfaSatisfied: false }))
      .rejects.toMatchObject({ code: 'MFA_REQUIRED', status: 403 });
  });

  it('accepts devices:execute with the second factor; scripts:execute is not needed for a deployment alone', async () => {
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', deploy, full)).resolves.toBeUndefined();
  });

  it('a link that deploys software and runs a command needs both authorities', async () => {
    const both = { items: [{ actions: [deploy.items[0]!.actions[0], { type: 'execute_command', command: 'whoami' }] }] };
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', both, full))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(assertConfigPolicyCodeAuthoringAllowed(noScripts, 'automation', both, { ...full, scriptsExecute: true }))
      .resolves.toBeUndefined();
  });
});

// A legacy automation's script and command actions run as its creator, and an
// edit keeps the creator, so each save is judged on the saving user's own
// authority, on the actions the save keeps.
describe('assertAutomationScriptAuthority', () => {
  const OWN = 'a0000000-0000-4000-8000-000000000001';
  const OTHER = 'a0000000-0000-4000-8000-000000000006';
  const table = scriptsTable([
    { id: OWN, orgId: ORG_A, isSystem: false },
    { id: OTHER, orgId: '22222222-2222-4222-8222-222222222222', isSystem: false },
  ]);
  const noScripts = { select: () => { throw new Error('no script lookup expected'); } } as any;
  const command = { type: 'execute_command', command: 'whoami' };
  const without = { scriptsExecute: false, canAccessOrg: (orgId: string) => orgId === ORG_A };
  const holder = { ...without, scriptsExecute: true };

  it('refuses a script or a command without scripts:execute, with a message about automations', async () => {
    for (const action of [command, { type: 'run_script', scriptId: OWN }]) {
      await expect(assertAutomationScriptAuthority(table, () => without, { actions: [action], turnsOffOnly: false }))
        .rejects.toMatchObject({
          code: 'SCRIPTS_EXECUTE_REQUIRED',
          status: 403,
          message: 'Running a script or a command from an automation requires the scripts:execute permission.',
        });
    }
  });

  it('refuses a script outside the writer\'s access even with scripts:execute', async () => {
    await expect(assertAutomationScriptAuthority(table, () => holder, { actions: [{ type: 'run_script', scriptId: OTHER }], turnsOffOnly: false }))
      .rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE', status: 400 });
  });

  it('an identity named for a script needs scripts:write, unless the same action is already stored', async () => {
    const action = { type: 'run_script', scriptId: OWN, runAs: 'system', parameters: { a: '1', b: '2' } };
    const judge = (actions: unknown[], storedActions?: unknown, authority: object = holder) =>
      assertAutomationScriptAuthority(table, () => authority as typeof holder, { actions, turnsOffOnly: false, storedActions });
    const refused = { code: 'RUN_AS_REQUIRES_SCRIPTS_WRITE', status: 403 };
    await expect(judge([action])).rejects.toMatchObject(refused);
    await expect(judge([action], [command])).rejects.toMatchObject(refused);
    await expect(judge([{ ...action, parameters: { a: '1' } }], [action])).rejects.toMatchObject(refused);
    await expect(judge([{ ...action, runAs: 'user' }], [action])).rejects.toMatchObject(refused);
    await expect(judge([action], undefined, { ...holder, scriptsWrite: true })).resolves.toBeUndefined();
    // The order of the parameters and the older name of the script id do not make another action.
    await expect(judge([action], [{ type: 'run_script', script_id: OWN, runAs: 'system', parameters: { b: '2', a: '1' } }])).resolves.toBeUndefined();
    await expect(judge([{ ...action, runAs: null }, { ...action, runAs: undefined }])).resolves.toBeUndefined();
  });

  it('accepts scripts:execute with access to every script named', async () => {
    await expect(assertAutomationScriptAuthority(table, () => holder, { actions: [command, { type: 'run_script', scriptId: OWN }], turnsOffOnly: false }))
      .resolves.toBeUndefined();
  });

  it('asks for no authority when the save only turns it off, or keeps no script or command', async () => {
    const resolve = vi.fn(() => without);
    await expect(assertAutomationScriptAuthority(noScripts, resolve, { actions: [command], turnsOffOnly: true })).resolves.toBeUndefined();
    await expect(assertAutomationScriptAuthority(noScripts, resolve, { actions: [{ type: 'deploy_software', catalogId: 'c' }], turnsOffOnly: false }))
      .resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('tells an AI agent or flow run that a signed-in user is needed', async () => {
    const authority = await codeAuthorityForToolCaller(auth({ principal: { kind: 'ai_agent', agentId: 'a', runId: 'r' } }));
    await expect(assertAutomationScriptAuthority(noScripts, () => authority, { actions: [command], turnsOffOnly: false }))
      .rejects.toMatchObject({
        code: 'SCRIPTS_EXECUTE_REQUIRED',
        message: 'This action needs a signed-in user. An AI agent or flow run cannot do it.',
      });
  });
});

/**
 * The code a policy puts into effect is what the runtime would run from its
 * automation rows: a live row, or a retired row whose live monitor conversion
 * carries its workflow. A row retired with no such conversion runs nowhere, so
 * it must not demand script authority or fail on a since-deleted script.
 *
 * The fake renders the real WHERE on the automations read and applies the
 * survival predicate only when it is written in full (retired_at IS NULL OR a
 * live, non-reverted conversion with a workflow id); a bare `retired_at IS
 * NULL` drops every retired row.
 */
describe('assertConfigPolicyCodeInEffectAllowed: retired automation rows', () => {
  const POLICY = '33333333-3333-4333-8333-333333333333';
  const LINK = 'c1111111-1111-4111-8111-111111111111';
  const LIVE_SCRIPT = 'a0000000-0000-4000-8000-000000000001';
  const GONE_SCRIPT = 'a0000000-0000-4000-8000-0000000000ee';
  type Row = { actions: unknown[]; retired: boolean; liveWorkflowConversion?: boolean };
  const runScript = (scriptId: string) => [{ type: 'run_script', scriptId }];

  function executor(rows: Row[]) {
    const dialect = new PgDialect();
    return {
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: SQL) => {
            if (table === configPolicyEffectiveFeatureLinks) {
              return Promise.resolve([{ id: LINK, featureType: 'automation' }]);
            }
            if (table === configPolicyAutomations) {
              const query = dialect.sqlToQuery(condition).sql;
              const liveOnly = /"retired_at" is null/i.test(query);
              const keepsConverted = liveOnly
                && /"monitor_conversions"/.test(query)
                && /"reverted_at" is null/i.test(query)
                && /->>'workflowId' is not null/i.test(query);
              return Promise.resolve(rows
                .filter((row) => !liveOnly || !row.retired || (keepsConverted && row.liveWorkflowConversion))
                .map(({ actions }) => ({ actions })));
            }
            if (table === configPolicyComplianceRules) return Promise.resolve([]);
            if (table === scripts) {
              return { limit: async () => [{ id: LIVE_SCRIPT, orgId: ORG_A, isSystem: false }] };
            }
            throw new Error('unexpected table read');
          },
        }),
      }),
    } as any;
  }

  const noScripts = { scriptsExecute: false, canAccessOrg: (orgId: string) => orgId === ORG_A };
  const writer = { scriptsExecute: true, canAccessOrg: (orgId: string) => orgId === ORG_A };

  it('does not count a row retired with no live conversion', async () => {
    const rows: Row[] = [
      { actions: [{ type: 'create_alert', severity: 'low', title: 't' }], retired: false },
      { actions: runScript(GONE_SCRIPT), retired: true },
    ];
    await expect(assertConfigPolicyCodeInEffectAllowed(executor(rows), POLICY, noScripts)).resolves.toBeUndefined();
    await expect(assertConfigPolicyCodeInEffectAllowed(executor(rows), POLICY, writer)).resolves.toBeUndefined();
  });

  it('still counts a retired row whose live conversion carries its workflow', async () => {
    const rows: Row[] = [{ actions: runScript(LIVE_SCRIPT), retired: true, liveWorkflowConversion: true }];
    await expect(assertConfigPolicyCodeInEffectAllowed(executor(rows), POLICY, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(assertConfigPolicyCodeInEffectAllowed(executor(rows), POLICY, writer)).resolves.toBeUndefined();
  });

  it('still counts a live row', async () => {
    const rows: Row[] = [{ actions: runScript(LIVE_SCRIPT), retired: false }];
    await expect(assertConfigPolicyCodeInEffectAllowed(executor(rows), POLICY, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });
});

/**
 * A device in two groups follows the higher-ranked of the two groups'
 * assignments. When a group assignment stops applying, a policy assigned to a
 * peer group of its member devices takes over there, so that policy's code is
 * judged too. The fake renders the successor read's WHERE and finds the
 * successor only when the peer group is among the targets it names.
 */
describe('assertCodeHandoffAllowed: a group assignment hands its members to their other groups', () => {
  const POLICY = '33333333-3333-4333-8333-333333333333';
  const OTHER = '66666666-6666-4666-8666-666666666666';
  const GROUP = '88888888-8888-4888-8888-888888888881';
  const PEER_GROUP = '88888888-8888-4888-8888-888888888882';
  const SITE = '55555555-5555-4555-8555-555555555555';
  const SCRIPT = 'a0000000-0000-4000-8000-000000000001';
  const dialect = new PgDialect();

  function executor() {
    let effectiveReads = 0;
    return {
      select: () => {
        let table: unknown;
        let joined = false;
        const chain: any = {};
        chain.from = (t: unknown) => { table = t; return chain; };
        chain.innerJoin = () => { joined = true; return chain; };
        chain.where = (condition: SQL) => {
          let rows: unknown[] = [];
          if (table === configurationPolicies) rows = [{ status: 'active', parentPolicyId: null }];
          else if (table === configPolicyEffectiveFeatureLinks) {
            effectiveReads += 1;
            rows = effectiveReads === 1
              ? [{ id: 'own-link', featureType: 'compliance' }]
              : [{ id: 'other-link', featureType: 'compliance' }];
          } else if (table === deviceGroupMemberships) {
            rows = joined ? [{ orgId: ORG_A, siteId: SITE }] : [{ groupId: PEER_GROUP }, { groupId: GROUP }];
          } else if (table === organizations) rows = [{ partnerId: null }];
          else if (table === configPolicyAssignments) {
            const params = dialect.sqlToQuery(condition).params;
            rows = params.includes(PEER_GROUP) ? [{ configPolicyId: OTHER }] : [];
          } else if (table === configPolicyComplianceRules) rows = [{ remediationScriptId: SCRIPT, rules: [] }];
          else if (table === scripts) rows = [{ id: SCRIPT, orgId: ORG_A, isSystem: false }];
          const result: any = Promise.resolve(rows);
          result.limit = () => Promise.resolve(rows);
          return result;
        };
        return chain;
      },
    } as any;
  }

  const noScripts = { scriptsExecute: false, canAccessOrg: (orgId: string) => orgId === ORG_A };
  const writer = { scriptsExecute: true, canAccessOrg: (orgId: string) => orgId === ORG_A };
  const scopes = [{ level: 'device_group' as const, targetId: GROUP }];

  it('refuses without scripts:execute when a peer group\'s policy runs a script', async () => {
    await expect(assertCodeHandoffAllowed(executor(), POLICY, { scopes }, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(assertCodeHandoffAllowed(executor(), POLICY, { scopes }, writer)).resolves.toBeUndefined();
  });

  // The resolver orders a device's group assignments by priority across all
  // of its groups, so lowering a group assignment's precedence can hand a
  // member device to a peer group's policy, not only to the group's own.
  it('a precedence change on the group judges the member devices\' other groups too', async () => {
    await expect(assertCodeHandoffAllowed(executor(), POLICY, { scopes, sameTargetOnly: true }, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(assertCodeHandoffAllowed(executor(), POLICY, { scopes, sameTargetOnly: true }, writer))
      .resolves.toBeUndefined();
  });
});

/**
 * A database for the handoff check, by table. Reads of the effective-links view
 * are told apart by what they name (rendered from the real WHERE): the source
 * policy's own links, its parent's link of a type, its inheriting children, or
 * the successors' links. The assignments table answers the successor read
 * (joined to the policies) and the read of the policy's own assignments.
 */
type HandoffWorld = {
  policy?: Record<string, unknown> | null;
  carried?: Array<Record<string, unknown>>;
  parentLinks?: Array<Record<string, unknown>>;
  /** The parent's automation rows are all retired: a read that asks for a resolver candidate finds none. */
  parentLinkAllRetired?: boolean;
  heirs?: Array<Record<string, unknown>>;
  ownAssignments?: Array<Record<string, unknown>>;
  successors?: Array<Record<string, unknown>>;
  successorLinks?: Array<Record<string, unknown>>;
  automations?: Array<Record<string, unknown>>;
  compliance?: Array<Record<string, unknown>>;
  site?: { orgId: string } | null;
  partnerId?: string | null;
};

const H_SOURCE = '33333333-3333-4333-8333-333333333333';
const H_PARENT = '44444444-4444-4444-8444-444444444444';
const H_OTHER = '66666666-6666-4666-8666-666666666666';
const H_OTHER_2 = '66666666-6666-4666-8666-666666666667';
const H_HEIR = '99999999-9999-4999-8999-999999999999';
const H_SITE = '55555555-5555-4555-8555-555555555555';
const H_PARTNER = '77777777-7777-4777-8777-777777777777';
const H_SCRIPT = 'a0000000-0000-4000-8000-000000000001';
const H_SOFTWARE_POLICY = 'b0000000-0000-4000-8000-000000000001';

function handoffExecutor(world: HandoffWorld) {
  const dialect = new PgDialect();
  return {
    // A select that names its fields gets only those keys back.
    select: (fields?: Record<string, unknown>) => {
      let table: unknown;
      let joined = false;
      let joinOnlyActive = false;
      const chain: any = {};
      chain.from = (t: unknown) => { table = t; return chain; };
      chain.innerJoin = (_t: unknown, on: SQL) => {
        joined = true;
        joinOnlyActive = dialect.sqlToQuery(on).params.includes('active');
        return chain;
      };
      chain.where = (condition: SQL) => {
        const query = dialect.sqlToQuery(condition);
        let rows: unknown[] = [];
        if (table === configurationPolicies) rows = world.policy === null ? [] : [world.policy ?? { status: 'active', parentPolicyId: null }];
        else if (table === configPolicyEffectiveFeatureLinks) {
          if (/"inherited"/.test(query.sql)) {
            // An heir counts only when the read keeps active policies alone.
            rows = (world.heirs ?? []).filter((h) => !joinOnlyActive || h.status === 'active');
          }
          else if (query.params.includes(H_PARENT)) {
            rows = world.parentLinkAllRetired && /"config_policy_automations"/.test(query.sql) ? [] : (world.parentLinks ?? []);
          } else if (query.params.includes(H_SOURCE)) rows = world.carried ?? [];
          else rows = world.successorLinks ?? [];
        } else if (table === configPolicyAssignments) rows = joined ? (world.successors ?? []) : (world.ownAssignments ?? []);
        else if (table === sites) rows = world.site === null ? [] : [world.site ?? { orgId: ORG_A }];
        else if (table === organizations) rows = [{ partnerId: world.partnerId === undefined ? H_PARTNER : world.partnerId }];
        else if (table === deviceGroupMemberships) rows = [];
        else if (table === configPolicyAutomations) rows = world.automations ?? [];
        else if (table === configPolicyComplianceRules) rows = world.compliance ?? [];
        else if (table === scripts) rows = [{ id: H_SCRIPT, orgId: ORG_A, isSystem: false }];
        else throw new Error('unexpected table read');
        if (fields) {
          rows = rows.map((row) => Object.fromEntries(Object.keys(fields)
            .filter((key) => key in (row as object))
            .map((key) => [key, (row as Record<string, unknown>)[key]])));
        }
        const result: any = Promise.resolve(rows);
        result.limit = () => Promise.resolve(rows);
        return result;
      };
      return chain;
    },
  } as any;
}

const fullAuthority = {
  scriptsExecute: true,
  devicesExecute: true,
  mfaSatisfied: true,
  pamManagePolicy: true,
  canAccessOrg: (orgId: string) => orgId === ORG_A,
};
const siteScope = [{ level: 'site' as const, targetId: H_SITE }];
const orgSuccessor = { configPolicyId: H_OTHER, level: 'organization', targetId: ORG_A, priority: 0, roleFilter: null, osFilter: null, orgId: ORG_A, partnerId: null };

/**
 * Direct assignment gates more than code: a software_policy link whose
 * executable rules are in force and a `pam` link need pam.manage_policy with
 * MFA, and an automation that acts on devices needs devices:execute with MFA
 * (routes/configurationPolicies/assignmentGates.ts). A write that hands
 * devices to a policy carrying those puts them into effect there the same way.
 */
describe('assertCodeHandoffAllowed: the other features direct assignment gates', () => {
  it('a successor whose software policy has executable rules in force needs pam.manage_policy and MFA', async () => {
    executableRulesInForceMock.mockImplementation(async (id: string) => id === H_SOFTWARE_POLICY);
    const world: HandoffWorld = {
      carried: [{ id: 'own-link', featureType: 'software_policy', featurePolicyId: 'b0000000-0000-4000-8000-0000000000aa' }],
      successors: [orgSuccessor],
      successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'software_policy', featurePolicyId: H_SOFTWARE_POLICY }],
    };
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, pamManagePolicy: false }))
      .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED', status: 403 });
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, mfaSatisfied: false }))
      .rejects.toMatchObject({ code: 'MFA_REQUIRED' });
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, fullAuthority))
      .resolves.toBeUndefined();
  });

  it('a successor software policy whose executable rules are not in force needs nothing more', async () => {
    const world: HandoffWorld = {
      carried: [{ id: 'own-link', featureType: 'software_policy', featurePolicyId: null }],
      successors: [orgSuccessor],
      successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'software_policy', featurePolicyId: H_SOFTWARE_POLICY }],
    };
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, pamManagePolicy: false }))
      .resolves.toBeUndefined();
  });

  it.each([
    ['uninstall', 'ARM_REMOVE_EXECUTE_DENIED'],
    ['install', 'DEVICES_EXECUTE_REQUIRED'],
  ] as const)('a successor whose software policy does an %s by itself needs devices:execute and MFA', async (change, code) => {
    changes.inForce.mockImplementation(async (id: string) => (id === H_SOFTWARE_POLICY ? change : null));
    const world: HandoffWorld = {
      carried: [{ id: 'own-link', featureType: 'software_policy', featurePolicyId: null }],
      successors: [orgSuccessor],
      successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'software_policy', featurePolicyId: H_SOFTWARE_POLICY }],
    };
    const handoff = (authority: any) => assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, authority);
    try {
      await expect(handoff({ ...fullAuthority, devicesExecute: false }))
        .rejects.toMatchObject({ code, status: 403 });
      await expect(handoff({ ...fullAuthority, mfaSatisfied: false })).rejects.toMatchObject({ code: 'MFA_REQUIRED' });
      await expect(handoff(null)).rejects.toMatchObject({ code });
      await expect(handoff({ ...fullAuthority, pamManagePolicy: false })).resolves.toBeUndefined();
    } finally {
      changes.inForce.mockReset().mockResolvedValue(null);
    }
  });

  it('a successor carrying a pam link needs pam.manage_policy', async () => {
    const world: HandoffWorld = {
      carried: [{ id: 'own-link', featureType: 'pam', featurePolicyId: null }],
      successors: [orgSuccessor],
      successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'pam', featurePolicyId: null }],
    };
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, pamManagePolicy: false }))
      .rejects.toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, fullAuthority))
      .resolves.toBeUndefined();
  });

  it('a successor automation that runs a script also needs devices:execute and MFA', async () => {
    const world: HandoffWorld = {
      carried: [{ id: 'own-link', featureType: 'automation' }],
      successors: [orgSuccessor],
      successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'automation' }],
      automations: [{ enabled: true, actions: [{ type: 'run_script', scriptId: H_SCRIPT }] }],
    };
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, devicesExecute: false }))
      .rejects.toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED', status: 403 });
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, mfaSatisfied: false }))
      .rejects.toMatchObject({ code: 'MFA_REQUIRED' });
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, fullAuthority))
      .resolves.toBeUndefined();
  });

  it('a successor automation that is disabled or only notifies needs no devices:execute', async () => {
    const world: HandoffWorld = {
      carried: [{ id: 'own-link', featureType: 'automation' }],
      successors: [orgSuccessor],
      successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'automation' }],
      automations: [
        { enabled: true, actions: [{ type: 'create_alert', severity: 'low', title: 't' }] },
      ],
    };
    await expect(assertCodeHandoffAllowed(handoffExecutor(world), H_SOURCE, { scopes: siteScope }, { ...fullAuthority, devicesExecute: false }))
      .resolves.toBeUndefined();
  });
});

/**
 * An active child inherits the links of its parent even while the parent is
 * not active (the effective-links view does not look at the parent's status).
 * Removing such a parent's link hands the child's devices to the next policy
 * in line, so the check looks at the active children of an inactive parent.
 */
describe('assertCodeHandoffAllowed: an inactive parent with active children', () => {
  const world = (heirStatus: string): HandoffWorld => ({
    policy: { status: 'inactive', parentPolicyId: null, orgId: ORG_A, partnerId: null },
    carried: [{ id: 'parent-link', featureType: 'compliance' }],
    heirs: [{ configPolicyId: H_HEIR, orgId: ORG_A, partnerId: null, status: heirStatus }],
    ownAssignments: [{ configPolicyId: H_HEIR, level: 'site', targetId: H_SITE, priority: 0, roleFilter: null, osFilter: null }],
    successors: [orgSuccessor],
    successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'compliance' }],
    compliance: [{ remediationScriptId: H_SCRIPT, rules: [] }],
  });
  const noScripts = { ...fullAuthority, scriptsExecute: false };

  it('removing the parent\'s link is judged at the active child\'s assignments', async () => {
    await expect(assertCodeHandoffAllowed(handoffExecutor(world('active')), H_SOURCE, { scopes: 'all', featureType: 'compliance' }, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    await expect(assertCodeHandoffAllowed(handoffExecutor(world('active')), H_SOURCE, { scopes: 'all', featureType: 'compliance' }, fullAuthority))
      .resolves.toBeUndefined();
  });

  it('a child that is not active either hands nothing over', async () => {
    await expect(assertCodeHandoffAllowed(handoffExecutor(world('inactive')), H_SOURCE, { scopes: 'all', featureType: 'compliance' }, noScripts))
      .resolves.toBeUndefined();
  });

  it('a named assignment of an inactive policy applies nowhere, so its removal hands nothing over', async () => {
    await expect(assertCodeHandoffAllowed(handoffExecutor(world('active')), H_SOURCE, { scopes: siteScope }, noScripts))
      .resolves.toBeUndefined();
  });
});

/**
 * A child's removed link hands its type to the parent's link only when the
 * automation resolver would pick that link: one whose automation rows are all
 * retired (with no live conversion) is passed over, and the next policy in
 * line takes the child's devices.
 */
describe('assertCodeHandoffAllowed: a parent link the resolver passes over', () => {
  const world = (parentLinkAllRetired: boolean): HandoffWorld => ({
    policy: { status: 'active', parentPolicyId: H_PARENT, orgId: ORG_A, partnerId: null },
    carried: [{ id: 'own-link', featureType: 'automation' }],
    parentLinks: [{ id: 'parent-link' }],
    parentLinkAllRetired,
    ownAssignments: [{ configPolicyId: H_SOURCE, level: 'site', targetId: H_SITE, priority: 0, roleFilter: null, osFilter: null }],
    successors: [orgSuccessor],
    successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'automation' }],
    automations: [{ enabled: true, actions: [{ type: 'execute_command', command: 'whoami' }] }],
  });
  const noScripts = { ...fullAuthority, scriptsExecute: false };

  it('judges the broader successor when every parent automation row is retired', async () => {
    await expect(assertCodeHandoffAllowed(handoffExecutor(world(true)), H_SOURCE, { scopes: 'all', featureType: 'automation' }, noScripts))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });

  it('hands the type to a parent link the resolver picks (judged as an inherited link)', async () => {
    await expect(assertCodeHandoffAllowed(handoffExecutor(world(false)), H_SOURCE, { scopes: 'all', featureType: 'automation' }, noScripts))
      .resolves.toBeUndefined();
  });

  it('judges the broader successor when the policy keeps its own (emptied) link, which hides the parent link', async () => {
    // The effective-links view shows a parent's link only to a child with no
    // link of that type, so a kept own link stops the parent from applying.
    await expect(assertCodeHandoffAllowed(
      handoffExecutor(world(false)), H_SOURCE, { scopes: 'all', featureType: 'automation', ownLinkKept: true }, noScripts,
    )).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });
});

/**
 * Removing an assignment that loses at its own target hands nothing over: the
 * same-target assignments that outrank it already win there, and when one of
 * them is unfiltered, applies to the same devices and carries the type, the
 * removed one was not in effect for that type anywhere, so the broader
 * assignments do not take anything over either. Anything less certain keeps
 * the successor judged.
 */
describe('assertCodeHandoffAllowed: removing an assignment that loses at its own target', () => {
  const scopes = [{ level: 'site' as const, targetId: H_SITE, priority: 10 }];
  const winner = { configPolicyId: H_OTHER, level: 'site', targetId: H_SITE, priority: 0, roleFilter: null, osFilter: null, orgId: ORG_A, partnerId: null };
  const broader = { ...orgSuccessor, configPolicyId: H_OTHER_2 };
  const world = (over: Partial<HandoffWorld> = {}): HandoffWorld => ({
    policy: { status: 'active', parentPolicyId: null, orgId: ORG_A, partnerId: null },
    carried: [{ id: 'own-link', featureType: 'compliance' }],
    successors: [winner, broader],
    successorLinks: [
      { id: 'winner-link', configPolicyId: H_OTHER, featureType: 'compliance' },
      { id: 'broader-link', configPolicyId: H_OTHER_2, featureType: 'compliance' },
    ],
    compliance: [{ remediationScriptId: H_SCRIPT, rules: [] }],
    ...over,
  });
  const noScripts = { ...fullAuthority, scriptsExecute: false };
  const run = (w: HandoffWorld, s: ReadonlyArray<Record<string, unknown>> = scopes) =>
    assertCodeHandoffAllowed(handoffExecutor(w), H_SOURCE, { scopes: s as any }, noScripts);

  it('needs no script authority when an unfiltered same-target winner carries the type', async () => {
    await expect(run(world())).resolves.toBeUndefined();
  });

  it('the same-target winner alone is not judged, even when it does not cover the broader successors', async () => {
    await expect(run(world({
      successors: [{ ...winner, osFilter: ['linux'] }],
      successorLinks: [{ id: 'winner-link', configPolicyId: H_OTHER, featureType: 'compliance' }],
    }))).resolves.toBeUndefined();
  });

  it.each([
    ['the winner has an OS filter', { successors: [{ ...winner, osFilter: ['linux'] }, broader] }],
    ['the winner has a role filter', { successors: [{ ...winner, roleFilter: ['server'] }, broader] }],
    ['the winner ties on priority', { successors: [{ ...winner, priority: 10 }, broader] }],
    ['the winner does not carry the type', { successorLinks: [{ id: 'broader-link', configPolicyId: H_OTHER_2, featureType: 'compliance' }] }],
    ['the winner belongs to another owner', { successors: [{ ...winner, orgId: null, partnerId: H_PARTNER }, broader] }],
  ])('still judges the broader successor when %s', async (_label, over) => {
    await expect(run(world(over as Partial<HandoffWorld>))).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });

  it('an automation winner counts only when the resolver would pick its link', async () => {
    const automationWorld = (candidate: boolean) => world({
      carried: [{ id: 'own-link', featureType: 'automation' }],
      successorLinks: [
        { id: 'winner-link', configPolicyId: H_OTHER, featureType: 'automation', candidate },
        { id: 'broader-link', configPolicyId: H_OTHER_2, featureType: 'automation', candidate: true },
      ],
      automations: [{ enabled: true, actions: [{ type: 'execute_command', command: 'whoami' }] }],
    });
    await expect(run(automationWorld(true))).resolves.toBeUndefined();
    await expect(run(automationWorld(false))).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });

  it('without the removed assignment\'s priority every successor is judged', async () => {
    await expect(run(world(), siteScope)).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });
});

/**
 * An assignment's OS and role filters decide which of the target's devices
 * it applies on. A successor whose filter shares no value with the removed
 * assignment's filter on the same dimension never applies on a device the
 * removed one did, so it takes nothing over. A filter on one side only, or on
 * different dimensions, leaves the successor judged.
 */
describe('assertCodeHandoffAllowed: OS and role filters', () => {
  const successor = { configPolicyId: H_OTHER, level: 'site', targetId: H_SITE, priority: 20, roleFilter: null, osFilter: ['linux'], orgId: ORG_A, partnerId: null };
  const world = (successorOver: Record<string, unknown> = {}, over: Partial<HandoffWorld> = {}): HandoffWorld => ({
    policy: { status: 'active', parentPolicyId: null, orgId: ORG_A, partnerId: null },
    carried: [{ id: 'own-link', featureType: 'compliance' }],
    successors: [{ ...successor, ...successorOver }],
    successorLinks: [{ id: 'other-link', configPolicyId: H_OTHER, featureType: 'compliance' }],
    compliance: [{ remediationScriptId: H_SCRIPT, rules: [] }],
    ...over,
  });
  const noScripts = { ...fullAuthority, scriptsExecute: false };
  const windowsOnly = [{ level: 'site' as const, targetId: H_SITE, priority: 10, osFilter: ['windows'], roleFilter: null }];
  const run = (w: HandoffWorld, scopes: unknown = windowsOnly) =>
    assertCodeHandoffAllowed(handoffExecutor(w), H_SOURCE, { scopes: scopes as any }, noScripts);

  it('removing a Windows-only assignment does not judge a Linux-only successor', async () => {
    await expect(run(world())).resolves.toBeUndefined();
  });

  it('removing a server-only assignment does not judge a workstation-only successor', async () => {
    await expect(run(world({ osFilter: null, roleFilter: ['workstation'] }), [{ ...windowsOnly[0], osFilter: null, roleFilter: ['server'] }]))
      .resolves.toBeUndefined();
  });

  it.each([
    ['the filters share a value', { osFilter: ['windows', 'linux'] }, windowsOnly],
    ['the successor has no filter', { osFilter: null }, windowsOnly],
    ['the removed assignment has no filter', {}, [{ ...windowsOnly[0], osFilter: null }]],
    ['the filters are on different dimensions', { osFilter: null, roleFilter: ['workstation'] }, windowsOnly],
  ])('still judges the successor when %s', async (_label, successorOver, scopes) => {
    await expect(run(world(successorOver), scopes)).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
  });

  it('a write on the whole policy reads each assignment\'s filters', async () => {
    const w = world({}, {
      ownAssignments: [{ configPolicyId: H_SOURCE, level: 'site', targetId: H_SITE, priority: 10, osFilter: ['windows'], roleFilter: null }],
    });
    await expect(assertCodeHandoffAllowed(handoffExecutor(w), H_SOURCE, { scopes: 'all' }, noScripts)).resolves.toBeUndefined();
  });
});

/**
 * #13202: the candidates the assistant's assignment-removal door judges for
 * BitLocker suspension. The same takeover targets as the handoff check (the
 * group's peer groups, its members' site and organization), every active
 * policy assigned there but the source, without the priority and filter
 * refinements. The fake renders the assignment read's WHERE.
 */
describe('handoffCandidatePolicyIds', () => {
  const SOURCE = '33333333-3333-4333-8333-333333333333';
  const PEER_POLICY = '66666666-6666-4666-8666-666666666661';
  const ORG_POLICY = '66666666-6666-4666-8666-666666666662';
  const GROUP = '88888888-8888-4888-8888-888888888881';
  const PEER_GROUP = '88888888-8888-4888-8888-888888888882';
  const SITE = '55555555-5555-4555-8555-555555555555';
  const dialect = new PgDialect();

  function executor() {
    return {
      select: () => {
        let table: unknown;
        let joinOnlyActive = false;
        let joined = false;
        const chain: any = {};
        chain.from = (t: unknown) => { table = t; return chain; };
        chain.innerJoin = (_t: unknown, on?: SQL) => {
          joined = true;
          if (on) joinOnlyActive = dialect.sqlToQuery(on).params.includes('active');
          return chain;
        };
        chain.where = (condition: SQL) => {
          let rows: unknown[] = [];
          if (table === deviceGroupMemberships) {
            rows = joined ? [{ orgId: ORG_A, siteId: SITE }] : [{ groupId: PEER_GROUP }, { groupId: GROUP }];
          } else if (table === organizations) rows = [{ partnerId: null }];
          else if (table === configPolicyAssignments) {
            if (!joinOnlyActive) throw new Error('the candidate read must keep active policies alone');
            const params = dialect.sqlToQuery(condition).params;
            rows = [
              ...(params.includes(PEER_GROUP) ? [{ configPolicyId: PEER_POLICY }, { configPolicyId: PEER_POLICY }] : []),
              ...(params.includes(ORG_A) ? [{ configPolicyId: ORG_POLICY }] : []),
              // The read excludes the source's own rows; a fake that ignores that must not leak it.
              { configPolicyId: SOURCE },
            ];
          }
          const result: any = Promise.resolve(rows);
          result.limit = () => Promise.resolve(rows);
          return result;
        };
        return chain;
      },
    } as any;
  }

  it('names every other active policy assigned where it can take over, once each', async () => {
    const ids = await handoffCandidatePolicyIds(executor(), SOURCE, { level: 'device_group', targetId: GROUP });
    expect([...ids].sort()).toEqual([PEER_POLICY, ORG_POLICY].sort());
  });
});
