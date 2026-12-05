import { describe, it, expect, vi, beforeEach } from 'vitest';

const { whereMock } = vi.hoisted(() => ({ whereMock: vi.fn() }));
vi.mock('../db', () => ({
  db: { select: () => ({ from: () => ({ where: whereMock }) }) },
}));
const { writeAuditEventMock } = vi.hoisted(() => ({ writeAuditEventMock: vi.fn() }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: () => ({}),
}));
import {
  auditRefusedExecutionGroups,
  resolveExecutionSafeGroupIds,
  inlineFilterHasExecutionRefusedFields,
  warningForRefusedInlineFilter,
  warningsForRefusedExecutionGroups,
  type RefusedExecutionGroup,
} from './executionTargetGating';

const G = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG = '11111111-1111-4111-8111-111111111111';
const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: G(n), orgId: ORG, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: null, hasRuleMembers: false, ...over,
});
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });

/** Each read answers from `rows`, for the ids it was asked for. */
function serve(...rows: ReturnType<typeof row>[]) {
  whereMock.mockImplementation(async () => rows);
}

beforeEach(() => {
  whereMock.mockReset();
  writeAuditEventMock.mockReset();
});

describe('log-shipping health filter as an execution target (#8611)', () => {
  it('refuses a dynamic group keyed on logShippingFailing', async () => {
    serve(row(1, { filterFieldsUsed: ['logShippingFailing', 'osType'] }));
    const result = await resolveExecutionSafeGroupIds([G(1)]);
    expect(result.allowedGroupIds).toEqual([]);
    expect(result.refusedGroups).toEqual([
      { id: G(1), refusedFields: ['logShippingFailing'], reason: 'refused_fields', causeGroupId: G(1) },
    ]);
  });

  it('refuses an inline filter (script / automation target) keyed on logShippingFailing', () => {
    expect(
      inlineFilterHasExecutionRefusedFields({
        operator: 'AND',
        conditions: [{ field: 'logShippingFailing', operator: 'equals', value: 'yes' }],
      }),
    ).toEqual(['logShippingFailing']);
  });
});

describe('resolveExecutionSafeGroupIds (denylist option)', () => {
  it('splits groups into allowed vs refused by their fields', async () => {
    serve(
      row(1, { filterFieldsUsed: ['hostname'] }),
      row(2, { filterFieldsUsed: ['osType', 'metrics.diskPercent'] }),
      row(3, { filterFieldsUsed: null }),
      row(4, { filterFieldsUsed: ['custom.approved'] }),
    );
    const result = await resolveExecutionSafeGroupIds([G(1), G(2), G(3), G(4)]);

    expect(result.allowedGroupIds).toEqual([G(2), G(3)]);
    expect(result.refusedGroups).toEqual([
      { id: G(1), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(1) },
      { id: G(4), refusedFields: ['custom.approved'], reason: 'refused_fields', causeGroupId: G(4) },
    ]);
  });

  it('keeps the documented canonical example group allowed', async () => {
    serve(row(1, { filterFieldsUsed: ['osType', 'metrics.diskPercent'], filterConditions: all(cond('osType', 'equals', 'windows')) }));
    expect(await resolveExecutionSafeGroupIds([G(1)])).toEqual({ allowedGroupIds: [G(1)], refusedGroups: [] });
  });

  it('judges a group on its current rules when the stored field list is empty', async () => {
    serve(row(1, { filterFieldsUsed: [], filterConditions: all(cond('hostname', 'contains', 'pos')) }));
    expect((await resolveExecutionSafeGroupIds([G(1)])).refusedGroups).toEqual([
      { id: G(1), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(1) },
    ]);
  });

  it('refuses a group through the group its rules reference, naming it, in one read per level', async () => {
    whereMock
      .mockResolvedValueOnce([row(1, { filterConditions: all(cond('groupId', 'notEquals', G(2))) })])
      .mockResolvedValueOnce([row(2, { filterConditions: all(cond('tags', 'hasAny', ['pos'])) })]);
    const result = await resolveExecutionSafeGroupIds([G(1)]);
    expect(result.refusedGroups).toEqual([{ id: G(1), refusedFields: ['tags'], reason: 'refused_fields', causeGroupId: G(2) }]);
    expect(whereMock).toHaveBeenCalledTimes(2);
  });

  it('returns a cycle as a refusal, never a throw', async () => {
    whereMock
      .mockResolvedValueOnce([row(1, { filterConditions: all(cond('groupId', 'equals', G(2))) })])
      .mockResolvedValueOnce([row(2, { filterConditions: all(cond('groupId', 'in', [G(1)])) })]);
    expect(await resolveExecutionSafeGroupIds([G(1)])).toEqual({
      allowedGroupIds: [],
      refusedGroups: [{ id: G(1), refusedFields: [], reason: 'cycle', causeGroupId: G(1) }],
    });
  });

  it('makes one read when no group references another', async () => {
    serve(row(1, { filterConditions: all(cond('osType', 'equals', 'windows')) }), row(2, { type: 'static' }));
    await resolveExecutionSafeGroupIds([G(1), G(2)]);
    expect(whereMock).toHaveBeenCalledTimes(1);
  });

  it('makes no read for no groups', async () => {
    expect(await resolveExecutionSafeGroupIds([])).toEqual({ allowedGroupIds: [], refusedGroups: [] });
    expect(whereMock).not.toHaveBeenCalled();
  });

  it('refuses a requested group outside the given org as not found', async () => {
    serve(row(1, { orgId: '22222222-2222-4222-8222-222222222222' }));
    expect((await resolveExecutionSafeGroupIds([G(1)], { orgId: ORG })).refusedGroups).toEqual([
      { id: G(1), refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G(1) },
    ]);
  });
});

