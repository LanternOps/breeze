/**
 * How a partner-wide automation's partner-group target calls the gate. The
 * real-Postgres half is
 * `__tests__/integration/automationPartnerGroupTarget.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, resolveMock, auditMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  resolveMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock('../db', () => ({ db: { select: selectMock } }));
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  resolveExecutionSafeGroupIds: resolveMock,
  auditRefusedExecutionGroups: auditMock,
}));

import { createExecutionTargetScan } from './executionTargetGating';
import { resolvePartnerAutomationGroupTargets } from './automationRuntimePartnerGroups';

const P1 = 'partner-1';
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';

/** The owner-check read, then one membership read per owner org (`innerJoin` twice, then `where`). */
function queueReads(groups: unknown[], ...membersPerOrg: unknown[][]) {
  selectMock.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(groups) }) });
  for (const members of membersPerOrg) {
    const where = vi.fn().mockResolvedValue(members);
    const second = { where };
    const first = { innerJoin: vi.fn().mockReturnValue(second) };
    selectMock.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue(first) }) });
  }
}

beforeEach(() => {
  selectMock.mockReset();
  resolveMock.mockReset();
  auditMock.mockReset();
});

describe('resolvePartnerAutomationGroupTargets', () => {
  it('judges every group once, with the resolution\'s scan and no root organization, and audits each owner org', async () => {
    const scan = createExecutionTargetScan();
    const refused = { id: G2, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G2 };
    queueReads(
      [{ id: G1, orgId: null, partnerId: P1 }, { id: G2, orgId: null, partnerId: P1 }],
      [{ deviceId: 'a1' }],
      [{ deviceId: 'b1' }],
    );
    resolveMock.mockResolvedValueOnce({ allowedGroupIds: [G1], refusedGroups: [refused] });

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [G1, G2, G1], loadOwnerOrgIds: async () => ['org-a', 'org-b'], scan,
    });

    expect(resolveMock).toHaveBeenCalledTimes(1);
    const [ids, options] = resolveMock.mock.calls[0]!;
    expect(ids).toEqual([G1, G2]);
    expect(options).toEqual({ members: { scope: 'group', scan } });
    expect(options.members.scan).toBe(scan);
    expect(auditMock.mock.calls.map((call) => call[0])).toEqual(['org-a', 'org-b']);
    expect(auditMock).toHaveBeenCalledWith('org-a', 'device_group.execution_target_refused_agent_reported_fields', [refused]);
    expect(r.deviceIds.sort()).toEqual(['a1', 'b1']);
    expect(r.problems).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining(`Device group ${G2} was excluded`)]);
  });

  it('refuses another owner\'s group before reading the owner orgs, the gate or any membership', async () => {
    const loadOwnerOrgIds = vi.fn(async () => ['org-a']);
    queueReads([{ id: G1, orgId: null, partnerId: P1 }, { id: G2, orgId: null, partnerId: 'partner-2' }]);

    const r = await resolvePartnerAutomationGroupTargets({ partnerId: P1, groupIds: [G1, G2], loadOwnerOrgIds });

    expect(r).toEqual({ deviceIds: [], warnings: [], problems: [expect.stringContaining(G2)] });
    expect(r.problems[0]).not.toContain(G1);
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(loadOwnerOrgIds).not.toHaveBeenCalled();
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('a one-device resolution reports "not a member", never "no members"', async () => {
    queueReads([{ id: G1, orgId: null, partnerId: P1 }], []);
    resolveMock.mockResolvedValueOnce({ allowedGroupIds: [G1], refusedGroups: [] });

    const r = await resolvePartnerAutomationGroupTargets({
      partnerId: P1, groupIds: [G1], loadOwnerOrgIds: async () => ['org-a'], onlyDeviceId: 'a2',
    });

    expect(r).toEqual({ deviceIds: [], warnings: [], problems: [] });
  });
});
