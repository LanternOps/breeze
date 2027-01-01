import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { formatDateTime } from '@/lib/dateTimeFormat';

const session = vi.hoisted(() => ({ scope: 'partner', granted: ['*:*'] as string[] }));
vi.mock('../../stores/auth', () => {
  const state = () => ({
    user: {
      permissions: session.granted.map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action };
      }),
    },
    tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: session.scope, partnerId: 'p' }))}.s` },
  });
  return {
    fetchWithAuth: vi.fn(),
    handleSessionExpired: vi.fn(),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state()), { getState: state }),
  };
});
// The phone cards draw every row a second time; here the table is enough.
vi.mock('../shared/ResponsiveTable', async (original) => ({
  ...(await original<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: unknown }) => table,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(store.state) : store.state), { getState: () => store.state }),
}));

import EnrollmentKeyManager from './EnrollmentKeyManager';
import enSettings from '../../locales/en/settings.json';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const EXPIRES = new Date(Date.now() + 3_600_000).toISOString();
const row = (id: string, orgId: string) => ({
  id, orgId, siteId: 's-1', siteName: 'HQ', name: `Key ${id}`, shortCode: `CODE${id}`, usageCount: 0, maxUsage: 5,
  expiresAt: EXPIRES, createdBy: null, createdAt: '2026-05-01T10:00:00Z',
});
const keys = (count: number) => Array.from({ length: count }, (_, i) => row(String(i + 1), A));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.mocked(fetchWithAuth);
const params = (url: string) => new URL(url, 'http://x').searchParams;

let rows: ReturnType<typeof row>[];
let defaultsOf: Record<string, { deviceCount: number; ttlMinutes: number; maxTtlMinutes?: number } | undefined>;
let sites: object[];
const lists = () => fetchMock.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith('/enrollment-keys?'));

beforeEach(() => {
  window.location.hash = '';
  vi.clearAllMocks();
  session.scope = 'partner';
  session.granted = ['*:*'];
  store.state = { currentOrgId: null, organizations: [{ id: A, name: 'Acme Dental' }, { id: B, name: 'Brightside Law' }], enrollmentDefaults: null };
  rows = [row('1', A), row('2', B)];
  defaultsOf = {};
  sites = [{ id: 's-1', name: 'HQ' }];
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/enrollment-keys?')) {
      const page = Number(params(url).get('page'));
      const limit = Number(params(url).get('limit'));
      return json({ data: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length } });
    }
    if (init?.method === 'DELETE') {
      rows = rows.filter(r => !url.endsWith(`/${r.id}`));
      return json({ success: true });
    }
    if (url.startsWith('/orgs/sites')) {
      const orgId = params(url).get('organizationId')!;
      return json({ data: sites, pagination: { total: sites.length, page: 1, limit: 100 }, enrollmentDefaults: params(url).has('includeEnrollmentDefaults') ? defaultsOf[orgId] : undefined });
    }
    if (url === '/enrollment-keys') return json({ id: '9', key: 'SECRET-KEY' }, 201);
    return json({});
  });
});

async function openPage() {
  const view = render(<EnrollmentKeyManager />);
  await screen.findByText('Key 1');
  return view;
}
/** Opens the menu of a key's row and presses an action in it. */
async function rowAction(name: string, action: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}
async function openCreate() {
  await openPage();
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  return screen.findByRole('dialog');
}
const noClipboard = () => vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('refused')) } });

describe('EnrollmentKeyManager — the site of a key', () => {
  it('leads to the site', async () => {
    await openPage();
    expect(within(screen.getByTestId('key-site-1')).getByRole('link', { name: 'HQ' })).toHaveAttribute('href', '/sites/s-1');
  });

  it('is plain text for someone who may not open sites', async () => {
    session.granted = ['organizations:read'];
    await openPage();
    expect(screen.getByTestId('key-site-1')).toHaveTextContent('HQ');
    expect(within(screen.getByTestId('key-site-1')).queryByRole('link')).toBeNull();
  });
});

describe('EnrollmentKeyManager — the download menu of a key', () => {
  const menuOf = async (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }));
    return screen.findByRole('menu');
  };
  const itemsOf = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((item) => item.textContent);

  it('opens outside the table, which would cut it off, and leads to the window for the platform', async () => {
    await openPage();
    const menu = await menuOf('Key 2');
    expect(menu.closest('.overflow-x-auto')).toBeNull();
    expect(itemsOf(menu)).toEqual(['Download for Windows (.msi)', 'Download for macOS (.zip)', 'Rotate', 'Delete']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Download for macOS (.zip)' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Key 2');
  });

  it.each([
    ['an expired key', { expiresAt: '2020-01-01T00:00:00Z' }],
    ['a key without a site', { siteId: null }],
  ])('is not offered for %s', async (_what, change) => {
    rows[0] = { ...rows[0]!, ...change } as (typeof rows)[number];
    await openPage();
    expect(itemsOf(await menuOf('Key 1'))).toEqual(['Rotate', 'Delete']);
  });
});

describe('EnrollmentKeyManager — rows', () => {
  it('names the organization of each key while all are in view', async () => {
    await openPage();
    expect(screen.getByTestId('key-org-1')).toHaveTextContent('Acme Dental');
    expect(screen.getByTestId('key-org-2')).toHaveTextContent('Brightside Law');
  });

  it('has no organization column for one organization, and has it again with all in view', async () => {
    store.state.currentOrgId = A;
    const { unmount } = await openPage();
    expect(screen.queryByTestId('key-org-1')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: /^Organization/ })).toBeNull();
    unmount();
    store.state.currentOrgId = null;
    await openPage();
    expect(screen.getByTestId('key-org-1')).toHaveTextContent('Acme Dental');
    expect(screen.getByRole('columnheader', { name: /^Organization/ })).toBeInTheDocument();
  });

  it('says at what time a key expires', async () => {
    await openPage();
    expect(screen.getByTestId('key-expires-1')).toHaveTextContent(formatDateTime(EXPIRES));
  });

  it('offers nothing that changes a key without organizations:write', async () => {
    session.granted = ['organizations:read'];
    await openPage();
    for (const name of ['Create Key', 'Delete expired', 'Actions for Key 1']) {
      expect(screen.queryByRole('button', { name }), name).toBeNull();
    }
  });

  it('goes to the page before when the last key of the last page is deleted, and keeps the list on screen', async () => {
    rows = keys(26);
    window.location.hash = '#size=25';
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Key 26');
    await rowAction('Key 26', 'Delete');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Key 26');
    fireEvent.click(screen.getByRole('button', { name: 'Delete Key' }));
    expect(await screen.findByText('Key 1')).toBeInTheDocument();
    expect(screen.queryByText(/No enrollment keys found/)).toBeNull();
    expect(params(lists().at(-1)!).get('page')).toBe('1');
    expect(screen.queryByText('Key 26')).toBeNull();
  });

  it('an empty list with expired keys hidden does not say that there are none', async () => {
    await openPage();
    rows = [];
    fireEvent.click(screen.getByTestId('hide-expired-toggle'));
    expect(await screen.findByText('No valid enrollment keys. Expired keys are hidden.')).toBeInTheDocument();
  });

  it('says so when a short code could not be copied', async () => {
    noClipboard();
    await openPage();
    fireEvent.click(screen.getAllByTitle('Copy short code')[0]!);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/not copied/) })));
  });
});

describe('EnrollmentKeyManager — create', () => {
  const chooseOrg = (id: string) => fireEvent.change(screen.getByTestId('enrollment-key-org-select'), { target: { value: id } });

  it('chooses no organization by itself while all are in view', async () => {
    await openCreate();
    expect(screen.getByTestId('enrollment-key-org-select')).toHaveValue('');
    expect(within(screen.getByRole('dialog')).queryByText(/has no sites/)).toBeNull();
    chooseOrg(B);
    await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('s-1'));
  });

  it('shows the defaults of the organization of the form', async () => {
    store.state.currentOrgId = A;
    store.state.enrollmentDefaults = { deviceCount: 10, ttlMinutes: 60, maxTtlMinutes: 525600 };
    defaultsOf[B] = { deviceCount: 7, ttlMinutes: 1440, maxTtlMinutes: 525600 };
    await openCreate();
    expect(screen.getByPlaceholderText('10 (org default)')).toBeInTheDocument();
    chooseOrg(B);
    expect(screen.queryByPlaceholderText('10 (org default)')).toBeNull();
    expect(await screen.findByPlaceholderText('7 (org default)')).toBeInTheDocument();
    expect(screen.getByText('Leave blank for 1 day (org default). At most 365 days from now.')).toBeInTheDocument();
  });

  it.each([
    ['a default of the organization', { deviceCountConfigured: true, ttlConfigured: true }, '7 (org default)', 'Leave blank for 1 day (org default). At most 365 days from now.'],
    ['a default of Breeze', { deviceCountConfigured: false, ttlConfigured: false, ttlMinutes: 43200 }, '7 (Breeze default)', 'Leave blank for 30 days (Breeze default). At most 365 days from now.'],
    ['a default of Breeze that the partner caps', { deviceCountConfigured: false, ttlConfigured: false }, '7 (Breeze default)', 'Leave blank for 1 day (limited by partner). At most 365 days from now.'],
  ])('says whose default it is: %s', async (_what, source, devices, expiry) => {
    defaultsOf[B] = { deviceCount: 7, ttlMinutes: 1440, maxTtlMinutes: 525600, ...source };
    await openCreate();
    chooseOrg(B);
    expect(await screen.findByPlaceholderText(devices)).toBeInTheDocument();
    expect(screen.getByText(expiry)).toBeInTheDocument();
  });

  it('names no number as the default of an organization when it was not read', async () => {
    await openCreate();
    chooseOrg(B);
    await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('s-1'));
    expect(screen.getByPlaceholderText('Default of the organization, or 1 device')).toBeInTheDocument();
    expect(screen.getByText('Leave blank for the default of the organization, or of this server if it has none.')).toBeInTheDocument();
    expect(screen.queryByText(/\(org default\)/)).toBeNull();
  });

  it.each([
    ['partner', `/organizations/${B}#sites`],
    ['organization', '/sites'],
  ])('"Create a site" opens the sites of that organization (%s)', async (scope, href) => {
    session.scope = scope;
    sites = [];
    await openCreate();
    chooseOrg(B);
    expect(await screen.findByRole('link', { name: 'Create a site' })).toHaveAttribute('href', href);
  });

  it('keeps what was typed when the key is refused, and stays while the request is on its way', async () => {
    const dialog = await openCreate();
    chooseOrg(B);
    await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('s-1'));
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Servers' } });
    let answer = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Key' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled());
    answer(json({ error: 'refused' }, 400));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Servers');
  });

  it('drops the answer for a page that was left again', async () => {
    rows = keys(26);
    window.location.hash = '#size=25';
    await openPage();
    let late = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    rows = [row('103', A)];
    fireEvent.click(screen.getByTestId('hide-expired-toggle'));
    await screen.findByText('Key 103');
    await act(async () => late(json({ data: [row('26', B)], pagination: { page: 2, limit: 25, total: 26 } })));
    expect(screen.getByText('Key 103')).toBeInTheDocument();
    expect(screen.queryByText('Key 26')).toBeNull();
  });

  it('Escape in a filled form asks first', async () => {
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Servers' } });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Servers');
  });

  it('says so when the new key could not be copied, and leaves it on screen', async () => {
    noClipboard();
    const dialog = await openCreate();
    chooseOrg(B);
    await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('s-1'));
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Servers' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Key' }));
    const banner = await screen.findByTestId('new-enrollment-key');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(within(banner).getByRole('button', { name: 'Copy key' }));
    expect(await within(banner).findByRole('alert')).toHaveTextContent('The key was not copied');
    expect(banner).toHaveTextContent('SECRET-KEY');
    // Copying something else does not make the new key copied.
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await act(async () => { fireEvent.click(screen.getAllByTitle(enSettings.enrollmentKeys.copyShortCode)[0]!); });
    expect(writeText).toHaveBeenCalledWith('CODE1');
    expect(within(banner).getByRole('alert')).toHaveTextContent('The key was not copied');
    fireEvent.click(within(banner).getByRole('button', { name: 'Copy key' }));
    await waitFor(() => expect(within(banner).queryByRole('alert')).toBeNull());
  });

  it.each([
    ['cannot be read', 500, 'Retry'],
    ['is refused', 403, null],
  ])('keeps the first key of an organization on screen when the list %s', async (_what, status, retry) => {
    rows = [];
    render(<EnrollmentKeyManager />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Key' }));
    const dialog = await screen.findByRole('dialog');
    chooseOrg(B);
    await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('s-1'));
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Servers' } });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (String(url).startsWith('/enrollment-keys?') ? json({}, status) : answer(url, init)));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Key' }));
    await waitFor(() => expect(lists()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const held = () => {
      const banner = screen.getByTestId('new-enrollment-key');
      expect(banner).toHaveTextContent('SECRET-KEY');
      expect(within(banner).getByRole('button', { name: 'Copy key' })).toBeInTheDocument();
    };
    held();
    if (!retry) return;
    fireEvent.click(screen.getByRole('button', { name: retry }));
    await waitFor(() => expect(lists()).toHaveLength(3));
    held();
    fetchMock.mockImplementation(answer);
    fireEvent.click(await screen.findByRole('button', { name: retry }));
    await waitFor(() => expect(screen.queryByRole('button', { name: retry })).toBeNull());
    held();
  });
});
