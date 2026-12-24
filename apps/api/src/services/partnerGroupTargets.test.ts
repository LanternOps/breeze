import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readMembersMock, auditMock } = vi.hoisted(() => ({
  readMembersMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));
vi.mock('./executionGroupMembers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionGroupMembers')>(),
  readExecutionGroupMembers: readMembersMock,
}));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  auditRefusedExecutionGroups: auditMock,
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../db';
import { createExecutionTargetScan } from './executionTargetGating';
import { judgePartnerGroupTargets, readPartnerGroupMembers, readPartnerOwnerOrgIds } from './partnerGroupTargets';

const dialect = new PgDialect();

/** Every device read's `where`, in call order. */
let deviceWheres: unknown[] = [];

/** One device read per call: `select().from(devices).innerJoin(organizations).where()`. */
function queueDeviceRows(...chunks: unknown[][]) {
  for (const rows of chunks) {
    const where = vi.fn((condition: unknown) => {
      deviceWheres.push(condition);
      return Promise.resolve(rows);
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where }) }),
    } as never);
  }
}

/** Every owner read's `where`, in call order. */
let ownerWheres: unknown[] = [];

/** The owner read that precedes the device reads: `select().from(deviceGroups).where()`, answering the partner's own groups. */
function queueOwnGroups(...ids: string[]) {
  const where = vi.fn((condition: unknown) => {
    ownerWheres.push(condition);
    return Promise.resolve(ids.map((id) => ({ id })));
  });
  vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) } as never);
}

const P1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const G3 = '33333333-3333-4333-8333-333333333333';
const D1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const D2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const D3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const members = (groupId: string, deviceIds: string[]) => ({ groupId, source: 'members' as const, deviceIds, notAdmitted: 0 });

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  readMembersMock.mockReset();
  auditMock.mockReset();
  deviceWheres = [];
  ownerWheres = [];
});

