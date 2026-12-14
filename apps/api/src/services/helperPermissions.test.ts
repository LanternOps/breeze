import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// `resolveHelperPermissionLevelForDevice` had no test at all before #5080 W02,
// and it is security-relevant: its fallback is the permissive-ish 'standard',
// so a resolver that silently reads nothing OVER-permissions the on-device
// helper agent rather than failing shut. W02 switched its join to the effective
// view, which is exactly the kind of change that can start returning zero rows
// without anything going red.
//
// Deliberately NOT mocking '../db/schema': the join target is asserted by
// object identity against the real view export, so a lookalike stub cannot
// satisfy it and a reader left on the base table cannot either.
vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' as const })),
}));

// Field-provenance tiering — a device_group-level helper-permission
// assignment grants technician/AI-chat capability to the on-device helper
// (execution_gated per configFeatureTypes.ts). A device that self-selects into
// a group via an agent-reported filter field must not be able to elevate its
// own helper permission level.
//
// The resolver reads the device's groups through the shared member reader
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

import {
  resolveHelperPermissionLevelForDevice,
  deriveHelperPermissionLevelFromSettings,
  normalizeHelperPermissionLevel,
} from './helperPermissions';
import { __setReviewedGroupsExecuteForTest, type DeviceExecutionGroups } from './executionGroupMembers';
import type { ExecutionGroupJudgement, RefusedExecutionGroup } from './executionTargetGating';
import { db } from '../db';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  configPolicyEffectiveFeatureLinks,
  configPolicyFeatureLinks,
  deviceGroupMemberships,
} from '../db/schema';

const joined: unknown[] = [];
const wheres: SQL[] = [];

function chain(rows: unknown[]) {
  const c: any = { then: (resolve: (v: unknown) => void) => resolve(rows) };
  for (const m of ['orderBy', 'limit']) c[m] = () => c;
  c.where = (condition: SQL) => {
    wheres.push(condition);
    return c;
  };
  for (const m of ['from', 'innerJoin', 'leftJoin']) {
    c[m] = (table: unknown) => {
      joined.push(table);
      return c;
    };
  }
  return c;
}

/** The values bound into the policy join's WHERE (the last select the resolver makes). */
function policyQueryParams(): unknown[] {
  return new PgDialect().sqlToQuery(wheres[wheres.length - 1]!).params;
}

const DEVICE = { orgId: 'org-1', siteId: 'site-1' };

function queue(...rowSets: unknown[][]) {
  const m = vi.mocked(db.select);
  for (const rows of rowSets) m.mockReturnValueOnce(chain(rows) as any);
}

// device row, org row, then the policy join. The device's groups come from the reader.
function queueResolver(policyRows: unknown[]) {
  queue([DEVICE], [{ partnerId: 'ptr-1' }], policyRows);
}

function readerReturns(groups: Partial<DeviceExecutionGroups>) {
  reader.executionGroupsForDevice.mockResolvedValue({
    storedGroupIds: groups.storedGroupIds ?? [],
    executionGroupIds: groups.executionGroupIds ?? [],
    refusedGroups: groups.refusedGroups ?? [],
  });
}

const tagsRefusal = (id: string): RefusedExecutionGroup => ({ id, refusedFields: ['tags'], reason: 'refused_fields', causeGroupId: id });