describe('warningsForRefusedExecutionGroups', () => {
  it('produces one human-readable warning per refused group naming its refused fields', () => {
    const warnings = warningsForRefusedExecutionGroups([
      { id: 'g1', refusedFields: ['hostname', 'tags'], reason: 'refused_fields', causeGroupId: 'g1' },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('g1');
    expect(warnings[0]).toContain('hostname');
    expect(warnings[0]).toContain('tags');
  });

  it('names the referenced group that decided the refusal', () => {
    const [warning] = warningsForRefusedExecutionGroups([
      { id: 'outer', refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: 'inner' },
    ]);
    expect(warning).toContain('Device group outer was excluded');
    expect(warning).toContain('device group inner, which its rules reference');
    expect(warning).toContain('hostname');
  });

  it.each([
    ['cycle', 'leads back'],
    ['limit', 'more device groups'],
    ['unexplained_members', 'members its current rules do not explain'],
    ['unreadable_rules', 'cannot be read'],
    ['evaluation_pending', 'not yet been evaluated against its current rules'],
  ] as const)('words a %s refusal without naming agent-reported fields', (reason, text) => {
    const [warning] = warningsForRefusedExecutionGroups([{ id: 'g1', refusedFields: [], reason, causeGroupId: 'g1' }]);
    expect(warning).toContain(text);
    expect(warning).not.toContain('agent-reported');
  });

  it('returns an empty array for no refused groups', () => {
    expect(warningsForRefusedExecutionGroups([])).toEqual([]);
  });

  it('words an inline filter refused through a referenced group', () => {
    expect(warningForRefusedInlineFilter({ id: 'ref', refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: 'ref' }))
      .toContain('device group ref, which it references, was refused');
  });
});

describe('auditRefusedExecutionGroups', () => {
  it('audits against the requested group, with the reason and the group that decided it', () => {
    const refused: RefusedExecutionGroup = { id: G(1), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(2) };
    auditRefusedExecutionGroups(ORG, 'device_group.execution_target_refused_agent_reported_fields', [refused]);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'device_group.execution_target_refused_agent_reported_fields',
      resourceType: 'device_group',
      resourceId: G(1),
      details: { refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(2) },
    }));
  });
});

describe('execution target visibility (#10521 W1)', () => {
  it("returns an id with no visible row as refused with refusedFields ['unresolvable']", async () => {
    serve(row(2, { filterFieldsUsed: ['osType'] }), row(3, { filterFieldsUsed: ['hostname'] }));
    const result = await resolveExecutionSafeGroupIds([G(1), G(2), G(1), G(3), G(2)]);
    expect(result.allowedGroupIds).toEqual([G(2)]);
    expect(result.refusedGroups).toEqual([
      { id: G(3), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(3) },
      { id: G(1), refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G(1) },
    ]);
  });

  it('words the unresolvable warning without naming agent-reported fields', () => {
    const warnings = warningsForRefusedExecutionGroups([{ id: 'missing', refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: 'missing' }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('missing');
    expect(warnings[0]).toContain('could not be resolved (it no longer exists or is not visible here)');
    expect(warnings[0]).not.toContain('agent-reported');
  });
});
