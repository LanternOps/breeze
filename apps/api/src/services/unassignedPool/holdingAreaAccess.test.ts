import { describe, expect, it, vi } from 'vitest';

const { rows } = vi.hoisted(() => ({ rows: { partner: [] as Array<{ enabled: boolean }>, ledger: [] as Array<{ deployKeyId: string | null }> } }));
const chain = (result: () => unknown[]) => {
  const q: any = {
    from: () => q, where: () => q, orderBy: () => q,
    limit: async () => result(),
  };
  return q;
};
vi.mock('../../db', () => ({
  db: { select: vi.fn(() => chain(() => rows.partner)) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

import {
  holdingAreaRole,
  isParkedByDeployKey,
  isSelectedOrgTechnician,
  readHoldingAreaTechnicianAccess,
  technicianReachesOrg,
} from './holdingAreaAccess';

describe('holding-area access (#8318 §9)', () => {
  it('full partner admins and system scope are full admins whatever the switch', () => {
    expect(holdingAreaRole({ scope: 'partner', partnerOrgAccess: 'all' }, false)).toBe('full_admin');
    expect(holdingAreaRole({ scope: 'system', partnerOrgAccess: null }, false)).toBe('full_admin');
  });

  it('a technician limited to selected orgs only while the switch is on', () => {
    expect(holdingAreaRole({ scope: 'partner', partnerOrgAccess: 'selected' }, false)).toBeNull();
    expect(holdingAreaRole({ scope: 'partner', partnerOrgAccess: 'selected' }, true)).toBe('technician');
  });

  it('never org access "none", an org-scope user or an MCP-shaped context (no partnerOrgAccess)', () => {
    expect(holdingAreaRole({ scope: 'partner', partnerOrgAccess: 'none' }, true)).toBeNull();
    expect(holdingAreaRole({ scope: 'organization', partnerOrgAccess: 'selected' }, true)).toBeNull();
    expect(holdingAreaRole({ scope: 'partner', partnerOrgAccess: undefined }, true)).toBeNull();
    expect(isSelectedOrgTechnician({ scope: 'partner', partnerOrgAccess: null })).toBe(false);
  });

  it('reach is the live accessible set only', () => {
    expect(technicianReachesOrg({ accessibleOrgIds: ['o1'] }, 'o1')).toBe(true);
    expect(technicianReachesOrg({ accessibleOrgIds: ['o1'] }, 'o2')).toBe(false);
    // null is system scope's "everything": never a technician's reach.
    expect(technicianReachesOrg({ accessibleOrgIds: null }, 'o1')).toBe(false);
  });

  it('reads the switch in a system context; an unknown partner is off', async () => {
    rows.partner = [];
    expect(await readHoldingAreaTechnicianAccess('p1')).toBe(false);
    rows.partner = [{ enabled: true }];
    expect(await readHoldingAreaTechnicianAccess('p1')).toBe(true);
  });

  it('reads the switch through the caller\'s transaction when given one', async () => {
    const tx = { select: vi.fn(() => chain(() => [{ enabled: true }])) };
    expect(await readHoldingAreaTechnicianAccess('p1', tx as any)).toBe(true);
    expect(tx.select).toHaveBeenCalled();
  });

  it('key-parked from the enrolled ledger row, failing closed without one (§9.3)', async () => {
    const exec = (ledger: Array<{ deployKeyId: string | null }>) => ({ select: vi.fn(() => chain(() => ledger)) }) as any;
    expect(await isParkedByDeployKey(exec([{ deployKeyId: 'k1' }]), 'd1')).toBe(true);
    expect(await isParkedByDeployKey(exec([{ deployKeyId: null }]), 'd1')).toBe(false);
    expect(await isParkedByDeployKey(exec([]), 'd1')).toBe(true);
  });
});
