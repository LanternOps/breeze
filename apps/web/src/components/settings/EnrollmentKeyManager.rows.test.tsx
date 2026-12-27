import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(store.state) : store.state), { getState: () => store.state }),
}));

import EnrollmentKeyManager from './EnrollmentKeyManager';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const EXPIRES = new Date(Date.now() + 3_600_000).toISOString();
const row = (id: string, orgId: string) => ({
  id, orgId, siteId: 's-1', siteName: 'HQ', name: `Key ${id}`, shortCode: `CODE${id}`, usageCount: 0, maxUsage: 5,
  expiresAt: EXPIRES, createdBy: null, createdAt: '2026-05-01T10:00:00Z',
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.mocked(fetchWithAuth);
const params = (url: string) => new URL(url, 'http://x').searchParams;

let rows: ReturnType<typeof row>[];
let limit: number;
let defaultsOf: Record<string, { deviceCount: number; ttlMinutes: number } | undefined>;
let sites: object[];
const lists = () => fetchMock.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith('/enrollment-keys?'));

beforeEach(() => {
  vi.clearAllMocks();
  session.scope = 'partner';
  session.granted = ['*:*'];
  store.state = { currentOrgId: null, organizations: [{ id: A, name: 'Acme Dental' }, { id: B, name: 'Brightside Law' }], enrollmentDefaults: null };
  rows = [row('1', A), row('2', B)];
  limit = 50;
  defaultsOf = {};
  sites = [{ id: 's-1', name: 'HQ' }];
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/enrollment-keys?')) {
      const page = Number(params(url).get('page'));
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
  render(<EnrollmentKeyManager />);
  await screen.findByText('Key 1');
}
async function openCreate() {
  await openPage();
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  return screen.findByRole('dialog');
}
const noClipboard = () => vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('refused')) } });

describe('EnrollmentKeyManager — rows', () => {
  it('names the organization of each key while all are in view', async () => {
    await openPage();
    expect(screen.getByTestId('key-org-1')).toHaveTextContent('Acme Dental');
    expect(screen.getByTestId('key-org-2')).toHaveTextContent('Brightside Law');
  });

  it('has no organization column for one organization', async () => {
    store.state.currentOrgId = A;
    await openPage();
    expect(screen.queryByTestId('key-org-1')).toBeNull();
  });

  it('says at what time a key expires', async () => {
    await openPage();
    expect(screen.getByTestId('key-expires-1')).toHaveTextContent(formatDateTime(EXPIRES));
  });

  it('offers nothing that changes a key without organizations:write', async () => {
    session.granted = ['organizations:read'];
    await openPage();
    for (const name of ['Create Key', 'Delete expired', 'Download', 'Rotate', 'Delete']) {
      expect(screen.queryByRole('button', { name }), name).toBeNull();
    }
  });

  it('goes to the page before when the last key of the last page is deleted, and keeps the list on screen', async () => {
    limit = 1;
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Key 2');
    expect(screen.queryByText('Loading enrollment keys...')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Key 2');
    fireEvent.click(screen.getByRole('button', { name: 'Delete Key' }));
    expect(await screen.findByText('Key 1')).toBeInTheDocument();
    expect(screen.queryByText(/No enrollment keys found/)).toBeNull();
    expect(params(lists().at(-1)!).get('page')).toBe('1');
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
    store.state.enrollmentDefaults = { deviceCount: 10, ttlMinutes: 60 };
    defaultsOf[B] = { deviceCount: 7, ttlMinutes: 1440 };
    await openCreate();
    expect(screen.getByPlaceholderText('10 (org default)')).toBeInTheDocument();
    chooseOrg(B);
    expect(screen.queryByPlaceholderText('10 (org default)')).toBeNull();
    expect(await screen.findByPlaceholderText('7 (org default)')).toBeInTheDocument();
    expect(screen.getByText('Leave blank for 1 day (org default).')).toBeInTheDocument();
  });

  it('names no number as the default of an organization when it was not read', async () => {
    await openCreate();
    chooseOrg(B);
    await waitFor(() => expect(screen.getByTestId('enrollment-key-site-select')).toHaveValue('s-1'));
    expect(screen.getByPlaceholderText('Default of the organization')).toBeInTheDocument();
    expect(screen.getByText('Leave blank for the default of the organization.')).toBeInTheDocument();
    expect(screen.queryByText(/\(org default\)/)).toBeNull();
  });

  it.each([
    ['partner', `/organizations/${B}#sites`],
    ['organization', '/settings/sites'],
  ])('"Create a site" opens the sites of that organization (%s)', async (scope, href) => {
    session.scope = scope;
    sites = [];
    await openCreate();
    chooseOrg(B);
    expect(await screen.findByRole('link', { name: 'Create a site' })).toHaveAttribute('href', href);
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
  });
});
