/**
 * How a partner-wide automation's partner-group target calls the gate. The
 * real-Postgres half is
 * `__tests__/integration/automationPartnerGroupTarget.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, readMembersMock, auditMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  readMembersMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock('../db', () => ({ db: { select: selectMock } }));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  auditRefusedExecutionGroups: auditMock,
}));
vi.mock('./executionGroupMembers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionGroupMembers')>(),
  readExecutionGroupMembers: readMembersMock,
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createExecutionTargetScan } from './executionTargetGating';
import { partnerWideGroupOwnerProblem, resolvePartnerAutomationGroupTargets } from './automationRuntimePartnerGroups';

const P1 = 'partner-1';
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';

const dialect = new PgDialect();
/** The SQL text and parameters of a captured `where` argument. */
const rendered = (where: unknown) => dialect.sqlToQuery(where as SQL);

/** Every read of the reader's devices in owner organizations (`innerJoin`, then `where`), in call order. */
let memberWheres: unknown[] = [];

function memberRead(members: unknown[]) {
  const where = vi.fn((condition: unknown) => {
    memberWheres.push(condition);
    return Promise.resolve(members);
  });
  return { from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where }) }) };
}

/** The shared member reader's answer: accepted groups with their stored members, then the refusals. */
function readerReturns(groups: Record<string, string[]>, refusedGroups: unknown[] = []) {
  readMembersMock.mockResolvedValueOnce({
    groups: Object.entries(groups).map(([groupId, deviceIds]) => ({ groupId, source: 'members', deviceIds, notAdmitted: 0 })),
    refusedGroups,
  });
}

/** Every owner-check read's `where`, in call order. */
let ownerWheres: unknown[] = [];

/**
 * The owner-check read, then the given membership reads; any further read is
 * a membership read with no rows. `groups` are the rows the owner-check SQL
 * returns: only the automation's partner's own groups.
 */
function queueReads(groups: unknown[], ...memberReads: unknown[][]) {
  const where = vi.fn((condition: unknown) => {
    ownerWheres.push(condition);
    return Promise.resolve(groups);
  });
  selectMock.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) });
  // The member read's own owner read of the accepted groups (`select().from().where()`), lowercase ids as the database returns them.
  const own = vi.fn().mockResolvedValue((groups as { id: string }[]).map(({ id }) => ({ id })));
  selectMock.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: own }) });
  for (const members of memberReads) selectMock.mockReturnValueOnce(memberRead(members));
}

beforeEach(() => {
  selectMock.mockReset();
  selectMock.mockImplementation(() => memberRead([]));
  memberWheres = [];
  ownerWheres = [];
  readMembersMock.mockReset();
  auditMock.mockReset();
});

