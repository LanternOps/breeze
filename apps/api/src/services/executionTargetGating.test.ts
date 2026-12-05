import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { whereMock } = vi.hoisted(() => ({ whereMock: vi.fn() }));
const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn() }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: auditMock,
  requestLikeFromSnapshot: (s: unknown) => s,
}));
vi.mock('../db', () => ({
  db: { select: () => ({ from: () => ({ where: whereMock }) }) },
}));
import {
  resolveExecutionSafeGroupIds,
  inlineFilterHasExecutionRefusedFields,
  partitionGroupsByExecutionFieldProvenance,
  warningsForRefusedExecutionGroups,
  auditRefusedExecutionGroups,
  resetRefusedExecutionGroupAuditThrottle,
} from './executionTargetGating';

describe('log-shipping health filter as an execution target (#8611)', () => {
  it('refuses a dynamic group keyed on logShippingFailing', () => {
    const result = partitionGroupsByExecutionFieldProvenance([
      { id: 'ls', filterFieldsUsed: ['logShippingFailing', 'osType'] },
    ]);
    expect(result.allowedGroupIds).toEqual([]);
    expect(result.refusedGroups).toEqual([{ id: 'ls', refusedFields: ['logShippingFailing'] }]);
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

describe('partitionGroupsByExecutionFieldProvenance (denylist option)', () => {
  it('splits groups into allowed vs refused by their stored filterFieldsUsed', () => {
    const result = partitionGroupsByExecutionFieldProvenance([
      { id: 'g1', filterFieldsUsed: ['hostname'] },
      { id: 'g2', filterFieldsUsed: ['osType', 'metrics.diskPercent'] },
      { id: 'g3', filterFieldsUsed: null },
      { id: 'g4', filterFieldsUsed: ['custom.approved'] },
    ]);

    expect(result.allowedGroupIds).toEqual(['g2', 'g3']);
    expect(result.refusedGroups).toEqual([
      { id: 'g1', refusedFields: ['hostname'] },
      { id: 'g4', refusedFields: ['custom.approved'] },
    ]);
  });

  it('keeps the documented canonical example group allowed', () => {
    const result = partitionGroupsByExecutionFieldProvenance([
      { id: 'servers-90-disk', filterFieldsUsed: ['osType', 'metrics.diskPercent'] },
    ]);
    expect(result.allowedGroupIds).toEqual(['servers-90-disk']);
    expect(result.refusedGroups).toEqual([]);
  });
});

describe('warningsForRefusedExecutionGroups', () => {
  it('produces one human-readable warning per refused group naming its refused fields', () => {
    const warnings = warningsForRefusedExecutionGroups([
      { id: 'g1', refusedFields: ['hostname', 'tags'] },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('g1');
    expect(warnings[0]).toContain('hostname');
    expect(warnings[0]).toContain('tags');
  });

  it('returns an empty array for no refused groups', () => {
    expect(warningsForRefusedExecutionGroups([])).toEqual([]);
  });
});

describe('execution target visibility (#10521 W1)', () => {
  it("returns an id with no visible row as refused with refusedFields ['unresolvable']", async () => {
    whereMock.mockResolvedValueOnce([
      { id: 'safe', filterFieldsUsed: ['osType'] },
      { id: 'unsafe', filterFieldsUsed: ['hostname'] },
    ]);
    const result = await resolveExecutionSafeGroupIds(['missing', 'safe', 'missing', 'unsafe', 'safe']);
    expect(result.allowedGroupIds).toEqual(['safe']);
    expect(result.refusedGroups).toEqual([
      { id: 'unsafe', refusedFields: ['hostname'] },
      { id: 'missing', refusedFields: ['unresolvable'] },
    ]);
  });

  it('words the unresolvable warning without naming agent-reported fields', () => {
    const warnings = warningsForRefusedExecutionGroups([{ id: 'missing', refusedFields: ['unresolvable'] }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('missing');
    expect(warnings[0]).toContain('could not be resolved (it no longer exists or is not visible here)');
    expect(warnings[0]).not.toContain('agent-reported');
  });
});

describe('auditRefusedExecutionGroups throttle (#13266)', () => {
  const action = 'helper_permissions.execution_target_refused_agent_reported_fields';
  const refused = [{ id: 'g1', refusedFields: ['hostname'] }];
  beforeEach(() => {
    vi.useFakeTimers();
    auditMock.mockClear();
    resetRefusedExecutionGroupAuditThrottle();
  });
  afterEach(() => vi.useRealTimers());

  it('writes the first occurrence immediately with unchanged content', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![1]).toMatchObject({
      orgId: 'org1', action, resourceType: 'device_group', resourceId: 'g1',
      result: 'success', actorType: 'system', details: { refusedFields: ['hostname'] },
    });
  });

  it('records a repeated skip once per window, not per call', () => {
    for (let i = 0; i < 5; i++) auditRefusedExecutionGroups('org1', action, refused);
    expect(auditMock).toHaveBeenCalledTimes(1);
  });

  it('records again after the 6h window elapses', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    vi.advanceTimersByTime(6 * 3_600_000 + 1);
    auditRefusedExecutionGroups('org1', action, refused);
    expect(auditMock).toHaveBeenCalledTimes(2);
  });

  it('treats a different org, action, group or refused-field set as a distinct skip', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    auditRefusedExecutionGroups('org2', action, refused);
    auditRefusedExecutionGroups('org1', 'maintenance_window.x', refused);
    auditRefusedExecutionGroups('org1', action, [{ id: 'g2', refusedFields: ['hostname'] }]);
    auditRefusedExecutionGroups('org1', action, [{ id: 'g1', refusedFields: ['hostname', 'ipAddress'] }]);
    expect(auditMock).toHaveBeenCalledTimes(5);
  });

  it('only writes the not-yet-recorded groups in a mixed call', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    auditRefusedExecutionGroups('org1', action, [...refused, { id: 'g2', refusedFields: ['unresolvable'] }]);
    expect(auditMock).toHaveBeenCalledTimes(2);
    expect(auditMock.mock.calls[1]![1].resourceId).toBe('g2');
  });

  it('ignores refused-field order, handles a null org, and no-ops on an empty list', () => {
    auditRefusedExecutionGroups(null, action, [{ id: 'g1', refusedFields: ['a', 'b'] }]);
    auditRefusedExecutionGroups(null, action, [{ id: 'g1', refusedFields: ['b', 'a'] }]);
    auditRefusedExecutionGroups(null, action, []);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![1].details).toEqual({ refusedFields: ['a', 'b'] });
  });
});
