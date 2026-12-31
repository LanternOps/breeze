import { beforeEach, describe, expect, it, vi } from 'vitest';

const ledgerMock = vi.hoisted(() => ({
  loadLedger: vi.fn(),
  lockReportRun: vi.fn(),
  markRolledBack: vi.fn(async () => undefined),
}));
vi.mock('./ledger', () => ledgerMock);

const configPolicyMock = vi.hoisted(() => ({
  listFeatureLinks: vi.fn(),
  policyAccessCondition: vi.fn(() => undefined),
  updateConfigPolicy: vi.fn(),
  updateFeatureLink: vi.fn(),
}));
vi.mock('../configurationPolicy', () => configPolicyMock);

const CODE_AUTHORITY = vi.hoisted(() => ({ scriptsExecute: false, canAccessOrg: () => false }));
const codeAuthorityForToolCaller = vi.hoisted(() => vi.fn());
vi.mock('../configPolicyCodeAuthoring', async (importOriginal) => ({
  ...await importOriginal<typeof import('../configPolicyCodeAuthoring')>(),
  codeAuthorityForToolCaller,
}));
const deviceGroupDeleteMock = vi.hoisted(() => ({ deleteDeviceGroup: vi.fn() }));
vi.mock('../deviceGroupDelete', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../deviceGroupDelete')>();
  return { ...actual, deleteDeviceGroup: deviceGroupDeleteMock.deleteDeviceGroup };
});

const deviceFunctionMock = vi.hoisted(() => ({ restoreDeviceFunction: vi.fn(async () => ({ outcome: 'restored', supersededAssessmentId: null })) }));
vi.mock('../deviceFunction', () => deviceFunctionMock);

const groupMembershipMock = vi.hoisted(() => ({
  addManualGroupMemberships: vi.fn(async () => ({ added: [], skipped: 0 })),
  removeManualGroupMemberships: vi.fn(async () => ({ removed: [], notMember: [] })),
  validateManualMembershipDevices: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../groupMembership', () => groupMembershipMock);

const partnerWideMock = vi.hoisted(() => ({ canManagePartnerWidePolicies: vi.fn(() => false) }));
vi.mock('../partnerWideAccess', () => partnerWideMock);

const groupReevalMock = vi.hoisted(() => ({ requestDeviceGroupReevaluationAfterCommit: vi.fn() }));
vi.mock('../../jobs/deviceGroupJobs', () => groupReevalMock);

const peripheralJobsMock = vi.hoisted(() => ({ schedulePeripheralPolicyDevice: vi.fn(async () => undefined) }));
vi.mock('../../jobs/peripheralJobs', () => peripheralJobsMock);

const auditMock = vi.hoisted(() => ({
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ fake: true })),
}));
vi.mock('../auditEvents', () => auditMock);

const monitorAttachMock = vi.hoisted(() => ({ snapshotFleetMonitors: vi.fn() }));
vi.mock('./monitorAttachments', () => monitorAttachMock);
vi.mock('../monitors/monitorService', () => ({ getMonitorDefinition: vi.fn(), updateMonitorDefinition: vi.fn() }));

// --- Table-routed fake db ---------------------------------------------------
type Row = Record<string, unknown>;
const dbHolder = vi.hoisted(() => ({
  selectQueues: new Map<unknown, Row[][]>(),
  updateQueues: new Map<unknown, Row[][]>(),
  updates: [] as Array<{ table: unknown; set: Record<string, unknown>; where?: unknown }>,
  deletes: [] as Array<{ table: unknown; where?: unknown }>,
}));
function selectSeed(table: unknown, rows: Row[]) {
  const q = dbHolder.selectQueues.get(table) ?? [];
  q.push(rows);
  dbHolder.selectQueues.set(table, q);
}
function updateSeed(table: unknown, rows: Row[]) {
  const q = dbHolder.updateQueues.get(table) ?? [];
  q.push(rows);
  dbHolder.updateQueues.set(table, q);
}
vi.mock('../../db', () => ({
  hasDbAccessContext: () => false,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  db: {
    select: (_proj?: unknown) => ({
      from: (table: unknown) => {
        const q = dbHolder.selectQueues.get(table) ?? [];
        const rows = q.shift() ?? [];
        const withLimit = (r: Row[]) => {
          const p = Promise.resolve(r) as Promise<Row[]> & { limit?: (n: number) => Promise<Row[]> };
          p.limit = (n: number) => Promise.resolve(r.slice(0, n));
          return p;
        };
        return { where: (_cond: unknown) => withLimit(rows) };
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        const entry = { table, set } as { table: unknown; set: Record<string, unknown>; where?: unknown };
        dbHolder.updates.push(entry);
        const q = dbHolder.updateQueues.get(table) ?? [];
        const rows = q.shift() ?? [];
        return { where: (cond: unknown) => { entry.where = cond; return { returning: (_p?: unknown) => Promise.resolve(rows) }; } };
      },
    }),
    delete: (table: unknown) => ({
      where: (cond: unknown) => { dbHolder.deletes.push({ table, where: cond }); return Promise.resolve(); },
    }),
    transaction: (cb: (tx?: unknown) => Promise<unknown>) => cb(),
  },
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { rollbackFleetDesign } from './rollback';
import { snapshotLinks } from './apply';
import { FleetDesignApplyError } from './preview';
import { DeviceGroupDeleteError } from '../deviceGroupDelete';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceFunctionAssessments, deviceGroupMemberships, deviceGroups, devices, scripts, scriptTags, scriptToTags } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { FleetDesignLedgerRow } from './ledger';

const ORG = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: 'user',
    user: { id: USER, email: 'tech@example.com', name: 'Tech', isPlatformAdmin: false },
    token: null,
    partnerId: null,
    orgId: ORG,
    scope: 'organization',
    accessibleOrgIds: [ORG],
    partnerOrgAccess: null,
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    ...overrides,
  } as unknown as AuthContext;
}

