import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CROSS_ORG_BATCH_ACTIONS } from '@breeze/shared';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';

const viewer = vi.hoisted(() => ({ scope: 'partner', grants: ['devices', 'tickets', 'organizations'] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({
    user: null,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: viewer.scope }))}.x` },
  }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string) => viewer.grants.includes(resource) }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: false, loaded: true }),
}));

const [tool, action] = CROSS_ORG_BATCH_ACTIONS[0]!;
const card = (n: number, orgN: number) => ({
  id: `a${n}`, intentId: `i${n}`, requestingClientLabel: 'Agent', requestingMachineLabel: null,
  actionLabel: `Install ${n}`, actionToolName: tool, action, actionArguments: { action }, riskTier: 'medium',
  riskSummary: 'summary', customerTenant: null, status: 'pending', createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(), decidedAt: null, decisionReason: null, executionId: null,
  approvalScope: 'supervised', isRecursive: false, origin: 'ai_agent', agentName: 'Agent',
  orgId: `o${orgN}`, orgName: `Customer ${orgN}`, targetDevice: { id: `d${n}`, hostname: `HOST-${n}` },
  ticket: { id: `t${n}`, number: `T-${n}` },
});

const open = async () => {
  render(<ApprovalsInbox />);
  await screen.findByTestId('approval-row-a1');
};
const linksIn = (testId: string) =>
  within(screen.getByTestId(testId)).queryAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')]);

beforeEach(() => {
  viewer.scope = 'partner';
  viewer.grants = ['devices', 'tickets', 'organizations'];
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => ({
    ok: true, status: 200,
    json: async () => (String(url).includes('count') ? { count: 3 } : { approvals: [card(1, 1), card(2, 1), card(3, 2)], nextCursor: null }),
  }) as unknown as Response);
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('The names on a waiting request', () => {
  it('open the organization, the ticket and the device that the decision is about', async () => {
    await open();
    expect(linksIn('approval-row-a3')).toEqual([
      ['Customer 2', '/organizations/o2'],
      ['Ticket T-3', '/tickets/t3'],
      ['HOST-3', '/devices/d3'],
    ]);
    expect(screen.getByTestId('approval-target-device-a3')).toHaveTextContent('Target device: HOST-3');
  });

  it('open them from the header of a group too', async () => {
    await open();
    const group = screen.getByTestId(/^approval-group-o1--[^-]/);
    expect(within(group).getAllByRole('link', { name: 'Customer 1' })[0]).toHaveAttribute('href', '/organizations/o1');
    expect(linksIn(`${group.dataset.testid!.replace('approval-group-', 'approval-group-hostnames-')}`)).toEqual([
      ['HOST-1', '/devices/d1'], ['HOST-2', '/devices/d2'],
    ]);
  });

  it('open them from the review over several organizations', async () => {
    await open();
    fireEvent.click(screen.getByTestId(/^cross-org-batch-review-/));
    expect(linksIn('cross-org-batch-member-a3')).toEqual([['HOST-3', '/devices/d3']]);
    const list = screen.getByTestId(/^cross-org-batch-list-/);
    expect(within(list).getByRole('link', { name: 'Customer 2' })).toHaveAttribute('href', '/organizations/o2');
  });

  it('are text for a person who may open none of them', async () => {
    viewer.grants = [];
    await open();
    fireEvent.click(screen.getByTestId(/^cross-org-batch-review-/));
    for (const row of ['approval-row-a1', 'approval-row-a3', 'cross-org-batch-member-a3']) expect(linksIn(row)).toEqual([]);
    expect(screen.getByTestId('approval-row-a3')).toHaveTextContent(/Customer 2.*Ticket T-3.*HOST-3/);
  });

  it('leave the organization as text for a user of an organization, whose record refuses them', async () => {
    viewer.scope = 'organization';
    await open();
    expect(linksIn('approval-row-a3').map(([name]) => name)).toEqual(['Ticket T-3', 'HOST-3']);
  });

  it('stand before the decision, whose buttons stay', async () => {
    await open();
    const row = within(screen.getByTestId('approval-row-a3'));
    expect(row.getAllByRole('button').map((b) => b.textContent)).toEqual(expect.arrayContaining(['Deny', 'Approve']));
  });
});
