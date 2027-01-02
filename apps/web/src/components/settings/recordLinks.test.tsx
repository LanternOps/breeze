import '@/lib/i18n';
import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The name of an organization, a person or a channel on a settings page opens
 * that record for a person who may open it, and is text for everybody else.
 */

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
const orgState = vi.hoisted(() => ({
  currentOrgId: null as string | null, allOrgs: true, error: null, organizationsLoaded: true,
  organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Borealis' }],
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));
const fetchFieldOrgs = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/partnerSettingsInheritance', () => ({ fetchFieldOrgs }));
vi.mock('./WispPartnerSettingsCard', () => ({ default: () => null }));

import { useAuthStore } from '../../stores/auth';
import { BillingProfileUsage } from '../billing/billingProfileUsage';
import AiAgentGraduationPanel from './AiAgentGraduationPanel';
import AiAgentsPage from './AiAgentsPage';
import AiUsagePage from './AiUsagePage';
import DeliverableTemplatesPage from './DeliverableTemplatesPage';
import GmailMailboxCard from './GmailMailboxCard';
import InheritanceDrilldown from './partnerSettings/InheritanceDrilldown';
import { PortalAccessRequestsSummary } from './partnerSettings/PartnerCustomerPortalTab';
import TicketChecklistTemplatesPage from './TicketChecklistTemplatesPage';
import TicketFormsCard from './TicketFormsCard';
import TicketRoutingTab from './TicketRoutingTab';
import TicketRoutingTestPanel from './TicketRoutingTestPanel';

const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide: true, permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});
const EVERYTHING = '*:*';
/** May work with every one of these pages, but may not read organizations. */
const NO_ORGS = ['ai_agents:read', 'tickets:read', 'tickets:write', 'ticket_mailbox:read', 'contracts:read', 'users:read', 'organizations:write'];

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, '', '/settings/partner');
  answers = [];
  claims.scope = 'partner';
  orgState.currentOrgId = null;
  fetchFieldOrgs.mockReset();
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

/** Draws the page for a person who may open the record and for one who may not. */
async function opens(testId: string, name: string, href: string, page: ReactElement, prepare?: () => Promise<void> | void) {
  signIn(EVERYTHING);
  render(page);
  await prepare?.();
  const place = await screen.findByTestId(testId);
  const links = await within(place).findAllByRole('link', { name });
  expect(links[0]!.getAttribute('href')).toBe(href);

  cleanup();
  signIn(...NO_ORGS);
  render(page);
  await prepare?.();
  const text = await screen.findByTestId(testId);
  await waitFor(() => expect(text.textContent).toContain(name));
  expect(within(text).queryByRole('link', { name })).toBeNull();
}
const ACME = '/organizations/org-1';

describe('the organization on a settings page', () => {
  const agent = {
    id: 'a1', kind: 'patch', name: 'Patcher', enabled: true, mode: 'shadow', orgId: 'org-1', partnerId: null, ownerScope: 'organization',
    allOrgs: false, hasPartnerBaseline: true, supportedModes: ['off'], disabledAt: null, triggers: { alertSeverities: [] }, recipients: { userIds: [], roleIds: [] },
    openCircuits: [{ orgId: 'org-1', orgName: 'Acme', openedAt: '2026-09-01T00:00:00Z', openedReason: null }],
    spendToday: [{ orgId: 'org-1', orgName: 'Acme', totalCents: 150, byShare: { verdict: 50 } }],
  };
  beforeEach(() => { answers = [['/ai/agents', { data: [agent, { ...agent, id: 'a2', orgId: 'org-2', enabled: false, disabledAt: '2026-09-01T00:00:00Z' }] }]]; });

  it('owns an AI agent', async () => {
    await opens('ai-agent-org-a1', 'Acme', ACME, <AiAgentsPage />);
    expect(screen.getByTestId('ai-agent-org-a2').textContent).toBe('Borealis');
  });
  it('has an open circuit, in a sentence that stays whole', async () => {
    await opens('ai-agent-circuit-open-a1-org-1', 'Acme', ACME, <AiAgentsPage />);
    expect(screen.getByTestId('ai-agent-circuit-open-a1-org-1').textContent).toMatch(/Paused in Acme since .+\./);
  });
  it('spent part of an agent’s budget', async () => {
    await opens('ai-agent-spend-today-a1-org-1', 'Acme', ACME, <AiAgentsPage />);
    expect(screen.getByTestId('ai-agent-spend-today-a1-org-1').textContent).toContain('Spent today in Acme: $1.50');
  });
  it('heads the evidence of an agent', async () => {
    answers = [['/ai/agents/graduation', { byOrg: [{ orgId: 'org-1', orgName: 'Acme', rows: [], actOpReliability: [] }], promoteThreshold: 5, policyDecideEnabled: true }]];
    await opens('ai-agent-graduation-org-org-1', 'Acme', ACME, <AiAgentGraduationPanel orgId={null} kind="patch" isPartnerScope />);
  });
  it('has AI usage', async () => {
    orgState.currentOrgId = 'org-1';
    const spend = { inputTokens: 1, outputTokens: 1, totalCostCents: 1, messageCount: 1 };
    answers = [['/ai/usage', { daily: spend, monthly: spend, budget: null }]];
    await opens('ai-usage-organization', 'Acme', ACME, <AiUsagePage />);
  });
  it('has open requests for the customer portal', async () => {
    answers = [['/portal-access-requests/summary', { data: { pendingTotal: 2, orgs: [{ orgId: 'org-1', orgName: 'Acme', pending: 2 }] } }]];
    await opens('partner-portal-requests-org-org-1', 'Acme', ACME, <PortalAccessRequestsSummary />);
  });
  it('has routing rules of its own', async () => {
    answers = [['/ticket-routing-rules', { data: [{ id: 'r1', orgId: 'org-1', partnerId: null, name: 'Mail', enabled: true, position: 0, matchSources: ['email'] }] }]];
    await opens('routing-group-org-1', 'Acme', ACME, <TicketRoutingTab />);
  });
  it('holds the credential of a Gmail mailbox', async () => {
    answers = [['/tickets/mailbox/connections', { connections: [{ id: 'g1', provider: 'gmail', orgId: 'org-1', orgName: 'Acme', mailboxAddress: 'help@client.example', displayName: null, status: 'connected', lastPolledAt: null, lastMessageAt: null }] }]];
    await opens('gmail-credential-org', 'Acme', ACME, <GmailMailboxCard />);
  });
  it('uses a billing profile', async () => {
    const page = <div data-testid="usage"><BillingProfileUsage state={{ usage: { organizations: [{ id: 'org-1', name: 'Acme' }], total: 1 }, failed: false, load: async () => {} }} label="Used" failedText="" lead={() => 'Used by'} errorTestId="e" /></div>;
    await opens('usage', 'Acme', ACME, page);
  });
  it('owns a ticket form', async () => {
    answers = [['/ticket-forms', { data: [{ id: 'f1', orgId: 'org-1', name: 'New starter', fields: [], isActive: true, showInPortal: false }] }]];
    await opens('ticket-form-org-f1', 'Acme', ACME, <TicketFormsCard />);
  });
  it('owns a checklist template', async () => {
    answers = [['/ticket-checklist-templates', { data: [{ id: 't1', orgId: 'org-1', name: 'Onboarding', description: null, isActive: true, items: [] }] }]];
    await opens('checklist-template-org-t1', 'Acme', ACME, <TicketChecklistTemplatesPage />);
  });
  it('owns a set of deliverables', async () => {
    answers = [['deliverable-template', { data: [{ id: 's1', orgId: 'org-1', partnerId: null, ownerScope: 'organization', name: 'Best plan', description: null, items: [] }] }]];
    await opens('deliverable-template-org-s1', 'Acme', ACME, <DeliverableTemplatesPage />);
  });
  it('is text for a person of that organization', async () => {
    claims.scope = 'organization';
    signIn(EVERYTHING);
    render(<AiAgentsPage />);
    const owner = await screen.findByTestId('ai-agent-org-a1');
    expect(within(owner).queryByRole('link')).toBeNull();
  });
});

