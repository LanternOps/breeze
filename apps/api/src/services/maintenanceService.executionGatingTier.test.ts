import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('./featureConfigResolver', () => ({
  resolveMaintenanceConfigForDevice: vi.fn(async () => null),
  isInMaintenanceWindow: vi.fn(),
}));

// Field-provenance tiering — a standalone maintenance window that
// suppresses alerts/patching/automations/scripts is a capability grant (evade
// detection while it runs), not a restriction. A device that self-selects
// into a group via an agent-reported filter field must not be able to grant
// itself that suppression.
//
// The check reads the device's groups through the shared member reader
// (`executionGroupMembers.ts`). Mocked by default with no groups; `reader.real`
// routes a test through the real reader, which then judges with the mocked
// `judgeExecutionTargetGroups` and reads the mocked row module below.
const { reader, judge, rows, gating } = vi.hoisted(() => ({
  reader: { real: false, executionGroupsForDevice: vi.fn() },
  judge: vi.fn(),
  rows: {
    readStoredDeviceGroupRows: vi.fn(),
    readAdmittedDeviceGroupRows: vi.fn(),
    readStoredAndAdmittedDeviceGroupRows: vi.fn(),
    readGroupMemberRows: vi.fn(),
    readAdmittedMemberRows: vi.fn(),
    countNotAdmitted: vi.fn(),
    readGroupRevisions: vi.fn(),
  },
  gating: { resolveExecutionSafeGroupIds: vi.fn(), auditRefusedExecutionGroups: vi.fn() },
}));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionTargetGating')>()),
  judgeExecutionTargetGroups: judge,
  resolveExecutionSafeGroupIds: gating.resolveExecutionSafeGroupIds,
  auditRefusedExecutionGroups: gating.auditRefusedExecutionGroups,
}));
vi.mock('./executionGroupMemberRows', () => rows);
vi.mock('./executionGroupMembers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./executionGroupMembers')>();
  return {
    ...actual,
    executionGroupsForDevice: (...args: Parameters<typeof actual.executionGroupsForDevice>) =>
      reader.real ? actual.executionGroupsForDevice(...args) : reader.executionGroupsForDevice(...args),
  };
});

import { isDeviceInMaintenance } from './maintenanceService';
import { __setReviewedGroupsExecuteForTest, type DeviceExecutionGroups } from './executionGroupMembers';
import { createExecutionTargetScan, type ExecutionGroupJudgement, type RefusedExecutionGroup } from './executionTargetGating';
import { db } from '../db';
import { deviceGroupMemberships } from '../db/schema';

const tables: unknown[] = [];
const wheres: SQL[] = [];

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
    tables.push(table);
    return chain;
  };
  chain.where = (condition: SQL) => {
    wheres.push(condition);
    return chain;
  };
  return chain;
}

/** The values bound into the active-window query's WHERE (the last select). */
function windowQueryParams(): unknown[] {
  return new PgDialect().sqlToQuery(wheres[wheres.length - 1]!).params;
}

const DEVICE = { orgId: 'org-1', siteId: 'site-1' };
const ORG = { partnerId: 'ptr-1' };

function mockCalls(windowRows: unknown[]) {
  vi.mocked(db.select)
    .mockReturnValueOnce(selectChain([DEVICE]) as any) // device
    .mockReturnValueOnce(selectChain([ORG]) as any) // org (for partner-wide ownership)
    .mockReturnValueOnce(selectChain(windowRows) as any); // active windows
}

function readerReturns(groups: Partial<DeviceExecutionGroups>) {
  reader.executionGroupsForDevice.mockResolvedValue({
    storedGroupIds: groups.storedGroupIds ?? [],
    executionGroupIds: groups.executionGroupIds ?? [],
    refusedGroups: groups.refusedGroups ?? [],
  });
}

const hostnameRefusal = (id: string): RefusedExecutionGroup => ({ id, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: id });