function row(overrides: Partial<FleetDesignLedgerRow>): FleetDesignLedgerRow {
  return {
    id: overrides.id ?? 'row-id',
    orgId: ORG,
    reportRunId: RUN,
    itemRef: 'x',
    itemKind: 'function',
    status: 'applied',
    step: 1,
    createdRefs: {},
    beforeImage: null,
    error: null,
    appliedByUserId: USER,
    appliedAt: new Date('2026-09-01T00:00:00Z'),
    rolledBackByUserId: null,
    rolledBackAt: null,
    ...overrides,
  } as unknown as FleetDesignLedgerRow;
}

function lockedOk() {
  return { reportRunId: RUN, reportId: 'report-1', orgId: ORG, outcome: null, summary: null };
}

beforeEach(() => {
  vi.clearAllMocks();
  codeAuthorityForToolCaller.mockResolvedValue(CODE_AUTHORITY);
  dbHolder.selectQueues.clear();
  dbHolder.updateQueues.clear();
  dbHolder.updates.length = 0;
  dbHolder.deletes.length = 0;
  ledgerMock.markRolledBack.mockResolvedValue(undefined);
  ledgerMock.lockReportRun.mockResolvedValue(lockedOk());
  groupMembershipMock.validateManualMembershipDevices.mockResolvedValue({ ok: true });
});

