import { beforeEach, describe, expect, it, vi } from 'vitest';

const { auditMock, resolveMock } = vi.hoisted(() => ({ auditMock: vi.fn(), resolveMock: vi.fn() }));
vi.mock('../../db', () => ({ withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()) }));
vi.mock('../executionTargetGating', () => ({ auditRefusedExecutionGroups: auditMock }));
vi.mock('../featureConfigResolver', () => ({ resolveContainmentPolicy: resolveMock }));

import { auditRefusedPolicyGroups, readIsolationPolicy } from './policy';

const GROUPS = [
  { id: 'grp-self', refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: 'grp-self' },
  { id: 'grp-other', refusedFields: ['tags'], reason: 'refused_fields' as const, causeGroupId: 'grp-other' },
];

describe('containment policy restriction from a group keyed on device-reported fields', () => {
  beforeEach(() => vi.clearAllMocks());

  it('carries the restricting policy and group through to the isolation policy', async () => {
    resolveMock.mockResolvedValue({
      version: 1, extraAllow: [], defaultTtlHours: 72, deadManMinutes: 0, remoteRelay: true, requireSignedReleaseToken: true,
      revision: 'c1:x', isPlatformDefault: true, invalidStoredSettings: false, sourcePolicyId: null, featureLinkId: null,
      refusedGroups: GROUPS, restriction: { sourcePolicyId: 'policy-self', featureLinkId: 'link-self', groupId: 'grp-self' },
    });
    const policy = await readIsolationPolicy({ id: 'device-1', networkIsolationVersion: 99 });
    expect(policy.restriction).toEqual({ sourcePolicyId: 'policy-self', groupId: 'grp-self' });
    expect(policy.requireSignedReleaseToken).toBe(true);
  });

  it('audits which group applied as a restriction and which did not apply', () => {
    auditRefusedPolicyGroups('org-1', {
      extras: [], revision: null, refusedGroups: GROUPS, invalidStoredSettings: false,
      requireSignedReleaseToken: true, deadManSeconds: 0,
      restriction: { sourcePolicyId: 'policy-self', groupId: 'grp-self' },
    });
    expect(auditMock).toHaveBeenCalledWith('org-1', 'device.isolation.policy_group_refused', GROUPS, expect.any(Function));
    const detailsFor = auditMock.mock.calls[0]![3] as (g: { id: string }) => unknown;
    expect(detailsFor(GROUPS[0]!)).toEqual({ features: [{ policyId: 'policy-self', featureType: 'containment', outcome: 'applied_as_restriction' }] });
    expect(detailsFor(GROUPS[1]!)).toEqual({ features: [{ featureType: 'containment', outcome: 'not_applied' }] });
  });
});