const WINDOW = { id: 'win-1', suppressAlerts: true, suppressPatching: false, suppressAutomations: true, suppressScripts: false, targetType: 'groups' };

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  tables.length = 0;
  wheres.length = 0;
  reader.real = false;
  reader.executionGroupsForDevice.mockReset();
  readerReturns({});
  judge.mockReset();
  for (const fn of Object.values(rows)) fn.mockReset();
  // The combined read answers from the two single reads' mocks.
  rows.readStoredAndAdmittedDeviceGroupRows.mockImplementation(async (ids: readonly string[], options: unknown) => ({
    stored: await rows.readStoredDeviceGroupRows(ids, options),
    admitted: await rows.readAdmittedDeviceGroupRows(ids, options),
  }));
  gating.resolveExecutionSafeGroupIds.mockReset();
  gating.auditRefusedExecutionGroups.mockReset();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('isDeviceInMaintenance — standalone window device_group gated by field provenance', () => {
  it('reads the device\'s groups through the shared member reader at device scope, with no membership select or judgement of its own', async () => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: ['grp-1'] });
    mockCalls([]);

    await isDeviceInMaintenance('dev-1');

    expect(reader.executionGroupsForDevice).toHaveBeenCalledTimes(1);
    expect(reader.executionGroupsForDevice).toHaveBeenCalledWith('dev-1', { scope: 'device' });
    expect(tables).not.toContain(deviceGroupMemberships);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3); // device, org, windows
    expect(gating.resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
  });

  it('excludes a refused group from the standalone maintenance-window match', async () => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: [], refusedGroups: [hostnameRefusal('grp-1')] });
    mockCalls([]);

    const status = await isDeviceInMaintenance('dev-1');

    expect(status.active).toBe(false);
    expect(windowQueryParams()).not.toContain('grp-1');
    expect(gating.auditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-1',
      'maintenance_window.execution_target_refused_agent_reported_fields',
      [hostnameRefusal('grp-1')],
    );
  });

  it('writes no audit row when the reader refuses nothing', async () => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: ['grp-1'] });
    mockCalls([WINDOW]);

    const status = await isDeviceInMaintenance('dev-1');

    expect(status).toMatchObject({ active: true, source: 'standalone', suppressAlerts: true, suppressAutomations: true });
    expect(gating.auditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('asks the reader with the caller\'s scan when it passes one, and with none otherwise', async () => {
    const scan = createExecutionTargetScan();
    mockCalls([]);
    await isDeviceInMaintenance('dev-1', { scan });
    expect(reader.executionGroupsForDevice).toHaveBeenLastCalledWith('dev-1', { scope: 'device', scan });

    mockCalls([]);
    await isDeviceInMaintenance('dev-2');
    expect(reader.executionGroupsForDevice).toHaveBeenLastCalledWith('dev-2', { scope: 'device' });
  });

  it('maintenance windows match execution groups (capability-granting), not stored groups', async () => {
    readerReturns({ storedGroupIds: ['grp-ok', 'grp-1'], executionGroupIds: ['grp-ok'], refusedGroups: [hostnameRefusal('grp-1')] });
    mockCalls([]);

    await isDeviceInMaintenance('dev-1');

    const params = windowQueryParams();
    expect(params).toContain('grp-ok');
    expect(params).not.toContain('grp-1');
  });

  it('with reviewed groups running, an admitted group with no stored row matches a window', async () => {
    // Switch-on shape: grp-adm admits the device, which the rule no longer
    // matches (no stored row); grp-1 is stored and not an execution group.
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: ['grp-adm'], refusedGroups: [hostnameRefusal('grp-1')] });
    mockCalls([WINDOW]);

    const status = await isDeviceInMaintenance('dev-1');

    expect(status.active).toBe(true);
    const params = windowQueryParams();
    expect(params).toContain('grp-adm');
    expect(params).not.toContain('grp-1');
  });
});

// Dark: with reviewed groups off, the real reader hands the check the judge's
// own verdicts, so the window match and the audit are what they were when the
// check judged the device's memberships itself.
describe('isDeviceInMaintenance — through the real reader, reviewed groups off', () => {
  const judgement = (over: Partial<ExecutionGroupJudgement>): ExecutionGroupJudgement => ({
    allowedGroupIds: [], refusedGroups: [], reviewableGroupIds: [], revisions: new Map(), ...over,
  });

  beforeEach(() => {
    reader.real = true;
    __setReviewedGroupsExecuteForTest(false);
    rows.readStoredDeviceGroupRows.mockResolvedValue([
      { deviceId: 'dev-1', groupId: 'grp-ok', revision: null },
      { deviceId: 'dev-1', groupId: 'grp-rev', revision: null },
    ]);
    // An admitted row exists for the reviewable group; with the switch off it is never read.
    rows.readAdmittedDeviceGroupRows.mockResolvedValue([{ deviceId: 'dev-1', groupId: 'grp-rev', revision: null }]);
    judge.mockResolvedValue(judgement({ allowedGroupIds: ['grp-ok'], refusedGroups: [hostnameRefusal('grp-rev')], reviewableGroupIds: ['grp-rev'] }));
  });

  it('judges the stored groups as before (same scope and scan) and matches only the accepted ones, same audit', async () => {
    const scan = createExecutionTargetScan();
    mockCalls([]);

    await isDeviceInMaintenance('dev-1', { scan });

    expect(judge).toHaveBeenCalledWith(['grp-ok', 'grp-rev'], { members: { scope: 'device', deviceId: 'dev-1', scan } });
    expect(rows.readAdmittedDeviceGroupRows).not.toHaveBeenCalled();
    const params = windowQueryParams();
    expect(params).toContain('grp-ok');
    expect(params).not.toContain('grp-rev');
    expect(gating.auditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-1',
      'maintenance_window.execution_target_refused_agent_reported_fields',
      [hostnameRefusal('grp-rev')],
    );
  });
});