describe('rollbackFleetDesign — not found', () => {
  it('throws FleetDesignApplyError(not_found) when the report run does not lock', async () => {
    ledgerMock.lockReportRun.mockResolvedValue(null);
    await expect(rollbackFleetDesign(makeAuth(), RUN)).rejects.toBeInstanceOf(FleetDesignApplyError);
    await expect(rollbackFleetDesign(makeAuth(), RUN)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('rollbackFleetDesign — reverse order', () => {
  // NOTE: a step-3 policy row is deliberately excluded from this ordering
  // test — it's covered on its own below ("archives the policy, deletes the
  // assignment, and marks the ledger row rolled back when links still
  // match"), which used to document a real bug in rollbackPolicy's "still
  // matches" comparison (fixed; see that test's comment) and is kept
  // separate rather than folded in here.
  it('processes rows in reverse step order, continuing past a retired source refusal', async () => {
    const roleRow = row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: { deviceRole: 'workstation', deviceRoleSource: 'discovered' }, createdRefs: { deviceRole: 'server' } });
    const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-retired' }, beforeImage: { inlineSettings: { watches: [{ name: 'Spooler', enabled: true }] } } });
    const functionRow = row({ id: 'function-1', itemRef: 'functions:printer_server', itemKind: 'function', step: 1, createdRefs: { groupId: 'g-missing' }, beforeImage: { memberships: [], priorAssessmentIdByDevice: {} } });

    ledgerMock.loadLedger.mockResolvedValue([roleRow, retiredRow, functionRow]);

    // role correction
    updateSeed(devices, [{ id: 'd9' }]);
    // retired
    selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([
      { id: 'link-retired', featureType: 'monitoring', featurePolicyId: null, inlineSettings: { watches: [{ name: 'Spooler', enabled: false }] } },
    ]);
    configPolicyMock.updateFeatureLink.mockResolvedValue({ id: 'link-retired' });
    selectSeed(configPolicyFeatureLinks, [{ id: 'link-retired', featureType: 'monitoring' }]);
    // function: group already gone → early return (no further db calls needed)

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.rolledBack).toEqual(expect.arrayContaining(['roleCorrections:d9', 'functions:printer_server']));
    expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
    // Successful rows retain their reverse-step order across the refusal.
    const order = auditMock.writeAuditEvent.mock.calls.map((c) => (c[1] as { details: { itemRef: string } }).details.itemRef);
    expect(order).toEqual(['roleCorrections:d9', 'functions:printer_server']);
  });

});

describe('rollbackFleetDesign — policy row', () => {
  const links = [{ id: 'link-mon', featureType: 'monitors', featurePolicyId: null, inlineSettings: { items: [{ monitorId: 'mon-1', enabled: true }] } }];

  it('refuses with modified_since_apply when the links no longer equal the linksSnapshot, and the row stays applied', async () => {
    const policyRow = row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(links) } });
    ledgerMock.loadLedger.mockResolvedValue([policyRow]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    // Current links differ from the snapshot (a technician edited them by hand).
    configPolicyMock.listFeatureLinks.mockResolvedValue([{ ...links[0], inlineSettings: { items: [] } }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'modified_since_apply' }]);
    expect(result.rolledBack).toEqual([]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it('refuses with modified_since_apply when a Privileged Access link was added after apply, before any write', async () => {
    // Apply never writes a pam link, and the snapshot compares monitoring links
    // only. Rolling back would unassign and archive the policy, handing its
    // devices to another policy's PAM settings: someone owns it now.
    const policyRow = row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(links) } });
    ledgerMock.loadLedger.mockResolvedValue([policyRow]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([
      ...links,
      { id: 'link-pam', featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled: false } },
    ]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'modified_since_apply' }]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it.each(['automation', 'compliance', 'patch'])('refuses with modified_since_apply when a %s link was added after apply, before any write', async (featureType) => {
    // Apply writes monitoring links only; a script-bearing link added since
    // means the policy is someone's now, and unassigning it would hand its
    // devices to another policy's scripts.
    const policyRow = row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(links) } });
    ledgerMock.loadLedger.mockResolvedValue([policyRow]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([
      ...links,
      { id: 'link-added', featureType, featurePolicyId: null, inlineSettings: {} },
    ]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'modified_since_apply' }]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it.each(['monitoring', 'alertRule'])('refuses a historical %s snapshot even when live links filter it out', async (key) => {
    ledgerMock.loadLedger.mockResolvedValue([row({ itemKind: 'policy', itemRef: 'policy:file_server', step: 3,
      createdRefs: { policyId: 'p1', linksSnapshot: { monitoring: null, alertRule: null, [key]: { items: [] } } },
    })]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);
    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'legacy_source_retired' }]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it.each(['monitoringLinkId', 'alertRuleLinkId'])('refuses a historical %s target without a snapshot', async (key) => {
    ledgerMock.loadLedger.mockResolvedValue([row({ itemKind: 'policy', itemRef: 'policy:file_server', step: 3,
      createdRefs: { policyId: 'p1', [key]: 'legacy-link' },
    })]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);
    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'legacy_source_retired' }]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it('reports a retired source for an archived legacy policy', async () => {
    ledgerMock.loadLedger.mockResolvedValue([row({ itemKind: 'policy', itemRef: 'policy:file_server', step: 3,
      createdRefs: { policyId: 'p1', monitoringLinkId: 'legacy-link' },
    })]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'archived' }]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);
    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'legacy_source_retired' }]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  // Both sides of the linksSnapshot comparison go through canonical(): a
  // mocked ledger row never crosses a jsonb round trip, so this suite cannot
  // see the key-order difference the integration suite (case 6) proved on
  // real Postgres. The assertion here is the sequence, not the comparison.
  it('archives the policy, deletes the assignment, and marks the ledger row rolled back when links still match', async () => {
    const policyRow = row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(links) } });
    ledgerMock.loadLedger.mockResolvedValue([policyRow]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue(links);
    configPolicyMock.updateConfigPolicy.mockResolvedValue({ id: 'p1', status: 'archived' });

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(dbHolder.deletes).toContainEqual({ table: configPolicyAssignments, where: expect.anything() });
    expect(configPolicyMock.updateConfigPolicy).toHaveBeenCalledWith('p1', { status: 'archived' }, expect.anything());
    expect(ledgerMock.markRolledBack).toHaveBeenCalledWith(['policy-1'], ORG, USER);
    expect(result.rolledBack).toEqual(['policy:file_server']);
    expect(result.refused).toEqual([]);
  });

  // W05c2: a policy applied as monitor attachments also compares the created
  // definitions' author fields against the apply-time snapshot.
  describe('monitor-attachment policies (W05c2)', () => {
    const monitorLinks = [{ id: 'link-m', featureType: 'monitors', featurePolicyId: null, inlineSettings: { inheritance: 'cumulative', items: [{ monitorId: 'mon-1', enabled: true }] } }];
    const snap = { 'mon-1': { name: 'Disk', condition: { operator: 'gt', value: 85 } } };
    const monitorPolicyRow = () => row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: {
      policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(monitorLinks),
      monitorIdsByItemRef: { 'monitoring:file_server:rule:0': 'mon-1' }, monitorSnapshots: snap,
    } });

    it('rolls back when links and definitions are unchanged, and never deletes the definitions', async () => {
      ledgerMock.loadLedger.mockResolvedValue([monitorPolicyRow()]);
      selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue(monitorLinks);
      configPolicyMock.updateConfigPolicy.mockResolvedValue({ id: 'p1', status: 'archived' });
      monitorAttachMock.snapshotFleetMonitors.mockResolvedValue({ 'mon-1': { condition: { value: 85, operator: 'gt' }, name: 'Disk' } });

      const result = await rollbackFleetDesign(makeAuth(), RUN);

      expect(monitorAttachMock.snapshotFleetMonitors).toHaveBeenCalledWith(['mon-1']);
      expect(result.rolledBack).toEqual(['policy:file_server']);
      expect(dbHolder.deletes.map((d) => d.table)).toEqual([configPolicyAssignments]);
    });

    it('refuses modified_since_apply when a created definition was edited after apply', async () => {
      ledgerMock.loadLedger.mockResolvedValue([monitorPolicyRow()]);
      selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue(monitorLinks);
      monitorAttachMock.snapshotFleetMonitors.mockResolvedValue({ 'mon-1': { name: 'Disk', condition: { operator: 'gt', value: 92 } } });

      const result = await rollbackFleetDesign(makeAuth(), RUN);

      expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'modified_since_apply' }]);
      expect(dbHolder.deletes).toEqual([]);
      expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
    });

    it('refuses when a created definition was deleted', async () => {
      ledgerMock.loadLedger.mockResolvedValue([monitorPolicyRow()]);
      selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue(monitorLinks);
      monitorAttachMock.snapshotFleetMonitors.mockResolvedValue({});

      const result = await rollbackFleetDesign(makeAuth(), RUN);

      expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'modified_since_apply' }]);
    });
  });
});

