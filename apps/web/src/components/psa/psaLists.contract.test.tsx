/**
 * What the PSA page asks the server for, which action it offers when and to
 * whom, and where its rows lead. Written on the lists before they became the
 * shared one; it holds for both.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import PsaConnectionsPage from './PsaConnectionsPage';
import { isOff, psaRow, psaRowAction, tokensOf } from './psaListTestKit';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const CONNECTIONS = [
  { id: 'c-1', name: 'Service desk', provider: 'connectwise', status: 'active', ownerScope: 'organization' },
  { id: 'c-2', name: 'Tracker', provider: 'jira', status: 'paused', ownerScope: 'organization' },
  { id: 'c-3', name: 'Shared desk', provider: 'autotask', status: 'error', ownerScope: 'partner' },
];
const TICKETS = [
  { id: 'm-1', title: 'Disk full', connectionId: 'c-1', alertId: 'alert-1', createState: 'created', externalTicketNumber: 'CW-1', externalTicketUrl: 'https://psa.example/1', syncedAt: '2026-11-02T10:00:00.000Z', raw: null },
  { id: 'm-2', title: 'Offline', connectionId: 'c-1', alertId: null, createState: 'created', externalTicketNumber: 'CW-2', externalTicketUrl: 'http://psa.example/2', syncedAt: '2026-11-02T10:00:00.000Z', raw: null },
];
const WRITER = ['organizations:read', 'organizations:write', 'sites:write'];

const signIn = (permissions: readonly string[], canManagePartnerWide = true) => useAuthStore.setState({
  tokens: tokensOf('partner'),
  user: {
    id: 'u1', canManagePartnerWide,
    permissions: permissions.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })),
  } as never,
  preferencesUnread: false,
});
/** The requests to the PSA routes, in order. */
const requests = () => fetchMock.mock.calls
  .map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`)
  .filter((line) => line.includes('/psa/'));
const ticketQuery = (line: string) => Object.fromEntries(new URLSearchParams(line.split('?')[1]));

beforeEach(() => {
  window.history.replaceState(null, '', '/integrations/psa');
  window.localStorage.clear();
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true } as never);
  fetchMock.mockReset().mockImplementation(async (url: string) => {
    if (url === '/psa/connections') return json({ data: CONNECTIONS, pagination: { page: 1, limit: 50, total: 3 } });
    if (url.startsWith('/psa/tickets')) return json({ data: TICKETS, pagination: { page: 1, limit: 50, total: 2 }, counts: { created: 2, failed: 1 } });
    if (url.startsWith('/psa/connections/c-')) return json({ data: { ...CONNECTIONS[0], credentials: {}, settings: {} } });
    return json({ data: [] });
  });
});

describe('the requests of the PSA page', () => {
  it('reads the connections once and the first page of the tickets with the count of each state', async () => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    await psaRow('CW-1');
    expect(requests()).toHaveLength(2);
    expect(requests()[0]).toBe('GET /psa/connections');
    const { limit, ...query } = ticketQuery(requests()[1]!);
    expect(query).toEqual({ page: '1', includeCounts: 'true' });
    // The route takes 100 at most.
    expect(Number(limit)).toBeLessThanOrEqual(100);
  });

  it.each([
    ['Service desk', 'Pause', 'c-1', 'paused'],
    ['Tracker', 'Resume', 'c-2', 'active'],
    ['Shared desk', 'Resume', 'c-3', 'active'],
  ])('%s: %s sends the new state for this connection', async (name, action, id, status) => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    fireEvent.click(psaRowAction(await psaRow(name), action)!);
    await waitFor(() => expect(requests()).toContain(`POST /psa/connections/${id}/status`));
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/status'))!;
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ status });
  });

  it('Delete asks with the name first, and then deletes this connection', async () => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    fireEvent.click(psaRowAction(await psaRow('Tracker'), 'Delete')!);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Tracker');
    expect(requests().filter((line) => line.startsWith('DELETE'))).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete connection' }));
    await waitFor(() => expect(requests()).toContain('DELETE /psa/connections/c-2'));
  });

  it('Edit reads the stored values of this connection', async () => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    fireEvent.click(psaRowAction(await psaRow('Service desk'), 'Edit')!);
    await waitFor(() => expect(requests()).toContain('GET /psa/connections/c-1'));
  });

  it('Import companies opens its window and sends nothing yet', async () => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    await psaRow('CW-1');
    const before = requests().length;
    fireEvent.click(psaRowAction(await psaRow('Service desk'), 'Import companies')!);
    expect(await screen.findByTestId('psa-company-import-modal')).toBeInTheDocument();
    expect(requests()).toHaveLength(before);
  });
});

describe('the actions of a connection', () => {
  it.each([
    ['Service desk', ['Import companies', 'Edit', 'Pause', 'Delete'], ['Resume']],
    // Jira has no companies to import.
    ['Tracker', ['Edit', 'Resume', 'Delete'], ['Import companies', 'Pause']],
    ['Shared desk', ['Import companies', 'Edit', 'Resume', 'Delete'], ['Pause']],
  ])('%s offers %j and not %j', async (name, offered, absent) => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    const row = await psaRow(name);
    for (const action of offered) expect(isOff(psaRowAction(row, action)), action).toBe(false);
    for (const action of offered) expect(psaRowAction(row, action), action).not.toBeNull();
    for (const action of absent) expect(psaRowAction(row, action), action).toBeNull();
  });

  it('of all organizations stay visible but off, with the reason, for a person who cannot change those', async () => {
    signIn(WRITER, false);
    render(<PsaConnectionsPage />);
    const row = await psaRow('Shared desk');
    for (const action of ['Edit', 'Resume', 'Delete']) {
      const control = psaRowAction(row, action);
      expect(isOff(control), action).toBe(true);
      expect(`${control!.title} ${control!.textContent}`).toContain('requires full partner organization access to modify');
    }
    expect(isOff(psaRowAction(await psaRow('Service desk'), 'Delete'))).toBe(false);
  });

  it('are not there without the permission to write', async () => {
    signIn(['organizations:read']);
    render(<PsaConnectionsPage />);
    const row = await psaRow('Service desk');
    for (const action of ['Import companies', 'Edit', 'Pause', 'Delete']) expect(psaRowAction(row, action), action).toBeNull();
  });
});

describe('the links of a ticket', () => {
  it('open the ticket of the outside system in a new tab, and only as https', async () => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    const link = within(await psaRow('CW-1')).getByRole('link', { name: /^CW-1/ });
    expect(link).toHaveAttribute('href', 'https://psa.example/1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(await psaRow('CW-2')).queryByRole('link')).toBeNull();
  });

  it('open the alert the ticket was made for', async () => {
    signIn(WRITER);
    render(<PsaConnectionsPage />);
    expect(within(await psaRow('CW-1')).getByRole('link', { name: 'View alert' })).toHaveAttribute('href', '/alerts/alert-1');
    expect(within(await psaRow('CW-2')).getByText('Unlinked')).toBeInTheDocument();
  });
});
