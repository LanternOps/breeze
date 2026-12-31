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
//
// The device's groups come from the shared execution member reader (#13824):
// protective rows match the device's STORED groups (restrictive), execution-gated
// rows apply only from its EXECUTION groups (capability). By default every
// stored group is refused, as a group keyed on `hostname` is.
type DeviceGroups = { storedGroupIds: string[]; executionGroupIds: string[]; refusedGroups: Array<{ id: string; refusedFields: string[] }>; notAdmittedGroupIds?: string[] };
const refusedAll = (groupIds: string[]): DeviceGroups => ({
  storedGroupIds: groupIds,
  executionGroupIds: [],
  refusedGroups: groupIds.map((id) => ({ id, refusedFields: ['hostname'] })),
});
const mockExecutionGroupsForDevice = vi.fn(async (_deviceId: string, _options: unknown): Promise<DeviceGroups> => refusedAll([]));
vi.mock('./executionGroupMembers', () => ({
  // The reader always answers notAdmittedGroupIds; the cases here set it only when it matters.
  executionGroupsForDevice: async (...args: [string, unknown]) => ({ notAdmittedGroupIds: [], ...(await mockExecutionGroupsForDevice(...args)) }),
}));
const mockResolveExecutionSafeGroupIds = vi.fn();
const mockAuditRefusedExecutionGroups = vi.fn();
vi.mock('./executionTargetGating', () => ({
  resolveExecutionSafeGroupIds: (...args: unknown[]) => mockResolveExecutionSafeGroupIds(...args),
  auditRefusedExecutionGroups: (...args: unknown[]) => mockAuditRefusedExecutionGroups(...args),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import { resolveEffectiveConfig } from './configurationPolicy';
import { db } from '../db';
import { deviceGroupMemberships } from '../db/schema';
import type { AuthContext } from '../middleware/auth';

const dialect = new PgDialect();
const fromArgs: unknown[] = [];
const whereArgs: unknown[] = [];

function selectChain(rows: unknown[]) {
  const chain: any = {
    then(resolve: (v: unknown) => void) {
      resolve(rows);
    },
  };
  for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'limit']) {
    chain[m] = () => chain;
  }
  chain.from = (table: unknown) => {
    fromArgs.push(table);
    return chain;
  };
  chain.where = (arg: unknown) => {
    whereArgs.push(arg);
    return chain;
  };
  return chain;
}

/**
 * The resolver's reads: the device, its org, then (after the member reader
 * names its groups) the assignments. `groups` is the reader's answer; a plain
 * `[{ groupId }]` list means stored groups that are all refused.
 */
function mockResolverCalls(
  deviceRows: unknown[],
  orgRows: unknown[],
  groups: Array<{ groupId: string }> | DeviceGroups,
  assignmentRows: unknown[],
) {
  mockExecutionGroupsForDevice.mockResolvedValueOnce(
    Array.isArray(groups) ? refusedAll(groups.map((g) => g.groupId)) : groups,
  );
  vi.mocked(db.select)
    .mockReturnValueOnce(selectChain(deviceRows) as any)
    .mockReturnValueOnce(selectChain(orgRows) as any)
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
    fromArgs.length = 0;
    whereArgs.length = 0;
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
    fromArgs.length = 0;
    whereArgs.length = 0;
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

describe('resolveEffectiveConfig — peripheral_control from a group the device does not execute in (#14069)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fromArgs.length = 0;
    whereArgs.length = 0;
  });

  const orgPeripheral = assignmentRow({
    assignmentId: 'asg-org', assignmentLevel: 'organization', assignmentTargetId: 'org-1',
    policyId: 'org-policy', policyName: 'Org Policy', linkSourcePolicyId: 'org-policy',
    featureType: 'peripheral_control', featureLinkId: 'link-org-pc', featurePolicyId: 'pp-org-allow', inlineSettings: null,
  });
  const groupPeripheral = assignmentRow({ featureType: 'peripheral_control', featureLinkId: 'link-grp-pc', featurePolicyId: 'pp-grp-block', inlineSettings: null });
  const waiting: DeviceGroups = { storedGroupIds: ['grp-1'], executionGroupIds: [], refusedGroups: [], notAdmittedGroupIds: ['grp-1'] };

  it('a waiting member: the winner is the link it has without the group; the group\'s link applies after admission', async () => {
    mockResolverCalls([DEVICE], [ORG], waiting, [groupPeripheral, orgPeripheral]);

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.peripheral_control).toMatchObject({ sourcePolicyId: 'org-policy', featurePolicyId: 'pp-org-allow' });
    expect(r!.restrictOnlyFeatures?.peripheral_control).toMatchObject({
      sourcePolicyId: 'grp-policy',
      sourceTargetId: 'grp-1',
      featurePolicyId: 'pp-grp-block',
      featureLinkId: 'link-grp-pc',
      deviceOrgId: 'org-1',
      appliesAfterAdmission: true,
    });
    // The group's link is not part of what the device gets in full.
    expect(r!.inheritanceChain.map((entry) => entry.policyId)).toEqual(['org-policy']);
    expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('a refused group: the group\'s link is a restriction, not marked as applying after admission, and not audited as held back', async () => {
    mockResolverCalls([DEVICE], [ORG], [{ groupId: 'grp-1' }], [groupPeripheral, orgPeripheral]);

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.peripheral_control).toMatchObject({ sourcePolicyId: 'org-policy' });
    expect(r!.restrictOnlyFeatures?.peripheral_control).toMatchObject({ sourcePolicyId: 'grp-policy' });
    expect(r!.restrictOnlyFeatures?.peripheral_control).not.toHaveProperty('appliesAfterAdmission');
    const [, , , detailsFor] = mockAuditRefusedExecutionGroups.mock.calls[0]!;
    expect((detailsFor as (g: { id: string }) => Record<string, unknown>)({ id: 'grp-1' }).features).toEqual([]);
  });

  it('with no other link the group\'s link is the restriction and there is no winner', async () => {
    mockResolverCalls([DEVICE], [ORG], waiting, [groupPeripheral]);

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.peripheral_control).toBeUndefined();
    expect(r!.restrictOnlyFeatures?.peripheral_control).toMatchObject({ sourcePolicyId: 'grp-policy' });
  });

  it('a group link that would not have won is no restriction', async () => {
    const deviceRow = assignmentRow({
      assignmentId: 'asg-dev', assignmentLevel: 'device', assignmentTargetId: 'dev-1',
      policyId: 'dev-policy', policyName: 'Device Policy', linkSourcePolicyId: 'dev-policy',
      featureType: 'peripheral_control', featureLinkId: 'link-dev-pc', featurePolicyId: 'pp-dev', inlineSettings: null,
    });
    mockResolverCalls([DEVICE], [ORG], waiting, [deviceRow, groupPeripheral]);

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.peripheral_control).toMatchObject({ sourcePolicyId: 'dev-policy' });
    expect(r!.restrictOnlyFeatures).toBeUndefined();
  });

  it('an admitted member (or an ordinary group\'s member) gets the group\'s link as the plain winner', async () => {
    mockResolverCalls([DEVICE], [ORG], { storedGroupIds: ['grp-1'], executionGroupIds: ['grp-1'], refusedGroups: [] }, [groupPeripheral, orgPeripheral]);

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.peripheral_control).toMatchObject({ sourcePolicyId: 'grp-policy', featurePolicyId: 'pp-grp-block' });
    expect(r!.restrictOnlyFeatures).toBeUndefined();
  });

  it('a remote_access restriction from a reviewed group the device waits in is marked too', async () => {
    mockResolverCalls([DEVICE], [ORG], waiting, [assignmentRow({ featureType: 'remote_access', featureLinkId: 'link-ra' })]);

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.restrictOnlyFeatures?.remote_access).toMatchObject({ sourcePolicyId: 'grp-policy', appliesAfterAdmission: true });
  });
});