describe('rollbackFleetDesign — retired row', () => {
  const before = { checkIntervalSeconds: 60, watches: [{ name: 'Spooler', enabled: true }, { name: 'BITS', enabled: true }] };

  it('refuses a legacy watch even when its post-apply settings are unchanged', async () => {
    const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-1' }, beforeImage: { inlineSettings: before } });
    ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
    selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
    // The live feature-link reader filters this historical source.

    selectSeed(configPolicyFeatureLinks, [{ id: 'link-1', featureType: 'monitoring', inlineSettings: { checkIntervalSeconds: 60, watches: [{ name: 'Spooler', enabled: false }, { name: 'BITS', enabled: true }] } }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
    expect(result.rolledBack).toEqual([]);
    expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
  });

  it('refuses when the current settings do not match the expected post-apply rewrite (someone else edited it too)', async () => {
    const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-1' }, beforeImage: { inlineSettings: before } });
    ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
    selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
    // BITS was ALSO disabled by hand since the apply — no longer the exact expected rewrite.
    // The live feature-link reader filters this historical source.

    selectSeed(configPolicyFeatureLinks, [{ id: 'link-1', featureType: 'monitoring', inlineSettings: { checkIntervalSeconds: 60, watches: [{ name: 'Spooler', enabled: false }, { name: 'BITS', enabled: false }] } }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
    expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it('refuses a retired source even when the historical before-image is ambiguous', async () => {
    // Historical duplicate names must not trigger an attempted restoration.
    const ambiguousBefore = { checkIntervalSeconds: 60, watches: [{ name: 'Spooler', enabled: true }, { name: 'Spooler', enabled: true }] };
    const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-1' }, beforeImage: { inlineSettings: ambiguousBefore } });
    ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
    selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
    // The live feature-link reader filters this historical source.

    selectSeed(configPolicyFeatureLinks, [{ id: 'link-1', featureType: 'monitoring', inlineSettings: { watches: [{ name: 'Spooler', enabled: false }, { name: 'Spooler', enabled: false }] } }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue([]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
    expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it('reports a retired source for a legacy link even without a before-image', async () => {
    ledgerMock.loadLedger.mockResolvedValue([row({ itemKind: 'retired', itemRef: 'retired:0', step: 2,
      createdRefs: { policyId: 'p2', linkId: 'link-1' }, beforeImage: null,
    })]);
    selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
    selectSeed(configPolicyFeatureLinks, [{ featureType: 'monitoring' }]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);
    expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
    expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  describe('rule branch', () => {
    const ruleBefore = { items: [{ name: 'Disk full' }, { name: 'CPU high' }] };

    it('refuses a legacy alert_rule link even when its post-apply items are unchanged', async () => {
      const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-rule' }, beforeImage: { inlineSettings: ruleBefore } });
      ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
      selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
      // The historical apply removed 'Disk full'.
      // The live feature-link reader filters this historical source.

      selectSeed(configPolicyFeatureLinks, [{ id: 'link-rule', featureType: 'alert_rule', inlineSettings: { items: [{ name: 'CPU high' }] } }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue([]);
      const result = await rollbackFleetDesign(makeAuth(), RUN);

      expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
      expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
      expect(result.rolledBack).toEqual([]);
      expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
    });

    it('refuses when the current alert_rule items do not match the expected post-apply rewrite', async () => {
      const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-rule' }, beforeImage: { inlineSettings: ruleBefore } });
      ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
      selectSeed(configurationPolicies, [{ id: 'p2', orgId: ORG }]);
      // 'CPU high' was ALSO removed by hand since the apply.
      // The live feature-link reader filters this historical source.

      selectSeed(configPolicyFeatureLinks, [{ id: 'link-rule', featureType: 'alert_rule', inlineSettings: { items: [] } }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue([]);
      const result = await rollbackFleetDesign(makeAuth(), RUN);

      expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
      expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
      expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
    });
  });

  describe('partner-wide guard', () => {
    it('refuses with partner_wide_write_denied for a partner-wide policy (orgId null) when the caller cannot manage partner-wide policies', async () => {
      const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-1' }, beforeImage: { inlineSettings: before } });
      ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
      selectSeed(configurationPolicies, [{ id: 'p2', orgId: null }]);
      partnerWideMock.canManagePartnerWidePolicies.mockReturnValueOnce(false);
      const auth = makeAuth({ scope: 'partner', partnerOrgAccess: 'selected' });

      selectSeed(configPolicyFeatureLinks, [{ id: 'link-1', featureType: 'monitoring' }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue([]);
      const result = await rollbackFleetDesign(auth, RUN);

      expect(partnerWideMock.canManagePartnerWidePolicies).toHaveBeenCalledWith(auth);
      expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'partner_wide_write_denied' }]);
      expect(configPolicyMock.listFeatureLinks).not.toHaveBeenCalled();
      expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
      expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
    });

    it('proceeds past the guard for a partner-wide policy when the caller has full partner org access (positive control)', async () => {
      const retiredRow = row({ id: 'retired-1', itemRef: 'retired:0', itemKind: 'retired', step: 2, createdRefs: { policyId: 'p2', linkId: 'link-1' }, beforeImage: { inlineSettings: before } });
      ledgerMock.loadLedger.mockResolvedValue([retiredRow]);
      selectSeed(configurationPolicies, [{ id: 'p2', orgId: null }]);
      // The live feature-link reader filters this historical source.

      partnerWideMock.canManagePartnerWidePolicies.mockReturnValueOnce(true);
      const auth = makeAuth({ scope: 'partner', partnerOrgAccess: 'all' });

      selectSeed(configPolicyFeatureLinks, [{ id: 'link-1', featureType: 'monitoring' }]);
      configPolicyMock.listFeatureLinks.mockResolvedValue([]);
      const result = await rollbackFleetDesign(auth, RUN);

      expect(partnerWideMock.canManagePartnerWidePolicies).toHaveBeenCalledWith(auth);
      expect(configPolicyMock.updateFeatureLink).not.toHaveBeenCalled();
      expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
      expect(result.rolledBack).toEqual([]);
      expect(result.refused).toEqual([{ itemRef: 'retired:0', reason: 'legacy_source_retired' }]);
    });
  });
});

describe('rollbackFleetDesign — function row (group + assessments)', () => {
  it('restores prior assessments and deletes a created group whose membership exactly matches the apply snapshot', async () => {
    const functionRow = row({
      id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
      createdRefs: { groupId: 'g1', groupCreated: true, assessmentIds: ['assess-1', 'assess-2'], membershipSnapshot: ['d1', 'd2'] },
      beforeImage: { memberships: [], priorAssessmentIdByDevice: { d1: 'prior-1', d2: null } },
    });
    ledgerMock.loadLedger.mockResolvedValue([functionRow]);
    selectSeed(deviceFunctionAssessments, [{ id: 'assess-1', deviceId: 'd1' }, { id: 'assess-2', deviceId: 'd2' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }, { deviceId: 'd2' }]); // matches snapshot exactly
    deviceGroupDeleteMock.deleteDeviceGroup.mockResolvedValue({ group: { id: 'g1', name: 'x', orgId: ORG }, affectedDeviceIds: ['d1', 'd2'] });

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(deviceFunctionMock.restoreDeviceFunction).toHaveBeenCalledWith({ deviceId: 'd1', orgId: ORG, assessmentId: 'prior-1', userId: USER });
    expect(deviceFunctionMock.restoreDeviceFunction).toHaveBeenCalledWith({ deviceId: 'd2', orgId: ORG, assessmentId: null, userId: USER });
    expect(deviceGroupDeleteMock.deleteDeviceGroup).toHaveBeenCalledWith('g1', { orgId: ORG }, { allowAssignmentsOf: new Set(), codeAuthority: CODE_AUTHORITY });
    expect(result.rolledBack).toEqual(['functions:file_server']);
  });

  it('refuses with group_has_other_members when a created group\'s membership no longer matches the apply snapshot', async () => {
    const functionRow = row({
      id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
      createdRefs: { groupId: 'g1', groupCreated: true, assessmentIds: [], membershipSnapshot: ['d1', 'd2'] },
      beforeImage: { memberships: [], priorAssessmentIdByDevice: {} },
    });
    ledgerMock.loadLedger.mockResolvedValue([functionRow]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }, { deviceId: 'd2' }, { deviceId: 'd3' }]); // a technician added d3 since

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'functions:file_server', reason: 'group_has_other_members' }]);
    expect(deviceGroupDeleteMock.deleteDeviceGroup).not.toHaveBeenCalled();
  });

  it('for a REUSED group, removes only the memberships this apply added and restores only those it removed', async () => {
    const functionRow = row({
      id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
      createdRefs: { groupId: 'g1', groupCreated: false, assessmentIds: [], membershipSnapshot: ['d1', 'd2'] },
      beforeImage: { memberships: ['d2', 'd3'], priorAssessmentIdByDevice: {} },
    });
    ledgerMock.loadLedger.mockResolvedValue([functionRow]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    // Current membership: d1 (added by apply), d2 (unchanged) — d3 was removed by the apply.
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }, { deviceId: 'd2' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    // Removed through the shared manual writer (export lock before the rows).
    expect(groupMembershipMock.removeManualGroupMemberships).toHaveBeenCalledWith({ groupId: 'g1', deviceIds: ['d1'] });
    expect(groupMembershipMock.addManualGroupMemberships).toHaveBeenCalledWith({ groupId: 'g1', orgId: ORG, deviceIds: ['d3'] });
    expect(deviceGroupDeleteMock.deleteDeviceGroup).not.toHaveBeenCalled();
    expect(result.rolledBack).toEqual(['functions:file_server']);
  });
});

describe('rollbackFleetDesign — a created group another policy now targets', () => {
  const links = [{ id: 'link-m', featureType: 'monitors', featurePolicyId: null, inlineSettings: { inheritance: 'cumulative', items: [] } }];
  const policyRow = () => row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(links) } });
  const functionRow = () => row({
    id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
    createdRefs: { groupId: 'g1', groupCreated: true, assessmentIds: ['assess-1'], membershipSnapshot: ['d1'] },
    beforeImage: { memberships: [], priorAssessmentIdByDevice: { d1: 'prior-1' } },
  });

  beforeEach(() => {
    configPolicyMock.listFeatureLinks.mockResolvedValue(links);
    configPolicyMock.updateConfigPolicy.mockResolvedValue({ id: 'p1', status: 'archived' });
    deviceGroupDeleteMock.deleteDeviceGroup.mockResolvedValue({ group: { id: 'g1', name: 'x', orgId: ORG }, affectedDeviceIds: ['d1'] });
  });

  it('refuses with modified_since_apply when a policy the design did not create is assigned to the group, before any write', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow(), functionRow()]);
    // policy row: its own assignment only, so it rolls back
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    // function row: a policy someone assigned to the group since apply
    selectSeed(configPolicyAssignments, [{ id: 'assign-other', configPolicyId: 'p-other', level: 'device_group', targetId: 'g1' }]);
    selectSeed(deviceFunctionAssessments, [{ id: 'assess-1', deviceId: 'd1' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }]); // membership unchanged

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.rolledBack).toEqual(['policy:file_server']);
    expect(result.refused).toEqual([{ itemRef: 'functions:file_server', reason: 'modified_since_apply' }]);
    expect(deviceGroupDeleteMock.deleteDeviceGroup).not.toHaveBeenCalled();
    expect(deviceFunctionMock.restoreDeviceFunction).not.toHaveBeenCalled();
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalledWith(['function-1'], ORG, USER);
  });

  it('still removes a created group that carries only the design\'s own assignment', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow(), functionRow()]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    selectSeed(deviceFunctionAssessments, [{ id: 'assess-1', deviceId: 'd1' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([]);
    expect(result.rolledBack).toEqual(['policy:file_server', 'functions:file_server']);
    expect(deviceGroupDeleteMock.deleteDeviceGroup).toHaveBeenCalledWith('g1', { orgId: ORG }, { allowAssignmentsOf: new Set(['p1']), codeAuthority: CODE_AUTHORITY });
  });

  it('hands the group back when a policy is assigned to it after the early check: the delete itself refuses', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow(), functionRow()]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    // The early check sees only the design's own assignment...
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    selectSeed(deviceFunctionAssessments, [{ id: 'assess-1', deviceId: 'd1' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }]);
    // ...and another admin's assignment commits before the delete runs.
    deviceGroupDeleteMock.deleteDeviceGroup.mockRejectedValue(
      new DeviceGroupDeleteError('HAS_OTHER_ASSIGNMENTS', 'Group carries assignments of other policies'),
    );

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(deviceGroupDeleteMock.deleteDeviceGroup).toHaveBeenCalledWith('g1', { orgId: ORG }, { allowAssignmentsOf: new Set(['p1']), codeAuthority: CODE_AUTHORITY });
    expect(result.rolledBack).toEqual(['policy:file_server']);
    expect(result.refused).toEqual([{ itemRef: 'functions:file_server', reason: 'modified_since_apply' }]);
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalledWith(['function-1'], ORG, USER);
  });

  it('treats the design\'s policy as someone else\'s once an earlier rollback handed it back, and refuses', async () => {
    // An earlier rollback archived the policy and refused the group (another member then);
    // since then the policy was assigned to the group again.
    ledgerMock.loadLedger.mockResolvedValue([{ ...policyRow(), status: 'rolled_back' }, functionRow()]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-again', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    selectSeed(deviceFunctionAssessments, [{ id: 'assess-1', deviceId: 'd1' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result).toEqual({ rolledBack: [], refused: [{ itemRef: 'functions:file_server', reason: 'modified_since_apply' }] });
    expect(deviceGroupDeleteMock.deleteDeviceGroup).not.toHaveBeenCalled();
    expect(deviceFunctionMock.restoreDeviceFunction).not.toHaveBeenCalled();
  });

  it('the honest rollback of an untouched design archives its policy and deletes its group', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow(), functionRow()]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', configPolicyId: 'p1', level: 'device_group', targetId: 'g1' }]);
    selectSeed(configPolicyAssignments, []); // the policy row removed its own assignment
    selectSeed(deviceFunctionAssessments, [{ id: 'assess-1', deviceId: 'd1' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result).toEqual({ rolledBack: ['policy:file_server', 'functions:file_server'], refused: [] });
    expect(configPolicyMock.updateConfigPolicy).toHaveBeenCalledWith('p1', { status: 'archived' }, expect.anything());
    expect(deviceFunctionMock.restoreDeviceFunction).toHaveBeenCalledWith({ deviceId: 'd1', orgId: ORG, assessmentId: 'prior-1', userId: USER });
    expect(deviceGroupDeleteMock.deleteDeviceGroup).toHaveBeenCalledWith('g1', { orgId: ORG }, { allowAssignmentsOf: new Set(['p1']), codeAuthority: CODE_AUTHORITY });
  });

  it('a reused group keeps its other policies and still has the apply\'s membership undone', async () => {
    const reused = row({
      id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
      createdRefs: { groupId: 'g1', groupCreated: false, assessmentIds: [], membershipSnapshot: ['d1', 'd2'] },
      beforeImage: { memberships: ['d2'], priorAssessmentIdByDevice: {} },
    });
    ledgerMock.loadLedger.mockResolvedValue([reused]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-other', configPolicyId: 'p-other', level: 'device_group', targetId: 'g1' }]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }, { deviceId: 'd2' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.rolledBack).toEqual(['functions:file_server']);
    expect(groupMembershipMock.removeManualGroupMemberships).toHaveBeenCalledWith({ groupId: 'g1', deviceIds: ['d1'] });
    expect(deviceGroupDeleteMock.deleteDeviceGroup).not.toHaveBeenCalled();
  });
});

describe('rollbackFleetDesign — role correction', () => {
  it('restores the before-image only while the device is still deviceRoleSource=ai', async () => {
    const roleRow = row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: { deviceRole: 'workstation', deviceRoleSource: 'discovered' }, createdRefs: { deviceRole: 'server' } });
    ledgerMock.loadLedger.mockResolvedValue([roleRow]);
    updateSeed(devices, [{ id: 'd9' }]); // simulates the WHERE deviceRoleSource='ai' matching

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(dbHolder.updates[0]!.set).toMatchObject({ deviceRole: 'workstation', deviceRoleSource: 'discovered' });
    expect(result.rolledBack).toEqual(['roleCorrections:d9']);
    expect(groupReevalMock.requestDeviceGroupReevaluationAfterCommit).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'd9', orgId: ORG, eventType: 'device.updated', changedFields: ['deviceRole'], reason: 'fleet_design_rollback',
    }));
  });

  it('refuses when the device role source has moved on (no longer ai — e.g. a manual edit)', async () => {
    const roleRow = row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: { deviceRole: 'workstation', deviceRoleSource: 'discovered' }, createdRefs: { deviceRole: 'server' } });
    ledgerMock.loadLedger.mockResolvedValue([roleRow]);
    updateSeed(devices, []); // WHERE deviceRoleSource='ai' matched nothing

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'roleCorrections:d9', reason: 'modified_since_apply' }]);
    expect(groupReevalMock.requestDeviceGroupReevaluationAfterCommit).not.toHaveBeenCalled();
  });

  // W16 PR B (#6786, T9). A later design also writes source 'ai', so the source
  // alone cannot tell this design's role from the next one's.
  describe('leaves a later AI correction alone', () => {
    const whereOf = () => new PgDialect().sqlToQuery(dbHolder.updates[0]!.where as SQL);
    const before = { deviceRole: 'workstation', deviceRoleSource: 'discovered' };

    it('restores only while the device still holds the role this design applied', async () => {
      ledgerMock.loadLedger.mockResolvedValue([row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: before, createdRefs: { deviceRole: 'server' } })]);
      updateSeed(devices, [{ id: 'd9' }]);

      await rollbackFleetDesign(makeAuth(), RUN);

      expect(whereOf().sql).toContain('"device_role" = ');
      expect(whereOf().params).toContain('server');
    });

    it('refuses when the role has moved on', async () => {
      ledgerMock.loadLedger.mockResolvedValue([row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: before, createdRefs: { deviceRole: 'server' } })]);
      updateSeed(devices, []);

      const result = await rollbackFleetDesign(makeAuth(), RUN);

      expect(result.refused).toEqual([{ itemRef: 'roleCorrections:d9', reason: 'modified_since_apply' }]);
    });

    it('with neither the ref nor a proposal it refuses, and writes nothing', async () => {
      ledgerMock.loadLedger.mockResolvedValue([row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: before })]);
      const result = await rollbackFleetDesign(makeAuth(), RUN);
      expect(result.refused).toEqual([{ itemRef: 'roleCorrections:d9', reason: 'modified_since_apply' }]);
      expect(dbHolder.updates).toEqual([]);
    });

    it("a row written before the ref existed falls back to the design's own proposal", async () => {
      ledgerMock.lockReportRun.mockResolvedValue({
        ...lockedOk(),
        outcome: { sections: { unsure: { roleCorrections: [{ deviceId: 'd9', proposedRole: 'printer' }] } } },
      });
      ledgerMock.loadLedger.mockResolvedValue([row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: before })]);
      updateSeed(devices, [{ id: 'd9' }]);

      await rollbackFleetDesign(makeAuth(), RUN);

      expect(whereOf().params).toContain('printer');
    });
  });
});

