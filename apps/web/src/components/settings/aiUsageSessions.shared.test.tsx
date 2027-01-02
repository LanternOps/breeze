// The list of AI sessions as a shared list: numbered pages of the server, its state in the address.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import AiUsagePage from './AiUsagePage';
import { aiSession, listsSession, serveSessions, sessionRequests, sessionRow } from './aiUsageSessionsTestKit';

const many = (n: number) => Array.from({ length: n }, (_, i) => aiSession(i + 1));
const failing = async () => new Response(JSON.stringify({ error: 'x' }), { status: 500 });

beforeEach(() => {
  window.location.hash = '';
  localStorage.clear();
  useAuthStore.setState({ user: { id: 'viewer', name: 'Sam Reed', permissions: [{ resource: 'ai_sessions', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }] } as never);
  vi.mocked(fetchWithAuth).mockReset();
});
afterEach(() => useAuthStore.setState({ user: null } as never));

describe('the AI sessions as a shared list', () => {
  it('shows 50 of them, the older ones on page 2, and how many there are once the end is known', async () => {
    serveSessions(many(70));
    render(<AiUsagePage />);
    await sessionRow('Chat 50');
    expect(listsSession('Chat 51')).toBe(false);
    fireEvent.click(screen.getByTestId('ai-usage-sessions-pager-next'));
    await sessionRow('Chat 70');
    expect(listsSession('Chat 1')).toBe(false);
    expect(sessionRequests().at(-1)).toBe('/ai/admin/sessions?limit=51&offset=50');
    expect(screen.getByTestId('ai-usage-sessions-pager-range')).toHaveTextContent(/51.70.*70/);
    expect(screen.getByTestId('ai-usage-sessions-pager-next')).toHaveAttribute('aria-disabled', 'true');
    expect(window.location.hash).toContain('sessions.page=2');
  });

  it('a link opens the page, the order and the flagged ones it names', async () => {
    window.location.hash = '#usage-by-user&sessions.page=2&sessions.sort=cost.desc&sessions.class=flagged';
    serveSessions(many(70).map((row) => ({ ...row, flaggedAt: '2026-12-21T00:00:00Z' })));
    render(<AiUsagePage />);
    await sessionRow('Chat 70');
    expect(sessionRequests()).toEqual(['/ai/admin/sessions?limit=51&offset=50&flagged=true&sort=cost&order=desc']);
    expect(screen.getByRole('checkbox', { name: 'Show flagged only' })).toBeChecked();
    expect(screen.getByTestId('ai-usage-groupby-user')).toHaveAttribute('aria-selected', 'true');
  });

  it('another grouping of the figures above leaves the page of the sessions', async () => {
    window.location.hash = '#sessions.page=2';
    serveSessions(many(70));
    render(<AiUsagePage />);
    await sessionRow('Chat 70');
    fireEvent.click(screen.getByTestId('ai-usage-groupby-surface'));
    expect(window.location.hash).toMatch(/^#usage-by-surface&.*sessions\.page=2/);
    expect(listsSession('Chat 70')).toBe(true);
    expect(sessionRequests()).toHaveLength(1);
  });

  it('offers no page that the server would refuse', async () => {
    serveSessions(many(1));
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    expect(within(screen.getByTestId('ai-usage-sessions-pager-size')).getAllByRole('option').map((option) => option.textContent)).toEqual(['10', '25', '50']);
  });

  it('the person has no order: the server does not know the name', async () => {
    serveSessions(many(1));
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    for (const key of ['title', 'model', 'turns', 'cost', 'status', 'flaggedAt', 'createdAt']) expect(screen.getByTestId(`ai-usage-sessions-table-sort-${key}`)).toBeInTheDocument();
    expect(screen.queryByTestId('ai-usage-sessions-table-sort-user')).toBeNull();
  });

  it('after a switch of the organization nothing of the former one is left, also not its late answer', async () => {
    window.location.hash = '#sessions.page=2';
    serveSessions(many(70));
    render(<AiUsagePage />);
    await sessionRow('Chat 70');
    let late!: (answer: Response) => void;
    serveSessions([aiSession(1, { title: 'Of Fabrikam' })], (query) => (query.has('sort') ? new Promise((resolve) => { late = resolve; }) : undefined));
    fireEvent.click(screen.getByTestId('ai-usage-sessions-table-sort-cost'));
    await waitFor(() => expect(late).toBeDefined());
    serveSessions([aiSession(1, { title: 'Of Fabrikam' })]);
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    expect(listsSession('Chat 70')).toBe(false);
    await sessionRow('Of Fabrikam');
    await act(async () => late(new Response(JSON.stringify({ data: [aiSession(9, { title: 'Of Contoso' })] }))));
    expect(listsSession('Of Contoso')).toBe(false);
    expect(sessionRequests().at(-1)).not.toContain('offset');
  });

  it('a page that could not be read says so, and Retry reads that page', async () => {
    let broken = true;
    serveSessions(many(70), (query) => (broken && query.has('offset') ? failing() : undefined));
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    fireEvent.click(screen.getByTestId('ai-usage-sessions-pager-next'));
    expect(await screen.findByText('The list could not be loaded')).toBeInTheDocument();
    broken = false;
    fireEvent.click(screen.getByTestId('ai-usage-sessions-state-retry'));
    await sessionRow('Chat 70');
  });

  it('a page behind the last one never says that there are no sessions', async () => {
    window.location.hash = '#usage-by-user&sessions.page=9';
    // jsdom tells of the new address later, a page that loads does not: that event is over before the list is there.
    await new Promise((resolve) => setTimeout(resolve, 20));
    serveSessions(many(3));
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    expect(screen.queryByText('No AI sessions yet')).toBeNull();
    await waitFor(() => expect(window.location.hash).not.toContain('sessions.page=9'));
  });

  it('no flagged ones, and none at all, are two texts', async () => {
    serveSessions([aiSession(1)]);
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show flagged only' }));
    expect(await screen.findByText('No flagged AI sessions')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show flagged only' }));
    await sessionRow('Chat 1');
  });
});
