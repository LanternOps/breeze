import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #14682 Task 4: a partner-wide flow's partner groups, resolved for ONE run
 * organization through the three shared steps of `partnerGroupTargets.ts`, in
 * order: owner check, gate and member read, members kept to the run org.
 */
const m = vi.hoisted(() => ({
  trace: [] as string[],
  own: vi.fn(),
  judge: vi.fn(),
  members: vi.fn(),
  ownerOrgs: vi.fn(),
}));

vi.mock('../partnerGroupTargets', () => ({
  readOwnPartnerGroupIds: (...a: unknown[]) => { m.trace.push('own'); return m.own(...a); },
  judgePartnerGroupTargets: (...a: unknown[]) => { m.trace.push('judge'); return m.judge(...a); },
  readPartnerGroupMembers: (...a: unknown[]) => { m.trace.push('members'); return m.members(...a); },
  readPartnerOwnerOrgIds: (...a: unknown[]) => { m.trace.push('ownerOrgs'); return m.ownerOrgs(...a); },
}));

import { PARTNER_FLOW_NO_MEMBERS_WARNING, resolvePartnerFlowGroupMembers } from './partnerFlowGroups';

const P = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';
const G1 = '44444444-4444-4444-8444-444444444444';
const G2 = '55555555-5555-4555-8555-555555555555';
const D1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const D2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const D3 = 'aaaaaaaa-0000-4000-8000-000000000003';
const RUN = { orgId: A, partnerId: P };

beforeEach(() => {
  m.trace.length = 0;
  m.own.mockReset().mockImplementation(async (_p: string, ids: string[]) => new Set(ids));
  m.judge.mockReset().mockResolvedValue({ groups: [{ groupId: G1, deviceIds: [D1, D2, D3] }], missing: [], refused: [] });
  m.ownerOrgs.mockReset().mockResolvedValue([A]);
  m.members.mockReset().mockResolvedValue([
    { groupId: G1, deviceId: D1, orgId: A },
    { groupId: G1, deviceId: D2, orgId: A },
  ]);
});

describe('resolvePartnerFlowGroupMembers', () => {
  it('runs owner check, gate, then members kept to the run org, with the run org as the only owner org', async () => {
    const out = await resolvePartnerFlowGroupMembers(RUN, [G1.toUpperCase()]);
    expect(out).toEqual({ deviceIds: [D1, D2], warnings: [], problems: [], refusedGroupIds: [] });
    expect(m.trace).toEqual(['own', 'judge', 'ownerOrgs', 'members']);
    expect(m.own).toHaveBeenCalledWith(P, [G1]);
    expect(m.judge).toHaveBeenCalledWith(P, [G1]);
    expect(m.ownerOrgs).toHaveBeenCalledWith(P, { onlyOrgId: A });
    expect(m.members).toHaveBeenCalledWith({ partnerId: P, groups: [{ groupId: G1, deviceIds: [D1, D2, D3] }], ownerOrgIds: [A] });
  });

  it('a member row of another organization is dropped even if a read returned it', async () => {
    m.members.mockResolvedValue([{ groupId: G1, deviceId: D1, orgId: A }, { groupId: G1, deviceId: D3, orgId: B }]);
    expect((await resolvePartnerFlowGroupMembers(RUN, [G1])).deviceIds).toEqual([D1]);
  });

  it('an id that is not the partner\'s own group resolves nothing, before the gate or any member read', async () => {
    m.own.mockResolvedValue(new Set([G1]));
    const out = await resolvePartnerFlowGroupMembers(RUN, [G1, G2]);
    expect(out.deviceIds).toEqual([]);
    expect(out.problems).toEqual([expect.stringContaining(G2)]);
    expect(out.problems[0]).toContain('not available to this flow run');
    expect(m.trace).toEqual(['own']);
  });

  it('every group refused resolves nothing, with the refusal as a warning and its id', async () => {
    const refused = { id: G1, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G1 };
    m.judge.mockResolvedValue({ groups: [], missing: [], refused: [refused] });
    const out = await resolvePartnerFlowGroupMembers(RUN, [G1]);
    expect(out.deviceIds).toEqual([]);
    expect(out.problems).toEqual(['Every target device group was refused as an execution target; nothing was run']);
    expect(out.warnings).toEqual([expect.stringContaining(`Device group ${G1} was excluded`)]);
    expect(out.refusedGroupIds).toEqual([G1]);
    expect(m.members).not.toHaveBeenCalled();
  });

  it('one refused group of two keeps the other\'s members and warns', async () => {
    const refused = { id: G2, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G2 };
    m.judge.mockResolvedValue({ groups: [{ groupId: G1, deviceIds: [D1] }], missing: [], refused: [refused] });
    m.members.mockResolvedValue([{ groupId: G1, deviceId: D1, orgId: A }]);
    const out = await resolvePartnerFlowGroupMembers(RUN, [G1, G2]);
    expect(out).toMatchObject({ deviceIds: [D1], problems: [], refusedGroupIds: [G2] });
    expect(out.warnings).toHaveLength(1);
  });

  it('a group deleted between the owner check and the gate is not available', async () => {
    m.judge.mockResolvedValue({ groups: [], missing: [{ id: G1, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G1 }], refused: [] });
    const out = await resolvePartnerFlowGroupMembers(RUN, [G1]);
    expect(out.problems).toEqual([expect.stringContaining('not available to this flow run')]);
    expect(out.refusedGroupIds).toEqual([]);
  });

  it('no member in the run org warns that there is nothing to run', async () => {
    m.members.mockResolvedValue([]);
    expect(await resolvePartnerFlowGroupMembers(RUN, [G1])).toEqual({ deviceIds: [], warnings: [PARTNER_FLOW_NO_MEMBERS_WARNING], problems: [], refusedGroupIds: [] });
  });
});
