import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The assistant's `run` action of manage_automations writes no run record for
 * an automation of an organization or partner that is not active, and for a
 * partner-wide automation none when no target organization is active. Tenant
 * statuses come from the unit-test fixture, decided by the real rule.
 */

const { insertMock, selectMock, updateMock, resolveTargetsMock } = vi.hoisted(() => ({
  insertMock: vi.fn(),
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  resolveTargetsMock: vi.fn(),
}));

vi.mock('../db', () => ({
  hasDbAccessContext: () => false,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: selectMock, insert: insertMock, update: updateMock, delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('./flows/conversion/ledger', () => ({ conversionSummariesFor: vi.fn(async () => new Map()) }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn(async () => undefined) }));
vi.mock('./automationRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./automationRuntime')>()),
  checkAutomationTargetsWithinSiteScope: vi.fn(async () => ({ ok: true, unbounded: false, outOfScopeDeviceIds: [] })),
  resolveAutomationTargetDeviceIds: resolveTargetsMock,
}));

import {
  automationTenantReadError,
  tenantOrgByDevice,
  tenantStatusByOrg,
  tenantStatusByPartner,
} from '../__tests__/tenantWorkFixture';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerFleetTools } from './aiToolsFleet';

function runAction(): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerFleetTools(reg);
  return reg.get('manage_automations')!.handler;
}

function partnerAuth(): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: { mfa: true } as never,
    partnerId: 'partner-1',
    orgId: null,
    scope: 'partner',
    partnerOrgAccess: 'all',
    accessibleOrgIds: null,
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    canAccessSite: () => true,
  } as unknown as AuthContext;
}

const ORG_AUTOMATION = {
  id: 'a1', name: 'Nightly', orgId: 'org-1', partnerId: null, trigger: {}, conditions: {},
  convertedToFlowId: null, managedByAgentId: null, managedByMonitorId: null,
};
const PARTNER_AUTOMATION = { ...ORG_AUTOMATION, id: 'a2', orgId: null, partnerId: 'partner-1' };

function givenAutomation(row: Record<string, unknown>) {
  selectMock.mockReturnValue({ from: () => ({ where: () => ({ limit: () => Promise.resolve([row]) }) }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  insertMock.mockReturnValue({ values: () => ({ returning: () => Promise.resolve([{ id: 'run-1' }]) }) });
  updateMock.mockReturnValue({ set: () => ({ where: () => Promise.resolve(undefined) }) });
  resolveTargetsMock.mockResolvedValue([]);
  tenantOrgByDevice.set('dev-a', 'org-a');
  tenantOrgByDevice.set('dev-b', 'org-b');
});

describe('manage_automations run for a tenant that is not active', () => {
  it.each([
    { label: 'organization suspended', setup: () => tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' }) },
    { label: 'partner pending', setup: () => tenantStatusByOrg.set('org-1', { partnerStatus: 'pending' }) },
  ])('is refused with TENANT_INACTIVE and writes no run record when $label', async ({ setup }) => {
    setup();
    givenAutomation(ORG_AUTOMATION);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a1' }, partnerAuth()));

    expect(result).toMatchObject({ code: 'TENANT_INACTIVE', error: expect.stringContaining('not active') });
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a partner-wide automation of a partner that is not active is refused', async () => {
    tenantStatusByPartner.set('partner-1', { partnerStatus: 'suspended' });
    givenAutomation(PARTNER_AUTOMATION);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a2' }, partnerAuth()));

    expect(result).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a partner-wide automation whose target organizations are all not active is refused', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'churned' });
    tenantStatusByOrg.set('org-b', { orgStatus: 'offboarding' });
    givenAutomation(PARTNER_AUTOMATION);
    resolveTargetsMock.mockResolvedValue(['dev-a', 'dev-b']);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a2' }, partnerAuth()));

    expect(result).toMatchObject({ code: 'TENANT_INACTIVE', error: expect.stringContaining('None of the organizations') });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a partner-wide automation with one active target organization runs as before', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'churned' });
    givenAutomation(PARTNER_AUTOMATION);
    resolveTargetsMock.mockResolvedValue(['dev-a', 'dev-b']);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a2' }, partnerAuth()));

    expect(result).toMatchObject({ success: true, runId: 'run-1' });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('an organization on trial runs as before', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'trial' });
    givenAutomation(ORG_AUTOMATION);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a1' }, partnerAuth()));

    expect(result).toMatchObject({ success: true, runId: 'run-1' });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('a partner-wide automation whose only target organization is on trial runs as before', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'trial' });
    givenAutomation(PARTNER_AUTOMATION);
    resolveTargetsMock.mockResolvedValue(['dev-a']);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a2' }, partnerAuth()));

    expect(result).toMatchObject({ success: true, runId: 'run-1' });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('an active organization runs as before', async () => {
    givenAutomation(ORG_AUTOMATION);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a1' }, partnerAuth()));

    expect(result).toMatchObject({ success: true, runId: 'run-1' });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('a failed tenant read writes no run record', async () => {
    automationTenantReadError.current = new Error('tenant read failed');
    givenAutomation(ORG_AUTOMATION);

    const result = JSON.parse(await runAction()({ action: 'run', automationId: 'a1' }, partnerAuth()));

    expect(result).toHaveProperty('error');
    expect(insertMock).not.toHaveBeenCalled();
  });
});
