import { describe, it, expect, vi, beforeEach } from 'vitest';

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
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' as const })),
}));

// Field-provenance tiering: a refused device_group must still be honored for a
// PROTECTIVE feature type (hardening/monitoring/etc — restricts/detects only)
// and only excluded for an EXECUTION_GATED feature type (installs, runs code,
// grants access) assigned at that same group. See filterEngine.ts's field
// classification and executionTargetGating.ts.
const mockResolveExecutionSafeGroupIds = vi.fn(async (groupIds: string[]) => ({
  allowedGroupIds: [] as string[],
  refusedGroups: groupIds.map((id) => ({ id, refusedFields: ['hostname'] })),
}));
const mockAuditRefusedExecutionGroups = vi.fn();
vi.mock('./executionTargetGating', () => ({
  resolveExecutionSafeGroupIds: (...args: [string[]]) => mockResolveExecutionSafeGroupIds(...args),
  auditRefusedExecutionGroups: (...args: unknown[]) => mockAuditRefusedExecutionGroups(...args),
}));

import { resolveEffectiveConfig } from './configurationPolicy';
import { db } from '../db';
import type { AuthContext } from '../middleware/auth';

function selectChain(rows: unknown[]) {
  const chain: any = {
    then(resolve: (v: unknown) => void) {
      resolve(rows);
    },
  };
  for (const m of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy', 'limit']) {
    chain[m] = () => chain;
  }
  return chain;
}

function mockResolverCalls(
  deviceRows: unknown[],
  orgRows: unknown[],
  groupRows: unknown[],
  assignmentRows: unknown[],
) {
  vi.mocked(db.select)
    .mockReturnValueOnce(selectChain(deviceRows) as any)
    .mockReturnValueOnce(selectChain(orgRows) as any)
    .mockReturnValueOnce(selectChain(groupRows) as any)
    .mockReturnValueOnce(selectChain(assignmentRows) as any);
}

const DEVICE = { id: 'dev-1', orgId: 'org-1', siteId: 'site-1', deviceRole: 'workstation', osType: 'windows' };
const ORG = { partnerId: 'ptr-1' };

const systemAuth = {
  user: { id: 'system', email: 'system', name: 'System', isPlatformAdmin: false },
  token: {} as any,
  partnerId: null,
  orgId: null,
  scope: 'system',
  accessibleOrgIds: null,
  orgCondition: () => undefined,
  canAccessOrg: () => true,
} as unknown as AuthContext;

function assignmentRow(over: Record<string, unknown>) {
  return {
    assignmentId: 'asg-grp',
    assignmentLevel: 'device_group',
    assignmentTargetId: 'grp-1',
    assignmentPriority: 10,
    assignmentCreatedAt: new Date('2026-01-01T00:00:00Z'),
    policyId: 'grp-policy',
    policyName: 'Group Policy',
    featureLinkId: 'link-1',
    featurePolicyId: null,
    inlineSettings: { on: true },
    inherited: false,
    linkSourcePolicyId: 'grp-policy',
    ...over,
  };
}

describe('resolveEffectiveConfig — refused device_group tiering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveExecutionSafeGroupIds.mockImplementation(async (groupIds: string[]) => ({
      allowedGroupIds: [],
      refusedGroups: groupIds.map((id) => ({ id, refusedFields: ['hostname'] })),
    }));
  });

  it('still applies a PROTECTIVE feature type assignment from a refused group (hardening must not silently drop)', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'security', featureLinkId: 'link-security' })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.security).toBeDefined();
    expect(r!.features.security!.sourceLevel).toBe('device_group');
    expect(r!.features.security!.sourceTargetId).toBe('grp-1');
  });

  it('drops an EXECUTION_GATED feature type assignment from a refused group (falls back to no grant)', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'automation', featureLinkId: 'link-automation' })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.automation).toBeUndefined();
  });

  it('applies protective and drops execution_gated in the same resolve pass, from the same refused group', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [
        assignmentRow({ featureType: 'security', featureLinkId: 'link-security' }),
        assignmentRow({ featureType: 'pam', featureLinkId: 'link-pam' }),
      ],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.security).toBeDefined();
    expect(r!.features.pam).toBeUndefined();
  });

  // Patch and backup are protective (ring/schedule
  // metadata and a profile/destination reference respectively — neither
  // delivers a credential), so a legitimate hostname- or tag-keyed group
  // must still receive them even when the group itself is refused as an
  // execution target.
  it('still applies a patch assignment from a refused group (a legitimate hostname-keyed patch ring must keep patching)', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'patch', featureLinkId: 'link-patch' })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.patch).toBeDefined();
    expect(r!.features.patch!.sourceLevel).toBe('device_group');
  });

  it('still applies a backup assignment from a refused group (a legitimate hostname-keyed backup group must keep backing up)', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'backup', featureLinkId: 'link-backup' })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.backup).toBeDefined();
    expect(r!.features.backup!.sourceLevel).toBe('device_group');
  });

  it('drops a remote_access assignment from a refused group (session grant, not merely protective)', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'remote_access', featureLinkId: 'link-remote-access' })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.remote_access).toBeUndefined();
  });
});