describe('rollbackFleetDesign — a policy someone else assigned (W16 PR B, #6786)', () => {
  const links = [{ id: 'link-m', featureType: 'monitors', featurePolicyId: null, inlineSettings: { inheritance: 'cumulative', items: [] } }];
  const policyRow = (refs: Record<string, unknown> = {}) => row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', assignmentId: 'assign-1', linksSnapshot: snapshotLinks(links), ...refs } });

  beforeEach(() => {
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    configPolicyMock.listFeatureLinks.mockResolvedValue(links);
    configPolicyMock.updateConfigPolicy.mockResolvedValue({ id: 'p1', status: 'archived' });
  });

  it('refuses when an assignment this design did not create appeared', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow()]);
    selectSeed(configPolicyAssignments, [
      { id: 'assign-1', level: 'device_group', targetId: 'g1' },
      { id: 'assign-2', level: 'site', targetId: 's1' },
    ]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'policy:file_server', reason: 'modified_since_apply' }]);
    expect(dbHolder.deletes).toEqual([]);
    expect(configPolicyMock.updateConfigPolicy).not.toHaveBeenCalled();
  });

  it('rolls back when only its own assignment is there', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow()]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-1', level: 'device_group', targetId: 'g1' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.rolledBack).toEqual(['policy:file_server']);
  });

  it('a row with no assignment id is matched by its group', async () => {
    ledgerMock.loadLedger.mockResolvedValue([policyRow({ assignmentId: undefined })]);
    selectSeed(configPolicyAssignments, [{ id: 'assign-9', level: 'device_group', targetId: 'g1' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.rolledBack).toEqual(['policy:file_server']);
  });
});

