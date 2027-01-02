// What the list of AI sessions asks for and opens. Written on the list before it used the shared one.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./aiModels/AiUsageBreakdown', () => ({ default: () => null }));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import AiUsagePage from './AiUsagePage';
import { aiSession, serveSessions, sessionRequests, sessionRow } from './aiUsageSessionsTestKit';

beforeEach(() => {
  window.location.hash = '';
  localStorage.clear();
  useAuthStore.setState({
    user: { id: 'viewer', name: 'Sam Reed', permissions: [{ resource: 'ai_sessions', action: '*' }, { resource: 'users', action: 'read' }] } as never, preferencesUnread: false,
  });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
  vi.mocked(fetchWithAuth).mockReset();
});
afterEach(() => useAuthStore.setState({ user: null } as never));

describe('the AI sessions of an organization', () => {
  it('are asked for newest first, one more than is shown', async () => {
    serveSessions([aiSession(1)]);
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    expect(sessionRequests()).toEqual(['/ai/admin/sessions?limit=51']);
  });

  it('have the columns of before, in their order', async () => {
    serveSessions([aiSession(1)]);
    render(<AiUsagePage />);
    const table = (await sessionRow('Chat 1')).closest('table')!;
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Title', 'User', 'Model', 'Turns', 'Cost', 'Status', 'Flagged', 'Created']);
  });

  it('"Show flagged only" asks the server for those', async () => {
    serveSessions([aiSession(1), aiSession(2, { flaggedAt: '2026-12-21T00:00:00Z' })]);
    render(<AiUsagePage />);
    await sessionRow('Chat 1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show flagged only' }));
    await waitFor(() => expect(sessionRequests().at(-1)).toBe('/ai/admin/sessions?limit=51&flagged=true'));
    await waitFor(() => expect(screen.queryByText('Chat 1')).toBeNull());
  });

  it('a header asks the server for that order', async () => {
    serveSessions([aiSession(1)]);
    render(<AiUsagePage />);
    const table = (await sessionRow('Chat 1')).closest('table')!;
    fireEvent.click(within(table).getByRole('button', { name: /Cost/ }));
    await waitFor(() => expect(sessionRequests().at(-1)).toBe('/ai/admin/sessions?limit=51&sort=cost&order=asc'));
  });

  it("the name opens the viewer's own conversation, and no other", async () => {
    serveSessions([aiSession(1, { userId: 'viewer' }), aiSession(2, { userId: 'someone' })]);
    render(<AiUsagePage />);
    const own = await sessionRow('Chat 1');
    expect(within(await sessionRow('Chat 2')).queryByRole('button')).toBeNull();
    fireEvent.click(within(own).getByRole('button', { name: 'Chat 1' }));
    expect(await screen.findByRole('dialog', { name: 'Chat 1' })).toBeInTheDocument();
  });
});
