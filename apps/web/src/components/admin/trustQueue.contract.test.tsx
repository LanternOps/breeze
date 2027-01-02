/**
 * What the trust queue reads, which action it offers and what each one asks,
 * and what leads here. Written on the page before its rows became those of the
 * shared list; it holds for both. What an action sends stands in
 * adminActionRequests.test.tsx, and its window in adminWindows.test.tsx.
 */
import '@/lib/i18n';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PALETTE_VIEWS } from '@/lib/palettePages';
import { useAuthStore } from '@/stores/auth';
import TrustQueue from './TrustQueue';
import { adminRow, adminRowAction, columnNames } from './adminListTestKit';
import { answer, partner, writesOf } from './adminPagesTestServer';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const probation = { ...partner, id: 'p1', name: 'Acme MSP', slug: 'acme', trustState: 'probation', fraudFlagRestore: null };
const restricted = { ...partner, id: 'p2', name: 'Beta IT', slug: 'beta', fraudFlagRestore: null };
const flagged = { ...partner, id: 'p3', name: 'Gamma IT', slug: 'gamma' };
const NAMES = ['Restore', 'Approve', 'Restrict', 'Suspend'];

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchMock.mockReset().mockImplementation(async (url: string) => answer(url.includes('cursor=')
    ? { partners: [flagged], nextCursor: null }
    : { partners: [restricted, probation], nextCursor: 'a/b' }));
});

/** The partners in the order of the table. */
const partnersShown = () => within(screen.getAllByRole('table')[0]!).getAllByRole('row')
  .map((row) => ['Acme MSP', 'Beta IT', 'Gamma IT'].find((name) => row.textContent?.includes(name)))
  .filter(Boolean);

describe('the partner trust queue', () => {
  it('reads fifty partners with their evidence, and the next ones by cursor after them', async () => {
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await adminRow('Gamma IT');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/admin/trust/queue?limit=50&card=1',
      '/admin/trust/queue?limit=50&card=1&cursor=a%2Fb',
    ]);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('keeps the order of the server', async () => {
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await adminRow('Gamma IT');
    expect(partnersShown()).toEqual(['Beta IT', 'Acme MSP', 'Gamma IT']);
  });

  it('shows nine facts of a partner in this order, what decides before the date of the change and the devices', async () => {
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    expect(columnNames().filter((name) => name !== 'Evidence'))
      .toEqual(['Partner', 'Plan', 'Trust state', 'Reason', 'Review requested', 'Promotion blockers', 'Signup IP', 'Changed', 'Devices']);
  });

  it('offers Approve, Restrict and Suspend for every partner, and Restore only for a billing fraud flag that it can undo', async () => {
    render(<TrustQueue />);
    await adminRow('Acme MSP');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await adminRow('Gamma IT');
    const offered = async (name: string) => {
      const row = await adminRow(name);
      return NAMES.filter((action) => adminRowAction(row, action) !== null);
    };
    expect(await offered('Acme MSP')).toEqual(['Approve', 'Restrict', 'Suspend']);
    expect(await offered('Beta IT')).toEqual(['Approve', 'Restrict', 'Suspend']);
    expect(await offered('Gamma IT')).toEqual(NAMES);
  });

  it.each(['Approve', 'Restrict', 'Suspend'])('%s asks before anything is sent', async (name) => {
    render(<TrustQueue />);
    fireEvent.click(adminRowAction(await adminRow('Acme MSP'), name)!);
    expect(await screen.findByRole('dialog', { name: `${name} Acme MSP?` })).toBeInTheDocument();
    expect(writesOf(fetchMock)).toEqual([]);
  });

  it.each([
    [401, 'who is signed out to sign in', 'Sign in as a platform admin'],
    [403, 'who is no platform administrator that the page is for those', 'Only platform administrators can open this page.'],
  ])('tells a person (%i) %s, under the title of the page, and shows nothing else', async (status, _what, words) => {
    fetchMock.mockImplementation(async () => answer({ error: 'platform admin access required' }, status));
    render(<TrustQueue />);
    expect(await screen.findByTestId('trust-queue-requires-platform-admin')).toHaveTextContent(words);
    expect(screen.getByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Partner trust queue');
    expect(screen.queryByText('Access denied') !== null).toBe(status === 403);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a first read that failed is tried again from the page', async () => {
    fetchMock.mockImplementationOnce(async () => answer({}, 500));
    render(<TrustQueue />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load the partner trust queue');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await adminRow('Acme MSP');
  });

  it('says that no partner waits', async () => {
    fetchMock.mockImplementation(async () => answer({ partners: [], nextCursor: null }));
    render(<TrustQueue />);
    await waitFor(() => expect(screen.getByTestId('trust-queue-empty')).toHaveTextContent('The trust queue is empty'));
  });
});

describe('what leads to the trust queue', () => {
  it('the command palette, for a platform administrator', () => {
    expect(PALETTE_VIEWS.find(({ href }) => href === '/admin/trust-queue')).toMatchObject({ platformAdminOnly: true });
  });

  it('the mail about a billing fraud flag, with no key in the address', () => {
    const mail = readFileSync(resolve(process.cwd(), '../api/src/services/partnerTrustFraudFlags.ts'), 'utf8');
    expect(mail.match(/\/admin\/trust-queue[^`'"]*/g)).toEqual(['/admin/trust-queue']);
  });
});
