import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Reverting a switched conversion turns the Job back on, so it is judged by
 * the rule every door that turns a Job on follows (configPolicyCodeAuthoring:
 * assertAutomationScriptAuthority / assertAutomationSoftwareDeployAuthority).
 * Fake SQL boundary: every awaited query yields the next queued result. The
 * lock order, the ledger trigger and RLS on real Postgres are in
 * __tests__/integration/flowConversionRevert.integration.test.ts.
 */
const dbh = vi.hoisted(() => ({
  results: [] as unknown[],
  updates: [] as unknown[],
}));

vi.mock('../../../db', () => {
  const chain = (): unknown => {
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const value = dbh.results.shift() ?? [];
          return (res: (v: unknown) => void, rej: (e: unknown) => void) =>
            (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)).then(res, rej);
        }
        if (prop === 'set') return (v: unknown) => { dbh.updates.push(v); return proxy; };
        return () => proxy;
      },
    });
    return proxy;
  };
  return {
    db: { select: chain, update: chain },
    withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
    runAfterDbContextCommit: vi.fn(),
  };
});
vi.mock('./service', () => ({
  conversionReachCondition: () => undefined,
  readReachableAutomation: vi.fn(),
  toConversionDto: (row: { id: string; state: string }) => ({ id: row.id, state: row.state }),
}));
vi.mock('../repository', () => ({ ownerForFlowRow: vi.fn() }));
vi.mock('../versions', () => ({
  ceilingAllowsDelegation: () => true,
  permissionContextFor: () => ({}),
}));
vi.mock('../../permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../permissions')>()),
  getUserPermissions: vi.fn(),
}));
vi.mock('../../auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: () => ({}) }));

import type { AuthContext } from '../../../middleware/auth';
import { getUserPermissions } from '../../permissions';
import { ownerForFlowRow } from '../repository';
import { ORG, PARTNER, row, SCRIPT } from './__fixtures__/automations';
import { revertConversion } from './revert';
import { readReachableAutomation } from './service';

const USER = { id: '99999999-9999-4999-8999-999999999999', email: 'rev@example.com' };
const FLOW = '88888888-8888-4888-8888-888888888888';
const CONV = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function orgAuth(): AuthContext {
  return {
    principal: { kind: 'user_session' }, user: USER, scope: 'organization', orgId: ORG, partnerId: PARTNER,
    partnerOrgAccess: null, accessibleOrgIds: [ORG], canAccessOrg: (id: string) => id === ORG,
    token: { mfa: true },
  } as unknown as AuthContext;
}

function permsWith(...permissions: Array<[string, string]>) {
  return {
    permissions: permissions.map(([resource, action]) => ({ resource, action })),
    partnerId: PARTNER, orgId: ORG, roleId: 'r', scope: 'organization',
  };
}

function ledger(state: 'switched' | 'reverted' = 'switched') {
  return { id: CONV, orgId: ORG, partnerId: null, automationId: row().id, flowId: FLOW, state, switchAt: new Date(), revertAt: null };
}

/** Queues the reads up to the ledger lock; returns the job the locked read sees. */
function arrange(job: ReturnType<typeof row>, perms: ReturnType<typeof permsWith>) {
  vi.mocked(readReachableAutomation).mockResolvedValue(job);
  vi.mocked(ownerForFlowRow).mockResolvedValue({ orgId: ORG, partnerId: PARTNER } as never);
  vi.mocked(getUserPermissions).mockResolvedValue(perms as never);
  dbh.results.push(
    [ledger()], // pre-read of the conversion
    [{ id: FLOW }], // pre-read of the flow
    [{ id: FLOW }], // flow lock
    [ledger()], // ledger lock
  );
}

/** The writes a successful revert makes, after the gate's reads. */
function queueWrites() {
  dbh.results.push([{ ...ledger('reverted'), revertAt: new Date() }], [{ id: row().id }]);
}

describe('revertConversion: turning the Job back on follows the automation code rule', () => {
  beforeEach(() => {
    dbh.results.length = 0;
    dbh.updates.length = 0;
    vi.mocked(readReachableAutomation).mockReset();
    vi.mocked(ownerForFlowRow).mockReset();
    vi.mocked(getUserPermissions).mockReset();
  });

  it('refuses a Job that runs a script for a caller without scripts:execute, and writes nothing', async () => {
    arrange(row(), permsWith(['automations', 'write']));
    const result = await revertConversion(orgAuth(), CONV);
    expect(result).toMatchObject({ ok: false, error: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbh.updates).toHaveLength(0);
  });

  it('refuses a Job that runs a command for a caller without scripts:execute', async () => {
    arrange(row({ actions: [{ type: 'execute_command', command: 'whoami' }] } as never), permsWith(['automations', 'write']));
    const result = await revertConversion(orgAuth(), CONV);
    expect(result).toMatchObject({ ok: false, error: 'SCRIPTS_EXECUTE_REQUIRED' });
    expect(dbh.updates).toHaveLength(0);
  });

  it('refuses a Job that deploys software for a caller without devices:execute', async () => {
    arrange(
      row({ actions: [{ type: 'deploy_software', catalogId: SCRIPT }] } as never),
      permsWith(['automations', 'write'], ['scripts', 'execute']),
    );
    const result = await revertConversion(orgAuth(), CONV);
    expect(result).toMatchObject({ ok: false, error: 'SOFTWARE_DEPLOY_EXECUTE_REQUIRED' });
    expect(dbh.updates).toHaveLength(0);
  });

  it('refuses a script the caller cannot use, writing nothing', async () => {
    arrange(row(), permsWith(['automations', 'write'], ['scripts', 'execute']));
    dbh.results.push([]); // the named script is not readable
    const result = await revertConversion(orgAuth(), CONV);
    expect(result).toMatchObject({ ok: false, error: 'SCRIPT_NOT_ACCESSIBLE' });
    expect(dbh.updates).toHaveLength(0);
  });

  it('reverts for a caller with scripts:execute and access to the script', async () => {
    arrange(row(), permsWith(['automations', 'write'], ['scripts', 'execute']));
    dbh.results.push([{ id: SCRIPT, orgId: ORG, isSystem: false }]);
    queueWrites();
    const result = await revertConversion(orgAuth(), CONV);
    expect(result).toMatchObject({ ok: true, conversion: { id: CONV, state: 'reverted' } });
    expect(dbh.updates).toContainEqual(expect.objectContaining({ enabled: true, convertedToFlowId: null }));
  });

  it('a Job that runs no script, command or install reverts without those permissions', async () => {
    arrange(row({ actions: [{ type: 'send_notification', notificationChannelId: SCRIPT }] } as never), permsWith(['automations', 'write']));
    queueWrites();
    const result = await revertConversion(orgAuth(), CONV);
    expect(result).toMatchObject({ ok: true });
    expect(dbh.updates).toContainEqual(expect.objectContaining({ enabled: true }));
  });
});
