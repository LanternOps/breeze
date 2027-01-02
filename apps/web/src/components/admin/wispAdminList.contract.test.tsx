/**
 * What the Wisp overview reads, what it shows and to whom, and what leads here.
 * Written on the page before its rows became those of the shared list; it holds
 * for both.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { navSections } from '@/components/layout/Sidebar';
import { useAuthStore } from '@/stores/auth';
import WispAdminPage from './WispAdminPage';
import { adminRow, columnNames } from './adminListTestKit';
import { answer, wispGrant, wispPartner, writesOf } from './adminPagesTestServer';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/wisp');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchMock.mockReset().mockImplementation(async (url: string) => answer(url.startsWith('/admin/wisp/grants')
    ? { grants: [wispGrant()] }
    : { partners: [wispPartner({ partnerId: 'p/2', partnerName: 'Globex IT' }), wispPartner({ partnerId: 'p/1' })] }));
});
const reads = () => fetchMock.mock.calls.map(([url]) => url);
const open = async (name: string) => fireEvent.click(within(await adminRow(name)).getByRole('button', { name }));

describe('the Wisp overview', () => {
  it('reads the partners once, and the grants of a partner when it is opened', async () => {
    render(<WispAdminPage />);
    await adminRow('Acme MSP');
    expect(reads()).toEqual(['/admin/wisp/overview']);
    await open('Acme MSP');
    await screen.findAllByText('Ada Lovelace');
    expect(reads()).toEqual(['/admin/wisp/overview', '/admin/wisp/grants?partnerId=p%2F1']);
  });

  it('opening a partner again does not read its grants again, and another one closes the first', async () => {
    render(<WispAdminPage />);
    await open('Acme MSP');
    await screen.findAllByText('Ada Lovelace');
    await open('Globex IT');
    await waitFor(() => expect(screen.queryAllByTestId('wisp-admin-grants-p/1')).toHaveLength(0));
    await open('Acme MSP');
    await screen.findAllByText('Ada Lovelace');
    expect(reads().filter((url) => String(url).includes('p%2F1'))).toHaveLength(1);
  });

  it('shows eight facts of a partner in this order', async () => {
    render(<WispAdminPage />);
    expect(await adminRow('Acme MSP')).toHaveTextContent(/Acme MSP.*pro.*31.*3.*Budget exhausted: 2, Grantor suspended: 1.*7.*4.*5.*2/);
    expect(columnNames()).toEqual([
      'Partner', 'Plan', 'Active grants', 'Paused grants', 'Checks today', 'Specialist requests today', 'Open concerns', 'Budget-exhausted grants today',
    ]);
  });

  it('only reads: no row offers an action, and nothing is ever sent', async () => {
    render(<WispAdminPage />);
    await open('Acme MSP');
    await screen.findAllByText('Ada Lovelace');
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(writesOf(fetchMock)).toEqual([]);
  });

  it('tells a person who is no platform administrator that the page is for them only', async () => {
    fetchMock.mockImplementation(async () => answer({ error: 'platform admin access required' }, 403));
    render(<WispAdminPage />);
    expect(await screen.findByTestId('wisp-admin-locked')).toHaveTextContent('Only platform administrators can open this page.');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByTestId('wisp-admin-refresh')).toBeNull();
  });
});

it('the sidebar leads here, for a platform administrator', () => {
  const entry = navSections.flatMap(({ items }) => items).find(({ href }) => href === '/admin/wisp');
  expect(entry).toMatchObject({ platformAdminOnly: true, feature: 'wisp' });
});
