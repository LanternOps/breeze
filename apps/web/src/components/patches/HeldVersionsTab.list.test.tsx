// The held versions as the shared list: search, order, pages, the row's actions, the address, and the requests they send.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
vi.mock('../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import HeldVersionsTab from './HeldVersionsTab';
import PatchesPage from './PatchesPage';

const hold = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, provider: 'winget', packageId: `${name}.${name}`, version: '1.0', name, reasonCode: 'removes_app', origin: 'auto',
  expiresAt: null, fixesCves: [], damagedDevices: 3, failedDevices: 0, note: null, heldBy: null, ...over,
});
const LIMITED = hold('h1', 'Zoom', { version: '6.4', limitedToOrg: { id: 'o1', name: 'Contoso' } });
const MANUAL = hold('h2', 'Acme', { reasonCode: 'manual', origin: 'manual', note: 'Breaks SSO', heldBy: { id: 'u2', name: 'Dana' }, expiresAt: '2099-01-02T12:00:00Z' });
const ADVISORY = { provider: 'winget', packageId: 'Foo.Bar', name: 'Foo', version: '2.0', origin: 'advisory', severity: 'removes_app', expiresAt: null };
let held: unknown[];

const rows = () => screen.queryAllByTestId(/^held-versions-table-row-/);
const names = () => rows().map((tr) => /Zoom|Acme|Foo|App \d+/.exec(tr.textContent ?? '')?.[0]);
const releaseButton = async (name: string) => (await screen.findAllByRole('button', { name: `Release ${name}` }))[0]!;
const menuOf = (id: string) => screen.queryAllByTestId(`held-versions-menu-${id}`)[0];
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [url, JSON.parse(init.body as string)]);
const reads = () => fetchWithAuth.mock.calls.filter(([url, init]) => url === '/patches/held-versions' && !init).length;

beforeEach(() => {
  held = [LIMITED, MANUAL, ADVISORY];
  window.localStorage.clear();
  window.history.replaceState(null, '', '/patches#held-versions');
  useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true, error: null } as never);
  fetchWithAuth.mockReset().mockImplementation(async (_url: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === 'POST' ? { success: true } : { data: held })));
});

describe('the requests of the held versions', () => {
  it.each([
    ['Zoom.Zoom 6.4', { provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4', state: 'released' }],
    ['Foo.Bar 2.0', { provider: 'winget', packageId: 'Foo.Bar', version: '2.0', state: 'released' }],
  ])('Release %s: one read, one POST after the question, one read again', async (name, body) => {
    render(<HeldVersionsTab />);
    fireEvent.click(await releaseButton(name));
    expect(reads()).toBe(1);
    expect(posts()).toEqual([]);
    const confirm = await screen.findByTestId('held-version-release-confirm');
    expect(screen.getByRole('dialog')).toHaveTextContent(`${name} can be installed again`);
    fireEvent.click(confirm);
    await waitFor(() => expect(reads()).toBe(2));
    expect(posts()).toEqual([['/patches/held-versions', body]]);
  });

  it('Hold for all: one POST for the version of that row, without a question', async () => {
    render(<HeldVersionsTab />);
    await releaseButton('Zoom.Zoom 6.4');
    if (menuOf('h1')) fireEvent.click(menuOf('h1')!);
    fireEvent.click(await screen.findByText('Hold for all'));
    await waitFor(() => expect(reads()).toBe(2));
    expect(posts()).toEqual([['/patches/held-versions', { provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4', state: 'held' }]]);
  });

  it('Hold a version: one POST with the note', async () => {
    render(<HeldVersionsTab />);
    fireEvent.click(await screen.findByTestId('held-versions-hold-button'));
    fireEvent.change(screen.getByTestId('hold-version-package'), { target: { value: 'Git.Git' } });
    fireEvent.change(screen.getByTestId('hold-version-version'), { target: { value: '2.50.0' } });
    fireEvent.change(screen.getByTestId('hold-version-note'), { target: { value: 'Breaks the build' } });
    fireEvent.click(screen.getByTestId('hold-version-submit'));
    await waitFor(() => expect(reads()).toBe(2));
    expect(posts()).toEqual([['/patches/held-versions', { provider: 'winget', packageId: 'Git.Git', version: '2.50.0', state: 'held', note: 'Breaks the build' }]]);
  });
});

describe('the list of held versions', () => {
  it('starts in the order of the server, and sorts all versions by a column', async () => {
    render(<HeldVersionsTab />);
    await waitFor(() => expect(names()).toEqual(['Zoom', 'Acme', 'Foo']));
    fireEvent.click(screen.getByTestId('held-versions-table-sort-package'));
    expect(names()).toEqual(['Acme', 'Foo', 'Zoom']);
    expect(window.location.hash).toContain('held.sort=package.asc');
  });

  it.each([['ZOOM.', 'Zoom'], ['2.0', 'Foo'], ['breaks sso', 'Acme'], ['dana', 'Acme'], ['contoso', 'Zoom'], ['advisory', 'Foo']])(
    'finds "%s" in what the row says', async (text, name) => {
      render(<HeldVersionsTab />);
      fireEvent.change(await screen.findByPlaceholderText('Search held versions...'), { target: { value: text } });
      await waitFor(() => expect(names()).toEqual([name]));
      expect(window.location.hash).toContain(`held.q=${encodeURIComponent(text)}`);
      expect(reads()).toBe(1);
    });

  it('says how many of how many are shown, and pages them', async () => {
    held = Array.from({ length: 60 }, (_, n) => hold(`h${n}`, `App ${n}`));
    render(<HeldVersionsTab />);
    expect(await screen.findByTestId('held-versions-pager-range')).toHaveTextContent('1–50 of 60');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(names()).toHaveLength(10);
  });

  it('a row has one menu, where there is something in it, and a card on a phone says the same', async () => {
    render(<HeldVersionsTab />);
    await releaseButton('Zoom.Zoom 6.4');
    fireEvent.click(within(screen.getByTestId('held-versions-table-row-h1')).getByTestId('held-versions-menu-h1'));
    expect(await screen.findByTestId('held-versions-action-holdForAll-h1')).toHaveTextContent('Hold for all');
    expect(menuOf('h2')).toBeUndefined();
    const card = screen.getByTestId('held-versions-cards-card-h2');
    for (const text of ['Acme.Acme', '1.0', 'Manual', 'Held by Dana', 'Breaks SSO']) expect(card).toHaveTextContent(text);
    expect(within(card).getByRole('button', { name: 'Release Acme.Acme 1.0' })).toBeInTheDocument();
  });

  it('a person who may not manage them gets the rows and no action', async () => {
    useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide: false, permissions: [{ resource: '*', action: '*' }] } as never });
    render(<HeldVersionsTab />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByRole('button', { name: /^Release/ })).toBeNull();
    expect(menuOf('h1')).toBeUndefined();
    expect(screen.queryByTestId('held-versions-hold-button')).toBeNull();
  });

  it('a link with a search opens the page with it, and the address keeps it', async () => {
    window.history.replaceState(null, '', '/patches#held-versions&held.q=acme&held.sort=version.desc');
    fetchWithAuth.mockImplementation(async (url: string) => new Response(JSON.stringify({ data: url === '/patches/held-versions' ? held : [] })));
    render(<PatchesPage />);
    await waitFor(() => expect(names()).toEqual(['Acme']));
    expect(screen.getByPlaceholderText('Search held versions...')).toHaveValue('acme');
    expect(window.location.hash).toMatch(/^#held-versions&.*held\.q=acme/);
    expect(window.location.hash).toContain('held.sort=version.desc');
  });
});
