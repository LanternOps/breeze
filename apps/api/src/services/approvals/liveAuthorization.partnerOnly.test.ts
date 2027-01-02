import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ staff: vi.fn(async () => true), full: vi.fn(async () => true), decides: vi.fn(() => true), perms: vi.fn(async () => ({})) }));
vi.mock('../actionIntents/partnerAxisApprover', () => ({ isPartnerStaffApprover: h.staff, isPartnerAxisApprover: h.full }));
vi.mock('../actionIntents/intentApprovers', () => ({ isAgentIntentDecideAuthorized: vi.fn(async () => true) }));
vi.mock('../permissions', () => ({ canAccessOrg: () => true, userCanDecideApprovals: h.decides }));
vi.mock('./deciderPermissions', () => ({ getDeciderPermissionsForOrg: h.perms }));

import { isIntentRowLiveAuthorized, isIntentRowVisibleToUser, makeOrgDecideAuthorizer, type LiveAuthzIntent } from './liveAuthorization';

const intent = (actionName: string, args: Record<string, unknown>, over: Partial<LiveAuthzIntent> = {}) => ({
  id: 'intent-1', status: 'pending_approval', approvalScope: 'four_eyes', orgId: 'org-1', requestedByUserId: 'asker',
  requestingAgentRunId: null, requestingFlowRunId: null, actionName, arguments: args, ...over,
}) as LiveAuthzIntent;
const agentRule = async () => true;
const sees = (row: LiveAuthzIntent, authorizer = makeOrgDecideAuthorizer('user-1')) => isIntentRowLiveAuthorized(row, 'user-1', authorizer, agentRule);

beforeEach(() => { vi.clearAllMocks(); h.staff.mockResolvedValue(true); h.full.mockResolvedValue(true); h.decides.mockReturnValue(true); });

describe('who is shown a row that only the partner decides', () => {
  it('partner staff who reach every organization it concerns', async () => {
    expect(await sees(intent('manage_invoices', { action: 'void' }))).toBe(true);
    expect(h.staff).toHaveBeenLastCalledWith('user-1', ['org-1']);
    expect(await sees(intent('manage_tickets', { action: 'move_org', targetOrgId: 'org-2' }))).toBe(true);
    expect(h.staff).toHaveBeenLastCalledWith('user-1', ['org-1', 'org-2']);
  });

  it('for an action that reaches every organization, only staff with access to all of them, as decide asks', async () => {
    h.full.mockResolvedValue(false);
    for (const [tool, args] of [
      ['manage_organizations', { action: 'create_org' }], ['manage_accounting_sync', { action: 'push' }], ['manage_accounting_sync', { action: 'push_bulk' }],
      ['manage_ticket_config', { action: 'delete_domain' }], ['manage_security_policies', { action: 'create', ownerScope: 'partner' }], ['delete_tenant', {}],
    ] as const) expect(await sees(intent(tool, args)), tool).toBe(false);
    expect(await sees(intent('manage_invoices', { action: 'void' }))).toBe(true);
    h.full.mockResolvedValue(true);
    expect(await sees(intent('manage_organizations', { action: 'create_org' }))).toBe(true);
    expect(h.full).toHaveBeenLastCalledWith('user-1', 'org-1');
  });

  it('nobody else, in the pending list, in Recent, and when a flow or an agent asked', async () => {
    h.staff.mockResolvedValue(false);
    h.full.mockResolvedValue(false);
    const row = intent('manage_pax8_orders', { action: 'submit' });
    expect(await sees(row)).toBe(false);
    expect(await isIntentRowVisibleToUser({ ...row, status: 'completed' }, 'user-1', makeOrgDecideAuthorizer('user-1'), agentRule)).toBe(false);
    expect(await sees({ ...row, requestingAgentRunId: 'run-1' })).toBe(false);
    expect(await sees(intent('manage_security_policies', { action: 'create', ownerScope: 'partner' }))).toBe(false);
  });

  it('being partner staff does not replace approvals:decide', async () => {
    h.decides.mockReturnValue(false);
    expect(await sees(intent('manage_invoices', { action: 'void' }))).toBe(false);
  });

  it('leaves an organization\'s own rows, and a supervised row, as they were', async () => {
    h.staff.mockResolvedValue(false);
    expect(await sees(intent('restore_snapshot', {}))).toBe(true);
    expect(await sees(intent('manage_notification_channels', { action: 'delete' }))).toBe(true);
    expect(await sees(intent('manage_invoices', { action: 'void' }, { approvalScope: 'supervised', requestedByUserId: 'user-1' }))).toBe(true);
    expect(h.staff).not.toHaveBeenCalled();
  });

  it('reads once per organization set, and never mixes the two answers', async () => {
    h.staff.mockResolvedValue(false);
    const authorizer = makeOrgDecideAuthorizer('user-1');
    for (let i = 0; i < 3; i += 1) {
      expect(await sees(intent('manage_invoices', { action: 'void' }), authorizer)).toBe(false);
      expect(await sees(intent('restore_snapshot', {}), authorizer)).toBe(true);
    }
    expect(h.staff).toHaveBeenCalledTimes(1);
    expect(h.perms).toHaveBeenCalledTimes(2);
  });
});