describe('rollbackFleetDesign — cross-item dependency', () => {
  it('a refused policy row marks its group as still targeted, so the function row for the same group is refused too', async () => {
    const links = [
      { id: 'link-mon', featureType: 'monitoring', featurePolicyId: null, inlineSettings: { watches: [{ name: 'Spooler', enabled: true }] } },
    ];
    const policyRow = row({ id: 'policy-1', itemRef: 'policy:file_server', itemKind: 'policy', step: 3, createdRefs: { policyId: 'p1', groupId: 'g1', linksSnapshot: snapshotLinks(links) } });
    const functionRow = row({
      id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
      createdRefs: { groupId: 'g1', groupCreated: true, assessmentIds: [], membershipSnapshot: ['d1'] },
      beforeImage: { memberships: [], priorAssessmentIdByDevice: {} },
    });
    ledgerMock.loadLedger.mockResolvedValue([policyRow, functionRow]);
    selectSeed(configurationPolicies, [{ id: 'p1', orgId: ORG, status: 'active' }]);
    // The legacy policy is refused even though live reads hide its links.
    configPolicyMock.listFeatureLinks.mockResolvedValue([
      { id: 'link-mon', featureType: 'monitoring', featurePolicyId: null, inlineSettings: { watches: [{ name: 'Spooler', enabled: false }] } },
    ]);

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual(expect.arrayContaining([
      { itemRef: 'policy:file_server', reason: 'legacy_source_retired' },
      { itemRef: 'functions:file_server', reason: 'modified_since_apply' },
    ]));
    expect(deviceGroupDeleteMock.deleteDeviceGroup).not.toHaveBeenCalled();
    expect(deviceFunctionMock.restoreDeviceFunction).not.toHaveBeenCalled();
  });
});

