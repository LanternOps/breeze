import '@/lib/i18n';
import type { ReactElement } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Lists of settings cards that grow with the partner can be sorted and come in pages. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const claims = vi.hoisted(() => ({ scope: 'partner', orgId: null as string | null, partnerId: 'p-1' as string | null }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims }),
  getJwtClaims: () => claims,
}));
const orgState = vi.hoisted(() => ({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));
vi.mock('./WispPartnerSettingsCard', () => ({ default: () => null }));

import { useAuthStore } from '../../stores/auth';
import { FeeFields } from '../billing/PaymentsSettingsTab';
import AccessReviewPage from './AccessReviewPage';
import AgentCircuitNotice from './aiAgents/AgentCircuitNotice';
import AgentSpendToday from './aiAgents/AgentSpendToday';
import AiAgentGraduationPanel from './AiAgentGraduationPanel';
import AiAgentsPage from './AiAgentsPage';
import AiQualityTable from './aiModels/AiQualityTable';
import AiUsageBreakdown from './aiModels/AiUsageBreakdown';
import ModelsCard from './aiModels/ModelsCard';
import { OFF, offeringRow, snapWith } from './aiModels/offeringFixtures';
import CannedResponsesCard from './CannedResponsesCard';
import DeliverableTemplatesPage from './DeliverableTemplatesPage';
import { PortalAccessRequestsSummary } from './partnerSettings/PartnerCustomerPortalTab';
import { RoleUsersModal } from './RoleManager';
import TicketChecklistTemplatesPage from './TicketChecklistTemplatesPage';
import TicketFormsCard from './TicketFormsCard';

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, '', '/settings/partner');
  answers = [];
  useAuthStore.setState({ user: { id: 'u-1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

/** Sixty rows, the last in the alphabet first. */
const sixty = <T,>(row: (name: string, n: number) => T) => Array.from({ length: 60 }, (_, i) => row(`Row ${String(60 - i).padStart(2, '0')}`, i));
const names = () => screen.getAllByText(/Row \d\d/).map((el) => /Row \d\d/.exec(el.textContent!)![0]);

/** The first fifty in the order of the server, ten more on the next page, and the order that a person chooses. */
async function sortsAndPages(page: ReactElement, testId: string, sortKey: string) {
  render(page);
  await screen.findAllByText(/Row 60/);
  expect(names()).toHaveLength(50);
  fireEvent.click(screen.getByTestId(`${testId}-pager-next`));
  expect(names()).toHaveLength(10);
  const select = screen.queryByTestId(`${testId}-sort`);
  if (select) fireEvent.change(select, { target: { value: `${sortKey}:asc` } });
  else fireEvent.click(screen.getByTestId(`${testId}-sort-${sortKey}`));
  expect(names().slice(0, 2)).toEqual(['Row 01', 'Row 02']);
}

const agent = (name: string, n: number) => ({
  id: `a${n}`, kind: 'patch', name, enabled: true, mode: 'shadow', orgId: 'org-1', partnerId: null, ownerScope: 'organization',
  allOrgs: false, hasPartnerBaseline: true, supportedModes: ['off'], disabledAt: null, triggers: { alertSeverities: [] }, recipients: { userIds: [], roleIds: [] },
});

describe('settings lists that grow', () => {
  it('AI agents', async () => {
    answers = [['/ai/agents', { data: sixty(agent) }]];
    await sortsAndPages(<AiAgentsPage />, 'ai-agents', 'name');
  });

  it('disabled AI agents', async () => {
    answers = [['/ai/agents', { data: sixty((name, n) => ({ ...agent(name, n), enabled: false, disabledAt: '2026-09-01T00:00:00Z' })) }]];
    await sortsAndPages(<AiAgentsPage />, 'ai-agents-disabled', 'name');
  });

  it('a link to a disabled agent shows the page that it is on', async () => {
    window.history.replaceState({}, '', '/settings/ai-agents#agent=a55');
    answers = [['/ai/agents', { data: sixty((name, n) => ({ ...agent(name, n), enabled: false, disabledAt: '2026-09-01T00:00:00Z' })) }]];
    render(<AiAgentsPage />);
    expect(await screen.findByTestId('ai-agent-disabled-row-a55')).toBeTruthy();
  });

  it('the way back to a disabled agent goes to the first one on the page that is shown', async () => {
    answers = [['/ai/agents', { data: sixty((name, n) => ({ ...agent(name, n), enabled: false, disabledAt: '2026-09-01T00:00:00Z' })) }]];
    render(<AiAgentsPage />);
    fireEvent.change(await screen.findByTestId('ai-agents-disabled-sort'), { target: { value: 'name:asc' } });
    fireEvent.click(screen.getByTestId('ai-agents-all-disabled-reenable'));
    await waitFor(() => expect(screen.getByTestId('ai-agent-reenable-a59')).toHaveFocus());
  });

  it('organizations with an open circuit', async () => {
    await sortsAndPages(<AgentCircuitNotice agentId="a" agentName="Patcher" selectedOrgId={null} onUnauthorized={() => {}} onReset={() => {}}
      openCircuits={sixty((orgName, n) => ({ orgId: `o${n}`, orgName, openedAt: null, openedReason: null, consecutiveFailures: 3 }))} />, 'ai-agent-circuits-a', 'organization');
  });

  it('organizations in which an agent spent today', async () => {
    await sortsAndPages(<AgentSpendToday agentId="a" selectedOrgId={null}
      spendToday={sixty((orgName, n) => ({ orgId: `o${n}`, orgName, totalCents: 100, byShare: {} }))} />, 'ai-agent-spend-today-a', 'organization');
  });

  it('the operations that an agent may earn', async () => {
    answers = [['/ai/agents/graduation', { rows: sixty((opKey) => ({
      opKey, state: 'eligible', window: { verified: 5, failed: 0, recurred: 0, firstVerifiedAt: null }, blockedReason: null, demotedAt: null, demoteReason: null,
    })), actOpReliability: [], promoteThreshold: 5, policyDecideEnabled: true }]];
    await sortsAndPages(<AiAgentGraduationPanel orgId="org-1" kind="patch" isPartnerScope />, 'graduation-self', 'opKey');
  });

  it('the operations that an agent ran', async () => {
    answers = [['/ai/agents/graduation', { rows: [], actOpReliability: sixty((opKey) => ({ opKey, executed: 3, verified: 2, failed: 1, recurred: 0 })), promoteThreshold: 5, policyDecideEnabled: true }]];
    await sortsAndPages(<AiAgentGraduationPanel orgId="org-1" kind="patch" isPartnerScope />, 'reliability-self', 'opKey');
  });

  it('the models of a connection', async () => {
    const offerings = sixty((displayName, n) => offeringRow({ id: `${OFF}-${n}`, modelRef: `m-${n}`, displayName } as never));
    await sortsAndPages(<ModelsCard snapshot={snapWith(offerings as never)} onChanged={() => {}} />, 'ai-models-platform', 'name');
  });

  it('canned responses', async () => {
    answers = [['response', { data: sixty((name, n) => ({ id: `c${n}`, name, body: 'Hello', category: null })) }]];
    await sortsAndPages(<CannedResponsesCard />, 'canned-responses', 'name');
  });

  it('ticket forms', async () => {
    answers = [['/ticket-forms', { data: sixty((name, n) => ({ id: `f${n}`, orgId: null, name, fields: [], isActive: true, showInPortal: false })) }]];
    await sortsAndPages(<TicketFormsCard />, 'ticket-forms', 'name');
  });

  it('checklist templates', async () => {
    answers = [['/ticket-checklist-templates', { data: sixty((name, n) => ({ id: `t${n}`, orgId: null, name, description: null, isActive: true, items: [] })) }]];
    await sortsAndPages(<TicketChecklistTemplatesPage />, 'checklist-templates', 'name');
  });

  it('sets of deliverables', async () => {
    answers = [['deliverable-template', { data: sixty((name, n) => ({ id: `s${n}`, orgId: null, partnerId: 'p-1', ownerScope: 'partner', name, description: null, items: [] })) }]];
    await sortsAndPages(<DeliverableTemplatesPage />, 'deliverable-templates', 'name');
  });

  it('organizations with open portal requests', async () => {
    answers = [['/portal-access-requests/summary', { data: { pendingTotal: 60, orgs: sixty((orgName, n) => ({ orgId: `o${n}`, orgName, pending: 1 })) } }]];
    await sortsAndPages(<PortalAccessRequestsSummary />, 'partner-portal-requests', 'organization');
  });

  it('clients without an authorization for the payment fee, also for a person who may only look', async () => {
    const view = {
      autopayEnabled: true, values: { cardFeeBps: null, achFeeAmount: null }, effective: { feeAttested: true },
      inherited: { cardFeeBps: { value: 0, source: 'default' }, achFeeAmount: { value: '0.00', source: 'default' } },
      feeAuthorizationGaps: sixty((orgName, n) => ({ orgId: `o${n}`, orgName, methodType: 'card', authorizedCardFeeBps: null, authorizedAchFeeAmount: null, cardFeeBps: 300, achFeeAmount: '0.00' })),
    };
    await sortsAndPages(<FeeFields view={view as never} setValues={() => {}} disabled scope="partner" />, 'autopay-missing', 'organization');
    expect(screen.getByTestId('autopay-missing-pager-next')).not.toHaveAttribute('aria-disabled');
  });

  it('the people with a role', async () => {
    await sortsAndPages(<RoleUsersModal isOpen role={{ id: 'r', name: 'Technician' } as never} onClose={() => {}}
      users={sixty((name, n) => ({ id: `u${n}`, name, email: `u${n}@example.test`, status: 'active' }))} />, 'role-users', 'name');
  });
});

describe('an access review of many people', () => {
  beforeEach(() => {
    const items = sixty((userName, n) => ({ id: `i${n}`, userId: `u${n}`, userName, userEmail: `${n}@example.test`, roleId: 'r', roleName: 'Admin', decision: 'pending', permissions: [] }));
    const review = { id: 'rev-1', name: 'Q4 Review', status: 'pending', createdAt: '2026-10-01T00:00:00Z' };
    answers = [['/access-reviews/rev-1', { ...review, items }], ['/access-reviews', { data: [review] }], ['/users', { users: [] }]];
  });
  const open = async () => {
    render(<AccessReviewPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Review' }))[0]!);
    return within((await screen.findByText('Row 60')).closest<HTMLElement>('[role="dialog"]')!);
  };

  it('is sorted and has pages', async () => {
    const dialog = await open();
    expect(names()).toHaveLength(50);
    fireEvent.click(dialog.getByTestId('access-review-pager-next'));
    expect(names()).toHaveLength(10);
    fireEvent.click(dialog.getByTestId('access-review-sort-user'));
    expect(names()[0]).toBe('Row 01');
  });

  it('decides only on the people on the page that is shown', async () => {
    const dialog = await open();
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Select all' }));
    expect(dialog.getByText('50 selected')).toBeTruthy();
    fireEvent.click(dialog.getByTestId('access-review-pager-next'));
    expect(dialog.getByText('0 selected')).toBeTruthy();
  });
});

describe('a table of AI usage that the server cut', () => {
  const metrics = {
    conversations: 1, costPerConversationCents: 1, refusalRate: 0, refusedToolBatchRate: 0, refusedToolBatches: 0, failoverRate: 0, failovers: 0, flagRate: 0, autoFlagged: 0,
    leftRate: 0, switchedAway: 0, continued: 0, medianTurnsToResolution: 1, resolvedSessions: 0, agentCompletionRate: null,
  };
  const quality = (count: number) => ({
    from: '2026-09-01', to: '2026-09-30', totals: metrics, sources: {},
    rows: Array.from({ length: count }, (_, i) => ({ ...metrics, key: `m${i}`, label: `Row ${String(count - i).padStart(2, '0')}`, connectionName: null })),
  });
  const table = <AiQualityTable groupBy="model" orgId={null} from="" to="" onRange={() => {}} />;

  it('of quality has an order and pages while it is whole', async () => {
    answers = [['/quality', quality(60)]];
    await sortsAndPages(table, 'ai-quality', 'name');
    expect(screen.queryByTestId('ai-quality-truncated')).toBeNull();
  });

  it('of quality says that it is not whole, and offers no order of a part', async () => {
    answers = [['/quality', quality(200)]];
    render(table);
    expect((await screen.findByTestId('ai-quality-truncated')).textContent).toBe('Only the 200 rows with the highest cost are listed. Choose a shorter range or one organization to see the others.');
    expect(screen.queryByTestId('ai-quality-sort-name')).toBeNull();
  });

  it('of spend says so too', async () => {
    const totals = { invocations: 1, costCents: 1, inputTokens: 1, outputTokens: 1, refusals: 0, fallbacks: 0, failovers: 0 };
    answers = [['/ai/models/usage', { from: '2026-09-01', to: '2026-09-30', totals, rows: Array.from({ length: 201 }, (_, i) => ({ ...totals, key: `m${i}`, label: `M${i}` })) }]];
    render(<AiUsageBreakdown orgId={null} />);
    expect((await screen.findByTestId('ai-usage-breakdown-cut')).textContent).toMatch(/^Only the 200 most expensive rows are listed\./);
  });
});