describe('resolveEffectiveConfig — the device\'s groups come from the shared execution member reader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fromArgs.length = 0;
    whereArgs.length = 0;
  });

  it('asks the reader for this device with device-scope judging and the caller\'s executor, and reads no membership row itself', async () => {
    mockResolverCalls([DEVICE], [ORG], [{ groupId: 'grp-1' }], [assignmentRow({ featureType: 'security', featureLinkId: 'link-security' })]);

    await resolveEffectiveConfig('dev-1', systemAuth);

    expect(mockExecutionGroupsForDevice).toHaveBeenCalledTimes(1);
    expect(mockExecutionGroupsForDevice).toHaveBeenCalledWith('dev-1', { scope: 'device', executor: db });
    expect(mockResolveExecutionSafeGroupIds).not.toHaveBeenCalled();
    expect(fromArgs).not.toContain(deviceGroupMemberships);
    expect(db.select).toHaveBeenCalledTimes(3);
  });

  it('effective config: protective rows match stored groups (restrictive); execution-gated rows need an execution group (capability)', async () => {
    // grp-stored: the device is a stored member, the group is refused.
    // grp-admitted: a reviewed group the device was admitted to, with no stored row.
    mockResolverCalls(
      [DEVICE],
      [ORG],
      {
        storedGroupIds: ['grp-stored'],
        executionGroupIds: ['grp-admitted'],
        refusedGroups: [{ id: 'grp-stored', refusedFields: ['hostname'] }],
      },
      [
        assignmentRow({ assignmentTargetId: 'grp-stored', featureType: 'security', featureLinkId: 'link-security' }),
        assignmentRow({ assignmentTargetId: 'grp-stored', featureType: 'automation', featureLinkId: 'link-automation' }),
        assignmentRow({ assignmentId: 'asg-adm', assignmentTargetId: 'grp-admitted', policyId: 'adm-policy', policyName: 'Admitted Policy', linkSourcePolicyId: 'adm-policy', featureType: 'pam', featureLinkId: 'link-pam' }),
        assignmentRow({ assignmentId: 'asg-adm', assignmentTargetId: 'grp-admitted', policyId: 'adm-policy', policyName: 'Admitted Policy', linkSourcePolicyId: 'adm-policy', featureType: 'patch', featureLinkId: 'link-patch' }),
      ],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    // Assignments are read for the stored and the execution groups.
    const { params } = dialect.sqlToQuery(whereArgs[2] as never);
    expect(params).toEqual(expect.arrayContaining(['grp-stored', 'grp-admitted']));
    // Protective from a stored (refused) group: applies.
    expect(r!.features.security).toMatchObject({ sourceTargetId: 'grp-stored' });
    // Execution-gated from a stored group that is not an execution group: held back.
    expect(r!.features.automation).toBeUndefined();
    // Execution-gated from an execution group: applies.
    expect(r!.features.pam).toMatchObject({ sourceTargetId: 'grp-admitted', sourcePolicyId: 'adm-policy' });
    // Protective from a group the device is not a stored member of: not matched.
    expect(r!.features.patch).toBeUndefined();
    expect(r!.inheritanceChain.map((entry) => entry.targetId).sort()).toEqual(['grp-admitted', 'grp-stored']);
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledTimes(1);
    const [, , groups, detailsFor] = mockAuditRefusedExecutionGroups.mock.calls[0]!;
    expect(groups).toEqual([{ id: 'grp-stored', refusedFields: ['hostname'] }]);
    expect((detailsFor as (g: { id: string }) => Record<string, unknown>)({ id: 'grp-stored' }).features).toEqual([
      { policyId: 'grp-policy', policyName: 'Group Policy', featureType: 'automation', outcome: 'not_applied' },
    ]);
  });

  it('a stored group that is also an execution group delivers every feature and audits nothing', async () => {
    mockResolverCalls(
      [DEVICE],
      [ORG],
      { storedGroupIds: ['grp-1'], executionGroupIds: ['grp-1'], refusedGroups: [] },
      [
        assignmentRow({ featureType: 'automation', featureLinkId: 'link-automation' }),
        assignmentRow({ featureType: 'security', featureLinkId: 'link-security' }),
      ],
    );

    const r = await resolveEffectiveConfig('dev-1', systemAuth);

    expect(r!.features.automation).toMatchObject({ sourceTargetId: 'grp-1' });
    expect(r!.features.security).toMatchObject({ sourceTargetId: 'grp-1' });
    expect(r!.restrictOnlyFeatures).toBeUndefined();
    expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('a device with no groups matches no device_group assignment', async () => {
    mockResolverCalls([DEVICE], [ORG], { storedGroupIds: [], executionGroupIds: [], refusedGroups: [] }, []);

    await resolveEffectiveConfig('dev-1', systemAuth);

    const { sql: text } = dialect.sqlToQuery(whereArgs[2] as never);
    expect(text).not.toContain('device_group');
  });
});
