import { beforeEach, describe, expect, it, vi } from 'vitest';

// manage_automations enable/disable on an automation whose actions install
// software. The install runs as the automation's creator, so turning one on
// needs what saving one through the web or the API needs: the caller's own
// devices:execute and a session that passed MFA. Turning one off stops
// installs and starts none, so it needs nothing more than the tool itself.

vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  acquireMembershipExportOrgLock: vi.fn(async () => {}),
}));
vi.mock('../db', () => ({
  hasDbAccessContext: () => false,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('./flows/conversion/ledger', () => ({ conversionSummariesFor: vi.fn(async () => new Map()) }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn(async () => undefined) }));
vi.mock('./policyMaintenanceWindows', () => ({
  listPolicyMaintenanceWindows: vi.fn(async () => ({ windows: [], truncated: false })),
}));
vi.mock('./automationRuntime', async (importOriginal) => ({
  ...await importOriginal<typeof import('./automationRuntime')>(),
  checkAutomationTargetsWithinSiteScope: vi.fn(async () => ({ ok: true, outOfScopeDeviceIds: [], unbounded: false })),
}));
vi.mock('./permissions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./permissions')>(),
  getUserPermissions: vi.fn(),
}));
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../middleware/auth')>(),
  // MFA enforcement on, as on a deployment that requires it.
  hasSatisfiedMfa: (auth: { token?: { mfa?: boolean } }) => auth.token?.mfa === true,
}));

import { db } from '../db';
import { scripts as scriptsTable } from '../db/schema';
import { registerFleetTools } from './aiToolsFleet';
import { getUserPermissions } from './permissions';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111';
const install = { type: 'deploy_software', catalogId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
const notify = { type: 'send_notification', notificationChannelId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };

const automationsWrite = { resource: 'automations', action: 'write' };
const devicesExecute = { resource: 'devices', action: 'execute' };

function permissions(list: Array<{ resource: string; action: string }>) {
  return { permissions: list, partnerId: null, orgId: 'org-1', roleId: 'role-1', scope: 'organization' } as any;
}

function makeAuth(mfa = true): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: { mfa } as any, partnerId: null, orgId: 'org-1', scope: 'organization',
    accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true,
  } as AuthContext;
}

function handler(): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerFleetTools(reg);
  return reg.get('manage_automations')!.handler;
}

const mockDb = db as unknown as { select: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };

function stored(actions: unknown[], enabled: boolean, locks: string[] = [], trigger: unknown = { type: 'manual' }, conditions: unknown = null) {
  const row = {
    id: AUTOMATION_ID, name: 'Install', orgId: 'org-1', partnerId: null, enabled,
    trigger, conditions, actions,
    managedByAgentId: null, managedByMonitorId: null, convertedToFlowId: null,
  };
  mockDb.select.mockReturnValue({
    from: () => ({
      where: () => ({
        limit: () => Object.assign(Promise.resolve([row]), {
          for: (strength: string) => { locks.push(strength); return Promise.resolve([row]); },
        }),
      }),
    }),
  });
  const set = vi.fn(() => ({ where: () => ({ returning: () => Promise.resolve([{ id: AUTOMATION_ID }]) }) }));
  mockDb.update.mockReturnValue({ set });
  return set;
}