describe('judgePartnerGroupTargets', () => {
  it('capability path (partner group script runs and automations): judges and reads members through the shared execution member reader, one new scan, no organization', async () => {
    const refused = { id: G2, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G2 };
    const missing = { id: G3, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G3 };
    readMembersMock.mockResolvedValueOnce({ groups: [members(G1, [D1, D2])], refusedGroups: [refused, missing] });

    const judged = await judgePartnerGroupTargets(P1, [G1, G2, G3]);

    expect(readMembersMock).toHaveBeenCalledTimes(1);
    expect(readMembersMock).toHaveBeenCalledWith([G1, G2, G3], { scan: createExecutionTargetScan() });
    expect(judged).toEqual({ groups: [{ groupId: G1, deviceIds: [D1, D2] }], missing: [missing], refused: [refused] });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(null, 'device_group.execution_target_refused_agent_reported_fields', [refused], { partnerId: P1 });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a one-device judgement asks the reader for that device\'s rows only', async () => {
    readMembersMock.mockResolvedValueOnce({ groups: [members(G1, [D1])], refusedGroups: [] });

    await judgePartnerGroupTargets(P1, [G1], { onlyDeviceId: D1 });

    expect(readMembersMock).toHaveBeenCalledWith([G1], { scan: createExecutionTargetScan(), deviceIds: [D1] });
  });

  it('creates a new scan for every call', async () => {
    readMembersMock.mockResolvedValue({ groups: [], refusedGroups: [] });

    await judgePartnerGroupTargets(P1, [G1]);
    await judgePartnerGroupTargets(P1, [G1]);

    const [first, second] = readMembersMock.mock.calls.map((call) => call[1].scan);
    expect(first).not.toBe(second);
  });
});

describe('readPartnerGroupMembers', () => {
  it('keeps the reader\'s devices that sit, not parked, in an owner organization of the partner; one row per membership', async () => {
    queueOwnGroups(G1, G2);
    queueDeviceRows([{ deviceId: D1, orgId: 'org-a' }, { deviceId: D2, orgId: 'org-b' }]);

    const rows = await readPartnerGroupMembers({
      partnerId: P1,
      groups: [{ groupId: G1, deviceIds: [D1, D2, D3] }, { groupId: G2, deviceIds: [D2] }],
      ownerOrgIds: ['org-a', 'org-b'],
    });

    expect(rows).toEqual([
      { groupId: G1, deviceId: D1, orgId: 'org-a' },
      { groupId: G1, deviceId: D2, orgId: 'org-b' },
      { groupId: G2, deviceId: D2, orgId: 'org-b' },
    ]);
    expect(ownerWheres).toHaveLength(1);
    const ownerQuery = dialect.sqlToQuery(ownerWheres[0] as SQL);
    expect(ownerQuery.sql).toContain('"device_groups"."org_id" is null');
    expect(ownerQuery.sql).toContain('"device_groups"."partner_id" = $');
    expect(ownerQuery.params).toEqual(expect.arrayContaining([P1, G1, G2]));
    expect(deviceWheres).toHaveLength(1);
    const query = dialect.sqlToQuery(deviceWheres[0] as SQL);
    expect(query.sql).toContain('"devices"."id" = ANY(');
    expect(query.sql).toContain('"devices"."org_id" in (');
    expect(query.sql).toContain('"organizations"."partner_id" = $');
    expect(query.params).toEqual(expect.arrayContaining([P1, 'org-a', 'org-b', [D1, D2, D3]]));
  });

  it('a one-device read keeps that device only', async () => {
    queueOwnGroups(G1);
    queueDeviceRows([{ deviceId: D1, orgId: 'org-a' }]);

    await readPartnerGroupMembers({ partnerId: P1, groups: [{ groupId: G1, deviceIds: [D1] }], ownerOrgIds: ['org-a'], onlyDeviceId: D1 });

    const query = dialect.sqlToQuery(deviceWheres[0] as SQL);
    expect(query.sql).toContain('"devices"."id" = $');
    expect(query.params).toContain(D1);
  });

  it('reads no devices when no accepted group has a member, or there is no owner organization', async () => {
    expect(await readPartnerGroupMembers({ partnerId: P1, groups: [{ groupId: G1, deviceIds: [] }], ownerOrgIds: ['org-a'] })).toEqual([]);
    expect(await readPartnerGroupMembers({ partnerId: P1, groups: [], ownerOrgIds: ['org-a'] })).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();

    // No owner organization: the owner read still runs, no device is read.
    queueOwnGroups(G1);
    expect(await readPartnerGroupMembers({ partnerId: P1, groups: [{ groupId: G1, deviceIds: [D1] }], ownerOrgIds: [] })).toEqual([]);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(deviceWheres).toHaveLength(0);
  });

  it('collects 200,000 memberships (100 groups sharing 2,000 devices) without spreading them into one call', async () => {
    const deviceIds = Array.from({ length: 2_000 }, (_, i) => `device-${i}`);
    const groups = Array.from({ length: 100 }, (_, i) => ({ groupId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, deviceIds }));
    queueOwnGroups(...groups.map((group) => group.groupId));
    queueDeviceRows(deviceIds.map((deviceId) => ({ deviceId, orgId: 'org-a' })));

    const rows = await readPartnerGroupMembers({ partnerId: P1, groups, ownerOrgIds: ['org-a'] });

    expect(rows).toHaveLength(200_000);
    expect(rows[0]).toEqual({ groupId: '00000000-0000-4000-8000-000000000000', deviceId: 'device-0', orgId: 'org-a' });
    expect(rows[199_999]).toEqual({ groupId: '00000000-0000-4000-8000-000000000099', deviceId: 'device-1999', orgId: 'org-a' });
  });

  it('reads owner organizations in chunks of 1,000 and keeps every chunk\'s rows in order', async () => {
    const ownerOrgIds = Array.from({ length: 1_500 }, (_, i) => `org-${i}`);
    queueOwnGroups(G1);
    queueDeviceRows([{ deviceId: D1, orgId: 'org-0' }], [{ deviceId: D2, orgId: 'org-1200' }]);

    const rows = await readPartnerGroupMembers({ partnerId: P1, groups: [{ groupId: G1, deviceIds: [D1, D2] }], ownerOrgIds });

    expect(db.select).toHaveBeenCalledTimes(3);
    const chunks = deviceWheres.map((where) => dialect.sqlToQuery(where as SQL).params.filter((p) => typeof p === 'string' && p.startsWith('org-')));
    expect(chunks.map((chunk) => chunk.length)).toEqual([1_000, 500]);
    expect(rows.map((row) => row.deviceId)).toEqual([D1, D2]);
  });

  it('drops a group the owner read no longer returns for the partner', async () => {
    queueOwnGroups(G1);
    queueDeviceRows([{ deviceId: D1, orgId: 'org-a' }, { deviceId: D2, orgId: 'org-a' }]);

    const rows = await readPartnerGroupMembers({
      partnerId: P1,
      groups: [{ groupId: G1, deviceIds: [D1] }, { groupId: G2, deviceIds: [D2] }],
      ownerOrgIds: ['org-a'],
    });

    expect(rows).toEqual([{ groupId: G1, deviceId: D1, orgId: 'org-a' }]);
    expect(deviceWheres).toHaveLength(1);
    const params = dialect.sqlToQuery(deviceWheres[0] as SQL).params;
    expect(params).toContainEqual([D1]);
    expect(params).not.toContainEqual([D1, D2]);
    expect(params).not.toContainEqual([D2]);
  });
});

describe('readPartnerOwnerOrgIds (#14682)', () => {
  const ORG_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  function queueOrgs(ids: string[]) {
    const where = vi.fn((condition: unknown) => { ownerWheres.push(condition); return Promise.resolve(ids.map((id) => ({ id }))); });
    vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) } as never);
  }

  it('onlyOrgId adds that organization to the predicate; without it the predicate is unchanged', async () => {
    queueOrgs([ORG_A]);
    expect(await readPartnerOwnerOrgIds(P1, { onlyOrgId: ORG_A })).toEqual([ORG_A]);
    const narrowed = dialect.sqlToQuery(ownerWheres[0] as SQL);
    expect(narrowed.params).toEqual(expect.arrayContaining([P1, ORG_A]));
    expect(narrowed.sql).toMatch(/"organizations"\."id" = \$\d/);

    queueOrgs([ORG_A]);
    await readPartnerOwnerOrgIds(P1);
    const whole = dialect.sqlToQuery(ownerWheres[1] as SQL);
    expect(whole.params).not.toContain(ORG_A);
    expect(whole.sql).not.toMatch(/"organizations"\."id" = /);
  });
});