describe('resolvePartnerAutomationGroupTargets', () => {
  it('capability path (partner-wide automations): judges every group once through the shared execution member reader, with a new scan and no root organization, and audits once against no organization', async () => {
    const refused = { id: G2, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G2 };
    queueReads(
      [{ id: G1, orgId: null, partnerId: P1 }, { id: G2, orgId: null, partnerId: P1 }],
      [{ deviceId: 'a1', orgId: 'org-a' }, { deviceId: 'b1', orgId: 'org-b' }],
    );
    readerReturns({ [G1]: ['a1', 'b1'] }, [refused]);

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [G1, G2, G1], loadOwnerOrgIds: async () => ['org-a', 'org-b'],
    });

    expect(readMembersMock).toHaveBeenCalledTimes(1);
    const [ids, options] = readMembersMock.mock.calls[0]!;
    expect(ids).toEqual([G1, G2]);
    expect(options).toEqual({ scan: createExecutionTargetScan() });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(null, 'device_group.execution_target_refused_agent_reported_fields', [refused], { partnerId: P1 });
    expect(r.deviceIds.sort()).toEqual(['a1', 'b1']);
    expect(r.problems).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining(`Device group ${G2} was excluded`)]);
  });

  it('reads the members of every owner organization in one query, restricted to those organizations', async () => {
    queueReads([{ id: G1, orgId: null, partnerId: P1 }], [{ deviceId: 'a1', orgId: 'org-a' }, { deviceId: 'b1', orgId: 'org-b' }]);
    readerReturns({ [G1]: ['a1', 'b1'] });

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => ['org-a', 'org-b'],
    });

    expect(selectMock).toHaveBeenCalledTimes(3);
    expect(memberWheres).toHaveLength(1);
    const query = rendered(memberWheres[0]);
    expect(query.sql).toContain('"devices"."org_id" in (');
    expect(query.params).toEqual(expect.arrayContaining(['org-a', 'org-b']));
    expect(r.deviceIds.sort()).toEqual(['a1', 'b1']);
  });

  it('sends more than 1,000 owner organizations in chunks of 1,000', async () => {
    const orgIds = Array.from({ length: 1_001 }, (_, i) => `org-${i}`);
    queueReads([{ id: G1, orgId: null, partnerId: P1 }], [{ deviceId: 'a1', orgId: 'org-1' }], [{ deviceId: 'z1', orgId: 'org-1000' }]);
    readerReturns({ [G1]: ['a1', 'z1'] });

    const r = await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => orgIds });

    expect(memberWheres).toHaveLength(2);
    const chunks = memberWheres.map((where) => rendered(where).params.filter((p) => typeof p === 'string' && p.startsWith('org-')));
    expect(chunks.map((chunk) => chunk.length)).toEqual([1_000, 1]);
    expect(chunks.flat().sort()).toEqual([...orgIds].sort());
    expect(r.deviceIds.sort()).toEqual(['a1', 'z1']);
  });

  it('reads no members when the partner has no owner organization', async () => {
    queueReads([{ id: G1, orgId: null, partnerId: P1 }]);
    readerReturns({ [G1]: ['a1'] });

    const r = await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => [] });

    expect(memberWheres).toHaveLength(0);
    expect(r.deviceIds).toEqual([]);
  });

  it('refuses another owner\'s group before reading the owner orgs, the gate or any membership', async () => {
    const loadOwnerOrgIds = vi.fn(async () => ['org-a']);
    // The owner-check SQL returns only the partner's own groups, so G2 (another owner's) is absent.
    queueReads([{ id: G1, orgId: null, partnerId: P1 }]);

    const r = await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: [G1, G2], loadOwnerOrgIds });

    expect(r).toEqual({ deviceIds: [], warnings: [], problems: [expect.stringContaining(G2)] });
    expect(r.problems[0]).not.toContain(G1);
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(loadOwnerOrgIds).not.toHaveBeenCalled();
    expect(readMembersMock).not.toHaveBeenCalled();
  });

  it('the owner check reads only groups with no organization of the automation\'s partner', async () => {
    queueReads([{ id: G1, orgId: null, partnerId: P1 }]);
    readerReturns({ [G1]: [] });

    await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => [] });

    expect(ownerWheres).toHaveLength(1);
    const query = rendered(ownerWheres[0]);
    expect(query.sql).toContain('"device_groups"."org_id" is null');
    expect(query.sql).toContain('"device_groups"."partner_id" = $');
    expect(query.params).toContain(P1);
  });

  it('compares ids case-insensitively: an owned id in uppercase hex is the partner\'s group', async () => {
    // The database returns ids in lowercase.
    const hex = 'abcdef12-3456-4789-8abc-def012345678';
    queueReads([{ id: hex, orgId: null, partnerId: P1 }], [{ deviceId: 'a1', orgId: 'org-a' }]);
    readerReturns({ [hex]: ['a1'] });

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [hex.toUpperCase()], loadOwnerOrgIds: async () => ['org-a'],
    });

    expect(r).toEqual({ deviceIds: ['a1'], warnings: [], problems: [] });
    expect(readMembersMock.mock.calls[0]![0]).toEqual([hex]);
  });

  it('an id that is not a UUID reaches no query and is an owner problem', async () => {
    const loadOwnerOrgIds = vi.fn(async () => ['org-a']);

    const r = await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: ['not-a-uuid'], loadOwnerOrgIds });

    expect(r).toEqual({ deviceIds: [], warnings: [], problems: [partnerWideGroupOwnerProblem(['not-a-uuid'])] });
    expect(selectMock).not.toHaveBeenCalled();
    expect(readMembersMock).not.toHaveBeenCalled();
    expect(loadOwnerOrgIds).not.toHaveBeenCalled();
  });

  it('beside an owned id, an id that is not a UUID is named in the same owner problem', async () => {
    queueReads([{ id: G1, orgId: null, partnerId: P1 }]);

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [G1, 'not-a-uuid', G2], loadOwnerOrgIds: async () => ['org-a'],
    });

    expect(r).toEqual({ deviceIds: [], warnings: [], problems: [partnerWideGroupOwnerProblem(['not-a-uuid', G2])] });
    expect(rendered(ownerWheres[0]).params).not.toContain('not-a-uuid');
    expect(readMembersMock).not.toHaveBeenCalled();
  });

  it('a one-device resolution asks the reader for that device only and keeps it in the owner-organization read', async () => {
    queueReads([{ id: G1, orgId: null, partnerId: P1 }], [{ deviceId: 'a1', orgId: 'org-a' }]);
    readerReturns({ [G1]: ['a1'] });

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => ['org-a'], onlyDeviceId: 'a1',
    });

    expect(readMembersMock).toHaveBeenCalledWith([G1], { scan: createExecutionTargetScan(), deviceIds: ['a1'] });
    expect(rendered(memberWheres[0]).sql).toContain('"devices"."id" = $');
    expect(r).toEqual({ deviceIds: ['a1'], warnings: [], problems: [] });
  });

  it('a device the owner-organization read does not return is not a target', async () => {
    // The reader returns b1 as a stored member; it is not in an owner organization of the partner.
    queueReads([{ id: G1, orgId: null, partnerId: P1 }], [{ deviceId: 'a1', orgId: 'org-a' }]);
    readerReturns({ [G1]: ['a1', 'b1'] });

    const r = await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => ['org-a'] });

    expect(r.deviceIds).toEqual(['a1']);
  });
  it('creates one scan per resolution and takes none from the caller', async () => {
    const callerScan = createExecutionTargetScan();
    for (let i = 0; i < 2; i += 1) {
      queueReads([{ id: G1, orgId: null, partnerId: P1 }]);
      readerReturns({ [G1]: [] });
      await resolvePartnerAutomationGroupTargets({
        partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => [],
        ...{ scan: callerScan },
      } as Parameters<typeof resolvePartnerAutomationGroupTargets>[0]);
    }

    const scans = readMembersMock.mock.calls.map((call) => call[1].scan);
    expect(scans).toHaveLength(2);
    expect(scans[0]).not.toBe(callerScan);
    expect(scans[1]).not.toBe(callerScan);
    expect(scans[0]).not.toBe(scans[1]);
  });
});