beforeEach(() => {
  joined.length = 0;
  wheres.length = 0;
  vi.mocked(db.select).mockReset();
  reader.real = false;
  reader.executionGroupsForDevice.mockReset();
  readerReturns({});
  gating.resolveExecutionSafeGroupIds.mockReset();
  gating.auditRefusedExecutionGroups.mockReset();
  judge.mockReset();
  for (const fn of Object.values(rows)) fn.mockReset();
  // The combined read answers from the two single reads' mocks.
  rows.readStoredAndAdmittedDeviceGroupRows.mockImplementation(async (ids: readonly string[], options: unknown) => ({
    stored: await rows.readStoredDeviceGroupRows(ids, options),
    admitted: await rows.readAdmittedDeviceGroupRows(ids, options),
  }));
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('resolveHelperPermissionLevelForDevice', () => {
  it('joins the effective view, not the authored table', async () => {
    queueResolver([]);
    await resolveHelperPermissionLevelForDevice('dev-1');
    expect(joined).toContain(configPolicyEffectiveFeatureLinks);
    expect(joined).not.toContain(configPolicyFeatureLinks);
  });

  it("applies a parent's inherited restriction to a child's device", async () => {
    // The inherited row carries the PARENT's link and its settings; the level it
    // names must win over the permissive default.
    queueResolver([
      { level: 'organization', assignmentPriority: 0, inlineSettings: { permissionLevel: 'basic' } },
    ]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('basic');
  });

  it('closest assignment wins over a broader one', async () => {
    queueResolver([
      { level: 'organization', assignmentPriority: 0, inlineSettings: { permissionLevel: 'extended' } },
      { level: 'device', assignmentPriority: 0, inlineSettings: { permissionLevel: 'basic' } },
    ]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('basic');
  });

  it('falls back to the caller-supplied level when nothing resolves', async () => {
    queueResolver([]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1', 'basic')).toBe('basic');
  });

  it('falls back for an unknown device rather than throwing', async () => {
    queue([]); // no device row
    expect(await resolveHelperPermissionLevelForDevice('nope', 'basic')).toBe('basic');
    expect(reader.executionGroupsForDevice).not.toHaveBeenCalled();
  });
});

describe('resolveHelperPermissionLevelForDevice — the device\'s groups come from the shared member reader', () => {
  it('asks the reader at device scope and makes no membership select or judgement of its own', async () => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: ['grp-1'] });
    queueResolver([]);

    await resolveHelperPermissionLevelForDevice('dev-1');

    expect(reader.executionGroupsForDevice).toHaveBeenCalledTimes(1);
    expect(reader.executionGroupsForDevice).toHaveBeenCalledWith('dev-1', { scope: 'device' });
    expect(joined).not.toContain(deviceGroupMemberships);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3); // device, org, policy join
    expect(gating.resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
    expect(policyQueryParams()).toContain('grp-1');
  });
});

describe('resolveHelperPermissionLevelForDevice — device_group gated by field provenance', () => {
  it('excludes a refused group\'s extended-permission assignment, falling back to the org-level default', async () => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: [], refusedGroups: [tagsRefusal('grp-1')] });
    // the device_group row must NOT win even though it would be the closer match.
    queueResolver([
      { level: 'organization', assignmentPriority: 0, inlineSettings: { permissionLevel: 'basic' } },
    ]);

    const level = await resolveHelperPermissionLevelForDevice('dev-1');

    expect(level).toBe('basic');
    expect(gating.auditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-1',
      'helper_permissions.execution_target_refused_agent_reported_fields',
      [tagsRefusal('grp-1')],
    );
  });

  it('writes no audit row when the reader refuses nothing', async () => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: ['grp-1'] });
    queueResolver([]);
    await resolveHelperPermissionLevelForDevice('dev-1');
    expect(gating.auditRefusedExecutionGroups).not.toHaveBeenCalled();
  });
});