// Membership decided by fields the device reports about itself may restrict a
// device but never grant it anything. A remote_access row from such a group is
// not used as the winner (it could otherwise widen nothing, but its absence
// widens everything), so the resolver hands it back as a restriction to apply
// on top of whatever the device otherwise resolves to.
describe('resolveEffectiveConfig — remote_access from a self-reported-field group restricts only', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveExecutionSafeGroupIds.mockImplementation(async (groupIds: string[]) => ({
      allowedGroupIds: [],
      refusedGroups: groupIds.map((id) => ({ id, refusedFields: ['hostname'] })),
    }));
  });

  it('returns the would-be winning remote_access row as a restriction when nothing else applies', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'remote_access', featureLinkId: 'link-ra', inlineSettings: { webrtcDesktop: false } })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.remote_access).toBeUndefined();
    expect(r!.restrictOnlyFeatures?.remote_access).toMatchObject({
      sourcePolicyId: 'grp-policy',
      sourcePolicyName: 'Group Policy',
      sourceLevel: 'device_group',
      sourceTargetId: 'grp-1',
      inlineSettings: { webrtcDesktop: false },
      // What a consumer needs to record an unreadable restriction.
      featureLinkId: 'link-ra',
      deviceOrgId: 'org-1',
    });
  });

  it('keeps the next assignment as the winner and the self-reported-field row as a restriction beside it', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [
        assignmentRow({
          assignmentId: 'asg-org', assignmentLevel: 'organization', assignmentTargetId: 'org-1',
          policyId: 'org-policy', policyName: 'Org Policy', linkSourcePolicyId: 'org-policy',
          featureType: 'remote_access', featureLinkId: 'link-org-ra', inlineSettings: { vncRelay: false },
        }),
        assignmentRow({ featureType: 'remote_access', featureLinkId: 'link-ra', inlineSettings: { webrtcDesktop: false } }),
      ],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.remote_access).toMatchObject({ sourcePolicyId: 'org-policy', sourceLevel: 'organization' });
    expect(r!.restrictOnlyFeatures?.remote_access).toMatchObject({ sourcePolicyId: 'grp-policy' });
  });

  it('adds no restriction when the self-reported-field row would not have won anyway', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [
        assignmentRow({
          assignmentId: 'asg-dev', assignmentLevel: 'device', assignmentTargetId: 'dev-1',
          policyId: 'dev-policy', policyName: 'Device Policy', linkSourcePolicyId: 'dev-policy',
          featureType: 'remote_access', featureLinkId: 'link-dev-ra', inlineSettings: { webrtcDesktop: true },
        }),
        assignmentRow({ featureType: 'remote_access', featureLinkId: 'link-ra', inlineSettings: { webrtcDesktop: false } }),
      ],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.remote_access).toMatchObject({ sourcePolicyId: 'dev-policy' });
    expect(r!.restrictOnlyFeatures?.remote_access).toBeUndefined();
  });

  it('returns a would-be winning containment row as a restriction too', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'containment', featureLinkId: 'link-ct', inlineSettings: { version: 1, requireSignedReleaseToken: true } })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.containment).toBeUndefined();
    expect(r!.restrictOnlyFeatures?.containment).toMatchObject({ sourcePolicyId: 'grp-policy', sourceTargetId: 'grp-1' });
  });

  it('never turns other execution-gated features into restrictions', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [assignmentRow({ featureType: 'automation', featureLinkId: 'link-automation' })],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.automation).toBeUndefined();
    expect(r!.restrictOnlyFeatures?.automation).toBeUndefined();
  });

  it('names the policy and feature in the audit event for the group', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      [{ groupId: 'grp-1' }],
      [
        assignmentRow({ featureType: 'remote_access', featureLinkId: 'link-ra' }),
        assignmentRow({ featureType: 'automation', featureLinkId: 'link-automation' }),
        assignmentRow({ featureType: 'security', featureLinkId: 'link-security' }),
      ],
    );

    await resolveEffectiveConfig('dev-1', systemAuth);

    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledTimes(1);
    const [orgId, action, groups, detailsFor] = mockAuditRefusedExecutionGroups.mock.calls[0]!;
    expect(orgId).toBe('org-1');
    expect(action).toBe('config_policy.execution_target_refused_agent_reported_fields');
    expect(groups).toEqual([{ id: 'grp-1', refusedFields: ['hostname'] }]);
    expect(typeof detailsFor).toBe('function');
    const details = (detailsFor as (g: { id: string }) => Record<string, unknown>)({ id: 'grp-1' });
    expect(details.features).toEqual([
      { policyId: 'grp-policy', policyName: 'Group Policy', featureType: 'remote_access', outcome: 'applied_as_restriction' },
      { policyId: 'grp-policy', policyName: 'Group Policy', featureType: 'automation', outcome: 'not_applied' },
    ]);
  });
});