describe('manage_automations turning on an automation that installs software', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses enable without devices:execute, before any write', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
    const set = stored([install], false);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ code: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
    expect(set).not.toHaveBeenCalled();
  });

  it('refuses enable with devices:execute but no MFA, before any write', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite, devicesExecute]));
    const set = stored([install], false);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth(false)));
    expect(result).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(set).not.toHaveBeenCalled();
  });

  it('enables it for a caller who holds devices:execute and passed MFA', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite, devicesExecute]));
    const set = stored([install], false);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  it('enables an automation with no install action without devices:execute', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
    const set = stored([notify], false);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  it('disables an automation that installs software without devices:execute', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
    const set = stored([install], true);
    const result = JSON.parse(await handler()({ action: 'disable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});

// A script or command action runs as the automation's creator too, so turning
// one on needs what saving one through the web or the API needs: the caller's
// own scripts:execute and access to every script named.
describe('manage_automations turning on an automation that runs a script or a command', () => {
  beforeEach(() => vi.clearAllMocks());

  const scriptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const runScript = { type: 'run_script', scriptId, runAs: 'system' };
  const command = { type: 'execute_command', command: 'whoami' };
  const scriptsExecute = { resource: 'scripts', action: 'execute' };

  // The automation row for the tool's own read; the named script for the gate's.
  function storedWithScript(actions: unknown[], enabled: boolean) {
    const set = stored(actions, enabled);
    const automationChain = (mockDb.select as unknown as () => { from: (table: unknown) => unknown })();
    mockDb.select.mockReturnValue({
      from: (table: unknown) => table === scriptsTable
        ? { where: () => ({ limit: () => Promise.resolve([{ id: scriptId, orgId: 'org-1', isSystem: false }]) }) }
        : automationChain.from(table),
    });
    return set;
  }

  it.each([
    ['a script', runScript],
    ['a command', command],
  ])('refuses enable of an automation that runs %s without scripts:execute, before any write', async (_label, action) => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
    const set = storedWithScript([action], false);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ code: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['a script', runScript],
    ['a command', command],
  ])('enables an automation that runs %s for a caller who holds scripts:execute', async (_label, action) => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite, scriptsExecute]));
    const set = storedWithScript([action], false);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  it('disables an automation that runs a script and a command without scripts:execute', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
    const set = storedWithScript([runScript, command], true);
    const result = JSON.parse(await handler()({ action: 'disable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});

describe('manage_automations enable judges the actions it turns on under a row lock', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the automation FOR UPDATE, so an install action saved concurrently is seen by the check or waits for the switch', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
    const locks: string[] = [];
    const set = stored([notify], false, locks);
    const result = JSON.parse(await handler()({ action: 'enable', automationId: AUTOMATION_ID }, makeAuth()));
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(locks).toEqual(['update']);
  });
});

describe('manage_automations turning on an automation whose stored time zone is unknown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
  });
  const toggle = async (action: string, enabled: boolean, timezone: string) => {
    const set = stored([notify], enabled, [], { type: 'schedule', cronExpression: '0 9 * * *', timezone });
    return { set, result: JSON.parse(await handler()({ action, automationId: AUTOMATION_ID }, makeAuth())) };
  };

  it('is refused on the field, nothing written', async () => {
    const { set, result } = await toggle('enable', false, 'Not/A_Zone');
    expect(result).toEqual({ error: 'trigger.timezone: Invalid IANA timezone' });
    expect(set).not.toHaveBeenCalled();
  });

  it('is saved for a known zone, and turning one off or repeating enable is not checked', async () => {
    expect((await toggle('enable', false, 'US/Mountain')).result).toMatchObject({ success: true });
    expect((await toggle('disable', true, 'Not/A_Zone')).result).toMatchObject({ success: true });
    expect((await toggle('enable', true, 'Not/A_Zone')).result).toMatchObject({ success: true });
  });
});

describe('manage_automations turning on an automation whose filter no run uses', () => {
  const byField = (field: string) => ({ type: 'filter', filter: { operator: 'AND', conditions: [{ field, operator: 'equals', value: 'windows' }] } });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserPermissions).mockResolvedValue(permissions([automationsWrite]));
  });
  const run = async (action: string, enabled: boolean, conditions: unknown) => {
    const set = stored([notify], enabled, [], undefined, conditions);
    return { set, result: JSON.parse(await handler()({ action, automationId: AUTOMATION_ID }, makeAuth())) };
  };

  it('refuses enable and names the field, before any write', async () => {
    const { set, result } = await run('enable', false, byField('hostname'));
    expect(result).toMatchObject({ code: 'TARGET_FILTER_REFUSED', fields: ['hostname'], error: expect.stringContaining('(hostname)') });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['disables one', 'disable', true, byField('hostname')],
    ['enables one with a filter a run can use', 'enable', false, byField('osType')],
  ])('%s', async (_label, action, enabled, conditions) => {
    const { set, result } = await run(action, enabled, conditions);
    expect(result).toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ enabled: action === 'enable' }));
  });
});
