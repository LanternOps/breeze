import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { whereMock, selectMock } = vi.hoisted(() => ({ whereMock: vi.fn(), selectMock: vi.fn() }));
vi.mock('../db', () => ({
  db: { select: (fields: unknown) => { selectMock(fields); return { from: () => ({ where: whereMock }) }; } },
}));
const { writeAuditEventMock } = vi.hoisted(() => ({ writeAuditEventMock: vi.fn() }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: () => ({}),
}));
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  auditRefusedExecutionGroups,
  createExecutionTargetScan,
  forgetScannedGroups,
  judgeExecutionTargetGroups,
  resolveExecutionSafeGroupIds as resolveWithScope,
  inlineFilterHasExecutionRefusedFields,
  warningForRefusedInlineFilter,
  warningsForRefusedExecutionGroups,
  resetRefusedExecutionGroupAuditThrottle,
  claimRefusalAuditWindow,
  isMissingRequestedGroup,
  type RefusedExecutionGroup,
} from './executionTargetGating';

const GROUP_SCOPE = { members: { scope: 'group' } } as const;
/** Group scope unless the test says otherwise. */
const resolveExecutionSafeGroupIds = (ids: string[], options: { orgId?: string } = {}) =>
  resolveWithScope(ids, { ...GROUP_SCOPE, ...options });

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
  selectMock.mockReset();
  writeAuditEventMock.mockReset();
  resetRefusedExecutionGroupAuditThrottle();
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

  it('with a scan, reads each group once however many resolutions ask for it', async () => {
    whereMock.mockResolvedValueOnce([row(1)]).mockResolvedValueOnce([row(2)]);
    const scan = createExecutionTargetScan();
    const members = { scope: 'group' as const, scan };
    await resolveWithScope([G(1)], { members });
    await resolveWithScope([G(1), G(2)], { members });
    await resolveWithScope([G(2), G(1)], { members });
    expect(whereMock).toHaveBeenCalledTimes(2);

    whereMock.mockReset();
    whereMock.mockResolvedValue([]);
    expect((await resolveWithScope([G(9)], { members })).refusedGroups).toEqual([
      { id: G(9), refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G(9) },
    ]);
    await resolveWithScope([G(9)], { members });
    expect(whereMock).toHaveBeenCalledTimes(1);
  });

  it('checks only the given device\'s membership rows with device scope, and every row with group scope', async () => {
    const DEVICE = 'dddddddd-0000-4000-8000-000000000001';
    serve(row(1));
    const memberSql = () => new PgDialect().sqlToQuery((selectMock.mock.calls.at(-1)![0] as { hasRuleMembers: SQL }).hasRuleMembers);

    await resolveWithScope([G(1)], { members: { scope: 'device', deviceId: DEVICE } });
    const device = memberSql();
    expect(device.params).toEqual([DEVICE, DEVICE]);
    expect(device.sql.match(/m\.device_id = \$\d/g)).toHaveLength(2);

    await resolveWithScope([G(1)], GROUP_SCOPE);
    const group = memberSql();
    expect(group.params).toEqual([]);
    expect(group.sql).not.toContain('m.device_id =');
    // A dynamic group with no rules is explained as a static group is.
    expect(group.sql).toMatch(/type = 'static' OR device_groups\.filter_conditions IS NULL/);
  });

  it('with device scope, reads every row of a group reached through `notIn` or `notEquals`', async () => {
    const DEVICE = 'dddddddd-0000-4000-8000-000000000001';
    const outer = row(1, { filterConditions: all(cond('groupId', 'equals', G(2))), filterFieldsUsed: ['groupId'] });
    const middle = row(2, { filterConditions: all(cond('groupId', 'notIn', [G(3)])), filterFieldsUsed: ['groupId'] });
    whereMock.mockResolvedValueOnce([outer]).mockResolvedValueOnce([middle]).mockResolvedValueOnce([row(3, { type: 'static' })]);

    expect(await resolveWithScope([G(1)], { members: { scope: 'device', deviceId: DEVICE } }))
      .toEqual({ allowedGroupIds: [G(1)], refusedGroups: [] });
    const params = selectMock.mock.calls.map(([fields]) =>
      new PgDialect().sqlToQuery((fields as { hasRuleMembers: SQL }).hasRuleMembers).params);
    expect(params).toEqual([[DEVICE, DEVICE], [DEVICE, DEVICE], []]);
  });

  describe('device scope with a scan: the whole-group read behind an exclusion', () => {
    const DEVICES = [1, 2, 3, 4, 5].map((n) => `dddddddd-0000-4000-8000-00000000000${n}`);
    const outer = row(1, { filterConditions: all(cond('groupId', 'notIn', [G(2)])), filterFieldsUsed: ['groupId'] });
    /** Answers a device read with `outer`, a whole-group read with `excluded`; counts both. */
    function serveByScope(excluded: ReturnType<typeof row> | null) {
      const reads = { device: 0, group: 0 };
      whereMock.mockImplementation(async () => {
        const fields = selectMock.mock.calls.at(-1)![0] as { hasRuleMembers: SQL };
        const byDevice = new PgDialect().sqlToQuery(fields.hasRuleMembers).params.length > 0;
        reads[byDevice ? 'device' : 'group'] += 1;
        return byDevice ? [outer] : excluded ? [excluded] : [];
      });
      return reads;
    }
    const judgeEach = (scan?: ReturnType<typeof createExecutionTargetScan>) => Promise.all(DEVICES.map((deviceId) =>
      resolveWithScope([G(1)], { members: { scope: 'device', deviceId, ...(scan ? { scan } : {}) } })));

    it('reads the excluded group once for N devices with a scan, once per device without', async () => {
      const without = serveByScope(row(2, { type: 'static' }));
      await judgeEach();
      expect(without).toEqual({ device: 5, group: 5 });

      const withScan = serveByScope(row(2, { type: 'static' }));
      const scan = createExecutionTargetScan();
      for (const deviceId of DEVICES) await resolveWithScope([G(1)], { members: { scope: 'device', deviceId, scan } });
      expect(withScan).toEqual({ device: 5, group: 1 });
    });

    it('never serves a device read from the scan: each device\'s own rows are read every time', async () => {
      const reads = serveByScope(row(2, { type: 'static' }));
      const scan = createExecutionTargetScan();
      await resolveWithScope([G(1)], { members: { scope: 'device', deviceId: DEVICES[0]!, scan } });
      await resolveWithScope([G(1)], { members: { scope: 'device', deviceId: DEVICES[0]!, scan } });
      expect(reads.device).toBe(2);
      expect(scan.rows.has(G(1))).toBe(false);
      expect(scan.rows.has(G(2))).toBe(true);
    });

    it.each([
      ['accepted', row(2, { type: 'static' }), { allowedGroupIds: [G(1)], refusedGroups: [] }],
      ['refused through the excluded group', row(2, { filterFieldsUsed: ['hostname'] }),
        { allowedGroupIds: [], refusedGroups: [{ id: G(1), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(2) }] }],
      ['missing excluded group', null,
        { allowedGroupIds: [], refusedGroups: [{ id: G(1), refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G(2) }] }],
    ] as const)('gives the same verdicts with and without a scan, judged concurrently: %s', async (_label, excluded, expected) => {
      serveByScope(excluded);
      const without = await judgeEach();
      const reads = serveByScope(excluded);
      const withScan = await judgeEach(createExecutionTargetScan());
      expect(without).toEqual(DEVICES.map(() => expected));
      expect(withScan).toEqual(without);
      expect(reads).toEqual({ device: 5, group: 1 });
    });

    it('concurrent judgements sharing a scan wait for a read in flight instead of repeating it', async () => {
      const reads = serveByScope(row(2, { type: 'static' }));
      const scan = createExecutionTargetScan();
      await judgeEach(scan);
      expect(reads).toEqual({ device: 5, group: 1 });
      expect(scan.pending.size).toBe(0);
    });

    it('a failed read is not kept: every judgement waiting on it gets the error, and a later one reads again', async () => {
      const failure = new Error('read failed');
      const reads = { device: 0, group: 0 };
      whereMock.mockImplementation(async () => {
        const fields = selectMock.mock.calls.at(-1)![0] as { hasRuleMembers: SQL };
        if (new PgDialect().sqlToQuery(fields.hasRuleMembers).params.length > 0) {
          reads.device += 1;
          return [outer];
        }
        reads.group += 1;
        if (reads.group === 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw failure;
        }
        return [row(2, { type: 'static' })];
      });
      const scan = createExecutionTargetScan();

      const settled = await Promise.allSettled(DEVICES.map((deviceId) =>
        resolveWithScope([G(1)], { members: { scope: 'device', deviceId, scan } })));

      expect(settled).toEqual(DEVICES.map(() => ({ status: 'rejected', reason: failure })));
      expect(reads.group).toBe(1);
      expect(scan.pending.size).toBe(0);
      expect(scan.rows.has(G(2))).toBe(false);
      expect(scan.notFound.has(G(2))).toBe(false);

      expect(await resolveWithScope([G(1)], { members: { scope: 'device', deviceId: DEVICES[0]!, scan } }))
        .toEqual({ allowedGroupIds: [G(1)], refusedGroups: [] });
      expect(reads.group).toBe(2);
    });
  });

  it('with a scan, a call reads only the groups neither read nor in flight, and waits for the ones in flight', async () => {
    const requested: string[][] = [];
    const releases: Array<() => void> = [];
    whereMock.mockImplementation(async (where: SQL) => {
      const ids = new PgDialect().sqlToQuery(where).params as string[];
      requested.push(ids);
      if (ids.includes(G(2))) await new Promise<void>((resolve) => { releases.push(resolve); });
      return ids.map((id) => row(Number(id.slice(-12))));
    });
    const scan = createExecutionTargetScan();
    const members = { scope: 'group' as const, scan };

    await resolveWithScope([G(1)], { members });
    const first = resolveWithScope([G(2)], { members });
    await vi.waitFor(() => expect(requested).toHaveLength(2));
    const mixed = resolveWithScope([G(1), G(2), G(3)], { members });
    await vi.waitFor(() => expect(requested).toHaveLength(3));
    for (const release of releases) release();
    const [mixedResult, firstResult] = await Promise.all([mixed, first]);

    expect(requested).toEqual([[G(1)], [G(2)], [G(3)]]);
    expect(mixedResult).toEqual({ allowedGroupIds: [G(1), G(2), G(3)], refusedGroups: [] });
    expect(firstResult).toEqual({ allowedGroupIds: [G(2)], refusedGroups: [] });
    expect(scan.pending.size).toBe(0);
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

describe('judgeExecutionTargetGroups (shared member reader)', () => {
  it('names the reviewable refusals apart from the hard ones, and the revision each requested group was judged at', async () => {
    serve(
      row(1, { filterRevision: 3 }),
      row(2, { filterFieldsUsed: ['hostname'], filterConditions: all(cond('hostname', 'contains', 'pos')), filterRevision: 7 }),
      row(3, { type: 'static', hasRuleMembers: true, filterRevision: 2 }),
    );

    const result = await judgeExecutionTargetGroups([G(1), G(2), G(3)], GROUP_SCOPE);

    expect(result.allowedGroupIds).toEqual([G(1)]);
    expect(result.reviewableGroupIds).toEqual([G(2)]);
    expect(result.refusedGroups.map((g) => [g.id, g.reason])).toEqual([[G(2), 'refused_fields'], [G(3), 'unexplained_members']]);
    expect([...result.revisions]).toEqual([[G(1), 3], [G(2), 7], [G(3), 2]]);
  });

  it('answers exactly what resolveExecutionSafeGroupIds answers', async () => {
    serve(row(1), row(2, { filterFieldsUsed: ['hostname'] }));
    const judged = await judgeExecutionTargetGroups([G(1), G(2), G(4)], GROUP_SCOPE);
    const resolved = await resolveExecutionSafeGroupIds([G(1), G(2), G(4)]);
    expect({ allowedGroupIds: judged.allowedGroupIds, refusedGroups: judged.refusedGroups }).toEqual(resolved);
  });

  it('forgetScannedGroups makes the next judgement with the scan read the group again', async () => {
    serve(row(1, { filterRevision: 3 }));
    const scan = createExecutionTargetScan();
    scan.admitted.set(G(1), ['d']);
    await judgeExecutionTargetGroups([G(1)], { members: { scope: 'group', scan } });
    forgetScannedGroups(scan, [G(1).toUpperCase()]);
    serve(row(1, { filterRevision: 4 }));

    const again = await judgeExecutionTargetGroups([G(1)], { members: { scope: 'group', scan } });

    expect(whereMock).toHaveBeenCalledTimes(2);
    expect(again.revisions.get(G(1))).toBe(4);
    expect(scan.admitted.has(G(1))).toBe(false);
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
    ['cycle', 'leads back', 'remove one of the references'],
    ['limit', 'more device groups', 'reduce how deeply groups reference each other'],
    ['unexplained_members', 'members its definition does not explain',
      'save a dynamic group with no rules again, or remove the devices from a static group and add them again'],
    ['unreadable_rules', 'cannot be read', 'open the group and save its rules again'],
  ] as const)('words a %s refusal with what to do, without naming agent-reported fields', (reason, text, action) => {
    const [warning] = warningsForRefusedExecutionGroups([{ id: 'g1', refusedFields: [], reason, causeGroupId: 'g1' }]);
    expect(warning).toContain(text);
    expect(warning).toContain(action);
    expect(warning).not.toContain('agent-reported');
  });

  it('tells how to fix a reference that cannot be resolved', () => {
    const [warning] = warningsForRefusedExecutionGroups([{ id: 'outer', refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: 'inner' }]);
    expect(warning).toContain('remove the reference, or point it at a group of the same organization');
  });

  it('words a group whose rules changed while its members were read as unavailable for this attempt, not as missing', () => {
    const changed = { id: 'g1', refusedFields: ['changed_while_read'], reason: 'unavailable' as const, causeGroupId: 'g1' };
    const [warning] = warningsForRefusedExecutionGroups([changed]);
    expect(warning).toBe('Device group g1 was excluded from this execution target because its rules changed while its members were being read; it runs again at the next attempt.');
    // A group that is gone is "not found"; one that changed is a refusal the caller reports.
    expect(isMissingRequestedGroup(changed)).toBe(false);
    expect(isMissingRequestedGroup({ ...changed, refusedFields: ['unresolvable'] })).toBe(true);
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

  it('attributes a row with no organization to an explicit partner, and an organization row to none', () => {
    const PARTNER = '33333333-3333-4333-8333-333333333333';
    const refused: RefusedExecutionGroup = { id: G(5), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(5) };
    auditRefusedExecutionGroups(null, 'device_group.execution_target_refused_agent_reported_fields', [refused], { partnerId: PARTNER });
    expect(writeAuditEventMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ orgId: null, partnerId: PARTNER, resourceId: G(5) }));

    const orgRefused: RefusedExecutionGroup = { ...refused, id: G(6), causeGroupId: G(6) };
    auditRefusedExecutionGroups(ORG, 'device_group.execution_target_refused_agent_reported_fields', [orgRefused], { partnerId: PARTNER });
    expect(writeAuditEventMock.mock.lastCall![1]).not.toHaveProperty('partnerId');
  });

  it('adds the per-group details a function returns beside the refused fields, reason and cause group', () => {
    const first: RefusedExecutionGroup = { id: G(21), refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G(22) };
    const second: RefusedExecutionGroup = { id: G(23), refusedFields: ['os_version'], reason: 'refused_fields', causeGroupId: G(23) };
    const detailsFor = vi.fn((group: RefusedExecutionGroup) => ({ policyId: 'policy-1', features: [`feature-for-${group.id}`] }));
    auditRefusedExecutionGroups(ORG, 'device_group.execution_target_refused_agent_reported_fields', [first, second], detailsFor);

    expect(detailsFor.mock.calls.map(([group]) => group.id)).toEqual([G(21), G(23)]);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(2);
    const [firstRow, secondRow] = writeAuditEventMock.mock.calls.map(([, row]) => row);
    expect(firstRow).toMatchObject({ orgId: ORG, resourceType: 'device_group', resourceId: G(21) });
    expect(firstRow.details).toEqual({
      policyId: 'policy-1',
      features: [`feature-for-${G(21)}`],
      refusedFields: ['hostname'],
      reason: 'refused_fields',
      causeGroupId: G(22),
    });
    expect(secondRow.details).toEqual({
      policyId: 'policy-1',
      features: [`feature-for-${G(23)}`],
      refusedFields: ['os_version'],
      reason: 'refused_fields',
      causeGroupId: G(23),
    });
    expect(firstRow).not.toHaveProperty('partnerId');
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

describe('auditRefusedExecutionGroups throttle (#13266)', () => {
  const action = 'helper_permissions.execution_target_refused_agent_reported_fields';
  /** A refusal decided by the requested group's own rules unless `over` says otherwise. */
  const refusal = (id: string, refusedFields: string[], over: Partial<RefusedExecutionGroup> = {}): RefusedExecutionGroup =>
    ({ id, refusedFields, reason: 'refused_fields', causeGroupId: id, ...over });
  const refused = [refusal('g1', ['hostname'])];
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('writes the first occurrence immediately with unchanged content', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(1);
    expect(writeAuditEventMock.mock.calls[0]![1]).toMatchObject({
      orgId: 'org1', action, resourceType: 'device_group', resourceId: 'g1',
      result: 'success', actorType: 'system',
      details: { refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: 'g1' },
    });
  });

  it('records a repeated skip once per window, not per call', () => {
    for (let i = 0; i < 5; i++) auditRefusedExecutionGroups('org1', action, refused);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(1);
  });

  it('records again after the 6h window elapses', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    vi.advanceTimersByTime(6 * 3_600_000 + 1);
    auditRefusedExecutionGroups('org1', action, refused);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(2);
  });

  it('treats a different org, action, group or refused-field set as a distinct skip', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    auditRefusedExecutionGroups('org2', action, refused);
    auditRefusedExecutionGroups('org1', 'maintenance_window.x', refused);
    auditRefusedExecutionGroups('org1', action, [refusal('g2', ['hostname'])]);
    auditRefusedExecutionGroups('org1', action, [refusal('g1', ['hostname', 'ipAddress'])]);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(5);
  });

  it('records refusals of one requested group through different referenced groups separately', () => {
    auditRefusedExecutionGroups('org1', action, [refusal('g1', ['hostname'], { causeGroupId: 'g2' })]);
    auditRefusedExecutionGroups('org1', action, [refusal('g1', ['hostname'], { causeGroupId: 'g3' })]);
    auditRefusedExecutionGroups('org1', action, [refusal('g1', ['hostname'], { causeGroupId: 'g2' })]);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(2);
    expect(writeAuditEventMock.mock.calls.map((call) => call[1].details.causeGroupId)).toEqual(['g2', 'g3']);
  });

  it('records refusals of one requested group for different reasons separately', () => {
    auditRefusedExecutionGroups('org1', action, [refusal('g1', [], { reason: 'cycle', causeGroupId: 'g2' })]);
    auditRefusedExecutionGroups('org1', action, [refusal('g1', [], { reason: 'unexplained_members', causeGroupId: 'g2' })]);
    auditRefusedExecutionGroups('org1', action, [refusal('g1', [], { reason: 'cycle', causeGroupId: 'g2' })]);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(2);
    expect(writeAuditEventMock.mock.calls.map((call) => call[1].details.reason)).toEqual(['cycle', 'unexplained_members']);
  });

  it('only writes the not-yet-recorded groups in a mixed call', () => {
    auditRefusedExecutionGroups('org1', action, refused);
    auditRefusedExecutionGroups('org1', action, [...refused, refusal('g2', ['unresolvable'], { reason: 'unavailable' })]);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(2);
    expect(writeAuditEventMock.mock.calls[1]![1].resourceId).toBe('g2');
  });

  it('ignores refused-field order, handles a null org, and no-ops on an empty list', () => {
    auditRefusedExecutionGroups(null, action, [refusal('g1', ['a', 'b'])]);
    auditRefusedExecutionGroups(null, action, [refusal('g1', ['b', 'a'])]);
    auditRefusedExecutionGroups(null, action, []);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(1);
    expect(writeAuditEventMock.mock.calls[0]![1].details).toEqual({ refusedFields: ['a', 'b'], reason: 'refused_fields', causeGroupId: 'g1' });
  });
});

describe('claimRefusalAuditWindow', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('is true the first time a key is claimed and false for a repeat inside the window', () => {
    expect(claimRefusalAuditWindow(['org1', 'action', { a: 1 }])).toBe(true);
    expect(claimRefusalAuditWindow(['org1', 'action', { a: 1 }])).toBe(false);
    expect(claimRefusalAuditWindow(['org1', 'action', { a: 2 }])).toBe(true);
  });

  it('is true again once the 6h window has elapsed', () => {
    expect(claimRefusalAuditWindow(['k'])).toBe(true);
    vi.advanceTimersByTime(6 * 3_600_000 - 1);
    expect(claimRefusalAuditWindow(['k'])).toBe(false);
    vi.advanceTimersByTime(2);
    expect(claimRefusalAuditWindow(['k'])).toBe(true);
  });

  it('forgets every claim when the test hook resets it', () => {
    expect(claimRefusalAuditWindow(['k'])).toBe(true);
    resetRefusedExecutionGroupAuditThrottle();
    expect(claimRefusalAuditWindow(['k'])).toBe(true);
  });
});
