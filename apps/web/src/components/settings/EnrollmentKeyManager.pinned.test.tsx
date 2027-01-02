import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PALETTE_VIEWS } from '@/lib/palettePages';
import { SETTINGS_CATALOG } from '@/lib/settingsCatalog';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import EnrollmentKeyManager from './EnrollmentKeyManager';

/**
 * What the page asks the server for, and what it offers to whom. A key lets a
 * new device into a customer, so none of it may change with the look of the list.
 */
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const ORG = '11111111-1111-4111-8111-111111111111';
const DAY = 86_400_000;
const key = (id: string, over: Record<string, unknown> = {}) => ({
  id, orgId: ORG, siteId: 's-1', siteName: 'HQ', name: `Key ${id}`, shortCode: `CODE${id}`, hasShortLink: true, usageCount: 0, maxUsage: 5,
  expiresAt: new Date(Date.now() + DAY).toISOString(), createdBy: null, createdAt: '2026-05-01T10:00:00Z', ...over,
});
const ROWS = [
  key('live'),
  key('expired', { expiresAt: new Date(Date.now() - DAY).toISOString() }),
  key('spent', { usageCount: 5 }),
  key('siteless', { siteId: null, siteName: null }),
  // Expired itself, kept "Active" by an installer that still works: nothing to download.
  key('by-installer', { expiresAt: new Date(Date.now() - DAY).toISOString(), installerTokens: { consumed: 1, max: 5, liveConsumed: 1, liveMax: 5 } }),
];
const fetchMock = vi.mocked(fetchWithAuth);
const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => [init!.method, String(url), init!.body]);

const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: grants.map((g) => { const [resource, action] = g.split(':'); return { resource, action }; }) } as never,
  preferencesUnread: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  window.localStorage.clear();
  signIn('*:*');
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizationsLoaded: true, error: null, organizations: [{ id: ORG, partnerId: 'p-1', name: 'Acme Corp' }] as never });
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({ id: 'live', key: 'SECRET' });
    if (init?.method === 'DELETE') return Response.json({ success: true });
    return String(url).startsWith('/enrollment-keys?')
      ? Response.json({ data: ROWS, pagination: { page: 1, limit: 50, total: ROWS.length } })
      : Response.json({ data: [] });
  });
});

const rowOf = async (name: string) => (await screen.findAllByText(name))[0]!.closest('tr')!;
/** Every action the row of a key offers, in its own buttons and in its menus. */
async function offered(name: string) {
  const line = await rowOf(name);
  const words: string[] = [];
  for (const button of within(line).queryAllByRole('button')) {
    if (button.getAttribute('aria-haspopup') !== 'menu') { words.push(button.textContent ?? ''); continue; }
    fireEvent.click(button);
    words.push(...within(await screen.findByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent ?? ''));
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  }
  const has = (word: RegExp) => words.some((w) => word.test(w));
  return { windows: has(/Windows \(\.msi\)/), macos: has(/macOS \(\.zip\)/), rotate: has(/Rotate/), delete: has(/Delete/) };
}
async function act(name: string, action: string) {
  const line = await rowOf(name);
  const direct = within(line).queryByRole('button', { name: action });
  if (direct) return fireEvent.click(direct);
  fireEvent.click(within(line).getAllByRole('button').filter((b) => b.getAttribute('aria-haspopup') === 'menu').at(-1)!);
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}

describe('the keys of an organization: what is asked of the server', () => {
  it('reads page 1 of the keys and sends nothing else', async () => {
    render(<EnrollmentKeyManager />);
    await rowOf('Key live');
    const [url] = fetchMock.mock.calls.find(([u]) => String(u).startsWith('/enrollment-keys?'))!;
    const query = new URL(String(url), 'http://x').searchParams;
    expect(query.get('page')).toBe('1');
    expect(query.get('expired')).toBeNull();
    expect(sent()).toEqual([]);
  });

  it('Rotate asks, and sends the rotation of that key', async () => {
    render(<EnrollmentKeyManager />);
    await act('Key spent', 'Rotate');
    expect(await screen.findByTestId('rotate-key-dialog')).toHaveTextContent('Rotate "Key spent" now?');
    expect(sent()).toEqual([]);
    fireEvent.click(screen.getByTestId('confirm-rotate-key'));
    await waitFor(() => expect(sent()).toEqual([['POST', '/enrollment-keys/spent/rotate', '{}']]));
  });

  it('Delete asks, and sends the deletion of that key', async () => {
    render(<EnrollmentKeyManager />);
    await act('Key expired', 'Delete');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Are you sure you want to delete Key expired? This action cannot be undone.');
    expect(dialog).toHaveTextContent('Agents will no longer be able to enroll using this key.');
    expect(sent()).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Key' }));
    await waitFor(() => expect(sent()).toEqual([['DELETE', '/enrollment-keys/expired', undefined]]));
  });
});

describe('the keys of an organization: what is offered', () => {
  it.each([
    ['live', true],
    ['expired', false],
    ['spent', false],
    ['siteless', false],
    ['by-installer', false],
  ])('a key that is %s: the installers %s, Rotate and Delete always', async (id, download) => {
    render(<EnrollmentKeyManager />);
    expect(await offered(`Key ${id}`)).toEqual({ windows: download, macos: download, rotate: true, delete: true });
  });

  it('nothing that the server refuses without organizations:write', async () => {
    signIn('organizations:read');
    render(<EnrollmentKeyManager />);
    expect(await offered('Key live')).toEqual({ windows: false, macos: false, rotate: false, delete: false });
    expect(screen.queryByRole('button', { name: 'Create Key' })).toBeNull();
    expect(screen.queryByTestId('delete-expired-keys')).toBeNull();
  });
});

it('Settings and the command palette lead here without a key in the address', () => {
  expect(SETTINGS_CATALOG.find((page) => page.id === 'enrollment-keys')?.href).toBe('/settings/enrollment-keys');
  expect(PALETTE_VIEWS.filter((page) => page.href.startsWith('/settings/enrollment-keys'))).toEqual([]);
});