describe('other records', () => {
  it('a notification channel opens where channels are set up, in the organization that is selected', async () => {
    signIn(EVERYTHING);
    orgState.currentOrgId = 'org-1';
    const channel = (id: string, name: string) => [{ channelId: id, name, ownValue: { set: false } }];
    fetchFieldOrgs.mockResolvedValue({
      field: 'notifications.pushoverDefaultSound', nextCursor: null,
      rows: [
        { orgId: 'org-1', orgName: 'Acme', ownValue: { set: false }, inEffect: true, channels: channel('c-1', 'On-call') },
        { orgId: 'org-2', orgName: 'Borealis', ownValue: { set: false }, inEffect: true, channels: channel('c-2', 'Night shift') },
      ],
    });
    render(<InheritanceDrilldown fieldId="notifications.pushoverDefaultSound" bucket="ownValue" search="" onSearchChange={() => {}} revision={0} />);
    expect((await screen.findByRole('link', { name: 'On-call' })).getAttribute('href')).toBe('/alerts/delivery#channel=c-1');
    // That page would show the channels of Acme.
    expect(screen.getByText('Night shift')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Night shift' })).toBeNull();

    cleanup();
    signIn('organizations:read');
    render(<InheritanceDrilldown fieldId="notifications.pushoverDefaultSound" bucket="ownValue" search="" onSearchChange={() => {}} revision={0} />);
    expect(await screen.findByText('On-call')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'On-call' })).toBeNull();
  });

  it('the technician that a routing rule would assign opens in Users, for a person who may read users', async () => {
    const panel = (
      <TicketRoutingTestPanel orgs={[{ id: 'org-1', name: 'Acme' }] as never} defaultOrgId="org-1"
        lookups={{ users: [{ id: 'u-7', name: 'Robin Vale', email: 'robin@msp.example' }], categories: [], categoryState: () => ({ kind: 'gone' }), statuses: [], loadFailed: false } as never} />
    );
    answers = [['/ticket-routing-rules/test', { data: { ruleId: 'r1', ruleName: 'Mail', applied: { assigneeId: 'u-7' }, skipped: [] } }]];
    const run = async () => {
      render(panel);
      fireEvent.change(screen.getByTestId('routing-test-subject'), { target: { value: 'Printer' } });
      fireEvent.click(screen.getByTestId('routing-test-run'));
      return screen.findByTestId('routing-test-applied');
    };
    signIn(EVERYTHING);
    expect(within(await run()).getByRole('link', { name: 'Robin Vale' }).getAttribute('href')).toBe('/settings/users#u-7');
    cleanup();
    signIn('tickets:read', 'tickets:write');
    const applied = await run();
    expect(applied.textContent).toContain('Robin Vale');
    expect(within(applied).queryByRole('link')).toBeNull();
  });
});
