import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

import { db } from '../db';
import { readPartnerGroupMembers } from './partnerGroupTargets';

/** One membership query per call: `select().from().innerJoin().innerJoin().where()`. */
function queueMemberRows(...chunks: unknown[][]) {
  for (const rows of chunks) {
    const where = vi.fn().mockResolvedValue(rows);
    const secondJoin = vi.fn().mockReturnValue({ where });
    const firstJoin = vi.fn().mockReturnValue({ innerJoin: secondJoin });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ innerJoin: firstJoin }),
    } as never);
  }
}

const P1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const G1 = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.mocked(db.select).mockReset();
});

describe('readPartnerGroupMembers', () => {
  it('collects a membership chunk of 200,000 rows (100 groups sharing 2,000 devices) without spreading it into one call', async () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => ({ groupId: G1, deviceId: `device-${i}`, orgId: 'org-a' }));
    queueMemberRows(rows);

    const members = await readPartnerGroupMembers({ partnerId: P1, groupIds: [G1], ownerOrgIds: ['org-a'] });

    expect(members).toHaveLength(200_000);
    expect(members[0]).toEqual({ groupId: G1, deviceId: 'device-0', orgId: 'org-a' });
    expect(members[199_999]).toEqual({ groupId: G1, deviceId: 'device-199999', orgId: 'org-a' });
  });

  it('reads owner organizations in chunks of 1,000 and keeps every chunk\'s rows in order', async () => {
    const ownerOrgIds = Array.from({ length: 1_500 }, (_, i) => `org-${i}`);
    queueMemberRows(
      [{ groupId: G1, deviceId: 'd1', orgId: 'org-0' }],
      [{ groupId: G1, deviceId: 'd2', orgId: 'org-1200' }],
    );

    const members = await readPartnerGroupMembers({ partnerId: P1, groupIds: [G1], ownerOrgIds });

    expect(db.select).toHaveBeenCalledTimes(2);
    expect(members.map((member) => member.deviceId)).toEqual(['d1', 'd2']);
  });
});