// A group keyed on fields the device reports about itself may restrict the
// helper but never raise it: dropping its row would hand the device the
// broader assignment's (or the default's) level, which can only be higher.
describe('resolveHelperPermissionLevelForDevice — a self-reported-field group restricts only', () => {
  beforeEach(() => {
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: [], refusedGroups: [tagsRefusal('grp-1')] });
  });

  const groupRow = (permissionLevel: string, targetId = 'grp-1', assignmentPriority = 0) => ({
    level: 'device_group', targetId, assignmentPriority, inlineSettings: { permissionLevel },
  });
  const orgRow = (permissionLevel: string) => ({
    level: 'organization', targetId: 'org-1', assignmentPriority: 0, inlineSettings: { permissionLevel },
  });

  it('keeps a lower level from such a group over a higher broader one', async () => {
    queueResolver([orgRow('extended'), groupRow('basic')]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('basic');
  });

  it('keeps a lower level from such a group over the default when nothing else applies', async () => {
    queueResolver([groupRow('basic')]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1', 'standard')).toBe('basic');
  });

  it('never raises the level: a higher level from such a group changes nothing', async () => {
    queueResolver([orgRow('basic'), groupRow('extended')]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('basic');
  });

  it('ignores such a group when a trusted closer assignment outranks it', async () => {
    queueResolver([
      { level: 'device', targetId: 'dev-1', assignmentPriority: 0, inlineSettings: { permissionLevel: 'extended' } },
      groupRow('basic'),
    ]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('extended');
  });

  it('helper level: a trusted row needs an execution group (capability); a stored group that is not one applies only as a ceiling (restrictive)', async () => {
    // grp-ok runs for the device; grp-1 is stored but not an execution group.
    readerReturns({ storedGroupIds: ['grp-ok', 'grp-1'], executionGroupIds: ['grp-ok'], refusedGroups: [tagsRefusal('grp-1')] });

    // grp-ok's row is trusted: it may raise the level over the org's.
    queueResolver([orgRow('basic'), groupRow('extended', 'grp-ok')]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('extended');
    expect(policyQueryParams()).toEqual(expect.arrayContaining(['grp-ok', 'grp-1']));

    // grp-1's row, when it would win, only lowers what the trusted rows resolve to.
    queueResolver([groupRow('basic', 'grp-1', 0), groupRow('extended', 'grp-ok', 1)]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('basic');
    queueResolver([groupRow('extended', 'grp-1', 0), groupRow('standard', 'grp-ok', 1)]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('standard');
  });

  it('with reviewed groups running, an admitted group with no stored row grants its level; a stored group that is not an execution group still only lowers it', async () => {
    // Switch-on shape: grp-adm admits the device, which the rule no longer matches
    // (no stored row); grp-1 is stored and not an execution group.
    readerReturns({ storedGroupIds: ['grp-1'], executionGroupIds: ['grp-adm'], refusedGroups: [tagsRefusal('grp-1')] });

    queueResolver([orgRow('basic'), groupRow('extended', 'grp-adm')]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('extended');
    // The assignment lookup covers the stored and the execution groups.
    expect(policyQueryParams()).toEqual(expect.arrayContaining(['grp-1', 'grp-adm']));

    queueResolver([groupRow('basic', 'grp-1', 0), groupRow('extended', 'grp-adm', 1)]);
    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('basic');
  });
});

// Dark: with reviewed groups off, the real reader hands the resolver the judge's
// own verdicts, so the level and the audit are what they were when the resolver
// judged the device's memberships itself.
describe('resolveHelperPermissionLevelForDevice — through the real reader, reviewed groups off', () => {
  const judgement = (over: Partial<ExecutionGroupJudgement>): ExecutionGroupJudgement => ({
    allowedGroupIds: [], refusedGroups: [], reviewableGroupIds: [], revisions: new Map(), ...over,
  });
  const hostnameRefusal: RefusedExecutionGroup = { id: 'grp-rev', refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: 'grp-rev' };

  beforeEach(() => {
    reader.real = true;
    __setReviewedGroupsExecuteForTest(false);
    rows.readStoredDeviceGroupRows.mockResolvedValue([
      { deviceId: 'dev-1', groupId: 'grp-ok', revision: null },
      { deviceId: 'dev-1', groupId: 'grp-rev', revision: null },
    ]);
    // An admitted row exists for the reviewable group; with the switch off it is never read.
    rows.readAdmittedDeviceGroupRows.mockResolvedValue([{ deviceId: 'dev-1', groupId: 'grp-rev', revision: null }]);
    judge.mockResolvedValue(judgement({ allowedGroupIds: ['grp-ok'], refusedGroups: [hostnameRefusal], reviewableGroupIds: ['grp-rev'] }));
  });

  it('judges the stored groups as before and keeps a reviewable group refused: ceiling only, same audit', async () => {
    queueResolver([
      { level: 'device_group', targetId: 'grp-rev', assignmentPriority: 0, inlineSettings: { permissionLevel: 'extended' } },
      { level: 'device_group', targetId: 'grp-ok', assignmentPriority: 1, inlineSettings: { permissionLevel: 'standard' } },
      { level: 'organization', targetId: 'org-1', assignmentPriority: 0, inlineSettings: { permissionLevel: 'basic' } },
    ]);

    expect(await resolveHelperPermissionLevelForDevice('dev-1')).toBe('standard');
    expect(judge).toHaveBeenCalledWith(['grp-ok', 'grp-rev'], { members: { scope: 'device', deviceId: 'dev-1' } });
    expect(rows.readAdmittedDeviceGroupRows).not.toHaveBeenCalled();
    expect(gating.auditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-1',
      'helper_permissions.execution_target_refused_agent_reported_fields',
      [hostnameRefusal],
    );
  });
});

describe('helper permission level coercion', () => {
  it('accepts only the three known levels', () => {
    expect(normalizeHelperPermissionLevel('basic')).toBe('basic');
    expect(normalizeHelperPermissionLevel('standard')).toBe('standard');
    expect(normalizeHelperPermissionLevel('extended')).toBe('extended');
    expect(normalizeHelperPermissionLevel('root')).toBeNull();
    expect(normalizeHelperPermissionLevel(undefined)).toBeNull();
  });

  it('falls back rather than trusting a malformed settings blob', () => {
    expect(deriveHelperPermissionLevelFromSettings({ permissionLevel: 'root' }, 'basic')).toBe('basic');
    expect(deriveHelperPermissionLevelFromSettings(null, 'basic')).toBe('basic');
    expect(deriveHelperPermissionLevelFromSettings('nonsense', 'basic')).toBe('basic');
  });
});
