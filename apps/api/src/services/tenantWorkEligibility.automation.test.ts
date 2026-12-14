import { beforeEach, describe, expect, it, vi } from 'vitest';

// The unit-test setup replaces this module's reads; this file tests the real checks.
vi.unmock('./tenantWorkEligibility');

vi.mock('./tenantStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tenantStatus')>()),
  readAgentTenantStatesForOrgs: vi.fn(),
  readPartnersAcceptingWork: vi.fn(),
  readAgentTenantStatesForDevices: vi.fn(),
}));

import {
  agentTenantStateFromStatuses,
  readAgentTenantStatesForDevices,
  readAgentTenantStatesForOrgs,
  readPartnersAcceptingWork,
  type AgentTenantState,
} from './tenantStatus';
import {
  AutomationTenantInactiveError,
  assertAutomationOwnerAcceptsWork,
  automationOwnerAcceptsWork,
  automationTargetsOfActiveTenants,
  automationTenantChecks,
  deviceTenantAcceptsAutomationWork,
  orgAcceptsAutomationWork,
  type AutomationTenantReads,
} from './tenantWorkEligibility';

const NOT_ACTIVE: Array<{ label: string; orgStatus: string; partnerStatus: string; partnerDeleted?: boolean }> = [
  { label: 'organization suspended', orgStatus: 'suspended', partnerStatus: 'active' },
  { label: 'organization churned', orgStatus: 'churned', partnerStatus: 'active' },
  { label: 'organization offboarding', orgStatus: 'offboarding', partnerStatus: 'active' },
  { label: 'partner pending', orgStatus: 'active', partnerStatus: 'pending' },
  { label: 'partner suspended', orgStatus: 'active', partnerStatus: 'suspended' },
  { label: 'partner churned', orgStatus: 'active', partnerStatus: 'churned' },
  { label: 'partner deleted', orgStatus: 'active', partnerStatus: 'active', partnerDeleted: true },
];

function stateOf(row: { orgStatus: string; partnerStatus: string; partnerDeleted?: boolean }): AgentTenantState | null {
  return agentTenantStateFromStatuses({
    orgStatus: row.orgStatus,
    partnerStatus: row.partnerStatus,
    partnerDeletedAt: row.partnerDeleted ? new Date() : null,
  });
}

function fakeReads(input: {
  orgs?: Record<string, AgentTenantState | null>;
  partners?: Record<string, boolean>;
  devices?: Record<string, AgentTenantState | null>;
}): AutomationTenantReads & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    orgStates: async (ids) => {
      calls.push(`orgs:${ids.join(',')}`);
      return new Map(ids.map((id) => [id, input.orgs?.[id] ?? null]));
    },
    partnersAcceptingWork: async (ids) => {
      calls.push(`partners:${ids.join(',')}`);
      return new Map(ids.map((id) => [id, input.partners?.[id] ?? false]));
    },
    deviceStates: async (ids) => {
      calls.push(`devices:${ids.join(',')}`);
      return new Map(ids.filter((id) => id in (input.devices ?? {})).map((id) => [id, input.devices![id]!]));
    },
  };
}

describe('automation owner', () => {
  it.each(NOT_ACTIVE)('an organization-owned automation does not run when $label', async (row) => {
    const checks = automationTenantChecks(fakeReads({ orgs: { 'org-1': stateOf(row) } }));
    expect(await checks.automationOwnerAcceptsWork({ orgId: 'org-1', partnerId: null })).toBe(false);
    await expect(checks.assertAutomationOwnerAcceptsWork({ orgId: 'org-1', partnerId: null }))
      .rejects.toMatchObject({ status: 409, code: 'TENANT_INACTIVE', reason: 'owner_inactive' });
  });

  it.each([
    { label: 'organization active', orgStatus: 'active', partnerStatus: 'active' },
    { label: 'organization on trial', orgStatus: 'trial', partnerStatus: 'active' },
  ])('an organization-owned automation runs when $label', async (row) => {
    const checks = automationTenantChecks(fakeReads({ orgs: { 'org-1': stateOf(row) } }));
    expect(await checks.automationOwnerAcceptsWork({ orgId: 'org-1', partnerId: null })).toBe(true);
    await expect(checks.assertAutomationOwnerAcceptsWork({ orgId: 'org-1', partnerId: null })).resolves.toBeUndefined();
  });

  it('a soft-deleted or missing organization does not run (no row answers null)', async () => {
    const checks = automationTenantChecks(fakeReads({ orgs: {} }));
    expect(await checks.automationOwnerAcceptsWork({ orgId: 'org-gone', partnerId: null })).toBe(false);
  });

  it('a partner-wide automation runs only while its partner accepts work', async () => {
    const checks = automationTenantChecks(fakeReads({ partners: { 'p-ok': true, 'p-pending': false } }));
    expect(await checks.automationOwnerAcceptsWork({ orgId: null, partnerId: 'p-ok' })).toBe(true);
    expect(await checks.automationOwnerAcceptsWork({ orgId: null, partnerId: 'p-pending' })).toBe(false);
  });

  it('an automation with no owner does not run', async () => {
    const reads = fakeReads({});
    const checks = automationTenantChecks(reads);
    expect(await checks.automationOwnerAcceptsWork({ orgId: null, partnerId: null })).toBe(false);
    expect(reads.calls).toEqual([]);
  });

  it('propagates a failed read (no run is admitted on an unknown answer)', async () => {
    const checks = automationTenantChecks({
      ...fakeReads({}),
      orgStates: async () => { throw new Error('db down'); },
    });
    await expect(checks.assertAutomationOwnerAcceptsWork({ orgId: 'org-1', partnerId: null })).rejects.toThrow('db down');
  });
});

