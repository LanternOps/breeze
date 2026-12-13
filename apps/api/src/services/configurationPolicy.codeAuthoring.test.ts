import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Feature links that run code on devices (an automation that runs a script or a
 * command, a compliance rule set that names a remediation script) need the
 * writer's scripts:execute authority and access to each script named, checked
 * in the shared write path so every caller (HTTP route, AI and MCP tools, the
 * policy copy) passes through it.
 */

const { resolveOwnedAutomationReferencesMock } = vi.hoisted(() => ({
  resolveOwnedAutomationReferencesMock: vi.fn(),
}));

vi.mock('./automationReferenceAuthorization', () => ({
  AutomationReferenceAuthorizationError: class AutomationReferenceAuthorizationError extends Error {
    readonly code = 'unknown_or_unauthorized_reference';
    constructor() {
      super('Unknown or unauthorized automation reference');
    }
  },
  resolveOwnedAutomationReferences: resolveOwnedAutomationReferencesMock,
}));

vi.mock('./automationRuntime', () => ({
  normalizeAutomationActions: vi.fn((actions: unknown) => {
    if (!Array.isArray(actions)) throw new Error('actions must be an array');
    return actions;
  }),
  resolveAutomationReferencesForOwner: vi.fn(
    (tx: unknown, owner: unknown, actions: unknown) =>
      resolveOwnedAutomationReferencesMock(tx, owner, [], actions, []),
  ),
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
}));


import { addFeatureLink, updateFeatureLink } from './configurationPolicy';
import { db } from '../db';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SCRIPT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCRIPT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** A select chain whose `where` is awaitable directly and also offers `limit`. */
function selectRows(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  // The update's live-item read joins each item to its trigger rows (#13837).
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => {
    const result: any = Promise.resolve(rows);
    // updateFeatureLink reads its link with .limit(1).for('update').
    result.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
    return result;
  });
  return chain;
}

type Authority = {
  scriptsExecute: boolean;
  devicesExecute?: boolean;
  mfaSatisfied?: boolean;
  canAccessOrg: (orgId: string) => boolean;
};

function authority(overrides: Partial<Authority> = {}): Authority {
  return {
    scriptsExecute: true,
    canAccessOrg: (orgId: string) => orgId === ORG_A,
    ...overrides,
  };
}

const SCRIPT_ROWS = [
  { id: SCRIPT_A, orgId: ORG_A, isSystem: false },
  { id: SCRIPT_B, orgId: ORG_B, isSystem: false },
];

/**
 * The automation rows an insert returns (the save inserts each item's trigger
 * rows under its row id, #13837).
 */
function insertedRows(value: unknown) {
  return (Array.isArray(value) ? value : [value]).map((row, i) => ({ id: `automation-${i}`, itemKey: (row as { itemKey?: string }).itemKey }));
}

/** A transaction for addFeatureLink: policy owner lookup, then the script lookup. */
function addTx() {
  const insertValues = vi.fn((value: unknown) => ({
    onConflictDoNothing: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) })),
    returning: vi.fn(async () => insertedRows(value)),
    then: (resolve: (v: unknown) => unknown) => resolve([]),
  }));
  const tx: any = {
    select: vi.fn((fields?: Record<string, unknown>) =>
      fields && 'isSystem' in fields ? selectRows(SCRIPT_ROWS) : selectRows([{ orgId: ORG_A, partnerId: null }])),
    insert: vi.fn(() => ({ values: insertValues })),
    insertValues,
  };
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
  return tx;
}

/** A transaction for updateFeatureLink over a stored link of `featureType`. */
function updateTx(featureType: 'automation' | 'compliance') {
  const set = vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'link-1', configPolicyId: 'policy-1', featureType }]) })) }));
  const tx: any = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      if (fields && 'isSystem' in fields) return selectRows(SCRIPT_ROWS);
      if (fields && 'orgId' in fields) return selectRows([{ orgId: ORG_A, partnerId: null }]);
      return selectRows([{ id: 'link-1', configPolicyId: 'policy-1', featureType, featurePolicyId: null, inlineSettings: { items: [] } }]);
    }),
    update: vi.fn(() => ({ set })),
    delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })),
    insert: vi.fn(() => ({ values: vi.fn((value: unknown) => Object.assign(Promise.resolve([]), { returning: vi.fn(async () => insertedRows(value)) })) })),
    set,
  };
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
  return tx;
}

const runScriptAutomation = (scriptId = SCRIPT_A) => ({
  items: [{ name: 'Nightly fix', triggerType: 'schedule', cronExpression: '0 2 * * *', actions: [{ type: 'run_script', scriptId }] }],
});
const commandAutomation = {
  items: [{ name: 'Restart spooler', triggerType: 'manual', actions: [{ type: 'execute_command', command: 'net stop spooler', shell: 'cmd' }] }],
};
const notifyOnlyAutomation = {
  items: [{ name: 'Tell the team', triggerType: 'manual', actions: [{ type: 'create_alert', severity: 'low', title: 'Heads up' }] }],
};

