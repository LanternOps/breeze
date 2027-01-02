import { beforeEach, describe, expect, it, vi } from 'vitest';

const { insertMock, updateMock, selectMock } = vi.hoisted(() => ({
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  selectMock: vi.fn(),
}));

// The Breeze-managed org refusal is classified elsewhere (protectedOrg.test.ts); an ordinary org here.
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../db', () => ({
  hasDbAccessContext: () => false,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  db: { insert: insertMock, update: updateMock, select: selectMock },
}));

// Cut middleware/auth's transitive pull on the full schema barrel (via the
// MFA gate). The gate itself is covered by aiToolMfaGate.routeParity.contract.test.ts.
vi.mock('../middleware/auth', () => ({ hasSatisfiedMfa: () => true }));
vi.mock('../db/schema/patches', () => ({
  patchPolicies: {
    id: 'patchPolicies.id',
    partnerId: 'patchPolicies.partnerId',
    kind: 'patchPolicies.kind',
    name: 'patchPolicies.name',
    enabled: 'patchPolicies.enabled',
    autoApprove: 'patchPolicies.autoApprove',
    ringOrder: 'patchPolicies.ringOrder',
    createdAt: 'patchPolicies.createdAt',
    description: 'patchPolicies.description',
    deferralDays: 'patchPolicies.deferralDays',
    deadlineDays: 'patchPolicies.deadlineDays',
    gracePeriodHours: 'patchPolicies.gracePeriodHours',
    categories: 'patchPolicies.categories',
    excludeCategories: 'patchPolicies.excludeCategories',
  },
}));
vi.mock('../db/schema/softwarePolicies', () => ({ softwarePolicies: {} }));
vi.mock('../db/schema/peripheralControl', () => ({ peripheralPolicies: {} }));
vi.mock('../db/schema/backup', () => ({ backupConfigs: {}, backupProfiles: {} }));
vi.mock('../db/schema/configurationPolicies', () => ({ configPolicyBackupSettings: {} }));
vi.mock('../jobs/peripheralJobs', () => ({
  resolvePeripheralPolicyDeviceIds: vi.fn(async () => []),
  schedulePeripheralPolicyDevices: vi.fn(async () => undefined),
}));
vi.mock('./patchCompliance/marks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./patchCompliance/marks')>()), schedulePatchComplianceMarks: vi.fn(),
}));
vi.mock('./aiToolsSoftwarePolicyAudit', () => ({
  auditSoftwarePolicyToolEvent: vi.fn(),
  summarizeEnforcementChange: vi.fn(() => ({})),
  remediationOptionsArmsAutoInstall: vi.fn(() => false),
  AI_AUTO_INSTALL_REFUSAL_MESSAGE: 'AI_AUTO_INSTALL_REFUSAL_MESSAGE (mocked)',
}));

import { registerPolicyPrereqTools } from './aiToolsPolicyPrereqs';
import { schedulePatchComplianceMarks } from './patchCompliance/marks';

const PARTNER_ID = '00000000-0000-0000-0000-000000000001';
const RING_ID = '22222222-2222-2222-2222-222222222222';

function makeAuth(partnerOrgAccess: 'all' | 'selected') {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'partner',
    partnerId: PARTNER_ID,
    partnerOrgAccess,
    orgId: null,
    accessibleOrgIds: [],
    canAccessOrg: () => false,
    orgCondition: () => undefined,
  } as any;
}

function getUpdateRingsTool() {
  const tools = new Map<string, any>();
  registerPolicyPrereqTools(tools);
  const tool = tools.get('manage_update_rings');
  if (!tool) throw new Error('manage_update_rings tool not registered');
  return tool;
}

function mockExistingRing() {
  selectMock.mockReturnValue({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(async () => [{ id: RING_ID, partnerId: PARTNER_ID, name: 'Pilot', kind: 'ring' }]),
      })),
    })),
  });
}

describe('manage_update_rings partner-wide capability gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('create returns a JSON error requiring full partner org access for selected access', async () => {
    const output = await getUpdateRingsTool().handler(
      { action: 'create', name: 'Pilot' },
      makeAuth('selected'),
    );

    expect(typeof output).toBe('string');
    expect(JSON.parse(output).error).toMatch(/full partner org access/i);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('create proceeds for all access', async () => {
    insertMock.mockReturnValue({
      values: vi.fn(() => ({
        returning: vi.fn(async () => [{ id: RING_ID, name: 'Pilot' }]),
      })),
    });

    const output = await getUpdateRingsTool().handler(
      { action: 'create', name: 'Pilot' },
      makeAuth('all'),
    );

    expect(JSON.parse(output)).toMatchObject({ success: true, ringId: RING_ID });
    expect(insertMock).toHaveBeenCalledOnce();
  });

  it('update returns a JSON error requiring full partner org access for selected access', async () => {
    mockExistingRing();

    const output = await getUpdateRingsTool().handler(
      { action: 'update', ringId: RING_ID, name: 'Production' },
      makeAuth('selected'),
    );

    expect(typeof output).toBe('string');
    expect(JSON.parse(output).error).toMatch(/full partner org access/i);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a new name leaves its devices as they were', { name: 'Production' }, 0],
    ['a new deadline has them judged again', { name: 'Production', deadlineDays: 3 }, 1],
  ])('update proceeds for all access: %s', async (_, changes, marks) => {
    mockExistingRing();
    updateMock.mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    });

    const output = await getUpdateRingsTool().handler(
      { action: 'update', ringId: RING_ID, ...changes },
      makeAuth('all'),
    );

    expect(JSON.parse(output).success).toBe(true);
    expect(updateMock).toHaveBeenCalledOnce();
    expect(vi.mocked(schedulePatchComplianceMarks).mock.calls).toEqual(Array(marks).fill([{ kind: 'ring', ringId: RING_ID }]));
  });
});

// #14133: the ring's outcome switches are optional on create and update.
describe('manage_update_rings outcome switches (#14133)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockInsert() {
    const values = vi.fn((_row: Record<string, unknown>) => ({ returning: vi.fn(async () => [{ id: RING_ID, name: 'Pilot' }]) }));
    insertMock.mockReturnValue({ values });
    return values;
  }

  it('create defaults both switches to true and persists explicit false', async () => {
    let values = mockInsert();
    await getUpdateRingsTool().handler({ action: 'create', name: 'Pilot' }, makeAuth('all'));
    expect(values.mock.calls[0]![0]).toMatchObject({ holdFailingVersions: true, restorePreviousOnMissing: true });

    values = mockInsert();
    await getUpdateRingsTool().handler(
      { action: 'create', name: 'Pilot', holdFailingVersions: false, restorePreviousOnMissing: false },
      makeAuth('all'),
    );
    expect(values.mock.calls[0]![0]).toMatchObject({ holdFailingVersions: false, restorePreviousOnMissing: false });
  });

  it('update writes only the switches it was given', async () => {
    mockExistingRing();
    const set = vi.fn((_updates: Record<string, unknown>) => ({ where: vi.fn().mockResolvedValue(undefined) }));
    updateMock.mockReturnValue({ set });

    await getUpdateRingsTool().handler(
      { action: 'update', ringId: RING_ID, holdFailingVersions: false },
      makeAuth('all'),
    );

    const updates = set.mock.calls[0]![0];
    expect(updates.holdFailingVersions).toBe(false);
    expect(updates).not.toHaveProperty('restorePreviousOnMissing');
  });
});
