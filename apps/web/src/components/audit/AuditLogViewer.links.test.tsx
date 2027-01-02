import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./AuditFilters', () => ({
  default: ({ onApply }: { onApply: (f: unknown) => void }) => (
    <button type="button" onClick={() => onApply({ actions: [], resources: [], search: 'abc' })}>search</button>
  ),
}));
let scope = 'partner';
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope, orgId: null, partnerId: null }) }));
const allowed = new Set<string>();
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => allowed.has(`${r}:${a}`) }),
}));

const USER = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const entry = (over: Record<string, unknown> = {}) => ({
  id: 'log-1',
  timestamp: '2026-09-05T10:00:00.000Z',
  user: { id: USER, name: 'Dana Reed', email: 'dana@acme.test', role: 'user' },
  action: 'device.update',
  resource: { type: 'device', id: DEVICE, name: 'edge-01' },
  result: 'success',
  details: {},
  ...over,
});

/** The ids of the people on Settings, Users, as `GET /users` gives them; null: it cannot be read. */
let listedUsers: string[] | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const users = () => (listedUsers ? json({ data: listedUsers.map((id) => ({ id })) }) : json({ error: 'no' }, 500));

async function renderSearch(row: unknown) {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    url === '/users' ? users() : json({ data: [row], pagination: { total: 1, totalPages: 1 } }));
  render(<AuditLogViewer orgId="org-record-1" />);
  await tableScreen.findByText('Dana Reed');
  // The list of users is read after the entries.
  await act(async () => {});
}
const details = async () => {
  fireEvent.click(tableScreen.getByRole('button', { name: 'View details' }));
  return within(await screen.findByRole('dialog'));
};

beforeEach(() => {
  scope = 'partner';
  listedUsers = [USER];
  allowed.clear();
  for (const grant of ['users:read', 'devices:read']) allowed.add(grant);
});

describe('AuditLogViewer — links', () => {
  it('links the same names in the list and after a search', async () => {
    // Both answers as the server gives them: the list has text for the details, and the type a second time.
    const listed = { ...entry(), resourceType: 'device', details: '{}', changes: { before: {}, after: {} } };
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => url === '/users' ? users() : new Response(JSON.stringify(String(url).startsWith('/audit-logs/search')
      ? { data: [entry()], pagination: { total: 1 } }
      : { entries: [listed], pagination: { total: 1 } }), { status: 200 }));
    const links = () => tableScreen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]);
    const expected = [['Dana Reed', `/settings/users#${USER}`], ['edge-01', `/devices/${DEVICE}`]];

    render(<AuditLogViewer orgId="org-record-1" />);
    await tableScreen.findByRole('link', { name: 'Dana Reed' });
    expect(links()).toEqual(expected);
    // On paper the time would wrap to three lines.
    expect(tableScreen.getByText(/2026, /).closest('[data-print="one-line"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    fireEvent.click(screen.getByRole('button', { name: 'search' }));
    await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toContainEqual(expect.stringMatching(/^\/audit-logs\/search\?/)));
    await waitFor(() => expect(screen.getByTestId('audit-list')).toHaveAttribute('aria-busy', 'false'));
    expect(links()).toEqual(expected);
  });

  it('a bulk entry of the list that is about several tickets stays text', async () => {
    allowed.add('tickets:read');
    await renderSearch({
      ...ticketEntry('ticket.bulk_status', {}), resourceType: 'ticket', details: JSON.stringify({ ticketIds: [DEVICE, USER] }),
    });
    expect(screen.queryByRole('link', { name: 'the entry' })).toBeNull();
  });

  it('links the actor and the resource when the entry carries their ids', async () => {
    await renderSearch(entry());
    expect(tableScreen.getByRole('link', { name: 'Dana Reed' })).toHaveAttribute('href', `/settings/users#${USER}`);
    expect(tableScreen.getByRole('link', { name: 'edge-01' })).toHaveAttribute('href', `/devices/${DEVICE}`);
  });

  it('shows text to a person who may open neither', async () => {
    allowed.clear();
    await renderSearch(entry());
    expect(tableScreen.getByText('edge-01')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('links an organization for a partner, and not for a person of one organization, who has no such page', async () => {
    allowed.add('organizations:read');
    const org = entry({ action: 'organization.update', resource: { type: 'organization', id: DEVICE, name: 'Acme Dental' } });
    await renderSearch(org);
    expect(tableScreen.getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', expect.stringContaining(`/organizations/${DEVICE}`));
    cleanup();
    scope = 'organization';
    await renderSearch(org);
    expect(screen.queryByRole('link', { name: 'Acme Dental' })).toBeNull();
  });

  const ticketEntry = (action: string, details: object) =>
    entry({ action, details, resource: { type: 'ticket', id: DEVICE, name: 'the entry' } });

  it('links a ticket entry that is about one ticket', async () => {
    allowed.add('tickets:read');
    await renderSearch(ticketEntry('ticket.status_change', {}));
    expect(tableScreen.getByRole('link', { name: 'the entry' })).toHaveAttribute('href', expect.stringContaining(DEVICE));
    cleanup();
    await renderSearch(ticketEntry('ticket.bulk_status', { ticketIds: [DEVICE], updated: 1 }));
    expect(tableScreen.getByRole('link', { name: 'the entry' })).toBeInTheDocument();
  });

  it.each([
    ['names several tickets', { ticketIds: [DEVICE, USER], updated: 2 }],
    ['does not say which tickets', {}],
  ])('does not link a bulk entry that %s', async (_what, details) => {
    allowed.add('tickets:read');
    await renderSearch(ticketEntry('ticket.bulk_status', details));
    expect(tableScreen.getByText('the entry')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'the entry' })).toBeNull();
  });

  it("links a policy entry only when its id is a policy's", async () => {
    const policy = (action: string) => entry({ action, resource: { type: 'configuration_policy', id: DEVICE, name: 'the entry' } });
    await renderSearch(policy('config_policy.assign'));
    expect(tableScreen.getByRole('link', { name: 'the entry' })).toHaveAttribute('href', `/configuration-policies/${DEVICE}`);
    cleanup();
    // This one carries the organization's id when no policy was written.
    await renderSearch(policy('network_check.convert_to_monitor'));
    expect(screen.queryByRole('link', { name: 'the entry' })).toBeNull();
  });

  it.each([
    ['an actor that is not a user', { user: { id: DEVICE, name: 'Dana Reed', email: '', role: 'agent' } }, 'Dana Reed'],
    ['a resource without a page', { resource: { type: 'device_command', id: DEVICE, name: 'edge-01' } }, 'edge-01'],
    ['a resource that was deleted', { action: 'device.delete' }, 'edge-01'],
    ['an answer without ids', { resource: 'edge-01', resourceType: 'device', user: { name: 'Dana Reed', email: '', role: 'user' } }, 'edge-01'],
  ])('does not link %s', async (_what, over, name) => {
    await renderSearch(entry(over));
    await waitFor(() => expect(tableScreen.getByText(name)).toBeInTheDocument());
    expect(screen.queryByRole('link', { name })).toBeNull();
  });
});