beforeEach(() => {
  vi.clearAllMocks();
  resolveOwnedAutomationReferencesMock.mockResolvedValue({
    scriptsById: new Map(),
    softwareCatalogsById: new Map(),
    softwareVersionsByCatalogId: new Map(),
    notificationChannelsById: new Map(),
  });
});

describe('automation links that run code need the writer\'s scripts:execute', () => {
  it('refuses a run_script automation when the caller passes no authority (AI tool, job, future caller)', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, runScriptAutomation()))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('refuses an execute_command automation for a writer without scripts:execute', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, commandAutomation, undefined, undefined, {
      codeAuthority: authority({ scriptsExecute: false }),
    })).rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('refuses a run_script automation naming a script in an organization the writer cannot reach', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, runScriptAutomation(SCRIPT_B), undefined, undefined, {
      codeAuthority: authority(),
    })).rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('stores a run_script automation for a writer with scripts:execute and access to the script', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, runScriptAutomation(), undefined, undefined, {
      codeAuthority: authority(),
    })).resolves.toMatchObject({ id: 'link-1' });
    expect(tx.insert).toHaveBeenCalled();
  });

  it('an automation that runs no code needs no script authority', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, notifyOnlyAutomation))
      .resolves.toMatchObject({ id: 'link-1' });
    expect(tx.insert).toHaveBeenCalled();
  });

  it('editing an automation link that keeps a command needs the authority', async () => {
    const tx = updateTx('automation');
    await expect(updateFeatureLink('link-1', { inlineSettings: commandAutomation }, 'policy-1'))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('removing every code-running action needs no script authority', async () => {
    const tx = updateTx('automation');
    await expect(updateFeatureLink('link-1', { inlineSettings: notifyOnlyAutomation }, 'policy-1'))
      .resolves.toMatchObject({ id: 'link-1' });
    expect(tx.update).toHaveBeenCalled();
  });
});

describe('compliance links that name a remediation script need the writer\'s scripts:execute', () => {
  const ruleSetWithScript = (shape: 'item' | 'rule', scriptId = SCRIPT_A) => ({
    items: [{
      name: 'Firewall on',
      enforcementLevel: 'enforce',
      rules: [{
        type: 'service_check', serviceName: 'mpssvc', expectedState: 'running',
        ...(shape === 'rule' ? { remediation: { type: 'script', scriptId } } : {}),
      }],
      ...(shape === 'item' ? { remediationScriptId: scriptId } : {}),
    }],
  });

  it.each(['item', 'rule'] as const)('refuses a %s-level remediation script when the caller passes no authority', async (shape) => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'compliance', null, ruleSetWithScript(shape)))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('refuses a remediation script the writer cannot reach', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'compliance', null, ruleSetWithScript('rule', SCRIPT_B), undefined, undefined, {
      codeAuthority: authority(),
    })).rejects.toMatchObject({ code: 'SCRIPT_NOT_ACCESSIBLE' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('stores a remediation script for a writer with scripts:execute and access to it', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'compliance', null, ruleSetWithScript('item'), undefined, undefined, {
      codeAuthority: authority(),
    })).resolves.toMatchObject({ id: 'link-1' });
    expect(tx.insert).toHaveBeenCalled();
  });

  it('a rule set with no remediation script needs no script authority', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'compliance', null, {
      items: [{ name: 'Firewall on', enforcementLevel: 'warn', rules: [{ type: 'service_check', serviceName: 'mpssvc', expectedState: 'running' }] }],
    })).resolves.toMatchObject({ id: 'link-1' });
    expect(tx.insert).toHaveBeenCalled();
  });

  it('editing a compliance link that keeps a remediation script needs the authority', async () => {
    const tx = updateTx('compliance');
    await expect(updateFeatureLink('link-1', { inlineSettings: ruleSetWithScript('item') }, 'policy-1'))
      .rejects.toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(tx.update).not.toHaveBeenCalled();
  });
});

describe('automation links that deploy software need devices:execute and the second factor', () => {
  const deployAutomation = {
    items: [{ name: 'Install agent', triggerType: 'manual', actions: [{ type: 'deploy_software', catalogId: 'c0000000-0000-4000-8000-000000000001' }] }],
  };

  it('refuses when the caller passes no authority', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, deployAutomation))
      .rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('refuses a writer who holds scripts:execute but not devices:execute', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, deployAutomation, undefined, undefined, {
      codeAuthority: authority({ devicesExecute: false, mfaSatisfied: true }),
    })).rejects.toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('refuses an edit that keeps a deployment when the session has not passed the second factor', async () => {
    const tx = updateTx('automation');
    await expect(updateFeatureLink('link-1', { inlineSettings: deployAutomation }, 'policy-1', undefined, undefined, {
      codeAuthority: authority({ devicesExecute: true, mfaSatisfied: false }),
    })).rejects.toMatchObject({ code: 'MFA_REQUIRED' });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('stores it for a writer with devices:execute and the second factor', async () => {
    const tx = addTx();
    await expect(addFeatureLink('policy-1', 'automation', null, deployAutomation, undefined, undefined, {
      codeAuthority: authority({ scriptsExecute: false, devicesExecute: true, mfaSatisfied: true }),
    })).resolves.toMatchObject({ id: 'link-1' });
    expect(tx.insert).toHaveBeenCalled();
  });
});
