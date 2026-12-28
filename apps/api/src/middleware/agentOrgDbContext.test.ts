import { describe, expect, it } from 'vitest';
import { agentOrgDbContext } from './agentOrgDbContext';

// #13612 — the one builder for an agent's org-scoped DB context, shared by
// agentAuthMiddleware's request-long wrap and the self-managed report routes.
describe('agentOrgDbContext', () => {
  it('scopes to the device org with read-only visibility of its own partner', () => {
    expect(agentOrgDbContext({ orgId: 'org-1', partnerId: 'partner-1', isPreAssignment: false })).toEqual({
      scope: 'organization',
      orgId: 'org-1',
      accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [],
      currentPartnerId: 'partner-1',
    });
  });

  it('treats an unset isPreAssignment as an assigned device', () => {
    expect(agentOrgDbContext({ orgId: 'org-1', partnerId: 'partner-1' }).currentPartnerId).toBe('partner-1');
  });

  it('gives a parked device no partner read axis', () => {
    expect(agentOrgDbContext({ orgId: 'org-1', partnerId: 'partner-1', isPreAssignment: true }).currentPartnerId).toBeNull();
  });

  it('never grants partner-axis (write) access, parked or not', () => {
    for (const isPreAssignment of [true, false]) {
      expect(agentOrgDbContext({ orgId: 'org-1', partnerId: 'partner-1', isPreAssignment }).accessiblePartnerIds).toEqual([]);
    }
  });
});