describe('automation targets', () => {
  it('a partner-wide automation keeps only the devices of active organizations, in one read', async () => {
    const reads = fakeReads({ devices: { 'dev-a': 'active', 'dev-b': null, 'dev-c': 'draining', 'dev-d': 'active' } });
    const checks = automationTenantChecks(reads);
    const kept = await checks.automationTargetsOfActiveTenants(
      { orgId: null, partnerId: 'p-1' },
      ['dev-a', 'dev-b', 'dev-c', 'dev-d', 'dev-gone'],
    );
    // A device with no row stays: the runner owns the not-found answer.
    expect(kept).toEqual(['dev-a', 'dev-d', 'dev-gone']);
    expect(reads.calls).toEqual(['devices:dev-a,dev-b,dev-c,dev-d,dev-gone']);
  });

  it('a partner-wide automation whose targets are all in organizations that are not active is refused', async () => {
    const checks = automationTenantChecks(fakeReads({ devices: { 'dev-b': null, 'dev-c': 'draining' } }));
    await expect(checks.automationTargetsOfActiveTenants({ orgId: null, partnerId: 'p-1' }, ['dev-b', 'dev-c']))
      .rejects.toMatchObject({ status: 409, code: 'TENANT_INACTIVE', reason: 'no_active_target_organization' });
  });

  it('an empty target set stays empty and makes no read', async () => {
    const reads = fakeReads({});
    const checks = automationTenantChecks(reads);
    expect(await checks.automationTargetsOfActiveTenants({ orgId: null, partnerId: 'p-1' }, [])).toEqual([]);
    expect(reads.calls).toEqual([]);
  });

  it('an organization-owned automation\'s targets are its own organization\'s: no read, unchanged', async () => {
    const reads = fakeReads({});
    const checks = automationTenantChecks(reads);
    expect(await checks.automationTargetsOfActiveTenants({ orgId: 'org-1', partnerId: null }, ['dev-a'])).toEqual(['dev-a']);
    expect(reads.calls).toEqual([]);
  });
});

describe('device and organization checks', () => {
  it('a device accepts automation work only while its organization is active', async () => {
    const checks = automationTenantChecks(fakeReads({ devices: { 'dev-a': 'active', 'dev-b': null, 'dev-c': 'draining' } }));
    expect(await checks.deviceTenantAcceptsAutomationWork('dev-a')).toBe(true);
    expect(await checks.deviceTenantAcceptsAutomationWork('dev-b')).toBe(false);
    expect(await checks.deviceTenantAcceptsAutomationWork('dev-c')).toBe(false);
    expect(await checks.deviceTenantAcceptsAutomationWork('dev-gone')).toBe(true);
  });

  it('an organization accepts automation work only while active', async () => {
    const checks = automationTenantChecks(fakeReads({ orgs: { 'org-a': 'active', 'org-b': 'draining' } }));
    expect(await checks.orgAcceptsAutomationWork('org-a')).toBe(true);
    expect(await checks.orgAcceptsAutomationWork('org-b')).toBe(false);
    expect(await checks.orgAcceptsAutomationWork('org-c')).toBe(false);
  });
});

describe('the exported checks read through the tenant status readers', () => {
  beforeEach(() => {
    vi.mocked(readAgentTenantStatesForOrgs).mockReset();
    vi.mocked(readPartnersAcceptingWork).mockReset();
    vi.mocked(readAgentTenantStatesForDevices).mockReset();
  });

  it('uses the organization, partner and device readers', async () => {
    vi.mocked(readAgentTenantStatesForOrgs).mockResolvedValue(new Map([['org-1', null]]));
    vi.mocked(readPartnersAcceptingWork).mockResolvedValue(new Map([['p-1', true]]));
    vi.mocked(readAgentTenantStatesForDevices).mockResolvedValue(new Map([['dev-1', 'active' as const]]));

    expect(await orgAcceptsAutomationWork('org-1')).toBe(false);
    expect(await automationOwnerAcceptsWork({ orgId: null, partnerId: 'p-1' })).toBe(true);
    await expect(assertAutomationOwnerAcceptsWork({ orgId: 'org-1', partnerId: null }))
      .rejects.toBeInstanceOf(AutomationTenantInactiveError);
    expect(await automationTargetsOfActiveTenants({ orgId: null, partnerId: 'p-1' }, ['dev-1'])).toEqual(['dev-1']);
    expect(await deviceTenantAcceptsAutomationWork('dev-1')).toBe(true);
    expect(readAgentTenantStatesForOrgs).toHaveBeenCalledWith(['org-1']);
    expect(readPartnersAcceptingWork).toHaveBeenCalledWith(['p-1']);
    expect(readAgentTenantStatesForDevices).toHaveBeenCalledWith(['dev-1']);
  });
});

describe('the refusal', () => {
  it('answers 409 TENANT_INACTIVE with a fresh body each time', async () => {
    const err = new AutomationTenantInactiveError('owner_inactive');
    const first = err.getResponse();
    const second = err.getResponse();
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({ error: err.message, message: err.message, code: 'TENANT_INACTIVE' });
    expect((await second.json()).code).toBe('TENANT_INACTIVE');
  });
});
