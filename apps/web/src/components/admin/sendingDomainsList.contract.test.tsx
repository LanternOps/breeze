/**
 * What the page of the sending domains sends for each action, which action it
 * offers when and to whom, and what it asks. Written on the list before it
 * became the shared one; it holds for both.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PALETTE_VIEWS } from '@/lib/palettePages';
import { useAuthStore } from '@/stores/auth';
import SendingDomainsAdmin from './SendingDomainsAdmin';
import { adminRow, adminRowAction, columnNames, isOff } from './adminListTestKit';
import { answer, sendingDomain, writesOf } from './adminPagesTestServer';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const rows = [
  sendingDomain({ id: 'd1', domain: 'mail.acme.test' }),
  sendingDomain({ id: 'd2', domain: 'mail.beta.test', partnerName: 'Beta IT', status: 'suspended', statusReason: 'abuse_auto' }),
];
const offered = (control: HTMLElement | null) => control !== null && !isOff(control);

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/sending-domains');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchMock.mockReset().mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'POST'
    ? answer({ success: true, status: 'suspended', statusReason: 'platform_suspended' })
    : answer({ data: rows, total: 2, limit: 50, offset: 0 })));
});

describe('the page of the sending domains', () => {
  it('reads the domains once, and nothing else', async () => {
    render(<SendingDomainsAdmin />);
    await adminRow('mail.acme.test');
    expect(fetchMock.mock.calls.map(([url]) => String(url).split('?')[0])).toEqual(['/admin/sending-domains']);
  });

  it('shows six facts of a domain in this order', async () => {
    render(<SendingDomainsAdmin />);
    expect(await adminRow('mail.beta.test')).toHaveTextContent(/Beta IT.*mail\.beta\.test.*suspended \(automatically, after a deliverability problem\).*1,000.*9\.00%.*4/);
    expect(columnNames()).toEqual(['Partner', 'Domain', 'Status', '7-day messages', 'Bounce rate', 'Complaints']);
  });

  it('keeps a domain whole where there is room, and does not break it at any letter', async () => {
    render(<SendingDomainsAdmin />);
    const domain = within(await adminRow('mail.acme.test')).getByText('mail.acme.test');
    expect(domain).toHaveClass('break-words', 'min-w-48');
    expect(domain).not.toHaveClass('break-all');
  });

  it('offers Suspend or Unsuspend by the state, and always Force release', async () => {
    render(<SendingDomainsAdmin />);
    const running = await adminRow('mail.acme.test');
    expect(['Suspend', 'Unsuspend', 'Force release'].map((name) => offered(adminRowAction(running, name)))).toEqual([true, false, true]);
    const suspended = await adminRow('mail.beta.test');
    expect(['Suspend', 'Unsuspend', 'Force release'].map((name) => offered(adminRowAction(suspended, name)))).toEqual([false, true, true]);
  });

  it.each([
    ['Suspend', 'suspend', 'Suspend mail.acme.test?', 'Mail that Acme MSP sends from mail.acme.test is held from now on and does not go out. It can go out again after you unsuspend the domain.'],
    ['Force release', 'force-release', 'Force release mail.acme.test?', "This drops Breeze's claim on mail.acme.test and removes the row for Acme MSP. It cannot be undone."],
  ])('%s asks first, in these words, and sends one request', async (name, path, title, text) => {
    render(<SendingDomainsAdmin />);
    fireEvent.click(adminRowAction(await adminRow('mail.acme.test'), name)!);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(title)).toBeInTheDocument();
    expect(within(dialog).getByText(text)).toBeInTheDocument();
    expect(writesOf(fetchMock)).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name }));
    await waitFor(() => expect(writesOf(fetchMock)).toHaveLength(1));
    expect(writesOf(fetchMock)[0]).toEqual([`/admin/sending-domains/d1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }]);
  });

  it('Unsuspend asks nothing', async () => {
    render(<SendingDomainsAdmin />);
    fireEvent.click(adminRowAction(await adminRow('mail.beta.test'), 'Unsuspend')!);
    await waitFor(() => expect(writesOf(fetchMock).map(([url]) => url)).toEqual(['/admin/sending-domains/d2/unsuspend']));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    [401, 'who is signed out is asked to sign in', 'Sign in as a platform admin'],
    [403, 'who is no platform administrator is told that the page is for those', 'Only platform administrators can open this page.'],
  ])('a person (%i) %s, under the title of the page, and sees no list', async (status, _what, words) => {
    fetchMock.mockImplementation(async () => answer({ error: 'No' }, status));
    render(<SendingDomainsAdmin />);
    expect(await screen.findByTestId('sending-domains-admin-requires-platform-admin')).toHaveTextContent(words);
    expect(screen.getByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Partner sending domains');
    expect(screen.queryByText('Access denied') !== null).toBe(status === 403);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it.each([401, 403])('a refused action (%i) says the same as a refused read', async (status) => {
    render(<SendingDomainsAdmin />);
    const row = await adminRow('mail.beta.test');
    fetchMock.mockImplementation(async () => answer({ error: 'No' }, status));
    fireEvent.click(adminRowAction(row, 'Unsuspend')!);
    expect(await screen.findByTestId('sending-domains-admin-requires-platform-admin')).toHaveTextContent(status === 401 ? 'Sign in as a platform admin' : 'Only platform administrators can open this page.');
  });

  it('is where the command palette leads a platform administrator', () => {
    expect(PALETTE_VIEWS.find(({ href }) => href === '/admin/sending-domains')).toMatchObject({ platformAdminOnly: true });
  });
});