describe('AuditLogViewer — a person who is not on Settings, Users', () => {
  it.each([
    ['belongs to another organization or was removed', () => { listedUsers = [DEVICE]; }],
    ['cannot be looked up', () => { listedUsers = null; }],
  ])('who %s is text, in the list and in the details', async (_why, arrange) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    arrange();
    await renderSearch(entry());
    expect(vi.mocked(fetchWithAuth)).toHaveBeenCalledWith('/users');
    expect(tableScreen.getByText('Dana Reed')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dana Reed' })).toBeNull();
    const dialog = await details();
    expect(dialog.getByText('Dana Reed')).toBeInTheDocument();
    expect(dialog.queryByRole('link', { name: 'Dana Reed' })).toBeNull();
  });
});

describe('the details of an entry — links', () => {
  it('open the same pages as the list', async () => {
    await renderSearch(entry());
    const dialog = await details();
    expect(dialog.getByRole('link', { name: 'Dana Reed' })).toHaveAttribute('href', `/settings/users#${USER}`);
    expect(dialog.getByRole('link', { name: 'edge-01' })).toHaveAttribute('href', `/devices/${DEVICE}`);
  });

  it.each([
    ['was deleted', { action: 'device.delete' }],
    ['has no page', { resource: { type: 'device_command', id: DEVICE, name: 'edge-01' } }],
  ])('leave the name of an object that %s as text', async (_what, over) => {
    await renderSearch(entry(over));
    const dialog = await details();
    expect(dialog.getByTestId('audit-detail-resource')).toHaveTextContent('Resource: edge-01');
    expect(dialog.queryByRole('link', { name: 'edge-01' })).toBeNull();
  });

  it('leave an object that the person may not open, and an agent, as text', async () => {
    allowed.delete('devices:read');
    await renderSearch(entry({ user: { id: USER, name: 'Dana Reed', email: '', role: 'agent' } }));
    expect((await details()).queryByRole('link')).toBeNull();
  });
});