describe('rollbackFleetDesign — script row (W04)', () => {
  const scriptRow = () => row({ id: 'script-row', itemRef: 'automation:file_server:script:0', itemKind: 'script', step: 4, createdRefs: { scriptId: 'script-a', scriptName: 'Restart print spooler' } });

  it('removes only the fleet-design tag link and leaves the script in place', async () => {
    ledgerMock.loadLedger.mockResolvedValue([scriptRow()]);
    selectSeed(scriptTags, [{ id: 'tag-fd' }]);

    const result = await rollbackFleetDesign(makeAuth(), RUN, undefined, { canWriteScripts: true });

    expect(result).toEqual({ rolledBack: ['automation:file_server:script:0'], refused: [] });
    expect(dbHolder.deletes.map((d) => d.table)).toEqual([scriptToTags]);
    expect(dbHolder.deletes.find((d) => d.table === scripts)).toBeUndefined();
    expect(dbHolder.updates.find((u) => u.table === scripts)).toBeUndefined();
    expect(ledgerMock.markRolledBack).toHaveBeenCalledWith(['script-row'], ORG, USER);
  });

  it('with no fleet-design tag left in the org there is nothing to untag, and the row still rolls back', async () => {
    ledgerMock.loadLedger.mockResolvedValue([scriptRow()]);
    selectSeed(scriptTags, []);
    const result = await rollbackFleetDesign(makeAuth(), RUN, undefined, { canWriteScripts: true });
    expect(result.rolledBack).toEqual(['automation:file_server:script:0']);
    expect(dbHolder.deletes).toEqual([]);
  });

  it('refuses the script row (scripts_write_required) for a caller without scripts:write — and by default', async () => {
    ledgerMock.loadLedger.mockResolvedValue([scriptRow()]);
    const result = await rollbackFleetDesign(makeAuth(), RUN);
    expect(result).toEqual({ rolledBack: [], refused: [{ itemRef: 'automation:file_server:script:0', reason: 'scripts_write_required' }] });
    expect(dbHolder.deletes).toEqual([]);
    expect(ledgerMock.markRolledBack).not.toHaveBeenCalled();
  });

  it('rolls the script row back after step 5 and before step 1', async () => {
    const roleRow = row({ id: 'role-1', itemRef: 'roleCorrections:d9', itemKind: 'role_correction', step: 5, beforeImage: { deviceRole: 'workstation', deviceRoleSource: 'auto' }, createdRefs: { deviceRole: 'server' } });
    const functionRow = row({ id: 'function-1', itemRef: 'functions:x', itemKind: 'function', step: 1, createdRefs: { groupId: 'g-missing' }, beforeImage: { memberships: [], priorAssessmentIdByDevice: {} } });
    ledgerMock.loadLedger.mockResolvedValue([functionRow, scriptRow(), roleRow]);
    updateSeed(devices, [{ id: 'd9' }]);
    selectSeed(scriptTags, [{ id: 'tag-fd' }]);
    await rollbackFleetDesign(makeAuth(), RUN, undefined, { canWriteScripts: true });
    const order = auditMock.writeAuditEvent.mock.calls.map((c) => (c[1] as { details: { itemRef: string } }).details.itemRef);
    expect(order).toEqual(['roleCorrections:d9', 'automation:file_server:script:0', 'functions:x']);
  });
});

describe('rollbackFleetDesign — deleteDeviceGroup guard errors', () => {
  it('converts a thrown DeviceGroupDeleteError into a refusal, not an unhandled throw', async () => {
    const functionRow = row({
      id: 'function-1', itemRef: 'functions:file_server', itemKind: 'function', step: 1,
      createdRefs: { groupId: 'g1', groupCreated: true, assessmentIds: [], membershipSnapshot: ['d1'] },
      beforeImage: { memberships: [], priorAssessmentIdByDevice: {} },
    });
    ledgerMock.loadLedger.mockResolvedValue([functionRow]);
    selectSeed(deviceGroups, [{ id: 'g1', siteId: null }]);
    selectSeed(deviceGroupMemberships, [{ deviceId: 'd1' }]); // matches snapshot → attempts deletion
    deviceGroupDeleteMock.deleteDeviceGroup.mockRejectedValue(new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed by a contract'));

    const result = await rollbackFleetDesign(makeAuth(), RUN);

    expect(result.refused).toEqual([{ itemRef: 'functions:file_server', reason: 'modified_since_apply' }]);
    expect(result.rolledBack).toEqual([]);
  });
});
